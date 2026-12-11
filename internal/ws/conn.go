package ws

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/jiangmuran/vibepanel/internal/id"
	"github.com/jiangmuran/vibepanel/internal/session"
)

// writeTimeout bounds a single write. A viewer whose TCP window has closed
// must not be able to hold a goroutine forever.
const writeTimeout = 10 * time.Second

// pingInterval keeps idle connections alive through proxies and mobile NAT,
// both of which drop quiet sockets after a minute or two.
const pingInterval = 30 * time.Second

// maxInboundMessage bounds one message from the browser.
//
// The library's default is 32 KiB, and this is one socket for the whole page:
// every terminal, the state stream and the notifications ride on it. So a
// paste of a build log or a diff — the ordinary way somebody feeds context to
// an agent — did not fail as a paste, it closed the spine. Measured: 32769
// bytes in one frame and every terminal on the page reset, replayed its ring,
// and the pasted text never reached the pty.
//
// Four megabytes is past anything a person pastes by hand and small enough
// that holding one in memory per connection is nothing.
const maxInboundMessage = 4 << 20

// readLimit is the size the *library* is still allowed to close over.
//
// Deliberately above maxInboundMessage: readMessage enforces our bound by
// reading one byte past it and draining the rest, and it needs headroom to do
// that. Something still sending at twice the bound has stopped being a browser
// and the connection is the right thing to lose.
const readLimit = 2 * maxInboundMessage

// maxEventPending caps the deduplicated event queue below queueEvent. The
// dedupe's own premise -- identical payloads are one -- holds only for the
// state kinds; payloads that differ every time are not coalesced by it, so
// the queue needs a number after all.
const maxEventPending = 256

// Resolver turns a session id into the tmux identity and size needed to attach.
// The HTTP layer supplies it so this package does not depend on the store.
type Resolver interface {
	Resolve(ctx context.Context, sessionID string) (tmuxName string, cols, rows int, err error)
	// RecordSize persists a size change so a reconnecting browser starts at
	// the grid the session was last used with.
	RecordSize(ctx context.Context, sessionID string, cols, rows int) error
}

// Handler upgrades HTTP requests and runs one Conn per browser.
type Handler struct {
	Manager *session.Manager
	Resolve Resolver
	Log     *slog.Logger
	// OriginPatterns is passed to the WebSocket accept check. Empty means
	// same-origin only, which is what we want when the panel is the edge: a
	// terminal reachable cross-origin is a terminal any page can drive.
	OriginPatterns []string

	// Hub receives every connection so state changes can be pushed to it.
	Hub *Hub

	// Snapshot, if set, builds the state payload sent to a client the moment
	// it connects. See where it is called for why that is not optional.
	Snapshot func(context.Context) []byte

	// StillAuthorized, if set, is asked periodically whether the request that
	// opened this connection would still be allowed. See revalidate.
	StillAuthorized func(*http.Request) bool

	// RevalidateEvery overrides how often that question is asked. Zero means
	// revalidateInterval. Tests set it short; nothing else should.
	RevalidateEvery time.Duration
	// PingEvery and PongWait override pingInterval and writeTimeout for the
	// keepalive; zero means those. For tests.
	PingEvery, PongWait time.Duration
}

// stream is one subscribed session on one connection.
type stream struct {
	ref       uint32
	sessionID string
	live      *session.Live
	sub       *session.Subscriber
	cancel    context.CancelFunc
}

// pendingSub tracks an in-flight subscribe running off readLoop so that
// unsubscribe, duplicate subscribe, visibility or scheme updates arriving
// while Attach or tmux capture-pane runs still apply cleanly.
type pendingSub struct {
	cancel     context.CancelFunc
	hidden     bool
	background bool
	dark       *bool
	// sizes are the resize and take-control messages that arrived while the
	// subscribe was in flight, applied once it registers. Before subscribe
	// left readLoop nothing could arrive in between; after, a keyboard
	// opening on a phone or a click on Take control during a slow attach
	// was dropped, and the grid stayed at the old size with nothing on
	// either side left to send it again. At most a take and the resize after
	// it: a take supersedes everything before it, a resize the resize before.
	sizes []ClientMessage
}

// note records a size message for a subscribe still in flight. Caller holds
// Conn.mu.
func (p *pendingSub) note(msg ClientMessage) {
	if msg.Type == MsgTakeControl {
		p.sizes = []ClientMessage{msg}
		return
	}
	if n := len(p.sizes); n > 0 && p.sizes[n-1].Type == MsgResize {
		p.sizes = p.sizes[:n-1]
	}
	p.sizes = append(p.sizes, msg)
}

// Conn is a single browser connection.
type Conn struct {
	h        *Handler
	ws       *websocket.Conn
	clientID string

	// writeMu serialises writes. The websocket library allows one writer at a
	// time, and events arrive from one goroutine per subscribed session.
	writeMu sync.Mutex

	// One pending state snapshot, written by a goroutine of this connection's
	// own. See queueState.
	stateMu      sync.Mutex
	statePending []byte
	stateWake    chan struct{}
	// Messages that are not snapshots, kept beside the snapshot slot rather
	// than in it. See queueEvent.
	eventPending [][]byte
	eventSeen    map[string]bool

	mu      sync.Mutex
	streams map[uint32]*stream
	byID    map[string]*stream
	pending map[string]*pendingSub
	nextRef uint32
}

