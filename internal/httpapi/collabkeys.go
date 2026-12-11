package httpapi

import (
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// What a guest's keys look like on the owner's screen (docs/collab.md §5):
// a keycap rising from the session's row and title, the session's live card
// when the owner is looking at another one. The owner asked to see a guest's
// hands on their session from wherever they are in the panel, and "a guest
// started typing" once every two minutes did not say what they were doing.
//
// Glyphs, not bytes: the owner sees on their own screen what the keys did,
// so this is the keys themselves as a keyboard labels them, and nothing a
// key could carry that the screen does not already show the owner.

// keysEvery is how often one seat's keys reach the owner's pages: every page
// the owner has open gets every event, so a guest typing at full speed is
// gathered into a dozen events a second rather than one per key.
const keysEvery = 80 * time.Millisecond

// keysMax is the most glyphs one event carries. More than that in 80 ms is a
// paste or a held key; the last ones are the ones worth drawing.
const keysMax = 16

// pasteGlyph stands for input too long to be keys pressed one at a time.
const pasteGlyph = "⧉"

// stopGlyph is a keys seat's Stop, which is whatever stops the agent in its
// profile: said as stopping it, not as the key that does.
const stopGlyph = "Stop"

// seatKeyGlyphs are the named keys a keys seat presses (collab.keyNames).
var seatKeyGlyphs = map[string]string{
	"up": "↑", "down": "↓", "left": "←", "right": "→", "enter": "⏎", "tab": "⇥", "stop": stopGlyph,
}

// seatKeyGlyph is the glyph for a named key: its symbol, or itself (a digit,
// y, n).
func seatKeyGlyph(k string) string {
	if g, ok := seatKeyGlyphs[k]; ok {
		return g
	}
	return k
}

// keyGlyphs turns what a guest's terminal sent into the keys it was.
func keyGlyphs(b []byte) []string {
	s := string(b)
	// A paste, bracketed or not: one glyph, never its text.
	if strings.HasPrefix(s, "\x1b[200~") || utf8.RuneCountInString(s) > 8 && !strings.HasPrefix(s, "\x1b") {
		return []string{pasteGlyph}
	}
	var out []string
	for len(s) > 0 {
		if strings.HasPrefix(s, "\x1b") {
			g, n := escapeGlyph(s)
			if g != "" {
				out = append(out, g)
			}
			s = s[n:]
			continue
		}
		r, n := utf8.DecodeRuneInString(s)
		s = s[n:]
		switch {
		case r == '\r' || r == '\n':
			out = append(out, "⏎")
		case r == 0x7f || r == 0x08:
			out = append(out, "⌫")
		case r == '\t':
			out = append(out, "⇥")
		case r == ' ':
			out = append(out, "␣")
		case r < 0x20:
			out = append(out, "^"+string(rune('@'+r)))
		case r == utf8.RuneError:
		default:
			out = append(out, string(r))
		}
	}
	return out
}

// escapeGlyph names the escape sequence at the start of s and says how long
// it is. Escape alone is Esc; the arrows and a few named keys are their
// symbols; anything else -- a mouse report, a focus report, a function key --
// is consumed and drawn as nothing.
// namedEscapes is read for every escape a guest sends: a package value, not
// a map built per call.
var namedEscapes = []struct{ seq, glyph string }{
	{"\x1b[A", "↑"}, {"\x1b[B", "↓"}, {"\x1b[C", "→"}, {"\x1b[D", "←"},
	{"\x1bOA", "↑"}, {"\x1bOB", "↓"}, {"\x1bOC", "→"}, {"\x1bOD", "←"},
	{"\x1b[Z", "⇧⇥"}, {"\x1b[3~", "Del"}, {"\x1b[H", "Home"}, {"\x1b[F", "End"},
	{"\x1b[5~", "PgUp"}, {"\x1b[6~", "PgDn"}, {"\x1b\r", "⌥⏎"},
}

func escapeGlyph(s string) (string, int) {
	if len(s) == 1 {
		return "Esc", 1
	}
	for _, n := range namedEscapes {
		if strings.HasPrefix(s, n.seq) {
			return n.glyph, len(n.seq)
		}
	}
	// An X10 mouse report is CSI M and three raw bytes, which the CSI rule
	// below would end at the M and draw as three keys.
	if strings.HasPrefix(s, "\x1b[M") {
		return "", min(len(s), 6)
	}
	// A CSI or SS3 sequence: up to its final byte.
	if s[1] == '[' || s[1] == 'O' {
		for i := 2; i < len(s); i++ {
			if s[i] >= 0x40 && s[i] <= 0x7e {
				return "", i + 1
			}
		}
		return "", len(s)
	}
	// Escape then a key is Alt and that key; Escape then Escape is two.
	if s[1] == 0x1b {
		return "Esc", 1
	}
	r, n := utf8.DecodeRuneInString(s[1:])
	if r < 0x20 || r == utf8.RuneError {
		return "Esc", 1
	}
	return "⌥" + string(r), 1 + n
}

// keyBook gathers each seat's glyphs between events.
type keyBook struct {
	mu   sync.Mutex
	seat map[string]*keyRun
}

type keyRun struct {
	sessionID, label string
	glyphs           []string
	sent             time.Time
	timer            *time.Timer
}

// add records a seat's keys and calls send now, or once keysEvery has passed
// since the last event. send runs without the book's lock held.
func (k *keyBook) add(seatID, sessionID, label string, glyphs []string, now time.Time, send func(sessionID, label string, glyphs []string)) {
	if len(glyphs) == 0 {
		return
	}
	k.mu.Lock()
	if k.seat == nil {
		k.seat = map[string]*keyRun{}
	}
	r := k.seat[seatID]
	if r == nil {
		// A seat that went with its session never reaches forget; one
		// that has said nothing for a while is dropped here instead.
		for id, old := range k.seat {
			if old.timer == nil && now.Sub(old.sent) > time.Minute {
				delete(k.seat, id)
			}
		}
		r = &keyRun{}
		k.seat[seatID] = r
	}
	r.sessionID, r.label = sessionID, label
	r.glyphs = append(r.glyphs, glyphs...)
	if len(r.glyphs) > keysMax {
		r.glyphs = r.glyphs[len(r.glyphs)-keysMax:]
	}
	if r.timer != nil {
		k.mu.Unlock()
		return
	}
	wait := keysEvery - now.Sub(r.sent)
	if wait <= 0 {
		out := r.glyphs
		r.glyphs, r.sent = nil, now
		k.mu.Unlock()
		send(sessionID, label, out)
		return
	}
	r.timer = time.AfterFunc(wait, func() {
		k.mu.Lock()
		// A seat forgotten while this waited says nothing more; Stop
		// cannot always stop a timer that has already started.
		if k.seat[seatID] != r {
			k.mu.Unlock()
			return
		}
		out, sid, lbl := r.glyphs, r.sessionID, r.label
		r.glyphs, r.sent, r.timer = nil, time.Now(), nil
		k.mu.Unlock()
		if len(out) > 0 {
			send(sid, lbl, out)
		}
	})
	k.mu.Unlock()
}

// forget drops a seat that has gone, and anything it had not sent.
func (k *keyBook) forget(seatID string) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if r := k.seat[seatID]; r != nil && r.timer != nil {
		r.timer.Stop()
	}
	delete(k.seat, seatID)
}
