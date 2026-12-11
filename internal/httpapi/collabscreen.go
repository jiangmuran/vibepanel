package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"

	"github.com/jiangmuran/vibepanel/internal/collab"
	"github.com/jiangmuran/vibepanel/internal/session"
	"github.com/jiangmuran/vibepanel/internal/store"
	"github.com/jiangmuran/vibepanel/internal/ws"
)

// The guest's screen: the owner's pane, the seat's status, and -- for a
// drive seat -- the guest's keyboard and mouse.
//
// A socket of its own rather than the panel's /ws. /ws is a protocol with
// paste, resize, take-control and subscription frames in it, and "the
// terminal socket, except a guest may not use these" is a list somebody has
// to keep. This one has three things a guest may send, and only a seat whose
// level can type may send any of them: every other level gets the socket
// closed with a policy violation on its first frame, as when it had no read
// side at all.
//
// Guest to server, for a drive seat:
//
//	binary                       bytes typed into the pane, as a device of
//	                             the owner's types them (CapType)
//	{"t":"size","cols","rows"}   the guest's window, in cells; applied only
//	                             while the guest holds the grid
//	{"t":"takeover"}             ask the owner for the grid (CapTakeover)
//	{"t":"release"}              give it back, or withdraw the request
//	{"t":"scheme","dark"}        the page's light or dark; the session's
//	                             palette only while the guest holds the grid
//
// Server to guest, text frames are JSON:
//
//	{"t":"status", ...}          seatStatus, on open and whenever it changes
//	{"t":"reset","cols","rows"}  the screen restarts; replay follows
//	{"t":"size","cols","rows","controlling"}
//	                             the grid changed, and whether it is the guest's
//	{"t":"takeover","state"}     asked | on | denied | taken | away | none
//	{"t":"refused","why"}        typing was dropped: away | slow | level
//	{"t":"ended","why"}          the seat is over; the socket closes
//
// and binary frames are the pane's bytes, in order, after a reset.
//
// The guest is a background viewer of the session (SubscribeView with
// background set): it never claims the grid by arriving, so a guest opening
// the page never resizes the owner's terminal, and it never decides the
// palette the pane is told about. TestAGuestNeverTakesTheGrid holds that.
// The one way a guest's window becomes the grid is a takeover the owner
// allowed, and it ends with the grid handed back to the owner (Live.HandBack)
// rather than frozen at the guest's size. The palette travels with the grid
// both ways.

// collabRecheck is how often an open screen looks at its seat again: expiry,
// a level change made in another process, the owner coming or going. The
// owner's own actions wake it at once; this is the floor.
const collabRecheck = 2 * time.Second

// collabWriteTimeout bounds one frame to a guest. A guest that cannot take a
// frame in this long is dropped, not waited on: the owner's pane must never
// wait for anybody's network.
const collabWriteTimeout = 10 * time.Second

// maxGuestFrame is the largest frame a typing guest may send: a paste of a
// page. Bigger is not typing, and a seat cannot make the server hold more.
const maxGuestFrame = 64 << 10

// guestClientPrefix starts every guest's viewer id, so that handing a grid
// back can tell a guest's window from the owner's.
const guestClientPrefix = "collab:"

func notGuest(clientID string) bool { return !strings.HasPrefix(clientID, guestClientPrefix) }

type guestFrame struct {
	typ  websocket.MessageType
	data []byte
}

