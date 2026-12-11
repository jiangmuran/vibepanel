package session

import (
	"context"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/jiangmuran/vibepanel/internal/tmux"
)

func TestSchemeReportsMode(t *testing.T) {
	for _, tc := range []struct {
		in       string
		on, seen bool
	}{
		{"ordinary output", false, false},
		{"\x1b[?2031h", true, true},
		{"\x1b[?2031l", false, true},
		{"\x1b[?2031h then \x1b[?2031l", false, true},
		{"\x1b[?2031l then \x1b[?2031h", true, true},
	} {
		on, seen := schemeReportsMode([]byte(tc.in))
		if on != tc.on || seen != tc.seen {
			t.Errorf("schemeReportsMode(%q) = %v, %v; want %v, %v", tc.in, on, seen, tc.on, tc.seen)
		}
	}
}

// TestASchemeChangeIsSentOnceAndOnlyToAClientThatAsked.
//
// Two ways to get this wrong, and both are worse than not doing it.
//
// Sent to a client that never turned mode 2031 on, `\x1b[?997;1n` is not a
// report -- it is bytes on stdin, and tmux types them into whichever pane has
// focus. And sent on every call rather than on a change, it goes to tmux on
// every subscribe from every tab, each one making tmux ask for the colours
// again.
//
// A pipe stands in for the PTY, which is all SetScheme touches.
func TestASchemeChangeIsSentOnceAndOnlyToAClientThatAsked(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close() //nolint:errcheck // test
	defer w.Close() //nolint:errcheck // test

	read := func() string {
		_ = r.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
		buf := make([]byte, 64)
		n, _ := r.Read(buf)
		return string(buf[:n])
	}

	// A viewer on screen, which is who reports a palette: see onScreenLocked.
	l := &Live{ptmx: w, subs: map[*Subscriber]struct{}{{ClientID: "desk"}: {}}}

	l.SetScheme("desk", true)
	if got := read(); got != "" {
		t.Errorf("sent %q to a client that never asked for scheme reports", got)
	}

	l.mu.Lock()
	l.schemeReports = true
	l.mu.Unlock()

	l.SetScheme("desk", false)
	if got := read(); got != "\x1b[?997;2n" {
		t.Errorf("switching to light sent %q, want the light report", got)
	}
	l.SetScheme("desk", false)
	if got := read(); got != "" {
		t.Errorf("an unchanged scheme was sent again: %q", got)
	}
	l.SetScheme("desk", true)
	if got := read(); got != "\x1b[?997;1n" {
		t.Errorf("switching to dark sent %q, want the dark report", got)
	}
}

// TestTmuxIsToldWhichThemeTheBrowserIsOn, against a real tmux.
//
// tmux's own `#{client_theme}` is the witness, and it is the same thing that
// was read off the running panel when this was found: six clients, every one
// of them "light", on a panel being used in dark mode.
//
// Both halves. RememberScheme before Attach is the restart case -- Reconcile
// attaches every session before any browser has spoken. SetScheme after is a
// browser switching theme on a session that is already attached.
func TestTmuxIsToldWhichThemeTheBrowserIsOn(t *testing.T) {
	ctx := context.Background()
	tm := newTestTmux(t)

	// `#{client_theme}` arrived in tmux 3.6. On anything older it expands to
	// the empty string rather than failing, so this test read "" and reported
	// it as the panel having told tmux nothing -- which is what it did on
	// every CI run from the commit that added it: the runner installs tmux
	// from Ubuntu's archive, which is 3.4, and main was red for three pushes
	// before anybody looked at the workflow rather than at `make verify`.
	//
	// Skipped rather than weakened: what it proves needs tmux to have somewhere
	// to report the answer. The rule itself -- a change is sent, once, and only
	// to a client that asked -- is checked without any tmux at all by
	// TestASchemeChangeIsSentOnceAndOnlyToAClientThatAsked above.
	//
	// An unparseable version runs the test, following AtLeastMinimum: a
	// version string nobody recognises is likelier to be new than old, and
	// failing loudly is better than skipping silently.
	if v, err := tm.Version(ctx); err == nil {
		if major, minor, ok := tmux.ParseVersion(v); ok && (major < 3 || (major == 3 && minor < 6)) {
			t.Skipf("tmux %s has no #{client_theme}; it arrived in 3.6", v)
		}
	}

	const name = "vp_scheme"
	if err := tm.Create(ctx, tmux.CreateOptions{
		Name: name, Dir: t.TempDir(), Width: 100, Height: 30,
		Command: []string{"sh", "-c", "sleep 60"},
	}); err != nil {
		t.Fatalf("Create: %v", err)
	}
	m := NewManager(tm, 64<<10)
	t.Cleanup(m.DetachAll)

	m.RememberScheme(true)
	live, err := m.Attach(ctx, "s1", name, 100, 30)
	if err != nil {
		t.Fatalf("Attach: %v", err)
	}

	bin := tm.Bin
	if bin == "" {
		bin = "tmux"
	}
	theme := func() string {
		out, _ := exec.Command(bin, "-S", tm.SocketPath(), "list-clients", "-F", "#{client_theme}").Output()
		return strings.TrimSpace(string(out))
	}
	waitFor := func(want, why string) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if theme() == want {
				return
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Fatalf("%s: tmux says the client is %q, want %q", why, theme(), want)
	}

	waitFor("dark", "a session attached after a browser reported dark")
	sub, _ := live.Subscribe("desk")
	defer live.Unsubscribe(sub)
	live.SetScheme("desk", false)
	waitFor("light", "the browser switched to light")
	live.SetScheme("desk", true)
	waitFor("dark", "the browser switched back")
}

