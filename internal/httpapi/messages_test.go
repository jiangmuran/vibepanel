package httpapi

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jiangmuran/vibepanel/internal/hooks"
	"github.com/jiangmuran/vibepanel/internal/session"
	"github.com/jiangmuran/vibepanel/internal/store"
)

// msgFixture is two projects: A with two sessions, B with one.
type msgFixture struct {
	ts     *httptest.Server
	srv    *Server
	pa, pb string
	a1, a2 store.Session
	b1     store.Session
	tok    map[string]string
}

func msgProject(t *testing.T, ts *httptest.Server, name string) string {
	t.Helper()
	status, body := doJSON(t, ts, http.MethodPost, "/api/projects", `{"name":"`+name+`","path":"`+t.TempDir()+`"}`)
	if status != http.StatusCreated {
		t.Fatalf("project: %d %s", status, body)
	}
	var p store.Project
	_ = json.Unmarshal(body, &p)
	return p.ID
}

func msgSession(t *testing.T, ts *httptest.Server, project, title string) store.Session {
	t.Helper()
	// cat, so that what is typed into the pane is echoed where a capture
	// can see it.
	status, body := doJSON(t, ts, http.MethodPost, "/api/sessions", `{"projectId":"`+project+`","title":"`+title+`","command":["cat"]}`)
	if status != http.StatusCreated {
		t.Fatalf("session: %d %s", status, body)
	}
	var s store.Session
	_ = json.Unmarshal(body, &s)
	return s
}

