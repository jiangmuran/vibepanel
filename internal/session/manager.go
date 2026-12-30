package session

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/creack/pty"

	"github.com/jiangmuran/vibepanel/internal/id"
	"github.com/jiangmuran/vibepanel/internal/tmux"
)

// debugChunks dumps every PTY chunk to stderr when VIBEPANEL_DEBUG_CHUNKS is
// set. Diagnosing "who wrote to this terminal" from the outside is guesswork;
// this makes it an observation.
var debugChunks = os.Getenv("VIBEPANEL_DEBUG_CHUNKS") != ""

func truncateForLog(b []byte) string {
	const max = 120
	if len(b) > max {
		return string(b[:max]) + "..."
	}
	return string(b)
}

// ErrNotAttached means the session has no live PTY attachment.
var ErrNotAttached = errors.New("session: not attached")

// subscriberQueue is how many events a viewer may fall behind before it is
// dropped.
//
// Dropping rather than blocking is deliberate: the pump that reads the PTY
// feeds every viewer, so one browser on a bad connection must never be able to
// stall it — that would stall the agent behind it. A dropped viewer reconnects
// and replays from the ring buffer, which is exactly what the ring is for.
const subscriberQueue = 256

// subscriberBytes is the other half of that bound, and the one that is
// measured in the thing that actually costs memory.
//
// The pump reads the PTY in 32 KiB chunks and each queued event owns its copy,
// so 256 events is 8 MiB per subscribed terminal per viewer — four times the
// ring it complements, and a viewer keeps hidden terminals subscribed on
// purpose (SubscribeHidden), so one tab behind on a flood held tens of MiB
// across them. Nothing here was leaking; the ceiling was simply set in the
// wrong unit.
//
// Set to the ring's size, because that is what a drop costs: a viewer that
// falls a ring behind is replayed from the ring when it reconnects, so a
// deeper queue buys it nothing it would not be handed anyway.
const subscriberBytes = DefaultRingSize

// controllerGrace is how long a departed controller's grid stays frozen for
// them.
//
// Long enough to cover a reload, a phone locking, a tunnel dropping and a
// laptop lid closed for a meeting; short enough that "I opened the panel this
// morning" is not spent looking at yesterday's grid scaled into a corner. Two
// minutes is a guess, but it is a guess about human absence rather than about
// network timing, and it fails in the direction of handing the session to
// whoever is in front of it.
const controllerGrace = 2 * time.Minute

// Subscriber is one viewer of one session.
type Subscriber struct {
	Events chan Event

	// ClientID identifies the browser connection, so the manager can tell
	// whether an incoming resize comes from the viewer that owns the grid.
	ClientID string

	// hidden is a viewer still subscribed and not being looked at: a terminal
	// the browser keeps mounted off-screen so that switching back to it is
	// instant. While hidden it neither holds the grid nor receives live
	// EventOutput frames; sentUntil remembers where it stopped so SetHidden
	// can catch it up from the ring when shown again. Guarded by Live.mu.
	hidden bool

	// background means the browser tab itself is in the background (another
	// browser tab is active, the window is minimised, or the device screen is
	// locked). It is about claiming, not holding: a backgrounded tab never
	// claims the grid, on arrival or on any of the reconnects a sleeping
	// laptop makes every few minutes, but a tab that already holds it keeps
	// it. Releasing on background was tried (#50) and handed a phone's
	// session to the desktop while its owner was fetching a code from another
	// app. Live output keeps flowing, unlike hidden, so a monitor in another
	// window stays current. Guarded by Live.mu.
	background bool

	sentUntil int64

	// catchingUp is true while an asynchronous captureForReplay() is rebuilding
	// EventCatchUp after SetVisibility unhid a viewer whose sentUntil fell out
	// of the wrapped ring. While true, broadcastLocked withholds live
	// EventOutput so no live chunk arrives ahead of EventCatchUp; the capture's
	// tail slice covers everything written up to the moment EventCatchUp is
	// queued. Guarded by Live.mu.
	catchingUp bool
	// visSeq increments on every hidden<->visible transition so an in-flight
	// catchUpFromCapture started by an earlier unhide discards its result if
	// the viewer hid again before tmux answered. Guarded by Live.mu.
	visSeq uint64

	dropped atomic.Bool

	// queued is how many bytes of output are sitting in Events. The pump adds
	// on the way in and Took subtracts on the way out; see subscriberBytes.
	queued atomic.Int64
}

// mayClaim reports whether this subscriber may be handed an unowned grid:
// neither switched away inside the app nor parked in a background browser
// tab. Caller must hold Live.mu.
func (s *Subscriber) mayClaim() bool { return !s.hidden && !s.background }

// Took tells the subscriber that an event has left its queue, so that the byte
// bound tracks what is really held rather than only growing.
//
// Called by whoever reads Events, which is one place (internal/ws). A reader
// that forgets costs this viewer its subscription and nothing else: the count
// only ever rises, and the pump drops the viewer, which reconnects.
func (s *Subscriber) Took(ev Event) {
	if n := ev.byteLen(); n > 0 {
		s.queued.Add(-int64(n))
	}
}

// Dropped reports whether this subscriber fell too far behind and was cut off.
func (s *Subscriber) Dropped() bool { return s.dropped.Load() }

// Live is an attached session: a PTY running `tmux attach`, a replay buffer and
// the viewers watching it.
type Live struct {
	ID       string
	TmuxName string

	// captureSnapshot asks tmux for this pane's scrollback and screen; nil
	// when there is no tmux to ask. A field and not a call on the client so a
	// test can count the captures and hold one open. See captureForReplay.
	captureSnapshot func(ctx context.Context, maxHistoryLines int) (tmux.Snapshot, error)
	captureMu       sync.Mutex
	capturing       *replayCapture

	// onInput is Manager.OnInput, captured when the attachment was made; onKey
	// likewise.
	onInput func(sessionID string)
	onKey   func(sessionID string)
	onTouch func(sessionID string)

	mu   sync.RWMutex
	ptmx *os.File
	cmd  *exec.Cmd
	ring *RingBuffer
	subs map[*Subscriber]struct{}

	// stream names this attachment's output, for a viewer resuming it. An
	// offset into the ring means something only within one attachment: a
	// re-attach -- the panel restarting, the session detaching -- starts a new
	// ring whose offsets count from the history primed into it, and a viewer
	// resuming at its old offset would splice two unrelated streams together.
	// Random rather than a counter because it has to differ across processes.
	stream string

	cols, rows int

	// dark is what this session's terminal answers when an application asks
	// what colour its background is.
	//
	// It has to be answered, and it has to be answered *correctly*: the reply
	// used to be a hardcoded black with a hardcoded "scheme: dark", on the
	// reasoning that only tmux asks and only to pick a default. Codex asks too,
	// and draws its input box for the terminal it was told about -- so on a
	// light panel it drew a black box, and the text in it was black as well.
	// 「白色背景下，Codex 的输入框是纯黑色的，文字也是黑色的」.
	//
	// The palette itself lives in the browser and there is no way for the
	// server to know it; the browser sends this. Guarded by the same lock as
	// the grid, because it arrives from a viewer's goroutine and is read on the
	// pump's.
	dark bool
	// schemeReports is whether tmux has turned on DEC mode 2031 for this
	// client -- asked to be told, unprompted, when the palette changes. Set by
	// the pump from what tmux writes; read by SetScheme, which sends nothing
	// to a client that did not ask. See schemeReportsMode.
	schemeReports bool
	// schemes is each viewer's palette, by client id, and only the one whose
	// viewer drives the grid is what tmux is told. See SetScheme.
	schemes map[string]bool

	// controller is the ClientID whose viewport currently defines the grid.
	// Empty means nobody owns it right now.
	controller string

	// lastController is who owned it before they went away, and it is what
	// makes "unowned" mean two different things.
	//
	// Empty: nobody has ever driven this session, so the first viewer to
	// arrive should have it. Set: somebody was driving it and their connection
	// ended, so the grid is frozen at their size and only they may pick it up
	// again without asking.
	//
	// Without the distinction, any subscribe during the owner's absence took
	// the grid. Measured: desktop owns 112x34, phone joins passive and
	// correctly does not steal it, desktop's tab closes, and then the phone
	// merely *reloads* — reflowing the agent to 46x34, which is the exact
	// outcome the freeze on unsubscribe exists to prevent. The freeze only ever
	// protected the instant of departure. The returning desktop then found a
	// 46-column view it did not own.
	lastController string

	// lastControllerAt is when they went away, and it is what stops the freeze
	// from being a permanent claim.
	//
	// A reload is over in seconds. A laptop closed for the night is not coming
	// back before morning, and holding a session's grid at its size until then
	// means the next person to open the panel -- often the same person, in a
	// new tab -- is told they are a passive viewer of a session nobody else is
	// watching. Their terminal renders yesterday's grid scaled into the corner
	// with black either side of it, moving the layout rescales that instead of
	// reflowing it, and the only way out is a button offering to take control
	// from nobody. Those were three separate bug reports and one cause.
	//
	// The client id lives in sessionStorage, so it survives a reload and does
	// not survive closing the tab: "open the panel again tomorrow" is always a
	// stranger, which is why the identity check alone could not fix this.
	lastControllerAt time.Time

	// now is time.Now except in tests, which cannot wait out a grace period.
	now func() time.Time

	scanner *oscScanner
	// The pane's private modes, for a snapshot that does not continue the
	// viewer's stream. See modeTracker.
	modes  *modeTracker
	done   chan struct{}
	closed bool

	// pumped is closed by the pump goroutine as it returns. close() waits on
	// it so that "the attachment has ended" also means "no further callbacks".
	pumped chan struct{}

	// reconfiguredAt is when the terminal was last set up — attached or
	// resized. See settleWindow.
	reconfiguredAt time.Time

	// title is the last OSC 0/2 title that arrived on this PTY, and it is the
	// panel's second and only other source of a session name.
	//
	// The first is #{pane_title}, which the poller reads. A program that has
	// noticed $TMUX does not set that: it wraps its OSC in tmux's passthrough
	// DCS so the sequence reaches the terminal a human is actually looking at,
	// and tmux then forwards the bytes to its client — us — without touching
	// pane_title. Measured, with a real client attached:
	//
	//	printf '\033]2;X\007'                    pane_title becomes X
	//	printf '\033Ptmux;\033\033]2;X\007\033\\'  pane_title unchanged, client gets ESC]2;X BEL
	//
	// The scanner has always parsed that title, bounded it and broadcast it to
	// the browser as a title event, where nothing consumed it: no store write,
	// and no component passing onTitle. So a title sent the only way a
	// tmux-aware program sends one was parsed, truncated, delivered and thrown
	// away, and the session kept the name of the directory it was sitting in.
	title string
}

