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