// queueState hands the connection the latest state snapshot to write, and
// never blocks.
//
// The hub used to call sendRaw for every connection in turn, from the caller's
// goroutine. sendRaw takes writeMu and then writes with a ten second timeout —
// but *taking* writeMu has no timeout at all, so a viewer whose TCP window had
// closed, with its own pump goroutine sitting inside a ten second write, held
// up the broadcast to everybody else for as long as that took.
//
// Measured against the real binary: one viewer that stopped reading delayed
// every other viewer's state update by 2.2 seconds. That was one connection
// tearing itself down quickly; the loop is serial, so the cost is per stalled
// viewer, and a client that reads just slowly enough never to be closed pays
// it again on every broadcast.
//
// A single slot rather than a queue, because a state snapshot is absolute: it
// describes the whole world, so a newer one makes an older one worthless.
// Dropping the superseded payload loses nothing, which is why this can be
// lossy where the terminal streams cannot — those carry bytes that exist
// nowhere else, and the session package drops them explicitly and says so with
// a `dropped` message.
func (c *Conn) queueState(payload []byte) {
	c.stateMu.Lock()
	c.statePending = payload
	c.stateMu.Unlock()
	select {
	case c.stateWake <- struct{}{}:
	default: // already awake; it will pick up the newer payload
	}
}

// queueEvent hands the connection a message that is *not* a snapshot.
//
// The single slot above is right for a snapshot and wrong for an event, and
// panel notifications went through it. A snapshot is absolute -- the newest one
// contains every older one, so replacing is free -- while "your notes for this
// project changed, fetch them again" is a fact about a moment. Replacing it
// with anything drops it, and the poller broadcasts a snapshot every two
// seconds, so the window is not theoretical: a note saved in one browser did
// not appear in another until something unrelated woke it.
//
// A queue rather than a second single slot, and deduplicated by payload.
// These messages carry no content -- they say what changed and the panel that
// cares fetches it -- so two identical ones are one. The dedupe premise holds
// for the state kinds and nothing else: the resources tick and a notice's
// text ride in event payloads too, and those differ every time, so the
// queue's length is not "distinct kinds with an unsent notification" but
// "distinct payloads a stalled writer has absorbed", which has no natural
// ceiling. maxEventPending is that ceiling; the oldest yields, because the
// newest facts are the ones a refetch will answer and the receiver's next
// snapshot is the truth either way.
//
// What this must not become is un-coalesced: the whole reason snapshots go
// through a slot is that "a viewer whose socket cannot take another byte must
// not be able to hold every other viewer's state update behind it", which was
// measured at 2.2 seconds per stalled viewer.
func (c *Conn) queueEvent(payload []byte) {
	key := string(payload)
	c.stateMu.Lock()
	if c.eventSeen == nil {
		c.eventSeen = map[string]bool{}
	}
	if !c.eventSeen[key] {
		if len(c.eventPending) >= maxEventPending {
			// Retire the oldest, so a re-emit of it can queue again later.
			delete(c.eventSeen, string(c.eventPending[0]))
			c.eventPending = c.eventPending[1:]
		}
		c.eventSeen[key] = true
		c.eventPending = append(c.eventPending, payload)
	}
	c.stateMu.Unlock()
	select {
	case c.stateWake <- struct{}{}:
	default: // already awake; it will pick these up too
	}
}

// takePending removes everything waiting to be written.
//
// Split out so the queueing can be tested without a socket: what matters is
// that an event queued before a snapshot survives it, and that is a property of
// these three functions rather than of the network.
func (c *Conn) takePending() (events [][]byte, snapshot []byte) {
	c.stateMu.Lock()
	defer c.stateMu.Unlock()
	events, snapshot = c.eventPending, c.statePending
	c.eventPending, c.eventSeen, c.statePending = nil, nil, nil
	return events, snapshot
}

// stateWriter is the only goroutine that writes queued snapshots.
func (c *Conn) stateWriter(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-c.stateWake:
			events, payload := c.takePending()
			// Events first: a snapshot is the world as it is, and a
			// notification is a reason to go and read something the snapshot
			// does not carry. Either order is defensible; this one means a
			// viewer never sees "everything is current" a beat before being
			// told it is not.
			for _, e := range events {
				c.sendRaw(e)
			}
			if payload != nil {
				c.sendRaw(payload)
			}
		}
	}
}

// clientIDFrom reads the viewer's own identity, or mints one.
//
// The browser supplies this so that it survives a reconnect: grid ownership is
// held by a client id, and a viewer that comes back with a new one is a
// stranger to the arbitration. See the frontend for why it is per tab.
//
// Client-supplied and therefore not trusted for anything, which is fine
// because it grants nothing: any authenticated viewer can already press "take
// control". The validation is only to keep a hostile or broken value out of
// logs and comparisons.
func clientIDFrom(r *http.Request) string {
	got := r.URL.Query().Get("client")
	if len(got) < 8 || len(got) > 64 {
		return id.New()
	}
	for _, c := range got {
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', c == '-', c == '_':
		default:
			return id.New()
		}
	}
	return got
}

