package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/jiangmuran/vibepanel/internal/config"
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
	if p.Name == "ephemeral" || len(p.Name) == 0 {
		t.Errorf("default name: %q, want the creation time, not a word five times over", p.Name)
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

// The sweep: off unless set, and when set it throws away only what has
// actually gone quiet. A workspace with a session that printed inside the
// window is not quiet, however old its row is.
func TestTheIdleSweepThrowsAwayOnlyQuietWorkspaces(t *testing.T) {
	ts, srv := newTestServer(t)
	root := t.TempDir()
	srv.Cfg.EphemeralDir = root

	quietDir := filepath.Join(root, "vp-1234567890abcdef")
	if err := os.Mkdir(quietDir, 0o755); err != nil {
		t.Fatal(err)
	}
	quiet, err := srv.DB.CreateEphemeralProject(context.Background(), "1234567890abcdef", "quiet", quietDir)
	if err != nil {
		t.Fatal(err)
	}
	// The DB rows are stamped "now"; age them past a six-hour cutoff by hand,
	// the way a weekend would. Through the panel's own DB handle: no test
	// helper exists for lying about a project's age, and none should.
	{
		db, err := sql.Open("sqlite", config.Config{DataDir: srv.Cfg.DataDir}.DBPath()+"?_txlock=immediate")
		if err != nil {
			t.Fatal(err)
		}
		stmts := []string{
			`UPDATE projects SET created_at = 1, last_active_at = 1 WHERE id = ?`,
			// The note row is born stamped "now" and counts as a touch; age
			// it too, or the workspace is not idle however old it is.
			`UPDATE notes SET updated_at = 1 WHERE project_id = ?`,
		}
		for _, q := range stmts {
			if _, err := db.Exec(q, quiet.ID); err != nil {
				t.Fatal(err)
			}
		}
		db.Close()
	}
	freshDir := filepath.Join(root, "vp-fedcbafedcba1234")
	if err := os.Mkdir(freshDir, 0o755); err != nil {
		t.Fatal(err)
	}
	fresh, err := srv.DB.CreateEphemeralProject(context.Background(), "fedcbafedcba1234", "fresh", freshDir)
	if err != nil {
		t.Fatal(err)
	}

	// Off by default: nothing happens.
	if n := srv.ephemeralIdleOnce(context.Background(), time.Now()); n != 0 {
		t.Fatalf("sweep ran while off, disposed %d", n)
	}
	if _, err := srv.DB.GetProject(context.Background(), quiet.ID); err != nil {
		t.Fatal("the off sweep disposed of something")
	}

	// Set to six hours: the aged one goes, the fresh one stays.
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/ephemeral-idle", `{"hours":6}`); code != http.StatusOK {
		t.Fatalf("set idle hours = %d: %s", code, body)
	}
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/ephemeral-idle", `{"hours":5}`); code != http.StatusBadRequest {
		t.Fatalf("an off-list value was accepted: %d %s", code, body)
	}
	if n := srv.ephemeralIdleOnce(context.Background(), time.Now()); n != 1 {
		t.Fatalf("sweep disposed %d, want 1", n)
	}
	if _, err := srv.DB.GetProject(context.Background(), quiet.ID); err == nil {
		t.Error("the quiet workspace survived the sweep")
	}
	if _, err := srv.DB.GetProject(context.Background(), fresh.ID); err != nil {
		t.Error("the fresh workspace was swept")
	}
	found := false
	for _, r := range ephemeralRows(t, srv) {
		if r == "ephemeral.destroyed quiet ("+quiet.Path+"), 0 session(s), idle 6h" {
			found = true
		}
	}
	if !found {
		t.Error("the sweep left no audit row naming the reason")
	}
}

// The workspace takes its first session's title once one arrives, and only
// while its name is still the default: the agent names the task, the
// workspace follows, and nothing anybody named by hand is stomped.
func TestAWorkspaceTakesItsFirstSessionTitle(t *testing.T) {
	_, srv := newTestServer(t)
	srv.Cfg.EphemeralDir = t.TempDir()

	dir := filepath.Join(srv.Cfg.EphemeralRoot(), "vp-aaaabbbbccccdddd")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	created, err := srv.DB.CreateEphemeralProject(context.Background(), "aaaabbbbccccdddd", "", dir)
	if err != nil {
		t.Fatal(err)
	}
	// The create route names a workspace from the same clock that stamps it;
	// here the stamp is already in the row, so align to it rather than to a
	// second boundary the test cannot control.
	p, err := srv.DB.GetProject(context.Background(), created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if p.Name == "" {
		if err := srv.DB.RenameProject(context.Background(), p.ID, ephemeralDefaultName(p.CreatedAt)); err != nil {
			t.Fatal(err)
		}
	}

	// While default: the title lands.
	srv.nameWorkspaceFromSession(context.Background(), p.ID, "try the regex lib")
	after, err := srv.DB.GetProject(context.Background(), p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after.Name != "try the regex lib" {
		t.Fatalf("name after the first title: %q", after.Name)
	}

	// Not default any more: a second title does not stomp it.
	srv.nameWorkspaceFromSession(context.Background(), p.ID, "something else")
	after, err = srv.DB.GetProject(context.Background(), p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after.Name != "try the regex lib" {
		t.Fatalf("name was stomped: %q", after.Name)
	}

	// A named project is never touched by the hook.
	named, err := srv.DB.CreateProject(context.Background(), "1111222233334444", "mine", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.nameWorkspaceFromSession(context.Background(), named.ID, "a title")
	after, err = srv.DB.GetProject(context.Background(), named.ID)
	if err != nil || after.Name != "mine" {
		t.Fatalf("a named project was renamed: %q %v", after.Name, err)
	}
}
