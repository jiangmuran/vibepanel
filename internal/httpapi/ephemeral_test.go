package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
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
	all, _ := os.ReadDir(root)
	var entries []os.DirEntry
	for _, e := range all {
		if e.Name() != storageMarker {
			entries = append(entries, e)
		}
	}
	if len(entries) != 1 || !strings.HasSuffix(entries[0].Name(), "-"+p.ID[:6]) || filepath.Join(root, entries[0].Name()) != p.Path {
		t.Fatalf("root holds %v, want one MMDD-HHMM-%s directory at %s", entries, p.ID[:6], p.Path)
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

// The sweep: on at a day unless set off, and it throws away only what has
// actually gone quiet. A workspace with a session that printed inside the
// window is not quiet, however old its row is.
func TestTheSweepDeletesOnlyWorkspacesPastTheirHours(t *testing.T) {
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

	// On by default, at a day.
	if h := srv.ephemeralIdleHours(context.Background()); h != 24 {
		t.Fatalf("default kept hours = %d, want 24", h)
	}
	// Off when set off: nothing happens however old.
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/ephemeral-idle", `{"hours":0}`); code != http.StatusOK {
		t.Fatalf("set idle off = %d: %s", code, body)
	}
	if n := srv.ephemeralExpiredOnce(context.Background(), time.Now()); n != 0 {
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
	if n := srv.ephemeralExpiredOnce(context.Background(), time.Now()); n != 1 {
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
		if r == "ephemeral.destroyed quiet ("+quiet.Path+"), 0 session(s), kept 6h after it ended" {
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

// newWorkspace makes a workspace through the route and returns it.
func newWorkspace(t *testing.T, ts *httptest.Server) store.Project {
	t.Helper()
	code, body := doJSON(t, ts, http.MethodPost, "/api/ephemeral", `{}`)
	if code != http.StatusCreated {
		t.Fatalf("create = %d: %s", code, body)
	}
	var p store.Project
	if err := json.Unmarshal(body, &p); err != nil {
		t.Fatal(err)
	}
	return p
}

// startIn starts a session in a project and returns it.
func startIn(t *testing.T, ts *httptest.Server, projectID, title string, scratch bool) store.Session {
	t.Helper()
	req := fmt.Sprintf(`{"projectId":%q,"title":%q,"command":["sleep","57"],"scratch":%v}`, projectID, title, scratch)
	code, body := doJSON(t, ts, http.MethodPost, "/api/sessions", req)
	if code != http.StatusCreated {
		t.Fatalf("session = %d: %s", code, body)
	}
	var sess store.Session
	if err := json.Unmarshal(body, &sess); err != nil {
		t.Fatal(err)
	}
	return sess
}

// Ending a temporary workspace's last agent session deletes nothing: the
// directory and the row stay for the kept hours, the clock starts at the end,
// and the shells beside the agent go with it. One that still has an agent is
// left alone, and a named project's last session ending touches nothing.
func TestEndingTheLastSessionKeepsTheDirectory(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.Cfg.EphemeralDir = t.TempDir()
	ctx := context.Background()

	p := newWorkspace(t, ts)
	a := startIn(t, ts, p.ID, "agent a", false)
	b := startIn(t, ts, p.ID, "agent b", false)
	shell := startIn(t, ts, p.ID, "shell", true)
	ageProject(t, srv, p.ID)

	if code, body := doJSON(t, ts, http.MethodDelete, "/api/sessions/"+a.ID, ""); code != http.StatusNoContent {
		t.Fatalf("end a = %d: %s", code, body)
	}
	if alive, _ := srv.Tmux.Has(ctx, shell.TmuxName); !alive {
		t.Fatal("the scratch shell ended while an agent was still in the workspace")
	}
	if got, _ := srv.DB.GetProject(ctx, p.ID); got.LastActiveAt != 1 {
		t.Fatal("the clock started while an agent was still in the workspace")
	}

	if code, body := doJSON(t, ts, http.MethodDelete, "/api/sessions/"+b.ID, ""); code != http.StatusNoContent {
		t.Fatalf("end b = %d: %s", code, body)
	}
	if _, err := os.Stat(p.Path); err != nil {
		t.Fatalf("ending the last session removed the directory: %v", err)
	}
	got, err := srv.DB.GetProject(ctx, p.ID)
	if err != nil || !got.Ephemeral {
		t.Fatalf("the workspace row after its last session = %+v, %v", got, err)
	}
	if time.Since(time.Unix(got.LastActiveAt, 0)) > time.Minute {
		t.Fatal("ending the last session did not start the clock")
	}
	if alive, _ := srv.Tmux.Has(ctx, shell.TmuxName); alive {
		t.Fatal("the scratch shell outlived the last agent")
	}
	// Ended just now, so the sweep at a day leaves it.
	if n := srv.ephemeralExpiredOnce(ctx, time.Now()); n != 0 {
		t.Fatalf("the sweep took a workspace that ended just now (%d)", n)
	}
	// A day later it goes.
	if n := srv.ephemeralExpiredOnce(ctx, time.Now().Add(25*time.Hour)); n != 1 {
		t.Fatalf("a day after it ended the sweep took %d, want 1", n)
	}
	if _, err := os.Stat(p.Path); !os.IsNotExist(err) {
		t.Fatalf("the directory outlived its kept hours: %v", err)
	}

	// A named project keeps its row when its last session ends.
	dir := t.TempDir()
	code, body := doJSON(t, ts, http.MethodPost, "/api/projects", `{"name":"mine","path":"`+dir+`"}`)
	if code != http.StatusCreated {
		t.Fatalf("create project = %d: %s", code, body)
	}
	var named store.Project
	_ = json.Unmarshal(body, &named)
	only := startIn(t, ts, named.ID, "only", false)
	if code, body := doJSON(t, ts, http.MethodDelete, "/api/sessions/"+only.ID, ""); code != http.StatusNoContent {
		t.Fatalf("end only = %d: %s", code, body)
	}
	if _, err := srv.DB.GetProject(ctx, named.ID); err != nil {
		t.Fatal("a named project went with its last session")
	}
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("a named project's directory was touched: %v", err)
	}
}

// Keep is the way out: the flag goes, the name is what the work turned out
// to be, the directory stays where it is, and from then on neither the last
// session's end nor the dispose door will remove it.
func TestKeepMakesATemporaryWorkspaceAProject(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.Cfg.EphemeralDir = t.TempDir()
	ctx := context.Background()

	p := newWorkspace(t, ts)
	sess := startIn(t, ts, p.ID, "regex probe", false)

	code, body := doJSON(t, ts, http.MethodPost, "/api/ephemeral/"+p.ID+"/keep", `{}`)
	if code != http.StatusOK {
		t.Fatalf("keep = %d: %s", code, body)
	}
	var kept store.Project
	_ = json.Unmarshal(body, &kept)
	if kept.Ephemeral || kept.Name != "regex probe" || kept.Path != p.Path {
		t.Fatalf("kept: %+v", kept)
	}
	if !hasRow(ephemeralRows(t, srv), "ephemeral.kept regex probe ("+p.Path+")") {
		t.Errorf("audit rows: %v", ephemeralRows(t, srv))
	}

	if code, body := doJSON(t, ts, http.MethodDelete, "/api/sessions/"+sess.ID, ""); code != http.StatusNoContent {
		t.Fatalf("end = %d: %s", code, body)
	}
	if _, err := os.Stat(p.Path); err != nil {
		t.Fatalf("a kept project's directory went with its last session: %v", err)
	}
	if code, _ := doJSON(t, ts, http.MethodDelete, "/api/ephemeral/"+p.ID, ""); code != http.StatusForbidden {
		t.Fatalf("dispose of a kept project = %d, want 403", code)
	}
	if code, _ := doJSON(t, ts, http.MethodPost, "/api/ephemeral/"+p.ID+"/keep", `{}`); code != http.StatusConflict {
		t.Fatalf("keep twice = %d, want 409", code)
	}
	if _, err := srv.DB.GetProject(ctx, p.ID); err != nil {
		t.Fatal(err)
	}
}

// ageProject makes a project and its note look untouched since the epoch,
// the way a weekend would; through a handle of its own, for the reason the
// idle sweep test gives.
func ageProject(t *testing.T, srv *Server, id string) {
	t.Helper()
	db, err := sql.Open("sqlite", config.Config{DataDir: srv.Cfg.DataDir}.DBPath()+"?_txlock=immediate")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, q := range []string{
		`UPDATE projects SET created_at = 1, last_active_at = 1 WHERE id = ?`,
		`UPDATE notes SET updated_at = 1 WHERE project_id = ?`,
		`UPDATE sessions SET created_at = 1, last_output_at = 1, state_changed_at = 1 WHERE project_id = ?`,
	} {
		if _, err := db.Exec(q, id); err != nil {
			t.Fatal(err)
		}
	}
}

// A keep that lands before a dispose wins: the dispose re-reads the row
// under the lock, finds an ordinary project, and removes nothing. (The first
// version removed the directory and only then found the kept row.)
func TestADisposeAfterAKeepRemovesNothing(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.Cfg.EphemeralDir = t.TempDir()
	p := newWorkspace(t, ts)
	sess := startIn(t, ts, p.ID, "work", false)
	if code, body := doJSON(t, ts, http.MethodPost, "/api/ephemeral/"+p.ID+"/keep", `{}`); code != http.StatusOK {
		t.Fatalf("keep = %d: %s", code, body)
	}
	err := srv.disposeEphemeral(context.Background(), p.ID, "", "", "idle 24h")
	if !errors.Is(err, errNotEphemeral) {
		t.Fatalf("dispose after keep = %v, want errNotEphemeral", err)
	}
	if _, err := os.Stat(p.Path); err != nil {
		t.Fatalf("the kept directory was removed: %v", err)
	}
	if alive, _ := srv.Tmux.Has(context.Background(), sess.TmuxName); !alive {
		t.Fatal("the kept project's session was ended")
	}
}

// A temporary directory somebody also added as a project of their own is
// theirs too: the workspace goes, the directory stays, and the journal says
// why.
func TestADirectoryAnotherProjectUsesIsKept(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.Cfg.EphemeralDir = t.TempDir()
	p := newWorkspace(t, ts)
	sess := startIn(t, ts, p.ID, "work", false)
	if _, err := srv.DB.CreateProject(context.Background(), "abababababababab", "mine", p.Path); err != nil {
		t.Fatal(err)
	}
	if code, body := doJSON(t, ts, http.MethodDelete, "/api/sessions/"+sess.ID, ""); code != http.StatusNoContent {
		t.Fatalf("end = %d: %s", code, body)
	}
	if code, body := doJSON(t, ts, http.MethodDelete, "/api/ephemeral/"+p.ID, ""); code != http.StatusNoContent {
		t.Fatalf("delete now = %d: %s", code, body)
	}
	if _, err := srv.DB.GetProject(context.Background(), p.ID); err == nil {
		t.Fatal("the workspace row survived")
	}
	if _, err := os.Stat(p.Path); err != nil {
		t.Fatalf("a directory another project uses was removed: %v", err)
	}
	if !hasRow(ephemeralRows(t, srv), "ephemeral.destroyed "+p.Name+" ("+p.Path+"), 0 session(s), directory kept: also project mine") {
		t.Errorf("audit rows: %v", ephemeralRows(t, srv))
	}
}

// A running agent is never swept, whatever state it is in and however long
// it has been quiet. One whose process exited is not running, and a
// workspace with only a scratch shell left has ended too.
func TestTheSweepLeavesARunningAgentAlone(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.Cfg.EphemeralDir = t.TempDir()
	running := newWorkspace(t, ts)
	rs := startIn(t, ts, running.ID, "asks", false)
	if code, body := doJSON(t, ts, http.MethodPatch, "/api/sessions/"+rs.ID, `{"state":"done"}`); code >= 300 {
		t.Fatalf("set done = %d: %s", code, body)
	}
	exited := newWorkspace(t, ts)
	es := startIn(t, ts, exited.ID, "crashed", false)
	shellOnly := newWorkspace(t, ts)
	startIn(t, ts, shellOnly.ID, "shell", true)
	for _, p := range []store.Project{running, exited, shellOnly} {
		ageProject(t, srv, p.ID)
	}
	db, err := sql.Open("sqlite", config.Config{DataDir: srv.Cfg.DataDir}.DBPath()+"?_txlock=immediate")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE sessions SET exited = 1 WHERE id = ?`, es.ID); err != nil {
		t.Fatal(err)
	}
	db.Close()

	if n := srv.ephemeralExpiredOnce(context.Background(), time.Now()); n != 2 {
		t.Fatalf("swept %d, want 2", n)
	}
	if _, err := os.Stat(running.Path); err != nil {
		t.Fatalf("a running agent's directory was swept: %v", err)
	}
	for _, p := range []store.Project{exited, shellOnly} {
		if _, err := os.Stat(p.Path); !os.IsNotExist(err) {
			t.Errorf("%s survived: %v", p.Name, err)
		}
	}
}

// An agent whose process has exited is not running: ending the one live
// agent beside it ends the workspace, and its clock starts.
func TestAnExitedAgentDoesNotHoldTheWorkspaceOpen(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.Cfg.EphemeralDir = t.TempDir()
	ctx := context.Background()
	p := newWorkspace(t, ts)
	dead := startIn(t, ts, p.ID, "crashed", false)
	live := startIn(t, ts, p.ID, "working", false)
	ageProject(t, srv, p.ID)
	db, err := sql.Open("sqlite", config.Config{DataDir: srv.Cfg.DataDir}.DBPath()+"?_txlock=immediate")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE sessions SET exited = 1 WHERE id = ?`, dead.ID); err != nil {
		t.Fatal(err)
	}
	db.Close()
	if code, body := doJSON(t, ts, http.MethodDelete, "/api/sessions/"+live.ID, ""); code != http.StatusNoContent {
		t.Fatalf("end = %d: %s", code, body)
	}
	got, _ := srv.DB.GetProject(ctx, p.ID)
	if time.Since(time.Unix(got.LastActiveAt, 0)) > time.Minute {
		t.Fatal("an exited agent kept the workspace from ending")
	}
}

// An agent that ends by itself starts the kept hours, as one ended through
// the panel does. A state change already touches the project, so the case
// this is for is the one without one: an agent long since done whose process
// is then gone (a reboot). Its clock was its last activity, so it was swept
// at the next pass without ever showing a countdown.
func TestAnAgentThatEndsOnItsOwnStartsTheClock(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.Cfg.EphemeralDir = t.TempDir()
	ctx := context.Background()
	p := newWorkspace(t, ts)
	sess := startIn(t, ts, p.ID, "finished", false)
	if err := srv.pollOnce(ctx); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", config.Config{DataDir: srv.Cfg.DataDir}.DBPath()+"?_txlock=immediate")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE sessions SET state = 'done' WHERE id = ?`, sess.ID); err != nil {
		t.Fatal(err)
	}
	db.Close()
	ageProject(t, srv, p.ID)
	if err := srv.Tmux.Kill(ctx, sess.TmuxName); err != nil {
		t.Fatal(err)
	}
	if err := srv.pollOnce(ctx); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		got, err := srv.DB.GetProject(ctx, p.ID)
		if err != nil {
			t.Fatal(err)
		}
		if time.Since(time.Unix(got.LastActiveAt, 0)) < time.Minute {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the agent was gone and the workspace's kept hours did not start")
		}
		time.Sleep(50 * time.Millisecond)
	}
	if n := srv.ephemeralExpiredOnce(ctx, time.Now()); n != 0 {
		t.Fatalf("a workspace whose agent just ended was swept (%d)", n)
	}
}

