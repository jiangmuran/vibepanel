package tmux

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/creack/pty"
)

// newTestClient gives each test its own tmux server on a throwaway socket.
//
// Isolation is not cosmetic here: a test that reached the default socket could
// enumerate and kill the developer's real sessions.
func newTestClient(t *testing.T) *Client {
	t.Helper()
	if _, err := exec.LookPath("tmux"); err != nil {
		t.Skip("tmux not installed")
	}
	socket := BoundSocketName("vibepanel-test-" + strconv.Itoa(os.Getpid()) + "-" + t.Name())
	socket = strings.NewReplacer("/", "_", " ", "_").Replace(socket)
	c := New(socket, t.TempDir())
	// So the suite can be pointed at another tmux without editing anything.
	//
	// Added when CI on tmux 3.4 failed fourteen tests here and this machine had
	// only 3.6: the bug was in what an older tmux does to its own output, and
	// there was no way to reproduce it except by pushing and reading the log.
	//
	//	TEST_TMUX_BIN=/path/to/tmux go test ./internal/tmux/
	//
	// Not VIBEPANEL_-prefixed: the panel reports every unrecognised variable
	// under that prefix at startup, on purpose, and internal/config has a test
	// that says so. Setting one for the whole `go test ./...` run failed that
	// test -- correctly.
	if bin := os.Getenv("TEST_TMUX_BIN"); bin != "" {
		c.Bin = bin
	}
	t.Cleanup(func() {
		_ = c.KillServer(context.Background())
		// kill-server leaves the socket file behind.
		_ = os.Remove(c.SocketPath())
	})
	return c
}

func TestEnsureServerLoadsConfig(t *testing.T) {
	// tmux copies the environment it starts in into its global environment,
	// so a COLORTERM in the shell running the tests satisfies the check at the
	// end of this test with the panel doing nothing -- which is how it passed
	// on every machine with a modern terminal while the call it pins could be
	// deleted. Empty rather than unset: tmux carries `COLORTERM=`, and only the
	// panel can turn that into truecolor. A login profile that exports it still
	// wins, since the server starts through one; the running-server test below
	// does not depend on either.
	t.Setenv("COLORTERM", "")
	c := newTestClient(t)
	ctx := context.Background()

	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}
	if !c.ServerRunning(ctx) {
		t.Fatal("server not running after EnsureServer")
	}

	// A config file with a bad option name makes tmux print an error and carry
	// on with defaults, so "the server started" proves nothing on its own.
	// Read back one option from each scope to confirm the file was applied.
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"show-options", "-s", "-v", "set-clipboard"}, "on"},
		{[]string{"show-options", "-g", "-v", "status"}, "off"},
		{[]string{"show-options", "-g", "-v", "history-limit"}, "20000"},
		{[]string{"show-options", "-wg", "-v", "remain-on-exit"}, "on"},
		{[]string{"show-options", "-wg", "-v", "window-size"}, "latest"},

		// The settings whose failure is silent rather than loud. One per scope
		// proves the file was read; these prove the lines that matter survived
		// it, and each of them fails by doing nothing observable:
		//
		// bell-action is the one with an incident behind it — "none" reads like
		// "do not react" and actually stops tmux forwarding the bell at all,
		// which removes the only signal the panel has that an agent wants a
		// human. Nothing else would look different.
		{[]string{"show-options", "-g", "-v", "bell-action"}, "any"},
		{[]string{"show-options", "-g", "-v", "visual-bell"}, "off"},
		// Without passthrough, sequences tmux does not model are swallowed and
		// agent TUIs lose progress bars and notifications. Also the option that
		// sets the real minimum tmux version: it arrived in 3.3.
		{[]string{"show-options", "-wg", "-v", "allow-passthrough"}, "on"},
		{[]string{"show-options", "-wg", "-v", "monitor-bell"}, "on"},
		// 500ms of default disambiguation makes every Esc feel like the app
		// has hung, which reads as the agent being broken rather than tmux.
		{[]string{"show-options", "-s", "-v", "escape-time"}, "0"},
		{[]string{"show-options", "-s", "-v", "default-terminal"}, "tmux-256color"},
	} {
		got, err := c.run(ctx, tc.args...)
		if err != nil {
			t.Errorf("%v: %v", tc.args, err)
			continue
		}
		if got != tc.want {
			t.Errorf("%v = %q, want %q", tc.args, got, tc.want)
		}
	}

	got, err := c.run(ctx, "show-environment", "-g", "COLORTERM")
	if err != nil {
		t.Fatalf("show-environment COLORTERM: %v", err)
	}
	if got != "COLORTERM=truecolor" {
		t.Fatalf("COLORTERM = %q, want truecolor", got)
	}
}

func TestSessionLifecycle(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}

	dir := t.TempDir()
	const name = "vp_lifecycle"

	if ok, err := c.Has(ctx, name); err != nil || ok {
		t.Fatalf("Has before create = %v, %v; want false, nil", ok, err)
	}

	err := c.Create(ctx, CreateOptions{
		Name:    name,
		Dir:     dir,
		Command: []string{"sleep", "300"},
		Env:     []string{"VIBEPANEL_SESSION_ID=test-session-id"},
		Width:   100,
		Height:  40,
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	ok, err := c.Has(ctx, name)
	if err != nil || !ok {
		t.Fatalf("Has after create = %v, %v; want true, nil", ok, err)
	}

	info, err := c.Get(ctx, name)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if info.Name != name {
		t.Errorf("Name = %q, want %q", info.Name, name)
	}
	if info.Width != 100 || info.Height != 40 {
		t.Errorf("size = %dx%d, want 100x40", info.Width, info.Height)
	}
	// pane_current_command is eventually consistent: immediately after
	// new-session it still reads "tmux" until the pane's fork exec's.
	if got := waitForCommand(t, c, name, "sleep"); got != "sleep" {
		t.Errorf("Command = %q, want %q", got, "sleep")
	}
	if info.Dead {
		t.Error("Dead = true for a running sleep")
	}

	// List must see exactly the one session we made.
	list, err := c.List(ctx)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(list) != 1 || list[0].Name != name {
		t.Fatalf("List = %+v, want one session named %q", list, name)
	}

	if err := c.Resize(ctx, name, 80, 24); err != nil {
		t.Fatalf("Resize: %v", err)
	}
	if info, err = c.Get(ctx, name); err != nil {
		t.Fatalf("Get after resize: %v", err)
	}
	if info.Width != 80 || info.Height != 24 {
		t.Errorf("size after resize = %dx%d, want 80x24", info.Width, info.Height)
	}

	if err := c.Kill(ctx, name); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	if ok, err = c.Has(ctx, name); err != nil || ok {
		t.Fatalf("Has after kill = %v, %v; want false, nil", ok, err)
	}
	// Killing an absent session is a no-op, not an error: the UI can race with
	// a session exiting on its own and must not surface that as a failure.
	if err := c.Kill(ctx, name); err != nil {
		t.Errorf("Kill twice: %v", err)
	}
}

// tmux reports its version in more shapes than a split on "." survives, and
// getting this wrong in either direction is bad: a false "too old" nags about
// a working install, and a false "new enough" leaves the passthrough problem
// undiagnosed on the one machine where it matters.
func TestParseVersion(t *testing.T) {
	for _, tc := range []struct {
		in           string
		major, minor int
		ok           bool
		atLeast      bool
	}{
		{"3.6", 3, 6, true, true},
		{"3.3", 3, 3, true, true},
		{"3.2", 3, 2, true, false},
		{"2.8", 2, 8, true, false},
		// A patch release carries a letter.
		{"3.3a", 3, 3, true, true},
		{"3.2a", 3, 2, true, false},
		// A development build carries a prefix.
		{"next-3.6", 3, 6, true, true},
		{"4.0", 4, 0, true, true},
		// Nothing usable. Treated as new enough: refusing to run because a
		// version string looked unfamiliar is worse than the problem.
		{"", 0, 0, false, true},
		{"master", 0, 0, false, true},
	} {
		t.Run(tc.in, func(t *testing.T) {
			major, minor, ok := ParseVersion(tc.in)
			if ok != tc.ok || (ok && (major != tc.major || minor != tc.minor)) {
				t.Errorf("ParseVersion(%q) = %d, %d, %v; want %d, %d, %v",
					tc.in, major, minor, ok, tc.major, tc.minor, tc.ok)
			}
			if got := AtLeastMinimum(tc.in); got != tc.atLeast {
				t.Errorf("AtLeastMinimum(%q) = %v, want %v", tc.in, got, tc.atLeast)
			}
		})
	}
}

// Red line 7, which had no test until now: targets must be exact.
//
// tmux resolves a target by trying an exact match, then a prefix match. So the
// danger is not two sessions existing at once — the exact one wins — it is
// aiming at a session that has already gone while a longer name is still
// there. That is an ordinary event: the UI races with a session exiting on its
// own, and a kill arriving a moment late would land on a different session
// entirely. Silently, and only once two generated names happened to share a
// prefix.
//
// Everything here goes through target()/sessionTarget(), so dropping the "="
// from either would leave every other test in this package passing.
func TestTargetsAreExactNotPrefixes(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}

	// Only the longer name exists. The shorter one is a prefix of it.
	const long, short = "vp_abcd", "vp_ab"
	if err := c.Create(ctx, CreateOptions{
		Name: long, Dir: t.TempDir(), Command: []string{"sleep", "300"},
		Width: 80, Height: 24,
	}); err != nil {
		t.Fatalf("Create: %v", err)
	}

	if ok, err := c.Has(ctx, short); err != nil || ok {
		t.Fatalf("Has(%q) = %v, %v while only %q exists; the target resolved by prefix",
			short, ok, err, long)
	}

	// A resize aimed at the absent session must not move the one that is there.
	_ = c.Resize(ctx, short, 120, 40)
	info, err := c.Get(ctx, long)
	if err != nil {
		t.Fatalf("Get(%q): %v", long, err)
	}
	if info.Width != 80 || info.Height != 24 {
		t.Errorf("%s was resized to %dx%d by a command aimed at %q",
			long, info.Width, info.Height, short)
	}

	// And the one that matters: killing something already gone must not take a
	// live session with it.
	if err := c.Kill(ctx, short); err != nil {
		t.Fatalf("Kill(%q) on an absent session should be a no-op: %v", short, err)
	}
	if ok, err := c.Has(ctx, long); err != nil || !ok {
		t.Fatalf("%s is gone after killing %q; the kill landed on the wrong session",
			long, short)
	}

	if err := c.Kill(ctx, long); err != nil {
		t.Fatalf("Kill(%q): %v", long, err)
	}
}

