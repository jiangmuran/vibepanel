// Package ws carries terminal traffic between the browser and the session
// manager over a single multiplexed WebSocket.
//
// One connection per browser, not one per terminal. A user with a main session
// plus four bottom terminals would otherwise hold five sockets, and mobile
// browsers throttle background connections aggressively enough that some of
// them would quietly stall.
package ws

import (
	"encoding/binary"
	"errors"
)

// Frame types for binary messages. Text messages are JSON and carry control.
const (
	// FrameData is terminal bytes, in either direction. It is binary because
	// it is the overwhelming majority of traffic and base64 in JSON would cost
	// a third more bandwidth for nothing.
	FrameData byte = 0x00

	// FrameReplay is the scrollback a viewer receives when it subscribes.
	//
	// It has to be distinguishable from live output. The buffer contains
	// whatever the application sent, including terminal capability queries
	// (device attributes, cursor position reports). A freshly created xterm
	// answers those as it parses them — and the answer goes to the shell,
	// which types it at the prompt. Without this flag every page reload
	// injects something like "[?1;2c" into whatever the session was doing.
	FrameReplay byte = 0x01
)

// binaryHeaderLen is the type byte plus the uint32 stream reference.
const binaryHeaderLen = 5

// ErrShortFrame means a binary frame was too small to contain a header.
var ErrShortFrame = errors.New("ws: short binary frame")

// EncodeReplay builds a replay frame. See FrameReplay for why it is separate.
func EncodeReplay(ref uint32, payload []byte) []byte {
	out := EncodeData(ref, payload)
	out[0] = FrameReplay
	return out
}

// EncodeData builds a binary data frame for a stream.
//
// Streams are addressed by a small integer assigned at subscribe time rather
// than by their id string. At 60 frames a second across five terminals, a
// 16-character id in every frame is real overhead for a value the peer already
// knows.
func EncodeData(ref uint32, payload []byte) []byte {
	out := make([]byte, binaryHeaderLen+len(payload))
	out[0] = FrameData
	binary.BigEndian.PutUint32(out[1:5], ref)
	copy(out[binaryHeaderLen:], payload)
	return out
}

// DecodeData splits a binary frame into its stream reference and payload.
//
// The returned payload aliases the input; callers that keep it must copy.
func DecodeData(frame []byte) (ref uint32, payload []byte, err error) {
	if len(frame) < binaryHeaderLen {
		return 0, nil, ErrShortFrame
	}
	if frame[0] != FrameData && frame[0] != FrameReplay {
		return 0, nil, errors.New("ws: unknown binary frame type")
	}
	return binary.BigEndian.Uint32(frame[1:5]), frame[binaryHeaderLen:], nil
}

// ─── control messages, client to server ───────────────────────────────────

// ClientMessage is any JSON message from the browser. The Type field selects
// which of the other fields are meaningful.
type ClientMessage struct {
	Type string `json:"t"`

	SessionID string `json:"sessionId,omitempty"`
	Ref       uint32 `json:"ref,omitempty"`
	Cols      int    `json:"cols,omitempty"`
	Rows      int    `json:"rows,omitempty"`

	// Text carries a MsgPaste body. Input otherwise arrives as binary frames;
	// a paste is not keystrokes and does not travel as them.
	Text string `json:"text,omitempty"`

	// Dark carries a MsgScheme body, and rides along on MsgSubscribe so the
	// answer is right before an application has a chance to ask. A pointer
	// because "the viewer did not say" and "the viewer said light" are
	// different, and only the first should leave the recorded value alone.
	Dark *bool `json:"dark,omitempty"`

	// Submit asks for a carriage return after the paste.
	//
	// Server-side because the two travel by different roads — the paste
	// through the tmux command socket, the return through the PTY — and a
	// client sending them one after another is racing them. Sending the return
	// only once the paste has been accepted is the only ordering that holds.
	Submit bool `json:"submit,omitempty"`

	// Hidden rides on MsgSubscribe and MsgVisibility: the viewer is keeping
	// this terminal mounted off-screen. See session.Live.SetHidden.
	Hidden bool `json:"hidden,omitempty"`

	// Background rides on MsgSubscribe and MsgVisibility: the browser tab
	// itself is in the background (another tab active, window minimised or
	// screen locked). Unlike Hidden, live output still flows, but a
	// backgrounded tab does not hold or claim grid control.
	Background bool `json:"background,omitempty"`

	// Stream and Since ride on MsgSubscribe from a viewer whose terminal
	// already shows that stream up to byte offset Since, as the last
	// MsgSubscribed told it. The server then sends only what came after, if it
	// still has it. Since is a pointer because offset 0 is a real position.
	Stream string `json:"stream,omitempty"`
	Since  *int64 `json:"since,omitempty"`

	// Timing carries a MsgLoadTiming body.
	Timing *LoadTiming `json:"timing,omitempty"`
}

