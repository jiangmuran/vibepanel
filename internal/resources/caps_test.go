package resources

import (
	"context"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jiangmuran/vibepanel/internal/cgroup"
)

// grow runs one leaf's allocations against its limit the way the kernel would,
// a tick at a time, and says what it ended up holding.
func grow(pool uint64, leaves map[string]leafUse, name string, step uint64, ticks int) uint64 {
	for range ticks {
		for n, c := range leafCaps(pool, leaves) {
			u := leaves[n]
			u.Cap = c
			leaves[n] = u
		}
		u := leaves[name]
		u.Held = min(u.Held+step, pool)
		if u.Cap > 0 {
			u.Held = min(u.Held, u.Cap)
		}
		leaves[name] = u
	}
	return leaves[name].Held
}

// The same rule on a 1 GiB board and a 2 TiB server: a session that grows
// without end stops short of what the others hold, and a real job gets nearly
// everything nobody is using.
func TestASessionStopsShortOfTheOthersOnEveryMachine(t *testing.T) {
	for _, tc := range []struct {
		name         string
		pool, others uint64
		least        uint64 // percent of the free part a real job must be able to have
	}{
		{"1 GiB board", 600 * mib, 150 * mib, 80},
		{"2 GiB board", 1400 * mib, 400 * mib, 80},
		{"4 GiB", 3 * gib, 1 * gib, 85},
		{"44 GiB", 38 * gib, 18 * gib, 90},
		{"256 GiB", 230 * gib, 20 * gib, 95},
		{"2 TiB", 1900 * gib, 100 * gib, 99},
	} {
		leaves := map[string]leafUse{"s-job": {Held: 10 * mib}}
		for i := range 4 {
			leaves["s-"+strconv.Itoa(i)] = leafUse{Held: tc.others / 4}
		}
		got := grow(tc.pool, leaves, "s-job", tc.pool/20, 200)
		free := tc.pool - tc.others
		if got+tc.others > tc.pool-cushion(tc.pool)/2 {
			t.Errorf("%s: a job reached %d MiB, leaving the others %d MiB of room", tc.name, got/mib, (tc.pool-tc.others-got)/mib)
		}
		if got < free/100*tc.least {
			t.Errorf("%s: a job could have only %d of %d MiB free", tc.name, got/mib, free/mib)
		}
	}
}

func TestASessionAloneHasThePool(t *testing.T) {
	got := leafCaps(8*gib, map[string]leafUse{"s-a": {Held: gib}, otherLeaf: {}})
	if got["s-a"] != 0 {
		t.Errorf("limited to %d with nobody to protect", got["s-a"])
	}
}

// A 25 GiB job that was there first keeps what it holds when a neighbour
// grows; it is the neighbour that stops.
func TestAJobKeepsWhatItHoldsWhenANeighbourGrows(t *testing.T) {
	const pool = 38 * gib
	leaves := map[string]leafUse{"s-job": {Held: 25 * gib}, "s-new": {Held: 100 * mib}}
	got := grow(pool, leaves, "s-new", 2*gib, 100)
	if c := leaves["s-job"].Cap; c < 25*gib+cushion(pool)/2 {
		t.Errorf("the job's limit fell to %d MiB, with 25 GiB held", c/mib)
	}
	if got > 13*gib-cushion(pool) {
		t.Errorf("the neighbour reached %d MiB", got/mib)
	}
}

// A limit that gives room above what is held, recomputed every tick, is a
// limit that follows the thing it limits.
func TestALimitDoesNotFollowTheSessionUp(t *testing.T) {
	const pool = 10 * gib
	c := cushion(pool)
	leaves := map[string]leafUse{
		"s-a": {Held: 6 * gib, Cap: 6 * gib},
		"s-b": {Held: 5 * gib, Cap: 5 * gib},
	}
	if got := leafCaps(pool, leaves); got["s-a"] != 6*gib || got["s-b"] != 5*gib {
		t.Errorf("limits moved to %v", got)
	}
	// With no limit yet, in a pool already promised twice over: what it holds
	// and a little, not a whole cushion nobody has.
	leaves["s-a"] = leafUse{Held: 6 * gib}
	if got := leafCaps(pool, leaves)["s-a"]; got != 6*gib+c/4 {
		t.Errorf("first limit %d", got)
	}
}