// settleWindow is how long after reconfiguring the terminal the pump stops
// treating output as activity.
//
// Attaching makes tmux repaint the pane, and so does resizing it. Both are a
// redraw of content that was already there — the terminal being set up, not
// the session doing anything. Counting them as activity has two consequences,
// both bad: every session reads as "working" the moment the panel starts, and
// merely opening a session that was waiting for you clears the state that said
// so, because subscribing resizes the grid.
//
// A quarter of a second is comfortably longer than a repaint and short enough
// that real output is not lost: the worst case is a session that printed in
// that window reading as quiet a couple of seconds early.
const settleWindow = 250 * time.Millisecond

// observeLatchedBell hands the detector a bell tmux recorded while nothing was
// listening, and consumes the record so the next read is a new bell.
//
// The flag is not consumed, because attaching is what consumes it, and it is
// read for the server a panel older than the alert-bell hook started, where it
// is the only answer there is.
func (m *Manager) observeLatchedBell(ctx context.Context, sessionID, tmuxName string) {
	if m.OnSignals == nil {
		return
	}
	info, err := m.tmux.Get(ctx, tmuxName)
	if err != nil || (!info.Bell && info.BellAt == 0) {
		return
	}
	if info.BellAt != 0 {
		_ = m.tmux.ClearBell(ctx, tmuxName)
	}
	m.OnSignals(Signals{SessionID: sessionID, Bell: true})
}

// Signals is what the pump observed in a slice of output. The manager hands it
// to whatever is deciding session state.
type Signals struct {
	SessionID string
	Bell      bool
	Titles    []string
	Bytes     int

	// Visible is true when the chunk contained something a person would see.
	//
	// Separate from Bytes because terminals emit a great deal that is not
	// output: mode changes, cursor moves, the re-initialisation tmux sends
	// after a capability query times out. Counting those as activity makes an
	// idle session look busy and clears the "waiting" state that matters most.
	Visible bool

	// Advanced is true when the chunk moved the screen forward rather than
	// redrawing it where it stood.
	//
	// A line feed, measured on this PTY over three seconds of steady state:
	// a spinner sends 480 bytes and none of them, an agent producing output
	// sends 430 bytes and twenty-two. It is what tells "went back to work"
	// apart from "is redrawing while it waits", which no timer can. See the
	// bell rule in Evaluate.
	Advanced bool
}

// advanced reports whether a chunk moved the screen forward rather than
// repainting it where it stood.
//
// It used to be `bytes.Contains(chunk, "\n")`, and that is true of a repaint.
// Measured against tmux 3.4 -- what Ubuntu 24.04 LTS ships -- attached to a
// pane running an agent's spinner, the client stream carries a whole-screen
// repaint several times a second:
//
//	"\x1b[H- waiting\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n..."
//
// Every one of those line feeds is tmux stepping down the screen erasing as it
// goes, and counting them as progress cleared the bell on an agent that was
// still waiting for an answer -- the one state this panel exists to report.
// tmux 3.6 repaints far less eagerly, which is why this was invisible here and
// arrived from CI.
//
// So a line feed only counts when the line it ends was not erased first. A
// line ending "\x1b[K\r\n" is a repainted line; anything else -- an agent
// printing "reading file 12\r\n" -- is the screen actually moving. Measured on
// the same tmux 3.4: eighteen chunks of spinner produce no advance, and
// eighteen chunks of real output produce seventeen.
func advanced(chunk []byte) bool {
	for i, b := range chunk {
		if b != '\n' {
			continue
		}
		j := i
		if j > 0 && chunk[j-1] == '\r' {
			j--
		}
		// ESC [ K, and the ESC [ 0 K spelling of the same thing.
		if j >= 3 && chunk[j-1] == 'K' && chunk[j-2] == '[' && chunk[j-3] == 0x1b {
			continue
		}
		if j >= 4 && chunk[j-1] == 'K' && chunk[j-2] == '0' && chunk[j-3] == '[' && chunk[j-4] == 0x1b {
			continue
		}
		return true
	}
	return false
}

// Manager owns every live attachment.
type Manager struct {
	tmux     *tmux.Client
	ringSize int

	mu   sync.RWMutex
	live map[string]*Live

	// attaching records sessions an Attach is currently building, so a second
	// caller waits for the first instead of starting its own. See Attach.
	attaching map[string]chan struct{}

	// detachedWhileAttaching names sessions a Detach asked for while an Attach
	// was still building them. See Attach's install step.
	detachedWhileAttaching map[string]bool

	// OnSignals, if set, is called from the pump goroutine whenever a chunk
	// produced something worth acting on. It must not block.
	OnSignals func(Signals)

	// OnInput, if set, is called when a viewer sends a session a line -- input
	// with a carriage return or a line feed in it. Called on the viewer's
	// goroutine; it must not block. The detector uses it to tell that a turn
	// an agent announced the end of has been followed by another.
	OnInput func(sessionID string)

	// OnKey, if set, is called when a viewer sends a session anything that is
	// not an escape sequence: a line, or a single key. A permission menu takes
	// `1` without Enter, and that keystroke is the only sign it was answered.
	// Escape sequences are left out because arrow keys moving through the menu,
	// and the focus reports a terminal sends on its own, answer nothing.
	OnKey func(sessionID string)

	// OnTouch, if set, is called for anything a person sends a session,
	// escape sequences included, and for a paste: everything but the reports a
	// terminal sends on its own (focus, mouse). Arrow keys moving through a
	// menu answer nothing for the detector, which is why OnKey leaves them
	// out, and are exactly the sign that somebody is at the prompt, which is
	// what this is for: the messages code types into a prompt only when
	// nobody is (internal/httpapi, ownerTypeReady).
	OnTouch func(sessionID string)

	// Log, if set, receives non-fatal problems.
	Log *slog.Logger

	// lastDark is the scheme the most recent browser reported, for sessions
	// that attach before any browser has reported anything about them.
	//
	// Without it a fresh Live answered "light", and that answer is not
	// harmless: tmux asks its client for colours the moment it attaches,
	// caches them, and hands them to every pane that asks later. Reconcile
	// attaches every session at startup, ahead of any browser, so on a panel
	// restart every session told tmux it was light -- and Codex, which asks
	// once when it starts, drew its message box at 222,224,227 underneath
	// light-grey default text. Measured on the live panel.
	//
	// Process memory, not the database. It is a guess until a browser speaks,
	// and SetScheme sends tmux the correction the moment one does, so the cost
	// of it being wrong after a restart is one query answered badly rather
	// than a session stuck that way.
	lastDark atomic.Bool
}

// RememberScheme records a browser's palette as the default for sessions that
// attach before one reports.
func (m *Manager) RememberScheme(dark bool) { m.lastDark.Store(dark) }

// SetScheme is a viewer's palette for one session, and the default for the
// next only when it became this one's: a phone glancing at a session a desk
// drives does not decide what the next session attached is drawn for.
func (m *Manager) SetScheme(l *Live, clientID string, dark bool) {
	if l.SetScheme(clientID, dark) {
		m.RememberScheme(dark)
	}
}

func (m *Manager) logf(format string, args ...any) {
	if m.Log != nil {
		m.Log.Debug(fmt.Sprintf(format, args...))
	}
}

// NewManager returns a manager attaching sessions on the given tmux client.
func NewManager(tm *tmux.Client, ringSize int) *Manager {
	if ringSize <= 0 {
		ringSize = DefaultRingSize
	}
	return &Manager{
		tmux:                   tm,
		ringSize:               ringSize,
		live:                   map[string]*Live{},
		attaching:              map[string]chan struct{}{},
		detachedWhileAttaching: map[string]bool{},
	}
}

