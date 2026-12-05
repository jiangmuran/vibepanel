package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"testing"

	"github.com/jiangmuran/vibepanel/internal/store"
)

// ephemeralRows is the audit rows the ephemeral routes wrote.
func ephemeralRows(t *testing.T, srv *Server) []string {
	t.Helper()
	rows, err := srv.DB.RecentAuditPrefix(context.Background(), "ephemeral.", 20)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, r := range rows {
		out = append(out, r.Event+" "+r.Detail)
	}
	return out
}

func hasRow(rows []string, want string) bool {
	for _, r := range rows {
		if r == want {
			return true
		}
	}
	return false
}

// The whole shape: a workspace appears under the root with a project row and
// an audit line, a session started in it is ordinary, and throwing it away
// ends the session, removes the directory and the row, and says so.
func TestAnEphemeralWorkspaceComesAndGoesWhole(t *testing.T) {
	ts, srv := newTestServer(t)
	root := t.TempDir()
	srv.Cfg.EphemeralDir = root

	code, body := doJSON(t, ts, http.MethodPost, "/api/ephemeral", `{"title":"try the regex lib"}`)
	if code != http.StatusCreated {
		t.Fatalf("create = %d: %s", code, body)
	}
	var p store.Project
	if err := json.Unmarshal(body, &p); err != nil {
		t.Fatal(err)
	}
	if !p.Ephemeral || p.Name != "try the regex lib" {
		t.Fatalf("project: %+v", p)
	}
	entries, _ := os.ReadDir(root)
	if len(entries) != 1 || entries[0].Name() != "vp-"+p.ID {
		t.Fatalf("root holds %v, want one vp-%s directory", entries, p.ID)
	}
	dir := p.Path
	if fi, err := os.Stat(dir); err != nil || !fi.IsDir() {
		t.Fatalf("workspace directory: %v", err)
	}
	if !hasRow(ephemeralRows(t, srv), "ephemeral.created try the regex lib") {
		t.Error("no audit row for the creation")
	}

	// A session in it is an ordinary session, started the ordinary way.
	scode, sbody := doJSON(t, ts, http.MethodPost, "/api/sessions",
		`{"projectId":"`+p.ID+`","title":"sh","command":["sleep","57"]}`)
	if scode != http.StatusCreated {
		t.Fatalf("session in the workspace = %d: %s", scode, sbody)
	}
	var sess store.Session
	_ = json.Unmarshal(sbody, &sess)

	code, body = doJSON(t, ts, http.MethodDelete, "/api/ephemeral/"+p.ID, "")
	if code != http.StatusNoContent {
		t.Fatalf("destroy = %d: %s", code, body)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("the workspace directory survived: %v", err)
	}
	if _, err := srv.DB.GetProject(context.Background(), p.ID); err == nil {
		t.Fatal("the project row survived")
	}
	if _, err := srv.DB.GetSession(context.Background(), sess.ID); err == nil {
		t.Fatal("the session row survived")
	}
	rows := ephemeralRows(t, srv)
	if !hasRow(rows, "ephemeral.destroyed try the regex lib ("+dir+"), 1 session(s)") {
		t.Errorf("destroy audit rows: %v", rows)
	}
}

// The one door that deletes a directory on purpose does not open onto a
// project the panel did not make, and says so in the journal as well as the
// response.
func TestDestroyRefusesAProjectThatIsNotEphemeral(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.Cfg.EphemeralDir = t.TempDir()

	dir := t.TempDir()
	code, body := doJSON(t, ts, http.MethodPost, "/api/projects", `{"name":"mine","path":"`+dir+`"}`)
	if code != http.StatusCreated {
		t.Fatalf("create project = %d: %s", code, body)
	}
	var p store.Project
	_ = json.Unmarshal(body, &p)

	code, body = doJSON(t, ts, http.MethodDelete, "/api/ephemeral/"+p.ID, "")
	if code != http.StatusForbidden {
		t.Fatalf("destroy of a named project = %d: %s, want 403", code, body)
	}
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("the named project's directory was touched: %v", err)
	}
	if _, err := srv.DB.GetProject(context.Background(), p.ID); err != nil {
		t.Fatal("the named project's row was deleted")
	}
	found := false
	for _, r := range ephemeralRows(t, srv) {
		if r == "ephemeral.destroyed refused: mine is not an ephemeral workspace" {
			found = true
		}
	}
	if !found {
		t.Error("the refusal left no audit row")
	}
}

// The flag alone is not permission to delete a directory: a row flagged
// ephemeral whose path is not under the ephemeral root is refused, which is
// what stands between a restored or hand-edited database and a directory the
// panel would otherwise remove.
func TestDestroyRefusesAPathOutsideTheRoot(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.Cfg.EphemeralDir = t.TempDir()

	// Made through the store, the way a row from a restored backup would
	// arrive: flagged, but pointing somewhere the panel did not put it.
	outside := t.TempDir()
	p, err := srv.DB.CreateEphemeralProject(context.Background(), "feedfacefeedface", "drifted", outside)
	if err != nil {
		t.Fatal(err)
	}
	code, body := doJSON(t, ts, http.MethodDelete, "/api/ephemeral/"+p.ID, "")
	if code != http.StatusConflict {
		t.Fatalf("destroy of a drifted row = %d: %s, want 409", code, body)
	}
	if _, err := os.Stat(outside); err != nil {
		t.Fatalf("the directory outside the root was removed: %v", err)
	}
	if _, err := srv.DB.GetProject(context.Background(), p.ID); err != nil {
		t.Fatal("the row was deleted anyway")
	}
}

// An ephemeral workspace does not join the games named projects play: the
// idle rule never archives it and a pin or a position does not land on it.
func TestAnEphemeralWorkspaceStaysOutOfTheGames(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.Cfg.EphemeralDir = t.TempDir()

	code, body := doJSON(t, ts, http.MethodPost, "/api/ephemeral", `{}`)
	if code != http.StatusCreated {
		t.Fatalf("create = %d: %s", code, body)
	}
	var p store.Project
	_ = json.Unmarshal(body, &p)
	if p.Name != "ephemeral" {
		t.Errorf("default name: %q", p.Name)
	}

	// Pinning and positioning are no-ops on the row, not errors that suggest
	// the workspace is broken.
	if code, body := doJSON(t, ts, http.MethodPatch, "/api/projects/"+p.ID, `{"pinned":true}`); code != http.StatusNoContent && code != http.StatusNotFound {
		t.Fatalf("pinning an ephemeral workspace = %d: %s", code, body)
	}
	after, err := srv.DB.GetProject(context.Background(), p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after.Pinned {
		t.Error("an ephemeral workspace was pinned")
	}

	// The idle rule leaves it alone however old it is.
	archived, err := srv.DB.ArchiveIfIdle(context.Background(), p.ID, 1<<40)
	if err != nil {
		t.Fatal(err)
	}
	if archived {
		t.Error("the idle rule archived an ephemeral workspace")
	}
}