// ServeHTTP upgrades the request and serves the connection until it closes.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		OriginPatterns: h.OriginPatterns,
		// permessage-deflate, and the mode matters more than the fact.
		//
		// What this is for is one message: the replay a browser gets when it
		// selects a session. Measured on a real pane out of a real panel --
		// 764 KB of a shell's history, escape sequences and all -- gzip gives
		// 59 KB. Terminal output is the most repetitive thing on the wire and
		// it compresses about thirteen to one.
		//
		// NoContextTakeover rather than ContextTakeover, for two reasons that
		// point the same way. It only compresses messages over 512 bytes, so a
		// keystroke echo -- three bytes, on the path where latency is the
		// whole product -- is sent as it always was, with no deflate call in
		// front of it. And it holds no sliding window per connection, so the
		// cost is a pooled writer during a large write rather than 32 KB plus
		// a 1.2 MB flate.Writer standing by on every open socket, of which
		// this panel has one per tab per person.
		//
		// It also means each message compresses alone. A shared window across
		// messages is what makes a compression side channel interesting, and
		// there is no reason to have one here to save bytes on frames that are
		// under the threshold anyway.
		CompressionMode: websocket.CompressionNoContextTakeover,
	})
	if err != nil {
		// Accept has already written a response.
		return
	}
	// Left at the library's 32 KiB, a paste closed the page's only socket. See
	// maxInboundMessage.
	c.SetReadLimit(readLimit)

	conn := &Conn{
		h:         h,
		ws:        c,
		clientID:  clientIDFrom(r),
		stateWake: make(chan struct{}, 1),
		streams:   map[uint32]*stream{},
		byID:      map[string]*stream{},
		pending:   map[string]*pendingSub{},
	}
	defer conn.closeAll()

	if h.Hub != nil {
		h.Hub.add(conn)
		defer h.Hub.remove(conn)
	}

	// Tell the new client what the world looks like, before anything happens
	// in it.
	//
	// The state message was only ever sent when something changed, and the
	// frontend has no other source for it — so a panel opened while everything
	// was quiet rendered an empty page and stayed that way until some session
	// happened to do something. Every check missed it because they all keep
	// something moving: an htop, a bell, a flood. The one that did not, and
	// that had never been run to completion, opened a browser onto two dozen
	// sleeping sessions and saw thirty-one bytes of body.
	//
	// Which is the case the panel is *for*. Coming back in the morning to see
	// which agents finished overnight is precisely the moment when nothing is
	// changing.
	if h.Snapshot != nil {
		if payload := h.Snapshot(r.Context()); len(payload) > 0 {
			conn.sendRaw(payload)
		}
	}

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	every, wait := h.PingEvery, h.PongWait
	if every <= 0 {
		every = pingInterval
	}
	if wait <= 0 {
		wait = writeTimeout
	}
	go conn.keepalive(ctx, every, wait)
	go conn.stateWriter(ctx)
	go h.revalidate(ctx, cancel, r)

	if err := conn.readLoop(ctx); err != nil &&
		websocket.CloseStatus(err) == -1 &&
		!errors.Is(err, context.Canceled) {
		h.logger().Debug("websocket ended", "err", err)
	}
	_ = c.CloseNow()
}

func (h *Handler) logger() *slog.Logger {
	if h.Log != nil {
		return h.Log
	}
	return slog.Default()
}

// revalidateInterval is how often a live connection re-checks its session.
//
// A socket is authorised once, at the handshake, and then lives for hours. So
// signing out, a session expiring, an administrator revoking one, and changing
// the password — which deletes every other browser's session precisely so that
// whoever had the old password stops having access — all left the *terminals*
// those browsers already had open streaming happily. Measured: after the
// session row was deleted, typing still reached the shell.
//
// Five seconds bounds how long that lasts. The cost is two indexed reads per
// open browser per interval — this panel has a handful of viewers, not a
// handful of thousands — and what is being bounded is terminal access after
// the access was revoked. Thirty seconds was the first number here and it is
// too long for the case that matters: somebody changing their password
// because it leaked, while whoever leaked it still has a socket open.
const revalidateInterval = 5 * time.Second

// revalidate closes the connection once its session stops being valid.
//
// The original request is what gets re-checked, which is the point: its cookie
// does not change, the row behind it does.
func (h *Handler) revalidate(ctx context.Context, cancel context.CancelFunc, r *http.Request) {
	if h.StillAuthorized == nil {
		return
	}
	every := h.RevalidateEvery
	if every <= 0 {
		every = revalidateInterval
	}
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if !h.StillAuthorized(r) {
				if ctx.Err() != nil {
					return
				}
				h.logger().Info("closing a websocket whose session is no longer valid")
				cancel()
				return
			}
		}
	}
}

// keepalive pings until the connection goes away.
//
// A ping that gets no pong ends the connection. coder/websocket returns the
// error and leaves the socket open, and this returned quietly: a peer that
// vanished without a FIN (a laptop shut, a phone off the network) left its
// connection, its stream subscriptions and their queues alive until a write
// happened to time out -- for an idle terminal, never.
func (c *Conn) keepalive(ctx context.Context, every, wait time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			pctx, cancel := context.WithTimeout(ctx, wait)
			err := c.ws.Ping(pctx)
			cancel()
			if err != nil {
				if ctx.Err() == nil {
					_ = c.ws.CloseNow()
				}
				return
			}
		}
	}
}

// errMessageTooBig is one refused message, which is not the end of the
// connection. See readMessage.
var errMessageTooBig = errors.New("ws: message over the inbound limit")