// Attach starts a PTY running `tmux attach` for a session, if one is not
// already running. Attaching twice is a no-op, which lets callers treat it as
// "make sure this is live".
func (m *Manager) Attach(ctx context.Context, sessionID, tmuxName string, cols, rows int) (*Live, error) {
	// Claim the right to attach this session, or wait for whoever holds it.
	//
	// Checking the map and releasing the lock is not enough. What follows takes
	// a hundred milliseconds or more — capture-pane, then starting a PTY — and
	// two callers can walk through that window together, each starting a tmux
	// client and only one of them ending up in the map. The other client stays
	// attached with nothing owning it.
	//
	// That breaks the assumption the whole size arbitration rests on. With
	// `window-size latest`, the grid follows whichever client resized most
	// recently; a second client the panel has forgotten about turns every
	// resize into a fight and reflows the pane under a running TUI. And the two
	// callers are not hypothetical: the poller attaches every live session
	// while a subscribe attaches on demand.
	for {
		m.mu.Lock()
		if l, ok := m.live[sessionID]; ok {
			m.mu.Unlock()
			return l, nil
		}
		if wait, ok := m.attaching[sessionID]; ok {
			m.mu.Unlock()
			select {
			case <-wait:
				// Whoever held it is done, one way or the other. Round again:
				// either the attachment is in the map now, or it failed and
				// this caller takes its turn.
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		m.attaching[sessionID] = make(chan struct{})
		m.mu.Unlock()
		break
	}
	defer m.releaseAttach(sessionID)

	if cols <= 0 {
		cols = 120
	}
	if rows <= 0 {
		rows = 32
	}

	exists, err := m.tmux.Has(ctx, tmuxName)
	if err != nil {
		return nil, fmt.Errorf("session: check %s: %w", tmuxName, err)
	}
	if !exists {
		return nil, fmt.Errorf("session: tmux session %s does not exist", tmuxName)
	}

	// Prime the ring with the pane's history, so that scrolling back reaches
	// what happened before anybody was watching.
	//
	// This was here once and was deleted, correctly at the time: tmux's attach
	// began with `ESC[?1049h`, so everything after it drew on xterm's alternate
	// screen, which has no scrollback by definition. The primed lines went into
	// the normal buffer and were covered a millisecond later.
	//
	// That reason is gone. `terminal-overrides ',*:smcup@:rmcup@'` in
	// vibepanel.conf keeps tmux out of the alternate screen -- the deleted
	// comment predicted exactly this and named the setting -- so the normal
	// buffer is now the one being drawn on and the history lands where it can
	// be reached. Without this, scrollback exists only for output that arrived
	// while a browser happened to be attached: open a panel on an agent that
	// has been working for an hour and there is one screenful and nothing above
	// it, on every device. That is the reported "无法滚动向上/向下".
	//
	// The ring bounds the cost. tmux holds 20,000 lines per pane and the ring
	// keeps the tail of whatever it is given, which is the half a person
	// scrolls to first.
	//
	// Failure is not fatal: a session whose history cannot be read is still a
	// session worth attaching to, and the repaint below fills the screen either
	// way.
	ring := NewRingBuffer(m.ringSize)
	if history, cerr := m.tmux.CaptureHistory(ctx, tmuxName); cerr != nil {
		m.logf("capture history for %s: %v", tmuxName, cerr)
	} else if history != "" {
		// capture-pane separates lines with \n. A terminal needs \r\n: with
		// convertEol off -- and it is off, because an agent's own \n must not
		// be rewritten -- every line would start where the previous one ended
		// and the history would arrive as a diagonal.
		//
		// CaptureHistory stops at -E -1 (one line above the visible screen),
		// and tmux's attach begins with ESC[H ESC[2J, which erases the active
		// screen without scrolling it into scrollback. A single \r\n left the
		// last min(history, rows) lines sitting on the active screen where the
		// repaint immediately wiped them out; `rows` line feeds push every
		// primed line past row 0 into scrollback before ESC[2J clears the blank
		// padding below. ESC[0m first so background-colour erase does not fill
		// those blank lines with the last history line's background.
		ring.Write([]byte(strings.ReplaceAll(history, "\n", "\r\n") + "\x1b[0m" + strings.Repeat("\r\n", rows)))
	}

	// A bell that rang while no client was attached, handed to the detector as
	// if it had come down the wire: the same read Reconcile makes at startup,
	// covering every attach. The resources adoption runs between pane creation
	// and this point, and an agent that asks within that window would
	// otherwise read as working until something else spoke.
	//
	// Two sources, because the window flag alone left a race this could not
	// win: it is cleared by the attach a few lines below, so a bell landing
	// between the read and the client reaching the server was erased without
	// ever being forwarded. The alert-bell hook records the same bell in a
	// window option nothing but the panel clears, so a bell that lands in that
	// window is still there on the next poll. See vibepanel.conf.
	m.observeLatchedBell(ctx, sessionID, tmuxName)

	// A plain `attach`, not `attach -d`: detaching other clients would be
	// pointless (we are the only one) and actively harmful if a human is
	// debugging the same socket from a shell.
	args := append([]string{}, m.tmux.AttachArgs(tmuxName)...)
	cmd := exec.Command(m.tmux.Bin, args...)

	// TERM describes what tmux may send *us*. xterm.js is what actually renders
	// it, and it speaks xterm-256color; combined with the config's
	// `terminal-features ",*:RGB"` this is what allows 24-bit colour through.
	cmd.Env = append(os.Environ(), "TERM=xterm-256color")

	ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
	if err != nil {
		return nil, fmt.Errorf("session: start pty for %s: %w", tmuxName, err)
	}

	l := &Live{
		ID:             sessionID,
		TmuxName:       tmuxName,
		ptmx:           ptmx,
		cmd:            cmd,
		ring:           ring,
		stream:         id.New(),
		subs:           map[*Subscriber]struct{}{},
		cols:           cols,
		rows:           rows,
		scanner:        newOSCScanner(),
		modes:          newModeTracker(),
		done:           make(chan struct{}),
		pumped:         make(chan struct{}),
		reconfiguredAt: time.Now(),
		now:            time.Now,
		onInput:        m.OnInput,
		onKey:          m.OnKey,
		onTouch:        m.OnTouch,
		// Before the pump starts, because the pump is what answers tmux's
		// colour queries and it answers them on the first chunk. See lastDark.
		dark: m.lastDark.Load(),
	}
	if tm := m.tmux; tm != nil {
		l.captureSnapshot = func(ctx context.Context, maxHistoryLines int) (tmux.Snapshot, error) {
			return tm.CaptureSnapshot(ctx, tmuxName, maxHistoryLines)
		}
	}

	// Install, unless somebody asked for this session to go while it was being
	// built.
	//
	// The claim above stops two Attaches racing each other; it does nothing
	// about a Detach arriving in the middle of one. That Detach found nothing
	// in the map — the attachment did not exist yet — and returned, and then
	// this line put a live attachment into a map the caller had just been told
	// was empty. Nothing could close it afterwards, so it stayed attached to
	// tmux for the life of the process: a second client on a session that is
	// supposed to have exactly one, which is the assumption `window-size
	// latest` rests on.
	//
	// Found by attaching and detaching the same names from eight goroutines and
	// then asking tmux what was still connected after DetachAll. Whoever asked
	// for the session to be gone wins.
	m.mu.Lock()
	if m.detachedWhileAttaching[sessionID] {
		delete(m.detachedWhileAttaching, sessionID)
		m.mu.Unlock()
		// closeInternal(false), not close(): `go m.pump(l)` is below and has
		// not run, so waiting on l.pumped is waiting for a channel nobody will
		// ever close. It cost the full pumpDrain — measured 2.0056s — with the
		// attaching claim still held, because releaseAttach is a defer that
		// runs after this returns, so every other Attach for this session
		// queued behind a wait that had nothing to wait for. Same mistake as
		// the one closeFromPump exists for.
		l.closeInternal(false)
		// And reap it here. The only cmd.Wait is pump's deferred cleanup,
		// which never runs for a Live torn down before its pump started, so the
		// tmux client that closeInternal's timer kills two seconds later stayed
		// a zombie child of the panel for the life of the process.
		go func() { _ = l.cmd.Wait() }()
		return nil, ErrNotAttached
	}
	m.live[sessionID] = l
	m.mu.Unlock()

	go m.pump(l)
	return l, nil
}

// releaseAttach hands the claim back and wakes anyone waiting on it.
func (m *Manager) releaseAttach(sessionID string) {
	m.mu.Lock()
	ch := m.attaching[sessionID]
	delete(m.attaching, sessionID)
	// The note only applies to the attempt that was running when it was left.
	// Keeping it would make the *next* Attach throw away a good attachment.
	delete(m.detachedWhileAttaching, sessionID)
	m.mu.Unlock()
	if ch != nil {
		close(ch)
	}
}

// pump reads the PTY until it ends, feeding the ring, the scanner and every
// viewer.
func (m *Manager) pump(l *Live) {
	defer close(l.pumped)
	defer func() {
		l.broadcast(Event{Kind: EventExit})

		// Deregister before closing, so that Done() firing is a promise the
		// manager has already forgotten this session. The other order leaves a
		// window where a caller woken by Done() still sees it listed as live —
		// which is exactly long enough for a reconnect to attach to a corpse.
		m.mu.Lock()
		if m.live[l.ID] == l {
			delete(m.live, l.ID)
		}
		m.mu.Unlock()

		l.closeFromPump()
		_ = l.cmd.Wait()
	}()

	buf := make([]byte, 32*1024)
	for {
		n, err := l.ptmx.Read(buf)
		if n > 0 {
			chunk := buf[:n]

			// Copy before handing to subscribers: buf is reused on the next
			// read, and a viewer's queue may hold the slice past that point.
			out := make([]byte, n)
			copy(out, chunk)

			// The ring and the broadcast happen under one lock, and Subscribe
			// takes its snapshot under the same one.
			//
			// Writing the ring first and broadcasting after left a window: a
			// viewer registering between the two got the chunk in its replay
			// *and* then live, and printed it twice. The comment here used to
			// say that was the deliberate choice, on the grounds that the other
			// order would lose it instead — but the choice was between two
			// kinds of visible corruption, and it was never necessary. Holding
			// the lock across both makes a subscribe either entirely before
			// (snapshot without the chunk, then the broadcast reaches it) or
			// entirely after (snapshot with the chunk, and the broadcast has
			// already been to everyone who was registered).
			var bell bool
			var clips, titles []string
			var cols, rows int
			l.mu.Lock()
			l.ring.Write(chunk)
			l.scanner.feed(chunk)
			l.modes.feed(chunk)
			bell, clips, titles = l.scanner.drain()
			cols, rows = l.cols, l.rows
			l.broadcastLocked(Event{Kind: EventOutput, Data: out})
			for _, c := range clips {
				l.broadcastLocked(Event{Kind: EventClipboard, Text: c})
			}
			for _, t := range titles {
				l.broadcastLocked(Event{Kind: EventTitle, Text: t})
			}
			if len(titles) > 0 {
				// Kept rather than acted on here: naming a session is one
				// decision made in one place (deriveTitle), and the poller is
				// where that happens. Writing from the pump would put a
				// database write between the PTY and the viewers watching it,
				// and would give a program that repaints its title a way to
				// write a row several times a second.
				l.title = titles[len(titles)-1]
			}
			l.mu.Unlock()

			// Writing to the PTY stays outside the lock: it is I/O, and the
			// only thing on the other end of it is tmux.
			// Whether tmux wants to hear about palette changes. Recorded before
			// the replies below because the same attach burst carries both.
			if on, seen := schemeReportsMode(chunk); seen {
				l.mu.Lock()
				l.schemeReports = on
				l.mu.Unlock()
			}
			if reply := terminalQueryReplies(chunk, cols, rows, l.Dark()); len(reply) > 0 {
				if debugChunks {
					fmt.Fprintf(os.Stderr, "[reply] %s %s %q\n",
						time.Now().Format("15:04:05.000"), l.TmuxName, reply)
				}
				if _, werr := l.ptmx.Write(reply); werr != nil {
					m.logf("reply to terminal query on %s: %v", l.TmuxName, werr)
				}
			}
			if debugChunks {
				fmt.Fprintf(os.Stderr, "[chunk] %s %s n=%d %q\n",
					time.Now().Format("15:04:05.000"), l.TmuxName, n, truncateForLog(chunk))
			}
			if m.OnSignals != nil {
				// A bell is always reported: it is an event, not a redraw, and
				// tmux does not manufacture one while repainting.
				l.mu.RLock()
				since := time.Since(l.reconfiguredAt)
				l.mu.RUnlock()
				settled := since > settleWindow
				m.OnSignals(Signals{
					SessionID: l.ID, Bell: bell, Titles: titles,
					Bytes:    n,
					Visible:  settled && hasPrintable(chunk),
					Advanced: settled && advanced(chunk),
				})
			}
		}
		if err != nil {
			// EIO on a closed PTY is the normal way this ends: the tmux client
			// exited because the session was killed or the panel detached.
			return
		}
	}
}

// SetScheme records which way round a viewer's palette is, and makes it the
// session's when that viewer drives the grid.
//
// It follows control, the same rule as the grid and for the same reason: there
// is one terminal and it has one background, and whoever drives the size is
// the person working in it. It was last-writer-wins, which with a desk on the
// light theme and a phone on the dark one meant every glance at the phone
// repainted the desk's agent dark: a running Claude Code redraws itself the
// moment tmux passes the report on (measured, tmux 3.6 and Claude Code
// 2.1.337 with theme "auto"). Taking control takes the palette with it; see
// TakeControl.
//
// Nobody drives a session nobody has ever driven, and then the viewer who
// spoke is the one there is. A grid frozen for a viewer who went away keeps
// that viewer's palette, as it keeps their size, for controllerGrace.
//
// A change is also sent to tmux, and only a change, and only to a client that
// asked. tmux caches the colours it was told at attach and hands them to every
// pane that queries later; the only way to correct that cache is the report a
// terminal sends when its palette changes, which makes tmux ask again. Without
// it a browser switching theme changed what the pump would answer and nobody
// ever asked, so every agent started afterwards drew for the old palette.
//
// Only on a change, because this runs on every subscribe from every tab and
// each report makes tmux query twice more. Only when tmux turned mode 2031 on,
// because to a client that did not, the report is not a report: it is bytes on
// stdin, and tmux types them into the focused pane.
//
// Reports whether the palette was this viewer's to set.
func (l *Live) SetScheme(clientID string, dark bool) bool {
	l.mu.Lock()
	if l.schemes == nil {
		l.schemes = map[string]bool{}
	}
	l.schemes[clientID] = dark
	// A grid frozen for somebody who left is theirs for controllerGrace, as
	// the size is, and then it is whoever is looking at it. Without the second
	// half, a desk that closed its tab and opened a new one -- a new client
	// id, and the same size, so no take-control button -- could never change
	// the session's palette again.
	stale := !l.lastControllerAt.IsZero() && l.now().Sub(l.lastControllerAt) >= controllerGrace
	drives := l.controller == clientID ||
		(l.controller == "" && (l.lastController == "" || l.lastController == clientID || stale) && l.onScreenLocked(clientID))
	if !drives {
		l.mu.Unlock()
		return false
	}
	report, ptmx := l.adoptSchemeLocked(dark)
	l.mu.Unlock()
	writeSchemeReport(ptmx, report)
	return true
}

// onScreenLocked reports whether the viewer has a terminal on screen here. A
// session nobody drives takes the palette of somebody looking at it, not of a
// tab keeping it mounted off-screen, which may not even be on the same theme
// any more by the time anybody looks.
func (l *Live) onScreenLocked(clientID string) bool {
	for sub := range l.subs {
		if sub.ClientID == clientID && !sub.hidden && !sub.background {
			return true
		}
	}
	return false
}

// adoptSchemeLocked makes dark the session's palette, returning the report to
// send tmux, if any. The write is the caller's, after the lock: it is I/O, and
// tmux answers it by writing queries the pump has to take the lock to reply to.
func (l *Live) adoptSchemeLocked(dark bool) ([]byte, *os.File) {
	notify := l.dark != dark && l.schemeReports && !l.closed
	l.dark = dark
	if !notify || l.ptmx == nil {
		return nil, nil
	}
	return schemeReport(dark), l.ptmx
}

func writeSchemeReport(ptmx *os.File, report []byte) {
	if ptmx != nil && len(report) > 0 {
		_, _ = ptmx.Write(report)
	}
}

// Dark reports the recorded scheme.
func (l *Live) Dark() bool {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return l.dark
}

// Title returns the last OSC 0/2 title seen on this session's PTY.
//
// Empty when none has arrived, which is the normal case: with set-titles off
// tmux does not forward pane titles to its client, so the only titles that get
// here are the ones a program sent through passthrough on purpose.
func (l *Live) Title() string {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return l.title
}

// Get returns the live attachment for a session, if any.
func (m *Manager) Get(sessionID string) (*Live, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	l, ok := m.live[sessionID]
	return l, ok
}

// LiveIDs lists the sessions currently attached, in a stable order.
//
// Sorted because a caller compares the result against the previous one. The
// state snapshot embeds this list, and the poller broadcasts only when the
// serialised snapshot differs from the last one it sent. Ranging over a map
// gives a different order on every call, so that comparison found a difference
// on every tick, and an idle panel with two or more attached sessions pushed a
// full state snapshot to every viewer every two seconds. Nothing looked
// broken — it just quietly stopped being a push and went back to being a poll.
func (m *Manager) LiveIDs() []string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	ids := make([]string, 0, len(m.live))
	for id := range m.live {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// Paste delivers a block of text to a session as a paste.
//
// Deliberately not Live.Write: writing goes into the PTY as raw bytes, which
// makes a multi-line block arrive as line after line of typing. See
// tmux.Client.Paste for why that has to be tmux's job rather than this
// package's.
func (m *Manager) Paste(ctx context.Context, sessionID, text string) error {
	l, ok := m.Get(sessionID)
	if !ok {
		return ErrNotAttached
	}
	if err := m.tmux.Paste(ctx, l.TmuxName, text); err != nil {
		return err
	}
	if m.OnTouch != nil {
		m.OnTouch(sessionID)
	}
	return nil
}

// terminalReport is input the terminal sent by itself rather than a person:
// a focus change (CSI I, CSI O) or a mouse report (CSI M, CSI <), which
// arrive whenever the program has asked for them.
func terminalReport(p []byte) bool {
	switch {
	case len(p) == 0:
		return true
	case bytes.Equal(p, []byte("\x1b[I")), bytes.Equal(p, []byte("\x1b[O")):
		return true
	case bytes.HasPrefix(p, []byte("\x1b[M")), bytes.HasPrefix(p, []byte("\x1b[<")):
		return true
	}
	return false
}

// Detach ends the attachment without touching the tmux session.
//
// This is what shutdown calls. The distinction from Kill is the whole point of
// the architecture: detaching leaves every process running.
func (m *Manager) Detach(sessionID string) {
	m.mu.Lock()
	l, ok := m.live[sessionID]
	if ok {
		delete(m.live, sessionID)
	} else if _, building := m.attaching[sessionID]; building {
		// Nothing to close yet, but somebody is making one. Leave a note so it
		// throws away what it built instead of installing it.
		m.detachedWhileAttaching[sessionID] = true
	}
	m.mu.Unlock()
	if ok {
		l.close()
	}
}

// DetachAll ends every attachment. Sessions keep running.
func (m *Manager) DetachAll() {
	m.mu.Lock()
	all := make([]*Live, 0, len(m.live))
	for _, l := range m.live {
		all = append(all, l)
	}
	m.live = map[string]*Live{}
	// Same as Detach, for every attachment currently being built. This is the
	// shutdown path, so an Attach that installs itself after it has run leaves
	// a tmux client behind with the process that owned it already gone.
	for id := range m.attaching {
		m.detachedWhileAttaching[id] = true
	}
	m.mu.Unlock()

	// In parallel, because each close waits two seconds and they have nothing
	// to do with each other.
	//
	// A tmux client does not exit when its PTY is closed, so close() falls
	// through to the timer that kills it — "give the client a moment to exit on
	// its own" is not the exception here, it is every time. Serially that is
	// two seconds per session: measured 2025ms for one, 8030ms for four,
	// 16033ms for eight.
	//
	// The unit file sets TimeoutStopSec=20 and says "stopping the panel must
	// not wait on anything". At eleven sessions it waits longer than that and
	// systemd SIGKILLs the panel — on a setup built for a couple of dozen
	// agents, which is what this panel is for. The tmux sessions survive that
	// (KillMode=process), but nothing else about a shutdown does: no final
	// state written, and a unit that reports failed because 137 is not the
	// SuccessExitStatus it was told to expect.
	//
	// In parallel it is two seconds whatever the count.
	var wg sync.WaitGroup
	for _, l := range all {
		wg.Add(1)
		go func(l *Live) {
			defer wg.Done()
			l.close()
		}(l)
	}
	wg.Wait()
}

// ─── Live ─────────────────────────────────────────────────────────────────

// Subscribe registers a viewer and returns it along with the replay buffer it
// should render before processing live events.
//
// The snapshot is taken under the same lock that registers the subscriber, so
// no output can slip between the two and be lost.
func (l *Live) Subscribe(clientID string) (*Subscriber, []byte) {
	sub, r := l.subscribe(clientID, false, false, Resume{})
	return sub, r.Data
}

// SubscribeHidden is Subscribe for a viewer that starts off-screen. A browser
// that reconnects resubscribes every terminal it has mounted, and only the one
// on screen is arriving in the sense the claim below is about.
//
// It cannot be Subscribe followed by SetHidden. The claim clears the record of
// who left and when, and the release after it would stamp a new departure, so
// every reconnect would restart the grace period on a grid its owner walked
// away from an hour ago.
func (l *Live) SubscribeHidden(clientID string) (*Subscriber, []byte) {
	sub, r := l.subscribe(clientID, true, false, Resume{})
	return sub, r.Data
}

// Resume is where a viewer's terminal already is: the stream it was watching
// and the offset of the next byte it has not seen. The zero value asks for
// the whole snapshot.
type Resume struct {
	Stream string
	Since  int64
}

// Replay is what a subscribe hands the viewer to render before live output.
type Replay struct {
	Data []byte
	// Stream and Offset say where Data sits: the stream it belongs to and the
	// offset of its first byte. The viewer counts on from there, and sends
	// both back when it resumes.
	Stream string
	Offset int64
	// Continued means Data carries on from the viewer's Resume, so the
	// terminal keeps what it has. Otherwise it is the whole snapshot and the
	// terminal starts again from a clear screen.
	Continued bool
}

// maxReplayHistoryLines matches xterm.js's scrollback cap in Terminal.tsx;
// capturing further back would spend tmux CPU on lines the browser discards.
const maxReplayHistoryLines = 10_000

// snapshotCaptureTimeout bounds how long a subscribe waits on tmux when
// rebuilding scrollback after the ring buffer has wrapped.
const snapshotCaptureTimeout = 2 * time.Second

// SubscribeFrom is Subscribe or SubscribeHidden for a viewer that may already
// hold most of the snapshot. See RingBuffer.SnapshotFrom.
func (l *Live) SubscribeFrom(clientID string, hidden bool, from Resume) (*Subscriber, Replay) {
	return l.subscribe(clientID, hidden, false, from)
}

// SubscribeView is SubscribeFrom with browser-tab visibility: background=true
// keeps live output flowing (when hidden is false) while preventing an unseen
// or sleeping browser tab from claiming the grid. See Subscriber.background.
func (l *Live) SubscribeView(clientID string, hidden, background bool, from Resume) (*Subscriber, Replay) {
	return l.subscribe(clientID, hidden, background, from)
}

func (l *Live) subscribe(clientID string, hidden, background bool, from Resume) (*Subscriber, Replay) {
	sub := &Subscriber{
		Events:     make(chan Event, subscriberQueue),
		ClientID:   clientID,
		hidden:     hidden,
		background: background,
	}

	l.mu.Lock()
	if l.closed {
		close(sub.Events)
		l.mu.Unlock()
		return sub, Replay{Stream: l.stream}
	}
	replay := Replay{Stream: l.stream}
	sameStream := from.Stream != "" && from.Stream == l.stream

	// Every return below sets sub.sentUntil. SetHidden replays from it when the
	// terminal comes back on screen, so a branch that leaves it at zero makes
	// the next show replay the whole ring on top of what the viewer already
	// has.
	if hidden && sameStream && from.Since >= 0 && from.Since <= l.ring.Total() {
		// Reconnecting a terminal that is still off-screen on the same stream:
		// keep its offset and send nothing until SetHidden brings it back on
		// screen, rather than pushing megabytes for a pane nobody can see.
		replay.Offset = from.Since
		replay.Continued = true
		sub.sentUntil = from.Since
		report, ptmx := l.finishSubscribeLocked(sub)
		l.mu.Unlock()
		writeSchemeReport(ptmx, report)
		return sub, replay
	}
	if sameStream {
		if data, off, ok := l.ring.SnapshotFrom(from.Since); ok {
			replay.Data, replay.Offset, replay.Continued = data, off, true
			sub.sentUntil = l.ring.Total()
			report, ptmx := l.finishSubscribeLocked(sub)
			l.mu.Unlock()
			writeSchemeReport(ptmx, report)
			return sub, replay
		}
	}

	// Once the ring has wrapped, its bytes are the last minute of an inline
	// TUI's in-place spinner redraws (`ESC[10;1H ESC[J ...`) and the
	// conversation sitting in tmux's history has been evicted. Ask tmux for the
	// pane instead, outside l.mu so the PTY pump never stalls on a subprocess,
	// then stitch on whatever landed in the ring while tmux ran.
	if l.ring.Overflowed() && l.captureSnapshot != nil {
		l.mu.Unlock()
		snap, before, cerr := l.captureForReplay()
		l.mu.Lock()
		if l.closed {
			close(sub.Events)
			l.mu.Unlock()
			return sub, Replay{Stream: l.stream}
		}
		if cerr == nil {
			if tail, _, ok := l.ring.SnapshotFrom(before); ok {
				replay = l.renderCaptureLocked(snap, tail)
				sub.sentUntil = l.ring.Total()
				report, ptmx := l.finishSubscribeLocked(sub)
				l.mu.Unlock()
				writeSchemeReport(ptmx, report)
				return sub, replay
			}
		}
		// The capture failed, or took so long that the bytes written since it
		// began have themselves left the ring. The ring alone is still a
		// correct stream, only a short one.
	}

	replay = l.ringFallbackReplayLocked()
	sub.sentUntil = l.ring.Total()
	report, ptmx := l.finishSubscribeLocked(sub)
	l.mu.Unlock()
	writeSchemeReport(ptmx, report)
	return sub, replay
}

func (l *Live) renderCaptureLocked(snap tmux.Snapshot, tail []byte) Replay {
	autowrap := true
	if on, seen := l.modes.state[7]; seen {
		autowrap = on
	}
	rows := l.rows
	if rows <= 0 {
		rows = snap.PaneHeight
	}
	if rows <= 0 {
		rows = 24
	}
	rendered := formatSnapshot(snap, rows, autowrap)
	prefix := l.modes.prefix()
	data := make([]byte, 0, len(prefix)+len(rendered)+len(tail))
	data = append(data, prefix...)
	data = append(data, rendered...)
	data = append(data, tail...)
	return Replay{
		Stream: l.stream,
		Data:   data,
		Offset: l.ring.Total() - int64(len(data)),
	}
}

// ringFallbackReplayLocked builds a full-ring non-continuing Replay with the
// pane's current private modes prepended and Offset shifted to match.
func (l *Live) ringFallbackReplayLocked() Replay {
	replay := Replay{Stream: l.stream}
	replay.Data, replay.Offset, _ = l.ring.SnapshotFrom(-1)
	// The modes first, then the screen. Offset moves back by the same
	// amount: the viewer counts every byte it receives from Offset to find
	// its resume point, and these bytes are not in the stream, so without
	// the shift its next resume would skip that many real ones.
	if prefix := l.modes.prefix(); len(prefix) > 0 {
		replay.Data = append(prefix, replay.Data...)
		replay.Offset -= int64(len(prefix))
	}
	return replay
}

// replayCapture is one capture of the pane and the ring offset taken just
// before it was asked for.
type replayCapture struct {
	done   chan struct{}
	snap   tmux.Snapshot
	before int64
	err    error
}

// captureForReplay asks tmux for the pane, once for however many viewers are
// waiting.
//
// A ring that has wrapped stays wrapped, so from then on every subscribe that
// cannot resume comes here, and each capture is three tmux processes reading up
// to ten thousand lines. A panel restart or a network blip reconnects every
// viewer of a session in the same instant; without the sharing that was one
// set of forks per viewer for the same answer.
//
// The offset is read before tmux is asked, never after. tmux's grid is ahead of
// the ring by whatever is still unread in the PTY, so no offset marks the
// capture exactly, and the choice is which way to be wrong. Taken before, the
// tail can repeat output the capture already shows: a line printed while tmux
// ran may appear twice in scrollback. Taken after, that output would be in
// neither, and a missing line is the worse of the two because nothing later
// puts it back.
//
// Must be called without l.mu.
func (l *Live) captureForReplay() (tmux.Snapshot, int64, error) {
	l.captureMu.Lock()
	if c := l.capturing; c != nil {
		l.captureMu.Unlock()
		<-c.done
		return c.snap, c.before, c.err
	}
	c := &replayCapture{done: make(chan struct{}), before: l.ring.Total()}
	l.capturing = c
	l.captureMu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), snapshotCaptureTimeout)
	c.snap, c.err = l.captureSnapshot(ctx, maxReplayHistoryLines)
	cancel()

	l.captureMu.Lock()
	l.capturing = nil
	l.captureMu.Unlock()
	close(c.done)
	return c.snap, c.before, c.err
}

// formatSnapshot renders a tmux Snapshot as a byte stream for a fresh xterm.js
// instance sized to `rows` rows.
//
// Order matters at the end: DECSTBM (`ESC[Pt;Pbr`) homes the cursor to (1, 1)
// per VT100, so the scroll region has to be restored before CUP positions the
// cursor (including when an inline TUI's prompt sits below its scroll region).
func formatSnapshot(snap tmux.Snapshot, rows int, autowrap bool) []byte {
	var b bytes.Buffer
	b.Grow(len(snap.History) + len(snap.Screen) + rows*2 + 64)
	b.WriteString("\x1b[r\x1b[0m")
	if !autowrap {
		b.WriteString("\x1b[?7h")
	}
	if snap.History != "" {
		b.WriteString(strings.ReplaceAll(snap.History, "\n", "\r\n"))
		b.WriteString("\x1b[0m")
		b.WriteString(strings.Repeat("\r\n", rows))
	}
	b.WriteString("\x1b[H\x1b[2J")
	if snap.Screen != "" {
		b.WriteString(strings.ReplaceAll(snap.Screen, "\n", "\r\n"))
		b.WriteString("\x1b[0m")
	}
	if !autowrap {
		b.WriteString("\x1b[?7l")
	}
	if snap.PaneHeight > 0 && (snap.ScrollUpper > 0 || (snap.ScrollLower > 0 && snap.ScrollLower < snap.PaneHeight-1)) {
		fmt.Fprintf(&b, "\x1b[%d;%dr", snap.ScrollUpper+1, snap.ScrollLower+1)
	}
	fmt.Fprintf(&b, "\x1b[%d;%dH", snap.CursorY+1, snap.CursorX+1)
	return b.Bytes()
}

func (l *Live) finishSubscribeLocked(sub *Subscriber) ([]byte, *os.File) {
	l.subs[sub] = struct{}{}

	// A session nobody has ever driven goes to whoever opened it. Without this
	// the first viewer is told it is passive, renders at the stored grid and
	// scales it into a corner of the window — the session never fits the screen
	// it is being looked at on, and the only way out is a "take control" button
	// the user has no reason to think they need.
	//
	// A session whose driver stepped away is different: it stays frozen at
	// their grid until they come back, or until somebody else deliberately
	// takes it. See lastController.
	//
	// But only for a while. The freeze is a grace period, not a claim: it is
	// there so that a reload, a phone locking or a flaky minute does not cost
	// somebody the grid they are working in. Past that, whoever is actually
	// here should have the session they are actually looking at.
	//
	// Deciding this on "is anybody else connected" instead was wrong in the
	// other direction, and worth writing down because it looks right: the
	// desktop's tab closes, the phone opens the session a minute later as the
	// only viewer, and takes a 147-column agent view down to 46. Nobody was
	// there to protect, and the harm happened anyway. Recency is the property
	// that separates "reloading" from "gone".
	var report []byte
	var ptmx *os.File
	if sub.mayClaim() {
		report, ptmx = l.claimControlLocked(sub)
	}
	cols, rows := l.cols, l.rows

	// Tell the new viewer the authoritative grid immediately; without it a
	// passive viewer does not know what to scale to and renders at its own
	// size for one frame.
	select {
	case sub.Events <- Event{Kind: EventSize, Cols: cols, Rows: rows}:
	default:
	}
	return report, ptmx
}

// claimControlLocked gives an unowned grid to a viewer that has just arrived,
// under the rule described in subscribe: nobody has driven it, or it was this
// viewer who did, or whoever did has been gone longer than controllerGrace.
// When control moves to a viewer whose colour scheme is already recorded, its
// palette is adopted along with the grid; the caller writes any returned report
// after releasing l.mu.
func (l *Live) claimControlLocked(sub *Subscriber) ([]byte, *os.File) {
	stale := !l.lastControllerAt.IsZero() && l.now().Sub(l.lastControllerAt) >= controllerGrace
	if l.controller == "" && (stale || l.lastController == "" || l.lastController == sub.ClientID) {
		l.controller = sub.ClientID
		l.lastController = ""
		l.lastControllerAt = time.Time{}
		if dark, ok := l.schemes[sub.ClientID]; ok {
			return l.adoptSchemeLocked(dark)
		}
	}
	return nil, nil
}

// Unsubscribe removes a viewer.
func (l *Live) Unsubscribe(sub *Subscriber) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, ok := l.subs[sub]; !ok {
		return
	}
	delete(l.subs, sub)
	close(sub.Events)

	// A viewer leaving gives up control, but the grid is deliberately left
	// unowned rather than handed to whoever else happens to be watching.
	//
	// Most disconnects are temporary — a reload, a phone locking, a flaky
	// network. Handing the grid over on each one means refreshing your own
	// page gives it to the phone glancing at the session from across the room,
	// which immediately reflows a 147-column agent view down to 13 and leaves
	// the returning desktop stuck watching it. Freezing the grid instead keeps
	// it exactly as it was, and the returning viewer reclaims it on subscribe.
	//
	// The cost is that a lone remaining viewer keeps scaling until it taps
	// "take control" once. That is a deliberate, visible action rather than a
	// surprise.
	l.releaseControlLocked(sub)
}

