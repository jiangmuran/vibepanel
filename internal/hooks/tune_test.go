package hooks

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// read is the file as a map, or a fatal.
func read(t *testing.T, path string) map[string]any {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	var d map[string]any
	if err := json.Unmarshal(b, &d); err != nil {
		t.Fatalf("%s is not JSON: %v", path, err)
	}
	return d
}

func settingsIn(home string) string {
	return filepath.Join(home, ".claude", "settings.json")
}

// A machine with no ~/.claude at all, which is every fresh install.
func TestTuneCreatesTheFileWhenThereIsNone(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)

	st, err := InspectTune()
	if err != nil {
		t.Fatalf("InspectTune: %v", err)
	}
	if st.Exists {
		t.Error("reported an existing file in an empty home")
	}
	if st.Changes != len(Tweaks()) {
		t.Errorf("Changes = %d, want all %d", st.Changes, len(Tweaks()))
	}
	if _, err := os.Stat(settingsIn(home)); !os.IsNotExist(err) {
		t.Fatal("InspectTune wrote something; it must not touch the disk")
	}

	if _, err := ApplyTune(); err != nil {
		t.Fatalf("ApplyTune: %v", err)
	}
	doc := read(t, settingsIn(home))
	if doc["autoUploadSessions"] != false {
		t.Errorf("autoUploadSessions = %v", doc["autoUploadSessions"])
	}
	env, _ := doc["env"].(map[string]any)
	if env["CLAUDE_CODE_ATTRIBUTION_HEADER"] != "0" {
		t.Errorf("env = %v", doc["env"])
	}
}

// The file belongs to somebody else and mostly holds their things.
//
// This is the whole risk of the feature. A merge that drops a key, flattens
// `hooks`, or rewrites `env` wholesale would take out the panel's own state
// reporting along with whatever else was in there, and the installer runs this
// unattended on a machine the user has been using for months.
func TestTuneLeavesEverythingElseAlone(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	before := `{
  "model": "opus",
  "outputStyle": "Explanatory",
  "env": {"SOMETHING_ELSE": "keep me"},
  "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "/x/report.sh done"}]}]}
}`
	path := settingsIn(home)
	if err := os.WriteFile(path, []byte(before), 0o640); err != nil {
		t.Fatal(err)
	}
	// See TestInstallKeepsTheFileMode: WriteFile's mode is masked by umask, so
	// the fixture needs the chmod to have the mode it then asserts survives.
	if err := os.Chmod(path, 0o640); err != nil {
		t.Fatal(err)
	}

	if _, err := ApplyTune(); err != nil {
		t.Fatalf("ApplyTune: %v", err)
	}
	doc := read(t, path)

	// Not theme, which was the example here until it joined the list.
	if doc["model"] != "opus" || doc["outputStyle"] != "Explanatory" {
		t.Errorf("unrelated keys changed: model=%v outputStyle=%v", doc["model"], doc["outputStyle"])
	}
	env, _ := doc["env"].(map[string]any)
	if env["SOMETHING_ELSE"] != "keep me" {
		t.Errorf("env was replaced rather than merged: %v", doc["env"])
	}
	if env["CLAUDE_CODE_ATTRIBUTION_HEADER"] != "0" {
		t.Errorf("the tweak did not land in env: %v", doc["env"])
	}
	if _, ok := doc["hooks"]; !ok {
		t.Error("hooks is gone; state reporting would stop with no error anywhere")
	}

	// The mode the user's file had, not one we prefer. Tightening somebody's
	// dotfile silently is the same surprise as rewriting it.
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o640 {
		t.Errorf("mode = %o, want 640", info.Mode().Perm())
	}

	// And a copy of what was there before.
	found := false
	entries, _ := os.ReadDir(filepath.Join(home, ".claude"))
	for _, e := range entries {
		if strings.Contains(e.Name(), "backup") {
			b, _ := os.ReadFile(filepath.Join(home, ".claude", e.Name()))
			if string(b) != before {
				t.Errorf("the backup is not what was there:\n%s", b)
			}
			found = true
		}
	}
	if !found {
		t.Error("no backup was written")
	}
}

// Running it twice writes once.
func TestTuneIsIdempotent(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	if _, err := ApplyTune(); err != nil {
		t.Fatalf("first: %v", err)
	}
	first, err := os.ReadFile(settingsIn(home))
	if err != nil {
		t.Fatal(err)
	}

	st, err := ApplyTune()
	if err != nil {
		t.Fatalf("second: %v", err)
	}
	if st.Changes != 0 {
		t.Errorf("the second run wanted to change %d things", st.Changes)
	}
	second, err := os.ReadFile(settingsIn(home))
	if err != nil {
		t.Fatal(err)
	}
	if string(first) != string(second) {
		t.Error("the second run rewrote the file")
	}
}