func (s *Server) handleSeatScreen(w http.ResponseWriter, r *http.Request) {
	sc := seatFrom(r)
	if !s.collab.allow(sc.seat.ID, "screen", time.Now()) {
		writeErrCode(w, http.StatusTooManyRequests, "slow", "opened too often; wait a moment")
		return
	}
	conn, n, first := s.collab.open(sc.seat.ID, sc.seat.SessionID)
	if conn == nil {
		writeErrCode(w, http.StatusTooManyRequests, "screens", "this seat has the screen open in too many places")
		return
	}
	defer func() {
		if s.collab.close(conn) {
			s.collabChanged(sc.seat.SessionID, collabKindChanged, "", "")
		}
	}()
	// No OriginPatterns: coder/websocket then accepts only a handshake whose
	// Origin is this host, which is what keeps a page elsewhere from opening
	// a guest's screen with the guest's cookie. Same reasoning as /ws.
	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionNoContextTakeover})
	if err != nil {
		return
	}
	defer c.CloseNow()
	c.SetReadLimit(maxGuestFrame)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	// The read side: frames go to the loop, which is the only thing that
	// knows the seat's level as it is now. A read error is the guest gone.
	in := make(chan guestFrame)
	go func() {
		defer cancel()
		for {
			typ, b, err := c.Read(ctx)
			if err != nil {
				return
			}
			select {
			case in <- guestFrame{typ, b}:
			case <-ctx.Done():
				return
			}
		}
	}()
	if first {
		s.collabChanged(sc.seat.SessionID, collabKindChanged, "", "")
	}

	g := &guestScreen{
		s: s, c: c, conn: conn, cookieHash: sc.cookieHash, seatID: sc.seat.ID,
		clientID: fmt.Sprintf("%s%s:%d", guestClientPrefix, sc.seat.ID, n),
		ip:       s.clientIP(r), in: in,
		// A socket opened by a seat that could type keeps being told why
		// its keys are dropped after the owner lowers it; one that never
		// could is not a keyboard, and its first frame ends it.
		typist: collab.Can(collab.Level(sc.seat.Level), collab.CapType),
	}
	g.keys = make(chan keystrokes, guestKeyQueue)
	defer close(g.keys)
	go func(clientID string, keys <-chan keystrokes) {
		for k := range keys {
			// An error is the pane gone, which the loop learns from the
			// attachment; nothing to tell the guest from here.
			_, _ = k.live.Write(clientID, k.data)
		}
	}(g.clientID, g.keys)
	why := g.run(ctx, sc.seat)
	if g.violation {
		_ = c.Close(websocket.StatusPolicyViolation, "this seat cannot send that")
		return
	}
	if why != "" {
		g.json(ctx, map[string]string{"t": "ended", "why": why})
		_ = c.Close(websocket.StatusNormalClosure, why)
		return
	}
	_ = c.Close(websocket.StatusNormalClosure, "")
}

type guestScreen struct {
	s          *Server
	c          *websocket.Conn
	conn       *collabConn
	cookieHash []byte
	seatID     string
	clientID   string
	ip         string
	last       []byte
	in         <-chan guestFrame
	typist     bool

	live *session.Live
	sub  *session.Subscriber
	// want is the guest's window in cells, as it last said.
	want [2]int
	// controlling is whether this socket holds the grid by the owner's
	// leave; handTo is the viewer that held it before, to give it back to.
	controlling bool
	handTo      string
	// retake is set when this socket held the grid and its subscription was
	// dropped for falling behind: the grid is taken again on resubscribing,
	// unless somebody else took it in between. See run.
	retake bool
	// awaySince is when the owner was first seen gone while this socket
	// held the grid; zero while they are here. See keepGrid.
	awaySince time.Time
	// dark is which way round the guest's palette is, as it last said; nil
	// until it has. Kept here and given to the session when the grid is
	// handed over, because the session's own record goes with the
	// subscription (Live.forgetSchemeLocked) and a guest dropped for falling
	// behind is subscribed again without saying it twice.
	dark *bool
	// refusedAt rate-limits telling the guest its keys were dropped, per
	// reason: one note a second is information, one per key is a flood, and
	// "away" a moment ago is no reason to keep quiet about "slow" now.
	refusedAt map[string]time.Time
	// violation is set when the guest sent what its seat may not: the
	// socket closes with a policy violation rather than an ending.
	violation bool
	// keys is the queue to the goroutine that writes the guest's typing
	// into the pane. Not written from the loop, which is what answers a
	// revoke: Live.Write goes to the attached tmux client's PTY, and while
	// that client has always kept reading in every measurement (800 KB into
	// a pane running `sleep` did not block), it reads only as fast as the
	// tmux server takes from it, and a revoke must not wait on either.
	keys chan keystrokes
	// lastOut is when the last output frame went to the guest. See gather.
	lastOut time.Time
}

type keystrokes struct {
	live *session.Live
	data []byte
}

// guestKeyQueue is how many frames of typing may wait for the pane. A pane
// that is not reading fills it, and then the guest is told "slow" rather
// than anything waiting on it.
const guestKeyQueue = 32

