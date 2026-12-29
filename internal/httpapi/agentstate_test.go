package httpapi

import (
	"context"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jiangmuran/vibepanel/internal/hooks"
	"github.com/jiangmuran/vibepanel/internal/session"
	"github.com/jiangmuran/vibepanel/internal/store"
)

// fakeScreenAgent builds a program named after agent that draws whatever is
// put in its "next" file, the way the agent redraws its own screen. Compiled
// rather than a script: tmux names a pane after the foreground process's
// argv[0], and a script's is its interpreter's, so a script named pi reads as
// sh -- and the heuristic's "working" for a launched agent then passed the
// working half of this test by accident.
func fakeScreenAgent(t *testing.T, agent string) (bin, next string) {
	t.Helper()
	dir := t.TempDir()
	next = filepath.Join(dir, "next")
	src := filepath.Join(dir, "main.go")
	const prog = `package main
import (
	"os"
	"time"
)
func main() {
	for {
		if b, err := os.ReadFile(os.Args[1]); err == nil {
			os.Stdout.WriteString("\x1b[H\x1b[2J")
			os.Stdout.Write(b)
			os.Remove(os.Args[1])
		}
		time.Sleep(50 * time.Millisecond)
	}
}
`
	if err := os.WriteFile(src, []byte(prog), 0o600); err != nil {
		t.Fatal(err)
	}
	bin = filepath.Join(dir, agent)
	if out, err := exec.Command("go", "build", "-buildvcs=false", "-o", bin, src).CombinedOutput(); err != nil {
		t.Fatalf("build fake %s: %v\n%s", agent, err, out)
	}
	return bin, next
}

// draw puts a captured screen on the fake agent's pane and waits until tmux
// shows it.
func draw(t *testing.T, srv *Server, row store.Session, next, fixture, marker string) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "session", "testdata", "screens", fixture+".txt"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(next, b, 0o600); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		screen, _ := srv.Tmux.Screen(context.Background(), row.TmuxName, false)
		if strings.Contains(screen, marker) {
			if os.Getenv("DUMP") != "" {
				t.Logf("%s:\n%s", fixture, screen)
			}
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("%s never appeared on the pane", fixture)
}

