package session

import (
	"os"
	"path/filepath"
	"testing"
)

// Each fixture is a pane captured with `tmux capture-pane -p` off the real
// agent on a throwaway socket (agy 1.5.27, pi 1.0.0), the account and paths
// replaced. A layout change in a new release shows up here as a fixture to
// add, not as a rule to guess.
func TestScreenStateReadsEachAgentsOwnScreen(t *testing.T) {
	for _, c := range []struct {
		agent, file string
		want        State
	}{
		{"agy", "agy-idle", StateDone},
		{"agy", "agy-working", StateWorking},
		// The footer under all three says "esc to cancel", which is working;
		// the dialog above it is what makes them waiting.
		{"agy", "agy-permission", StateWaiting},
		{"agy", "agy-question", StateWaiting},
		{"agy", "agy-trust", StateWaiting},
		{"pi", "pi-idle", StateDone},
		{"pi", "pi-working", StateWorking},
	} {
		b, err := os.ReadFile(filepath.Join("testdata", "screens", c.file+".txt"))
		if err != nil {
			t.Fatal(err)
		}
		got, ok := ScreenState(c.agent, string(b))
		if !ok || got != c.want {
			t.Errorf("%s: ScreenState = %q, %v; want %q", c.file, got, ok, c.want)
		}
	}
}

// A dialog's words in the scrollback are not a dialog: the footer under the
// heading is what makes it live.
func TestAgyDialogTextWithoutItsFooterIsNotWaiting(t *testing.T) {
	screen := "> why did it say Requesting permission for: earlier?\n" +
		"  It asked: Run this command?\n" +
		"─────\n>\n─────\n" +
		"? for shortcuts                       auto · Gemini 4 Carbon · high\n"
	if got, ok := ScreenState("agy", screen); !ok || got != StateDone {
		t.Errorf("ScreenState = %q, %v; want done", got, ok)
	}
	// And a picker somebody opened, with the footer and no question heading,
	// is not a question either. It says nothing: the state stays what it was.
	picker := "Select model\n> 1. Gemini 4 Carbon\n  2. Gemini 4 Flash\n  ↑/↓ Navigate · enter Select\n"
	if got, ok := ScreenState("agy", picker); ok {
		t.Errorf("a model picker read as %q", got)
	}
}

// What pi draws in the border is not read word for word: an extension can
// rename "Working", and retrying and compacting say their own sentences there.
func TestPiReadsAnyIndicatorInTheBorderAsBusy(t *testing.T) {
	for _, border := range []string{
		"── ⠋ Working ─────────────────────",
		"── ⠙ Thinking hard ───────────────",
		"── ⠸ Retrying (1/3) in 4s... (escape to cancel) ────",
		"── ⠼ Auto-compacting... (escape to cancel) ─────────",
	} {
		screen := " ok\n" + border + "\n\n──────────────────────────────\n~/project\n↑1k ↓2 (auto)\n"
		if got, ok := ScreenState("pi", screen); !ok || got != StateWorking {
			t.Errorf("%q: ScreenState = %q, %v; want working", border, got, ok)
		}
	}
	// pi 0.99's layout, still `--tui-mode regular` in 1.0: the loader on a
	// line of its own.
	if got, _ := ScreenState("pi", " ok\n⠋ Working...\n──────────────────\n"); got != StateWorking {
		t.Errorf("the regular-mode loader read as %q", got)
	}
	if _, ok := ScreenState("pi", "a selector\n> option one\n  option two\n"); ok {
		t.Error("a screen with no input box said something")
	}
}

func TestScreenStateIsOnlyForTheAgentsItKnows(t *testing.T) {
	b, _ := os.ReadFile(filepath.Join("testdata", "screens", "agy-permission.txt"))
	for _, agent := range []string{"claude", "codex", "omp", "bash", ""} {
		// Codex reads its own screen (TestCodexScreens), and agy's is not it.
		if ReadsScreen(agent) && agent != "codex" {
			t.Errorf("ReadsScreen(%q) = true", agent)
		}
		if _, ok := ScreenState(agent, string(b)); ok {
			t.Errorf("%q read agy's screen", agent)
		}
	}
	for _, agent := range []string{"agy", "pi", "codex"} {
		if !ReadsScreen(agent) {
			t.Errorf("ReadsScreen(%q) = false", agent)
		}
	}
}

// omp's titles, as its title generator writes them and as they were watched
// on a live pane: ">" at rest, a spinner frame while working, "!" on its ask
// dialog.
func TestTitleStateReadsOmpsGlyph(t *testing.T) {
	for title, want := range map[string]State{
		"π > probe": StateDone,
		"π >":       StateDone,
		"π ⣠ 💤 SLEEP: Run sleep 8 shell command": StateWorking,
		"π ⠋ probe": StateWorking,
		"π : probe": StateWorking, // the static style
		"π - probe": StateWorking, // the "line" spinner's first frame
		"π ! 💤 SLEEP: Run sleep 5 shell probe": StateWaiting,
		"[dev] π ! fix the build":              StateWaiting, // a prefix
	} {
		if got, ok := TitleState("omp", title); !ok || got != want {
			t.Errorf("%q: TitleState = %q, %v; want %q", title, got, ok, want)
		}
	}
	for _, title := range []string{
		"π: probe",           // titles turned off: no state in it
		"omp · #42",          // the session-name style
		"us-la-dev-01",       // the hostname, before omp drew anything
		"πr > not the glyph", // not the symbol on its own
	} {
		if got, ok := TitleState("omp", title); ok {
			t.Errorf("%q read as %q", title, got)
		}
	}
	// pi's title is "π - <directory>" whatever pi is doing. Read as omp's it
	// would be working forever, so it is not read at all.
	if _, ok := TitleState("pi", "π - probe"); ok {
		t.Error("pi's title was read")
	}
}

