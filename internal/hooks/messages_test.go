package hooks

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// TestCodexMCPBlockGoesInAndComesOut: the block is appended after whatever
// table the file ended in, rewritten in place for a moved binary, refused
// beside a vibepanel server somebody else configured, and taken out leaving
// the file as it was.
func TestCodexMCPBlockGoesInAndComesOut(t *testing.T) {
	home := t.TempDir()
	t.Setenv("CODEX_HOME", home)
	path := filepath.Join(home, "config.toml")
	orig := "model = \"gpt\"\n\n[hooks.state.\"x\"]\ntrusted_hash = \"abc\"\n"
	if err := os.WriteFile(path, []byte(orig), 0o640); err != nil {
		t.Fatal(err)
	}
	st, err := InstallCodexMCP("/opt/vp/vibepanel")
	if err != nil || !st.Installed || st.Stale || st.Foreign {
		t.Fatalf("install: %+v %v", st, err)
	}
	b, _ := os.ReadFile(path)
	if !strings.HasPrefix(string(b), orig) || !strings.Contains(string(b), CodexMCPBlock("/opt/vp/vibepanel")) {
		t.Fatalf("the file after install:\n%s", b)
	}
	if info, _ := os.Stat(path); info.Mode().Perm() != 0o640 {
		t.Errorf("the mode became %v", info.Mode().Perm())
	}
	if st := InspectCodexMCP("/usr/local/bin/vibepanel"); !st.Stale {
		t.Errorf("another binary's block is not stale: %+v", st)
	}
	if _, err := InstallCodexMCP("/usr/local/bin/vibepanel"); err != nil {
		t.Fatal(err)
	}
	b, _ = os.ReadFile(path)
	if strings.Count(string(b), "[mcp_servers.vibepanel]") != 1 || !strings.Contains(string(b), `"/usr/local/bin/vibepanel"`) {
		t.Fatalf("a moved binary was not rewritten in place:\n%s", b)
	}
	if _, err := UninstallCodexMCP("/usr/local/bin/vibepanel"); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(path); string(b) != orig {
		t.Fatalf("uninstall left\n%q\nwant\n%q", b, orig)
	}

	for _, foreign := range []string{"[mcp_servers.vibepanel]\ncommand = \"x\"\n", "mcp_servers.vibepanel.command = \"x\"\n", "[mcp_servers.\"vibepanel\"]\n"} {
		if err := os.WriteFile(path, []byte(foreign), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := InstallCodexMCP("/opt/vp/vibepanel"); !errors.Is(err, ErrForeign) {
			t.Errorf("%q: installed beside it (%v)", foreign, err)
		}
		if b, _ := os.ReadFile(path); string(b) != foreign {
			t.Errorf("%q: the refused file changed to %q", foreign, b)
		}
	}
	// No file at all is a file with the block in it.
	os.Remove(path)
	if st, err := InstallCodexMCP("/opt/vp/vibepanel"); err != nil || !st.Installed {
		t.Fatalf("into no file: %+v %v", st, err)
	}
}

// TestClaudeOwnToolsComeBackAsThePersonLeftThem: the panel denies what is
// not denied yet and takes back only what it added.
func TestClaudeOwnToolsComeBackAsThePersonLeftThem(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	path := filepath.Join(home, ".claude", "settings.json")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	orig := `{"permissions":{"deny":["Bash(rm:*)","ListAgents"]},"theme":"dark"}`
	if err := os.WriteFile(path, []byte(orig), 0o600); err != nil {
		t.Fatal(err)
	}
	added, err := DenyClaudeOwnTools()
	if err != nil || !slices.Equal(added, []string{"SendMessage"}) {
		t.Fatalf("added %v, %v", added, err)
	}
	if d, _ := ClaudeOwnToolsDenied(); !slices.Equal(d, ClaudeOwnTools) {
		t.Fatalf("denied after: %v", d)
	}
	if again, _ := DenyClaudeOwnTools(); len(again) != 0 {
		t.Errorf("a second deny added %v", again)
	}
	if err := AllowClaudeOwnTools(added); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(path)
	var doc struct {
		Permissions struct {
			Deny []string `json:"deny"`
		} `json:"permissions"`
		Theme string `json:"theme"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(doc.Permissions.Deny, []string{"Bash(rm:*)", "ListAgents"}) || doc.Theme != "dark" {
		t.Fatalf("after taking it back: %s", b)
	}
	// An allow of a name the panel did not add, or of a tool that is not one
	// of the two, removes nothing.
	if err := AllowClaudeOwnTools([]string{"Bash(rm:*)"}); err != nil {
		t.Fatal(err)
	}
	if d, _ := ClaudeOwnToolsDenied(); !slices.Equal(d, []string{"ListAgents"}) {
		t.Fatalf("a deny the person wrote went: %v", d)
	}
	// No settings file: nothing denied, and a deny makes one.
	os.Remove(path)
	if d, err := ClaudeOwnToolsDenied(); err != nil || len(d) != 0 {
		t.Fatalf("no file: %v %v", d, err)
	}
	if added, err := DenyClaudeOwnTools(); err != nil || len(added) != 2 {
		t.Fatalf("into no file: %v %v", added, err)
	}
}