// readMessage reads one message, refusing an oversized one by itself.
//
// coder/websocket's own limit answers a message over it by closing the
// connection with StatusMessageTooBig, and this connection carries the whole
// page, so "too big" has to be sayable without taking every terminal with it.
// One byte past the bound is read to detect it; the rest is drained, because
// the message is still in the stream and the next Reader would otherwise start
// in the middle of it.
func (c *Conn) readMessage(ctx context.Context) (websocket.MessageType, []byte, error) {
	typ, r, err := c.ws.Reader(ctx)
	if err != nil {
		return 0, nil, err
	}
	data, err := io.ReadAll(io.LimitReader(r, maxInboundMessage+1))
	if err != nil {
		return 0, nil, err
	}
	if len(data) > maxInboundMessage {
		if _, err := io.Copy(io.Discard, r); err != nil {
			return 0, nil, err
		}
		return typ, nil, errMessageTooBig
	}
	return typ, data, nil
}

// readLoop handles messages from the browser.
func (c *Conn) readLoop(ctx context.Context) error {
	for {
		typ, data, err := c.readMessage(ctx)
		if errors.Is(err, errMessageTooBig) {
			// Said out loud rather than dropped: the paste vanished, and a
			// terminal that silently ate one is worse than one that says so.
			c.sendError("", "that message was too large to send at once")
			continue
		}
		if err != nil {
			return err
		}
		switch typ {
		case websocket.MessageBinary:
			c.handleBinary(data)
		case websocket.MessageText:
			var msg ClientMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.sendError("", "malformed message")
				continue
			}
			c.handleControl(ctx, msg)
		}
	}
}

// handleBinary routes terminal input to its session.
func (c *Conn) handleBinary(frame []byte) {
	ref, payload, err := DecodeData(frame)
	if err != nil {
		return
	}
	c.mu.Lock()
	s := c.streams[ref]
	c.mu.Unlock()
	if s == nil {
		return
	}
	// Input does not claim the grid: see session.Live.Write for why. A viewer
	// answering "y" from a phone must not reflow the desktop it is shared with.
	if _, err := s.live.Write(c.clientID, payload); err != nil {
		c.sendError(s.sessionID, "write failed: "+err.Error())
	}
}

func (c *Conn) handleControl(ctx context.Context, msg ClientMessage) {
	switch msg.Type {
	case MsgPing:
		c.sendJSON(ServerMessage{Type: MsgPong})

	case MsgSubscribe:
		if msg.SessionID == "" {
			c.sendError("", "subscribe: missing sessionId")
			return
		}
		// Run off readLoop. Attach and ring-overflow capture-pane fork tmux
		// subprocesses (up to 2 s each) and replay writes up to 2 MiB of
		// frames; doing either inline stops readLoop from reading RFC 6455
		// pongs, answering client pings, forwarding keystrokes, or handling
		// an unsubscribe when the user clicks to another session.
		c.startSubscribe(ctx, msg)

	case MsgScheme:
		c.applyScheme(msg.SessionID, msg.Dark)

	case MsgUnsubscribe:
		c.unsubscribe(msg.SessionID)

	case MsgPaste:
		// Only for a session this connection is actually watching, same as
		// input: the session id arrives from the client and nothing else here
		// would check it.
		c.mu.Lock()
		s := c.byID[msg.SessionID]
		c.mu.Unlock()
		if s == nil || msg.Text == "" {
			return
		}
		if err := c.h.Manager.Paste(ctx, msg.SessionID, msg.Text); err != nil {
			c.sendError(msg.SessionID, "paste failed: "+err.Error())
			return
		}
		if msg.Submit {
			if _, err := s.live.Write(c.clientID, []byte("\r")); err != nil {
				c.sendError(msg.SessionID, "write failed: "+err.Error())
			}
		}

	case MsgResize, MsgTakeControl:
		c.mu.Lock()
		s := c.byID[msg.SessionID]
		if s == nil {
			if p := c.pending[msg.SessionID]; p != nil {
				p.note(msg)
			}
		}
		c.mu.Unlock()
		if s == nil {
			return
		}
		c.applySize(ctx, s, msg)

	case MsgLoadTiming:
		// Only for a session this connection is watching, and only with
		// numbers that could be a measurement. See LoadTiming.valid.
		c.mu.Lock()
		s := c.byID[msg.SessionID]
		c.mu.Unlock()
		if s == nil || msg.Timing == nil || !msg.Timing.valid() || !debugTiming.Load() {
			return
		}
		t := msg.Timing
		c.h.logger().Info("terminal load",
			"session", msg.SessionID,
			"hidden", t.Hidden,
			"reconnect", t.Reconnect,
			"resumed", t.Resumed,
			"replay_bytes", t.Bytes,
			"subscribed_ms", t.SubscribedMS,
			"first_byte_ms", t.FirstByteMS,
			"received_ms", t.ReceivedMS,
			"ready_ms", t.ReadyMS,
		)

	case MsgVisibility:
		c.mu.Lock()
		s := c.byID[msg.SessionID]
		if s == nil {
			if p := c.pending[msg.SessionID]; p != nil {
				p.hidden = msg.Hidden
				p.background = msg.Background
			}
		}
		c.mu.Unlock()
		if s == nil {
			return
		}
		s.live.SetVisibility(s.sub, msg.Hidden, msg.Background)
		// Always answered, and to this viewer only. Nobody else's controlling
		// flag can change here: hiding leaves the grid unowned and showing only
		// claims an unowned one. This viewer's can change either way, and a
		// terminal that still believes it drives the grid publishes sizes the
		// server discards and is never offered the button that would fix it.
		cols, rows := s.live.Size()
		c.sendJSON(ServerMessage{
			Type: MsgSize, SessionID: msg.SessionID, Ref: s.ref,
			Cols: cols, Rows: rows,
			Controlling: s.live.Controller() == c.clientID,
		})

	default:
		// A type this server does not know.
		//
		// Ignoring it silently made a client sending a stale or misspelled type
		// look like one whose messages were being handled, which is the same
		// failure the error frame itself had: the client had no case for
		// `error` and dropped all six senders on the floor. Answering here is
		// only worth anything because that end now shows them.
		//
		// Truncated because msg.Type arrives from the client, is unbounded, and
		// this sends it back to be rendered. React escapes it, so the hazard is
		// length rather than markup -- a megabyte of JSON returning as a banner.
		t := msg.Type
		if len(t) > 40 {
			t = t[:40] + "…"
		}
		c.sendError(msg.SessionID, "unknown message type: "+t)
	}
}