// Without these names a pi or omp session was not an agent at all: the
// "states are guessed" notice never appeared on it, and a launch through a
// login shell read as a finished scratch terminal for its first poll.
func TestPiAndOmpAreAgents(t *testing.T) {
	for _, cmd := range []string{"agy", "pi", "omp"} {
		if !IsAgentCommand(cmd) {
			t.Errorf("IsAgentCommand(%q) = false", cmd)
		}
		if !SessionRunsAnAgent([]string{"/home/x/.local/bin/" + cmd}, "bash") {
			t.Errorf("a session launched as %s does not run an agent", cmd)
		}
	}
}

func TestOmpTitlesThatAreNotStates(t *testing.T) {
	for _, title := range []string{"π a label", "π 3 things", "vp π x"} {
		if st, ok := TitleState("omp", title); ok {
			t.Errorf("TitleState(omp, %q) = %q; not a state glyph", title, st)
		}
	}
	// A symbol theme's own spinner frame is still a spinner frame.
	for _, title := range []string{"π ◐ project", "π * project", "π ⠋ project", "π - project"} {
		if st, ok := TitleState("omp", title); !ok || st != StateWorking {
			t.Errorf("TitleState(omp, %q) = %q, %v; want working", title, st, ok)
		}
	}
}

// A dialog answered long ago, still in the scrollback above /model's picker,
// is not a dialog.
func TestAgyAnAnsweredDialogFarUpIsNotWaiting(t *testing.T) {
	screen := "Requesting permission for:\n  touch x\n"
	for i := 0; i < 20; i++ {
		screen += "output line\n"
	}
	screen += "Select model\n> Gemini\n  Other\n  ↑/↓ Navigate · enter Select\n"
	if st, ok := ScreenState("agy", screen); ok && st == StateWaiting {
		t.Errorf("a heading twenty lines above a picker read as %q", st)
	}
}

// Codex 0.178's screen, as drawn on a live pane: at rest before its first
// prompt (the gap its hooks leave), working, an approval, the hook review,
// and rest again after a turn. The approval's selected option wears the
// composer's mark and is not a composer.
func TestCodexScreens(t *testing.T) {
	rest := `  >_ OpenAI Codex (v0.178.0)
     /work/backend
  Tip: Maximize usage with GPT-6.1 Sol.
  Local  ^x b cycle
                         ⢀              ⠁               ⡀ ⠂ ⠄
› Ask Codex to do anything   ⠈                     ⠁⠐ ⠁
        ⠐                 ⠄                    ⢀      ⠄
  GPT-6.3-Astra low · /work/backend
  ← for agents · ? for shortcuts                               ⚠ 1 warning · f2 to view`
	working := `› run: sleep 6
• I’ll send the requested pong.
• Working (5s • esc to interrupt)
› Ask Codex to do anything
  GPT-6.3-Astra low · /work/backend · Run sleep command
  ← for agents · ? for shortcuts`
	approval := `• Running curl -sI https://example.com | head -1
  Would you like to run the following command?
  Environment: local
  $ curl -sI https://example.com | head -1
› 1. Yes, proceed (y)
  2. Yes, and don't ask again for commands that start with ` + "`curl`" + ` (p)
  3. No, and tell Codex what to do differently (esc)
  Press enter to confirm or esc to cancel`
	review := `  Hooks need review
  7 hooks are new or changed.
› 1. Review hooks
  2. Trust all and continue
  3. Continue without trusting (hooks won't run)
  enter confirm · esc skip`
	after := `› say only the word banana
• banana
  Worked for 2s • 10:27 AM
› Ask Codex to do anything
  GPT-6.3-Astra low · /work/backend · Run sleep command
  ← for agents · ? for shortcuts`
	// An option list with no confirm line under it, and the footer: not rest.
	optionOnly := `› 1. Yes, proceed (y)
  2. No
  ← for agents · ? for shortcuts`
	for _, c := range []struct {
		name, screen string
		want         State
		ok           bool
	}{
		{"rest", rest, StateDone, true},
		{"working", working, StateWorking, true},
		{"approval", approval, StateWaiting, true},
		{"hook review", review, StateWaiting, true},
		{"after a turn", after, StateDone, true},
		{"an option is not a composer", optionOnly, "", false},
		{"nothing known", "hello\nworld", "", false},
	} {
		st, ok := ScreenState("codex", c.screen)
		if st != c.want || ok != c.ok {
			t.Errorf("%s: %q %v, want %q %v", c.name, st, ok, c.want, c.ok)
		}
	}
	if !ReadsScreen("codex") {
		t.Error("the poller would not capture a Codex pane")
	}
}
