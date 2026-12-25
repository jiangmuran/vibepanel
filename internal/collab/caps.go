// Package collab is what a person a session is shared with may do: the four
// levels, the routes each one opens, the keys a guest may press and the text
// a guest may send. docs/collab.md is the design.
//
// Pure, like internal/plugins/caps.go, for the same reason: the permission
// model is a table, and a table can be read, tested and argued about without
// a server. The HTTP layer asks this package and decides nothing itself.
package collab

import (
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// Level is how much a guest may do. Each includes everything the one before
// it does, except that propose and drive are two answers to the same
// question (what happens to what the guest writes) and a seat has one.
type Level string

const (
	View    Level = "view"
	Keys    Level = "keys"
	Propose Level = "propose"
	Drive   Level = "drive"
)

// Levels in order, least first. The owner's dialog draws them in this order.
var Levels = []Level{View, Keys, Propose, Drive}

// Valid reports whether l came from this enum. A level decides what a
// stranger may do to somebody's terminal, so an unknown one is refused
// rather than defaulted in either direction.
func Valid(l Level) bool {
	switch l {
	case View, Keys, Propose, Drive:
		return true
	}
	return false
}

// Cap is one thing a seat may do, which is one route.
type Cap string

const (
	// CapWatch is the hello and the screen: every level has it.
	CapWatch Cap = "watch"
	// CapKeys is pressing a key from the fixed set.
	CapKeys Cap = "keys"
	// CapPropose is writing a line the owner approves before it is typed.
	CapPropose Cap = "propose"
	// CapSend is writing a line that is typed at once.
	CapSend Cap = "send"
	// CapType is typing into the terminal itself: every key, Ctrl and Alt
	// included, and the mouse, as one more device of the owner's would.
	// It is the shell through the agent and nothing narrower, which is why
	// it is drive's and nobody else's.
	CapType Cap = "type"
	// CapTakeover is asking for the grid: the session takes the guest's
	// window size until the owner takes it back. Asked for, never taken --
	// the owner allows each one.
	CapTakeover Cap = "takeover"
)

// caps is the whole permission model. Not a ladder computed from an order:
// a list per level, so that what a level grants is read here, in one line,
// and a test can hold it.
var caps = map[Level][]Cap{
	View:    {CapWatch},
	Keys:    {CapWatch, CapKeys},
	Propose: {CapWatch, CapKeys, CapPropose},
	Drive:   {CapWatch, CapKeys, CapSend, CapType, CapTakeover},
}

// Can reports whether a seat at level l has capability c. False for an
// unknown level, whatever c is.
func Can(l Level, c Cap) bool {
	for _, have := range caps[l] {
		if have == c {
			return true
		}
	}
	return false
}

// Lifetimes. A seat always expires; there is no "never", because a seat is
// for a piece of work that ends.
const (
	// MaxLife is the longest a seat at any level but drive may live.
	MaxLife = 7 * 24 * time.Hour
	// MaxDriveLife is the longest a drive seat may live, counted from when it
	// became one. Drive is a shell through an agent; a day is the cap.
	MaxDriveLife = 24 * time.Hour
	// ClaimWindow is how long an invite may sit unopened. Shorter than the
	// seat: a link nobody opened today is one somebody forgot about, and it
	// is still a live credential in whatever chat it was pasted into.
	ClaimWindow = 24 * time.Hour
)

// Expiry is a lifetime the owner chooses from. Named, not a duration a
// request carries, so the cap is enforced by the vocabulary.
type Expiry string

const (
	Hour Expiry = "hour"
	Day  Expiry = "day"
	Week Expiry = "week"
)

// Life is how long a seat made with e at level l lives, and false when the
// pair is not allowed: an unknown expiry, or a week of drive.
func Life(e Expiry, l Level) (time.Duration, bool) {
	var d time.Duration
	switch e {
	case Hour:
		d = time.Hour
	case Day:
		d = 24 * time.Hour
	case Week:
		d = MaxLife
	default:
		return 0, false
	}
	if l == Drive && d > MaxDriveLife {
		return 0, false
	}
	return d, true
}

// Key is a key a guest may press, by the name the guest page sends.
type Key string

// keyNames maps what the guest page sends to tmux's key names. The set is
// what an agent's menu takes and nothing else: arrows, Enter, Tab, a digit,
// y and n. No Ctrl, no Alt, no letters but y and n -- a letter is typing,
// and typing is what propose and drive are for.
var keyNames = map[Key]string{
	"up": "Up", "down": "Down", "left": "Left", "right": "Right",
	"enter": "Enter", "tab": "Tab",
	"1": "1", "2": "2", "3": "3", "4": "4", "5": "5", "6": "6", "7": "7", "8": "8", "9": "9",
	"y": "y", "n": "n",
}

// KeyStop is the one key that is not in the table: it stops the agent, and
// what stops an agent is the agent's own profile (Escape for most, C-c for a
// shell), which the server looks up. It works in any state.
const KeyStop Key = "stop"

// TmuxKey is the tmux name for k, and false for anything outside the set,
// KeyStop included: the caller resolves that one itself.
func TmuxKey(k Key) (string, bool) {
	name, ok := keyNames[k]
	return name, ok
}

// KeyNeedsWaiting reports whether k may only be pressed while the agent is
// waiting for an answer. Every key but stop: an arrow and a return at an
// idle prompt re-send the last line in some agents, and a digit is typing.
func KeyNeedsWaiting(k Key) bool { return k != KeyStop }

// MaxText is the most a guest may write in one line, in runes.
const MaxText = 2000

// MaxLabel is the most an owner's label for a seat may be, in runes.
const MaxLabel = 40

// CleanText checks what a guest wrote and returns it ready to paste, or ""
// and false.
//
// Newlines and tabs are kept: a multi-line suggestion is a real thing, and
// tmux pastes it as one bracketed paste. Every other control character is
// refused rather than stripped, ESC above all: a paste carrying ESC [ 2 0 1 ~
// ends the bracketed paste early and the rest arrives as keystrokes, which is
// how a line becomes a key sequence. Refused, not stripped, so what the owner
// approved is byte for byte what is typed.
func CleanText(s string) (string, bool) { return CleanTextUpTo(s, MaxText) }

// CleanTextUpTo is CleanText with another length. Messages between sessions
// (docs/messages.md) are held to the same characters, because the one they
// are written to is a terminal too: a message read with `vibepanel me msg`
// is printed into the reader's pane, and one typed into its prompt is a
// paste, so ESC is the same escape from either.
func CleanTextUpTo(s string, max int) (string, bool) {
	if !utf8.ValidString(s) {
		return "", false
	}
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.TrimRight(s, " \t\n")
	s = strings.TrimLeft(s, "\n")
	if strings.TrimSpace(s) == "" || utf8.RuneCountInString(s) > max {
		return "", false
	}
	for _, r := range s {
		if r == '\n' || r == '\t' {
			continue
		}
		if unicode.IsControl(r) || r == '\u2028' || r == '\u2029' || isBidiControl(r) || isHidden(r) {
			return "", false
		}
	}
	return s, true
}

// isHidden is what draws as nothing and still reaches the agent: the format
// characters (zero-width space, word joiner, soft hyphen, the tag block at
// U+E0000 that spells ASCII invisibly) and the variation selectors beyond
// the two emoji use. A model reads tag characters as text, so a proposal of
// "run the tests" with a tagged instruction behind it would be approved as
// the first and acted on as both. The zero-width joiner stays: emoji
// sequences are made of it, and alone it carries nothing.
func isHidden(r rune) bool {
	switch {
	case r == '\u200d', r == '\ufe0e', r == '\ufe0f':
		return false
	case unicode.Is(unicode.Cf, r):
		return true
	case r >= '\ufe00' && r <= '\ufe0d', r >= 0xe0100 && r <= 0xe01ef:
		return true
	}
	return false
}

// isBidiControl is the set that can make what the owner reads in the
// approval card differ from what the agent receives (CVE-2021-42574's
// "Trojan Source"). An approval is a person reading the text, so the text
// has to read as what it is.
func isBidiControl(r rune) bool {
	switch {
	case r >= '\u202a' && r <= '\u202e', r >= '\u2066' && r <= '\u2069', r == '\u200e', r == '\u200f', r == '\u061c':
		return true
	}
	return false
}

// CleanLabel trims and bounds the owner's label for a seat. Labels are the
// owner's own words and only the owner and the guest see them, but they are
// drawn in both, so the same refusals as text apply; one that fails becomes
// empty rather than an error, because a label is optional.
func CleanLabel(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	for _, r := range s {
		if unicode.IsControl(r) || isBidiControl(r) || isHidden(r) {
			return ""
		}
	}
	if utf8.RuneCountInString(s) > MaxLabel {
		s = string([]rune(s)[:MaxLabel])
	}
	return s
}

// Device is a coarse name for the browser that claimed a seat, from its
// User-Agent: enough for the owner to tell "the phone" from "the laptop" in
// the list, and nothing that identifies a person.
func Device(ua string) string {
	switch {
	case strings.Contains(ua, "iPhone"):
		return "iPhone"
	case strings.Contains(ua, "iPad"):
		return "iPad"
	case strings.Contains(ua, "Android"):
		return "Android"
	case strings.Contains(ua, "Macintosh"), strings.Contains(ua, "Mac OS X"):
		return "Mac"
	case strings.Contains(ua, "Windows"):
		return "Windows"
	case strings.Contains(ua, "CrOS"):
		return "ChromeOS"
	case strings.Contains(ua, "Linux"):
		return "Linux"
	}
	return ""
}
