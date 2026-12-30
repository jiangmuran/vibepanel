package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/jiangmuran/vibepanel/internal/hooks"
	"github.com/jiangmuran/vibepanel/internal/session"
	"github.com/jiangmuran/vibepanel/internal/store"
)

// TestTheReporterScriptActuallyReportsState walks the whole hook path with the
// real script: the file that gets installed into somebody's agent
// configuration, the environment the panel injects into a session, curl, the
// endpoint, the token check, the detector, and the state the sidebar reads.
//
// Each of those pieces had a test. The path did not. The two script tests are
// both negative — it no-ops with no environment, and it refuses an unknown
// state — so nothing established that the positive case works at all.
//
// That matters more than it looks. Without hooks the panel infers state from
// the byte stream, and the only signal that reaches it is the terminal bell:
// tmux swallows OSC 9 and OSC 777 before the panel can see them, and the agent
// most people run here does not ring. So this script is not an optional
// enhancement to state detection, it is most of state detection, and it was
// the one part of it running outside Go and unexercised end to end.
func TestTheReporterScriptActuallyReportsState(t *testing.T) {
	if _, err := exec.LookPath("curl"); err != nil {
		t.Skip("curl not installed; the reporter shells out to it")
	}
	ts, srv := newTestServer(t)
	ctx := context.Background()

	project := postJSON[store.Project](t, ts, "/api/projects",
		`{"path":"`+t.TempDir()+`","name":"hooked"}`)
	sess := postJSON[store.Session](t, ts, "/api/sessions",
		`{"projectId":"`+project.ID+`","command":["sleep","60"]}`)

	token, err := srv.HookToken(ctx)
	if err != nil {
		t.Fatalf("HookToken: %v", err)
	}
	script, err := hooks.InstallScript(t.TempDir())
	if err != nil {
		t.Fatalf("InstallScript: %v", err)
	}

	run := func(state, tok string, extra ...string) {
		t.Helper()
		cmd := exec.Command(script, append([]string{state}, extra...)...)
		cmd.Env = append(os.Environ(),
			"VIBEPANEL_SESSION_ID="+sess.ID,
			"VIBEPANEL_TOKEN="+tok,
			"VIBEPANEL_URL="+ts.URL,
		)
		out, rerr := cmd.CombinedOutput()
		// The script promises never to fail and never to print: an agent hook
		// that errors costs more than a missed state update.
		if rerr != nil {
			t.Fatalf("the reporter exited %v, which an agent would surface: %s", rerr, out)
		}
		if len(out) > 0 {
			t.Errorf("the reporter printed %q; it is run by an agent and must be silent", out)
		}
	}

	stateOf := func() string {
		t.Helper()
		res, err := ts.Client().Get(ts.URL + "/api/state")
		if err != nil {
			t.Fatalf("GET /api/state: %v", err)
		}
		defer res.Body.Close()
		var got struct {
			Sessions []store.Session `json:"sessions"`
		}
		if err := json.NewDecoder(res.Body).Decode(&got); err != nil {
			t.Fatalf("decode state: %v", err)
		}
		for _, s := range got.Sessions {
			if s.ID == sess.ID {
				return string(s.State)
			}
		}
		t.Fatalf("session %s is not in /api/state", sess.ID)
		return ""
	}

	waitFor := func(want string) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for {
			if got := stateOf(); got == want {
				return
			} else if time.Now().After(deadline) {
				t.Fatalf("state is %q, want %q", got, want)
			}
			time.Sleep(100 * time.Millisecond)
		}
	}

	run("waiting", token)
	waitFor("waiting")

	// And back again, so the test is about the path rather than about one
	// value happening to be the default.
	run("done", token)
	waitFor("done")

	// A wrong token must change nothing. The reporter is installed globally
	// and runs wherever an agent runs; the token is what keeps a session on
	// somebody else's panel from being driven by it.
	run("working", "not-the-token")
	time.Sleep(1500 * time.Millisecond)
	if got := stateOf(); got != "done" {
		t.Errorf("state is %q after a report with a bad token; it should still be done", got)
	}

	// Codex's older notify line: `notify = [script, "waiting"]`, to which Codex
	// appends a JSON argument. The script has to tell the server that is what
	// called, or its "waiting" sticks for the rest of the session.
	run("waiting", token, `{"type":"agent-turn-complete","turn-id":"t1"}`)
	waitFor("waiting")
	// The poller is not running here, so the detector is asked directly.
	if st, src := srv.Detector.Evaluate(sess.ID, session.Observation{}, time.Now()); st != session.StateWaiting || src != session.SourceHook {
		t.Fatalf("after the notify report: %s from %s", st, src)
	}
	srv.Detector.Input(sess.ID, time.Now().Add(time.Second))
	if st, _ := srv.Detector.Evaluate(sess.ID, session.Observation{}, time.Now().Add(2*time.Second)); st != session.StateWorking {
		t.Errorf("a notify report the script sent was not released by input: %s; "+
			"the script did not say it was the notify line", st)
	}
}