// forgetSchemeLocked drops a viewer's palette once none of its connections is
// left, so the map is as large as the audience. Called from
// releaseControlLocked, which every way a viewer leaves goes through --
// including the two in broadcastLocked that never reach Unsubscribe.
//
// Nobody's is kept, the controller's included. A grid frozen for a viewer who
// left keeps their palette in l.dark, which is what tmux was told; the entry
// here is only for TakeControl, which needs a live connection, and every live
// connection has reported its palette on subscribe.
func (l *Live) forgetSchemeLocked(clientID string) {
	for other := range l.subs {
		if other.ClientID == clientID {
			return
		}
	}
	delete(l.schemes, clientID)
}

// releaseControlLocked gives the grid up when the subscriber that just went
// away was holding it — unless another connection of the same viewer still is.
//
// Both halves of that sentence are a bug that happened.
//
// Ownership is keyed on the browser's client id, which survives a reconnect in
// sessionStorage, and one WebSocket is one Subscriber. A socket that dies
// half-open is reconnected in half a second and resubscribes under the same
// client id, and the reap of the old one lands minutes later — so comparing
// the client id alone took the grid away from the connection that had replaced
// it. Nothing broadcasts a size after that, so the viewer went on being told it
// was the controller: it kept fitting its own terminal and publishing a size
// the server silently discarded, and was never offered the button that would
// have fixed it. "Duplicate tab" copies sessionStorage and does the same thing
// without any network trouble at all.
//
// And it has to run here rather than only in Unsubscribe, because
// broadcastLocked drops a viewer that cannot keep up by deleting it from
// l.subs — after which the Unsubscribe from the socket's own teardown finds
// nothing and returns early. The grid stayed owned by a client that was gone,
// with no departure timestamped, so the controllerGrace path below could never
// run and every later viewer was passive forever.
func (l *Live) releaseControlLocked(sub *Subscriber) {
	l.forgetSchemeLocked(sub.ClientID)
	if l.controller != sub.ClientID {
		return
	}
	for other := range l.subs { // sub is already gone from the map, or hidden
		// A hidden connection of the same viewer is not somebody still driving
		// the grid. It is the same browser keeping the terminal off-screen.
		if other.ClientID == sub.ClientID && !other.hidden {
			return
		}
	}
	l.controller = ""
	l.lastController = sub.ClientID
	l.lastControllerAt = l.now()
}