func (g *guestScreen) json(ctx context.Context, v any) bool {
	b, err := json.Marshal(v)
	if err != nil {
		return false
	}
	wctx, cancel := context.WithTimeout(ctx, collabWriteTimeout)
	defer cancel()
	return g.c.Write(wctx, websocket.MessageText, b) == nil
}

func (g *guestScreen) bytes(ctx context.Context, b []byte) bool {
	wctx, cancel := context.WithTimeout(ctx, collabWriteTimeout)
	defer cancel()
	return g.c.Write(wctx, websocket.MessageBinary, b) == nil
}

// status re-reads the seat and sends its status if it changed. Returns why
// the seat is over, or "".
//
// prev is the seat as last seen, handed back when the database cannot answer
// this second: that is not a revocation, and a zero seat in its place would
// re-attach to session "" at the next detach and end a live screen.
func (g *guestScreen) status(ctx context.Context, prev store.CollabSeat) (store.CollabSeat, string, bool) {
	now := time.Now().Unix()
	seat, err := g.s.DB.CollabSeatByCookie(ctx, g.cookieHash, now)
	if errors.Is(err, store.ErrNotFound) {
		return prev, g.whyGone(ctx, now), false
	}
	if err != nil {
		return prev, "", true
	}
	st, err := g.s.seatStatus(ctx, seat)
	if errors.Is(err, store.ErrNotFound) {
		return prev, "ended", false
	}
	if err != nil {
		return seat, "", true
	}
	b, err := json.Marshal(st)
	if err != nil {
		return seat, "", true
	}
	if !bytes.Equal(b, g.last) {
		g.last = b
		wctx, cancel := context.WithTimeout(ctx, collabWriteTimeout)
		werr := g.c.Write(wctx, websocket.MessageText, b)
		cancel()
		if werr != nil {
			return seat, "", false
		}
	}
	return seat, "", true
}

// whyGone tells the guest why a seat it was using is not there. Still in
// the table but past its time is "expired", which the sweep has not reached
// yet. Not in the table at all, with nobody having said "revoked" through
// endSeat, is the session going: its seats cascade with it.
func (g *guestScreen) whyGone(ctx context.Context, now int64) string {
	if why := g.s.collab.endingWhy(g.seatID); why != "" {
		return why
	}
	if row, err := g.s.DB.CollabSeatByID(ctx, g.seatID); err == nil && row.ExpiresAt <= now {
		return "expired"
	}
	return "ended"
}

// pause is the wait between losing the pane and attaching again, still
// answering a revoke or an expiry while it waits.
func (g *guestScreen) pause(ctx context.Context, seat store.CollabSeat) (string, bool) {
	if _, why, ok := g.status(ctx, seat); !ok {
		return why, false
	}
	select {
	case <-ctx.Done():
		return "", false
	case why := <-g.conn.end:
		return why, false
	case <-time.After(time.Second):
		return "", true
	}
}

