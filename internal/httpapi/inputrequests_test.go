package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/jiangmuran/vibepanel/internal/chat"
	"net/http"
	"strings"
	"testing"
	"time"
)

func (f *msgFixture) askToType(t *testing.T, from, to, text string, enter bool) (int, inputRequest) {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"to": to, "text": text, "enter": enter})
	status, out := meCall(t, f.ts, http.MethodPost, "/api/me/v1/input", from, f.tok[from], string(body))
	var v inputRequest
	_ = json.Unmarshal(out, &v)
	return status, v
}

func (f *msgFixture) answerInput(t *testing.T, id, answer string) (int, inputRequest) {
	t.Helper()
	status, out := doJSON(t, f.ts, http.MethodPost, "/api/input-requests/"+id, `{"answer":"`+answer+`"}`)
	var v inputRequest
	_ = json.Unmarshal(out, &v)
	return status, v
}

func bearer(t *testing.T, f *msgFixture, method, path, tok, body string) int {
	t.Helper()
	req, _ := http.NewRequest(method, f.ts.URL+path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("Content-Type", "application/json")
	res, err := anonymousClient(t).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	return res.StatusCode
}

// A session asks, the owner's browser answers, and the panel types what the
// card showed. Nothing else answers, and nothing is typed before the yes.
func TestTypingIntoAnotherSessionIsTheOwnersYes(t *testing.T) {
	f := newMsgFixture(t)
	status, q := f.askToType(t, f.a1.ID, f.a2.ID, "TYPED-ONE", true)
	if status != http.StatusCreated || q.Status != inputAsked || q.Text != "TYPED-ONE" || q.ToTitle != "a-two" {
		t.Fatalf("ask: %d %+v", status, q)
	}
	if captureHas(t, f, f.a2, "TYPED-ONE", 500*time.Millisecond) {
		t.Fatal("typed before anybody said yes")
	}

	// Only a signed-in browser answers: not the owner's API token, which an
	// agent can mint itself, and not a session's token.
	apiTok := mintToken(t, f.srv, "agent-made")
	for name, code := range map[string]int{
		"an API token lists":      bearer(t, f, http.MethodGet, "/api/input-requests", apiTok, ""),
		"an API token answers":    bearer(t, f, http.MethodPost, "/api/input-requests/"+q.ID, apiTok, `{"answer":"allow"}`),
		"an API token revokes":    bearer(t, f, http.MethodPost, "/api/input-grants/revoke", apiTok, `{"from":"x","to":"y"}`),
		"a session token answers": bearer(t, f, http.MethodPost, "/api/input-requests/"+q.ID, f.tok[f.a1.ID], `{"answer":"allow"}`),
	} {
		if code/100 == 2 {
			t.Errorf("%s: %d", name, code)
		}
	}
	// The asker reads its own request; another session cannot see it exists.
	if status, _ := meCall(t, f.ts, http.MethodGet, "/api/me/v1/input/"+q.ID, f.a2.ID, f.tok[f.a2.ID], ""); status != http.StatusNotFound {
		t.Errorf("another session read the request: %d", status)
	}
	_, list := doJSON(t, f.ts, http.MethodGet, "/api/input-requests", "")
	if !strings.Contains(string(list), "TYPED-ONE") {
		t.Fatalf("the owner's list: %s", list)
	}

	if status, v := f.answerInput(t, q.ID, "allow"); status != http.StatusOK || v.Status != inputTyped {
		t.Fatalf("allow: %d %+v", status, v)
	}
	if !captureHas(t, f, f.a2, "TYPED-ONE", 3*time.Second) {
		t.Fatal("allowed and not typed")
	}
	// A second page pressing allow does not type it again.
	if status, _ := f.answerInput(t, q.ID, "allow"); status != http.StatusConflict {
		t.Errorf("a second answer: %d", status)
	}
	_, got := meCall(t, f.ts, http.MethodGet, "/api/me/v1/input/"+q.ID+"?wait=1", f.a1.ID, f.tok[f.a1.ID], "")
	if !strings.Contains(string(got), `"status":"done"`) {
		t.Errorf("the asker's answer: %s", got)
	}

	// No: nothing typed, and the asker is told.
	_, q2 := f.askToType(t, f.a1.ID, f.a2.ID, "TYPED-NEVER", false)
	f.answerInput(t, q2.ID, "deny")
	_, got = meCall(t, f.ts, http.MethodGet, "/api/me/v1/input/"+q2.ID, f.a1.ID, f.tok[f.a1.ID], "")
	if !strings.Contains(string(got), `"status":"denied"`) || captureHas(t, f, f.a2, "TYPED-NEVER", 500*time.Millisecond) {
		t.Errorf("a no: %s", got)
	}

	// Yes for the pair: the next one is typed without asking, in that
	// direction only, until it is taken back.
	_, q3 := f.askToType(t, f.a1.ID, f.a2.ID, "TYPED-PAIR", false)
	f.answerInput(t, q3.ID, "allow-pair")
	if status, q4 := f.askToType(t, f.a1.ID, f.a2.ID, "TYPED-AGAIN", false); status != http.StatusCreated || q4.Status != inputTyped {
		t.Fatalf("under a standing yes: %d %+v", status, q4)
	}
	if !captureHas(t, f, f.a2, "TYPED-AGAIN", 3*time.Second) {
		t.Fatal("a standing yes did not type")
	}
	if _, back := f.askToType(t, f.a2.ID, f.a1.ID, "BACKWARDS", false); back.Status != inputAsked {
		t.Errorf("a yes for one direction answered the other: %+v", back)
	}
	if status, _ := doJSON(t, f.ts, http.MethodPost, "/api/input-grants/revoke", `{"from":"`+f.a1.ID+`","to":"`+f.a2.ID+`"}`); status != http.StatusNoContent {
		t.Fatalf("revoke: %d", status)
	}
	if _, q5 := f.askToType(t, f.a1.ID, f.a2.ID, "AFTER-REVOKE", false); q5.Status != inputAsked {
		t.Errorf("after taking the yes back: %+v", q5)
	}
}

func TestATypingRequestIsBounded(t *testing.T) {
	f := newMsgFixture(t)
	for name, c := range map[string]struct {
		to, text string
		enter    bool
		want     int
	}{
		"itself":            {f.a2.ID, "x", false, http.StatusBadRequest},
		"nobody":            {"0000000000000000", "x", false, http.StatusNotFound},
		"an escape":         {f.a1.ID, "\x1b[31mx", false, http.StatusBadRequest},
		"nothing":           {f.a1.ID, "", false, http.StatusBadRequest},
		"too long":          {f.a1.ID, strings.Repeat("x", inputMaxText+1), false, http.StatusBadRequest},
		"by a unique title": {"b-one", "x", false, http.StatusCreated},
	} {
		if status, _ := f.askToType(t, f.a2.ID, c.to, c.text, c.enter); status != c.want {
			t.Errorf("%s: %d, want %d", name, status, c.want)
		}
	}
	// Three waiting is the most.
	for i := 0; i < inputPending; i++ {
		if status, _ := f.askToType(t, f.a1.ID, f.a2.ID, "x", false); status != http.StatusCreated {
			t.Fatalf("ask %d: %d", i, status)
		}
	}
	if status, _ := f.askToType(t, f.a1.ID, f.a2.ID, "x", false); status != http.StatusTooManyRequests {
		t.Errorf("a fourth waiting: %d", status)
	}
	if err := f.srv.DB.SetSessionExit(t.Context(), f.b1.ID, true, 0); err != nil {
		t.Fatal(err)
	}
	if status, _ := f.askToType(t, f.a2.ID, f.b1.ID, "x", false); status != http.StatusConflict {
		t.Errorf("an ended session: %d", status)
	}
}

// Nobody answered: it runs out, the asker is told, and nothing is typed.
func TestATypingRequestRunsOut(t *testing.T) {
	old := inputWait
	inputWait = 300 * time.Millisecond
	t.Cleanup(func() { inputWait = old })
	f := newMsgFixture(t)
	_, q := f.askToType(t, f.a1.ID, f.a2.ID, "TOO-LATE", false)
	_, got := meCall(t, f.ts, http.MethodGet, "/api/me/v1/input/"+q.ID+"?wait=2", f.a1.ID, f.tok[f.a1.ID], "")
	if !strings.Contains(string(got), `"status":"expired"`) {
		t.Fatalf("after the wait: %s", got)
	}
	if status, _ := f.answerInput(t, q.ID, "allow"); status/100 == 2 {
		t.Errorf("a yes after it ran out: %d", status)
	}
	if captureHas(t, f, f.a2, "TOO-LATE", 500*time.Millisecond) {
		t.Error("typed after it ran out")
	}
}

// TestAChatContactAnswersThroughTheSamePath: the bridge's answer is the
// owner's answer, once, and a request that ran out or was answered says
// which, as a page's would.
func TestAChatContactAnswersThroughTheSamePath(t *testing.T) {
	f := newMsgFixture(t)
	ctx := context.Background()
	_, q := f.askToType(t, f.a1.ID, f.a2.ID, "FROM-PHONE", true)
	st, err := f.srv.chatAnswerTyping(ctx, q.ID, "allow", "chat telegram me")
	if err != nil || st != inputTyped {
		t.Fatalf("the phone's yes: %q %v", st, err)
	}
	if !captureHas(t, f, f.a2, "FROM-PHONE", 5*time.Second) {
		t.Fatal("not typed after the phone said yes")
	}
	if _, err := f.srv.chatAnswerTyping(ctx, q.ID, "deny", "chat telegram me"); !errors.Is(err, chat.ErrTypingAnswered) {
		t.Errorf("a second answer: %v", err)
	}
	if code, _ := f.answerInput(t, q.ID, "allow"); code != http.StatusConflict {
		t.Errorf("the page after the phone: %d", code)
	}
	if _, err := f.srv.chatAnswerTyping(ctx, "no-such-request", "allow", "chat telegram me"); !errors.Is(err, chat.ErrTypingGone) {
		t.Errorf("an unknown request: %v", err)
	}
	if _, err := f.srv.chatAnswerTyping(ctx, q.ID, "type-it", "chat telegram me"); err == nil {
		t.Error("an answer that is not one of the three was taken")
	}
}