// SetHidden records whether a viewer's terminal is mounted off-screen.
// See SetVisibility.
func (l *Live) SetHidden(sub *Subscriber, hidden bool) {
	l.mu.Lock()
	report, ptmx := l.setVisibilityLocked(sub, hidden, sub.background)
	l.mu.Unlock()
	writeSchemeReport(ptmx, report)
}

// SetVisibility records both in-app visibility (hidden: mounted display:none
// while viewing another session) and browser-tab visibility (background:
// document.hidden is true).
//
// The browser keeps a few recently viewed terminals mounted and subscribed, so
// that switching back to one is a visibility change rather than a cold mount.
// Two consequences had to be separated from "somebody is looking":
//
//  1. Control. Measured before hidden existed: a desktop that had merely
//     visited a session held its grid indefinitely, and a viewer opening it
//     long after the grace period was still told it was passive, 144x46 frozen
//     for a terminal nobody could see. So hiding is leaving and showing is
//     arriving, under the same rules and with the same freeze in between.
//     Background is narrower, and only stops arriving: an unattended Mac tab
//     reconnecting every 1-3 minutes with hidden=false reclaimed a grid past
//     the grace window and shrank a 298x65 desktop session to 107x32, over
//     and over. See Subscriber.background for why it does not also leave.
//
//  2. Output. Keeping live output flowing to off-screen terminals meant two
//     hidden Antigravity CLI sessions spinning at ~33 KB/s each pushed 66 KB/s
//     over the viewer's single WebSocket and ran xterm.write() on the UI
//     thread continuously for panes with display:none. While hidden,
//     broadcastLocked withholds EventOutput and leaves sentUntil where the
//     viewer stopped; showing sends the missed ring slice (or the latest
//     snapshot if the ring wrapped past it) as EventCatchUp before live output
//     resumes. A background tab keeps its output, so a monitor in another
//     window stays current.
//
// A pair that has not changed does nothing. Repeating "I am on screen" is not
// arriving, and a subscriber that has already gone cannot claim anything.
func (l *Live) SetVisibility(sub *Subscriber, hidden, background bool) {
	l.mu.Lock()
	report, ptmx := l.setVisibilityLocked(sub, hidden, background)
	l.mu.Unlock()
	writeSchemeReport(ptmx, report)
}

