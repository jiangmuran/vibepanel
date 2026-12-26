package hooks

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// TestThePiExtensionGivesThePanelsAnswerToTheModel runs the extension in
// node against a fake pi and a fake panel: a brief at session_start is held
// for the first turn, a notice during a turn is steered into it, and a block
// at the end of a turn starts one turn of its own, whose end says so.
func TestThePiExtensionGivesThePanelsAnswerToTheModel(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}
	var mu sync.Mutex
	var docs []map[string]any
	answers := map[string]string{
		"SessionStart": `{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"BRIEF"}}`,
		"PostToolUse":  `{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"NOTICE"}}`,
		"Stop":         `{"decision":"block","reason":"HANDED"}`,
	}
	panel := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		var d map[string]any
		_ = json.Unmarshal(b, &d)
		mu.Lock()
		docs = append(docs, d)
		mu.Unlock()
		ev, _ := d["hook_event_name"].(string)
		// The second Stop is the end of the turn the block started.
		if ev == "Stop" && d["stop_hook_active"] == true {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if a, ok := answers[ev]; ok {
			_, _ = io.WriteString(w, a)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer panel.Close()

	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "ext.mjs"), piExtension, 0o600); err != nil {
		t.Fatal(err)
	}
	harness := `
import ext from './ext.mjs'
const handlers = {}
const said = []
const pi = {
  on(ev, fn) { (handlers[ev] ||= []).push(fn); return () => {} },
  sendMessage(m, o) { said.push({ content: m.content, options: o || {} }) },
}
ext(pi)
const fire = (ev, arg) => (handlers[ev] || []).map((fn) => fn(arg || {}))
const tick = (ms) => new Promise((r) => setTimeout(r, ms))
fire('session_start')
await tick(300)
const first = fire('before_agent_start', { prompt: 'hi' })
fire('agent_start')
fire('tool_execution_end', { toolName: 'bash' })
await tick(300)
fire('agent_end', { messages: [{ role: 'assistant', content: 'OK' }] })
fire('agent_settled')
await tick(300)
fire('agent_start')
fire('agent_settled')
await tick(300)
const second = fire('before_agent_start', { prompt: 'again' })
console.log(JSON.stringify({ first, second, said }))
`
	if err := os.WriteFile(filepath.Join(dir, "run.mjs"), []byte(harness), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(node, filepath.Join(dir, "run.mjs"))
	cmd.Env = append(os.Environ(), "VIBEPANEL_SESSION_ID=s1", "VIBEPANEL_TOKEN=tok", "VIBEPANEL_URL="+panel.URL)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("node: %v\n%s", err, out)
	}
	var got struct {
		First  []map[string]any `json:"first"`
		Second []map[string]any `json:"second"`
		Said   []struct {
			Content string         `json:"content"`
			Options map[string]any `json:"options"`
		} `json:"said"`
	}
	if err := json.Unmarshal(out[strings.LastIndexByte(strings.TrimSpace(string(out)), '\n')+1:], &got); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	// The brief, held at session_start, is the first turn's message.
	held := ""
	for _, r := range got.First {
		if m, ok := r["message"].(map[string]any); ok {
			held, _ = m["content"].(string)
		}
	}
	if held != "BRIEF" {
		t.Errorf("the first turn was given %q, want the brief", held)
	}
	for _, r := range got.Second {
		if r != nil && r["message"] != nil {
			t.Errorf("the brief was given twice: %v", r)
		}
	}
	if len(got.Said) != 2 || got.Said[0].Content != "NOTICE" || got.Said[0].Options["deliverAs"] != "steer" ||
		got.Said[1].Content != "HANDED" || got.Said[1].Options["triggerTurn"] != true {
		t.Fatalf("what was said to pi: %+v", got.Said)
	}
	mu.Lock()
	defer mu.Unlock()
	stops := 0
	for _, d := range docs {
		if d["vibepanel_talker"] != "pi" {
			t.Errorf("a report without the talker: %v", d)
		}
		if d["hook_event_name"] == "Stop" {
			stops++
			if active := d["stop_hook_active"] == true; active != (stops == 2) {
				t.Errorf("Stop %d says stop_hook_active=%v", stops, d["stop_hook_active"])
			}
		}
	}
	if stops != 2 {
		t.Errorf("%d Stops reported, want 2", stops)
	}
}
