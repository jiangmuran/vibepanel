package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jiangmuran/vibepanel/internal/agentkit"
	"github.com/jiangmuran/vibepanel/internal/session"
	"github.com/jiangmuran/vibepanel/internal/store"
)

func agentHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	t.Setenv("XDG_CONFIG_HOME", "")
	for _, v := range []string{"PI_CODING_AGENT_DIR", "OMP_CODING_AGENT_DIR", "KIMI_CODE_HOME", "ZCODE_HOME"} {
		t.Setenv(v, "")
	}
	return home
}

func itemOf(t *testing.T, v agentView, kind agentkit.Kind) agentItem {
	t.Helper()
	for _, i := range v.Items {
		if i.Kind == kind {
			return i
		}
	}
	t.Fatalf("%s has no %s: %+v", v.ID, kind, v.Items)
	return agentItem{}
}

// TestTheAgentsPageWritesEachThingAndTakesItBack: one route for every
// integration, on and off, through the files, with the person's own
// entries kept and a foreign one refused unchanged.
func TestTheAgentsPageWritesEachThingAndTakesItBack(t *testing.T) {
	home := agentHome(t)
	ts, _ := newTestServer(t)
	set := func(agent, kind, body string) agentView {
		t.Helper()
		code, b := doJSON(t, ts, http.MethodPost, "/api/settings/agents/"+agent+"/"+kind, body)
		if code != http.StatusOK {
			t.Fatalf("%s/%s %s: %d %s", agent, kind, body, code, b)
		}
		var v agentView
		if err := json.Unmarshal(b, &v); err != nil {
			t.Fatal(err)
		}
		return v
	}

	code, b := doJSON(t, ts, http.MethodGet, "/api/settings/agents", "")
	var all agentsResponse
	if code != http.StatusOK || json.Unmarshal(b, &all) != nil || len(all.Agents) != len(agentkit.Agents) {
		t.Fatalf("list: %d %s", code, b)
	}
	if strings.Contains(string(b), "null") {
		t.Errorf("a null where the page expects a value: %s", b)
	}
	if all.Script == "" || all.Binary == "" {
		t.Errorf("the paths a stale entry is stale against are missing: %+v", all)
	}

	v := set("codex", "mcp", `{"on":true}`)
	cfg, _ := os.ReadFile(filepath.Join(home, ".codex", "config.toml"))
	if itemOf(t, v, agentkit.KindMCP).State != agentkit.On || !strings.Contains(string(cfg), `args = ["me", "mcp"]`) {
		t.Fatalf("codex mcp on: %+v\n%s", v, cfg)
	}
	v = set("codex", "mcp", `{"on":false}`)
	if cfg, _ := os.ReadFile(filepath.Join(home, ".codex", "config.toml")); strings.Contains(string(cfg), "mcp_servers") {
		t.Fatalf("codex mcp off: %s", cfg)
	}

	claude := filepath.Join(home, ".claude", "settings.json")
	if err := os.MkdirAll(filepath.Dir(claude), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(claude, []byte(`{"permissions":{"deny":["ListAgents"]}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if itemOf(t, set("claude", "deny", `{"on":true}`), agentkit.KindDeny).State != agentkit.On {
		t.Fatal("claude deny on")
	}
	set("claude", "deny", `{"on":false}`)
	if b, _ := os.ReadFile(claude); !strings.Contains(string(b), "ListAgents") || strings.Contains(string(b), "SendMessage") {
		t.Fatalf("the person's own deny must stay and only the panel's go: %s", b)
	}

	v = set("claude", "state", `{"on":true}`)
	if itemOf(t, v, agentkit.KindState).State != agentkit.On || itemOf(t, v, agentkit.KindTalk).State != agentkit.On {
		t.Fatalf("claude state on: %+v", v.Items)
	}
	set("claude", "state", `{"on":false}`)

	// A foreign MCP server by that name: refused, not merged, not changed.
	foreign := "[mcp_servers.vibepanel]\ncommand = \"mine\"\n"
	if err := os.WriteFile(filepath.Join(home, ".codex", "config.toml"), []byte(foreign), 0o600); err != nil {
		t.Fatal(err)
	}
	if code, body := doJSON(t, ts, http.MethodPost, "/api/settings/agents/codex/mcp", `{"on":true}`); code != http.StatusConflict {
		t.Fatalf("beside a foreign server: %d %s", code, body)
	}
	if b, _ := os.ReadFile(filepath.Join(home, ".codex", "config.toml")); string(b) != foreign {
		t.Fatalf("the refused file changed: %s", b)
	}
	code, b = doJSON(t, ts, http.MethodGet, "/api/settings/agents", "")
	if json.Unmarshal(b, &all) != nil {
		t.Fatalf("%d %s", code, b)
	}
	for _, a := range all.Agents {
		if a.ID == "codex" {
			if i := itemOf(t, a, agentkit.KindMCP); i.State != agentkit.Foreign || i.Note == "" || i.NoteZH == "" {
				t.Fatalf("a foreign entry is listed as %+v", i)
			}
		}
	}

	// Tuned settings go on and do not come off: the old values are in the
	// backup, not anywhere the panel could put back by itself.
	if code, _ := doJSON(t, ts, http.MethodPost, "/api/settings/agents/claude/tune", `{"on":false}`); code != http.StatusConflict {
		t.Fatalf("a one-way integration taken back: %d", code)
	}
	// Talk has no switch of its own.
	if code, _ := doJSON(t, ts, http.MethodPost, "/api/settings/agents/claude/talk", `{"on":true}`); code != http.StatusConflict {
		t.Fatalf("talk switched by itself: %d", code)
	}
	for _, p := range []string{"/api/settings/agents/claude/all", "/api/settings/agents/nobody/state", "/api/settings/agents/codex/skill/../mcp"} {
		if code, _ := doJSON(t, ts, http.MethodPost, p, `{"on":true}`); code != http.StatusNotFound {
			t.Errorf("%s: %d", p, code)
		}
	}

	// The preview is what would be written.
	code, b = doJSON(t, ts, http.MethodGet, "/api/settings/agents/codex/state", "")
	if code != http.StatusOK || !strings.Contains(string(b), "vibepanel-report.sh") {
		t.Fatalf("preview: %d %s", code, b)
	}
}

// TestTheAgentsPageCountsWhatActuallyReported: the files say installed;
// only a hook that arrived says it works. The page's per-agent count is
// running sessions of that agent and how many of them a hook reached.
func TestTheAgentsPageCountsWhatActuallyReported(t *testing.T) {
	agentHome(t)
	ts, srv := newTestServer(t)
	ctx := context.Background()
	project := postJSON[store.Project](t, ts, "/api/projects", `{"path":"`+t.TempDir()+`","name":"p"}`)
	var ids []string
	for range 2 {
		s := postJSON[store.Session](t, ts, "/api/sessions", `{"projectId":"`+project.ID+`","command":["sleep","60"]}`)
		if err := srv.DB.UpdateSessionRuntime(ctx, s.ID, s.CWD, "codex"); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, s.ID)
	}
	srv.Detector.Hook(ids[0], session.HookReport{State: session.StateWorking}, time.Now())

	code, b := doJSON(t, ts, http.MethodGet, "/api/settings/agents", "")
	var all agentsResponse
	if code != http.StatusOK || json.Unmarshal(b, &all) != nil {
		t.Fatalf("%d %s", code, b)
	}
	count := func() agentView {
		t.Helper()
		code, b := doJSON(t, ts, http.MethodGet, "/api/settings/agents", "")
		var all agentsResponse
		if code != http.StatusOK || json.Unmarshal(b, &all) != nil {
			t.Fatalf("%d %s", code, b)
		}
		for _, a := range all.Agents {
			if a.ID == "codex" {
				return a
			}
		}
		t.Fatal("no codex")
		return agentView{}
	}
	// An ended session is not running anything: it is not counted.
	defer func() {
		if err := srv.DB.SetSessionExit(ctx, ids[1], true, 0); err != nil {
			t.Fatal(err)
		}
		if a := count(); a.Sessions != 1 || a.Reporting != 1 {
			t.Fatalf("after one ended: %d sessions, %d reporting; want 1 and 1", a.Sessions, a.Reporting)
		}
	}()
	for _, a := range all.Agents {
		if a.ID == "codex" && (a.Sessions != 2 || a.Reporting != 1) {
			t.Fatalf("codex: %d sessions, %d reporting; want 2 and 1", a.Sessions, a.Reporting)
		}
		if a.ID == "claude" && a.Sessions != 0 {
			t.Fatalf("claude counted %d codex sessions", a.Sessions)
		}
	}
}