// applySize applies a resize or take-control message to a registered stream.
func (c *Conn) applySize(ctx context.Context, s *stream, msg ClientMessage) {
	var err error
	if msg.Type == MsgTakeControl {
		err = s.live.TakeControl(c.clientID, msg.Cols, msg.Rows)
	} else {
		err = s.live.Resize(c.clientID, msg.Cols, msg.Rows)
	}
	if err != nil {
		c.sendError(msg.SessionID, err.Error())
		return
	}
	cols, rows := s.live.Size()
	if rerr := c.h.Resolve.RecordSize(ctx, msg.SessionID, cols, rows); rerr != nil {
		c.h.logger().Warn("persist size", "session", msg.SessionID, "err", rerr)
	}
}

// startSubscribe replaces any active or in-flight subscription for msg.SessionID
// and launches runSubscribe off readLoop.
//
// Replacing an existing entry instead of silently ignoring a duplicate matters:
// a raced restore or retry resubscribe that arrived before the old stream
// finished tearing down used to return nil with no MsgSubscribed, leaving the
// browser stuck at "Connecting terminal 0%" forever.
func (c *Conn) startSubscribe(ctx context.Context, msg ClientMessage) {
	subCtx, cancel := context.WithCancel(ctx)
	var darkCopy *bool
	if msg.Dark != nil {
		d := *msg.Dark
		darkCopy = &d
	}
	pend := &pendingSub{
		cancel:     cancel,
		hidden:     msg.Hidden,
		background: msg.Background,
		dark:       darkCopy,
	}

	c.mu.Lock()
	if c.pending == nil {
		c.pending = map[string]*pendingSub{}
	}
	oldPending := c.pending[msg.SessionID]
	c.pending[msg.SessionID] = pend
	oldStream := c.byID[msg.SessionID]
	if oldStream != nil {
		delete(c.byID, msg.SessionID)
		delete(c.streams, oldStream.ref)
	}
	c.mu.Unlock()

	if oldPending != nil {
		oldPending.cancel()
	}
	if oldStream != nil {
		oldStream.cancel()
		oldStream.live.Unsubscribe(oldStream.sub)
	}

	go c.runSubscribe(subCtx, pend, msg)
}

// runSubscribe attaches (if needed), registers a viewer, streams its replay
// and then pumps live events on this goroutine.
func (c *Conn) runSubscribe(ctx context.Context, pend *pendingSub, msg ClientMessage) {
	subscribeStarted := time.Now()
	sessionID := msg.SessionID
	cols, rows := msg.Cols, msg.Rows
	from := msg.resume()

	clearPending := func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.pending[sessionID] != pend {
			return false
		}
		delete(c.pending, sessionID)
		return true
	}

	tmuxName, storedCols, storedRows, err := c.h.Resolve.Resolve(ctx, sessionID)
	if err != nil {
		stillCurrent := clearPending()
		pend.cancel()
		if stillCurrent && ctx.Err() == nil {
			c.sendError(sessionID, fmt.Sprintf("subscribe: %v", err))
		}
		return
	}
	if storedCols > 0 {
		cols, rows = storedCols, storedRows
	}

	live, err := c.h.Manager.Attach(ctx, sessionID, tmuxName, cols, rows)
	if err != nil {
		stillCurrent := clearPending()
		pend.cancel()
		if stillCurrent && ctx.Err() == nil {
			c.sendError(sessionID, fmt.Sprintf("subscribe: %v", err))
		}
		return
	}
	attachedAt := time.Now()

	c.mu.Lock()
	if c.pending[sessionID] != pend || ctx.Err() != nil {
		if c.pending[sessionID] == pend {
			delete(c.pending, sessionID)
		}
		c.mu.Unlock()
		pend.cancel()
		return
	}
	hidden, background := pend.hidden, pend.background
	c.mu.Unlock()

	sub, snap := live.SubscribeView(c.clientID, hidden, background, from)
	replay := snap.Data

	c.mu.Lock()
	if c.pending[sessionID] != pend || ctx.Err() != nil {
		if c.pending[sessionID] == pend {
			delete(c.pending, sessionID)
		}
		c.mu.Unlock()
		pend.cancel()
		live.Unsubscribe(sub)
		return
	}
	delete(c.pending, sessionID)
	latestHidden, latestBackground := pend.hidden, pend.background
	dark := pend.dark
	sizes := pend.sizes
	c.nextRef++
	ref := c.nextRef
	s := &stream{ref: ref, sessionID: sessionID, live: live, sub: sub, cancel: pend.cancel}
	c.streams[ref] = s
	c.byID[sessionID] = s
	c.mu.Unlock()

	if latestHidden != hidden || latestBackground != background {
		live.SetVisibility(sub, latestHidden, latestBackground)
	}
	// Before anything in the pane has had a chance to ask. An application
	// queries the terminal's colours once, at startup, and acts on the
	// answer for the rest of its life -- so an answer that arrives after
	// the question is the same as no answer.
	if dark != nil {
		c.applyScheme(sessionID, dark)
	}
	// Before the confirmation, so the grid and the controlling flag it
	// carries are the ones these produced. See pendingSub.sizes.
	for _, m := range sizes {
		c.applySize(ctx, s, m)
	}

	// Build the frame list before the confirmation so the browser knows the
	// exact replay work it is about to receive.
	frames := replayFrames(ref, replay)
	gridCols, gridRows := live.Size()
	if ctx.Err() != nil {
		c.deregister(s)
		return
	}
	c.sendJSON(ServerMessage{
		Type: MsgSubscribed, SessionID: sessionID, Ref: ref,
		Cols: gridCols, Rows: gridRows,
		ReplayBytes: len(replay), ReplayChunks: len(frames),
		ReplayStream: snap.Stream, ReplayOffset: snap.Offset, Resumed: snap.Continued,
		Controlling: live.Controller() == c.clientID,
	})

	// Replay before any live event reaches the socket. Subscribe took the
	// snapshot under the same lock that registered the subscriber, so the two
	// join up exactly with nothing lost or repeated.
	replayStarted := time.Now()
	var firstFrameMS int64
	for i, frame := range frames {
		if ctx.Err() != nil {
			c.deregister(s)
			return
		}
		c.sendBinary(frame)
		if i == 0 {
			// After the write rather than before it. Before it, this measured
			// how long it took to reach the loop, which is zero whatever the
			// network is doing.
			firstFrameMS = time.Since(replayStarted).Milliseconds()
		}
	}
	if debugTiming.Load() {
		c.h.logger().Info("terminal subscribe",
			"session", sessionID,
			"hidden", latestHidden,
			"background", latestBackground,
			"resumed", snap.Continued,
			"attach_ms", attachedAt.Sub(subscribeStarted).Milliseconds(),
			"replay_bytes", len(replay),
			"replay_chunks", len(frames),
			"replay_first_chunk_ms", firstFrameMS,
			"replay_ms", time.Since(replayStarted).Milliseconds(),
			"total_ms", time.Since(subscribeStarted).Milliseconds(),
		)
	}

	c.pumpStream(ctx, s)
}