func stateAfterPoll(t *testing.T, srv *Server, id string) store.Session {
	t.Helper()
	ctx := context.Background()
	if err := srv.pollOnce(ctx); err != nil {
		t.Fatal(err)
	}
	row, err := srv.DB.GetSession(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	return row
}

// An agy with no hook installed: what the panel used to show as working from
// launch to exit, read off its screen. Every state, through the real poller
// and a real tmux.
func TestAnAgyWithNoHookIsReadOffItsScreen(t *testing.T) {
	ts, srv := newTestServer(t)
	bin, next := fakeScreenAgent(t, "agy")
	project := postJSON[store.Project](t, ts, "/api/projects", `{"path":"`+t.TempDir()+`","name":"agy"}`)
	sess := postJSON[store.Session](t, ts, "/api/sessions", `{"projectId":"`+project.ID+`","command":["`+bin+`","`+next+`"]}`)
	row, _ := srv.DB.GetSession(context.Background(), sess.ID)

	for _, c := range []struct {
		fixture, marker string
		want            session.State
	}{
		{"agy-idle", "? for shortcuts", session.StateDone},
		{"agy-working", "Generating...", session.StateWorking},
		{"agy-permission", "Run this command?", session.StateWaiting},
		{"agy-working", "Generating...", session.StateWorking},
		{"agy-question", "Question 1/1", session.StateWaiting},
		{"agy-idle", "? for shortcuts", session.StateDone},
	} {
		draw(t, srv, row, next, c.fixture, c.marker)
		if got := stateAfterPoll(t, srv, sess.ID); got.State != c.want {
			t.Fatalf("%s: state %q from %q, want %q", c.fixture, got.State, got.StateSource, c.want)
		}
	}
}

func TestAPiWithNoExtensionIsReadOffItsScreen(t *testing.T) {
	ts, srv := newTestServer(t)
	bin, next := fakeScreenAgent(t, "pi")
	project := postJSON[store.Project](t, ts, "/api/projects", `{"path":"`+t.TempDir()+`","name":"pi"}`)
	sess := postJSON[store.Session](t, ts, "/api/sessions", `{"projectId":"`+project.ID+`","command":["`+bin+`","`+next+`"]}`)
	row, _ := srv.DB.GetSession(context.Background(), sess.ID)
	draw(t, srv, row, next, "pi-working", "Working")
	if got := stateAfterPoll(t, srv, sess.ID); got.State != session.StateWorking {
		t.Fatalf("working screen: %q", got.State)
	}
	draw(t, srv, row, next, "pi-idle", "↑796")
	if got := stateAfterPoll(t, srv, sess.ID); got.State != session.StateDone {
		t.Fatalf("idle screen: %q", got.State)
	}
}

// agy with its hook installed, and a subagent: the sequence measured on agy
// 1.5.27, where the subagent's Stop arrived with the main conversation working
// again and read as the session finishing.
func TestAnAgySubagentsStopDoesNotEndTheTurn(t *testing.T) {
	ts, srv := newTestServer(t)
	ctx := context.Background()
	project := postJSON[store.Project](t, ts, "/api/projects", `{"path":"`+t.TempDir()+`","name":"agy"}`)
	sess := postJSON[store.Session](t, ts, "/api/sessions", `{"projectId":"`+project.ID+`","command":["sleep","600"]}`)
	token, err := srv.HookToken(ctx)
	if err != nil {
		t.Fatal(err)
	}
	brain := t.TempDir()
	report := func(state, event, conv string) {
		t.Helper()
		doc := `{"hookEventName":"` + event + `","conversationId":"` + conv +
			`","transcriptPath":"` + filepath.Join(brain, conv, "transcript.jsonl") + `"}`
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/hook/state?sessionId="+sess.ID+"&state="+state, strings.NewReader(doc))
		req.Header.Set("Authorization", "Bearer "+token)
		res, err := ts.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		// 200 is agy's SessionStart being told who it is (hooktalk.go).
		if res.StatusCode != http.StatusNoContent && res.StatusCode != http.StatusOK {
			t.Fatalf("%s %s: status %d", event, conv, res.StatusCode)
		}
	}
	want := func(st session.State, why string) {
		t.Helper()
		if got := stateAfterPoll(t, srv, sess.ID); got.State != st {
			t.Fatalf("state %q from %q, want %q: %s", got.State, got.StateSource, st, why)
		}
	}
	const main, sub = "9cf62648-main", "2f5031e0-sub"

	// Installed as done by older builds; the first prompt is a turn starting.
	report("done", "SessionStart", main)
	want(session.StateWorking, "SessionStart fires on the first prompt")
	report("working", "PreToolUse", main)
	report("working", "PreInvocation", sub)
	report("working", "PreToolUse", sub)
	want(session.StateWorking, "both conversations at work")
	report("done", "Stop", sub)
	want(session.StateWorking, "a subagent finishing is not the turn finishing")
	// The session's transcript is still the main conversation's, though the
	// subagent's reports came after it.
	if tr, ok, err := srv.DB.GetSessionTranscript(ctx, sess.ID); err != nil || !ok || !strings.Contains(tr.Path, main) {
		t.Errorf("after the subagent's reports, transcript = %+v, %v, %v; want the main conversation's", tr, ok, err)
	}
	report("done", "Stop", main)
	want(session.StateDone, "the main conversation's Stop is")

	// The session's transcript is the main conversation's, whatever the
	// subagent sent since.
	tr, ok, err := srv.DB.GetSessionTranscript(ctx, sess.ID)
	if err != nil || !ok || !strings.Contains(tr.Path, main) {
		t.Errorf("transcript = %+v, %v, %v; want the main conversation's", tr, ok, err)
	}
}

// The main conversation had finished, and a subagent then went on alone: its
// working stood over the screen's done, and its Stop was dropped, so nothing
// newer ever spoke. The session read working until the next prompt.
func TestAnAgySubagentFinishingAloneLeavesTheSessionDone(t *testing.T) {
	ts, srv := newTestServer(t)
	ctx := context.Background()
	bin, next := fakeScreenAgent(t, "agy")
	project := postJSON[store.Project](t, ts, "/api/projects", `{"path":"`+t.TempDir()+`","name":"agy"}`)
	sess := postJSON[store.Session](t, ts, "/api/sessions", `{"projectId":"`+project.ID+`","command":["`+bin+`","`+next+`"]}`)
	row, _ := srv.DB.GetSession(ctx, sess.ID)
	token, err := srv.HookToken(ctx)
	if err != nil {
		t.Fatal(err)
	}
	report := func(state, event, conv string) {
		t.Helper()
		time.Sleep(5 * time.Millisecond)
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/hook/state?sessionId="+sess.ID+"&state="+state,
			strings.NewReader(`{"hookEventName":"`+event+`","conversationId":"`+conv+`"}`))
		req.Header.Set("Authorization", "Bearer "+token)
		res, err := ts.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
	}
	want := func(st session.State, why string) {
		t.Helper()
		if got := stateAfterPoll(t, srv, sess.ID); got.State != st {
			t.Fatalf("state %q from %q, want %q: %s", got.State, got.StateSource, st, why)
		}
	}
	const main, sub = "main-conv", "sub-conv"

	report("working", "SessionStart", main)
	draw(t, srv, row, next, "agy-working", "Generating...")
	want(session.StateWorking, "a turn")
	report("done", "Stop", main)
	draw(t, srv, row, next, "agy-idle", "? for shortcuts")
	want(session.StateDone, "the main conversation at rest")
	report("working", "PreToolUse", sub)
	want(session.StateWorking, "its subagent still at work")
	report("done", "Stop", sub)
	want(session.StateDone, "the subagent finished and the screen says the main one is at rest")

	// After /new the next SessionStart names the main conversation, whatever
	// /proc last said: its Stop is the turn's.
	report("working", "SessionStart", "new-conv")
	draw(t, srv, row, next, "agy-working", "Generating...")
	want(session.StateWorking, "the new conversation's turn")
	report("done", "Stop", "new-conv")
	if got := srv.agySubagent(sess.ID, hooks.Reading{Conversation: "new-conv"}); got {
		t.Error("the conversation that fired SessionStart is taken for a subagent")
	}
}