func (l *Live) setVisibilityLocked(sub *Subscriber, hidden, background bool) ([]byte, *os.File) {
	if _, ok := l.subs[sub]; !ok || (sub.hidden == hidden && sub.background == background) {
		return nil, nil
	}
	wasHidden := sub.hidden
	couldClaim := sub.mayClaim()
	sub.hidden = hidden
	sub.background = background
	if wasHidden != hidden {
		sub.visSeq++
	}

	// Hiding is leaving. Going to the background is not: see background.
	if hidden {
		sub.catchingUp = false
		if !wasHidden {
			l.releaseControlLocked(sub)
		}
		return nil, nil
	}
	var report []byte
	var ptmx *os.File
	if !couldClaim && sub.mayClaim() {
		report, ptmx = l.claimControlLocked(sub)
	}
	if !wasHidden {
		return report, ptmx
	}
	if l.closed || sub.sentUntil >= l.ring.Total() {
		return report, ptmx
	}
	var replay Replay
	replay.Stream = l.stream
	replay.Data, replay.Offset, replay.Continued = l.ring.SnapshotFrom(sub.sentUntil)
	if !replay.Continued {
		// Once the viewer's resume offset has fallen out of a wrapped ring,
		// sending the raw ring alone with Continued: false clears xterm's
		// scrollback and dumps mid-stream cursor redraws on a blank screen.
		// Rebuild from tmux asynchronously off l.mu (and off the caller's WS
		// readLoop) while withholding live EventOutput until EventCatchUp
		// lands with the stitched tail.
		if l.ring.Overflowed() && l.captureSnapshot != nil {
			sub.catchingUp = true
			seq := sub.visSeq
			go l.catchUpFromCapture(sub, seq)
			return report, ptmx
		}
		replay = l.ringFallbackReplayLocked()
	}
	l.queueCatchUpLocked(sub, replay)
	return report, ptmx
}

