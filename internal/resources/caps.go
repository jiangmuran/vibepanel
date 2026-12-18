package resources

import (
	"strings"

	"github.com/jiangmuran/vibepanel/internal/cgroup"
)

// A limit for each session, inside the pool's.
//
// The pool keeps the sessions off the panel. It did nothing to keep them off
// each other: on 2026-12-17 one session ran a 17 GiB script six times in five
// minutes, and each time it was the whole pool that reached its limit. Every
// session's program text was evicted and read back (load 141, 232 tasks
// blocked), and the kernel, choosing from the whole pool, twice ended a
// process in a session that had done nothing.
//
// With a limit of its own the session that grows is the one that stalls, and
// the only one the kernel may choose from.
//
// Not a share and not a number on the page. A fixed share is either too small
// for the one real 30 GiB job on a 44 GiB machine, or too large to protect
// anybody. The limit is whatever the others are not holding, so a job alone on
// the machine has nearly all of it and nobody has to say it is coming.

const (
	// cushionFraction of the pool stays out of any one session's reach: the
	// others' next allocation, the file pages they are running from, and what
	// the next session starts in. Bounded at both ends, because three percent of
	// a terabyte is 30 GiB withheld from the job the terabyte was bought for,
	// and three percent of two gigabytes is not enough to start anything. On a
	// small pool it is an eighth.
	cushionFraction = 32
	cushionFloor    = 256 * mib
	maxCushion      = 4 * gib
	// startCap is what a session may have while there is that much left, even
	// out of the cushion: it is what the cushion is for.
	//
	// Out of what is left, never as an entitlement. The first version gave each
	// session an equal share of the pool at least, which on a 640 MiB pool was
	// 320 beside a neighbour holding 360: the pool filled before the limit was
	// reached, and the kernel ended the neighbour.
	startCap = 256 * mib
	// minLeafCap is the least any leaf is given, so that a shell in a pool with
	// nothing left can still say so.
	minLeafCap = 64 * mib
	// mappedCounts is the most mapped file a session is credited with. It is
	// the program text it runs from, which must not be evicted for a
	// neighbour -- and for a model mapped from disk it is tens of gigabytes
	// the kernel can take back.
	mappedCounts = 256 * mib
)

// leafUse is what one leaf of the pool is using, as the caps count it.
type leafUse struct {
	// Held leaves only when a process does: anon, shmem, and the kernel's own
	// unreclaimable memory on the leaf's behalf.
	Held uint64
	// Mapped is file pages mapped into a process.
	Mapped uint64
	// Cap is the limit in force, 0 for none.
	Cap uint64
}

func cushion(pool uint64) uint64 {
	return min(max(pool/cushionFraction, min(cushionFloor, pool/8)), maxCushion)
}

// leafCaps is the memory.max each leaf should have under a pool of this size,
// 0 for no limit.
func leafCaps(pool uint64, leaves map[string]leafUse) map[string]uint64 {
	out := make(map[string]uint64, len(leaves))
	var all uint64
	need := func(u leafUse) uint64 { return u.Held + min(u.Mapped, mappedCounts, pool/16) }
	for _, u := range leaves {
		all += need(u)
	}
	keep := cushion(pool)
	for name, u := range leaves {
		others := all - need(u)
		// Alone in the pool there is nobody to protect, and the pool's limit
		// is the same limit.
		if pool == 0 || others == 0 {
			out[name] = 0
			continue
		}
		room := less(pool, others)
		// What it already holds is not taken back because a neighbour grew: the
		// kernel would have to kill to honour that, and it would be ending the
		// job that was there first. But never above the limit in force, or a
		// session at its limit would carry the limit up with it, a cushion
		// every tick.
		holds := u.Held + max(min(keep, less(room, u.Held)), keep/4)
		if u.Cap > 0 {
			holds = min(holds, u.Cap)
		}
		out[name] = min(max(less(room, keep), holds, min(startCap, room), minLeafCap), pool)
	}
	return out
}