// A job has taken everything it may. The session started next has the cushion,
// and the two together still fit: overcommitting here is what ends the job.
func TestANewSessionCanStartBesideAJobThatTookEverything(t *testing.T) {
	for pool, least := range map[uint64]uint64{600 * mib: 64 * mib, 3 * gib: 250 * mib, 38 * gib: gib, 1900 * gib: 2 * gib} {
		leaves := map[string]leafUse{"s-big": {Held: mib}, "s-sh": {Held: mib}}
		big := grow(pool, leaves, "s-big", pool/10, 100)
		leaves["s-new"] = leafUse{}
		got := leafCaps(pool, leaves)["s-new"]
		if got < least || big+got > pool {
			t.Errorf("pool %d MiB: beside %d, a new session may have %d MiB", pool/mib, big/mib, got/mib)
		}
	}
}

// Program text counts, or the neighbour takes it; a 30 GiB model mapped from
// disk does not, or nobody else may have anything.
func TestMappedFilesCountOnlySoFar(t *testing.T) {
	const pool = 38 * gib
	with := leafCaps(pool, map[string]leafUse{"s-a": {Held: gib}, "s-m": {Held: gib, Mapped: 30 * gib}})["s-a"]
	if want := uint64(pool - gib - mappedCounts - cushion(pool)); with != want {
		t.Errorf("beside a mapped model: %d, want %d", with, want)
	}
}

// 2026-12-17: the host short, the sessions at their limit, and the floor
// handing out another 256 MiB every tick.
func TestTheBudgetDoesNotFollowTheSessionsIntoTheReserve(t *testing.T) {
	const total = 44 * gib
	cur := uint64(30 * gib)
	for range 50 {
		// Held fills whatever the limit allows, and the host has under its reserve.
		cur = Budget(Presets[Performance], total, gib, cur, 41*gib, cur)
	}
	if cur != 30*gib {
		t.Errorf("the budget climbed to %d MiB", cur/mib)
	}
	// Once the host has room again, so do the sessions.
	if got := Budget(Presets[Performance], total, 10*gib, 30*gib, 41*gib, cur); got <= 30*gib {
		t.Errorf("stuck at %d MiB with 10 GiB available", got/mib)
	}
}

func TestTmuxMinCoversWhatTheServerHolds(t *testing.T) {
	if got := tmuxMin(658*mib, 44*gib); got < 658*mib {
		t.Errorf("a 658 MiB server is protected to %d MiB", got/mib)
	}
	if got := tmuxMin(5*mib, gib); got != 64*mib {
		t.Errorf("1 GiB board: %d MiB", got/mib)
	}
	if got := tmuxMin(5*mib, 44*gib); got != 256*mib {
		t.Errorf("44 GiB: %d MiB", got/mib)
	}
	if got := tmuxMin(2*gib, 4*gib); got != gib {
		t.Errorf("bound: %d MiB", got/mib)
	}
}

