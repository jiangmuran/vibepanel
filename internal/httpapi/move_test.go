package httpapi

import (
	"context"
	"net/http"
	"testing"

	"github.com/jiangmuran/vibepanel/internal/session"
	"github.com/jiangmuran/vibepanel/internal/store"
)

// PATCH /api/sessions/{id} with a projectId is the sidebar's drop of a row
// into another project's group. What the store refuses has to arrive as a
// refusal the client can roll its optimistic move back on, and a refused move
// must take the rest of the request down with it.
func TestPatchSessionMovesItToAnotherProject(t *testing.T) {
	ts, srv := newTestServer(t)
	ctx := context.Background()
	for _, id := range []string{"pa", "pb"} {
		if _, err := srv.DB.CreateProject(ctx, id, id, t.TempDir()); err != nil {
			t.Fatal(err)
		}
	}
	tmp, err := srv.DB.CreateEphemeralProject(ctx, "pt", "pt", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []store.Session{
		{ID: "s1", ProjectID: "pa", TmuxName: "vp_s1", Title: "one", State: session.StateWorking},
		{ID: "t1", ProjectID: tmp.ID, TmuxName: "vp_t1", Title: "temp", State: session.StateWorking},
	} {
		if _, err := srv.DB.CreateSession(ctx, s); err != nil {
			t.Fatal(err)
		}
	}

	code, body := doJSON(t, ts, http.MethodPatch, "/api/sessions/s1", `{"projectId":"pb"}`)
	if code != http.StatusOK {
		t.Fatalf("move = %d: %s", code, body)
	}
	if s, _ := srv.DB.GetSession(ctx, "s1"); s.ProjectID != "pb" {
		t.Fatalf("s1 is in %s after a 200", s.ProjectID)
	}

	// Refused: 409, and the title sent beside it is not applied either.
	code, body = doJSON(t, ts, http.MethodPatch, "/api/sessions/s1", `{"projectId":"pt","title":"renamed"}`)
	if code != http.StatusConflict {
		t.Errorf("move into a temporary workspace = %d: %s, want 409", code, body)
	}
	if s, _ := srv.DB.GetSession(ctx, "s1"); s.ProjectID != "pb" || s.Title != "one" {
		t.Errorf("after a refused move s1 is in %s titled %q; want pb, \"one\"", s.ProjectID, s.Title)
	}
	if code, body := doJSON(t, ts, http.MethodPatch, "/api/sessions/t1", `{"projectId":"pa"}`); code != http.StatusConflict {
		t.Errorf("move out of a temporary workspace = %d: %s, want 409", code, body)
	}
	if code, body := doJSON(t, ts, http.MethodPatch, "/api/sessions/s1", `{"projectId":"nope"}`); code != http.StatusNotFound {
		t.Errorf("move into a project that does not exist = %d: %s, want 404", code, body)
	}
}
