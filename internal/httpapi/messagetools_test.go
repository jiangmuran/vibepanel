package httpapi

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// TestTheSettingsPageWritesTheMessageToolsAndTakesThemBack: Codex's block
// goes into config.toml and out again, Claude's pair is denied and only
// what the panel added is allowed again, and a vibepanel server somebody
// else wrote is a 409 that changes nothing.
func TestTheSettingsPageWritesTheMessageToolsAndTakesThemBack(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	ts, _ := newTestServer(t)
	view := func(code int, body []byte) messageToolsView {
		t.Helper()
		if code != http.StatusOK {
			t.Fatalf("%d %s", code, body)
		}
		var v messageToolsView
		if err := json.Unmarshal(body, &v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	v := view(doJSON(t, ts, http.MethodGet, "/api/settings/message-tools", ""))
	if v.CodexMCP.Installed || len(v.ClaudeDenied) != 0 {
		t.Fatalf("before anything: %+v", v)
	}
	v = view(doJSON(t, ts, http.MethodPost, "/api/settings/message-tools", `{"item":"codex-mcp","on":true}`))
	b, _ := os.ReadFile(filepath.Join(home, ".codex", "config.toml"))
	if !v.CodexMCP.Installed || !strings.Contains(string(b), `args = ["me", "mcp"]`) {
		t.Fatalf("after install: %+v\n%s", v, b)
	}
	view(doJSON(t, ts, http.MethodPost, "/api/settings/message-tools", `{"item":"codex-mcp","on":false}`))
	if b, _ := os.ReadFile(filepath.Join(home, ".codex", "config.toml")); strings.Contains(string(b), "mcp_servers") {
		t.Fatalf("after removing: %s", b)
	}

	claude := filepath.Join(home, ".claude", "settings.json")
	if err := os.MkdirAll(filepath.Dir(claude), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(claude, []byte(`{"permissions":{"deny":["ListAgents"]}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	v = view(doJSON(t, ts, http.MethodPost, "/api/settings/message-tools", `{"item":"claude-own-tools","on":true}`))
	if len(v.ClaudeDenied) != 2 || !slices.Equal(v.ClaudeByPanel, []string{"SendMessage"}) {
		t.Fatalf("after deny: %+v", v)
	}
	v = view(doJSON(t, ts, http.MethodPost, "/api/settings/message-tools", `{"item":"claude-own-tools","on":false}`))
	if !slices.Equal(v.ClaudeDenied, []string{"ListAgents"}) || len(v.ClaudeByPanel) != 0 {
		t.Fatalf("after allow, the person's own deny must stay: %+v", v)
	}

	foreign := "[mcp_servers.vibepanel]\ncommand = \"mine\"\n"
	if err := os.WriteFile(filepath.Join(home, ".codex", "config.toml"), []byte(foreign), 0o600); err != nil {
		t.Fatal(err)
	}
	if code, body := doJSON(t, ts, http.MethodPost, "/api/settings/message-tools", `{"item":"codex-mcp","on":true}`); code != http.StatusConflict {
		t.Fatalf("beside a foreign server: %d %s", code, body)
	}
	if b, _ := os.ReadFile(filepath.Join(home, ".codex", "config.toml")); string(b) != foreign {
		t.Fatalf("the refused file changed: %s", b)
	}
	if code, _ := doJSON(t, ts, http.MethodPost, "/api/settings/message-tools", `{"item":"all","on":true}`); code != http.StatusBadRequest {
		t.Fatalf("an unknown item: %d", code)
	}
}
