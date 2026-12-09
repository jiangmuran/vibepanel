package sysmon

import (
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Usage is what one session's process tree is costing.
type Usage struct {
	// CPUPercent is a share of the *whole machine*, the same denominator the
	// machine-level sample uses.
	//
	// top and htop use a different one -- 100% means one core saturated -- and
	// mixing the two on one screen is how a reader concludes that a session
	// using "310%" is somehow using more than the machine's "31%". The panel
	// shows both numbers within an inch of each other, so they have to be
	// comparable. Cores is carried alongside for anyone who wants to convert.
	CPUPercent float64 `json:"cpuPercent"`

	// RSS is the sum of resident set sizes across the tree.
	//
	// It double-counts pages shared between a parent and its forks, so it is
	// an over-estimate. Every process viewer that shows a tree total has the
	// same problem; the alternative is walking smaps for every process on
	// every sample, which costs more than the number is worth.
	RSS uint64 `json:"rss"`

	// Procs is how many processes were found under the pane, which is the
	// number that says whether the reading means anything: 1 is a bare shell.
	Procs int `json:"procs"`

	// Top is the tree's busiest processes, for the question the aggregate
	// above cannot answer: a session reading 80% could be one runaway build or
	// three ordinary ones, and CPUPercent alone cannot tell those apart. Nil
	// on the first sample, same as CPUPercent -- there is nothing to diff yet.
	Top []ProcUsage `json:"top,omitempty"`
}

// ProcUsage is one process inside a session's tree.
type ProcUsage struct {
	PID   int    `json:"pid"`
	Start uint64 `json:"start"`
	Name  string `json:"name"`
	RSS   uint64 `json:"rss"`
	// CPUPercent is the same share-of-machine convention as Usage.CPUPercent,
	// not top's. Zero on the first sample rather than absent, because a list
	// exists to be sorted and a nil percentage sorts nowhere in particular.
	CPUPercent float64 `json:"cpuPercent"`
	// Cmd is the command line, shortened; see displayCommand. Name alone is
	// the kernel's fifteen-character comm, and every command an agent runs
	// is called "bash" there.
	Cmd string `json:"cmd,omitempty"`
	// Detached means the process has left the pane's tree -- its parent
	// exited and it was reparented, as `cmd &`, nohup and a dev server all
	// are -- and was found by the session id in its environment instead.
	// Worth saying, because it is also what a forgotten background job
	// looks like.
	Detached bool `json:"detached,omitempty"`
}

// topProcs is how many of a tree's processes are worth naming. A pane with a
// shell and one child rarely has more than a handful of things running under
// it; five is enough to find the one responsible without turning every row
// into a process listing.
const topProcs = 5

// TreeSampler reports per-process-tree usage, keeping the previous CPU
// counters so a percentage can be expressed over the interval.
type TreeSampler struct {
	mu     sync.Mutex
	prevAt time.Time
	last   map[int]Usage

	// prevProc is every pid's own ticks, not just pane totals -- what Top is
	// diffed against. Keyed globally rather than per pane: a pid belongs to
	// exactly one tree in a given sample, so there is no ambiguity, and one
	// map read at the top of the table is cheaper than one per pane.
	prevProc map[int]uint64

	// owner is which session a process outside every pane's tree belongs
	// to, by its environment, and "" for one that belongs to none. Cached
	// by pid and start time, so each process's environment is read once in
	// its life rather than on every sample; see claimDetached.
	owner map[procKey]string
}

type procKey struct {
	pid   int
	start uint64
}

// clockTicks is USER_HZ, which is 100 on every Linux this will run on.
//
// The correct way to ask is sysconf(_SC_CLK_TCK), which needs cgo -- and cgo
// is ruled out for this binary, since it has to run on a machine that has tmux
// and nothing else. The kernel's own procfs documentation states the value as
// 100, and utilities that read /proc without libc hardcode it for the same
// reason.
const clockTicks = 100

// Sample reads /proc once and attributes usage to each pane pid.
//
// Once, not once per session: a panel with two dozen sessions open would
// otherwise walk the whole process table two dozen times per tick, and the
// answer would be inconsistent between the first walk and the last.
//
// A pid that has gone is simply absent from the result rather than reported as
// zero -- zero is a real reading and "the session died" is not.
func (t *TreeSampler) Sample(paneOf map[string]int) map[string]Usage {
	now := time.Now()
	t.mu.Lock()
	defer t.mu.Unlock()

	// Too soon to measure anything: repeat the previous answer and leave the
	// counters alone, so the next caller still has a window worth measuring.
	// Same reasoning as minCPUWindow on the machine sampler, and the panel
	// being open in several places at once makes it the ordinary case.
	if !t.prevAt.IsZero() && now.Sub(t.prevAt) < minCPUWindow {
		out := make(map[string]Usage, len(paneOf))
		for id, pid := range paneOf {
			if u, ok := t.last[pid]; ok {
				out[id] = u
			}
		}
		return out
	}

	// The table is read only once the cache has said no. It was read first,
	// on every call: a whole walk of /proc -- 7 ms and 1.8 MB measured on a
	// box with a few hundred processes -- to then answer from the cache,
	// once a second per share link watching it. Under the lock, so two
	// callers arriving together walk it once between them.
	stats := readProcTable()
	children := make(map[int][]int, len(stats))
	for pid, st := range stats {
		if st.ppid != pid {
			children[st.ppid] = append(children[st.ppid], pid)
		}
	}

	elapsed := now.Sub(t.prevAt).Seconds()
	haveprev := !t.prevAt.IsZero()

	// Who owns what. The panes' trees first; then the processes that left
	// them, which a walk from the pane can never reach again once their
	// parent has exited and they have been handed to init. That is not a
	// corner: `cmd &` from a shell that then returns, nohup, a dev server an
	// agent started and moved on from -- the monitor showed none of it, and
	// three busy loops leaked by a test ran at a core each for two days in a
	// session that read idle.
	taken := make(map[int]bool, len(stats))
	members := make(map[string][]member, len(paneOf))
	for id, pid := range paneOf {
		if _, alive := stats[pid]; !alive {
			continue
		}
		walkInto(pid, stats, children, taken, func(cpid int) {
			members[id] = append(members[id], member{pid: cpid})
		})
	}
	for id, roots := range t.claimDetached(stats, taken, paneOf) {
		for _, root := range roots {
			walkInto(root, stats, children, taken, func(cpid int) {
				members[id] = append(members[id], member{pid: cpid, detached: true})
			})
		}
	}

	fresh := make(map[int]Usage, len(paneOf))
	out := make(map[string]Usage, len(paneOf))
	ncpu := float64(onlineCPUCount())

	for id, pid := range paneOf {
		if _, alive := stats[pid]; !alive {
			continue
		}
		u := Usage{}
		var procs []ProcUsage
		for _, m := range members[id] {
			cpid, st := m.pid, stats[m.pid]
			u.RSS += st.rss
			u.Procs++

			proc := ProcUsage{PID: cpid, Start: st.start, Name: st.comm, RSS: st.rss, Detached: m.detached}
			if haveprev && elapsed > 0 {
				// A pid the previous sample did not see at all was born inside
				// this window, so every tick it has was spent in it -- a
				// compiler that lived for one second is most of a build.
				var used uint64
				if before, seen := t.prevProc[cpid]; !seen {
					used = st.ticks
				} else if st.ticks >= before {
					used = st.ticks - before
				}
				proc.CPUPercent = float64(used) / clockTicks / elapsed / ncpu * 100
				if proc.CPUPercent > 100 {
					proc.CPUPercent = 100
				}
			}
			procs = append(procs, proc)
		}
		// The session's share is the sum of its processes' shares over the
		// window, not the difference between two tree totals. The totals
		// were how this was done, and they are wrong both ways once
		// membership moves: a detached process first found brings its whole
		// lifetime's ticks into the difference, and one exiting takes its
		// ticks out, which read as a tree that did nothing at all.
		for _, p := range procs {
			u.CPUPercent += p.CPUPercent
		}
		if u.CPUPercent > 100 {
			u.CPUPercent = 100
		}
		// CPU first, RSS to break a tie -- a quiet tree still names something
		// rather than an arbitrary /proc directory order, and a busy one names
		// the process actually responsible rather than merely the largest.
		sort.Slice(procs, func(i, j int) bool {
			if procs[i].CPUPercent != procs[j].CPUPercent {
				return procs[i].CPUPercent > procs[j].CPUPercent
			}
			return procs[i].RSS > procs[j].RSS
		})
		if len(procs) > topProcs {
			procs = procs[:topProcs]
		}
		// Only for the few that are shown: one more read each, and not one
		// for every process in every tree on every sample.
		for i := range procs {
			procs[i].Cmd = displayCommand(readCmdline(procs[i].PID))
		}
		u.Top = procs
		fresh[pid] = u
		out[id] = u
	}

	nextProc := make(map[int]uint64, len(stats))
	for pid, st := range stats {
		nextProc[pid] = st.ticks
	}

	t.prevAt = now
	t.last = fresh
	t.prevProc = nextProc
	return out
}

// member is one process in a session's reading.
type member struct {
	pid      int
	detached bool
}

// walkInto visits a pid and everything under it that no earlier walk has
// taken, and takes them.
//
// The shared set does two jobs. /proc is read without a lock, so a process can
// be reparented between reading its stat and reading its children's, and a
// cycle in the ppid graph is then representable even though the kernel's real
// tree has none; without a visited set the walk does not terminate. And it is
// what keeps a process counted once: a detached subtree claimed by its
// environment must not also be counted by a pane that happens to reach it.
func walkInto(root int, stats map[int]procStat, children map[int][]int, taken map[int]bool, visit func(pid int)) {
	stack := []int{root}
	for len(stack) > 0 {
		pid := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if taken[pid] {
			continue
		}
		if _, ok := stats[pid]; !ok {
			continue
		}
		taken[pid] = true
		visit(pid)
		stack = append(stack, children[pid]...)
	}
}

// sessionEnv is the variable every session's pane is started with; see
// hooks.SessionEnv. A process keeps it through `&`, nohup and setsid, which
// is why it can say where a process came from after its parent is gone.
const sessionEnv = "VIBEPANEL_SESSION_ID="

// claimDetached finds, for each session, the processes outside every pane's
// tree that were started from it: the roots of the subtrees whose environment
// names the session. Only sessions in paneOf count, so a session id left in
// the environment of a process from a test harness's own panel, or from a
// session since deleted, claims nothing.
//
// Each process's environment is read once in its life (by pid and start
// time), and only for processes the pane walks did not reach -- which on a
// steady machine is the same few hundred daemons every time, all already
// cached. Another user's is unreadable and caches as nobody's.
func (t *TreeSampler) claimDetached(stats map[int]procStat, taken map[int]bool, paneOf map[string]int) map[string][]int {
	live := make(map[string]bool, len(paneOf))
	for id := range paneOf {
		live[id] = true
	}
	next := make(map[procKey]string, len(t.owner))
	ownerOf := func(pid int) string {
		st, ok := stats[pid]
		if !ok {
			return ""
		}
		k := procKey{pid, st.start}
		if id, cached := next[k]; cached {
			return id
		}
		id, cached := t.owner[k]
		if !cached {
			id = readSessionEnv(pid)
		}
		next[k] = id
		return id
	}
	out := map[string][]int{}
	for pid, st := range stats {
		// Kernel threads have no environment and are all under kthreadd.
		if taken[pid] || pid == 2 || st.ppid == 2 {
			continue
		}
		id := ownerOf(pid)
		if id == "" || !live[id] {
			continue
		}
		// A root: its parent is not from the same session. Anything under it
		// comes with it in the walk, environment or not.
		if !taken[st.ppid] && ownerOf(st.ppid) == id {
			continue
		}
		out[id] = append(out[id], pid)
	}
	t.owner = next
	return out
}

// readSessionEnv is the session id in a process's environment, or "".
func readSessionEnv(pid int) string {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/environ")
	if err != nil {
		return ""
	}
	for _, kv := range strings.Split(string(b), "\x00") {
		if strings.HasPrefix(kv, sessionEnv) {
			return kv[len(sessionEnv):]
		}
	}
	return ""
}

// readCmdline is a process's argv, or nil for a kernel thread or one that
// has gone.
func readCmdline(pid int) []string {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
	if err != nil || len(b) == 0 {
		return nil
	}
	return strings.Split(strings.TrimRight(string(b), "\x00"), "\x00")
}

type procStat struct {
	ppid  int
	ticks uint64 // utime + stime
	rss   uint64 // bytes
	comm  string
	// start is field 22, starttime, in clock ticks since boot. With the pid it
	// names one process for good: a pid is reused, a pid and its start time
	// are not, which is what a kill aimed at "the process the person saw"
	// has to check before it sends anything.
	start uint64
}

// Proc is one row of the process table.
type Proc struct {
	PID   int
	PPID  int
	Comm  string
	Start uint64
	RSS   uint64
	Ticks uint64
}

// ProcTable reads every process once.
func ProcTable() map[int]Proc {
	stats := readProcTable()
	out := make(map[int]Proc, len(stats))
	for pid, st := range stats {
		out[pid] = Proc{PID: pid, PPID: st.ppid, Comm: st.comm, Start: st.start, RSS: st.rss, Ticks: st.ticks}
	}
	return out
}

// ReadProc reads one process, for the check made immediately before acting on
// it.
func ReadProc(pid int) (Proc, bool) {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return Proc{}, false
	}
	st, ok := parseStat(string(b))
	if !ok {
		return Proc{}, false
	}
	return Proc{PID: pid, PPID: st.ppid, Comm: st.comm, Start: st.start, RSS: st.rss, Ticks: st.ticks}, true
}