// LoadTiming is the browser's half of one terminal load: milliseconds from the
// subscribe (or from the restart, after a reconnect) to each mark, -1 for a
// mark that never happened. Mirrors LoadTiming in web/src/protocol/wire.ts.
type LoadTiming struct {
	Bytes        int  `json:"bytes"`
	SubscribedMS int  `json:"subscribedMs"`
	FirstByteMS  int  `json:"firstByteMs"`
	ReceivedMS   int  `json:"receivedMs"`
	ReadyMS      int  `json:"readyMs"`
	Reconnect    bool `json:"reconnect"`
	Resumed      bool `json:"resumed"`
	Hidden       bool `json:"hidden"`
}

// valid bounds what a browser can put in the log. The numbers arrive from the
// client, so a negative byte count or a nine-digit wait is refused rather than
// recorded as a measurement.
func (t *LoadTiming) valid() bool {
	const maxMS = 10 * 60 * 1000
	inRange := func(ms int) bool { return ms >= -1 && ms <= maxMS }
	return t.Bytes >= 0 && t.Bytes <= 64<<20 &&
		inRange(t.SubscribedMS) && inRange(t.FirstByteMS) && inRange(t.ReceivedMS) &&
		t.ReadyMS >= 0 && t.ReadyMS <= maxMS
}

// Client message types.
const (
	// MsgSubscribe asks to start receiving a session's output. The server
	// replies with MsgSubscribed carrying the stream reference and the replay
	// buffer arrives as ordinary data frames straight afterwards.
	MsgSubscribe = "subscribe"

	// MsgUnsubscribe stops the stream and frees the reference.
	MsgUnsubscribe = "unsubscribe"

	// MsgPaste delivers a block of text as a paste rather than as typing.
	//
	// Keystrokes go into the PTY as bytes, and a multi-line block sent that
	// way is indistinguishable from someone pressing Enter after every line:
	// a shell runs each one, and an agent acts on the first sentence of a
	// three-line instruction before it has read the third. Bracketed paste is
	// what makes it one submission, and only the pane's own application knows
	// whether it wants the markers — so this goes through tmux, which tracks
	// that per pane, instead of through the PTY.
	MsgPaste = "paste"

	// MsgResize reports the viewer's viewport. Honoured only if this viewer
	// controls the session; otherwise the server ignores it and the viewer
	// keeps scaling to the authoritative grid.
	MsgResize = "resize"

	// MsgTakeControl claims the grid for this viewer and applies its size.
	MsgTakeControl = "takeControl"

	// MsgVisibility says a subscribed terminal went off-screen or came back.
	// Hiding gives the grid up the way unsubscribing does and showing claims
	// it the way subscribing does; the stream keeps running either way. The
	// server answers with MsgSize, because the viewer's belief about whether
	// it is controlling may just have stopped being true.
	MsgVisibility = "visibility"

	// MsgScheme tells a session which way round the viewer's palette is, so
	// that an application asking the terminal what colour it is gets an answer
	// that matches what the person is looking at. See Live.dark.
	MsgScheme = "scheme"

	// MsgLoadTiming reports how long a terminal took to load, from the
	// browser's side. Logged beside the server's own subscribe timing when
	// VIBEPANEL_DEBUG_TIMING is set, and otherwise dropped: the server's half
	// alone cannot see the network or the parse, which is where a slow switch
	// usually is.
	MsgLoadTiming = "loadTiming"

	// MsgPing keeps intermediaries from closing an idle connection. Mobile
	// networks and reverse proxies both do this on quiet sockets.
	MsgPing = "ping"
)

// ─── control messages, server to client ───────────────────────────────────