func TestLeafStall(t *testing.T) {
	const lim = 10 * gib
	for _, tc := range []struct {
		name                        string
		current, held               uint64
		refaults, mem, io, compacts float64
		want                        float64
	}{
		{"not at its limit", 8 * gib, 8 * gib, 5000, 50, 50, 0, 0},
		{"memory", lim, 9 * gib, 0, 30, 60, 0, 30},
		{"thrashing from disk", lim, 5 * gib, 5000, 30, 60, 0, 60},
		{"compaction beside a cache", lim, 3 * gib, 0, 30, 0, 1500, 0},
		{"compaction, and really full", lim, lim, 0, 30, 0, 1500, 30},
	} {
		if got := leafStall(tc.current, tc.held, lim, tc.refaults, tc.mem, tc.io, tc.compacts); got != tc.want {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
	if got := leafStall(lim, lim, 0, 5000, 50, 50, 0); got != 0 {
		t.Errorf("no limit: %v", got)
	}
}

// The pool is calm, the machine is calm, and one session is stuck at its own
// limit holding far less than half of the pool. It is still the one to name,
// and in a mode that acts, the one to act on.
func TestASessionStalledAtItsOwnLimitIsTheOneAskedAbout(t *testing.T) {
	_, g, _, child := oneSession(t)
	r := Reading{Total: total48, Available: 20 * gib, PoolMax: 40 * gib, PoolCurrent: 38 * gib, PoolHeld: 36 * gib}
	s := []SessionView{
		{ID: "big", TmuxName: "vp_big", Held: 30 * gib},
		{ID: "a", TmuxName: "vp_a", Held: 5 * gib, stall: 40},
	}
	level, reason := withSession(OK, "", stalledSession(s))
	if level != Critical || reason != ReasonStall {
		t.Fatalf("%v %v", level, reason)
	}
	now := time.Now()
	g.tickDecide(now, Presets[Performance], level, reason, r, s)
	if a := g.View().Alert; a == nil || a.SessionID != "a" || a.AutoAt != 0 {
		t.Fatalf("performance: %+v", a)
	}
	bal := Presets[Balanced]
	g.tickDecide(now, bal, level, reason, r, s)
	if a := g.View().Alert; a == nil || a.SessionID != "a" || a.AutoAt == 0 {
		t.Fatalf("balanced: %+v", a)
	}
	g.tickDecide(now.Add(time.Duration(bal.GraceSeconds+1)*time.Second), bal, level, reason, r, s)
	waitGone(t, child)
}

// Against the kernel: a session grows without end beside one that holds more
// than it ever will. The pool's limit alone has the kernel take the larger.
func TestTheKernelEndsTheSessionThatGrewAndNotTheLargerOne(t *testing.T) {
	userManager(t)
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("no python3")
	}
	ctx := context.Background()
	tag := strconv.Itoa(os.Getpid())
	scope := cgroup.ScopeName(cgroup.User, os.Getuid(), "gocaps-"+tag)
	t.Cleanup(func() {
		_ = exec.Command("systemctl", "--user", "kill", "--signal=KILL", scope).Run()
		_ = exec.Command("systemctl", "--user", "stop", scope).Run()
	})
	// Waits to be told, so that every byte is allocated in its session's leaf.
	const py = `import sys,time,os
while not os.path.exists(sys.argv[1]): time.sleep(0.05)
a=[]
while len(a)*8<int(sys.argv[2]): a.append(bytearray(b"x"*(8<<20))); time.sleep(0.02)
time.sleep(600)`
	dir := t.TempDir()
	server := startUnit(t, "vp-gocaps-server-"+tag, "sleep", "600")
	big := startUnit(t, "vp-gocaps-big-"+tag, "python3", "-c", py, dir+"/big", "360")
	runaway := startUnit(t, "vp-gocaps-run-"+tag, "python3", "-c", py, dir+"/run", "4000")
	a := Adoption{Manager: cgroup.User, Scope: scope, OwnerUID: -1, OwnerGID: -1,
		Props: cgroup.ScopeProps{MemoryMax: 1 << 30, NoSwap: true}}
	if err := a.Adopt(ctx, server, []int{big, runaway}); err != nil {
		t.Fatal(err)
	}
	l, err := Find(scope, server)
	if err != nil {
		t.Fatal(err)
	}
	if err := l.Build(server); err != nil {
		t.Fatal(err)
	}
	l.Sort([]Pane{{TmuxName: "vp_big", PID: big}, {TmuxName: "vp_run", PID: runaway}}, server, LazyProcs())
	if err := l.Pool.SetUint("memory.max", 640*mib); err != nil {
		t.Fatal(err)
	}
	g := New(Env{})
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			g.applyCaps(&l)
			select {
			case <-stop:
				return
			case <-time.After(200 * time.Millisecond):
			}
		}
	}()

	if err := os.WriteFile(dir+"/big", nil, 0o600); err != nil {
		t.Fatal(err)
	}
	bigLeaf, _ := l.Session("vp_big")
	holds := func() uint64 { h, _ := held(bigLeaf); return h }
	for end := time.Now().Add(20 * time.Second); holds() < 355*mib && time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
	}
	if holds() < 355*mib {
		t.Fatalf("the neighbour holds %d MiB", holds()/mib)
	}
	if err := os.WriteFile(dir+"/run", nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for end := time.Now().Add(60 * time.Second); alive(runaway) && alive(big) && time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
	}
	if !alive(big) {
		t.Fatal("the kernel ended the neighbour that was doing nothing")
	}
	if alive(runaway) {
		t.Fatal("nothing stopped the session that grew")
	}
	if ev, _ := l.Pool.KeyValues("memory.events.local"); ev["max"] > 0 {
		t.Errorf("the pool reached its own limit %d times: everybody was made to wait", ev["max"])
	}
}

