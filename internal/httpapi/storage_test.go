package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// getStorage reads the settings section.
func getStorage(t *testing.T, srv *Server) StorageView {
	t.Helper()
	return srv.storageView(context.Background())
}

// A directory with somebody's files in it is never taken over: the panel
// deletes in these places, and "older than a week" in ~/Downloads is half of
// somebody's downloads. An empty one is, and is marked.
func TestOnlyAnEmptyDirectoryIsTakenOver(t *testing.T) {
	ts, srv := newTestServer(t)
	busy := t.TempDir()
	if err := os.WriteFile(filepath.Join(busy, "holiday.jpg"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/storage/pasted", fmt.Sprintf(`{"dir":%q}`, busy)); code != http.StatusBadRequest {
		t.Fatalf("a directory with files in it = %d: %s", code, body)
	}
	if hasMarker(busy) {
		t.Fatal("a refused directory was marked")
	}
	if got := getStorage(t, srv).Pasted; got.Source != "default" {
		t.Fatalf("after a refusal the pasted files go to %+v", got)
	}

	fresh := filepath.Join(t.TempDir(), "big disk", "pasted")
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/storage/pasted", fmt.Sprintf(`{"dir":%q}`, fresh)); code != http.StatusOK {
		t.Fatalf("a new directory = %d: %s", code, body)
	}
	if !hasMarker(fresh) {
		t.Fatal("the directory taken over has no marker")
	}
	got := getStorage(t, srv).Pasted
	if got.Source != "setting" || got.Dir != fresh || got.FS == nil || got.FS.Total == 0 {
		t.Fatalf("pasted = %+v", got)
	}
	// Choosing it again is fine: it is the panel's now, files and all.
	if err := os.WriteFile(filepath.Join(fresh, "paste.png"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/storage/pasted", fmt.Sprintf(`{"dir":%q}`, fresh)); code != http.StatusOK {
		t.Fatalf("the panel's own directory again = %d: %s", code, body)
	}
	if code, _ := doJSON(t, ts, http.MethodPut, "/api/settings/storage/pasted", `{"dir":"relative/dir"}`); code != http.StatusBadRequest {
		t.Fatalf("a relative path = %d", code)
	}
	if code, _ := doJSON(t, ts, http.MethodPut, "/api/settings/storage/elsewhere", `{"dir":""}`); code != http.StatusNotFound {
		t.Fatalf("an unknown kind = %d", code)
	}
}

// The marker is also what says the disk is there: an unmounted disk leaves an
// empty mount point, and the panel goes back to the default rather than
// writing into the root filesystem underneath.
func TestAMissingMarkerFallsBackToTheDefault(t *testing.T) {
	ts, srv := newTestServer(t)
	dir := filepath.Join(t.TempDir(), "mnt")
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/storage/temp", fmt.Sprintf(`{"dir":%q}`, dir)); code != http.StatusOK {
		t.Fatalf("set = %d: %s", code, body)
	}
	if err := os.Remove(filepath.Join(dir, storageMarker)); err != nil {
		t.Fatal(err)
	}
	got := getStorage(t, srv).Temp
	if got.Source != "default" || got.Dir != srv.Cfg.EphemeralRoot() || got.Problem == "" {
		t.Fatalf("temp with its marker gone = %+v", got)
	}
}

// Two kinds never share a directory, and temporary sessions never go inside
// the data directory.
func TestStorageLocationsDoNotOverlap(t *testing.T) {
	ts, srv := newTestServer(t)
	inside := filepath.Join(srv.Cfg.DataDir, "temp")
	if code, _ := doJSON(t, ts, http.MethodPut, "/api/settings/storage/temp", fmt.Sprintf(`{"dir":%q}`, inside)); code != http.StatusBadRequest {
		t.Fatalf("temp inside the data dir = %d", code)
	}
	shared := filepath.Join(t.TempDir(), "both")
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/storage/pasted", fmt.Sprintf(`{"dir":%q}`, shared)); code != http.StatusOK {
		t.Fatalf("pasted = %d: %s", code, body)
	}
	if code, _ := doJSON(t, ts, http.MethodPut, "/api/settings/storage/temp", fmt.Sprintf(`{"dir":%q}`, filepath.Join(shared, "x"))); code != http.StatusBadRequest {
		t.Fatalf("temp inside pasted = %d", code)
	}
}