// omp says its state in its title, which tmux keeps as #{pane_title}.
func TestAnOmpWithNoExtensionIsReadOffItsTitle(t *testing.T) {
	ts, srv := newTestServer(t)
	bin, next := fakeScreenAgent(t, "omp")
	project := postJSON[store.Project](t, ts, "/api/projects", `{"path":"`+t.TempDir()+`","name":"omp"}`)
	sess := postJSON[store.Session](t, ts, "/api/sessions", `{"projectId":"`+project.ID+`","command":["`+bin+`","`+next+`"]}`)
	for _, c := range []struct {
		title string
		want  session.State
	}{
		{"π > probe", session.StateDone},
		{"π ⠋ 💤 SLEEP: Run sleep 8", session.StateWorking},
		{"π ! asking", session.StateWaiting},
		{"π > probe", session.StateDone},
	} {
		if err := os.WriteFile(next, []byte("\x1b]0;"+c.title+"\x07"), 0o600); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(5 * time.Second)
		for {
			info, err := srv.Tmux.Get(context.Background(), sess.TmuxName)
			if err == nil && info.Title == c.title {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("title %q never reached the pane (have %q)", c.title, info.Title)
			}
			time.Sleep(20 * time.Millisecond)
		}
		if got := stateAfterPoll(t, srv, sess.ID); got.State != c.want {
			t.Fatalf("%q: state %q from %q, want %q", c.title, got.State, got.StateSource, c.want)
		}
	}
}

// The screen is dated from when it changed. Dated from the tick, an agy at
// rest under a running subagent -- the screen says done, the subagent's hooks
// say working -- would be done on every poll after the first.
func TestAnUnchangedScreenDoesNotOutrankANewerHook(t *testing.T) {
	ts, srv := newTestServer(t)
	ctx := context.Background()
	bin, next := fakeScreenAgent(t, "agy")
	project := postJSON[store.Project](t, ts, "/api/projects", `{"path":"`+t.TempDir()+`","name":"agy"}`)
	sess := postJSON[store.Session](t, ts, "/api/sessions", `{"projectId":"`+project.ID+`","command":["`+bin+`","`+next+`"]}`)
	row, _ := srv.DB.GetSession(ctx, sess.ID)
	draw(t, srv, row, next, "agy-idle", "? for shortcuts")
	if got := stateAfterPoll(t, srv, sess.ID); got.State != session.StateDone {
		t.Fatalf("idle screen: %q", got.State)
	}
	token, err := srv.HookToken(ctx)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(10 * time.Millisecond)
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/hook/state?sessionId="+sess.ID+"&state=working",
		strings.NewReader(`{"hookEventName":"PreToolUse","conversationId":"c1"}`))
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	for i := 0; i < 3; i++ {
		time.Sleep(10 * time.Millisecond)
		if got := stateAfterPoll(t, srv, sess.ID); got.State != session.StateWorking {
			t.Fatalf("poll %d after the hook: %q from %q; the unchanged screen outranked it", i, got.State, got.StateSource)
		}
	}
}

func TestAgentScreensRememberWhoSaidIt(t *testing.T) {
	var a agentScreens
	t0 := time.Unix(1000, 0)
	if since, forgot := a.see("s", "agy", session.StateDone, t0); !since.Equal(t0) || forgot {
		t.Fatalf("first sight: %v %v", since, forgot)
	}
	if since, _ := a.see("s", "agy", session.StateDone, t0.Add(time.Minute)); !since.Equal(t0) {
		t.Errorf("an unchanged screen was re-dated to %v", since)
	}
	if since, _ := a.see("s", "agy", session.StateWorking, t0.Add(2*time.Minute)); !since.Equal(t0.Add(2 * time.Minute)) {
		t.Errorf("a change was dated %v", since)
	}
	if _, forgot := a.see("s", "pi", session.StateWorking, t0.Add(3*time.Minute)); !forgot {
		t.Error("another agent in the pane did not forget the last one's word")
	}
	if !a.drop("s") || a.drop("s") {
		t.Error("drop did not say whether there was anything to drop")
	}
}
