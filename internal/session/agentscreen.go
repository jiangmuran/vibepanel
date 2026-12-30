package session

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// What an agent's own screen says it is doing, for the agents whose hooks do
// not say all of it.
//
// The heuristic's answer for an agent in the foreground is "working", always:
// it cannot tell an agent thinking from one sitting at its prompt, and says the
// thing true of both. For agy, pi and omp that was the whole story -- every one
// of them read working from launch to exit, an agy waiting on "Run this
// command?" included -- because none of them rings the bell (measured: zero
// BEL bytes from agy across a permission prompt) and only agy had a hook,
// which nobody had installed.
//
// Each of them draws its state, though, and in a fixed place. These read it.
// Every pattern below was taken off a live pane, agy 1.5.27, pi 1.0.0 and omp
// 19.4.1 on a throwaway tmux socket, and each one is what the agent's own
// source draws rather than what a model happened to write: a transcript that
// quotes "Run this command?" is not a dialog, because the dialog is only the
// dialog with its footer under it.
//
// What is read is a classification and nothing more. The caller feeds it to
// the detector only when it changes (see the poller), so a hook report that
// arrives later still outranks it, and a screen that has not moved says
// nothing new.

// screenTail is how many non-blank lines from the bottom are read. agy's
// tallest dialog, a permission prompt with a long command, is about twenty.
const screenTail = 30

// ScreenState reads a pane's visible screen for agent and says what the agent
// is doing, or ok == false when the screen does not say: a menu, a picker, a
// layout this does not know.
func ScreenState(agent, screen string) (st State, ok bool) {
	lines := tailLines(screen, screenTail)
	switch agent {
	case "agy":
		return agyScreen(lines)
	case "pi":
		return piScreen(lines)
	case "codex":
		return codexScreen(lines)
	}
	return "", false
}

// ReadsScreen reports whether ScreenState knows agent's screen, so the poller
// captures a pane only when something will read it.
func ReadsScreen(agent string) bool { return agent == "agy" || agent == "pi" || agent == "codex" }

// tailLines returns up to n non-blank lines from the bottom of screen, with
// trailing spaces removed, oldest first.
func tailLines(screen string, n int) []string {
	all := strings.Split(strings.ReplaceAll(screen, "\r", ""), "\n")
	out := make([]string, 0, n)
	for i := len(all) - 1; i >= 0 && len(out) < n; i-- {
		l := strings.TrimRight(all[i], " \t")
		if strings.TrimSpace(l) == "" {
			continue
		}
		out = append(out, l)
	}
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return out
}

// agy's dialogs, by the line that heads each one. All four are strings in the
// binary; the first three were drawn on a live pane.
var agyDialogHeads = []string{
	"Requesting permission for:",                 // a command
	"Allow access to this file?",                 // a file outside the workspace
	"Do you trust the contents of this project?", // a new directory
}

// agyQuestion heads ask_user's dialog: "Question 1/1: Which color do you prefer?".
var agyQuestion = regexp.MustCompile(`^\s*Question \d+/\d+:`)

func agyScreen(lines []string) (State, bool) {
	if len(lines) == 0 {
		return "", false
	}
	// Every agy dialog ends in the same footer -- "↑/↓ Navigate · tab Amend",
	// "· enter Confirm", "· enter Select · esc Skip" -- and is drawn at the
	// bottom. The footer is what makes a heading a live dialog rather than
	// text in the scrollback; the heading is what makes it a question rather
	// than /model's picker, which somebody opened and is looking at.
	footer := false
	for _, l := range lastN(lines, 6) {
		if strings.Contains(l, "↑/↓ Navigate") {
			footer = true
			break
		}
	}
	if footer {
		// Above the footer and close to it. The longest dialog measured, a
		// permission with its four options, has its heading nine lines up;
		// a heading further up than this is an answered dialog still in the
		// scrollback above some other picker.
		for _, l := range lastN(lines, 16) {
			if agyQuestion.MatchString(l) {
				return StateWaiting, true
			}
			for _, h := range agyDialogHeads {
				if strings.Contains(l, h) {
					return StateWaiting, true
				}
			}
		}
	}
	// The status line under the input box: "esc to cancel" while a turn runs
	// (and under a dialog, which is why dialogs are read first), "? for
	// shortcuts" at rest. Both share the line with the mode and the model on
	// the right.
	for _, l := range lastN(lines, 2) {
		switch {
		case strings.HasPrefix(strings.TrimSpace(l), "esc to cancel"):
			return StateWorking, true
		case strings.HasPrefix(strings.TrimSpace(l), "? for shortcuts"):
			return StateDone, true
		}
	}
	return "", false
}