// Moving the temporary-session root: new workspaces go to the new place, and
// one made before the move is still deleted where it is -- its own parent is
// the root it is checked against.
func TestATemporaryWorkspaceIsDeletedWhereverItWasMade(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.Cfg.EphemeralDir = t.TempDir()
	before := newWorkspace(t, ts)

	moved := filepath.Join(t.TempDir(), "scratch")
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/storage/temp", fmt.Sprintf(`{"dir":%q}`, moved)); code != http.StatusOK {
		t.Fatalf("move = %d: %s", code, body)
	}
	after := newWorkspace(t, ts)
	if filepath.Dir(after.Path) != moved {
		t.Fatalf("a new workspace went to %s, want under %s", after.Path, moved)
	}
	for _, p := range []string{before.ID, after.ID} {
		if code, body := doJSON(t, ts, http.MethodDelete, "/api/ephemeral/"+p, ""); code != http.StatusNoContent {
			t.Fatalf("delete %s = %d: %s", p, code, body)
		}
	}
	for _, dir := range []string{before.Path, after.Path} {
		if _, err := os.Stat(dir); !os.IsNotExist(err) {
			t.Errorf("%s survived: %v", dir, err)
		}
	}
	// A workspace whose directory's parent is not one the panel owns is
	// refused, marker or not anywhere above it.
	stray := filepath.Join(t.TempDir(), "mine")
	if err := os.Mkdir(stray, 0o755); err != nil {
		t.Fatal(err)
	}
	p, err := srv.DB.CreateEphemeralProject(context.Background(), "0123456789abcdef", "stray", stray)
	if err != nil {
		t.Fatal(err)
	}
	if code, _ := doJSON(t, ts, http.MethodDelete, "/api/ephemeral/"+p.ID, ""); code != http.StatusConflict {
		t.Fatalf("a workspace outside every root = %d", code)
	}
	if _, err := os.Stat(stray); err != nil {
		t.Fatalf("a directory outside every root was removed: %v", err)
	}
}

// The pasted sweep keeps the marker, and keeps pruning the default directory
// after the files have been moved somewhere else.
func TestThePastedSweepFollowsTheMove(t *testing.T) {
	ts, srv := newTestServer(t)
	ctx := context.Background()
	old := time.Now().Add(-30 * 24 * time.Hour)
	def := srv.storageRoot(ctx, "pasted").Default
	if err := os.MkdirAll(def, 0o700); err != nil {
		t.Fatal(err)
	}
	leftBehind := filepath.Join(def, "before-the-move.png")
	_ = os.WriteFile(leftBehind, []byte("x"), 0o600)
	_ = os.Chtimes(leftBehind, old, old)

	moved := filepath.Join(t.TempDir(), "pasted")
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/storage/pasted", fmt.Sprintf(`{"dir":%q}`, moved)); code != http.StatusOK {
		t.Fatalf("move = %d: %s", code, body)
	}
	_ = os.Chtimes(filepath.Join(moved, storageMarker), old, old)
	afterMove := filepath.Join(moved, "after.png")
	_ = os.WriteFile(afterMove, []byte("x"), 0o600)
	_ = os.Chtimes(afterMove, old, old)

	if n := srv.pastedPruneOnce(ctx, time.Now()); n != 2 {
		t.Fatalf("pruned %d, want 2", n)
	}
	for _, p := range []string{leftBehind, afterMove} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Errorf("%s survived", p)
		}
	}
	if !hasMarker(moved) {
		t.Fatal("the sweep removed the marker")
	}
	var view StorageView
	code, body := doJSON(t, ts, http.MethodGet, "/api/settings/storage", "")
	if code != http.StatusOK || json.Unmarshal(body, &view) != nil || view.Data.Dir != srv.Cfg.DataDir || view.Pasted.Dir != moved {
		t.Fatalf("storage view = %d: %s", code, body)
	}
}

// A storage location may not be a project's directory, inside one or around
// one. An empty project passes "missing or empty", and the pasted sweep then
// removed its week-old top-level files. Asked at the sweep too, for a
// project added at that directory afterwards.
func TestAStorageLocationIsNeverAProject(t *testing.T) {
	ts, srv := newTestServer(t)
	ctx := context.Background()
	proj := filepath.Join(t.TempDir(), "newproj")
	if err := os.Mkdir(proj, 0o755); err != nil {
		t.Fatal(err)
	}
	if code, body := doJSON(t, ts, http.MethodPost, "/api/projects", fmt.Sprintf(`{"path":%q,"name":"newproj"}`, proj)); code != http.StatusCreated {
		t.Fatalf("project = %d: %s", code, body)
	}
	for _, dir := range []string{proj, filepath.Join(proj, "pasted"), filepath.Dir(proj)} {
		code, body := doJSON(t, ts, http.MethodPut, "/api/settings/storage/pasted", fmt.Sprintf(`{"dir":%q}`, dir))
		if code != http.StatusBadRequest || !strings.Contains(string(body), codeStorageOverlap) {
			t.Fatalf("%s = %d: %s", dir, code, body)
		}
	}

	// Chosen first, the project added there later: the sweep leaves it.
	later := filepath.Join(t.TempDir(), "pasted")
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/storage/pasted", fmt.Sprintf(`{"dir":%q}`, later)); code != http.StatusOK {
		t.Fatalf("move = %d: %s", code, body)
	}
	if code, body := doJSON(t, ts, http.MethodPost, "/api/projects", fmt.Sprintf(`{"path":%q,"name":"later"}`, later)); code != http.StatusCreated {
		t.Fatalf("project = %d: %s", code, body)
	}
	old := time.Now().Add(-30 * 24 * time.Hour)
	gomod := filepath.Join(later, "go.mod")
	_ = os.WriteFile(gomod, []byte("module x"), 0o600)
	_ = os.Chtimes(gomod, old, old)
	srv.pastedPruneOnce(ctx, time.Now())
	if _, err := os.Stat(gomod); err != nil {
		t.Fatal("the pasted sweep deleted a project's file")
	}
}