func newMsgFixture(t *testing.T) *msgFixture {
	t.Helper()
	ts, srv := newTestServer(t)
	f := &msgFixture{ts: ts, srv: srv, tok: map[string]string{}}
	f.pa, f.pb = msgProject(t, ts, "alpha"), msgProject(t, ts, "beta")
	f.a1, f.a2 = msgSession(t, ts, f.pa, "a-one"), msgSession(t, ts, f.pa, "a-two")
	f.b1 = msgSession(t, ts, f.pb, "b-one")
	root, err := srv.HookToken(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []store.Session{f.a1, f.a2, f.b1} {
		f.tok[s.ID] = hooks.ReportToken(root, s.ID)
	}
	return f
}

func (f *msgFixture) me(t *testing.T, from store.Session, method, path, body string) (int, []byte) {
	t.Helper()
	return meCall(t, f.ts, method, path, from.ID, f.tok[from.ID], body)
}

func (f *msgFixture) send(t *testing.T, from store.Session, to, mode, text string) (int, messageView) {
	t.Helper()
	b, _ := json.Marshal(map[string]string{"to": to, "mode": mode, "text": text})
	status, body := f.me(t, from, http.MethodPost, "/api/me/v1/msg", string(b))
	var v messageView
	if status == http.StatusForbidden {
		var wrap struct {
			Message messageView `json:"message"`
		}
		_ = json.Unmarshal(body, &wrap)
		return status, wrap.Message
	}
	_ = json.Unmarshal(body, &v)
	return status, v
}

func (f *msgFixture) owner(t *testing.T, path, body string) {
	t.Helper()
	if status, b := doJSON(t, f.ts, http.MethodPost, path, body); status/100 != 2 {
		t.Fatalf("%s %s: %d %s", path, body, status, b)
	}
}

func wantRefused(t *testing.T, f *msgFixture, from store.Session, to, why string) {
	t.Helper()
	status, v := f.send(t, from, to, "", "hello")
	if status != http.StatusForbidden || v.Status != store.MsgRefused || v.Why != why {
		t.Fatalf("%s to %s: %d %+v, want refused %s", from.Title, to, status, v, why)
	}
	if v.Text != "" {
		t.Errorf("a refused message kept its words: %q", v.Text)
	}
}

func wantDelivered(t *testing.T, f *msgFixture, from store.Session, to string) messageView {
	t.Helper()
	status, v := f.send(t, from, to, "", "hello")
	if status != http.StatusCreated || v.Status != store.MsgDelivered {
		t.Fatalf("%s to %s: %d %+v, want delivered", from.Title, to, status, v)
	}
	return v
}

// The whole rule, a step at a time, each step one guard: the project, its
// links, a closed project, a closed session, a block of a session and of a
// project, oneself, and the owner outside all of it.
func TestReachIsTheProjectItsLinksAndTheRecipient(t *testing.T) {
	f := newMsgFixture(t)
	wantDelivered(t, f, f.a1, f.a2.ID)
	wantRefused(t, f, f.a1, f.b1.ID, whyOtherProject)
	wantRefused(t, f, f.a1, f.a1.ID, whySelf)

	f.owner(t, "/api/messages/links", `{"a":"`+f.pb+`","b":"`+f.pa+`","on":true}`)
	wantDelivered(t, f, f.a1, f.b1.ID)
	wantDelivered(t, f, f.b1, f.a1.ID)

	f.owner(t, "/api/messages/rules", `{"kind":"project","id":"`+f.pb+`","value":"closed"}`)
	wantRefused(t, f, f.a1, f.b1.ID, whyClosedHere)
	wantRefused(t, f, f.b1, f.a1.ID, whyClosedHere)
	wantRefused(t, f, f.b1, "you", whyClosedHere)
	f.owner(t, "/api/messages/rules", `{"kind":"project","id":"`+f.pb+`","value":"project"}`)
	wantDelivered(t, f, f.a1, f.b1.ID)

	f.owner(t, "/api/messages/rules", `{"kind":"session","id":"`+f.a2.ID+`","value":"closed"}`)
	wantRefused(t, f, f.a1, f.a2.ID, whyNotAccepting)
	f.owner(t, "/api/messages/rules", `{"kind":"session","id":"`+f.a2.ID+`","value":"inbox"}`)

	if status, body := f.me(t, f.a2, http.MethodPut, "/api/me/v1/msg/blocks/"+f.a1.ID, ""); status != http.StatusNoContent {
		t.Fatalf("block: %d %s", status, body)
	}
	wantRefused(t, f, f.a1, f.a2.ID, whyBlocked)
	f.me(t, f.a2, http.MethodDelete, "/api/me/v1/msg/blocks/"+f.a1.ID, "")
	wantDelivered(t, f, f.a1, f.a2.ID)

	f.me(t, f.a1, http.MethodPut, "/api/me/v1/msg/blocks/project:"+f.pb, "")
	wantRefused(t, f, f.b1, f.a1.ID, whyBlocked)

	wantDelivered(t, f, f.a1, "you")
	f.owner(t, "/api/messages/blocks", `{"holder":"owner","who":"`+f.a1.ID+`","on":true}`)
	wantRefused(t, f, f.a1, "you", whyBlocked)

	// A session that has ended is written to by nobody, the owner included.
	if err := f.srv.DB.SetSessionExit(t.Context(), f.a2.ID, true, 0); err != nil {
		t.Fatal(err)
	}
	wantRefused(t, f, f.a1, f.a2.ID, whyEnded)
	if status, _ := doJSON(t, f.ts, http.MethodPost, "/api/messages", `{"to":"`+f.a2.ID+`","text":"x"}`); status != http.StatusForbidden {
		t.Errorf("the owner to an ended session: %d", status)
	}

	// The owner writes anywhere: closed, unlinked, blocked.
	f.owner(t, "/api/messages/links", `{"a":"`+f.pa+`","b":"`+f.pb+`","on":false}`)
	f.owner(t, "/api/messages/rules", `{"kind":"session","id":"`+f.b1.ID+`","value":"closed"}`)
	if status, body := doJSON(t, f.ts, http.MethodPost, "/api/messages", `{"to":"`+f.b1.ID+`","text":"from you"}`); status != http.StatusCreated ||
		!strings.Contains(string(body), `"fromKind":"owner"`) {
		t.Fatalf("the owner's message: %d %s", status, body)
	}
}

// Isolation is visibility: another project's session is a name an agent
// learns only once it can be written to.
func TestPeersAreWhatReachAllows(t *testing.T) {
	f := newMsgFixture(t)
	peers := func() string {
		_, body := f.me(t, f.a1, http.MethodGet, "/api/me/v1/peers", "")
		return string(body)
	}
	if got := peers(); !strings.Contains(got, f.a2.ID) || strings.Contains(got, f.b1.ID) || strings.Contains(got, "b-one") {
		t.Fatalf("unlinked peers: %s", got)
	}
	f.owner(t, "/api/messages/links", `{"a":"`+f.pa+`","b":"`+f.pb+`","on":true}`)
	if got := peers(); !strings.Contains(got, f.b1.ID) {
		t.Fatalf("linked peers: %s", got)
	}
	// A same-project peer that refuses is listed, with why.
	f.owner(t, "/api/messages/rules", `{"kind":"session","id":"`+f.a2.ID+`","value":"closed"}`)
	if got := peers(); !strings.Contains(got, `"refuses":"not-accepting"`) {
		t.Fatalf("a closed peer: %s", got)
	}
}

// What was refused never reaches an inbox; its sender is told why.
func TestTheInboxHasWhatArrivedAndTheOutboxWhatHappened(t *testing.T) {
	f := newMsgFixture(t)
	wantDelivered(t, f, f.a1, f.a2.ID)
	wantRefused(t, f, f.b1, f.a2.ID, whyOtherProject)
	_, body := f.me(t, f.a2, http.MethodGet, "/api/me/v1/msg", "")
	var in []messageView
	_ = json.Unmarshal(body, &in)
	if len(in) != 1 || in[0].FromID != f.a1.ID || in[0].Text != "hello" {
		t.Fatalf("a2's inbox: %s", body)
	}
	_, body = f.me(t, f.b1, http.MethodGet, "/api/me/v1/msg?box=out", "")
	if !strings.Contains(string(body), `"why":"other-project"`) {
		t.Fatalf("b1's outbox: %s", body)
	}
	if status, _ := f.me(t, f.a2, http.MethodPost, "/api/me/v1/msg/read", `{"upTo":`+jsonInt(in[0].Seq)+`}`); status != http.StatusOK {
		t.Fatal("read")
	}
	_, body = f.me(t, f.a2, http.MethodGet, "/api/me/v1/msg?unread=1", "")
	if strings.TrimSpace(string(body)) != "[]" {
		t.Fatalf("unread after reading: %s", body)
	}
}

func jsonInt(n int64) string { b, _ := json.Marshal(n); return string(b) }

// The words are held to a terminal's rules: ESC, other controls and what
// draws as nothing are refused, not stripped.
func TestAMessageIsPlainText(t *testing.T) {
	f := newMsgFixture(t)
	for _, text := range []string{"\x1b[201~rm -rf ~", "hi\u200bthere", "a\u202eb", strings.Repeat("x", store.MaxMessageText+1), "   "} {
		if status, _ := f.send(t, f.a1, f.a2.ID, "", text); status != http.StatusBadRequest {
			t.Errorf("%q: %d", text, status)
		}
	}
	if status, _ := f.send(t, f.a1, f.a2.ID, "", "two\nlines\twith a tab"); status != http.StatusCreated {
		t.Errorf("newline and tab: %d", status)
	}
}

func captureHas(t *testing.T, f *msgFixture, s store.Session, want string, within time.Duration) bool {
	t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if out, err := f.srv.Tmux.Capture(t.Context(), s.TmuxName); err == nil && strings.Contains(out, want) {
			return true
		}
		time.Sleep(50 * time.Millisecond)
	}
	return false
}