// ServerMessage is any JSON message to the browser.
type ServerMessage struct {
	Type string `json:"t"`

	SessionID string `json:"sessionId,omitempty"`
	Ref       uint32 `json:"ref,omitempty"`
	Cols      int    `json:"cols,omitempty"`
	Rows      int    `json:"rows,omitempty"`
	Text      string `json:"text,omitempty"`
	Message   string `json:"message,omitempty"`

	// ReplayBytes and ReplayChunks describe the snapshot that follows a
	// subscription. They let a client report transfer progress instead of
	// showing an indeterminate spinner while a phone receives a large replay.
	ReplayBytes  int `json:"replayBytes,omitempty"`
	ReplayChunks int `json:"replayChunks,omitempty"`

	// ReplayStream and ReplayOffset place the replay in the session's output:
	// which attachment it is from, and the stream offset of its first byte.
	// The viewer adds every byte it receives after that, and sends both back
	// on its next subscribe to resume instead of starting over.
	ReplayStream string `json:"replayStream,omitempty"`
	ReplayOffset int64  `json:"replayOffset,omitempty"`
	// Resumed means the replay continues the viewer's terminal from where it
	// stopped, so the viewer must not clear it first.
	Resumed bool `json:"resumed,omitempty"`

	// Controlling tells the viewer whether it owns the grid, so the UI can show
	// a "take control" affordance instead of silently ignoring resizes.
	Controlling bool `json:"controlling,omitempty"`
}

// Server message types.
const (
	// MsgSubscribed confirms a subscription and assigns its stream reference.
	MsgSubscribed = "subscribed"

	// MsgSize announces the authoritative grid for a session.
	MsgSize = "size"

	// MsgClipboard carries text the pane copied via OSC 52.
	MsgClipboard = "clipboard"

	// MsgTitle carries a new pane title for automatic tab naming.
	MsgTitle = "title"

	// MsgExit means the session ended; the viewer should stop expecting output.
	MsgExit = "exit"

	// MsgDropped means this viewer fell too far behind and its stream was cut.
	// The client resubscribes, which replays from the ring buffer.
	MsgDropped = "dropped"

	// MsgError reports a failed request without closing the connection.
	MsgError = "error"

	// MsgPong answers MsgPing.
	MsgPong = "pong"

	// MsgState carries the full project and session list after anything
	// changed. A full snapshot rather than a delta: the list is small, and a
	// delta protocol is a second source of truth that can drift from the first
	// in ways nobody notices until the sidebar is showing a session that was
	// killed ten minutes ago.
	MsgState = "state"

	// MsgPanel says a project's note or todo list changed elsewhere, without
	// carrying either: they are per project, they can be long, and pushing a
	// document to every viewer on every keystroke would be waste. The panel
	// that cares refetches.
	//
	// This arrived as a bare string in the sender while its nine siblings had
	// constants, which is the drift this file exists to prevent.
	MsgPanel = "panel"

	// MsgResources carries the memory question: the alert the governor is
	// raising, or null when it has gone. An event rather than part of the
	// snapshot, for the reason MsgPanel is one.
	MsgResources = "resources"

	// MsgDevice is a browser signing in or a token used from a new address
	// (`event: "new"`, with the device), or the list of them changing.
	MsgDevice = "device"

	// MsgMessage is a message between sessions, the owner and programs
	// (docs/messages.md) sent, refused, read or rejected, or the rules
	// around them changed: refetch. It carries the words only for a message
	// to the owner, which the page shows as a toast.
	MsgMessage = "message"

	// MsgInputRequest says a session asked to type into another, or such a
	// request was answered or ran out: refetch. The text is never on it.
	MsgInputRequest = "inputRequest"

	// MsgNotice is a session speaking up (`vibepanel me notify`): a toast
	// on every open page, and a browser notification when the page is not
	// in front. An event, not part of the snapshot: it happened once.
	MsgNotice = "notice"

	// MsgCollab says something about sharing changed: an invite claimed, a
	// proposal waiting, a guest's line typed. The page refetches the list;
	// "proposal" and "sent" carry the words so it can say who wrote what.
	MsgCollab = "collab"
)

// AllServerMessages and AllClientMessages exist so the two ends of this
// protocol can be compared.
//
// The names live here and again in web/src/protocol/wire.ts as a union type,
// and nothing checked that the two agreed. A message the server sends and the
// client's switch has no case for is discarded in silence — which is exactly
// how a viewer that had been cut off would stop recovering, with no error
// anywhere. TestMessageTypesMatchTheClient reads that file and compares.
var (
	AllServerMessages = []string{
		MsgSubscribed, MsgSize, MsgClipboard, MsgTitle, MsgExit,
		MsgDropped, MsgError, MsgPong, MsgState, MsgPanel, MsgResources, MsgNotice, MsgCollab, MsgDevice, MsgMessage, MsgInputRequest,
	}
	AllClientMessages = []string{
		MsgSubscribe, MsgUnsubscribe, MsgResize, MsgTakeControl, MsgPing,
		MsgPaste, MsgScheme, MsgVisibility, MsgLoadTiming,
	}
)