func (l *Live) catchUpFromCapture(sub *Subscriber, seq uint64) {
	snap, before, cerr := l.captureForReplay()
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, ok := l.subs[sub]; !ok || l.closed || sub.hidden || !sub.catchingUp || sub.visSeq != seq {
		return
	}
	sub.catchingUp = false
	var replay Replay
	if cerr == nil {
		if tail, _, ok := l.ring.SnapshotFrom(before); ok {
			replay = l.renderCaptureLocked(snap, tail)
		} else {
			replay = l.ringFallbackReplayLocked()
		}
	} else {
		replay = l.ringFallbackReplayLocked()
	}
	l.queueCatchUpLocked(sub, replay)
}

func (l *Live) queueCatchUpLocked(sub *Subscriber, replay Replay) {
	ev := Event{
		Kind:   EventCatchUp,
		Replay: replay,
		Cols:   l.cols,
		Rows:   l.rows,
	}
	if sub.queued.Load() > subscriberBytes {
		sub.dropped.Store(true)
		delete(l.subs, sub)
		close(sub.Events)
		l.releaseControlLocked(sub)
		return
	}
	select {
	case sub.Events <- ev:
		sub.sentUntil = l.ring.Total()
		sub.queued.Add(int64(ev.byteLen()))
	default:
		sub.dropped.Store(true)
		delete(l.subs, sub)
		close(sub.Events)
		l.releaseControlLocked(sub)
	}
}

// Watched reports whether somebody is looking at this session: a viewer that
// is subscribed and not hidden. A hidden one is a terminal kept mounted off
// screen, and nothing it would be told changes what anyone sees. A background
// tab still counts: it is a window somebody left open to watch.
func (l *Live) Watched() bool {
	l.mu.RLock()
	defer l.mu.RUnlock()
	for sub := range l.subs {
		if !sub.hidden {
			return true
		}
	}
	return false
}

// broadcast delivers an event to every viewer, dropping any that is too far
// behind.
func (l *Live) broadcast(ev Event) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.broadcastLocked(ev)
}

// broadcastLocked is broadcast for callers already holding l.mu — the pump,
// which has to write the ring and deliver in one critical section.
func (l *Live) broadcastLocked(ev Event) {
	for sub := range l.subs {
		if (sub.hidden || sub.catchingUp) && ev.Kind == EventOutput {
			continue
		}
		// The byte bound, checked before the queue is offered the event: a
		// viewer under the event count can still be holding megabytes.
		n := int64(ev.byteLen())
		if sub.queued.Load()+n > subscriberBytes {
			l.dropLocked(sub)
			continue
		}
		select {
		case sub.Events <- ev:
			if ev.Kind == EventOutput {
				sub.sentUntil = l.ring.Total()
			}
			sub.queued.Add(n)
		default:
			// Full queue: this viewer cannot keep up. Cut it loose rather than
			// slowing the pump; it will reconnect and replay.
			l.dropLocked(sub)
		}
	}
}

// dropLocked cuts a viewer loose for falling behind: its queue closes with
// Dropped set, and a grid it held is released as when it leaves.
func (l *Live) dropLocked(sub *Subscriber) {
	sub.dropped.Store(true)
	delete(l.subs, sub)
	close(sub.Events)
	l.releaseControlLocked(sub)
}

// FallBehindForTest drops every subscription of clientID exactly as falling
// behind does. Another package's tests need it: whether a viewer falls behind
// depends on how fast tmux hands the pump output, and under -race tmux
// discards most of a flood before it reaches anybody's queue. Nothing in the
// panel calls it.
func (l *Live) FallBehindForTest(clientID string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for sub := range l.subs {
		if sub.ClientID == clientID {
			l.dropLocked(sub)
		}
	}
}

// Write sends input to the session. It does NOT change who owns the grid.
//
// Input and control are deliberately separate. Two reasons:
//
//  1. Not every byte a terminal sends is a person typing. xterm answers device
//     attribute queries, reports focus changes and acknowledges bracketed
//     paste, all through the same channel as keystrokes. Treating writes as
//     intent meant a viewer claimed the grid merely by loading the page —
//     which is exactly how this was found.
//
//  2. Even for real keystrokes it is the wrong behaviour. Glancing at a
//     session on a phone and answering "y" to a prompt is the mobile use case
//     this panel exists for; resizing the grid to 45 columns underneath the
//     desktop that is mid-edit is not what that person asked for.
//
// So a passive viewer can type freely, and taking the grid is an explicit act.
// See TakeControl.
func (l *Live) Write(clientID string, p []byte) (int, error) {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return 0, ErrNotAttached
	}
	ptmx := l.ptmx
	l.mu.Unlock()
	// The caller's count, not the filtered one: what it sent was handled.
	n := len(p)
	if p = stripColourReplies(p); len(p) == 0 {
		return n, nil
	}
	if l.onInput != nil && bytes.ContainsAny(p, "\r\n") {
		l.onInput(l.ID)
	}
	if l.onKey != nil && len(p) > 0 && p[0] != 0x1b {
		l.onKey(l.ID)
	}
	if l.onTouch != nil && !terminalReport(p) {
		l.onTouch(l.ID)
	}
	if _, err := ptmx.Write(p); err != nil {
		return 0, err
	}
	return n, nil
}