// run serves the socket until the guest goes or the seat ends; the answer is
// why it ended, or "" when the guest simply left.
func (g *guestScreen) run(ctx context.Context, first store.CollabSeat) string {
	tick := time.NewTicker(g.s.collab.recheckEvery())
	defer tick.Stop()
	ping := time.NewTicker(30 * time.Second)
	defer ping.Stop()

	seat := first
	defer func() {
		if g.sub != nil {
			g.live.Unsubscribe(g.sub)
		}
	}()
	// After the unsubscribe is deferred, so it runs first: the grid goes
	// back to the owner before the guest leaves, never frozen at its size.
	defer func() {
		if g.controlling {
			g.handBack(context.Background(), seat, "")
		}
	}()

	if _, why, ok := g.status(ctx, seat); !ok {
		return why
	}
	for {
		// Attach when not attached: on open, after the pane's process ended
		// and was restarted, after the guest fell behind and was dropped.
		if g.sub == nil {
			sess, err := g.s.DB.GetSession(ctx, seat.SessionID)
			if errors.Is(err, store.ErrNotFound) {
				return "ended"
			}
			if err == nil && !sess.Exited && g.s.Manager != nil {
				if l, aerr := g.s.Manager.Attach(ctx, sess.ID, sess.TmuxName, sess.Cols, sess.Rows); aerr == nil {
					s, snap := l.SubscribeView(g.clientID, false, true, session.Resume{})
					g.live, g.sub = l, s
					if g.retake && !g.takeBack(ctx, seat) {
						return ""
					}
					cols, rows := l.Size()
					if !g.json(ctx, map[string]any{"t": "reset", "cols": cols, "rows": rows}) {
						return ""
					}
					for start := 0; start < len(snap.Data); start += 64 << 10 {
						if !g.bytes(ctx, snap.Data[start:min(start+64<<10, len(snap.Data))]) {
							return ""
						}
					}
				}
			}
		}
		var events <-chan session.Event
		if g.sub != nil {
			events = g.sub.Events
		}
		select {
		case <-ctx.Done():
			return ""
		case why := <-g.conn.end:
			return why
		case f := <-g.in:
			if !g.frame(ctx, seat, f) {
				return ""
			}
		case verdict := <-g.conn.takeover:
			if !g.takeover(ctx, seat, verdict) {
				return ""
			}
		case <-g.conn.wake:
			var why string
			var ok bool
			if seat, why, ok = g.status(ctx, seat); !ok {
				return why
			}
			if !g.keepGrid(ctx, seat) {
				return ""
			}
		case <-tick.C:
			var why string
			var ok bool
			if seat, why, ok = g.status(ctx, seat); !ok {
				return why
			}
			if !g.keepGrid(ctx, seat) {
				return ""
			}
		case <-ping.C:
			pctx, cancel := context.WithTimeout(ctx, collabWriteTimeout)
			err := g.c.Ping(pctx)
			cancel()
			if err != nil {
				return ""
			}
		case ev, ok := <-events:
			if ok {
				g.sub.Took(ev)
			}
			// One event, and whatever gathering its output read past: the
			// event after the batch, or the queue closing under it.
			for {
				next, why, keep := g.event(ctx, seat, ev, ok)
				if !keep {
					return why
				}
				if next == nil {
					break
				}
				ev, ok = next.ev, next.ok
			}
		}
	}
}

// frame handles one frame from the guest. False closes the socket.
func (g *guestScreen) frame(ctx context.Context, seat store.CollabSeat, f guestFrame) bool {
	level := collab.Level(seat.Level)
	if !collab.Can(level, collab.CapType) {
		if g.typist {
			return g.refuse(ctx, "level")
		}
		g.violation = true
		return false
	}
	if f.typ == websocket.MessageBinary {
		return g.typed(ctx, seat, f.data)
	}
	var msg struct {
		T    string `json:"t"`
		Cols int    `json:"cols"`
		Rows int    `json:"rows"`
		Dark *bool  `json:"dark"`
	}
	if json.Unmarshal(f.data, &msg) != nil {
		g.violation = true
		return false
	}
	switch msg.T {
	case "size":
		if msg.Cols < 20 || msg.Cols > 500 || msg.Rows < 5 || msg.Rows > 200 {
			return true
		}
		g.want = [2]int{msg.Cols, msg.Rows}
		// Passed on whether or not this socket holds the grid: Live.Resize
		// is what refuses a viewer that does not, and a second check here
		// would be one that could disagree with it.
		if g.live != nil {
			if err := g.live.Resize(g.clientID, msg.Cols, msg.Rows); err != nil {
				g.s.Log.Debug("guest resize", "err", err)
			}
		}
		return true
	case "scheme":
		// The guest's light or dark, for when the grid is theirs: the agent
		// in the pane asks the terminal its colours and draws for the
		// answer, and a guest who took control of a session the owner drives
		// in light got dark-theme text on a light page. Kept, and the
		// session's only while this socket drives (see "allow"). Not through
		// Manager.SetScheme, which also makes it the default for the next
		// session the owner attaches.
		if msg.Dark == nil {
			g.violation = true
			return false
		}
		d := *msg.Dark
		g.dark = &d
		if g.controlling && g.live != nil {
			g.live.SetScheme(g.clientID, d)
		}
		return true
	case "takeover":
		return g.ask(ctx, seat)
	case "release":
		if g.controlling {
			return g.handBack(ctx, seat, "none")
		}
		g.s.collab.withdraw(g.conn)
		g.s.collabChanged(seat.SessionID, collabKindChanged, "", "")
		return g.json(ctx, map[string]string{"t": "takeover", "state": "none"})
	}
	g.violation = true
	return false
}