// An upgrade finds the server in the pool, where the previous version put it.
func TestAServerInThePoolIsMovedOutOfIt(t *testing.T) {
	userManager(t)
	tag := strconv.Itoa(os.Getpid())
	scope := cgroup.ScopeName(cgroup.User, os.Getuid(), "goold-"+tag)
	t.Cleanup(func() {
		_ = exec.Command("systemctl", "--user", "kill", "--signal=KILL", scope).Run()
		_ = exec.Command("systemctl", "--user", "stop", scope).Run()
	})
	server := startUnit(t, "vp-goold-server-"+tag, "sleep", "600")
	a := Adoption{Manager: cgroup.User, Scope: scope, OwnerUID: -1, OwnerGID: -1,
		Props: cgroup.ScopeProps{MemoryMax: 1 << 30, NoSwap: true}}
	if err := a.Adopt(context.Background(), server, nil); err != nil {
		t.Fatal(err)
	}
	l, err := Find(scope, server)
	if err != nil {
		t.Fatal(err)
	}
	if err := l.Build(server); err != nil {
		t.Fatal(err)
	}
	if err := l.oldTmux().Ensure(); err != nil {
		t.Fatal(err)
	}
	if err := l.oldTmux().Move(server); err != nil {
		t.Fatal(err)
	}
	if err := l.Build(server); err != nil {
		t.Fatal(err)
	}
	if rel, _ := cgroup.Of(server); strings.TrimPrefix(rel, l.Scope.Rel()) != "/tmux" {
		t.Errorf("server in %s", rel)
	}
	if l.oldTmux().Exists() {
		t.Error("the old leaf was left behind")
	}
}

func TestAKillBeforeTheFirstTickIsReported(t *testing.T) {
	for _, tc := range []struct {
		name string
		made time.Duration // relative to the panel's start
		want int
	}{{"a new session", 5 * time.Second, 1}, {"one from before a restart", -time.Hour, 0}} {
		l, leaf := fakePool(t)
		if err := os.WriteFile(string(leaf)+"/memory.events.local", []byte("oom_kill 4\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		w := &world{}
		g := New(w.env())
		w.sessions = []SessionMeta{{ID: "a", TmuxName: "vp_a", CreatedAt: g.t.started.Add(tc.made).Unix()}}
		for i := range 2 {
			g.readSessions(l, g.roster(), time.Now().Add(time.Duration(i)*time.Second), 0)
		}
		if n := w.emits(); n != tc.want {
			t.Errorf("%s: reported %d times, want %d", tc.name, n, tc.want)
		}
	}
}

// Both orders of the race between the panel's move and tmux's.
func TestAPaneTmuxMovesAwayComesBackAndHasItsLimit(t *testing.T) {
	userManager(t)
	ctx := context.Background()
	tag := strconv.Itoa(os.Getpid())
	scope := cgroup.ScopeName(cgroup.User, os.Getuid(), "gospawn-"+tag)
	server := startUnit(t, "vp-gospawn-server-"+tag, "sleep", "600")
	a := Adoption{Manager: cgroup.User, Scope: scope, OwnerUID: -1, OwnerGID: -1,
		Props: cgroup.ScopeProps{MemoryMax: 1 << 30, NoSwap: true}}
	t.Cleanup(func() { _ = exec.Command("systemctl", "--user", "stop", scope).Run() })
	if err := a.Adopt(ctx, server, nil); err != nil {
		t.Fatal(err)
	}
	l, err := Find(scope, server)
	if err != nil {
		t.Fatal(err)
	}
	if err := l.Build(server); err != nil {
		t.Fatal(err)
	}
	if err := l.Pool.SetUint("memory.max", 640*mib); err != nil {
		t.Fatal(err)
	}
	// Somebody to be protected from it.
	neighbour := startUnit(t, "vp-gospawn-n-"+tag, "sh", "-c", "while :; do sleep 0.05; done")
	g := New(Env{Manager: cgroup.User})
	g.layout = &l
	g.Place("vp_n", neighbour)
	nLeaf, _ := l.Session("vp_n")
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		if h, _ := held(nLeaf); h > 0 {
			break
		}
	}

	for _, first := range []string{"tmux", "panel"} {
		pane := startUnit(t, "vp-gospawn-"+first+"-"+tag, "sleep", "600")
		spawn := "tmux-spawn-" + first + tag + ".scope"
		t.Cleanup(func() { _ = exec.Command("systemctl", "--user", "stop", spawn).Run() })
		tmux := func() {
			if err := cgroup.StartScope(ctx, cgroup.User, spawn, []int{pane}, cgroup.ScopeProps{}); err != nil {
				t.Fatal(err)
			}
		}
		if first == "tmux" {
			tmux()
		}
		g.Place("vp_"+first, pane)
		leaf, _ := l.Session("vp_" + first)
		if limitOf(leaf) == 0 {
			t.Errorf("%s first: no limit on the session", first)
		}
		if first == "panel" {
			tmux()
		}
		in := func() bool { rel, _ := cgroup.Of(pane); return rel == leaf.Rel() }
		for end := time.Now().Add(time.Second); !in() && time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		}
		if !in() {
			rel, _ := cgroup.Of(pane)
			t.Errorf("%s first: the pane is in %s", first, rel)
		}
	}
}