// Symlinks on either side -- DataDir, a project's path, or a not-yet-created
// leaf under a symlinked parent -- cannot hide an overlap across temp, pasted
// or pages.root, and DataDir/sub is refused for pasted and pages.root too.
func TestStorageAndPagesRootResolveSymlinkAncestorsAndDataDir(t *testing.T) {
	ts, srv := newTestServer(t)
	realData := srv.Cfg.DataDir
	symData := filepath.Join(t.TempDir(), "sym-data")
	if err := os.Symlink(realData, symData); err != nil {
		t.Fatal(err)
	}
	srv.Cfg.DataDir = symData

	// Pasted inside DataDir/sub or containing DataDir is refused, even via the
	// real target while DataDir is configured through a symlink.
	for _, bad := range []string{
		filepath.Join(realData, "sub"),
		filepath.Join(symData, "sub"),
		realData,
		filepath.Dir(realData),
	} {
		for _, route := range []string{"/api/settings/storage/temp", "/api/settings/storage/pasted", "/api/settings/pages/root"} {
			code, body := doJSON(t, ts, http.MethodPut, route, fmt.Sprintf(`{"dir":%q}`, bad))
			if code != http.StatusBadRequest || !strings.Contains(string(body), codeStorageOverlap) {
				t.Fatalf("PUT %s dir=%s = %d: %s, want 400 %s", route, bad, code, body, codeStorageOverlap)
			}
		}
	}
	// The exact default pasted/ and pages/ folders remain allowed.
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/storage/pasted", fmt.Sprintf(`{"dir":%q}`, filepath.Join(realData, "pasted"))); code != http.StatusOK {
		t.Fatalf("default pasted via realData = %d: %s", code, body)
	}
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/pages/root", fmt.Sprintf(`{"dir":%q}`, filepath.Join(realData, "pages"))); code != http.StatusOK {
		t.Fatalf("default pages via realData = %d: %s", code, body)
	}

	// Non-existent leaf under a symlinked project parent (/tmp/sym_proj/newleaf)
	// AND a project registered via a symlink while storage names the real leaf.
	realProj := filepath.Join(t.TempDir(), "real-proj")
	if err := os.Mkdir(realProj, 0o755); err != nil {
		t.Fatal(err)
	}
	symProj := filepath.Join(t.TempDir(), "sym-proj")
	if err := os.Symlink(realProj, symProj); err != nil {
		t.Fatal(err)
	}
	if code, body := doJSON(t, ts, http.MethodPost, "/api/projects", fmt.Sprintf(`{"path":%q,"name":"symproj"}`, symProj)); code != http.StatusCreated {
		t.Fatalf("create project = %d: %s", code, body)
	}
	for _, leaf := range []string{
		filepath.Join(symProj, "newleaf"),
		filepath.Join(realProj, "nested", "newleaf"),
	} {
		for _, route := range []string{"/api/settings/storage/temp", "/api/settings/storage/pasted", "/api/settings/pages/root"} {
			code, body := doJSON(t, ts, http.MethodPut, route, fmt.Sprintf(`{"dir":%q}`, leaf))
			if code != http.StatusBadRequest || !strings.Contains(string(body), codeStorageOverlap) {
				t.Fatalf("PUT %s dir=%s = %d: %s, want 400 %s", route, leaf, code, body, codeStorageOverlap)
			}
			if _, err := os.Stat(leaf); !os.IsNotExist(err) {
				t.Fatalf("refused %s created %s on disk", route, leaf)
			}
		}
	}

	// pages.root also refuses overlapping temp or custom pasted roots.
	customTemp := filepath.Join(t.TempDir(), "custom-temp")
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/storage/temp", fmt.Sprintf(`{"dir":%q}`, customTemp)); code != http.StatusOK {
		t.Fatalf("set temp = %d: %s", code, body)
	}
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/pages/root", fmt.Sprintf(`{"dir":%q}`, filepath.Join(customTemp, "pages"))); code != http.StatusBadRequest {
		t.Fatalf("pages.root inside temp = %d: %s", code, body)
	}
}
