package hooks

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// Each agent's own directory: pi's from its docs, omp's from its loader.
// Getting one wrong installs a file nothing loads and reports success.
func TestThePiExtensionGoesWhereEachAgentLooks(t *testing.T) {
	home := opencodeHome(t)
	t.Setenv("PI_CODING_AGENT_DIR", "")
	for agent, want := range map[string]string{
		"pi":  filepath.Join(home, ".pi", "agent", "extensions", "vibepanel.ts"),
		"omp": filepath.Join(home, ".omp", "agent", "extensions", "vibepanel.ts"),
	} {
		got, err := PiExtensionPath(agent)
		if err != nil || got != want {
			t.Errorf("%s: path = %q, %v; want %q", agent, got, err, want)
		}
	}
	if _, err := PiExtensionPath("claude"); err == nil {
		t.Error("a path was offered for an agent that does not load pi extensions")
	}
}

// Both agents read PI_CODING_AGENT_DIR: omp kept pi's variable.
func TestThePiExtensionFollowsTheAgentDirectoryVariable(t *testing.T) {
	opencodeHome(t)
	dir := t.TempDir()
	t.Setenv("PI_CODING_AGENT_DIR", dir)
	for _, agent := range PiFamily {
		got, _ := PiExtensionPath(agent)
		if want := filepath.Join(dir, "extensions", "vibepanel.ts"); got != want {
			t.Errorf("%s: path = %q, want %q", agent, got, want)
		}
	}
}

func TestInstallingAndRemovingThePiExtension(t *testing.T) {
	opencodeHome(t)
	t.Setenv("PI_CODING_AGENT_DIR", "")
	for _, agent := range PiFamily {
		if PiExtensionInstalled(agent) {
			t.Fatalf("%s: installed before anything was written", agent)
		}
		if err := InstallPiExtension(agent); err != nil {
			t.Fatalf("%s: install: %v", agent, err)
		}
		if !PiExtensionInstalled(agent) {
			t.Errorf("%s: not installed right after installing", agent)
		}
		path, _ := PiExtensionPath(agent)
		// The extensions directory loads every *.ts in it: the temporary file
		// the install renames from must not be left behind.
		entries, _ := os.ReadDir(filepath.Dir(path))
		if len(entries) != 1 {
			t.Errorf("%s: the extensions directory holds %d files, want only ours", agent, len(entries))
		}
		// A stale reporter from an older build is not "installed".
		if err := os.WriteFile(path, []byte(piMarker+"\n// an older reporter\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if PiExtensionInstalled(agent) {
			t.Errorf("%s: an older file reads as installed", agent)
		}
		if err := InstallPiExtension(agent); err != nil || !PiExtensionInstalled(agent) {
			t.Errorf("%s: install over an older file: %v", agent, err)
		}
		if err := UninstallPiExtension(agent); err != nil {
			t.Fatalf("%s: uninstall: %v", agent, err)
		}
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Errorf("%s: the file is still there after uninstall", agent)
		}
		// Twice is not an error.
		if err := UninstallPiExtension(agent); err != nil {
			t.Errorf("%s: second uninstall: %v", agent, err)
		}
	}
}

// Somebody else's extension in the same directory survives both directions.
func TestThePiExtensionLeavesOtherExtensionsAlone(t *testing.T) {
	opencodeHome(t)
	t.Setenv("PI_CODING_AGENT_DIR", "")
	path, _ := PiExtensionPath("pi")
	other := filepath.Join(filepath.Dir(path), "theirs.ts")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(other, []byte("export default () => {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := InstallPiExtension("pi"); err != nil {
		t.Fatal(err)
	}
	if err := UninstallPiExtension("pi"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(other); err != nil {
		t.Errorf("another extension was taken: %v", err)
	}
}

// What each event reports, read out of the extension the way the runtime
// would run it: the first send(...) in the event's handler. Every pairing was
// measured on pi 1.0.0 and omp 19.4.1. The states test only asks that each
// state is said somewhere; this asks that each is said where it belongs.
func TestThePiExtensionReportsEachEventAsMeasured(t *testing.T) {
	src := string(piExtension)
	for event, want := range map[string]string{
		"agent_start":          "working",
		"tool_execution_start": "waiting", // omp's ask
		"ui_prompt_start":      "waiting", // pi's extension dialogs
	} {
		m := regexp.MustCompile(`on\('` + event + `'[\s\S]*?send\('([a-z]+)'`).FindStringSubmatch(src)
		if m == nil || m[1] != want {
			t.Errorf("%s reports %v, want %q", event, m, want)
		}
	}
	// The ends of a run go through done(), and done() says done.
	for _, event := range []string{"agent_end", "agent_settled"} {
		if !regexp.MustCompile(`on\('` + event + `'[\s\S]*?\bdone\b`).MatchString(src) {
			t.Errorf("%s does not end in done()", event)
		}
	}
	if m := regexp.MustCompile(`const done = \(\) => \{[\s\S]*?send\('([a-z]+)'`).FindStringSubmatch(src); m == nil || m[1] != "done" {
		t.Errorf("done() sends %v", m)
	}
	// And outside a panel session it registers nothing.
	if !regexp.MustCompile(`if \(!sessionID \|\| !token \|\| !base\) return`).MatchString(src) {
		t.Error("the extension no longer returns early outside a panel session")
	}
}

// A vibepanel.ts of somebody's own is neither overwritten nor removed.
func TestAVibepanelTsThatIsNotOursIsLeftAlone(t *testing.T) {
	opencodeHome(t)
	t.Setenv("PI_CODING_AGENT_DIR", "")
	path, _ := PiExtensionPath("omp")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	theirs := []byte("// my own vibepanel helper\nexport default () => {}\n")
	if err := os.WriteFile(path, theirs, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := InstallPiExtension("omp"); err == nil {
		t.Error("install over somebody's own file succeeded")
	}
	if err := UninstallPiExtension("omp"); err == nil {
		t.Error("uninstall of somebody's own file succeeded")
	}
	if have, _ := os.ReadFile(path); string(have) != string(theirs) {
		t.Errorf("their file is now %q", have)
	}
	if !strings.HasPrefix(string(piExtension), piMarker) {
		t.Error("the extension does not begin with the marker uninstall looks for")
	}
}