// Size returns the authoritative grid.
func (l *Live) Size() (cols, rows int) {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return l.cols, l.rows
}

// Controller returns the client that currently owns the grid size.
func (l *Live) Controller() string {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return l.controller
}

// Resize sets the grid, if the caller owns it.
//
// A resize from a viewer that does not own the grid is ignored rather than
// rejected: a browser window being dragged is not an error, it just does not
// get to reflow a session somebody else is using. Those viewers scale instead.
func (l *Live) Resize(clientID string, cols, rows int) error {
	if cols <= 0 || rows <= 0 {
		return fmt.Errorf("session: invalid size %dx%d", cols, rows)
	}
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return ErrNotAttached
	}
	// Only the owner may move the grid — including when it is unowned. An
	// unowned grid is one whose owner stepped away; letting the next window
	// resize claim it means a phone rotating in someone's pocket takes over a
	// session the desktop is about to come back to. Claiming happens on
	// subscribe (a viewer arriving) or through TakeControl (a deliberate tap),
	// both of which are things a person did on purpose.
	if l.controller != clientID {
		l.mu.Unlock()
		return nil // not an error: a passive viewer resizing its own window
	}
	if l.cols == cols && l.rows == rows {
		l.mu.Unlock()
		return nil
	}
	l.cols, l.rows = cols, rows
	// A resize makes tmux repaint the pane. That redraw is not the session
	// producing output, and treating it as such clears the very state the user
	// opened the session to act on.
	l.reconfiguredAt = time.Now()

	// The ioctl happens with the lock still held, and close() closes the PTY
	// with it held too.
	//
	// Every other user of l.ptmx copies the pointer, releases the lock and then
	// does its I/O — right for Write, whose write can block and must not stall
	// the pump or the other viewers, and safe there because os.File refcounts
	// reads and writes against Close. It is not safe here: pty.Setsize needs
	// the raw descriptor, and File.Fd() is valid only until Close is called.
	// A resize arriving as a session detaches therefore raced the descriptor
	// being destroyed, and a recycled fd would have taken the ioctl.
	//
	// Holding the lock across an ioctl costs microseconds and cannot block;
	// holding it across a write could block forever, which is why that one is
	// still outside.
	err := pty.Setsize(l.ptmx, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
	if err == nil {
		l.broadcastLocked(Event{Kind: EventSize, Cols: cols, Rows: rows})
	}
	l.mu.Unlock()
	if err != nil {
		return fmt.Errorf("session: resize: %w", err)
	}
	return nil
}

// TakeControl transfers grid ownership to a viewer, then applies its size.
func (l *Live) TakeControl(clientID string, cols, rows int) error {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return ErrNotAttached
	}
	moved := l.controller != clientID
	l.controller = clientID
	sameSize := l.cols == cols && l.rows == rows
	// The palette comes with the grid: see SetScheme.
	var report []byte
	var ptmx *os.File
	if dark, ok := l.schemes[clientID]; ok {
		report, ptmx = l.adoptSchemeLocked(dark)
	}
	l.mu.Unlock()
	writeSchemeReport(ptmx, report)

	if err := l.Resize(clientID, cols, rows); err != nil {
		return err
	}

	// Ownership can move without the grid moving — two windows the same size,
	// or one that has been through a layout change and back. Resize has nothing
	// to broadcast then, and EventSize is the only thing that tells a viewer
	// whether it is the controller, so without this nobody learns anything:
	// the new owner's interface still offers to take a grid it already holds,
	// and the previous owner goes on believing its window drives the session
	// while its resizes are silently ignored.
	if moved && sameSize {
		cols, rows = l.Size()
		l.broadcast(Event{Kind: EventSize, Cols: cols, Rows: rows})
	}
	return nil
}

// HandBack ends a borrowed grid: if from holds it, it goes to the first
// of these that is here to take it -- to, then any viewer that is on screen
// and in front and that eligible accepts -- and failing all of them to
// nobody, with no grace, so whoever arrives next has it.
//
// For a guest who took the grid over with the owner's leave. Unsubscribe
// alone is the wrong ending for that: it treats the guest as a driver
// stepping away and freezes the grid at the guest's window for
// controllerGrace, which leaves the owner, who is right there, looking at
// somebody else's size with a button to undo it.
//
// Every viewer is told the grid with EventSize, which is what tells the new
// owner it controls the session; its terminal fits itself on hearing it.
func (l *Live) HandBack(from, to string, eligible func(clientID string) bool) {
	l.mu.Lock()
	if l.closed || l.controller != from {
		l.mu.Unlock()
		return
	}
	pick := ""
	for sub := range l.subs {
		if sub.ClientID == from || !sub.mayClaim() || (eligible != nil && !eligible(sub.ClientID)) {
			continue
		}
		if sub.ClientID == to {
			pick = to
			break
		}
		if pick == "" {
			pick = sub.ClientID
		}
	}
	l.controller = pick
	l.lastController = ""
	l.lastControllerAt = time.Time{}
	// The palette goes back with the grid, as it came with it (TakeControl):
	// a guest on the dark theme handing back to a desk on the light one left
	// the desk's agent drawing for dark.
	var report []byte
	var ptmx *os.File
	if dark, ok := l.schemes[pick]; ok && pick != "" {
		report, ptmx = l.adoptSchemeLocked(dark)
	}
	l.broadcastLocked(Event{Kind: EventSize, Cols: l.cols, Rows: l.rows})
	l.mu.Unlock()
	writeSchemeReport(ptmx, report)
}

func (l *Live) awaitPump() {
	select {
	case <-l.pumped:
	case <-time.After(pumpDrain):
	}
}

// Done is closed once the attachment has ended.
func (l *Live) Done() <-chan struct{} { return l.done }

// close tears the attachment down exactly once.
// pumpDrain bounds how long close() waits for the pump goroutine.
//
// Closing the PTY unblocks its pending read, so the wait should be short. It
// was not: the pump's cleanup called close(), which waited on the channel that
// same goroutine closes afterwards, so every teardown ran this bound to the
// end. See closeFromPump.
//
// The bound stays, for what it was written for: shutdown detaches every
// session, and one PTY whose read somehow does not unblock should cost that
// session its final chunk rather than hang the process.
const pumpDrain = 2 * time.Second

func (l *Live) close() { l.closeInternal(true) }

// closeFromPump is close() as called by the pump's own goroutine.
//
// It must not wait for the pump, because it is the pump. The pump's deferred
// cleanup called close(), close() waited on l.pumped, and l.pumped is closed by
// a later defer in that same goroutine — so it waited for itself and was
// released only by the pumpDrain timeout.
//
// Two seconds, on every single attachment teardown. It looked like the killer
// timer below, which is also two seconds, so the arithmetic came out right
// against the wrong cause: detaching one session measured 2015ms, deleting a
// project with five 10029ms, and shutting down with eight sessions 16033ms.
// The comment on pumpDrain said the wait was "immediate in practice"; it was
// never once immediate.
func (l *Live) closeFromPump() { l.closeInternal(false) }

func (l *Live) closeInternal(waitForPump bool) {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		// Already closing elsewhere. Wait anyway: every caller is entitled to
		// the same guarantee, not just whichever one got here first.
		if waitForPump {
			l.awaitPump()
		}
		return
	}
	l.closed = true
	for sub := range l.subs {
		delete(l.subs, sub)
		close(sub.Events)
	}
	// Closed under the lock, so a resize cannot be part way through an ioctl
	// on this descriptor. See Resize.
	_ = l.ptmx.Close()
	l.mu.Unlock()

	close(l.done)

	// Ask the tmux client to go, now, and before the wait below.
	//
	// A tmux client does not exit when its PTY closes. The pump reaps it
	// before it reports done, so awaitPump waited for the client, and the
	// client waited for the SIGKILL the timer below sends two seconds later:
	// every Detach of an attachment more than a moment old took two seconds
	// -- deleting a session, deleting a project, a restart -- and forty tests
	// in internal/httpapi paid it in their teardown. SIGTERM is the client's
	// own clean exit, measured at a millisecond; the timer stays for a client
	// that ignores it. This is the panel's own tmux client, not the session:
	// the session's process is the tmux server's child and runs on (red line
	// 2), and Detach still returns only once the client is gone, so the
	// session is left with no client of ours attached.
	if l.cmd.Process != nil {
		_ = l.cmd.Process.Signal(syscall.SIGTERM)
	}

	// Wait for the pump to return before reporting the attachment ended.
	//
	// Without this, a chunk read just before the close is still in flight and
	// reaches OnSignals afterwards. The detector then rebuilds a tracker for a
	// session the caller has already deleted, and holds it for the life of the
	// process — and output is broadcast for a session nothing can reach any
	// more. Callers are entitled to "no more callbacks after Detach returns";
	// this is what makes that true.
	if waitForPump {
		l.awaitPump()
	}

	// The SIGKILL, for a client that did not take the SIGTERM above.
	go func() {
		timer := time.NewTimer(2 * time.Second)
		defer timer.Stop()
		<-timer.C
		if l.cmd.Process != nil {
			_ = l.cmd.Process.Kill()
		}
	}()
}
