package httpapi

import (
	"sync"
	"time"

	"github.com/jiangmuran/vibepanel/internal/auth"
)

// collabState is what the panel knows about guests between requests: who has
// the screen open right now, and how fast each seat has been acting. Memory
// only, like the share viewer book: after a restart nobody is watching, which
// is true, and a counter that survived it would be a write per keypress.
type collabState struct {
	mu sync.Mutex
	// conns is every open screen socket, by seat.
	conns map[string]map[*collabConn]struct{}
	// buckets limit what each seat does, by seat and kind.
	buckets map[string]*collabBucket
	// claims throttles the two doors a guest knocks on before they have a
	// seat, by address: looking an invite up and claiming it. Separate from
	// the sign-in throttle so a guest fumbling a code never slows the owner's
	// own sign-in from the same network.
	claims *auth.Throttle
	// nextConn names each socket's viewer to the session manager.
	nextConn uint64
	// ending is why a seat is being taken away, written before its row is
	// deleted. An open screen that looks at the seat between the delete and
	// endSeat finds no row; without this it told the guest "ended" when the
	// owner had revoked it or it had expired.
	ending map[string]endNote
	// pruned is when idle buckets were last thrown away.
	pruned time.Time
	// recheck overrides collabRecheck. Tests stretch it, so that what ends
	// a screen promptly is seen to be the server saying so (endSeat) and not
	// the next look at the seat.
	recheck time.Duration
	// awayGrace overrides takeoverAwayGrace, for tests.
	awayGrace time.Duration
	// asks is a takeover waiting for the owner, by seat: one at a time, from
	// the socket that asked, and only for takeoverAskFor.
	asks map[string]takeoverAsk
	// driving is the socket that holds a session's grid by the owner's
	// leave, by seat.
	driving map[string]*collabConn
	// typed is when each seat last typed into a terminal, so the owner is
	// told when a guest starts typing and not at every key.
	typed map[string]time.Time
	// keys gathers each seat's keys for the owner's pages.
	keys keyBook
}

type takeoverAsk struct {
	conn *collabConn
	at   time.Time
}

// takeoverAskFor is how long a takeover request waits for the owner. A
// request the owner never saw is not one to grant an hour later, when the
// guest has gone to do something else and the window is a different size.
const takeoverAskFor = time.Minute

// typingQuiet is how long a seat must not have typed for its next key to
// be "started typing" to the owner.
const typingQuiet = 2 * time.Minute

type endNote struct {
	why string
	at  time.Time
}

// markEnding records why a seat is about to go, ahead of the delete.
func (c *collabState) markEnding(seatID, why string, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.init()
	for id, n := range c.ending {
		if now.Sub(n.at) > time.Minute {
			delete(c.ending, id)
		}
	}
	c.ending[seatID] = endNote{why: why, at: now}
}

// markOpenEnding records one reason for every seat with a screen open:
// taking everything back, where the ids are known only after the delete.
func (c *collabState) markOpenEnding(why string, now time.Time) {
	c.mu.Lock()
	ids := make([]string, 0, len(c.conns))
	for id := range c.conns {
		ids = append(ids, id)
	}
	c.mu.Unlock()
	for _, id := range ids {
		c.markEnding(id, why, now)
	}
}

// endingWhy is the reason recorded for a seat that has gone, or "".
func (c *collabState) endingWhy(seatID string) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if n, ok := c.ending[seatID]; ok && time.Since(n.at) <= time.Minute {
		return n.why
	}
	return ""
}

// takeoverAwayGrace is how long the owner may be gone before a takeover on a
// seat that types only while they are here is handed back. Without it, the
// owner's page reconnecting -- a laptop lid, a network change, the panel
// restarting -- took the grid back from a guest mid-sentence, and the
// owner, back a second later, had to be asked again.
const takeoverAwayGrace = 15 * time.Second

func (c *collabState) awayGraceFor() time.Duration {
	if c.awayGrace > 0 {
		return c.awayGrace
	}
	return takeoverAwayGrace
}

func (c *collabState) recheckEvery() time.Duration {
	if c.recheck > 0 {
		return c.recheck
	}
	return collabRecheck
}

// collabConn is one open guest screen. The socket's own goroutine is the
// only writer; these channels are how everything else reaches it.
type collabConn struct {
	seatID    string
	sessionID string
	// wake asks the socket to work out its status again and send it if it
	// changed: a level changed, a proposal was decided, a key was pressed.
	wake chan struct{}
	// end carries why the socket must close, once: "revoked", "ended".
	end  chan string
	once sync.Once
	// takeover carries the owner's answer to this socket's request, or the
	// owner taking the grid back: "allow", "deny", "end".
	takeover chan string
}