// Invalid JSON stops everything.
//
// The merge starts from what was parsed, so a file that will not parse would
// be replaced by seven keys and nothing else -- silently destroying a
// configuration whose only problem was a trailing comma.
func TestTuneRefusesAFileItCannotParse(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	broken := "{\"model\": \"opus\",}\n"
	path := settingsIn(home)
	if err := os.WriteFile(path, []byte(broken), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := InspectTune(); err == nil {
		t.Error("InspectTune accepted a file that is not JSON")
	}
	if _, err := ApplyTune(); err == nil {
		t.Error("ApplyTune accepted a file that is not JSON")
	}
	b, _ := os.ReadFile(path)
	if string(b) != broken {
		t.Errorf("the unparseable file was written to anyway:\n%s", b)
	}
}

// A scalar where an object has to go is refused, not replaced.
func TestTuneWillNotOverwriteAScalarWithAnObject(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	path := settingsIn(home)
	if err := os.WriteFile(path, []byte(`{"env": "not an object"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ApplyTune(); err == nil {
		t.Fatal("replaced a string with an object without saying anything")
	}
	doc := read(t, path)
	if doc["env"] != "not an object" {
		t.Errorf("env = %v; the file was changed after the refusal", doc["env"])
	}
}

// Every tweak names a key that the installed Claude Code actually reads.
//
// Not a guess about behaviour -- that cannot be tested here -- but the thing
// that makes this feature worth having at all: a plausible key that does
// nothing is worse than no feature, because the summary reports it as applied
// and the person believes it.
//
// Two of these (autoUploadSessions, env.CLAUDE_CODE_ATTRIBUTION_HEADER) are
// absent from json.schemastore.org's copy of the settings schema and present
// in the binary, so this list was checked against the binary rather than the
// schema. Skipped when there is no claude on PATH, which is most CI.
func TestEveryTweakIsAKeyClaudeCodeKnows(t *testing.T) {
	bin, err := exeOnPath("claude")
	if err != nil {
		t.Skip("no claude on PATH")
	}
	blob, err := os.ReadFile(bin)
	if err != nil {
		t.Skipf("cannot read %s: %v", bin, err)
	}
	hay := string(blob)
	for _, tw := range Tweaks() {
		// The leaf, which is the name the CLI reads. `attribution` and `env`
		// are containers and their own names prove nothing about the key
		// inside them.
		leaf := tw.Path[len(tw.Path)-1]
		if !strings.Contains(hay, leaf) {
			t.Errorf("%s: %q does not appear in %s", keyOf(tw.Path), leaf, bin)
		}
	}
}

func exeOnPath(name string) (string, error) {
	p, err := exec.LookPath(name)
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(p)
}

// Both languages, or neither.
//
// deploy/install.sh's string table has this rule and scripts/install-check.sh
// enforces it there; these sentences are read in exactly the same place, by
// somebody deciding whether to say yes, and they live here instead only because
// they describe a specific key and would drift if they lived apart from it. A
// tweak added with the English side filled in prints a Chinese screen with one
// English line in the middle of it, and nothing else would say so.
func TestEveryTweakSpeaksBothLanguages(t *testing.T) {
	for _, tw := range Tweaks() {
		key := keyOf(tw.Path)
		if strings.TrimSpace(tw.What) == "" {
			t.Errorf("%s: no English description", key)
		}
		if strings.TrimSpace(tw.WhatZH) == "" {
			t.Errorf("%s: no Chinese description", key)
		}
		if tw.Say("zh") == tw.Say("en") && tw.WhatZH != "" {
			t.Errorf("%s: both languages are the same string", key)
		}
		// A description that is only the key again says nothing that the key
		// did not already say.
		if strings.EqualFold(strings.TrimSpace(tw.What), key) {
			t.Errorf("%s: the description just repeats the key", key)
		}
	}
}

// writeDoc puts a settings.json in place, for the upgrade tests.
func writeDoc(t *testing.T, home string, doc map[string]any) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(settingsIn(home)), 0o700); err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(doc)
	if err := os.WriteFile(settingsIn(home), b, 0o600); err != nil {
		t.Fatal(err)
	}
}

// tunedBefore is a file somebody said yes to before theme was on the list,
// with their own dark theme in it.
func tunedBefore(t *testing.T, home string) {
	t.Helper()
	doc := map[string]any{"theme": "dark", "model": "opus"}
	for _, tw := range Tweaks() {
		if !tw.Late {
			if err := place(doc, tw.Path, tw.Want); err != nil {
				t.Fatal(err)
			}
		}
	}
	writeDoc(t, home, doc)
}

// Somebody who said yes to the list gets the key added since, once, and a
// change they make back afterwards is theirs.
func TestAnUpdateGivesANewKeyToSomebodyWhoSaidYes(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	tunedBefore(t, home)
	marker := filepath.Join(t.TempDir(), "offered.json")

	wrote, err := UpgradeTune(marker)
	if err != nil {
		t.Fatalf("UpgradeTune: %v", err)
	}
	doc := read(t, settingsIn(home))
	if doc["theme"] != "auto" || len(wrote) != 1 || wrote[0] != "theme" {
		t.Fatalf("theme = %v, wrote %v; want auto, [theme]", doc["theme"], wrote)
	}
	if doc["model"] != "opus" {
		t.Errorf("model = %v: a key the panel does not own was lost", doc["model"])
	}

	// They set it back. The next start leaves it.
	doc["theme"] = "dark"
	writeDoc(t, home, doc)
	if wrote, err := UpgradeTune(marker); err != nil || len(wrote) != 0 {
		t.Fatalf("second start wrote %v (err %v)", wrote, err)
	}
	if got := read(t, settingsIn(home))["theme"]; got != "dark" {
		t.Errorf("theme = %v: the person's own answer was overwritten", got)
	}
}

// Somebody who never said yes -- no file, or a file without the rest of the
// list -- gets nothing, and is not asked again on the next start.
func TestAnUpdateWritesNothingForSomebodyWhoDidNotSayYes(t *testing.T) {
	for name, setup := range map[string]func(t *testing.T, home string){
		"no file":   func(*testing.T, string) {},
		"their own": func(t *testing.T, home string) { writeDoc(t, home, map[string]any{"theme": "dark"}) },
		"half the list": func(t *testing.T, home string) {
			writeDoc(t, home, map[string]any{"theme": "dark", "autoUploadSessions": false})
		},
	} {
		t.Run(name, func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			setup(t, home)
			before, _ := os.ReadFile(settingsIn(home))
			marker := filepath.Join(t.TempDir(), "offered.json")

			if wrote, err := UpgradeTune(marker); err != nil || len(wrote) != 0 {
				t.Fatalf("wrote %v (err %v) without consent", wrote, err)
			}
			after, _ := os.ReadFile(settingsIn(home))
			if string(before) != string(after) {
				t.Errorf("the file changed:\n%s\n->\n%s", before, after)
			}
			if _, err := os.Stat(marker); err != nil {
				t.Errorf("the key was not recorded as offered: %v", err)
			}
		})
	}
}

// A copy of the file as it was is left beside it, as every other write here
// does, and a file that is not JSON is left alone and asked about again.
func TestAnUpdateBacksUpAndRefusesWhatItCannotRead(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	tunedBefore(t, home)
	before, _ := os.ReadFile(settingsIn(home))
	marker := filepath.Join(t.TempDir(), "offered.json")
	if _, err := UpgradeTune(marker); err != nil {
		t.Fatal(err)
	}
	copies, _ := filepath.Glob(settingsIn(home) + ".*")
	found := false
	for _, c := range copies {
		if b, _ := os.ReadFile(c); string(b) == string(before) {
			found = true
		}
	}
	if !found {
		t.Errorf("no copy of the file as it was beside it (have %v)", copies)
	}

	home = t.TempDir()
	t.Setenv("HOME", home)
	if err := os.MkdirAll(filepath.Dir(settingsIn(home)), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(settingsIn(home), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	marker = filepath.Join(t.TempDir(), "offered.json")
	if _, err := UpgradeTune(marker); err == nil {
		t.Error("a file that is not JSON was not reported")
	}
	if b, _ := os.ReadFile(settingsIn(home)); string(b) != "{not json" {
		t.Errorf("a file that is not JSON was rewritten: %q", b)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Error("recorded as offered while the file could not be read; it would never be asked again")
	}
}

// Through a symlink: refused, the target untouched, and said once rather
// than on every start.
func TestAnUpdateDoesNotWriteThroughASymlink(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	tunedBefore(t, home)
	real := filepath.Join(t.TempDir(), "dotfiles-settings.json")
	if err := os.Rename(settingsIn(home), real); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, settingsIn(home)); err != nil {
		t.Fatal(err)
	}
	before, _ := os.ReadFile(real)
	marker := filepath.Join(t.TempDir(), "offered.json")

	if wrote, err := UpgradeTune(marker); err == nil || len(wrote) != 0 {
		t.Fatalf("wrote %v through a symlink (err %v)", wrote, err)
	}
	if after, _ := os.ReadFile(real); string(after) != string(before) {
		t.Error("the file behind the symlink changed")
	}
	// What writing through it actually does: the rename replaces the link
	// with a file, and the dotfiles repository silently stops being used.
	if info, err := os.Lstat(settingsIn(home)); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Error("the symlink was replaced by a file")
	}
	if _, err := UpgradeTune(marker); err != nil {
		t.Errorf("refused again on the next start: %v", err)
	}
}