// typed puts a guest's keys into the pane, as a device of the owner's would.
func (g *guestScreen) typed(ctx context.Context, seat store.CollabSeat, b []byte) bool {
	if len(b) == 0 {
		return true
	}
	if seat.OnlyOnline && !g.s.ownerHere() {
		return g.refuse(ctx, "away")
	}
	if g.sub == nil {
		return true
	}
	now := time.Now()
	if !g.s.collab.allowN(g.seatID, "input", float64(len(b)), now) {
		return g.refuse(ctx, "slow")
	}
	select {
	case g.keys <- keystrokes{live: g.live, data: b}:
	default:
		return g.refuse(ctx, "slow")
	}
	g.s.collabKeys(seat, keyGlyphs(b), now)
	// Not every key: the first after a quiet spell, which is when the owner
	// wants to know somebody else's hands are on the keyboard.
	if g.s.collab.startedTyping(g.seatID, now) {
		g.s.audit(ctx, "collab.typing", "", g.ip, fmt.Sprintf("seat=%s session=%s %s", seat.ID, seat.SessionID, seatName(seat)))
		g.s.collabChanged(seat.SessionID, collabKindTyping, seat.Label, "")
	}
	return true
}

// refuse tells the guest why its keys went nowhere, at most once a second.
func (g *guestScreen) refuse(ctx context.Context, why string) bool {
	now := time.Now()
	if now.Sub(g.refusedAt[why]) < time.Second {
		return true
	}
	if g.refusedAt == nil {
		g.refusedAt = map[string]time.Time{}
	}
	g.refusedAt[why] = now
	return g.json(ctx, map[string]string{"t": "refused", "why": why})
}

// ask puts the guest's takeover request in front of the owner.
func (g *guestScreen) ask(ctx context.Context, seat store.CollabSeat) bool {
	if !collab.Can(collab.Level(seat.Level), collab.CapTakeover) {
		return g.refuse(ctx, "level")
	}
	if g.controlling {
		return g.json(ctx, map[string]string{"t": "takeover", "state": "on"})
	}
	// Nobody to say yes: a request would wait for a minute and lapse.
	if !g.s.ownerHere() {
		return g.json(ctx, map[string]string{"t": "takeover", "state": "away"})
	}
	now := time.Now()
	if !g.s.collab.allow(g.seatID, "takeover", now) {
		return g.refuse(ctx, "slow")
	}
	if !g.s.collab.ask(g.conn, now) {
		return g.json(ctx, map[string]string{"t": "takeover", "state": "none"})
	}
	g.s.audit(ctx, "collab.takeover_asked", "", g.ip, fmt.Sprintf("seat=%s session=%s %s", seat.ID, seat.SessionID, seatName(seat)))
	g.s.collabChanged(seat.SessionID, collabKindTakeover, seat.Label, "")
	return g.json(ctx, map[string]string{"t": "takeover", "state": "asked"})
}

// takeover acts on the owner's word: allow, deny, or end.
func (g *guestScreen) takeover(ctx context.Context, seat store.CollabSeat, verdict string) bool {
	switch verdict {
	case "deny":
		return g.json(ctx, map[string]string{"t": "takeover", "state": "denied"})
	case "end":
		if !g.controlling {
			return true
		}
		return g.handBack(ctx, seat, "taken")
	case "allow":
		// Looked at again rather than trusted from when it was asked: the
		// level, the owner and the pane may all have moved in a minute.
		if g.controlling {
			return true
		}
		if !collab.Can(collab.Level(seat.Level), collab.CapTakeover) || g.sub == nil || !g.s.ownerHere() {
			return g.json(ctx, map[string]string{"t": "takeover", "state": "none"})
		}
		g.handTo = g.live.Controller()
		cols, rows := g.want[0], g.want[1]
		if cols == 0 {
			cols, rows = g.live.Size()
		}
		g.controlling = true
		g.s.collab.setDriving(g.seatID, g.conn)
		// Recorded first so that TakeControl adopts it with the grid, the
		// way it adopts a window of the owner's.
		if g.dark != nil {
			g.live.SetScheme(g.clientID, *g.dark)
		}
		if err := g.live.TakeControl(g.clientID, cols, rows); err != nil {
			g.controlling = false
			g.s.collab.setDriving(g.seatID, nil)
			return g.json(ctx, map[string]string{"t": "takeover", "state": "none"})
		}
		g.s.collabChanged(seat.SessionID, collabKindChanged, "", "")
		return g.json(ctx, map[string]string{"t": "takeover", "state": "on"})
	}
	return true
}