// TestThePaletteFollowsWhoeverDrivesTheGrid.
//
// A desk on the light theme drives the session and a phone on the dark one is
// watching. It was last-writer-wins, so the phone's report repainted the desk's
// running agent dark every time somebody looked at the phone.
func TestThePaletteFollowsWhoeverDrivesTheGrid(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close() //nolint:errcheck // test
	defer w.Close() //nolint:errcheck // test
	read := func() string {
		_ = r.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
		buf := make([]byte, 64)
		n, _ := r.Read(buf)
		return string(buf[:n])
	}

	l := &Live{ptmx: w, schemeReports: true, controller: "desk", cols: 80, rows: 24}

	if !l.SetScheme("desk", false) || l.Dark() {
		t.Fatal("the desk drives the grid and its light palette was not taken")
	}
	_ = read()

	if l.SetScheme("phone", true) {
		t.Error("a phone that only watches set the palette")
	}
	if l.Dark() {
		t.Error("the session went dark because a watching phone is dark")
	}
	if got := read(); got != "" {
		t.Errorf("tmux was told %q on behalf of a phone that does not drive", got)
	}

	// Taking control takes the palette. Resize fails without a real PTY,
	// which is after the palette has moved; the error is not what is tested.
	_ = l.TakeControl("phone", 80, 24)
	if !l.Dark() {
		t.Error("the phone took control and the session kept the desk's palette")
	}
	if got := read(); got != "\x1b[?997;1n" {
		t.Errorf("taking control sent %q, want the dark report", got)
	}

	// And now the desk is the one watching.
	if l.SetScheme("desk", false) || !l.Dark() {
		t.Error("the desk, no longer driving, changed the phone's palette")
	}
}

// A guest given the grid by the owner takes its palette, as any controller
// does; handing the grid back has to hand the palette back too. HandBack moved
// only the grid, so a guest on the dark theme left the owner's light desk with
// an agent drawing for dark after the takeover ended.
func TestHandingTheGridBackHandsThePaletteBack(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close() //nolint:errcheck // test
	defer w.Close() //nolint:errcheck // test
	read := func() string {
		_ = r.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
		buf := make([]byte, 64)
		n, _ := r.Read(buf)
		return string(buf[:n])
	}
	desk := &Subscriber{ClientID: "desk", Events: make(chan Event, subscriberQueue)}
	guest := &Subscriber{ClientID: "guest", background: true, Events: make(chan Event, subscriberQueue)}
	l := &Live{ptmx: w, schemeReports: true, controller: "desk", cols: 80, rows: 24,
		subs: map[*Subscriber]struct{}{desk: {}, guest: {}}}
	l.SetScheme("desk", false)
	l.SetScheme("guest", true)
	_ = read()
	_ = l.TakeControl("guest", 80, 24)
	if !l.Dark() {
		t.Fatal("the guest took the grid and not its palette")
	}
	_ = read()

	l.HandBack("guest", "desk", nil)
	if l.Controller() != "desk" {
		t.Fatalf("controller = %q, want the desk", l.Controller())
	}
	if l.Dark() {
		t.Error("the grid went back to the light desk and the session stayed dark")
	}
	if got := read(); got != "\x1b[?997;2n" {
		t.Errorf("handing back sent %q, want the light report", got)
	}
}

