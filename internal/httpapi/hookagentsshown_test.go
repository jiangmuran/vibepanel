package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/jiangmuran/vibepanel/internal/hooks"
	"github.com/jiangmuran/vibepanel/internal/store"
)

// The reporting section does not offer every agent the panel knows about, and
// the setting is what decides. Reported as 「设置里面可以隐藏/配置」: a panel
// running one agent had five rows of install buttons for other people's tools.
func TestReportingOffersTheDefaultAgentsUntilToldOtherwise(t *testing.T) {
	ts, _ := newTestServer(t)
	st := hookStatusOf(t, ts.URL, ts.Client())
	if !slices.Equal(st.AgentsShown, hookAgentsShownDefault) {
		t.Errorf("a panel nobody has configured offers %v, want %v",
			st.AgentsShown, hookAgentsShownDefault)
	}
}

func TestAgentsShownIsStoredAndReadBack(t *testing.T) {
	ts, _ := newTestServer(t)
	putHookAgents(t, ts.URL, ts.Client(), `{"agents":["zcode","claude"]}`, http.StatusOK)
	st := hookStatusOf(t, ts.URL, ts.Client())
	// hookAgents order, not the order they were sent in: the rows must not
	// reshuffle when somebody ticks one back on.
	if !slices.Equal(st.AgentsShown, []string{"claude", "zcode"}) {
		t.Errorf("stored [zcode claude] and read back %v", st.AgentsShown)
	}
}

// "None of them" is a real answer -- somebody who runs one agent and installed
// its hooks from the CLI wants none of these rows -- and it has to survive a
// reload. It is the case a comma-separated setting cannot spell: an empty
// string is also what "never set" looks like, and that came back as the
// default list.
func TestAgentsShownCanBeEmptyAndStayEmpty(t *testing.T) {
	ts, _ := newTestServer(t)
	putHookAgents(t, ts.URL, ts.Client(), `{"agents":[]}`, http.StatusOK)
	st := hookStatusOf(t, ts.URL, ts.Client())
	if len(st.AgentsShown) != 0 {
		t.Errorf("turned every row off and got %v back", st.AgentsShown)
	}
}

// The names decide which rows a person can reach, so one nobody recognises has
// to be refused rather than stored: stored, it would sit in the setting for
// good, and nothing on the page could take it out again.
func TestAgentsShownRefusesANameTheServerDoesNotKnow(t *testing.T) {
	ts, _ := newTestServer(t)
	putHookAgents(t, ts.URL, ts.Client(), `{"agents":["claude","clyde"]}`, http.StatusBadRequest)
	st := hookStatusOf(t, ts.URL, ts.Client())
	if !slices.Equal(st.AgentsShown, hookAgentsShownDefault) {
		t.Errorf("a refused write changed the setting to %v", st.AgentsShown)
	}
}