// maxScreensPerSeat is how many sockets one seat may hold: a phone and a
// laptop and a reload in flight. A seat is one person; past that it is a
// link being passed around, or a loop.
const maxScreensPerSeat = 3

func (c *collabState) init() {
	if c.conns == nil {
		c.conns = map[string]map[*collabConn]struct{}{}
		c.buckets = map[string]*collabBucket{}
		c.ending = map[string]endNote{}
		c.asks = map[string]takeoverAsk{}
		c.driving = map[string]*collabConn{}
		c.typed = map[string]time.Time{}
		c.claims = auth.NewThrottle()
	}
}

// open registers a socket, or nil when the seat already holds as many as it
// may. first is whether it is the seat's only one: the owner's pages are told
// when a guest arrives, not every time a guest's tab reconnects.
func (c *collabState) open(seatID, sessionID string) (conn *collabConn, n uint64, first bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.init()
	if len(c.conns[seatID]) >= maxScreensPerSeat {
		return nil, 0, false
	}
	conn = &collabConn{seatID: seatID, sessionID: sessionID, wake: make(chan struct{}, 1), end: make(chan string, 1), takeover: make(chan string, 1)}
	if c.conns[seatID] == nil {
		c.conns[seatID] = map[*collabConn]struct{}{}
	}
	c.conns[seatID][conn] = struct{}{}
	c.nextConn++
	return conn, c.nextConn, len(c.conns[seatID]) == 1
}

// close forgets a socket; last is whether the seat has none left.
func (c *collabState) close(conn *collabConn) (last bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if a, ok := c.asks[conn.seatID]; ok && a.conn == conn {
		delete(c.asks, conn.seatID)
	}
	if c.driving[conn.seatID] == conn {
		delete(c.driving, conn.seatID)
	}
	if set := c.conns[conn.seatID]; set != nil {
		delete(set, conn)
		if len(set) == 0 {
			delete(c.conns, conn.seatID)
			return true
		}
	}
	return false
}

// here reports whether the seat has the screen open.
func (c *collabState) here(seatID string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.conns[seatID]) > 0
}

// ask records a takeover request from conn. False when the seat already
// holds the grid, or has a request out that is not this socket's.
func (c *collabState) ask(conn *collabConn, now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.init()
	if c.driving[conn.seatID] != nil {
		return false
	}
	if a, ok := c.asks[conn.seatID]; ok && a.conn != conn && now.Sub(a.at) < takeoverAskFor {
		return false
	}
	c.asks[conn.seatID] = takeoverAsk{conn: conn, at: now}
	return true
}

// withdraw drops conn's request, if it has one out.
func (c *collabState) withdraw(conn *collabConn) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if a, ok := c.asks[conn.seatID]; ok && a.conn == conn {
		delete(c.asks, conn.seatID)
	}
}

// asking reports whether the seat has a takeover request waiting.
func (c *collabState) asking(seatID string, now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	a, ok := c.asks[seatID]
	return ok && now.Sub(a.at) < takeoverAskFor
}

// answer delivers the owner's answer to a seat's request and forgets it.
// False when there is no request to answer: it expired, the guest closed the
// page, or somebody answered first.
func (c *collabState) answer(seatID, verdict string, now time.Time) bool {
	c.mu.Lock()
	a, ok := c.asks[seatID]
	if ok {
		delete(c.asks, seatID)
	}
	c.mu.Unlock()
	if !ok || now.Sub(a.at) >= takeoverAskFor {
		return false
	}
	a.conn.signal(verdict)
	return true
}

// setDriving records that conn holds the grid, or with nil that the seat
// does not.
func (c *collabState) setDriving(seatID string, conn *collabConn) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.init()
	if conn == nil {
		delete(c.driving, seatID)
		return
	}
	c.driving[seatID] = conn
}

// drivingConn is the socket holding the grid for a seat, or nil.
func (c *collabState) drivingConn(seatID string) *collabConn {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.driving[seatID]
}

// startedTyping records a key from a seat and reports whether it is the
// first after a quiet spell.
func (c *collabState) startedTyping(seatID string, now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.init()
	last, ok := c.typed[seatID]
	c.typed[seatID] = now
	return !ok || now.Sub(last) >= typingQuiet
}

// screens is how many sockets are open, for a test that wants to see one go.
func (c *collabState) screens(seatID string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.conns[seatID])
}