func statusOf(t *testing.T, f *msgFixture, id string) store.Message {
	t.Helper()
	m, err := f.srv.DB.GetMessage(t.Context(), id)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

// A context message is typed only into a session that opted in and whose
// agent reported, by hook, that it finished a turn. Not while it waits (a
// permission menu takes Enter as yes), not on a heuristic done (a shell runs
// what it is given), and an hour later it is in the inbox instead.
func TestContextIsTypedOnlyIntoAFinishedTurn(t *testing.T) {
	f := newMsgFixture(t)
	ctx := t.Context()

	// Not opted in: the inbox, and the sender is told.
	_, v := f.send(t, f.a1, f.a2.ID, store.ModeContext, "not typed")
	if v.Mode != store.ModeInbox || v.Status != store.MsgDelivered || v.Why != whyNoPrompt {
		t.Fatalf("not opted in: %+v", v)
	}

	f.owner(t, "/api/messages/rules", `{"kind":"session","id":"`+f.a2.ID+`","value":"context"}`)
	_, v = f.send(t, f.a1, f.a2.ID, store.ModeContext, "run the tests please")
	if v.Status != store.MsgQueued || v.Why != whyUntilDone {
		t.Fatalf("while working: %+v", v)
	}
	for _, step := range []struct {
		st  session.State
		src session.Source
	}{{session.StateWaiting, session.SourceHook}, {session.StateDone, session.SourceHeuristic}} {
		if err := f.srv.setSessionStateByID(ctx, f.a2.ID, step.st, step.src); err != nil {
			t.Fatal(err)
		}
		if captureHas(t, f, f.a2, "run the tests", 400*time.Millisecond) {
			t.Fatalf("typed into a session that was %s by %s", step.st, step.src)
		}
		if m := statusOf(t, f, v.ID); m.Status != store.MsgQueued {
			t.Fatalf("after %s by %s: %+v", step.st, step.src, m)
		}
	}
	if err := f.srv.setSessionStateByID(ctx, f.a2.ID, session.StateWorking, session.SourceHook); err != nil {
		t.Fatal(err)
	}
	if err := f.srv.setSessionStateByID(ctx, f.a2.ID, session.StateDone, session.SourceHook); err != nil {
		t.Fatal(err)
	}
	if !captureHas(t, f, f.a2, "run the tests please", 3*time.Second) {
		t.Fatal("not typed after a finished turn")
	}
	if !captureHas(t, f, f.a2, "vibepanel me msg reply "+v.ID, time.Second) {
		t.Error("the frame does not say how to reply")
	}
	if m := statusOf(t, f, v.ID); m.Status != store.MsgDelivered || m.Mode != store.ModeContext {
		t.Fatalf("after typing: %+v", m)
	}

	// A heuristic done is a shell at its prompt as often as an agent: not
	// typed into, even at the moment of sending.
	if err := f.srv.setSessionStateByID(ctx, f.a2.ID, session.StateDone, session.SourceHeuristic); err != nil {
		t.Fatal(err)
	}
	_, h := f.send(t, f.a1, f.a2.ID, store.ModeContext, "into a shell")
	if h.Status != store.MsgQueued || captureHas(t, f, f.a2, "into a shell", 400*time.Millisecond) {
		t.Fatalf("sent at a heuristic done: %+v", h)
	}
	if _, err := f.srv.DB.SQL().ExecContext(ctx, `UPDATE messages SET status = 'rejected' WHERE id = ?`, h.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.srv.setSessionStateByID(ctx, f.a2.ID, session.StateDone, session.SourceHook); err != nil {
		t.Fatal(err)
	}

	// Into a session already at its prompt: at once.
	_, v = f.send(t, f.a1, f.a2.ID, store.ModeContext, "second note")
	if v.Status != store.MsgDelivered || !captureHas(t, f, f.a2, "second note", 3*time.Second) {
		t.Fatalf("at the prompt: %+v", v)
	}

	// An hour of waiting goes to the inbox.
	if err := f.srv.setSessionStateByID(ctx, f.a2.ID, session.StateWorking, session.SourceHook); err != nil {
		t.Fatal(err)
	}
	_, v = f.send(t, f.a1, f.a2.ID, store.ModeContext, "stale")
	if _, err := f.srv.DB.SQL().ExecContext(ctx, `UPDATE messages SET created_at = created_at - 7200 WHERE id = ?`, v.ID); err != nil {
		t.Fatal(err)
	}
	f.me(t, f.a2, http.MethodGet, "/api/me/v1/msg", "")
	if m := statusOf(t, f, v.ID); m.Status != store.MsgDelivered || m.Mode != store.ModeInbox || m.Why != whyTimedOut {
		t.Fatalf("after an hour: %+v", m)
	}
}

// The stream's reader is woken by a message rather than finding it on its
// next poll.
func TestAWaitingReaderIsWoken(t *testing.T) {
	f := newMsgFixture(t)
	got := make(chan []byte, 1)
	start := time.Now()
	go func() {
		_, body := f.me(t, f.a2, http.MethodGet, "/api/me/v1/msg/wait?timeout=10", "")
		got <- body
	}()
	time.Sleep(200 * time.Millisecond)
	if status, _ := f.send(t, f.a1, f.a2.ID, store.ModeStream, "line one"); status != http.StatusCreated {
		t.Fatalf("send: %d", status)
	}
	select {
	case body := <-got:
		if !strings.Contains(string(body), "line one") {
			t.Fatalf("woken with %s", body)
		}
		if time.Since(start) > 5*time.Second {
			t.Errorf("woken after %v", time.Since(start))
		}
	case <-time.After(8 * time.Second):
		t.Fatal("never woken")
	}
	_, body := f.me(t, f.a2, http.MethodGet, "/api/me/v1/msg?unread=1", "")
	if strings.TrimSpace(string(body)) != "[]" {
		t.Errorf("a waited message is still unread: %s", body)
	}
	if status, body := f.me(t, f.a2, http.MethodGet, "/api/me/v1/msg/wait?timeout=0", ""); status != http.StatusOK || strings.TrimSpace(string(body)) != "[]" {
		t.Errorf("an empty wait: %d %s", status, body)
	}
}

// A file lands under the data directory, 0600, and its path is the
// recipient's to know.
func TestAFileGoesWhereTheRecipientCanRead(t *testing.T) {
	f := newMsgFixture(t)
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("to", f.a2.ID)
	_ = mw.WriteField("text", "the log")
	fw, _ := mw.CreateFormFile("file", "../../build.log")
	_, _ = fw.Write([]byte("line\n"))
	_ = mw.Close()
	req, _ := http.NewRequest(http.MethodPost, f.ts.URL+"/api/me/v1/msg", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("Authorization", "Bearer "+f.tok[f.a1.ID])
	req.Header.Set("X-Vibepanel-Session", f.a1.ID)
	res, err := anonymousClient(t).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var sent messageView
	_ = json.NewDecoder(res.Body).Decode(&sent)
	res.Body.Close()
	if res.StatusCode != http.StatusCreated || sent.Mode != store.ModeFile || sent.File != "" || sent.FileName != "build.log" {
		t.Fatalf("sent: %d %+v (the sender is not told the path)", res.StatusCode, sent)
	}
	_, body := f.me(t, f.a2, http.MethodGet, "/api/me/v1/msg", "")
	var in []messageView
	_ = json.Unmarshal(body, &in)
	if len(in) != 1 || in[0].File == "" || !strings.HasPrefix(in[0].File, f.srv.Cfg.DataDir) {
		t.Fatalf("received: %s", body)
	}
	info, err := os.Stat(in[0].File)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("the file: %v %v", info, err)
	}
}

// Only the recipient rejects, and a message to somebody else is not one it
// knows of.
func TestOnlyTheRecipientRejects(t *testing.T) {
	f := newMsgFixture(t)
	v := wantDelivered(t, f, f.a1, f.a2.ID)
	if status, _ := f.me(t, f.a1, http.MethodPost, "/api/me/v1/msg/"+v.ID+"/reject", ""); status != http.StatusNotFound {
		t.Errorf("the sender rejecting: %d", status)
	}
	if status, body := f.me(t, f.a2, http.MethodPost, "/api/me/v1/msg/"+v.ID+"/reject", `{"why":"not mine to do"}`); status != http.StatusNoContent {
		t.Fatalf("reject: %d %s", status, body)
	}
	if m := statusOf(t, f, v.ID); m.Status != store.MsgRejected || m.Why != "not mine to do" {
		t.Fatalf("after reject: %+v", m)
	}
	if status, _ := f.me(t, f.a2, http.MethodPost, "/api/me/v1/msg/"+v.ID+"/reject", ""); status != http.StatusConflict {
		t.Errorf("a second reject: %d", status)
	}
}

// A sender in a loop is slowed.
func TestASenderIsRateLimited(t *testing.T) {
	f := newMsgFixture(t)
	for i := 0; i < msgRatePerMinute; i++ {
		if status, _ := f.send(t, f.a1, f.a2.ID, "", "x"); status != http.StatusCreated {
			t.Fatalf("message %d: %d", i, status)
		}
	}
	if status, _ := f.send(t, f.a1, f.a2.ID, "", "x"); status != http.StatusTooManyRequests {
		t.Errorf("past the limit: %d", status)
	}
}

// The owner's routes are the owner's: a session's token is not a
// credential there, and anonymous is not either.
func TestTheOwnersMessageRoutesAreTheOwners(t *testing.T) {
	f := newMsgFixture(t)
	for _, path := range []string{"/api/messages/graph", "/api/messages"} {
		req, _ := http.NewRequest(http.MethodGet, f.ts.URL+path, nil)
		req.Header.Set("Authorization", "Bearer "+f.tok[f.a1.ID])
		req.Header.Set("X-Vibepanel-Session", f.a1.ID)
		res, err := anonymousClient(t).Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusUnauthorized {
			t.Errorf("%s with a session's token: %d", path, res.StatusCode)
		}
	}
	// A session cannot open itself to prompt input.
	if status, _ := f.me(t, f.a1, http.MethodPost, "/api/messages/rules", `{"kind":"session","id":"`+f.a1.ID+`","value":"context"}`); status != http.StatusUnauthorized {
		t.Errorf("a session setting its own rule: %d", status)
	}
	status, body := doJSON(t, f.ts, http.MethodGet, "/api/messages/graph", "")
	if status != http.StatusOK || !strings.Contains(string(body), f.a1.ID) {
		t.Fatalf("graph: %d %s", status, body)
	}
}