// takeBack takes the grid again after a dropped subscription, if it is still
// nobody's: the owner pressing take-control in the second between is the
// owner taking it, and the takeover is over.
func (g *guestScreen) takeBack(ctx context.Context, seat store.CollabSeat) bool {
	g.retake = false
	if ctl := g.live.Controller(); ctl != "" && ctl != g.clientID {
		g.controlling = false
		g.s.collab.setDriving(g.seatID, nil)
		g.s.collabChanged(seat.SessionID, collabKindChanged, "", "")
		return g.json(ctx, map[string]string{"t": "takeover", "state": "taken"})
	}
	if g.dark != nil {
		g.live.SetScheme(g.clientID, *g.dark)
	}
	cols, rows := g.want[0], g.want[1]
	if cols == 0 {
		cols, rows = g.live.Size()
	}
	if err := g.live.TakeControl(g.clientID, cols, rows); err != nil {
		return g.handBack(ctx, seat, "none")
	}
	return true
}

// keepGrid ends a takeover whose reasons have gone: the seat is no longer
// drive, or the owner has no panel open. The owner allowed a person at a
// keyboard they could see go to; nobody watching is not that.
func (g *guestScreen) keepGrid(ctx context.Context, seat store.CollabSeat) bool {
	if !g.controlling {
		return true
	}
	if !collab.Can(collab.Level(seat.Level), collab.CapTakeover) {
		return g.handBack(ctx, seat, "none")
	}
	// A seat the owner let type while they are away keeps the grid while
	// they are away: that is what they chose, and handing it back took the
	// session from a guest the owner had trusted with exactly that. A seat
	// that types only while the owner is here gives it back once the owner
	// has been gone longer than a reconnect takes.
	if !seat.OnlyOnline || g.s.ownerHere() {
		g.awaySince = time.Time{}
		return true
	}
	now := time.Now()
	if g.awaySince.IsZero() {
		g.awaySince = now
	}
	if now.Sub(g.awaySince) < g.s.collab.awayGraceFor() {
		return true
	}
	g.awaySince = time.Time{}
	return g.handBack(ctx, seat, "away")
}

// handBack gives the grid to whoever held it before, or to the owner's
// window in front, and tells the guest with state ("" for nobody: the
// socket is closing).
func (g *guestScreen) handBack(ctx context.Context, seat store.CollabSeat, state string) bool {
	if g.live != nil {
		g.live.HandBack(g.clientID, g.handTo, notGuest)
	}
	g.controlling = false
	g.s.collab.setDriving(g.seatID, nil)
	g.s.collabChanged(seat.SessionID, collabKindChanged, "", "")
	if state == "" {
		return true
	}
	return g.json(ctx, map[string]string{"t": "takeover", "state": state})
}

// queued is an event read while gathering output, or the queue closing (ok
// false), to be handled next.
type queued struct {
	ev session.Event
	ok bool
}