func (c *collabState) each(match func(*collabConn) bool, do func(*collabConn)) {
	c.mu.Lock()
	var hit []*collabConn
	for _, set := range c.conns {
		for conn := range set {
			if match(conn) {
				hit = append(hit, conn)
			}
		}
	}
	c.mu.Unlock()
	for _, conn := range hit {
		do(conn)
	}
}

func (conn *collabConn) poke() {
	select {
	case conn.wake <- struct{}{}:
	default:
	}
}

// signal hands the socket the owner's word on its takeover. One slot: a
// newer word replaces one not read yet, because only the latest is true.
func (conn *collabConn) signal(verdict string) {
	for {
		select {
		case conn.takeover <- verdict:
			return
		default:
		}
		select {
		case <-conn.takeover:
		default:
		}
	}
}

func (conn *collabConn) finish(why string) {
	conn.once.Do(func() { conn.end <- why })
}

// wakeSeat has every screen of one seat look at itself again.
func (c *collabState) wakeSeat(seatID string) {
	c.each(func(conn *collabConn) bool { return conn.seatID == seatID }, (*collabConn).poke)
}

// wakeSession has every screen on one session look again: its state moved,
// or the owner came or went.
func (c *collabState) wakeSession(sessionID string) {
	c.each(func(conn *collabConn) bool { return conn.sessionID == sessionID }, (*collabConn).poke)
}

func (c *collabState) wakeAll() {
	c.each(func(*collabConn) bool { return true }, (*collabConn).poke)
}

// endSeat closes every screen a seat has open, now, saying why. Revoking
// must not wait for the guest's next request: the screen is a stream, and a
// stream has no next request.
func (c *collabState) endSeat(seatID, why string) {
	c.each(func(conn *collabConn) bool { return conn.seatID == seatID }, func(conn *collabConn) { conn.finish(why) })
	c.mu.Lock()
	for kind := range collabLimits {
		delete(c.buckets, seatID+"|"+kind)
	}
	delete(c.asks, seatID)
	delete(c.typed, seatID)
	c.mu.Unlock()
	c.keys.forget(seatID)
}

// collabBucket is a token bucket: rate per second, burst at most.
type collabBucket struct {
	tokens float64
	at     time.Time
}

// Limits per seat. Keys are bursts by nature (down, down, enter), text is
// not; both are low enough that a script holding a seat cannot flood a pane,
// and high enough that a person never meets them.
var collabLimits = map[string]struct {
	rate  float64
	burst float64
}{
	"keys": {rate: 2, burst: 12},
	"text": {rate: 1.0 / 6, burst: 5},
	// Opening the screen attaches to the pane and can replay its history
	// from tmux; a seat opening and closing it in a loop would be a capture
	// of ten thousand lines each time. A person's reconnects are slower than
	// this, and the page backs off.
	"screen": {rate: 0.5, burst: 6},
	// Bytes typed into a terminal. A person typing is tens a second; a
	// pasted page is a few thousand once; a mouse reporting motion is a
	// few hundred a second while it moves. A program streaming into
	// somebody's pane is past all of that.
	"input": {rate: 4096, burst: 64 << 10},
	// Asking for the grid: the owner sees each one, so a seat asking in a
	// loop is a prompt in the owner's face in a loop.
	"takeover": {rate: 1.0 / 10, burst: 2},
}

// allow takes one token from the seat's bucket of that kind.
func (c *collabState) allow(seatID, kind string, now time.Time) bool {
	return c.allowN(seatID, kind, 1, now)
}

// allowN takes n tokens, or none: a frame of input is let through whole or
// not at all, never cut into the part that fitted.
func (c *collabState) allowN(seatID, kind string, n float64, now time.Time) bool {
	lim := collabLimits[kind]
	c.mu.Lock()
	defer c.mu.Unlock()
	c.init()
	// A seat deleted with its session never passes through endSeat, so its
	// buckets would stay until a restart. An idle bucket is a full one, and
	// a full one is the same as none.
	if now.Sub(c.pruned) > 10*time.Minute {
		for k, b := range c.buckets {
			if now.Sub(b.at) > 10*time.Minute {
				delete(c.buckets, k)
			}
		}
		c.pruned = now
	}
	key := seatID + "|" + kind
	b := c.buckets[key]
	if b == nil {
		b = &collabBucket{tokens: lim.burst, at: now}
		c.buckets[key] = b
	}
	b.tokens = min(lim.burst, b.tokens+now.Sub(b.at).Seconds()*lim.rate)
	b.at = now
	if b.tokens < n {
		return false
	}
	b.tokens -= n
	return true
}

func (c *collabState) throttle() *auth.Throttle {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.init()
	return c.claims
}