// Install and uninstall answer with the same payload the GET does, and the
// page replaces everything it has with it. A field only the GET carried
// vanished from the page the moment somebody pressed a button -- and this one
// decides which rows are drawn, so the rows would have gone with it.
func TestInstallingAnswersWithTheAgentsShownToo(t *testing.T) {
	ts, _ := newTestServer(t)
	t.Setenv("HOME", t.TempDir())
	res, err := ts.Client().Post(ts.URL+"/api/settings/hooks?agent=opencode", "application/json", nil)
	if err != nil {
		t.Fatalf("install: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(res.Body)
		t.Fatalf("install: %s: %s", res.Status, b)
	}
	var st hookStatusResponse
	if err := json.NewDecoder(res.Body).Decode(&st); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(st.AgentsShown) == 0 {
		t.Error("the install answer does not say which agents the page offers")
	}
}

// The frontend has its own table of these -- the settings rows and the tour
// read it -- and it is hand-written, like wire.ts and for the same reason.
// An agent the server accepts and the page never offers is a button nobody can
// press; one the page offers and the server refuses is a 400 on a tick.
func TestTypeScriptAgentTableMatchesTheServer(t *testing.T) {
	const path = "../../web/src/components/hookAgents.ts"
	src, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("cannot read %s, so nothing was compared: %v", path, err)
	}
	block := regexp.MustCompile(`(?s)HOOK_AGENTS[^=]*= \[(.*?)\n\]`).FindStringSubmatch(string(src))
	if block == nil {
		t.Fatalf("no HOOK_AGENTS table found in %s; the reader is reading nothing", path)
	}
	ids := regexp.MustCompile(`id: '([a-z]+)'`).FindAllStringSubmatch(block[1], -1)
	var declared []string
	for _, m := range ids {
		declared = append(declared, m[1])
	}
	if !slices.Equal(declared, hookAgents) {
		t.Errorf("%s offers %v; the server accepts %v", path, declared, hookAgents)
	}
	// And the HookAgent union the calls are typed against.
	union := regexp.MustCompile(`export type HookAgent = ([^\n]+)`).
		FindStringSubmatch(mustRead(t, "../../web/src/protocol/wire.ts"))
	if union == nil {
		t.Fatal("no HookAgent type found in wire.ts")
	}
	for _, agent := range hookAgents {
		if !strings.Contains(union[1], "'"+agent+"'") {
			t.Errorf("wire.ts HookAgent does not include %q, which the server accepts", agent)
		}
	}
}

// hookStatusOf is GET /api/settings/hooks, decoded.
func hookStatusOf(t *testing.T, base string, client *http.Client) hookStatusResponse {
	t.Helper()
	res, err := client.Get(base + "/api/settings/hooks")
	if err != nil {
		t.Fatalf("GET hooks: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(res.Body)
		t.Fatalf("GET hooks: %s: %s", res.Status, b)
	}
	var st hookStatusResponse
	if err := json.NewDecoder(res.Body).Decode(&st); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return st
}

// putHookAgents is the settings page ticking a box, and what came back.
func putHookAgents(t *testing.T, base string, client *http.Client, body string, want int) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPut, base+"/api/settings/hooks/agents", strings.NewReader(body))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req)
	if err != nil {
		t.Fatalf("PUT agents: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != want {
		b, _ := io.ReadAll(res.Body)
		t.Fatalf("PUT agents: %s: %s (want %d)", res.Status, b, want)
	}
}

func mustRead(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(b)
}

// The audit log is read after the fact by somebody asking what this panel
// changed on their machine, so every agent's entry has to name the file that
// agent's hooks went into. The two newest could both have been dropped from
// hookTarget and every test still passed: their entries would have said
// ~/.claude/settings.json.
func TestTheAuditEntryNamesTheFileEachAgentWasInstalledInto(t *testing.T) {
	st := hooks.Status{
		SettingsPath: "/h/.claude/settings.json",
		CodexPath:    "/h/.codex/hooks.json",
		KimiPath:     "/h/.kimi-code/config.toml",
		ZcodePath:    "/h/.zcode/cli/config.json",
		OpencodePath: "/h/.config/opencode/plugin/vibepanel.js",
		AgyPath:      "/h/.gemini/config/hooks.json",
		PiPath:       "/h/.pi/agent/extensions/vibepanel.ts",
		OmpPath:      "/h/.omp/agent/extensions/vibepanel.ts",
	}
	want := map[string]string{
		"claude":   st.SettingsPath,
		"codex":    st.CodexPath,
		"kimi":     st.KimiPath,
		"zcode":    st.ZcodePath,
		"opencode": st.OpencodePath,
		"agy":      st.AgyPath,
		"pi":       st.PiPath,
		"omp":      st.OmpPath,
	}
	for _, agent := range hookAgents {
		if got := hookTarget(agent, st); got != want[agent] {
			t.Errorf("an install of %s is recorded against %s, not %s", agent, got, want[agent])
		}
	}
}