// resume is the subscribe's resume point, or the zero value when the viewer
// did not send one.
func (m ClientMessage) resume() session.Resume {
	if m.Stream == "" || m.Since == nil || *m.Since < 0 {
		return session.Resume{}
	}
	return session.Resume{Stream: m.Stream, Since: *m.Since}
}

// replayChunk bounds the payload of one replay frame.
//
// A snapshot is up to the ring's two megabytes, and a WebSocket message is
// delivered whole or not at all: sent as one frame, a phone on a data
// connection showed the panel around a blank terminal until the last byte of
// it had arrived. In frames this size the start of the scrollback is parsed
// and painted while the rest is still on the way.
const replayChunk = 64 << 10

// replayFrames is a snapshot as subscribe sends it: in order, every frame
// marked as replay, none carrying more than replayChunk bytes.
func replayFrames(ref uint32, replay []byte) [][]byte {
	frames := make([][]byte, 0, (len(replay)+replayChunk-1)/replayChunk)
	for start := 0; start < len(replay); start += replayChunk {
		end := min(start+replayChunk, len(replay))
		frames = append(frames, EncodeReplay(ref, replay[start:end]))
	}
	return frames
}

// outputQuietWait and outputMaxWait bound how long pumpStream holds an
// in-progress TUI redraw so that its PTY slices travel in one WebSocket frame.
//
// Linux's PTY line buffer hands tmux at most 4095 bytes per read, so an inline
// primary-screen TUI redrawing 50 rows (Antigravity CLI's BubbleTea renderer
// writes 12-25 KB per spinner tick: CSI ?25l, CSI J erasing to the bottom of
// the pane, 50 rows of text, CSI ?25h) arrives on the client PTY as four to
// six reads spread across ~0.8 ms, with tmux 3.4 closing CSI ?2026l after the
// first 4095 bytes. Sent one read per WebSocket frame, TCP splits the CSI J
// erase from the rows that refill it and xterm.js paints a half-blank screen
// whenever requestAnimationFrame lands in between.
//
// Short interactive echoes (< outputBurstFloor, cursor visible, sync closed)
// skip the timer altogether and leave with zero delay and zero allocation.
const (
	outputQuietWait  = 2 * time.Millisecond
	outputMaxWait    = 12 * time.Millisecond
	outputBurstFloor = 1024
)

// FrameOpen reports whether b ends inside a frame a TUI is still drawing:
// the cursor hidden and not shown again, or a synchronized update begun and
// not ended. The guest's screen (httpapi.guestScreen.gather) holds a batch
// open across one for the same reason readOutputBatch does.
func FrameOpen(b []byte) bool { return frameOpen(b) }

func frameOpen(b []byte) bool {
	if bytes.LastIndex(b, []byte("\x1b[?25l")) > bytes.LastIndex(b, []byte("\x1b[?25h")) {
		return true
	}
	if bytes.LastIndex(b, []byte("\x1b[?2026h")) > bytes.LastIndex(b, []byte("\x1b[?2026l")) {
		return true
	}
	return false
}