// Nobody has ever driven it: whoever speaks is the audience there is.
func TestAnUndrivenSessionTakesThePaletteItIsGiven(t *testing.T) {
	l := &Live{subs: map[*Subscriber]struct{}{}}
	phone := &Subscriber{ClientID: "phone", hidden: true}
	l.subs[phone] = struct{}{}
	if l.SetScheme("phone", true) || l.Dark() {
		t.Error("a tab keeping the terminal off-screen set the palette of a session nobody drives")
	}
	phone.hidden = false
	if !l.SetScheme("phone", true) || !l.Dark() {
		t.Error("a session nobody drives ignored the only viewer's palette")
	}
	// Frozen for a desk that went away: the desk's palette stays, for the
	// grace the size gets, and then it is whoever is looking.
	now := time.Now()
	l = &Live{lastController: "desk", lastControllerAt: now, now: func() time.Time { return now },
		subs: map[*Subscriber]struct{}{{ClientID: "tab2"}: {}}}
	if l.SetScheme("tab2", true) || l.Dark() {
		t.Error("a new tab repainted a grid frozen for the desk that just left it")
	}
	now = now.Add(controllerGrace)
	if !l.SetScheme("tab2", true) || !l.Dark() {
		t.Error("the desk has been gone past the grace and the tab in front of the session still cannot set its palette")
	}
}

// Every way a viewer leaves forgets its palette, so the map is the audience:
// five controllers in turn, each gone, leave nothing behind.
func TestAViewerWhoLeftLeavesNoPaletteBehind(t *testing.T) {
	l := &Live{subs: map[*Subscriber]struct{}{}, cols: 80, rows: 24, now: time.Now}
	for _, id := range []string{"a", "b", "c", "d", "e"} {
		sub := &Subscriber{ClientID: id, Events: make(chan Event, 1)}
		l.subs[sub] = struct{}{}
		l.controller = id
		l.SetScheme(id, true)
		// The way broadcastLocked drops a viewer that cannot keep up, which
		// never reaches Unsubscribe.
		l.mu.Lock()
		delete(l.subs, sub)
		l.releaseControlLocked(sub)
		l.mu.Unlock()
	}
	if len(l.schemes) != 0 {
		t.Errorf("palettes left for viewers who are gone: %v", l.schemes)
	}
	if !l.Dark() {
		t.Error("the frozen grid lost the palette of the viewer who left it")
	}
}

// The default for the next session attached is the palette of somebody who
// drives one, not of whoever spoke last.
func TestAWatchingViewerDoesNotDecideTheNextSessionsPalette(t *testing.T) {
	m := &Manager{}
	l := &Live{controller: "desk", subs: map[*Subscriber]struct{}{
		{ClientID: "desk"}: {}, {ClientID: "phone"}: {},
	}}
	m.SetScheme(l, "desk", false)
	m.SetScheme(l, "phone", true)
	if m.lastDark.Load() {
		t.Error("a phone watching a session the desk drives set the default for the next one")
	}
	m.SetScheme(l, "desk", true)
	if !m.lastDark.Load() {
		t.Error("the desk's palette was not remembered")
	}
}

// A watching browser's xterm answers tmux's colour questions with its own
// background, through the input channel, and tmux keeps the last answer: the
// phone took control, the pane was told dark, and then the desk's #ffffff.
// Those answers never reach tmux; keystrokes around them do.
func TestAViewersColourAnswersDoNotReachTmux(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close() //nolint:errcheck // test
	defer w.Close() //nolint:errcheck // test
	l := &Live{ptmx: w}

	in := "l\x1b]11;rgb:ffff/ffff/ffff\x07s\x1b]10;rgb:2222/2222/2222\x1b\\\x1b[?997;2n\x1b]4;1;rgb:cdcd/0000/0000\x07\r"
	n, err := l.Write("desk", []byte(in))
	if err != nil || n != len(in) {
		t.Fatalf("Write = %d, %v; want %d, nil", n, err, len(in))
	}
	_ = r.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
	buf := make([]byte, 256)
	got, _ := r.Read(buf)
	if string(buf[:got]) != "ls\r" {
		t.Errorf("tmux received %q, want the keystrokes alone, %q", buf[:got], "ls\r")
	}

	// Only answers: nothing is written, and the caller is told it all went.
	lone := "\x1b]11;rgb:2121/2121/1f1f\x1b\\"
	if n, err := l.Write("desk", []byte(lone)); err != nil || n != len(lone) {
		t.Errorf("Write of a lone answer = %d, %v", n, err)
	}
	_ = r.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
	if got, _ := r.Read(buf); got != 0 {
		t.Errorf("a lone colour answer reached tmux: %q", buf[:got])
	}
	// What a person types, escapes included, is untouched.
	keys := "\x1b[A\x1b[1;5D\x1b]52;c;aGk=\x07"
	if _, err := l.Write("desk", []byte(keys)); err != nil {
		t.Fatal(err)
	}
	_ = r.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
	if got, _ := r.Read(buf); string(buf[:got]) != keys {
		t.Errorf("keystrokes were changed: %q", buf[:got])
	}
}