// pi draws a busy agent as a status indicator set into the top border of its
// input box -- "── ⠋ Working ─────" -- and the same border without one at
// rest. The word is not read: an extension can change it (setWorkingMessage),
// and retrying and compacting draw their own sentences there, all of which
// mean busy. What is read is the shape: a border, a glyph, words, border.
var (
	piBusyBorder = regexp.MustCompile(`^─+ \S{1,2} .*\S ─+$`)
	piIdleBorder = regexp.MustCompile(`^─{8,}$`)
)

func piScreen(lines []string) (State, bool) {
	busy, border := false, false
	for _, l := range lastN(lines, 12) {
		t := strings.TrimSpace(l)
		switch {
		case piBusyBorder.MatchString(t):
			busy = true
		case piIdleBorder.MatchString(t):
			border = true
		case startsWithSpinner(t):
			// `--tui-mode regular`, pi 0.99's layout: the loader is a line of
			// its own above the input, "⠋ Working...".
			busy = true
		}
	}
	switch {
	case busy:
		return StateWorking, true
	case border:
		return StateDone, true
	}
	return "", false
}

// Codex 0.178, inline (--no-alt-screen). Its hooks say everything once its
// first prompt has been sent, and nothing before: from launch to that prompt
// the heuristic read "working", always, so a message the person typed in
// waited behind a turn that was never going to end. The screen is read for
// that gap (the poller stops asking once a hook or the rollout speaks).
//
// The footer "? for shortcuts" is drawn at rest and while a turn runs, so it
// alone says nothing. What differs: a turn draws "• Working (3s • esc to
// interrupt)" above the composer, and every dialog ends in its own confirm
// line and hides the composer -- an approval "Press enter to confirm or esc
// to cancel", the hook review "enter confirm · esc skip" -- where its first
// option is drawn "› 1. Yes, proceed", the same mark as the composer's
// prompt. So a dialog is read first, and rest is the footer under a composer
// with nothing running.
var codexDialogFeet = []string{
	"Press enter to confirm or esc to cancel",
	"enter confirm · esc skip",
}

func codexScreen(lines []string) (State, bool) {
	tail := lastN(lines, 8)
	for _, l := range tail {
		for _, f := range codexDialogFeet {
			if strings.Contains(l, f) {
				return StateWaiting, true
			}
		}
	}
	for _, l := range tail {
		if strings.Contains(l, "esc to interrupt") {
			return StateWorking, true
		}
	}
	footer, composer := false, false
	for _, l := range lastN(lines, 2) {
		if strings.Contains(l, "? for shortcuts") {
			footer = true
		}
	}
	for _, l := range lastN(lines, 4) {
		t := strings.TrimLeft(l, " ")
		if strings.HasPrefix(t, "› ") && !codexOption.MatchString(t) {
			composer = true
		}
	}
	if footer && composer {
		return StateDone, true
	}
	return "", false
}

// codexOption is a dialog's selected option, "› 1. Yes, proceed (y)".
var codexOption = regexp.MustCompile(`^› \d+\. `)

// startsWithSpinner reports whether s begins with a braille spinner frame and a
// space: pi's Loader and every TUI library it borrows from.
func startsWithSpinner(s string) bool {
	r, size := utf8.DecodeRuneInString(s)
	return r >= 0x2801 && r <= 0x28FF && strings.HasPrefix(s[size:], " ")
}

func lastN(lines []string, n int) []string {
	if len(lines) <= n {
		return lines
	}
	return lines[len(lines)-n:]
}

// ompTitle finds omp's state glyph in its terminal title: "π > label" at rest,
// "π ! label" when a dialog wants a person, and a spinner frame (or ":" in its
// static style) while working -- omp's utils/title-generator.ts, read out of
// the binary and watched on a live pane. A title prefix may come before it.
var ompTitle = regexp.MustCompile(`(?:^|\s)π (\S)(?:\s|$)`)

// TitleState reads the title an agent set for its state, or ok == false. Only
// omp puts its state there; pi's title is "π - <directory>" and says nothing,
// which is why this is asked per agent rather than of every title.
//
// A title is no help when somebody turned omp's off, or replaced it with the
// session name; then nothing matches and the extension is the only source.
func TitleState(agent, title string) (State, bool) {
	if agent != "omp" {
		return "", false
	}
	m := ompTitle.FindStringSubmatch(title)
	if m == nil {
		return "", false
	}
	switch g := m[1]; {
	case g == ">":
		return StateDone, true
	case g == "!":
		return StateWaiting, true
	case unicode.IsLetter([]rune(g)[0]), unicode.IsDigit([]rune(g)[0]):
		// A word is a label, not a state. Anything else is a spinner frame
		// -- "-" is the line spinner's first -- and those are not listed,
		// because a symbol theme may set its own. ("π - <directory>" is
		// pi's title, and pi's title is never read.)
		return "", false
	}
	return StateWorking, true
}