func readOutputBatch(ctx context.Context, sub *session.Subscriber, first []byte) (batch []byte, next *session.Event, open bool) {
	batch = first
	lastLen := len(first)
	open = true
	copied := false
	appendOut := func(data []byte) {
		if !copied {
			buf := make([]byte, len(batch), max(len(batch)+len(data), 8<<10))
			copy(buf, batch)
			batch = buf
			copied = true
		}
		batch = append(batch, data...)
		lastLen = len(data)
	}
	drainReady := func() bool {
		for len(batch) < replayChunk {
			select {
			case ev, ok := <-sub.Events:
				if !ok {
					open = false
					return true
				}
				sub.Took(ev)
				if ev.Kind != session.EventOutput {
					next = &ev
					return true
				}
				appendOut(ev.Data)
			default:
				return false
			}
		}
		return true
	}

	if drainReady() || (!frameOpen(batch) && lastLen < outputBurstFloor) {
		return batch, next, open
	}

	deadline := time.Now().Add(outputMaxWait)
	initialWait := outputQuietWait
	if frameOpen(batch) {
		initialWait = outputMaxWait
	}
	timer := time.NewTimer(initialWait)
	defer timer.Stop()
	for len(batch) < replayChunk {
		select {
		case <-ctx.Done():
			return nil, nil, true
		case <-timer.C:
			return batch, nil, true
		case ev, ok := <-sub.Events:
			if !ok {
				return batch, nil, false
			}
			sub.Took(ev)
			if ev.Kind != session.EventOutput {
				return batch, &ev, true
			}
			appendOut(ev.Data)
			if drainReady() || (!frameOpen(batch) && lastLen < outputBurstFloor) {
				return batch, next, open
			}
			rem := time.Until(deadline)
			if rem <= 0 {
				return batch, nil, true
			}
			wait := min(outputQuietWait, rem)
			if frameOpen(batch) {
				wait = rem
			}
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer.Reset(wait)
		}
	}
	return batch, nil, true
}

// pumpStream forwards one session's events to the browser.
func (c *Conn) pumpStream(ctx context.Context, s *stream) {
	finish := func() {
		// Deregister first, and only then tell the client.
		//
		// The client answers "dropped" by resubscribing, and subscribe
		// short-circuits when this session is already registered on this
		// connection. Leaving the entry in place meant that resubscribe was
		// silently accepted and ignored: no snapshot, no new ref, no further
		// output. The terminal stayed frozen until the page was reloaded —
		// which is exactly the state the message exists to get out of.
		//
		// The order matters and is not incidental. Doing it here means
		// deregistration has already happened before the client can possibly
		// have heard about the drop, so no resubscribe can race ahead of it.
		c.deregister(s)
		if msg, ok := endOfStream(ctx, s.sub.Dropped(), s.sessionID, s.ref); ok {
			c.sendJSON(msg)
		}
	}
	sendOutput := func(data []byte) {
		for start := 0; start < len(data); start += replayChunk {
			end := min(start+replayChunk, len(data))
			c.sendBinary(EncodeData(s.ref, data[start:end]))
		}
	}
	sendControl := func(ev session.Event) bool {
		switch ev.Kind {
		case session.EventCatchUp:
			r := ev.Replay
			frames := replayFrames(s.ref, r.Data)
			c.sendJSON(ServerMessage{
				Type: MsgSubscribed, SessionID: s.sessionID, Ref: s.ref,
				Cols: ev.Cols, Rows: ev.Rows,
				ReplayBytes: len(r.Data), ReplayChunks: len(frames),
				ReplayStream: r.Stream, ReplayOffset: r.Offset, Resumed: r.Continued,
				Controlling: s.live.Controller() == c.clientID,
			})
			for _, frame := range frames {
				if ctx.Err() != nil {
					return true
				}
				c.sendBinary(frame)
			}
		case session.EventSize:
			c.sendJSON(ServerMessage{
				Type: MsgSize, SessionID: s.sessionID, Ref: s.ref,
				Cols: ev.Cols, Rows: ev.Rows,
				Controlling: s.live.Controller() == c.clientID,
			})
		case session.EventClipboard:
			c.sendJSON(ServerMessage{Type: MsgClipboard, SessionID: s.sessionID, Text: ev.Text})
		case session.EventTitle:
			c.sendJSON(ServerMessage{Type: MsgTitle, SessionID: s.sessionID, Text: ev.Text})
		case session.EventExit:
			// Deregister before sending MsgExit, matching finish(): a client
			// restoring the session answers the state push with an immediate
			// subscribe, and deregistering first ensures the old stream is
			// already gone and prevents finish() from sending a second MsgExit.
			c.deregister(s)
			c.sendJSON(ServerMessage{Type: MsgExit, SessionID: s.sessionID, Ref: s.ref})
			return true
		}
		return false
	}

	for {
		select {
		case <-ctx.Done():
			return
		case ev, ok := <-s.sub.Events:
			if ok {
				// Before anything below returns early: the subscriber's byte
				// bound counts what it is holding, and an event this loop has
				// taken is not held any more.
				s.sub.Took(ev)
			}
			if !ok {
				finish()
				return
			}
			if ev.Kind != session.EventOutput {
				if sendControl(ev) {
					return
				}
				continue
			}
			batch, next, open := readOutputBatch(ctx, s.sub, ev.Data)
			if ctx.Err() != nil {
				return
			}
			sendOutput(batch)
			if next != nil && sendControl(*next) {
				return
			}
			if !open {
				finish()
				return
			}
		}
	}
}