// applyCaps gives every leaf of the pool its limit. Plugins' leaves and the
// unsorted one too: a process that cannot be traced to a session fills the
// pool as well as any other.
func (g *Governor) applyCaps(l *Layout) {
	if l == nil {
		return
	}
	pool := limitOf(l.Pool)
	names, err := l.Pool.Children()
	if err != nil {
		return
	}
	leaves := make(map[string]leafUse, len(names))
	for _, n := range names {
		if n != otherLeaf && !strings.HasPrefix(n, sessionLeaf) && !strings.HasPrefix(n, pluginLeaf) {
			continue
		}
		d := l.Pool.Child(n)
		st, err := d.KeyValues("memory.stat")
		if err != nil {
			if !d.Exists() {
				continue
			}
			// Unknown is not zero: every limit computed without this leaf would
			// be too high by what it holds. The limits in force stay.
			return
		}
		leaves[n] = leafUse{Held: unreclaimable(st), Mapped: st["file_mapped"], Cap: limitOf(d)}
	}
	for n, want := range leafCaps(pool, leaves) {
		cur := leaves[n].Cap
		if want == cur || (want != 0 && cur != 0 && absDiff(want, cur) < cushion(pool)/4) {
			continue
		}
		v := want
		if v == 0 {
			v = cgroup.Unlimited
		}
		// A leaf removed since the listing fails here, and has nothing to limit.
		_ = l.Pool.Child(n).SetLimit("memory.max", v)
	}
}

// unreclaimable is held plus the kernel memory charged to the cgroup that
// reclaim cannot free: page tables, stacks, socket buffers.
func unreclaimable(st map[string]uint64) uint64 {
	n := st["anon"] + st["shmem"] + st["sock"]
	if k, r := st["kernel"], st["slab_reclaimable"]; k > r {
		n += k - r
	}
	return n
}

// less is a-b, and 0 where b is the larger.
func less(a, b uint64) uint64 {
	if b > a {
		return 0
	}
	return a - b
}

func absDiff(a, b uint64) uint64 {
	if a > b {
		return a - b
	}
	return b - a
}

// leafStall is how stalled a session is at its own limit: 0 when it is not at
// it. The pool's "full" pressure says nothing about this any more -- it needs
// every task in the pool waiting, and the limit exists so that they are not.
//
// The same two exceptions as Reading.Stall, for one leaf. I/O counts only while
// pages come back from disk; and compaction excuses a stall unless pages do, or
// what the session holds is what fills it. A leaf full of cache is an ordinary
// leaf.
func leafStall(current, held, limit uint64, refaults, memFull, ioFull, compactions float64) float64 {
	if limit == 0 || current < limit/100*poolFullPercent {
		return 0
	}
	thrashing := refaults >= refaultRate
	if compactions >= compactRate && !thrashing && held < limit/10*9 {
		return 0
	}
	if thrashing && ioFull > memFull {
		return ioFull
	}
	return memFull
}

// stalledSession is the session most stalled at its own limit, or nil.
func stalledSession(sessions []SessionView) *SessionView {
	var worst *SessionView
	for i := range sessions {
		s := &sessions[i]
		if s.Frozen || s.stall < StallWarn || s.Held < responsibleFloor {
			continue
		}
		if worst == nil || s.stall > worst.stall {
			worst = s
		}
	}
	return worst
}

// withSession raises the level for a session stalled at its own limit. The
// pool and the machine can both be fine while it is.
func withSession(level Level, reason Reason, s *SessionView) (Level, Reason) {
	if s == nil {
		return level, reason
	}
	own := Warn
	if s.stall >= StallCritical {
		own = Critical
	}
	if own > level || (own == level && reason != ReasonStall) {
		return own, ReasonStall
	}
	return level, reason
}

// tmuxMin is the memory.min for the server's leaf: what the server has resident
// and a little more.
//
// It was a fixed 256 MiB, on the reasoning that history-limit bounds the
// server. It does, at 20,000 lines a session, and with two dozen sessions that
// was 658 MiB of scrollback. Protection covers a cgroup's usage from the first
// byte, whatever kind it is, so the scrollback -- which cannot be reclaimed
// with swap off -- used all of it and the server's own program text had none:
// a million refaults on a file set of 400 KiB.
func tmuxMin(rss, total uint64) uint64 {
	low := min(256*mib, total/16)
	return min(max(rss+rss/8, low), total/4)
}