// event handles one event from the session, or the subscription's queue
// closing (ok false). keep false ends the screen with why.
func (g *guestScreen) event(ctx context.Context, seat store.CollabSeat, ev session.Event, ok bool) (next *queued, why string, keep bool) {
	if !ok {
		// Dropped for falling behind, or the attachment ended. Either way:
		// detach this subscriber and let the top of the loop try again,
		// which replays from the ring.
		//
		// Falling behind is this socket's network, not the guest letting
		// go: a guest in control on a slow link lost the grid, and the
		// owner had to be asked again, every time the screen got busy. Kept,
		// and taken again on resubscribing. An attachment that ended has no
		// grid to keep.
		dropped := g.sub.Dropped()
		g.sub = nil
		if g.controlling && dropped {
			g.retake = true
		} else if g.controlling && !g.handBack(ctx, seat, "none") {
			return nil, "", false
		}
		why, ok := g.pause(ctx, seat)
		return nil, why, ok
	}
	switch ev.Kind {
	case session.EventOutput:
		batch, after, open := g.gather(ctx, ev.Data)
		if !g.bytes(ctx, batch) {
			return nil, "", false
		}
		if !open {
			return &queued{}, "", true
		}
		if after != nil {
			return &queued{ev: *after, ok: true}, "", true
		}
	case session.EventSize:
		ctl := g.live.Controller()
		mine := ctl == g.clientID
		if !g.json(ctx, map[string]any{"t": "size", "cols": ev.Cols, "rows": ev.Rows, "controlling": mine}) {
			return nil, "", false
		}
		// The owner pressed take-control on their own terminal: the grid is
		// theirs again, and the takeover is over. Somebody else's, not
		// nobody's: a size still queued when this socket was dropped for
		// falling behind is read after the drop released the grid, and
		// "nobody" then is the drop, which takes the grid back (takeBack).
		if g.controlling && !mine && ctl != "" {
			g.controlling = false
			g.s.collab.setDriving(g.seatID, nil)
			g.s.collabChanged(seat.SessionID, collabKindChanged, "", "")
			if !g.json(ctx, map[string]string{"t": "takeover", "state": "taken"}) {
				return nil, "", false
			}
		}
	case session.EventCatchUp:
		if !g.json(ctx, map[string]any{"t": "reset", "cols": ev.Cols, "rows": ev.Rows}) {
			return nil, "", false
		}
		if !g.bytes(ctx, ev.Replay.Data) {
			return nil, "", false
		}
	case session.EventExit:
		if g.controlling && !g.handBack(ctx, seat, "none") {
			return nil, "", false
		}
		g.live.Unsubscribe(g.sub)
		g.sub = nil
		// The same pause as a drop: the exit is broadcast before the
		// attachment is forgotten, so attaching again at once finds the
		// dying one, and keeps finding it until the poller notices.
		why, ok := g.pause(ctx, seat)
		return nil, why, ok
	}
	return nil, "", true
}

// guestFlush is the least time between two output frames to a guest.
//
// The guest's screen wrote one frame per chunk the pane produced, and an
// agent redrawing a spinner or streaming an answer produces thousands of
// small chunks a second. Measured with a reader that spends a millisecond on
// each frame, which a browser drawing a terminal does: 40,000 one-line
// redraws, two seconds of output, reached the guest in 9,600 frames over
// twelve seconds. The screen stood still and then jumped -- the guest
// page "freezing" -- and fell further behind the busier the agent got.
// Gathered to at most one frame per guestFlush the same output was 11
// frames, there as soon as it was made. The owner's own socket batches for
// the same reason (ws.readOutputBatch).
//
// The first chunk after a quiet spell goes at once, so an echo of a key the
// guest typed is not held back.
const guestFlush = 16 * time.Millisecond

// guestBatchMax bounds one gathered frame. Under the 32 KiB a websocket
// reader allows by default, so a client that never raised it reads the
// batches it was always able to read the chunks of.
const guestBatchMax = 32 << 10

// gather collects output that follows first until guestFlush has passed
// since the last frame, the batch is full, or something other than output
// arrives (returned as next, to be handled after the batch). open is false
// when the queue closed while gathering.
func (g *guestScreen) gather(ctx context.Context, first []byte) (batch []byte, next *session.Event, open bool) {
	batch = first
	defer func() { g.lastOut = time.Now() }()
	wait := guestFlush - time.Since(g.lastOut)
	// A TUI drawing a frame between "hide the cursor" and "show it", or
	// inside a synchronized update, is never cut in two: half a frame on
	// the guest's screen is the flicker the owner's socket waits out too.
	if ws.FrameOpen(batch) && wait < guestFlush {
		wait = guestFlush
	}
	if wait <= 0 {
		return batch, nil, true
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	copied := false
	for len(batch) < guestBatchMax {
		select {
		case <-ctx.Done():
			return batch, nil, true
		case <-timer.C:
			return batch, nil, true
		case ev, ok := <-g.sub.Events:
			if !ok {
				return batch, nil, false
			}
			g.sub.Took(ev)
			// Something else, or output that would make the frame too big:
			// sent after this one, as its own.
			if ev.Kind != session.EventOutput || len(batch)+len(ev.Data) > guestBatchMax {
				return batch, &ev, true
			}
			if !copied {
				batch = append(make([]byte, 0, max(len(batch)+len(ev.Data), 8<<10)), batch...)
				copied = true
			}
			batch = append(batch, ev.Data...)
		}
	}
	return batch, nil, true
}