// ClockTicks is USER_HZ; see clockTicks.
const ClockTicks = clockTicks

// readProcTable is a variable so a test can count the walks.
var readProcTable = readProcTableOS

func readProcTableOS() map[int]procStat {
	dir, err := os.Open("/proc")
	if err != nil {
		return nil
	}
	defer dir.Close()
	names, err := dir.Readdirnames(-1)
	if err != nil {
		return nil
	}
	out := make(map[int]procStat, len(names))
	for _, name := range names {
		pid, err := strconv.Atoi(name)
		if err != nil {
			continue
		}
		// A process exiting between the listing and the read is ordinary, not
		// an error worth reporting anywhere.
		b, err := os.ReadFile("/proc/" + name + "/stat")
		if err != nil {
			continue
		}
		if st, ok := parseStat(string(b)); ok {
			out[pid] = st
		}
	}
	return out
}

// parseStat pulls ppid, cpu time and rss out of one /proc/<pid>/stat line.
//
// Field 2 is the executable name in parentheses and it is not escaped: a
// process can be called "(foo) bar)" and Chromium's renderers routinely carry
// spaces. Splitting the line on whitespace therefore shifts every field after
// it, which is the classic way this parse goes wrong -- silently, since the
// numbers it then reads are still numbers. Everything after the *last* ')' is
// fixed-position, so that is where parsing starts.
func parseStat(line string) (procStat, bool) {
	end := strings.LastIndex(line, ")")
	if end < 0 || end+2 >= len(line) {
		return procStat{}, false
	}
	// Fields from here are numbered as in proc(5) minus the first two: index 0
	// is state (field 3), so ppid is 1, utime is 11, stime is 12, rss is 21.
	f := strings.Fields(line[end+2:])
	if len(f) < 22 {
		return procStat{}, false
	}
	ppid, err := strconv.Atoi(f[1])
	if err != nil {
		return procStat{}, false
	}
	utime, err1 := strconv.ParseUint(f[11], 10, 64)
	stime, err2 := strconv.ParseUint(f[12], 10, 64)
	pages, err3 := strconv.ParseUint(f[21], 10, 64)
	start, err4 := strconv.ParseUint(f[19], 10, 64)
	if err1 != nil || err2 != nil || err3 != nil || err4 != nil {
		return procStat{}, false
	}
	comm := ""
	if open := strings.Index(line, "("); open >= 0 && open < end {
		comm = line[open+1 : end]
	}
	return procStat{ppid: ppid, ticks: utime + stime, rss: pages * uint64(os.Getpagesize()), comm: comm, start: start}, true
}

// ProcReadable says whether per-process sampling is possible at all here.
//
// Same reasoning as CPUReadable on the machine sample: a UI that cannot tell
// "no reading yet" from "this platform has no /proc" renders "sampling…"
// forever on every Mac.
func ProcReadable() bool {
	_, err := os.Stat("/proc/self/stat")
	return err == nil
}