// TestOnlyAgentsThatReadTheirHooksAreAnswered: the reporter prints what the
// panel answers, and the panel answers only Claude Code and Codex, whose hook
// output reaches their model. Anything printed on another event, for another
// agent or from an error lands in somebody's conversation or in an agent
// that parses its hooks' output.
func TestOnlyAgentsThatReadTheirHooksAreAnswered(t *testing.T) {
	if _, err := exec.LookPath("curl"); err != nil {
		t.Skip("curl not installed; the reporter shells out to it")
	}
	ts, srv := newTestServer(t)
	ctx := context.Background()
	project := postJSON[store.Project](t, ts, "/api/projects",
		`{"path":"`+t.TempDir()+`","name":"hooked"}`)
	// A program named claude: what echoAgentOf reads is the name.
	bin := t.TempDir() + "/claude"
	if err := os.Symlink("/bin/sleep", bin); err != nil {
		t.Fatal(err)
	}
	claude := postJSON[store.Session](t, ts, "/api/sessions",
		`{"projectId":"`+project.ID+`","title":"api work","command":["`+bin+`","60"]}`)
	other := postJSON[store.Session](t, ts, "/api/sessions",
		`{"projectId":"`+project.ID+`","command":["sleep","60"]}`)
	token, err := srv.HookToken(ctx)
	if err != nil {
		t.Fatal(err)
	}
	script, err := hooks.InstallScript(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	run := func(sid, tok, state, doc string, extra ...string) string {
		t.Helper()
		cmd := exec.Command(script, append([]string{state}, extra...)...)
		cmd.Env = append(os.Environ(), "VIBEPANEL_SESSION_ID="+sid, "VIBEPANEL_TOKEN="+tok, "VIBEPANEL_URL="+ts.URL)
		cmd.Stdin = strings.NewReader(doc)
		out, rerr := cmd.CombinedOutput()
		if rerr != nil {
			t.Fatalf("the reporter exited %v: %s", rerr, out)
		}
		return string(out)
	}
	// What the model is given, read the way Claude Code and Codex read it.
	said := func(out, event string) string {
		t.Helper()
		if out == "" {
			return ""
		}
		var doc struct {
			Specific struct {
				Event   string `json:"hookEventName"`
				Context string `json:"additionalContext"`
			} `json:"hookSpecificOutput"`
		}
		if err := json.Unmarshal([]byte(out), &doc); err != nil || doc.Specific.Event != event {
			t.Fatalf("not an answer to %s either agent reads: %q (%v)", event, out, err)
		}
		return doc.Specific.Context
	}
	start := `{"hook_event_name":"SessionStart","source":"startup"}`
	got := said(run(claude.ID, token, "done", start), "SessionStart")
	for _, want := range []string{"vibepanel session " + claude.ID, `"api work"`, `"hooked"`, "vibepanel me msg peers", "not your user"} {
		if !strings.Contains(got, want) {
			t.Errorf("Claude's SessionStart was told %q, without %q", got, want)
		}
	}
	if strings.Contains(got, "unread") {
		t.Errorf("an empty inbox was mentioned: %q", got)
	}
	postJSON[map[string]any](t, ts, "/api/messages", `{"to":"`+claude.ID+`","text":"hello"}`)
	if got := said(run(claude.ID, token, "done", `{"hook_event_name":"SessionStart","source":"compact"}`), "SessionStart"); !strings.Contains(got, "1 unread") {
		t.Errorf("after a compaction, with a message waiting, Claude was told %q", got)
	}
	// The brief counted it: it is not announced again.
	prompt := `{"hook_event_name":"UserPromptSubmit","prompt":"hi"}`
	tool := `{"hook_event_name":"PostToolUse","tool_name":"Bash"}`
	if out := run(claude.ID, token, "working", prompt); out != "" {
		t.Errorf("a message the brief named was named again: %q", out)
	}
	postJSON[map[string]any](t, ts, "/api/messages", `{"to":"`+claude.ID+`","text":"SECRET-WORDS"}`)
	got = said(run(claude.ID, token, "working", tool), "PostToolUse")
	if !strings.Contains(got, "1 new message") || !strings.Contains(got, "the person who runs this panel") || !strings.Contains(got, "me msg inbox") {
		t.Errorf("a new message was announced as %q", got)
	}
	if strings.Contains(got, "SECRET-WORDS") {
		t.Errorf("the notice carried the words: %q", got)
	}
	if out := run(claude.ID, token, "working", tool); out != "" {
		t.Errorf("one message, announced twice: %q", out)
	}

	// Codex reads the same shape, and its reporter says so.
	if got := said(run(other.ID, token, "done", start, "codex"), "SessionStart"); !strings.Contains(got, "vibepanel session "+other.ID) {
		t.Errorf("Codex's SessionStart was told %q", got)
	}

	// A Stop is turned back only for a session that takes prompt input, with
	// the oldest queued context message, once.
	stop := `{"hook_event_name":"Stop","stop_hook_active":false}`
	if out := run(claude.ID, token, "done", stop); out != "" {
		t.Errorf("a stop with nothing queued printed %q", out)
	}
	// A session that has not opted in is not handed one, queued or not.
	run(claude.ID, token, "working", prompt)
	early := postJSON[store.Message](t, ts, "/api/messages", `{"to":"`+claude.ID+`","text":"not for a stop","mode":"context"}`)
	if early.Status != store.MsgQueued {
		t.Fatalf("the owner's context message was not queued: %+v", early)
	}
	if out := run(claude.ID, token, "done", stop); out != "" {
		t.Errorf("a session that takes no prompt input was handed %q", out)
	}
	_ = srv.DB.SetMessageStatus(ctx, early.ID, store.MsgRead, "", "")
	if code, body := doJSON(t, ts, http.MethodPost, "/api/messages/rules", `{"kind":"session","id":"`+claude.ID+`","value":"context"}`); code >= 300 {
		t.Fatalf("rule: %d %s", code, body)
	}
	// Working, so the typed path does not take it first.
	run(claude.ID, token, "working", prompt)
	sent := postJSON[store.Message](t, ts, "/api/messages", `{"to":"`+claude.ID+`","text":"run the tests","mode":"context"}`)
	if sent.Status != store.MsgQueued {
		t.Fatalf("the context message was not queued: %+v", sent)
	}
	out := run(claude.ID, token, "done", stop)
	var block struct {
		Decision string `json:"decision"`
		Reason   string `json:"reason"`
	}
	if err := json.Unmarshal([]byte(out), &block); err != nil || block.Decision != "block" ||
		!strings.Contains(block.Reason, "> run the tests") || !strings.Contains(block.Reason, "me msg reply "+sent.ID) {
		t.Fatalf("the queued message was not handed over at Stop: %q", out)
	}
	if m, _ := srv.DB.GetMessage(ctx, sent.ID); m.Status != store.MsgRead {
		t.Errorf("a message handed over is %s", m.Status)
	}
	if row, _ := srv.DB.GetSession(ctx, claude.ID); row.State == session.StateDone {
		t.Errorf("a stop turned back recorded the turn as done")
	}
	postJSON[store.Message](t, ts, "/api/messages", `{"to":"`+claude.ID+`","text":"and the lint","mode":"context"}`)
	if out := run(claude.ID, token, "done", `{"hook_event_name":"Stop","stop_hook_active":true}`); out != "" {
		t.Errorf("a stop already turned back was turned back again: %q", out)
	}

	for name, out := range map[string]string{
		"another agent's start":    run(other.ID, token, "done", start),
		"another agent's tool":     run(other.ID, token, "working", tool),
		"a bad token":              run(claude.ID, "not-the-token", "done", start),
		"a session the panel lost": run("0000000000000000", token, "done", start),
	} {
		if out != "" {
			t.Errorf("%s printed %q; only Claude Code and Codex are answered", name, out)
		}
	}

	// agy, by its own contract: injectSteps with a systemMessage object on
	// SessionStart and PreInvocation, nothing on PostToolUse (whose answer
	// replaces the tool's result), "continue" on Stop, nothing at all for a
	// subagent's conversation.
	agyBin := t.TempDir() + "/agy"
	if err := os.Symlink("/bin/sleep", agyBin); err != nil {
		t.Fatal(err)
	}
	agy := postJSON[store.Session](t, ts, "/api/sessions",
		`{"projectId":"`+project.ID+`","title":"agy work","command":["`+agyBin+`","60"]}`)
	injected := func(out string) string {
		t.Helper()
		var doc struct {
			Steps []struct {
				System struct {
					Text string `json:"systemMessage"`
				} `json:"systemMessage"`
			} `json:"injectSteps"`
		}
		dec := json.NewDecoder(strings.NewReader(out))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&doc); err != nil || len(doc.Steps) != 1 {
			t.Fatalf("not an answer agy reads: %q (%v)", out, err)
		}
		return doc.Steps[0].System.Text
	}
	if got := injected(run(agy.ID, token, "working", `{"hookEventName":"SessionStart","conversationId":"main"}`)); !strings.Contains(got, "vibepanel session "+agy.ID) {
		t.Errorf("agy's SessionStart was told %q", got)
	}
	postJSON[map[string]any](t, ts, "/api/messages", `{"to":"`+agy.ID+`","text":"for agy"}`)
	if out := run(agy.ID, token, "working", `{"hookEventName":"PostToolUse","conversationId":"main"}`); out != "" {
		t.Errorf("agy's PostToolUse was answered %q, which would replace the tool's result", out)
	}
	if out := run(agy.ID, token, "working", `{"hookEventName":"PreInvocation","conversationId":"sub"}`); out != "" {
		t.Errorf("an agy subagent was told %q", out)
	}
	if got := injected(run(agy.ID, token, "working", `{"hookEventName":"PreInvocation","conversationId":"main","invocationNum":2}`)); !strings.Contains(got, "1 new message") {
		t.Errorf("agy's PreInvocation was told %q", got)
	}
	if code, body := doJSON(t, ts, http.MethodPost, "/api/messages/rules", `{"kind":"session","id":"`+agy.ID+`","value":"context"}`); code >= 300 {
		t.Fatalf("rule: %d %s", code, body)
	}
	run(agy.ID, token, "working", `{"hookEventName":"PreInvocation","conversationId":"main"}`)
	queued := postJSON[store.Message](t, ts, "/api/messages", `{"to":"`+agy.ID+`","text":"agy, run it","mode":"context"}`)
	if queued.Status != store.MsgQueued {
		t.Fatalf("not queued: %+v", queued)
	}
	var cont struct {
		Decision string `json:"decision"`
		Reason   string `json:"reason"`
	}
	out = run(agy.ID, token, "done", `{"hookEventName":"Stop","conversationId":"main","terminationReason":"NO_TOOL_CALL"}`)
	if err := json.Unmarshal([]byte(out), &cont); err != nil || cont.Decision != "continue" || !strings.Contains(cont.Reason, "> agy, run it") {
		t.Fatalf("agy's Stop was answered %q", out)
	}
	postJSON[store.Message](t, ts, "/api/messages", `{"to":"`+agy.ID+`","text":"and again","mode":"context"}`)
	if out := run(agy.ID, token, "done", `{"hookEventName":"Stop","conversationId":"main","continuationActive":true,"terminationReason":"NO_TOOL_CALL"}`); out != "" {
		t.Errorf("a stop already kept going was kept going again: %q", out)
	}
	run(agy.ID, token, "working", `{"hookEventName":"PreInvocation","conversationId":"main"}`)
	postJSON[store.Message](t, ts, "/api/messages", `{"to":"`+agy.ID+`","text":"once more","mode":"context"}`)
	if out := run(agy.ID, token, "done", `{"hookEventName":"Stop","conversationId":"main","terminationReason":"USER_CANCELED"}`); out != "" {
		t.Errorf("a turn the person cancelled was turned back: %q", out)
	}
}