// And the ordering the reader applies, which is what keeps the rows from
// reshuffling when somebody ticks one back on. Written straight into the
// settings row rather than through the handler, because the handler normalises
// too and the two were covering for each other.
func TestAgentsShownIsOrderedByTheServerNotByWhatWasStored(t *testing.T) {
	ts, srv := newTestServer(t)
	if err := srv.DB.SetSetting(context.Background(), reportingAgentsKey,
		`["opencode","kimi","claude","claude"]`); err != nil {
		t.Fatalf("SetSetting: %v", err)
	}
	st := hookStatusOf(t, ts.URL, ts.Client())
	if !slices.Equal(st.AgentsShown, []string{"claude", "kimi", "opencode"}) {
		t.Errorf("read back %v, want them in the order the page draws them with the duplicate gone",
			st.AgentsShown)
	}
}

// An agent a session on this panel runs is listed without a tick. Reported as
// 「为什么还要手动勾选」: four agy sessions open, and agy's row was behind a
// checkbox at the bottom of a section.
func TestAnAgentASessionRunsIsShownWithoutATick(t *testing.T) {
	ts, _ := newTestServer(t)
	if slices.Contains(hookStatusOf(t, ts.URL, ts.Client()).AgentsShown, "agy") {
		t.Fatal("agy is shown before anything runs it; the test proves nothing")
	}
	startAgent(t, ts, "agy")
	if st := hookStatusOf(t, ts.URL, ts.Client()); !slices.Contains(st.AgentsShown, "agy") {
		t.Errorf("a session runs agy and the page offers %v", st.AgentsShown)
	}
}

// Unticked, it stays unticked while sessions go on running it; ticked again,
// it is back. The list the page sends is the whole list it shows, so the
// server works out what was taken off.
func TestUntickingAnAgentASessionRunsSticks(t *testing.T) {
	ts, _ := newTestServer(t)
	startAgent(t, ts, "agy")
	putHookAgents(t, ts.URL, ts.Client(), `{"agents":["claude","codex","opencode"]}`, http.StatusOK)
	startAgent(t, ts, "agy")
	if st := hookStatusOf(t, ts.URL, ts.Client()); slices.Contains(st.AgentsShown, "agy") {
		t.Errorf("agy was unticked and came back: %v", st.AgentsShown)
	}
	putHookAgents(t, ts.URL, ts.Client(), `{"agents":["claude","codex","opencode","agy"]}`, http.StatusOK)
	putHookAgents(t, ts.URL, ts.Client(), `{"agents":["claude","codex","opencode","agy"]}`, http.StatusOK)
	if st := hookStatusOf(t, ts.URL, ts.Client()); !slices.Contains(st.AgentsShown, "agy") {
		t.Errorf("agy ticked again is not shown: %v", st.AgentsShown)
	}
}

// A save that never mentioned an agent the panel had not seen yet does not
// hide it: it appears the first time a session runs it.
func TestASaveDoesNotHideAnAgentNotYetSeen(t *testing.T) {
	ts, _ := newTestServer(t)
	putHookAgents(t, ts.URL, ts.Client(), `{"agents":["claude"]}`, http.StatusOK)
	startAgent(t, ts, "omp")
	if st := hookStatusOf(t, ts.URL, ts.Client()); !slices.Contains(st.AgentsShown, "omp") {
		t.Errorf("omp, first run after a save, is not shown: %v", st.AgentsShown)
	}
}

// startAgent starts a session whose program is named agent, the way the
// panel's poller sees one.
func startAgent(t *testing.T, ts *httptest.Server, agent string) {
	t.Helper()
	bin, next := fakeScreenAgent(t, agent)
	project := postJSON[store.Project](t, ts, "/api/projects", `{"path":"`+t.TempDir()+`","name":"`+agent+`"}`)
	postJSON[store.Session](t, ts, "/api/sessions", `{"projectId":"`+project.ID+`","command":["`+bin+`","`+next+`"]}`)
}
