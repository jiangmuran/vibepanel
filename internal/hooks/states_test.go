package hooks

import (
	"regexp"
	"strings"
	"testing"

	"github.com/jiangmuran/vibepanel/internal/session"
)

// Runs in make check. The mutation that proves it: rename a State's value
// (StateWaiting is the convenient one) and this file goes red, because the
// literals below stop being members of AllStates. It has been run; the banner
// above it used to claim otherwise, which is the one way a live guard gets
// skipped when someone goes looking for what to mutate.
//
// What reading did establish, so the remaining risk is a typo rather than a
// design mistake: `events` is a map[string]string in this package;
// `ClaudeSettings` and `CodexHooks` both take a string and return one;
// `session.AllStates` is a []State over a string type, so string(s) converts;
// and there is no import cycle — internal/session imports only internal/tmux,
// which imports no internal package at all, so this file's dependency on
// session is safe to add from inside package hooks.
//
// Red line 3 names two things that mirror the state enum: the TypeScript
// constants in wire.ts and the SQL ordering in store/sessions.go. There is a
// third, and it is the one with no type system on either side of it.
//
// This package writes state strings into files that leave the repository: the
// reporter script, the hooks merged into ~/.codex/hooks.json, the [[hooks]]
// blocks appended to ~/.kimi-code/config.toml, the events merged into
// ~/.zcode/cli/config.json, and the hooks block merged into
// ~/.claude/settings.json. `internal/hooks` does not import
// `internal/session` at all — measured, zero references — so every one of those
// strings is a bare literal.
//
// Partly covered already, by accident rather than by design:
// TestTheReporterScriptActuallyReportsState in internal/httpapi posts a
// hard-coded "waiting" through the real script and waits for the state to
// change, so renaming the enum's *value* breaks that round trip. What it
// cannot see is the mapping this file checks — the script is handed a state
// directly there, so a typo in `events`, a snippet listing a state the map
// does not know, or a new enum member nothing reports, all pass.
//
// What drift looks like from the outside is the worst version of it. The server
// validates the state a hook posts (red line 6) and rejects an unknown one; the
// reporter script suppresses its own failures on purpose, because a hook that
// makes an agent wait is worse than a missed state update; and the settings page
// reports hooks as installed because it reads the agent's configuration file,
// not whether anything ever arrived. So a rename here produces: no error
// anywhere, a settings page saying it is fine, and every session quietly back on
// the heuristic. That is the same symptom as the bind-address trap in the
// runbook, from a different cause.
func TestEveryStateAHookReportsIsARealState(t *testing.T) {
	valid := map[string]bool{}
	for _, s := range session.AllStates {
		valid[string(s)] = true
	}
	// A guard that finds nothing passes. See the sweeper and the route walk.
	if len(valid) == 0 {
		t.Fatal("session.AllStates is empty, so this test is comparing nothing")
	}
	if len(events) == 0 {
		t.Fatal("the events map is empty, so this test is comparing nothing")
	}

	for event, state := range events {
		if !valid[state] {
			t.Errorf("the %s hook reports %q, which is not a state the server accepts (%v). "+
				"Nothing would say so at runtime: the server rejects it, the script swallows "+
				"the rejection, and the settings page still reports hooks as installed.",
				event, state, session.AllStates)
		}
	}

	// The snippet shown to the user and merged into their settings is a second
	// literal listing the same events, in hooks.go rather than install.go. The
	// map is what Inspect uses to decide whether hooks are installed, so a
	// snippet that installs an event the map does not know reads as "not
	// installed" forever after installing it.
	snippet := ClaudeSettings("/tmp/report.sh")
	for event, state := range events {
		if !strings.Contains(snippet, `"`+event+`"`) {
			t.Errorf("the events map knows %q and ClaudeSettings does not write it; "+
				"Inspect would look for a hook that installing never creates", event)
		}
		if !strings.Contains(snippet, state) {
			t.Errorf("ClaudeSettings never mentions %q, which the events map says %q reports",
				state, event)
		}
	}

	// Codex's hooks are a second map with its own literals, written into a
	// second file the panel does not own.
	if len(codexEvents) == 0 {
		t.Fatal("codexEvents is empty, so the Codex half compares nothing")
	}
	codex := CodexHooks("/tmp/report.sh")
	for event, state := range codexEvents {
		if !valid[state] {
			t.Errorf("the Codex %s hook reports %q, which is not a state the server accepts", event, state)
		}
		if !strings.Contains(codex, `"`+event+`"`) || !strings.Contains(codex, command("/tmp/report.sh", state)+" "+codexSource) {
			t.Errorf("the Codex snippet does not carry %s -> %s", event, state)
		}
	}

	// Kimi Code and zcode: two more tables of bare literals, written into two
	// more files the panel does not own, with the same silence if one drifts.
	if len(kimiEvents) == 0 || len(zcodeEvents) == 0 {
		t.Fatal("an agent table is empty, so this test is comparing nothing")
	}
	for _, e := range kimiEvents {
		if !valid[e.state] {
			t.Errorf("kimi's %s reports %q, not a state the server accepts", e.event, e.state)
		}
	}
	for _, e := range zcodeEvents {
		if !valid[e.state] {
			t.Errorf("zcode's %s reports %q, not a state the server accepts", e.event, e.state)
		}
	}
	// agy: one more table, written into ~/.gemini/config/hooks.json.
	if len(agyEvents) == 0 {
		t.Fatal("agyEvents is empty, so the agy half compares nothing")
	}
	agy := AgyHooks("/tmp/report.sh")
	for _, e := range agyEvents {
		if !valid[e.state] {
			t.Errorf("agy's %s reports %q, not a state the server accepts", e.event, e.state)
		}
		if !strings.Contains(agy, command("/tmp/report.sh", e.state)) {
			t.Errorf("the agy snippet does not carry %s -> %s", e.event, e.state)
		}
	}

	// opencode's literals are the one mirror that is not a Go table: they sit
	// in an embedded JavaScript file, so a rename of the enum or a typo there
	// passes every check above. Pulled back out of the plugin the only way the
	// runtime could read them -- bare words in report('...') calls.
	var reported []string
	plugin := regexp.MustCompile(`report\('([a-z]+)'\)`)
	for _, m := range plugin.FindAllStringSubmatch(string(opencodePlugin), -1) {
		reported = append(reported, m[1])
	}
	if len(reported) == 0 {
		t.Fatal("no report('...') calls found in the opencode plugin; " +
			"the pattern has stopped matching and this test compares nothing")
	}
	said := map[string]bool{}
	for _, s := range reported {
		if !valid[s] {
			t.Errorf("the opencode plugin reports %q, which is not a state the server accepts", s)
		}
		said[s] = true
	}
	// The plugin's own comment claims the three states the panel knows about;
	// an enum member it stops reporting would send opencode sessions quietly
	// back to the heuristic, which is the silence this file exists to break.
	for _, s := range session.AllStates {
		if !said[string(s)] {
			t.Errorf("the opencode plugin never reports %q, though the enum knows it", s)
		}
	}

	// pi and omp: the same kind of mirror, in another embedded file, read the
	// same way -- the first argument of every send('...').
	piSaid := map[string]bool{}
	for _, m := range regexp.MustCompile(`send\('([a-z]+)'`).FindAllStringSubmatch(string(piExtension), -1) {
		if !valid[m[1]] {
			t.Errorf("the pi extension reports %q, which is not a state the server accepts", m[1])
		}
		piSaid[m[1]] = true
	}
	if len(piSaid) == 0 {
		t.Fatal("no send('...') calls found in the pi extension; the pattern has stopped matching")
	}
	for _, s := range session.AllStates {
		if !piSaid[string(s)] {
			t.Errorf("the pi extension never reports %q, though the enum knows it", s)
		}
	}
}

