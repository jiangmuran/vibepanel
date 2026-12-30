package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The chat assistant's server stays read-only: none of a session's message
// tools is in its list, so adding one there is a visible decision.
func TestTheAssistantsToolsAreNotASessionsTools(t *testing.T) {
	chat := map[string]bool{}
	for _, tool := range (&mcpClient{}).toolList() {
		chat[tool.Name] = true
	}
	for _, tool := range (&meTools{}).toolList() {
		if chat[tool.Name] {
			t.Errorf("%s is in both lists", tool.Name)
		}
	}
	for name := range chat {
		if strings.Contains(name, "send") || strings.Contains(name, "block") || strings.Contains(name, "reject") {
			t.Errorf("the assistant's server has %s", name)
		}
	}
}

// A tool's answer is what the panel said, not the zero value it had before
// the request was made.
func TestAMessageToolAnswersWithThePanelsReply(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Vibepanel-Session") != "s1" || r.Header.Get("Authorization") != "Bearer tok" {
			http.Error(w, `{"error":"no"}`, http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/api/me/v1/peers":
			_, _ = w.Write([]byte(`{"peers":[{"id":"s2","title":"the other half"}]}`))
		case "/api/me/v1/msg/wait":
			_, _ = w.Write([]byte(`[{"seq":3,"id":"m1","text":"line"}]`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	tools := &meTools{c: &meClient{base: srv.URL, session: "s1", token: "tok", http: srv.Client()}}
	for name, want := range map[string]string{"list_peers": "the other half", "wait_for_message": `"line"`} {
		res, rerr := tools.callTool(context.Background(), name, json.RawMessage(`{}`))
		if rerr != nil {
			t.Fatal(rerr)
		}
		b, _ := json.Marshal(res)
		if !strings.Contains(string(b), strings.ReplaceAll(want, `"`, `\"`)) && !strings.Contains(string(b), want) {
			t.Errorf("%s answered %s", name, b)
		}
	}
}

// What a program prints becomes lines the panel takes: escapes out, a
// carriage return a break, other controls out, long lines in pieces.
func TestAPipeSendsWhatAProgramPrints(t *testing.T) {
	got := pipeLines("\x1b[31mred\x1b[0m and \x1b]0;title\x07plain\rprogress 50%\x08\n")
	if len(got) != 2 || got[0] != "red and plain" || got[1] != "progress 50%" {
		t.Fatalf("%q", got)
	}
	long := pipeLines(strings.Repeat("字", 8001) + "\n")
	if len(long) != 2 || len([]rune(long[0])) != 8000 || long[1] != "字" {
		t.Fatalf("a long line: %d pieces", len(long))
	}
	if blank := pipeLines("  \t \n"); len(blank) != 0 {
		t.Fatalf("a blank line: %q", blank)
	}
}

// Help is help everywhere, and never taken for an id.
func TestAFlagIsNeverATarget(t *testing.T) {
	for _, sub := range []string{"pipe", "block", "unblock"} {
		if _, err := oneTarget(sub, []string{"--help"}); err != errHelped {
			t.Fatalf("%s --help: %v", sub, err)
		}
		if _, err := oneTarget(sub, []string{"-x"}); err == nil || err == errHelped {
			t.Fatalf("%s -x taken as an id", sub)
		}
	}
	if err := cmdMe([]string{"msg", "help"}); err != nil {
		t.Fatalf("help without a session's environment: %v", err)
	}
}

// From a shell inside a session, `session send` asks through the session's
// door and waits for the owner's answer; the owner's route is never called.
func TestSessionSendInsideASessionAsks(t *testing.T) {
	for _, c := range []struct {
		answer, wantErr string
	}{{"done", ""}, {"denied", "said no"}, {"expired", "nobody answered"}} {
		var owner, asked bool
		var body map[string]any
		polls := 0
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/api/me/v1/input":
				asked = r.Header.Get("X-Vibepanel-Session") == "s1"
				_ = json.NewDecoder(r.Body).Decode(&body)
				w.WriteHeader(http.StatusCreated)
				_, _ = w.Write([]byte(`{"id":"q1","toTitle":"other","text":"1","enter":true,"status":"pending","expiresAt":9999999999}`))
			case r.URL.Path == "/api/me/v1/input/q1":
				polls++
				status := "pending"
				if polls > 1 {
					status = c.answer
				}
				_, _ = w.Write([]byte(`{"id":"q1","toTitle":"other","status":"` + status + `"}`))
			default:
				owner = true
				http.NotFound(w, r)
			}
		}))
		t.Setenv("VIBEPANEL_SESSION_ID", "s1")
		t.Setenv("VIBEPANEL_TOKEN", "tok")
		t.Setenv("VIBEPANEL_URL", srv.URL)
		t.Setenv("VIBEPANEL_CLI_URL", srv.URL)
		err := run([]string{"session", "send", "s2", "1", "--enter"})
		srv.Close()
		if owner || !asked || body["to"] != "s2" || body["text"] != "1" || body["enter"] != true {
			t.Fatalf("%s: owner route %v, asked %v, body %v", c.answer, owner, asked, body)
		}
		if polls < 2 {
			t.Errorf("%s: did not wait for the answer", c.answer)
		}
		if (c.wantErr == "") != (err == nil) || (err != nil && !strings.Contains(err.Error(), c.wantErr)) {
			t.Errorf("%s: %v", c.answer, err)
		}
	}
}

// TestMCPOutsideASessionListsNothing: the settings page writes this server
// into Codex's config.toml for every Codex, and one in an ordinary terminal
// gets a server with no tools rather than a failure on every start.
func TestMCPOutsideASessionListsNothing(t *testing.T) {
	m := &meTools{}
	if got := m.toolList(); len(got) != 0 {
		t.Fatalf("outside a session: %d tools", len(got))
	}
	if _, err := m.callTool(context.Background(), "send_message", []byte(`{}`)); err == nil {
		t.Fatal("a call outside a session was taken")
	}
}

// A reply goes where its original came from; a program's, which writes on
// the person's token, to the person.
func TestAReplyGoesBackToWhoeverWrote(t *testing.T) {
	for _, c := range []struct{ fromKind, fromID, toKind, toID, want string }{
		{"program", "tok1", "session", "s1", "you"},
		{"owner", "", "session", "s1", "you"},
		{"session", "s2", "session", "s1", "s2"},
		{"session", "s1", "session", "s2", "s2"},
		{"session", "s1", "owner", "", "you"},
	} {
		var sent map[string]string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/api/me/v1/msg":
				b, _ := json.Marshal([]map[string]string{{"id": "m1", "fromKind": c.fromKind, "fromId": c.fromID, "toKind": c.toKind, "toId": c.toID}})
				_, _ = w.Write(b)
			case r.Method == http.MethodPost && r.URL.Path == "/api/me/v1/msg":
				_ = json.NewDecoder(r.Body).Decode(&sent)
				w.WriteHeader(http.StatusCreated)
				_, _ = w.Write([]byte(`{"id":"m2","status":"delivered"}`))
			default:
				http.NotFound(w, r)
			}
		}))
		cl := &meClient{base: srv.URL, session: "s1", token: "tok", http: srv.Client()}
		if err := meMsgSend(context.Background(), cl, "reply", []string{"m1", "the answer"}); err != nil {
			t.Errorf("from %s %s: %v", c.fromKind, c.fromID, err)
		}
		srv.Close()
		if sent["to"] != c.want || sent["replyTo"] != "m1" {
			t.Errorf("from %s %s to %s %s: sent %v, want to %s", c.fromKind, c.fromID, c.toKind, c.toID, sent, c.want)
		}
	}
}