// endOfStream is what to tell the viewer when a stream's events end, and
// whether to tell it anything.
//
// Nothing when the stream's own context is done: that is this viewer
// unsubscribing, which cancels the context and then closes the channel, and
// the select above picks between the two at random. Picking the closed
// channel sent an exit for a stream the viewer had just let go -- and if it
// had already subscribed the same session again, the exit landed on the new
// one and drew a live session as exited. A dropped subscriber says why it
// went quiet, so the viewer resubscribes and replays rather than sitting on
// a dead terminal.
func endOfStream(ctx context.Context, dropped bool, sessionID string, ref uint32) (ServerMessage, bool) {
	if ctx.Err() != nil {
		return ServerMessage{}, false
	}
	if dropped {
		return ServerMessage{Type: MsgDropped, SessionID: sessionID, Ref: ref}, true
	}
	return ServerMessage{Type: MsgExit, SessionID: sessionID, Ref: ref}, true
}

// deregister forgets a stream whose subscriber has ended.
//
// Only if it is still the current one for that session: a resubscribe may
// already have replaced it, and deleting by key would then unregister the live
// stream and leave the connection unable to reach a session it is watching.
func (c *Conn) deregister(s *stream) {
	c.mu.Lock()
	if c.byID[s.sessionID] == s {
		delete(c.byID, s.sessionID)
	}
	if c.streams[s.ref] == s {
		delete(c.streams, s.ref)
	}
	c.mu.Unlock()
	// Releases this stream's entry in the connection context's child list;
	// without it every dropped viewer leaves one behind for the life of the
	// connection. Safe from inside the pump, which returns immediately after.
	s.cancel()
	// A no-op for a subscriber that was dropped by the broadcaster, which has
	// already removed and closed it; needed for the ordinary end-of-session
	// case so the attachment does not keep a reference to a dead viewer.
	s.live.Unsubscribe(s.sub)
}

// applyScheme records which way round the viewer's palette is.
//
// Only for a session this connection is watching, the same rule input and paste
// follow: the session id arrives from the client and nothing else here checks
// it. A message with no `dark` field leaves the recorded value alone, so an
// older client cannot reset it by omission.
func (c *Conn) applyScheme(sessionID string, dark *bool) {
	if dark == nil {
		return
	}
	c.mu.Lock()
	s := c.byID[sessionID]
	var pend *pendingSub
	if s == nil {
		pend = c.pending[sessionID]
		if pend != nil {
			d := *dark
			pend.dark = &d
		}
	}
	c.mu.Unlock()
	if s == nil && pend == nil {
		return
	}
	// A palette reported while the subscribe is still in flight waits in
	// pend.dark and is applied once the stream registers. Not remembered here:
	// whether it becomes anything's is for the session to decide.
	if s == nil {
		return
	}
	// Remembered for every session that attaches next, not only this one.
	// Reconcile attaches all of them at startup, before any browser has said a
	// word, and tmux asks its client for colours the moment it attaches -- so
	// a session with nothing to go on answered "light", tmux cached it, and
	// Codex drew its message box for a light terminal inside a dark one.
	// 「codex 用户消息框的文字和背景颜色一样」, measured as a 222,224,227
	// background under light-grey default text. Manager.SetScheme remembers
	// only a palette that became the session's.
	c.h.Manager.SetScheme(s.live, c.clientID, *dark)
}

func (c *Conn) unsubscribe(sessionID string) {
	c.mu.Lock()
	pend := c.pending[sessionID]
	if pend != nil {
		delete(c.pending, sessionID)
	}
	s := c.byID[sessionID]
	if s != nil {
		delete(c.byID, sessionID)
		delete(c.streams, s.ref)
	}
	c.mu.Unlock()
	if pend != nil {
		pend.cancel()
	}
	if s != nil {
		s.cancel()
		s.live.Unsubscribe(s.sub)
	}
}

func (c *Conn) closeAll() {
	c.mu.Lock()
	allPending := make([]*pendingSub, 0, len(c.pending))
	for _, p := range c.pending {
		allPending = append(allPending, p)
	}
	c.pending = map[string]*pendingSub{}
	all := make([]*stream, 0, len(c.streams))
	for _, s := range c.streams {
		all = append(all, s)
	}
	c.streams = map[uint32]*stream{}
	c.byID = map[string]*stream{}
	c.mu.Unlock()
	for _, p := range allPending {
		p.cancel()
	}
	for _, s := range all {
		s.cancel()
		s.live.Unsubscribe(s.sub)
	}
}

// ─── writing ──────────────────────────────────────────────────────────────

func (c *Conn) sendBinary(b []byte) {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), writeTimeout)
	defer cancel()
	if err := c.ws.Write(ctx, websocket.MessageBinary, b); err != nil {
		_ = c.ws.CloseNow()
	}
}

func (c *Conn) sendJSON(msg ServerMessage) {
	b, err := json.Marshal(msg)
	if err != nil {
		return
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), writeTimeout)
	defer cancel()
	if err := c.ws.Write(ctx, websocket.MessageText, b); err != nil {
		_ = c.ws.CloseNow()
	}
}

// sendRaw writes a pre-marshalled JSON payload. Used by the hub, which builds
// one message and sends the same bytes to every connection.
func (c *Conn) sendRaw(payload []byte) {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), writeTimeout)
	defer cancel()
	if err := c.ws.Write(ctx, websocket.MessageText, payload); err != nil {
		_ = c.ws.CloseNow()
	}
}

func (c *Conn) sendError(sessionID, message string) {
	c.sendJSON(ServerMessage{Type: MsgError, SessionID: sessionID, Message: message})
}