// waitForCommand polls until the pane reports want, or gives up and returns
// whatever it last saw so the caller can report a useful diff.
func waitForCommand(t *testing.T, c *Client, name, want string) string {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	var last string
	for {
		info, err := c.Get(context.Background(), name)
		if err != nil {
			t.Fatalf("Get while waiting for command: %v", err)
		}
		last = info.Command
		if last == want || time.Now().After(deadline) {
			return last
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func TestEnvIsInjected(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}

	// The state-reporting hooks identify their session by reading
	// VIBEPANEL_SESSION_ID out of the environment, so -e injection reaching the
	// pane's shell is a hard requirement, not a convenience.
	const name = "vp_env"
	const want = "abc123"
	err := c.Create(ctx, CreateOptions{
		Name:    name,
		Dir:     t.TempDir(),
		Command: []string{"sh", "-c", "printf %s \"$VIBEPANEL_SESSION_ID\"; sleep 60"},
		Env:     []string{"VIBEPANEL_SESSION_ID=" + want},
		Width:   80,
		Height:  24,
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	for {
		out, cerr := c.Capture(ctx, name)
		if cerr != nil {
			t.Fatalf("Capture: %v", cerr)
		}
		if strings.Contains(out, want) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("env var never reached pane; capture was %q", out)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// The path most installs are on: a panel upgraded onto a tmux server an older
// panel started, which nothing will ever restart. advertiseTruecolor exists for
// this case and was the one no test reached -- every other test starts a fresh
// server, which the config line that used to sit beside the call also covered,
// so deleting the call left everything green.
//
// Cleared on the server itself rather than through the environment, so this
// means the same thing whatever the shell running it, or its login profile,
// exports.
func TestEnsureServerAdvertisesTruecolorToARunningServer(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}

	// What a server started by v1.12.0 or earlier looks like.
	if _, err := c.run(ctx, "set-environment", "-g", "-u", "COLORTERM"); err != nil {
		t.Fatalf("set-environment -gu COLORTERM: %v", err)
	}
	if got, err := c.run(ctx, "show-environment", "-g", "COLORTERM"); err == nil && got == "COLORTERM=truecolor" {
		t.Fatalf("precondition: COLORTERM is still %q after unsetting it", got)
	}
	if !c.ServerRunning(ctx) {
		t.Fatal("precondition: the server must still be running, or this tests the fresh-start path")
	}

	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer on a running server: %v", err)
	}
	got, err := c.run(ctx, "show-environment", "-g", "COLORTERM")
	if err != nil {
		t.Fatalf("a running server was not given COLORTERM: %v", err)
	}
	if got != "COLORTERM=truecolor" {
		t.Fatalf("COLORTERM on a running server = %q, want truecolor", got)
	}
}

func TestEnsureServerAdvertisesSyncToARunningServer(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}

	out, err := c.run(ctx, "show-options", "-s", "terminal-features")
	if err != nil {
		t.Fatalf("show-options terminal-features: %v", err)
	}
	if !hasWildcardSync(out) {
		t.Fatalf("fresh server missing *:sync in terminal-features:\n%s", out)
	}

	// Simulate a long-running server started by an older panel whose config
	// had `*:RGB` without `sync`.
	if _, err := c.run(ctx, "set-option", "-s", "-u", "terminal-features"); err != nil {
		t.Fatalf("unset terminal-features: %v", err)
	}
	if _, err := c.run(ctx, "set-option", "-as", "terminal-features", ",*:RGB"); err != nil {
		t.Fatalf("seed legacy terminal-features: %v", err)
	}
	before, err := c.run(ctx, "show-options", "-s", "terminal-features")
	if err != nil || hasWildcardSync(before) {
		t.Fatalf("precondition: legacy server already has *:sync (%v):\n%s", err, before)
	}

	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("first EnsureServer on running server: %v", err)
	}
	afterFirst, err := c.run(ctx, "show-options", "-s", "terminal-features")
	if err != nil {
		t.Fatalf("show-options after first EnsureServer: %v", err)
	}
	if !hasWildcardSync(afterFirst) {
		t.Fatalf("running server was not given *:sync:\n%s", afterFirst)
	}

	// Calling EnsureServer again on the next panel restart must not append a
	// second duplicate `*:sync` entry to the array option.
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("second EnsureServer on running server: %v", err)
	}
	afterSecond, err := c.run(ctx, "show-options", "-s", "terminal-features")
	if err != nil {
		t.Fatalf("show-options after second EnsureServer: %v", err)
	}
	if afterSecond != afterFirst {
		t.Fatalf("EnsureServer duplicated terminal-features across restarts:\nfirst:\n%s\nsecond:\n%s",
			afterFirst, afterSecond)
	}
}

// What the variable is for: a program in a new pane can see it.
//
// On tmux 3.6 and later this cannot fail, because tmux gives panes
// COLORTERM=truecolor itself -- measured with an empty config and nothing in
// the environment. It bites on 3.4, where the bug was, which is what CI runs.
// TestEnsureServerLoadsConfig and TestEnsureServerAdvertisesTruecolorToARunningServer
// are the ones that pin the panel's own behaviour on any version.
func TestTruecolorEnvironmentReachesNewPanes(t *testing.T) {
	t.Setenv("COLORTERM", "")
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}

	const name = "vp_truecolor"
	if err := c.Create(ctx, CreateOptions{
		Name:    name,
		Dir:     t.TempDir(),
		Command: []string{"sh", "-c", "printf %s \"$COLORTERM\"; sleep 60"},
		Width:   80,
		Height:  24,
	}); err != nil {
		t.Fatalf("Create: %v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	for {
		out, err := c.Capture(ctx, name)
		if err != nil {
			t.Fatalf("Capture: %v", err)
		}
		if strings.Contains(out, "truecolor") {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("COLORTERM never reached pane; capture was %q", out)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// The bound on CaptureLines is real, and it is what makes archiving affordable.
//
// Measured against tmux 3.6 on a full 20,000-line history, the unbounded
// capture is 2.97 MB and 69 ms per pane — 71 MB and 1.7 seconds of tmux across
// the two dozen sessions this panel is built for, every archive pass. The whole
// design of the archive rests on the bound actually being applied by tmux
// rather than trimmed afterwards, and nothing else says so.
//
// A version of this that asked for lines and got the whole history would look
// exactly the same from the outside: the archive would still work, still be
// restorable, still be correct — and would cost ten times what it was budgeted.
func TestCaptureLinesAsksTmuxForTheBound(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}

	const name = "vp_capbound"
	// 3,000 numbered lines into a 24-row pane, so 2,976 of them are history.
	err := c.Create(ctx, CreateOptions{
		Name: name,
		Dir:  t.TempDir(),
		Command: []string{"sh", "-c",
			"i=0; while [ $i -lt 3000 ]; do echo LINE$i; i=$((i+1)); done; sleep 60"},
		Width:  80,
		Height: 24,
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	deadline := time.Now().Add(20 * time.Second)
	for {
		out, cerr := c.Capture(ctx, name)
		if cerr == nil && strings.Contains(out, "LINE2999") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the pane never finished printing: %v", cerr)
		}
		time.Sleep(100 * time.Millisecond)
	}

	full, err := c.Capture(ctx, name)
	if err != nil {
		t.Fatalf("Capture: %v", err)
	}
	bounded, err := c.CaptureLines(ctx, name, 100)
	if err != nil {
		t.Fatalf("CaptureLines: %v", err)
	}

	if !strings.Contains(full, "LINE0") {
		t.Fatalf("the unbounded capture is missing the start of the history, so this test "+
			"is not comparing what it thinks it is: %d bytes", len(full))
	}
	if strings.Contains(bounded, "LINE0") {
		t.Error("CaptureLines(100) returned the whole history; the bound is not reaching tmux, " +
			"and the archive costs ten times what it is budgeted for")
	}
	if !strings.Contains(bounded, "LINE2999") {
		t.Error("CaptureLines dropped the end of the history, which is the half anybody wants")
	}
	if len(bounded) >= len(full) {
		t.Errorf("bounded capture is %d bytes and the whole history is %d", len(bounded), len(full))
	}

	// A non-positive count is the whole history, so callers that do not want a
	// bound do not have to know a sentinel.
	whole, err := c.CaptureLines(ctx, name, 0)
	if err != nil {
		t.Fatalf("CaptureLines(0): %v", err)
	}
	if !strings.Contains(whole, "LINE0") {
		t.Error("CaptureLines(0) is not the whole history")
	}
}

func TestCaptureKeepsEscapeSequences(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}

	const name = "vp_capture"
	err := c.Create(ctx, CreateOptions{
		Name:    name,
		Dir:     t.TempDir(),
		Command: []string{"sh", "-c", "printf '\\033[31mRED\\033[0m\\n'; sleep 60"},
		Width:   80,
		Height:  24,
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	// Cold-start replay is only useful if colour survives it. A capture without
	// -e would hand the browser plain text and every restored session would
	// come back monochrome.
	deadline := time.Now().Add(3 * time.Second)
	for {
		out, cerr := c.Capture(ctx, name)
		if cerr != nil {
			t.Fatalf("Capture: %v", cerr)
		}
		if strings.Contains(out, "RED") {
			if !strings.Contains(out, "\033[") {
				t.Fatalf("capture lost SGR escapes: %q", out)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("output never appeared; capture was %q", out)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestDeadPaneIsPreserved(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}

	// remain-on-exit is what keeps a crashed agent's traceback on screen.
	// If this regresses, sessions vanish the moment their command exits and
	// the user loses the only copy of the error.
	const name = "vp_dead"
	err := c.Create(ctx, CreateOptions{
		Name:    name,
		Dir:     t.TempDir(),
		Command: []string{"sh", "-c", "echo bye; exit 3"},
		Width:   80,
		Height:  24,
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	for {
		info, gerr := c.Get(ctx, name)
		if gerr != nil {
			t.Fatalf("session disappeared instead of staying dead: %v", gerr)
		}
		if info.Dead {
			out, _ := c.Capture(ctx, name)
			if !strings.Contains(out, "bye") {
				t.Errorf("dead pane lost its output: %q", out)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("pane never reported Dead")
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// Red lines 1 and 7, as tests rather than as paragraphs somebody remembers.
//
// The rules are that every tmux command names the panel's own socket, and that
// every target is the exact-match form. Both were true when this was written
// and nothing was checking either one. The failure they guard is not subtle:
// tmux resolves targets by prefix, so `-t vp_ab` also matches `vp_abcd`, and a
// command without `-L` lands on whatever tmux the user is running next to this
// one — which for the person this was built for is a session that has been
// alive for weeks.

// There is deliberately no test here asserting that target() returns
// "=name:". TestTargetsAreExactNotPrefixes above already proves the property
// that matters, against a real tmux with a real prefix collision, and it
// catches every way of getting this wrong rather than the one way a string
// comparison knows about. Two tests for one rule is the thing this codebase
// keeps paying for elsewhere.

func TestEveryCommandNamesOurSocket(t *testing.T) {
	c := New("a-socket", t.TempDir())
	for _, argv := range [][]string{
		c.args("list-sessions"),
		c.args("kill-session", "-t", sessionTarget("vp_x")),
		c.AttachArgs("vp_x"),
	} {
		joined := strings.Join(argv, " ")
		idx := -1
		for i, a := range argv {
			if a == "-L" {
				idx = i
				break
			}
		}
		if idx < 0 {
			t.Errorf("no -L in %q; this command would use the user's own tmux", joined)
			continue
		}
		if idx+1 >= len(argv) || argv[idx+1] != "a-socket" {
			t.Errorf("-L is not followed by the configured socket in %q", joined)
		}
	}
}

// Every command tells tmux it may write UTF-8, whatever the environment says.
//
// Pinned as an argument rather than exercised against a real tmux, because the
// tmux this suite runs against keeps the field separator without it; the one
// that does not is alpine's, in the container image, and release-check
// exercises that one for real.
func TestEveryCommandForcesUTF8(t *testing.T) {
	c := New("a-socket", t.TempDir())
	for _, argv := range [][]string{
		c.args("list-sessions"),
		c.AttachArgs("vp_x"),
	} {
		sub := -1
		for i, a := range argv {
			if a == "list-sessions" || a == "attach-session" {
				sub = i
				break
			}
		}
		found := false
		for _, a := range argv[:max(sub, 0)] {
			if a == "-u" {
				found = true
			}
		}
		if !found {
			t.Errorf("no -u before the command in %q; without a UTF-8 locale tmux replaces the "+
				"field separator and every session reads as vanished", strings.Join(argv, " "))
		}
	}
}

// Nothing outside this package builds a tmux target by hand.
//
// The helpers exist so the '=' … ':' form cannot be forgotten, and a helper
// nobody is obliged to use is a convention rather than a rule. This walks the
// Go sources and objects to a `-t` argument anywhere else — which is what
// hand-building a target looks like.
func TestNoHandBuiltTargetsElsewhere(t *testing.T) {
	root := ".."
	var offenders []string
	err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			// The tmux package is where the helpers live; node_modules is not ours.
			if info.Name() == "tmux" || info.Name() == "node_modules" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		src, rerr := os.ReadFile(path)
		if rerr != nil {
			return rerr
		}
		for i, line := range strings.Split(string(src), "\n") {
			if strings.Contains(line, `"-t"`) {
				offenders = append(offenders, fmt.Sprintf("%s:%d: %s", path, i+1, strings.TrimSpace(line)))
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walking the source: %v", err)
	}
	if len(offenders) > 0 {
		t.Errorf("tmux targets are built outside internal/tmux, where the exact-match form "+
			"cannot be enforced:\n  %s", strings.Join(offenders, "\n  "))
	}
}

// TestPasteIsBracketedOnlyForPanesThatAskedForIt pins why input for a
// multi-line block goes through tmux instead of straight into the PTY.
//
// Written into the PTY, "line one\nline two" is indistinguishable from someone
// typing two lines and pressing Enter twice: a shell runs each, and an agent
// acts on the first sentence of a three-line instruction before it has read
// the third. ESC[200~ … ESC[201~ makes it one submission — but only for an
// application that asked for bracketed paste. Send the markers to one that did
// not and it receives them as literal garbage in the middle of the text.
//
// tmux tracks that mode per pane, which is the entire reason this is
// delegated. The test is really about `paste-buffer -p` behaving as
// advertised, because the whole design rests on it.
func TestPasteIsBracketedOnlyForPanesThatAskedForIt(t *testing.T) {
	ctx := context.Background()
	c := newTestClient(t)

	// `cat -v` renders ESC as ^[ so the markers are visible in a capture.
	//
	// `-echo` keeps the tty from printing its own copy of everything, which is
	// what ECHOCTL does and what made the first reading of this look like a
	// double paste. `-icanon min 1` is the one that matters: in canonical mode
	// the driver holds a line until it sees a newline, and the closing ESC[201~
	// arrives after the last line and before any newline — so it sat in the
	// tty buffer and the test read half a paste.
	const declares = "vp_paste_yes"
	const silent = "vp_paste_no"
	for name, prologue := range map[string]string{
		declares: `printf '\033[?2004h'; `,
		silent:   ``,
	} {
		if err := c.Create(ctx, CreateOptions{
			Name: name, Dir: t.TempDir(), Width: 80, Height: 24,
			Command: []string{"sh", "-c", "stty -echo -icanon min 1 time 0; " + prologue + "exec cat -v"},
		}); err != nil {
			t.Fatalf("Create %s: %v", name, err)
		}
	}
	time.Sleep(700 * time.Millisecond)

	const block = "please refactor the auth flow\nand do not touch the tmux config"
	for _, name := range []string{declares, silent} {
		if err := c.Paste(ctx, name, block); err != nil {
			t.Fatalf("Paste to %s: %v", name, err)
		}
	}
	time.Sleep(700 * time.Millisecond)

	got := map[string]string{}
	for _, name := range []string{declares, silent} {
		out, err := c.Capture(ctx, name)
		if err != nil {
			t.Fatalf("Capture %s: %v", name, err)
		}
		got[name] = out
	}

	if !strings.Contains(got[declares], "^[[200~") || !strings.Contains(got[declares], "^[[201~") {
		t.Errorf("a pane that asked for bracketed paste was not given the markers, so a "+
			"multi-line instruction arrives as line after line of typing:\n%s", got[declares])
	}
	if strings.Contains(got[silent], "^[[200~") || strings.Contains(got[silent], "^[[201~") {
		t.Errorf("a pane that never asked for bracketed paste was sent the markers, which "+
			"it will read as text in the middle of the message:\n%s", got[silent])
	}
	// Both must still have the words, whatever the wrapping.
	for _, name := range []string{declares, silent} {
		if !strings.Contains(got[name], "please refactor the auth flow") {
			t.Errorf("%s never received the text at all:\n%s", name, got[name])
		}
	}
}

// Two people pasting at once put their own text in their own pane.
//
// A paste is two tmux commands — load-buffer, then paste-buffer — and the
// buffer they name lives on the socket, not in this call. Nothing above here
// serialises them: Manager.Paste takes no lock and every WebSocket connection
// reads in its own goroutine, so a phone and a desktop are two goroutines
// sharing one Client. With one constant buffer name the second load-buffer
// lands between the first pair, the first pane receives the second person's
// prompt, and the second paste fails with "no buffer" because the first one's
// `-d` has already taken it.
//
// Rounds rather than one shot, because the losing interleaving is a race and a
// single attempt proves nothing either way.
func TestConcurrentPastesDoNotShareABuffer(t *testing.T) {
	ctx := context.Background()
	c := newTestClient(t)

	// `stty -echo -icanon min 1 time 0` for the same reason as the bracketed
	// paste test above: in canonical mode the driver holds a line until a
	// newline arrives, and the capture then reads half a paste.
	const paneA = "vp_paste_a"
	const paneB = "vp_paste_b"
	for _, name := range []string{paneA, paneB} {
		if err := c.Create(ctx, CreateOptions{
			Name: name, Dir: t.TempDir(), Width: 80, Height: 24,
			Command: []string{"sh", "-c", "stty -echo -icanon min 1 time 0; exec cat"},
		}); err != nil {
			t.Fatalf("Create %s: %v", name, err)
		}
	}
	time.Sleep(700 * time.Millisecond)

	const rounds = 12
	var mu sync.Mutex
	var failures []string
	for i := 0; i < rounds; i++ {
		var wg sync.WaitGroup
		start := make(chan struct{})
		for _, p := range []struct{ name, marker string }{
			{paneA, fmt.Sprintf("VP-A-%02d", i)},
			{paneB, fmt.Sprintf("VP-B-%02d", i)},
		} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				if err := c.Paste(ctx, p.name, p.marker+"\n"); err != nil {
					mu.Lock()
					failures = append(failures, fmt.Sprintf("Paste %s %s: %v", p.name, p.marker, err))
					mu.Unlock()
				}
			}()
		}
		close(start)
		wg.Wait()
	}
	time.Sleep(700 * time.Millisecond)

	if len(failures) > 0 {
		t.Errorf("%d of %d pastes failed outright; the other paste deleted the buffer "+
			"this one was about to read:\n  %s", len(failures), rounds*2,
			strings.Join(failures, "\n  "))
	}

	for _, p := range []struct{ name, mine, theirs string }{
		{paneA, "VP-A-", "VP-B-"},
		{paneB, "VP-B-", "VP-A-"},
	} {
		out, err := c.Capture(ctx, p.name)
		if err != nil {
			t.Fatalf("Capture %s: %v", p.name, err)
		}
		if strings.Contains(out, p.theirs) {
			t.Errorf("%s received the other session's text — somebody's prompt went to the "+
				"wrong agent:\n%s", p.name, out)
		}
		if got := strings.Count(out, p.mine); got != rounds {
			t.Errorf("%s has %d of its own %d pastes; the rest went somewhere else:\n%s",
				p.name, got, rounds, out)
		}
	}
}

// A paste that could not be delivered takes its text off the socket with it.
//
// `-d` deletes the buffer, but only when paste-buffer succeeds, and the name is
// now this call's own rather than one the next paste overwrites. So a pane that
// went away between the two commands would leave somebody's prompt in the
// socket's buffer list — one entry per failure, readable by anything else
// running on it, for as long as the server lives.
func TestAFailedPasteLeavesNoBufferBehind(t *testing.T) {
	ctx := context.Background()
	c := newTestClient(t)

	// A session, so that the server is up and load-buffer is the command that
	// succeeds while paste-buffer is the one that fails.
	if err := c.Create(ctx, CreateOptions{
		Name: "vp_paste_live", Dir: t.TempDir(), Width: 80, Height: 24,
		Command: []string{"sleep", "300"},
	}); err != nil {
		t.Fatalf("Create: %v", err)
	}

	const secret = "VP-UNDELIVERED-PROMPT"
	if err := c.Paste(ctx, "vp_paste_gone", secret); err == nil {
		t.Fatal("pasting into a session that does not exist reported success")
	}

	out, err := c.run(ctx, "list-buffers", "-F", "#{buffer_name}: #{buffer_sample}")
	if err != nil {
		t.Fatalf("list-buffers: %v", err)
	}
	if strings.Contains(out, secret) || strings.Contains(out, "vibepanel-paste") {
		t.Errorf("the undelivered text is still on the socket:\n%s", out)
	}
}

// TestTheBellFlagLatchesWhenNobodyIsAttached pins a property of tmux, not of
// this code, and the panel's recovery at startup rests on it.
//
// While a client is attached, `bell-action any` makes tmux forward the bell to
// that client and `window_bell_flag` stays 0 — which is why the raw \007 on
// the PTY is the signal in normal running. With no client there is nobody to
// forward to, so tmux latches the flag instead, and `Reconcile` reads it once
// at startup to recover a bell that rang while the panel was down. That is the
// one moment nobody was watching, and it is the moment the whole feature is
// for.
//
// Two comments said this could not work: the field's own ("always false under
// the panel's configuration … do not build on it") and the config's ("nothing
// polls window_bell_flag"). Both were wrong, and either would have licensed
// deleting the recovery. A measurement in a test is harder to be wrong about
// than a sentence.
//
// Attaching clears the flag, so the recovery consumes it exactly once. That
// half is asserted here too: without it a session that rang before startup
// would be re-observed as waiting on every poll, and the state would never
// clear.
func TestTheBellFlagLatchesWhenNobodyIsAttached(t *testing.T) {
	ctx := context.Background()
	c := newTestClient(t)
	// EnsureServer is what writes the embedded config, and this test is about
	// what that config makes tmux do. Without it the server comes up on tmux's
	// defaults and the assertions below say nothing about the panel — which is
	// how the first version passed with `monitor-bell off` and with
	// `bell-action none` pasted into vibepanel.conf.
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}
	const name = "vp_bellflag"
	if err := c.Create(ctx, CreateOptions{
		Name: name, Dir: t.TempDir(), Width: 80, Height: 24,
		Command: []string{"sh", "-c", "sleep 0.3; printf 'needs you\\a'; exec sleep 30"},
	}); err != nil {
		t.Fatalf("Create: %v", err)
	}
	time.Sleep(1500 * time.Millisecond)

	byName := func() Info {
		t.Helper()
		infos, err := c.List(ctx)
		if err != nil {
			t.Fatalf("List: %v", err)
		}
		for _, i := range infos {
			if i.Name == name {
				return i
			}
		}
		t.Fatalf("session %s is not in the listing", name)
		return Info{}
	}

	if !byName().Bell {
		t.Fatal("a bell that rang with no client attached did not latch; a bell raised " +
			"while the panel was down is lost, which is the one time nobody was watching")
	}

	// Attach the way the panel does — a real client on a PTY — and the flag
	// must be spent.
	cmd := exec.CommandContext(ctx, c.Bin, c.args(c.AttachArgs(name)...)...)
	// The panel sets TERM on its own client (manager.go), and "the way the
	// panel does" has to include that. Without it -- which is the state of any
	// non-interactive CI step -- tmux attaches to a terminal it cannot drive
	// and the bell flag is never spent, so this failed on a runner while
	// passing on every developer's machine, where TERM is inherited.
	cmd.Env = append(os.Environ(), "TERM=xterm-256color")
	f, err := pty.Start(cmd)
	if err != nil {
		t.Fatalf("attach: %v", err)
	}
	time.Sleep(1500 * time.Millisecond)
	_ = f.Close()
	_ = cmd.Process.Kill()
	_, _ = cmd.Process.Wait()
	time.Sleep(500 * time.Millisecond)

	if byName().Bell {
		t.Error("the flag survived a client attaching, so the same bell would be " +
			"re-observed on every poll and the session would never stop waiting")
	}
}

// TestARecordedBellSurvivesTheAttachThatSpendsTheFlag is the other half of the
// test above, and it exists because the flag's "spent by attaching" property
// is also a race the panel kept losing.
//
// Attach reads the flag and then starts a client; a bell landing between those
// two is latched (no client yet) and then cleared by the attach (never
// forwarded), so it is gone in both directions. Measured on a loaded machine,
// restart-check failed on exactly that about one run in three.
//
// The alert-bell hook records the bell in a window option instead, which tmux
// never clears -- so the same bell is still there for the next poll to find --
// and stamps it with the window's activity time, so a late reader still knows
// when it rang. ClearBell is what consumes it; without that the record would
// be read as a new bell on every poll, which is the failure the flag test
// above guards against from the other side.
func TestARecordedBellSurvivesTheAttachThatSpendsTheFlag(t *testing.T) {
	ctx := context.Background()
	c := newTestClient(t)
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}
	const name = "vp_bellrec"
	before := time.Now().Add(-2 * time.Second).Unix()
	if err := c.Create(ctx, CreateOptions{
		Name: name, Dir: t.TempDir(), Width: 80, Height: 24,
		Command: []string{"sh", "-c", "sleep 0.3; printf 'needs you\\a'; exec sleep 30"},
	}); err != nil {
		t.Fatalf("Create: %v", err)
	}
	time.Sleep(1500 * time.Millisecond)

	got, err := c.Get(ctx, name)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if got.BellAt == 0 {
		t.Fatal("the alert-bell hook recorded nothing; a bell that rings while the panel " +
			"is between its flag read and its client is lost with no trace")
	}
	if got.BellAt < before || got.BellAt > time.Now().Unix()+1 {
		t.Errorf("the recorded bell is stamped %d, outside the window it rang in (%d..%d)",
			got.BellAt, before, time.Now().Unix())
	}

	// The attach spends the flag, as the test above measures. The record is
	// not the flag, and that is the whole point of it.
	cmd := exec.CommandContext(ctx, c.Bin, c.args(c.AttachArgs(name)...)...)
	cmd.Env = append(os.Environ(), "TERM=xterm-256color")
	f, err := pty.Start(cmd)
	if err != nil {
		t.Fatalf("attach: %v", err)
	}
	time.Sleep(1500 * time.Millisecond)
	_ = f.Close()
	_ = cmd.Process.Kill()
	_, _ = cmd.Process.Wait()
	time.Sleep(500 * time.Millisecond)

	after, err := c.Get(ctx, name)
	if err != nil {
		t.Fatalf("Get after attach: %v", err)
	}
	if after.BellAt != got.BellAt {
		t.Fatalf("attaching changed the recorded bell from %d to %d; the record has to "+
			"outlive the attach or it is no better than the flag", got.BellAt, after.BellAt)
	}

	if err := c.ClearBell(ctx, name); err != nil {
		t.Fatalf("ClearBell: %v", err)
	}
	cleared, err := c.Get(ctx, name)
	if err != nil {
		t.Fatalf("Get after clear: %v", err)
	}
	if cleared.BellAt != 0 {
		t.Errorf("the record survived being consumed (%d), so every poll would read the "+
			"same bell again and the session would never stop waiting", cleared.BellAt)
	}
}

// TestTmuxSwallowsDesktopNotificationSequences records which of the documented
// "a human is needed" signals can actually arrive.
//
// The session package parses OSC 9 and OSC 777 as notifications, and the state
// table has always listed them beside the terminal bell. Under this config
// they never get the chance: tmux forwards neither to its client, and does not
// turn either into a window bell or activity flag. They are consumed and
// dropped. Measured — a pane emitting each, with a real client attached:
//
// \tOSC 9;plain notification   bell_flag=0 activity=0, nothing on the client
// \tOSC 777;notify;t;b         bell_flag=0 activity=0, nothing on the client
// \tBEL                        bell_flag=1
//
// So the terminal bell is not merely the most reliable signal without hooks,
// it is the only one that exists. That is a stronger statement than the build
// log's "claude rings zero bells", which is about one agent; this is about any
// agent, including one that does the polite thing and sends OSC 9.
//
// The parser stays correct for the day this changes, and this test is how
// anyone finds out that it has: a tmux that starts forwarding OSC 9 fails it,
// and the failure is good news.
func TestTmuxSwallowsDesktopNotificationSequences(t *testing.T) {
	ctx := context.Background()
	c := newTestClient(t)
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}

	emit := func(name, seq string) string {
		t.Helper()
		script := "import sys,time; sys.stdout.write(" + seq + "); sys.stdout.flush(); time.sleep(20)"
		if err := c.Create(ctx, CreateOptions{
			Name: name, Dir: t.TempDir(), Width: 80, Height: 24,
			Command: []string{"python3", "-u", "-c", script},
		}); err != nil {
			t.Fatalf("Create %s: %v", name, err)
		}
		time.Sleep(900 * time.Millisecond)

		cmd := exec.CommandContext(ctx, c.Bin, c.args(c.AttachArgs(name)...)...)
		f, err := pty.Start(cmd)
		if err != nil {
			t.Fatalf("attach %s: %v", name, err)
		}
		done := make(chan string, 1)
		go func() {
			buf := make([]byte, 64<<10)
			var got []byte
			deadline := time.Now().Add(2500 * time.Millisecond)
			for time.Now().Before(deadline) {
				_ = f.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
				n, rerr := f.Read(buf)
				got = append(got, buf[:n]...)
				if rerr != nil && n == 0 {
					continue
				}
			}
			done <- string(got)
		}()
		out := <-done
		_ = f.Close()
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
		return out
	}

	// chr(27)+chr(93) is ESC ], chr(7) is BEL. Built this way so the test file
	// contains no raw escape characters of its own.
	seen := emit("vp_osc9", `chr(27)+chr(93)+"9;something needs you"+chr(7)`)
	if strings.Contains(seen, "\x1b]9;") {
		t.Error("tmux now forwards OSC 9 to its client. That is good news: the parser " +
			"already handles it, and the state machine can start believing it.")
	}
	seen777 := emit("vp_osc777", `chr(27)+chr(93)+"777;notify;title;body"+chr(7)`)
	if strings.Contains(seen777, "\x1b]777;") {
		t.Error("tmux now forwards OSC 777 to its client; see the OSC 9 case above")
	}

	// The contrast that makes the point: a real BEL does arrive.
	if err := c.Create(ctx, CreateOptions{
		Name: "vp_realbell", Dir: t.TempDir(), Width: 80, Height: 24,
		Command: []string{"sh", "-c", "sleep 0.3; printf '\\a'; exec sleep 20"},
	}); err != nil {
		t.Fatalf("Create bell: %v", err)
	}
	time.Sleep(1200 * time.Millisecond)
	infos, err := c.List(ctx)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	var belled bool
	for _, i := range infos {
		if i.Name == "vp_realbell" {
			belled = i.Bell
		}
	}
	if !belled {
		t.Error("a real BEL did not register either, so this test proves nothing about " +
			"the sequences above")
	}
}

func TestAKilledPaneIsNotACleanExit(t *testing.T) {
	// tmux reports the two differently: pane_dead_status is the wait status of
	// a process that returned, and it is empty for one that was killed, where
	// pane_dead_signal holds the signal. The panel read only the first, so a
	// pane killed by the OOM killer described itself as "exited with status 0"
	// — indistinguishable from one that finished its work. On a machine
	// running a couple of dozen agents that is not a rare distinction.
	ctx := context.Background()
	c := newTestClient(t)
	// EnsureServer, because remain-on-exit lives in the embedded config: a
	// server started without it destroys the session the moment the process
	// ends, and there is no dead pane left to ask about.
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}

	const name = "vp_killed"
	if err := c.Create(ctx, CreateOptions{
		Name: name, Dir: t.TempDir(), Width: 80, Height: 24,
		Command: []string{"sh", "-c", "echo starting; exec sleep 600"},
	}); err != nil {
		t.Fatalf("Create: %v", err)
	}
	var info Info
	for i := 0; i < 40; i++ {
		time.Sleep(100 * time.Millisecond)
		got, err := c.Get(ctx, name)
		if err == nil && got.PID > 0 && got.Command == "sleep" {
			info = got
			break
		}
	}
	if info.PID == 0 {
		t.Fatal("the pane never started its command")
	}
	if err := syscall.Kill(info.PID, syscall.SIGKILL); err != nil {
		t.Fatalf("kill: %v", err)
	}

	var dead Info
	for i := 0; i < 40; i++ {
		time.Sleep(100 * time.Millisecond)
		got, err := c.Get(ctx, name)
		if err == nil && got.Dead {
			dead = got
			break
		}
	}
	if !dead.Dead {
		t.Fatal("the pane never went dead")
	}
	// tmux can lose the wait status, and when it does there is nothing here to
	// assert about. Measured on tmux 3.4, roughly one run in ten: the pane is
	// reported dead the moment its pty closes, before the server has reaped the
	// child, so both fields read 0 and stay that way -- the killed pid is still
	// a zombie in /proc at that point. That is a fact about tmux, not about
	// ExitStatus(), which is what this test is for.
	if dead.DeadStatus == 0 && dead.DeadSignal == 0 {
		v, _ := c.Version(ctx)
		t.Skipf("tmux %s marked the pane dead without collecting a wait status", v)
	}
	if dead.DeadSignal != int(syscall.SIGKILL) {
		t.Errorf("DeadSignal = %d, want %d", dead.DeadSignal, syscall.SIGKILL)
	}
	if got := dead.ExitStatus(); got != 128+int(syscall.SIGKILL) {
		t.Errorf("ExitStatus() = %d, want %d; a killed process must not report "+
			"the number a successful one has", got, 128+int(syscall.SIGKILL))
	}
}

func TestAnOrdinaryExitKeepsItsStatus(t *testing.T) {
	ctx := context.Background()
	c := newTestClient(t)
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}
	const name = "vp_exited"
	if err := c.Create(ctx, CreateOptions{
		Name: name, Dir: t.TempDir(), Width: 80, Height: 24,
		Command: []string{"sh", "-c", "exit 3"},
	}); err != nil {
		t.Fatalf("Create: %v", err)
	}
	for i := 0; i < 40; i++ {
		time.Sleep(100 * time.Millisecond)
		got, err := c.Get(ctx, name)
		if err == nil && got.Dead {
			if got.ExitStatus() != 3 {
				t.Errorf("ExitStatus() = %d, want 3", got.ExitStatus())
			}
			if got.DeadSignal != 0 {
				t.Errorf("DeadSignal = %d for a process that exited normally", got.DeadSignal)
			}
			return
		}
	}
	t.Fatal("the pane never went dead")
}

// What tmux reports for a script is its interpreter's name, not the script's.
//
// This pins the fact the panel's agent detection rests on. `IsAgentCommand`
// matches `#{pane_current_command}` against "claude" and "codex", and there is
// nothing else to match: the frontend creates every session with an empty
// command, so the panel never launches an agent itself and has no launch
// command to remember. The string is therefore a fact about how somebody else
// packaged their program.
//
// A native binary reports its own name. A program shipped as a script with a
// `#!` line -- which is how Claude Code arrives when installed through npm --
// reports the interpreter, because that is what the kernel actually executed.
// So the panel sees "node", `IsAgentCommand` says no, `stateIsGuessed` returns
// false, and the notice saying the states are inferred never appears on
// exactly the sessions it is about. Nothing else would say so, because a guess
// usually looks plausible. `doctor` prints this list for that reason.
//
// Written with /bin/sh rather than node so it runs anywhere, and with a
// builtin rather than a child process: a script that runs `sleep` puts sleep
// in the foreground process group and tmux reports *that*, which is the same
// lesson by a different route and a worse fixture for it.
func TestAScriptIsReportedByItsInterpreterNotItsOwnName(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}

	dir := t.TempDir()
	script := filepath.Join(dir, "agentish")
	// `read` is a shell builtin, so nothing is forked and the interpreter
	// itself stays in the foreground.
	if err := os.WriteFile(script, []byte("#!/bin/sh\nread line\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	const name = "vp_shebang"
	if err := c.Create(ctx, CreateOptions{Name: name, Dir: dir, Command: []string{script}}); err != nil {
		t.Fatalf("Create: %v", err)
	}
	got := waitForCommand(t, c, name, "sh")
	if got == "agentish" {
		t.Fatalf("tmux reported the script's own name %q; if that is now true, the agent "+
			"match is sound for npm installs and doctor's advice about \"node\" is wrong", got)
	}
	if got != "sh" {
		t.Fatalf("tmux reports %q for a #!/bin/sh script, want \"sh\"; the premise that a "+
			"packaged agent is reported by its interpreter needs re-measuring", got)
	}
}

// What a session was given, read back from tmux.
//
// The hooks post to VIBEPANEL_URL, injected with -e when the session is made.
// `set-environment` on a live session reaches only panes started after it, so a
// panel restarted with a different --addr leaves every existing session posting
// to the old address -- silently, because report.sh suppresses its own failures
// and the settings page reads the agent's config rather than what arrived.
// Nothing could ask what a session actually holds until this existed.
func TestSessionEnvValueReadsWhatTheSessionWasGiven(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}

	const name = "vp_envread"
	const url = "http://127.0.0.2:8443"
	if err := c.Create(ctx, CreateOptions{
		Name: name, Dir: t.TempDir(), Width: 80, Height: 24,
		Command: []string{"sleep", "60"},
		Env:     []string{"VIBEPANEL_URL=" + url},
	}); err != nil {
		t.Fatalf("Create: %v", err)
	}

	got, err := c.SessionEnvValue(ctx, name, "VIBEPANEL_URL")
	if err != nil {
		t.Fatalf("SessionEnvValue: %v", err)
	}
	if got != url {
		t.Errorf("VIBEPANEL_URL reads back as %q, want %q", got, url)
	}

	// A variable that was never set is not an error: sessions made before the
	// hooks were installed, or by hand, simply do not have one.
	if got, err := c.SessionEnvValue(ctx, name, "VIBEPANEL_NOT_SET"); err != nil || got != "" {
		t.Errorf("an unset variable gave (%q, %v), want (\"\", nil)", got, err)
	}
}

// The running server records the config it was started with.
//
// `-f` is read once, at start-server, and the panel never kills its server --
// that is the premise of the project. EnsureServer rewrites the config file on
// every call, so the file is always current while the running server goes on
// using whatever it read at boot. A config change therefore takes effect at the
// next reboot or not at all, and nothing could see the difference: an upgrade
// leaves a new binary that is not running and a new tmux config that is not
// loaded, and both look installed.
func TestTheServerRecordsTheConfigItStartedWith(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()

	if got := c.RunningConfigStamp(ctx); got != "" {
		t.Fatalf("a stamp came back before any server was started: %q", got)
	}
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}
	want := ConfigStamp()
	if want == "" {
		t.Fatal("the embedded config hashes to nothing")
	}
	if got := c.RunningConfigStamp(ctx); got != want {
		t.Errorf("the server records %q, the embedded config hashes to %q", got, want)
	}

	// A second EnsureServer must not restamp a server it did not start. The
	// whole value is that the stamp describes what the *running* server read,
	// so a call that refreshes it would report agreement it cannot know about.
	//
	// The first version of this changed the config *file* and asserted the
	// stamp was unchanged -- which it would have been either way, because
	// ConfigStamp hashes the embedded bytes and not the file. It passed for a
	// reason that had nothing to do with what it was testing. Setting a value
	// that cannot be produced by hashing anything is decisive instead.
	const bogus = "0000000000000000"
	if _, err := c.run(ctx, "set-option", "-s", configStampOption, bogus); err != nil {
		t.Fatalf("set the marker: %v", err)
	}
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("second EnsureServer: %v", err)
	}
	if got := c.RunningConfigStamp(ctx); got != bogus {
		t.Errorf("EnsureServer restamped a running server (%q -> %q); the stamp would then "+
			"agree with the binary whatever the server actually read", bogus, got)
	}

	// And ServerRunning has to be true for a server with no sessions, or the
	// line above is only true by luck. Measured: `list-sessions` fails on a
	// session-less server under tmux's defaults, and succeeds under this
	// project's config, which sets exit-empty off.
	if !c.ServerRunning(ctx) {
		t.Error("ServerRunning says no for a server with no sessions; EnsureServer would then " +
			"restamp every server it is asked about")
	}
}

// The embedded config has to be valid on the tmux that is actually installed,
// and nothing was checking that.
//
// `allow-set-title` did not exist below tmux 3.6. On 3.4 -- which is what
// Ubuntu 24.04 LTS ships, so a very ordinary place to run this -- tmux
// answered `invalid option: allow-set-title`, and from there fourteen tests
// across internal/tmux and internal/session failed with symptoms that named
// something else entirely: sessions missing from the listing, panes that never
// started their command, `expected 13 fields, got 1`. Nothing pointed at the
// config, because tmux does not report config errors on stderr at start-server
// and does not put them in `show-messages` either. It draws them in the pane
// and carries on.
//
// `source-file` is the one place tmux does report them: non-zero exit and the
// message on stderr. So the config is sourced into a throwaway server here,
// which makes every option in the file a checked claim about the local tmux
// rather than about the author's.
//
// This is the general form of the bug. A specific assertion per option would
// not have caught it -- the assertion for allow-set-title was passing on the
// machine it was written on.
func TestTheEmbeddedConfigLoadsWithoutComplaintOnThisTmux(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()

	// A server started with no config of its own, so the only thing being
	// judged is the file sourced into it a moment later. Starting it with the
	// embedded config would hide the error rather than raise it: tmux draws a
	// config error in the pane and defers the message to whichever command
	// comes next, which is exactly how this went unnoticed.
	//
	// `new-session` rather than `start-server`, because a server with no
	// sessions exits immediately under tmux's default exit-empty -- and
	// exit-empty is one of the things this very file turns off.
	plain := &Client{Socket: c.Socket, Bin: c.Bin}
	if out, err := plain.run(ctx, "new-session", "-d", "sleep", "60"); err != nil {
		t.Fatalf("new-session: %v\n%s", err, out)
	}

	path := filepath.Join(t.TempDir(), "vibepanel.conf")
	if err := os.WriteFile(path, Config, 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	if out, err := plain.run(ctx, "source-file", path); err != nil {
		t.Fatalf("the embedded config is not valid on %s:\n%v\n%s", versionOf(t, plain), err, out)
	}
}

func versionOf(t *testing.T, c *Client) string {
	t.Helper()
	v, err := c.Version(context.Background())
	if err != nil {
		return "an unknown tmux"
	}
	return "tmux " + v
}

// The field separator has to be a character tmux never escapes.
//
// tmux before 3.5 escapes non-printable bytes in its own output as octal, so
// the old separator -- a real 0x1F -- arrived as the four characters \, 0, 3,
// 7 and every record came back as one field. Measured on tmux 3.4, which is
// what Ubuntu 24.04 LTS ships:
//
//	3.6:  "vp_p\x1f/some/path\x1fEND"
//	3.4:  "vp_p\\037/some/path\\037END"
//
// Unescaping is not available as a repair: 3.4 leaves backslash alone, so a
// directory named `lit\037here` and an escaped separator are the same eight
// characters, and telling them apart is guessing.
//
// This test cannot run an old tmux, so it pins the property that makes the
// difference instead. Anything in ASCII's control range fails here, which is
// the whole class the escaping applies to.
func TestTheFieldSeparatorIsNotSomethingOldTmuxWouldEscape(t *testing.T) {
	if fieldSep == "" {
		t.Fatal("empty field separator")
	}
	for _, r := range fieldSep {
		if r < 0x20 || r == 0x7f {
			t.Fatalf("the field separator contains %U, which tmux 3.4 emits as an octal escape; "+
				"every record then parses as one field and every session disappears from the listing",
				r)
		}
	}
	// And it has to be scrubbed out of the values, because a printable
	// separator is one a directory can legally be named with.
	if !strings.Contains(scrubbed("pane_current_path"), fieldSep) {
		t.Errorf("scrubbed() does not remove the separator from values: %q",
			scrubbed("pane_current_path"))
	}
}

// TestWhereAPaneTitleEndsUp records which of the two ways a program can send a
// title reaches which of the two places the panel reads one.
//
// The panel has always had two channels and only ever read the first:
// #{pane_title}, which the poller asks tmux for, and the bytes tmux forwards to
// its client, which is the panel's own PTY. A program that has noticed $TMUX
// sends its OSC through the passthrough DCS on purpose — the title is meant for
// the terminal a human is looking at, not for tmux — and that is exactly the
// route tmux is defined not to look at. Codex does this for its OSC 9 and OSC
// 52; the wrapped forms are literals in the binary.
//
// Measured here rather than assumed, because both halves matter and each fails
// silently on its own: a plain OSC that stopped updating pane_title would take
// automatic naming away from every agent, and a passthrough that stopped
// reaching the client would take it away from the tmux-aware ones.
func TestWhereAPaneTitleEndsUp(t *testing.T) {
	ctx := context.Background()
	c := newTestClient(t)
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}

	// What a client sees while a pane emits one sequence, and what pane_title
	// says afterwards.
	run := func(name, emit string) (paneTitle, onClient string) {
		t.Helper()
		if err := c.Create(ctx, CreateOptions{
			Name: name, Dir: t.TempDir(), Width: 80, Height: 24,
			Command: []string{"sh", "-c", "sleep 1.2; " + emit + "; exec sleep 20"},
		}); err != nil {
			t.Fatalf("Create %s: %v", name, err)
		}
		cmd := exec.CommandContext(ctx, c.Bin, c.args(c.AttachArgs(name)...)...)
		// The panel sets TERM on its own client; without it tmux attaches to a
		// terminal it cannot drive, which is the state of any CI step.
		cmd.Env = append(os.Environ(), "TERM=xterm-256color")
		f, err := pty.Start(cmd)
		if err != nil {
			t.Fatalf("attach %s: %v", name, err)
		}
		buf := make([]byte, 64<<10)
		var got []byte
		deadline := time.Now().Add(4 * time.Second)
		for time.Now().Before(deadline) {
			_ = f.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
			n, _ := f.Read(buf)
			got = append(got, buf[:n]...)
		}
		_ = f.Close()
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()

		info, err := c.Get(ctx, name)
		if err != nil {
			t.Fatalf("Get %s: %v", name, err)
		}
		return info.Title, string(got)
	}

	// A plain OSC 2 belongs to tmux, which records it and tells the client
	// nothing (set-titles is off, and the browser draws the chrome anyway).
	title, client := run("vp_plain", `printf '\033]2;PLAIN TITLE\007'`)
	if title != "PLAIN TITLE" {
		t.Errorf("a plain OSC 2 left pane_title as %q; automatic naming is gone for "+
			"every agent that sets a title the ordinary way", title)
	}
	if strings.Contains(client, "PLAIN TITLE") {
		t.Log("tmux now forwards pane titles to its client as well; harmless, but " +
			"the panel would see this title twice")
	}

	// The passthrough form is the mirror image: tmux hands the bytes to the
	// client untouched and never looks inside, so pane_title does not move.
	// The panel's OSC scanner is the only thing that can see this title, which
	// is why deriveTitle takes one from the PTY at all.
	title, client = run("vp_pass",
		`printf '\033Ptmux;\033\033]2;PASSTHROUGH TITLE\007\033\\'`)
	if title == "PASSTHROUGH TITLE" {
		t.Error("tmux now updates pane_title from a passthrough sequence. That is " +
			"good news and it means the poller alone would have found this title; " +
			"the PTY route in deriveTitle is then belt and braces rather than the " +
			"only way.")
	}
	if !strings.Contains(client, "\x1b]2;PASSTHROUGH TITLE\x07") {
		t.Errorf("the passthrough title did not reach the client either, so nothing "+
			"in the panel can ever see it. allow-passthrough is the line to check.\n"+
			"client saw: %q", client)
	}
}

// The last -e wins, and everything about the ordering of a launch profile's
// environment rests on it.
//
// store.LaunchEnv puts a profile's variables before the panel's own so that a
// row -- from a backup, a downgrade, or somebody with sqlite3 -- cannot point a
// session's state reports at an address of its choosing with the panel's hook
// token attached. If tmux ever took the *first* instead, that ordering would
// silently invert into the hole it was written to close, and nothing else in
// the tree would notice.
func TestTheLastEnvFlagWins(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}
	const name = "vp_envlast"
	err := c.Create(ctx, CreateOptions{
		Name:    name,
		Dir:     t.TempDir(),
		Command: []string{"sh", "-c", "sleep 60"},
		Env:     []string{"VIBEPANEL_URL=profile", "VIBEPANEL_URL=panel"},
		Width:   80,
		Height:  24,
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	got, err := c.SessionEnvValue(ctx, name, "VIBEPANEL_URL")
	if err != nil {
		t.Fatalf("SessionEnvValue: %v", err)
	}
	if got != "panel" {
		t.Fatalf("VIBEPANEL_URL = %q, want the last -e. store.LaunchEnv orders the "+
			"panel's own variables last precisely because this is what tmux does; "+
			"if this has changed, a launch profile can now override them.", got)
	}
}

// A restart is respawn-pane, not a new session, so it reuses the environment
// the session was created with. That is what makes restarting a crashed agent
// come back against the same gateway without the panel doing anything.
func TestRespawnKeepsTheSessionEnvironment(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}
	const name = "vp_envrespawn"
	err := c.Create(ctx, CreateOptions{
		Name:    name,
		Dir:     t.TempDir(),
		Command: []string{"sh", "-c", "printf %s \"[$ANTHROPIC_BASE_URL]\"; sleep 60"},
		Env:     []string{"ANTHROPIC_BASE_URL=https://gw.example/v1"},
		Width:   80,
		Height:  24,
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if err := c.Respawn(ctx, name); err != nil {
		t.Fatalf("Respawn: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		out, cerr := c.Capture(ctx, name)
		if cerr != nil {
			t.Fatalf("Capture: %v", cerr)
		}
		if strings.Contains(out, "[https://gw.example/v1]") {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("the respawned pane does not have the session's environment; "+
				"a restarted agent would silently go to the default endpoint. Screen:\n%s", out)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

// A session's command runs with the person's shell configuration loaded.
//
// tmux starts its server with the environment the panel was started in. Under
// systemd that is the unit's: PATH is /usr/bin:/bin and nothing the person's
// shell would have added, and every session on that server inherits it. So
// nvm, asdf, mise, pyenv and rustup -- all of which work by putting a shim
// directory on PATH from a file the shell reads -- were invisible, and `claude`
// was either not found or a different build than the one the same command finds
// in a terminal on the same machine.
//
// The server is started through a login shell now, once. This asks a session
// what it can see.
//
// The marker goes in four files because which one a login shell reads is the
// shell's business: bash takes .bash_profile and falls back to .profile, sh and
// dash take .profile, zsh takes .zprofile and .zshrc.
func TestASessionSeesTheLoginEnvironment(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()

	home := t.TempDir()
	for _, f := range []string{".profile", ".bash_profile", ".zprofile", ".zshrc"} {
		if err := os.WriteFile(filepath.Join(home, f),
			[]byte("export VP_FROM_PROFILE=yes\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("HOME", home)

	out := filepath.Join(home, "seen")
	name := "vp_loginenv"
	if err := c.Create(ctx, CreateOptions{
		Name: name, Dir: home,
		// `sh -c` so this reads the environment it was given rather than
		// needing a fixture binary.
		Command: []string{"sh", "-c", "printf '%s' \"${VP_FROM_PROFILE:-MISSING}\" > " + out + "; sleep 5"},
	}); err != nil {
		t.Fatalf("Create: %v", err)
	}
	t.Cleanup(func() { _ = c.Kill(ctx, name) })

	var got []byte
	for i := 0; i < 60; i++ {
		if b, err := os.ReadFile(out); err == nil && len(b) > 0 {
			got = b
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if string(got) != "yes" {
		t.Errorf("the command saw VP_FROM_PROFILE=%q, want \"yes\"\n"+
			"the login shell's configuration did not run before the server started", string(got))
	}
}

// And the pane reports the command, not a shell that started it.
//
// This is what the per-command wrapper cost and the reason it is not used: for
// the moment between such a shell starting and its `exec`, the pane's
// foreground process is the shell, and `pane_current_command` is the session's
// name on screen and an input to the state heuristic.
func TestThePaneReportsTheCommandItWasGiven(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()
	dir := t.TempDir()

	// Linked to python3: `pane_current_command` is the name a process was
	// exec'd as, and python3 does not care what it is called. sleep does -- a
	// multi-call coreutils build reads argv[0] and refuses.
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("no python3")
	}
	link := filepath.Join(dir, "claude")
	if err := os.Symlink(py, link); err != nil {
		t.Fatal(err)
	}

	name := "vp_panename"
	if err := c.Create(ctx, CreateOptions{
		Name: name, Dir: dir,
		Command: []string{link, "-c", "import time; time.sleep(30)"},
	}); err != nil {
		t.Fatalf("Create: %v", err)
	}
	t.Cleanup(func() { _ = c.Kill(ctx, name) })

	var got string
	for i := 0; i < 40; i++ {
		time.Sleep(100 * time.Millisecond)
		out, err := c.run(ctx, "display-message", "-p", "-t", target(name), "#{pane_current_command}")
		if err == nil {
			got = strings.TrimSpace(out)
			if got == "claude" {
				break
			}
		}
	}
	if got != "claude" {
		t.Errorf("pane_current_command = %q, want \"claude\"", got)
	}
}

// A command the panel cannot find is launched through a login shell; one it
// can find is launched directly.
//
// The bug: tmux seeds a new session's environment from the *client*, and the
// client is the panel -- under systemd, with the unit's PATH. Measured on a
// real panel:
//
//	tmux server global PATH  /home/jmr/.cargo/bin:/home/jmr/.local/bin:/usr/...
//	the pane's own PATH      /usr/local/bin:/usr/bin:/bin
//
// So starting the server through a login shell fixes the server and does
// nothing for the panes it creates. `claude` lives in ~/.local/bin and could
// not be launched at all: `Pane is dead (status 127)`.
//
// The predicate is LookPath, and it is exact rather than approximate: it
// searches this process's PATH, and this process's PATH is what the pane gets.
// "The panel can find it" and "the pane can find it" are the same question.
//
// Wrapping only when the answer is no matters because almost everything is
// already reachable, and a wrapper is not free -- it puts a shell between tmux
// and the command, which shows up as `pane_current_command` reading as the
// shell until the exec, and as an exit status that has to pass through another
// process. Wrapping `bash` and `sleep`, which were never broken, is how the
// first version of this fix turned the release gate red.
//
// What is *not* covered here: an end-to-end launch of something only the login
// shell can find. Arranging that means putting a directory on the login PATH,
// which means editing the developer's own shell profile, and a test may not do
// that. The end of that path was checked by hand instead -- a panel started
// with the unit's PATH, launching the Claude profile, reaching a running agent
// rather than status 127.
func TestOnlyAnUnfindableCommandIsWrapped(t *testing.T) {
	if loginShell() == "" {
		t.Skip("no usable login shell on this machine")
	}

	// On PATH: handed to tmux exactly as given.
	for _, argv := range [][]string{{"sh"}, {"sh", "-c", "echo hi"}, {"/bin/sh", "-c", "echo hi"}} {
		got := LaunchArgv(argv)
		if len(got) != len(argv) || got[0] != argv[0] {
			t.Errorf("LaunchArgv(%q) = %q; a command the pane can already find needs no shell", argv, got)
		}
	}

	// Not on PATH: through a login shell, and with exec, so the shell does not
	// stay in front of the command.
	missing := []string{"vibepanel-no-such-command-9f3a", "--flag"}
	got := LaunchArgv(missing)
	if len(got) != 4 || got[0] != loginShell() || got[1] != "-l" || got[2] != "-c" {
		t.Fatalf("LaunchArgv(%q) = %q, want a login shell -l -c", missing, got)
	}
	if !strings.HasPrefix(got[3], "exec ") {
		t.Errorf("the wrapper does not exec: %q. Without it the shell stays and "+
			"pane_current_command reports the shell, which is what the state detector "+
			"reads to tell an agent from a shell.", got[3])
	}
	// The arguments survive quoting. A profile is argv, not a string, and a
	// wrapper that loses `--flag` launches a different program.
	if !strings.Contains(got[3], "--flag") {
		t.Errorf("the wrapper dropped an argument: %q", got[3])
	}
}

// A launched command still reports itself, not the shell.
//
// pane_current_command is what the state detector reads to tell an agent from
// a shell, and it is the field a wrapper is most likely to break.
func TestALaunchedCommandReportsItsOwnName(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()

	name := "vp_cmd_name"
	if err := c.Create(ctx, CreateOptions{Name: name, Command: []string{"sleep", "30"}}); err != nil {
		t.Fatalf("Create: %v", err)
	}
	defer c.Kill(context.Background(), name) //nolint:errcheck

	// Polled: for roughly 200ms after Create the pane still reads "tmux",
	// because its fork has not exec'd yet. Info.Command's own comment says so.
	cmd := ""
	for i := 0; i < 40; i++ {
		infos, lerr := c.List(ctx)
		if lerr != nil {
			t.Fatal(lerr)
		}
		for _, in := range infos {
			if in.Name == name {
				cmd = in.Command
			}
		}
		if cmd == "sleep" {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if cmd != "sleep" {
		t.Errorf("pane_current_command = %q, want %q", cmd, "sleep")
	}
}

func TestKeysTypeAsAKeyboardWould(t *testing.T) {
	ctx := context.Background()
	c := newTestClient(t)
	const name = "vp_keys"
	if err := c.Create(ctx, CreateOptions{
		Name: name, Dir: t.TempDir(), Width: 80, Height: 24,
		Command: []string{"sh", "-c", "stty -echo -icanon min 1 time 0; printf '\\033[?2004h'; exec cat -v"},
	}); err != nil {
		t.Fatalf("Create: %v", err)
	}
	time.Sleep(700 * time.Millisecond)
	if err := c.Keys(ctx, name, "y", "Enter", "Escape"); err != nil {
		t.Fatalf("Keys: %v", err)
	}
	if err := c.Keys(ctx, name); err != nil {
		t.Fatalf("Keys with nothing to press: %v", err)
	}
	time.Sleep(500 * time.Millisecond)
	out, err := c.Capture(ctx, name)
	if err != nil {
		t.Fatal(err)
	}
	// The pane asked for bracketed paste and must not have been given the
	// markers: a "y" at a prompt that arrives as ESC[200~yESC[201~ is not a y.
	if strings.Contains(out, "^[[200~") {
		t.Fatalf("keys arrived as a paste:\n%s", out)
	}
	// The tty's icrnl turns Enter's carriage return into a newline before cat
	// sees it, and cat -v shows the escape as ^[.
	if !strings.Contains(out, "y\n") || !strings.Contains(out, "^[") {
		t.Fatalf("expected y, Enter and Escape to be typed, got:\n%s", out)
	}
}

// A key name that starts with a dash is a key, not a send-keys flag. The
// names come from a settings row the owner edits, and tmux reads "-R" as
// "reset the terminal" and "-X" as "a copy-mode command": without the "--"
// the profile that answers a prompt with "-R" would clear the pane instead.
func TestKeysThatLookLikeFlagsAreTypedNotParsed(t *testing.T) {
	ctx := context.Background()
	c := newTestClient(t)
	const name = "vp_dashkeys"
	if err := c.Create(ctx, CreateOptions{
		Name: name, Dir: t.TempDir(), Width: 80, Height: 24,
		Command: []string{"sh", "-c", "stty -echo -icanon min 1 time 0; exec cat -v"},
	}); err != nil {
		t.Fatalf("Create: %v", err)
	}
	time.Sleep(700 * time.Millisecond)
	// "-R" alone would be send-keys' own flag; as a key it is two characters.
	if err := c.Keys(ctx, name, "-R"); err != nil {
		t.Fatalf("Keys: %v", err)
	}
	time.Sleep(400 * time.Millisecond)
	out, err := c.Capture(ctx, name)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "-R") {
		t.Fatalf("a dash-leading key was eaten as a flag; pane holds:\n%s", out)
	}
}

// A server this process cannot reach is not a server with no sessions.
// tmux says "error connecting to <socket> (Permission denied)", and run()
// used to fold every "error connecting" into ErrNoServer: List returned an
// empty list, the poller marked every session vanished and done, and Has
// told restore that a running session was gone.
func TestAServerThatRefusesUsIsNotAnEmptyOne(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root connects through any mode")
	}
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatal(err)
	}
	if err := c.Create(ctx, CreateOptions{Name: "vp_denied", Dir: t.TempDir(), Command: []string{"sleep", "600"}, Width: 80, Height: 24}); err != nil {
		t.Fatal(err)
	}
	path := c.SocketPath()
	if err := os.Chmod(path, 0); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(path, 0o700) //nolint:errcheck // so Cleanup can kill the server
	if infos, err := c.List(ctx); err == nil {
		t.Errorf("List through a socket we may not open = %d sessions and no error; the poller reads that as every session gone", len(infos))
	}
	if ok, err := c.Has(ctx, "vp_denied"); err == nil && !ok {
		t.Error("Has said a running session does not exist because the socket refused us")
	}
}

// One line that cannot be read among lines that can: the readable sessions
// are listed, and the unreadable one is named once in the log, in tmux's own
// words, rather than vanishing from the sidebar with nothing anywhere saying
// why.
func TestAnUnreadableLineIsSkippedAndSaidOnce(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatal(err)
	}
	if err := c.Create(ctx, CreateOptions{Name: "vp_readable", Dir: t.TempDir(), Command: []string{"sleep", "600"}, Width: 80, Height: 24}); err != nil {
		t.Fatal(err)
	}
	real := c.Bin
	fake := filepath.Join(t.TempDir(), "tmux")
	script := "#!/bin/sh\nfor a in \"$@\"; do\n  if [ \"$a\" = list-sessions ]; then " + real + " \"$@\"; echo 'garbled-line-from-tmux'; exit 0; fi\ndone\nexec " + real + " \"$@\"\n"
	if err := os.WriteFile(fake, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	c.Bin = fake
	defer func() { c.Bin = real }()
	var log bytes.Buffer
	c.SetLogger(slog.New(slog.NewTextHandler(&log, nil)))
	for i := 0; i < 2; i++ {
		infos, err := c.List(ctx)
		if err != nil || len(infos) != 1 || infos[0].Name != "vp_readable" {
			t.Fatalf("List: %+v %v", infos, err)
		}
	}
	if n := strings.Count(log.String(), "garbled-line-from-tmux"); n != 1 {
		t.Errorf("the unreadable line was logged %d times, want once with its text:\n%s", n, log.String())
	}
}

func TestCodexLaunchesWithoutTheAlternateScreen(t *testing.T) {
	// This table is about where the flag goes in an argv, so the codex it is
	// for is one that takes it. Whether a real one does is the tests below.
	prev := codexAccepts
	codexAccepts = func(_, flag string) bool { return flag == "--no-alt-screen" }
	t.Cleanup(func() { codexAccepts = prev })

	cases := []struct {
		name string
		in   []string
		want []string
	}{
		{"bare codex", []string{"codex"}, []string{"codex", "--no-alt-screen"}},
		{"with yolo flag", []string{"codex", "--yolo"}, []string{"codex", "--no-alt-screen", "--yolo"}},
		{"absolute path and resume", []string{"/usr/local/bin/codex", "-m", "gpt-5", "resume", "--last"}, []string{"/usr/local/bin/codex", "--no-alt-screen", "-m", "gpt-5", "resume", "--last"}},
		{"fork subcommand", []string{"codex", "fork", "--last"}, []string{"codex", "--no-alt-screen", "fork", "--last"}},
		{"already set", []string{"codex", "--no-alt-screen"}, []string{"codex", "--no-alt-screen"}},
		{"explicit alternate_screen config", []string{"codex", "-c", `tui.alternate_screen="always"`}, []string{"codex", "-c", `tui.alternate_screen="always"`}},
		{"explicit fullscreen_transcript config", []string{"codex", "-c", "tui.fullscreen_transcript=true"}, []string{"codex", "-c", "tui.fullscreen_transcript=true"}},
		{"non-interactive exec", []string{"codex", "exec", "fix bug"}, []string{"codex", "exec", "fix bug"}},
		{"non-interactive login", []string{"codex", "login"}, []string{"codex", "login"}},
		{"version check", []string{"codex", "--version"}, []string{"codex", "--version"}},
		{"another tool", []string{"claude"}, []string{"claude"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			orig := append([]string(nil), tc.in...)
			got := codexInlineArgv(tc.in)
			if len(got) != len(tc.want) {
				t.Fatalf("codexInlineArgv(%q) = %q, want %q", orig, got, tc.want)
			}
			for i := range got {
				if got[i] != tc.want[i] {
					t.Fatalf("codexInlineArgv(%q) = %q, want %q", orig, got, tc.want)
				}
			}
			for i := range orig {
				if tc.in[i] != orig[i] {
					t.Fatalf("codexInlineArgv mutated caller slice: %q -> %q", orig, tc.in)
				}
			}
		})
	}
}

func TestCaptureSnapshotReadsHistoryScreenAndScrollRegion(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()

	const name = "vp_snap"
	if err := c.Create(ctx, CreateOptions{
		Name: name, Dir: t.TempDir(), Width: 40, Height: 10,
		Command: []string{"sh", "-c",
			`i=1; while [ $i -le 16 ]; do printf "HIST_%02d\n" $i; i=$((i+1)); done; printf "\033[1;7r\033[9;1H> prompt"; sleep 30`},
	}); err != nil {
		t.Fatalf("Create: %v", err)
	}
	t.Cleanup(func() { _ = c.Kill(context.Background(), name) })
	time.Sleep(700 * time.Millisecond)

	snap, err := c.CaptureSnapshot(ctx, name, 1000)
	if err != nil {
		t.Fatalf("CaptureSnapshot: %v", err)
	}
	if !strings.Contains(snap.History, "HIST_01") || !strings.Contains(snap.History, "HIST_07") {
		t.Errorf("history missing scrolled lines: %q", snap.History)
	}
	if !strings.Contains(snap.Screen, "> prompt") {
		t.Errorf("screen missing prompt: %q", snap.Screen)
	}
	if snap.PaneHeight != 10 || snap.ScrollUpper != 0 || snap.ScrollLower != 6 {
		t.Errorf("geometry = height:%d upper:%d lower:%d, want 10, 0, 6",
			snap.PaneHeight, snap.ScrollUpper, snap.ScrollLower)
	}
	if snap.CursorY != 8 || snap.CursorX != 8 {
		t.Errorf("cursor = (%d, %d), want (8, 8)", snap.CursorX, snap.CursorY)
	}
}

// fakeCodex writes an executable named codex that answers --help with the
// given text on stdout and complains about anything else the way clap does.
func fakeCodex(t *testing.T, help string) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "codex")
	script := "#!/bin/sh\nif [ \"$1\" = --help ]; then cat <<'EOF'\n" + help + "\nEOF\nexit 0; fi\n" +
		"echo \"error: unexpected argument '--no-alt-screen' found\" >&2\nexit 2\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin
}

// The flag is added to a command nobody typed it into. A codex that does not
// know it exits at once, so the session would be dead on arrival for everyone
// on an older build -- on every launch and every restore, with no setting to
// turn it off.
func TestACodexThatDoesNotKnowTheFlagIsLaunchedWithoutIt(t *testing.T) {
	old := fakeCodex(t, "Usage: codex [OPTIONS] [PROMPT]\n\nOptions:\n  -m, --model <MODEL>")
	if got := LaunchArgv([]string{old, "--yolo"}); len(got) != 2 || got[0] != old || got[1] != "--yolo" {
		t.Fatalf("LaunchArgv for a codex whose help has no --no-alt-screen = %q, want it untouched", got)
	}

	current := fakeCodex(t, "Usage: codex [OPTIONS] [PROMPT]\n\nOptions:\n      --no-alt-screen\n          Disable alternate screen mode")
	got := LaunchArgv([]string{current, "--yolo"})
	if len(got) != 3 || got[0] != current || got[1] != "--no-alt-screen" || got[2] != "--yolo" {
		t.Fatalf("LaunchArgv for a codex whose help lists --no-alt-screen = %q, want the flag added", got)
	}
}

// The shared Codex daemon runs every TUI's hooks and MCP servers with the
// environment of whichever session started it, so without --no-daemon a
// second Codex session reports, and is answered, as the first. A codex that
// does not list the flag gets neither it nor a dead session.
func TestCodexLaunchesWithoutTheSharedDaemon(t *testing.T) {
	both := fakeCodex(t, "Options:\n      --no-alt-screen\n          Disable alternate screen mode\n      --no-daemon\n          Run without the shared background server")
	cases := []struct {
		name string
		in   []string
		want []string
	}{
		{"bare", []string{both}, []string{both, "--no-alt-screen", "--no-daemon"}},
		{"resume", []string{both, "resume", "--last"}, []string{both, "--no-alt-screen", "--no-daemon", "resume", "--last"}},
		{"daemon asked for", []string{both, "--daemon"}, []string{both, "--no-alt-screen", "--daemon"}},
		{"already set", []string{both, "--no-daemon"}, []string{both, "--no-alt-screen", "--no-daemon"}},
		{"alt screen chosen, daemon still off", []string{both, "--alt-screen"}, []string{both, "--no-daemon", "--alt-screen"}},
		{"exec is not a TUI", []string{both, "exec", "x"}, []string{both, "exec", "x"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := LaunchArgv(tc.in)
			if strings.Join(got, " ") != strings.Join(tc.want, " ") {
				t.Fatalf("LaunchArgv(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
	altOnly := fakeCodex(t, "Options:\n      --no-alt-screen\n          Disable alternate screen mode\n      --no-daemonize-later\n          not the flag")
	if got := LaunchArgv([]string{altOnly}); strings.Join(got, " ") != altOnly+" --no-alt-screen" {
		t.Fatalf("a codex without --no-daemon (only a longer flag that starts with it) got %q", got)
	}
}

// An old codex prints the flag's name in the error it gives for it. Reading
// that as "it knows the flag" is the mistake that kills the session.
func TestTheFlagNamedOnlyInAnErrorIsNotSupport(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "codex")
	script := "#!/bin/sh\necho \"error: unexpected argument '--no-alt-screen' found\" >&2\nexit 2\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	if probeCodexFlag(bin, "--no-alt-screen") {
		t.Fatal("a codex that only names --no-alt-screen on stderr was taken to accept it")
	}
	if probeCodexFlag(filepath.Join(t.TempDir(), "codex"), "--no-alt-screen") {
		t.Fatal("a codex that does not exist was taken to accept the flag")
	}
}

func TestEnsureServerAdvertisesHyperlinks(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatalf("EnsureServer: %v", err)
	}
	out, err := c.run(ctx, "show-options", "-s", "terminal-features")
	if err != nil {
		t.Fatalf("show-options terminal-features: %v", err)
	}
	if !hasWildcardFeature(out, "hyperlinks") {
		t.Errorf("terminal-features missing *:hyperlinks:\n%s", out)
	}
}

// TestRunBackgroundStartsAProcessFromTheServer: the argument reaches the
// command whole, quotes and spaces included, and the call returns without
// waiting for it.
func TestRunBackgroundStartsAProcessFromTheServer(t *testing.T) {
	c := newTestClient(t)
	ctx := context.Background()
	if err := c.EnsureServer(ctx); err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(t.TempDir(), "it's here.txt")
	start := time.Now()
	if err := c.RunBackground(ctx, []string{"sh", "-c", `sleep 0.3; printf '%s' "$1" > "$2"`, "_", "a 'quoted' arg; $(not run)", out}); err != nil {
		t.Fatal(err)
	}
	if d := time.Since(start); d > 250*time.Millisecond {
		t.Fatalf("RunBackground waited %s for the command", d)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if b, err := os.ReadFile(out); err == nil {
			if string(b) != "a 'quoted' arg; $(not run)" {
				t.Fatalf("the argument arrived as %q", b)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the command never ran")
		}
		time.Sleep(50 * time.Millisecond)
	}

	// A command that fails says nothing in a pane: tmux writes "returned 1"
	// into the current pane otherwise, and the pane is somebody's session.
	if err := c.Create(ctx, CreateOptions{Name: "vp_quiet", Dir: t.TempDir(), Command: []string{"sh"}}); err != nil {
		t.Fatal(err)
	}
	// tmux writes it only while a client is attached, which the panel's
	// own pump always is; script(1) gives the attach a terminal.
	if _, err := exec.LookPath("script"); err != nil {
		t.Skip("no script(1) to attach a client with")
	}
	attach := exec.Command("script", "-qfc", c.Bin+" -L "+c.Socket+" attach -t =vp_quiet:", "/dev/null")
	attach.Env = append(os.Environ(), "TERM=xterm-256color")
	if err := attach.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = attach.Process.Kill(); _, _ = attach.Process.Wait() })
	for i := 0; i < 50; i++ {
		if out, _ := c.run(ctx, "list-clients"); strings.TrimSpace(out) != "" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if err := c.RunBackground(ctx, []string{"sh", "-c", "exit 3"}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(700 * time.Millisecond)
	// It is drawn as view mode over the pane, which capture-pane does not
	// see; the pane being put into a mode is what the owner sees.
	mode, _ := c.run(ctx, "display-message", "-p", "-t", target("vp_quiet"), "#{pane_in_mode}:#{pane_mode}")
	if strings.TrimSpace(mode) != "0:" {
		t.Fatalf("a failed background command put the pane into %q", mode)
	}
}