// The other direction: a snippet entry the events map does not know.
//
// There are two producers of one mapping. `ClaudeSettings` composes four
// hardcoded `entry(...)` calls for the settings page to show, and
// `InstallClaude` ignores it entirely and iterates the `events` map through
// `mergeEvent`. Nothing compared them -- `TestInstallIsIdempotent` asserts four
// events, but reads `events` on both sides, so it agrees with itself.
//
// A disagreement means the page shows one thing and the button writes another,
// against the one promise the install flow makes: you see the exact JSON that
// will be merged before you agree to it. The forward direction is covered above;
// this is the reverse, which is the one that lets the page advertise a hook
// nothing installs.
func TestTheSnippetPromisesNothingTheInstallerWillNotWrite(t *testing.T) {
	const script = "/tmp/report.sh"
	snippet := ClaudeSettings(script)

	// Every `"Event": [` in the snippet, which is the shape entry() produces.
	re := regexp.MustCompile(`"([A-Za-z]+)": \[`)
	found := map[string]bool{}
	for _, m := range re.FindAllStringSubmatch(snippet, -1) {
		if m[1] == "hooks" {
			continue
		}
		found[m[1]] = true
	}
	if len(found) == 0 {
		t.Fatalf("no events parsed out of the snippet; the pattern has stopped matching and "+
			"this test is checking nothing:\n%s", snippet)
	}

	for event := range found {
		state, ok := events[event]
		if !ok {
			t.Errorf("the settings page advertises a %q hook and the events map has no such "+
				"event, so pressing install writes nothing for it", event)
			continue
		}
		// And the state it shows has to be the state that would be written.
		want := script + " " + state
		if !strings.Contains(snippet, `"command": "`+want+`"`) {
			t.Errorf("the snippet's %q entry does not carry %q; the page would show one state "+
				"and the installer write another", event, want)
		}
	}
	if len(found) != len(events) {
		t.Errorf("the snippet shows %d events and the map has %d", len(found), len(events))
	}
}

// A data directory with a space in it, which is the case shellWord exists for.
//
// TestTheSnippetPromisesNothingTheInstallerWillNotWrite builds its own
// expectation as `script + " " + state`, so it agreed with a snippet that
// interpolated the raw path and could not see this: ClaudeSettings had its own
// fmt.Sprintf while the installer went through command(). The page showed an
// unquoted command and pressing install wrote a quoted one — two different
// commands, and the snippet's whole job is the promise that they are the same.
//
// ~/Library/Application Support is the ordinary macOS data directory, so this
// is not an exotic path.
func TestTheSnippetQuotesThePathTheInstallerQuotes(t *testing.T) {
	const script = "/Users/jo/Library/Application Support/vibepanel/report.sh"
	snippet := ClaudeSettings(script)

	if strings.Contains(snippet, `"command": "`+script+` `) {
		t.Errorf("the snippet shows the path unquoted, so what the page displays is not what "+
			"the installer merges:\n%s", snippet)
	}
	for event, state := range events {
		want := `"command": "` + command(script, state) + `"`
		if !strings.Contains(snippet, want) {
			t.Errorf("the %q entry does not carry %s; the page and the installer disagree "+
				"about the command", event, want)
		}
	}
}