// A workspace in a directory that is no longer one of the panel's roots --
// the marker removed by hand, the root flag changed -- is not deleted, and
// does not stay a temporary workspace counting down to a deletion that
// cannot happen: it becomes an ordinary project, by the sweep or the button.
func TestAWorkspaceOutsideTheRootsBecomesAProject(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.Cfg.EphemeralDir = t.TempDir()
	ctx := context.Background()
	stray := t.TempDir()
	mk := func(id string) store.Project {
		dir := filepath.Join(stray, "vp-"+id)
		if err := os.Mkdir(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "work.txt"), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		p, err := srv.DB.CreateEphemeralProject(ctx, id, id, dir)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	swept := mk("1111222233334444")
	ageProject(t, srv, swept.ID)
	if n := srv.ephemeralExpiredOnce(ctx, time.Now()); n != 0 {
		t.Fatalf("the sweep reported %d deleted", n)
	}
	got, err := srv.DB.GetProject(ctx, swept.ID)
	if err != nil || got.Ephemeral {
		t.Fatalf("after the sweep: %+v %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(swept.Path, "work.txt")); err != nil {
		t.Fatal("the sweep deleted a directory outside the roots")
	}

	pressed := mk("5555666677778888")
	code, body := doJSON(t, ts, http.MethodDelete, "/api/ephemeral/"+pressed.ID, "")
	if code != http.StatusConflict || !strings.Contains(string(body), codeEphemeralOutsideRoot) {
		t.Fatalf("delete = %d: %s", code, body)
	}
	if got, err := srv.DB.GetProject(ctx, pressed.ID); err != nil || got.Ephemeral {
		t.Fatalf("after the refused delete: %+v %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(pressed.Path, "work.txt")); err != nil {
		t.Fatal("the button deleted a directory outside the roots")
	}
}

// A regular project registered through a symlink pointing at or inside a
// temporary workspace keeps its files when the temporary workspace is deleted.
func TestDisposingEphemeralPreservesProjectRegisteredViaSymlink(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.Cfg.EphemeralDir = t.TempDir()
	ws := newWorkspace(t, ts)
	sub := filepath.Join(ws.Path, "sub")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	keepFile := filepath.Join(sub, "precious.txt")
	if err := os.WriteFile(keepFile, []byte("keep me"), 0o600); err != nil {
		t.Fatal(err)
	}
	sym := filepath.Join(t.TempDir(), "via-symlink")
	if err := os.Symlink(sub, sym); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.DB.CreateProject(context.Background(), "proj-sym", "linked", sym); err != nil {
		t.Fatal(err)
	}
	if code, body := doJSON(t, ts, http.MethodDelete, "/api/ephemeral/"+ws.ID, ""); code != http.StatusNoContent {
		t.Fatalf("delete ephemeral = %d: %s", code, body)
	}
	if _, err := os.Stat(keepFile); err != nil {
		t.Fatalf("disposing ephemeral removed a symlinked project's file: %v", err)
	}
}
