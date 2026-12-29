package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/jiangmuran/vibepanel/internal/session"
)

func openTest(t *testing.T) *DB {
	t.Helper()
	db, err := Open(context.Background(), filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func TestMigrateIsIdempotent(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	db, err := Open(ctx, path)
	if err != nil {
		t.Fatalf("first Open: %v", err)
	}
	if _, err := db.CreateProject(ctx, "p1", "Proj", "/tmp"); err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	db.Close()

	// Reopening must not wipe or re-apply anything: an upgrade that dropped the
	// user's projects on restart would be catastrophic and silent.
	db, err = Open(ctx, path)
	if err != nil {
		t.Fatalf("second Open: %v", err)
	}
	defer db.Close()

	v, err := db.Version(ctx)
	if err != nil {
		t.Fatalf("Version: %v", err)
	}
	if v != schemaVersion {
		t.Errorf("user_version = %d, want %d", v, schemaVersion)
	}
	ps, err := db.ListProjects(ctx)
	if err != nil {
		t.Fatalf("ListProjects: %v", err)
	}
	if len(ps) != 1 || ps[0].ID != "p1" {
		t.Fatalf("projects after reopen = %+v, want the one created before", ps)
	}
}

func TestSessionOrderMatchesStateSortWeight(t *testing.T) {
	ctx := context.Background()
	db := openTest(t)
	if _, err := db.CreateProject(ctx, "p", "P", "/tmp"); err != nil {
		t.Fatalf("CreateProject: %v", err)
	}

	// The ORDER BY in listSessions hard-codes the state ranking as a CASE
	// expression. If someone reorders session.AllStates or changes SortWeight
	// without touching the SQL, the sidebar silently sorts by the old rules.
	// This test is the thing that catches that.
	for i, st := range []session.State{session.StateDone, session.StateWorking, session.StateWaiting} {
		_, err := db.CreateSession(ctx, Session{
			ID: string(rune('a' + i)), ProjectID: "p",
			TmuxName: "vp_" + string(rune('a'+i)), State: st,
		})
		if err != nil {
			t.Fatalf("CreateSession %v: %v", st, err)
		}
	}

	got, err := db.ListSessions(ctx)
	if err != nil {
		t.Fatalf("ListSessions: %v", err)
	}
	if len(got) != 3 {
		t.Fatalf("got %d sessions, want 3", len(got))
	}

	gotStates := make([]session.State, len(got))
	for i, s := range got {
		gotStates[i] = s.State
	}
	wantStates := append([]session.State(nil), session.AllStates...)
	sort.SliceStable(wantStates, func(i, j int) bool {
		return wantStates[i].SortWeight() < wantStates[j].SortWeight()
	})
	for i := range wantStates {
		if gotStates[i] != wantStates[i] {
			t.Fatalf("SQL order %v disagrees with State.SortWeight order %v", gotStates, wantStates)
		}
	}
}

func TestPinnedSessionBeatsState(t *testing.T) {
	ctx := context.Background()
	db := openTest(t)
	if _, err := db.CreateProject(ctx, "p", "P", "/tmp"); err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	mk := func(id string, st session.State) {
		if _, err := db.CreateSession(ctx, Session{
			ID: id, ProjectID: "p", TmuxName: "vp_" + id, State: st,
		}); err != nil {
			t.Fatalf("CreateSession %s: %v", id, err)
		}
	}
	mk("waiting", session.StateWaiting)
	mk("done", session.StateDone)

	// Explicit user intent outranks the automatic ranking; that is the whole
	// point of a pin.
	if err := db.SetSessionPinned(ctx, "done", true); err != nil {
		t.Fatalf("SetSessionPinned: %v", err)
	}
	got, err := db.ListSessions(ctx)
	if err != nil {
		t.Fatalf("ListSessions: %v", err)
	}
	if got[0].ID != "done" {
		t.Errorf("first session = %q, want the pinned one", got[0].ID)
	}
}

func TestAutoTitleDoesNotOverrideManual(t *testing.T) {
	ctx := context.Background()
	db := openTest(t)
	if _, err := db.CreateProject(ctx, "p", "P", "/tmp"); err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	if _, err := db.CreateSession(ctx, Session{ID: "s", ProjectID: "p", TmuxName: "vp_s"}); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	if err := db.SetSessionTitle(ctx, "s", "from pane title", TitleAuto); err != nil {
		t.Fatalf("auto title: %v", err)
	}
	if s, _ := db.GetSession(ctx, "s"); s.Title != "from pane title" {
		t.Fatalf("auto title not applied: %q", s.Title)
	}

	if err := db.SetSessionTitle(ctx, "s", "my name", TitleManual); err != nil {
		t.Fatalf("manual title: %v", err)
	}
	// The shell keeps setting its own title forever. Once the user has renamed
	// the tab, those updates must stop landing.
	if err := db.SetSessionTitle(ctx, "s", "bash", TitleAuto); err != nil {
		t.Fatalf("later auto title: %v", err)
	}
	s, err := db.GetSession(ctx, "s")
	if err != nil {
		t.Fatalf("GetSession: %v", err)
	}
	if s.Title != "my name" {
		t.Errorf("title = %q, want the manual name to survive", s.Title)
	}
}

func TestStateChangedAtOnlyMovesOnChange(t *testing.T) {
	ctx := context.Background()
	db := openTest(t)
	if _, err := db.CreateProject(ctx, "p", "P", "/tmp"); err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	if _, err := db.CreateSession(ctx, Session{
		ID: "s", ProjectID: "p", TmuxName: "vp_s", State: session.StateWorking,
	}); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	if err := db.SetSessionState(ctx, "s", session.StateWaiting, session.SourceHook); err != nil {
		t.Fatalf("SetSessionState: %v", err)
	}
	first, _ := db.GetSession(ctx, "s")

	// Re-reporting the same state is what a polling heuristic does constantly.
	// If that bumped the timestamp, the UI's "waiting for 12 minutes" would
	// reset to zero on every tick and become useless.
	if err := db.SetSessionState(ctx, "s", session.StateWaiting, session.SourceHeuristic); err != nil {
		t.Fatalf("SetSessionState repeat: %v", err)
	}
	second, _ := db.GetSession(ctx, "s")
	if second.StateChangedAt != first.StateChangedAt {
		t.Errorf("state_changed_at moved on a no-op update: %d -> %d",
			first.StateChangedAt, second.StateChangedAt)
	}
}

func TestSetSessionStateRejectsGarbage(t *testing.T) {
	ctx := context.Background()
	db := openTest(t)
	if _, err := db.CreateProject(ctx, "p", "P", "/tmp"); err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	if _, err := db.CreateSession(ctx, Session{ID: "s", ProjectID: "p", TmuxName: "vp_s"}); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	// Hook payloads are written by users and arrive over HTTP. An unvalidated
	// value here would put a state in the database that no client can render.
	if err := db.SetSessionState(ctx, "s", session.State("banana"), session.SourceHook); err == nil {
		t.Fatal("expected an error for an invalid state")
	}
}

func TestDeleteProjectCascades(t *testing.T) {
	ctx := context.Background()
	db := openTest(t)
	if _, err := db.CreateProject(ctx, "p", "P", "/tmp"); err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	if _, err := db.CreateSession(ctx, Session{ID: "s", ProjectID: "p", TmuxName: "vp_s"}); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if err := db.DeleteProject(ctx, "p"); err != nil {
		t.Fatalf("DeleteProject: %v", err)
	}
	// Requires PRAGMA foreign_keys=ON to be applied per connection; a leftover
	// session row pointing at a missing project would break the sidebar.
	if _, err := db.GetSession(ctx, "s"); !errors.Is(err, ErrNotFound) {
		t.Errorf("session survived project deletion: %v", err)
	}
}

func TestSettingsRoundTrip(t *testing.T) {
	ctx := context.Background()
	db := openTest(t)
	if v, err := db.GetSetting(ctx, "theme", "system"); err != nil || v != "system" {
		t.Fatalf("GetSetting default = %q, %v", v, err)
	}
	if err := db.SetSetting(ctx, "theme", "dark"); err != nil {
		t.Fatalf("SetSetting: %v", err)
	}
	if err := db.SetSetting(ctx, "theme", "light"); err != nil {
		t.Fatalf("SetSetting overwrite: %v", err)
	}
	if v, _ := db.GetSetting(ctx, "theme", "system"); v != "light" {
		t.Errorf("theme = %q, want light", v)
	}
}

func TestNotFound(t *testing.T) {
	ctx := context.Background()
	db := openTest(t)
	if _, err := db.GetProject(ctx, "nope"); !errors.Is(err, ErrNotFound) {
		t.Errorf("GetProject(missing) = %v, want ErrNotFound", err)
	}
	if err := db.RenameProject(ctx, "nope", "x"); !errors.Is(err, ErrNotFound) {
		t.Errorf("RenameProject(missing) = %v, want ErrNotFound", err)
	}
}

func TestMigrationUpgradesAnExistingDatabase(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "old.db")

	// Build a database at version 1 by applying only the first migration, the
	// way a release before the scratch-terminal change would have left it.
	raw, err := sql.Open("sqlite", path+"?_pragma=journal_mode(WAL)&_pragma=foreign_keys(ON)")
	if err != nil {
		t.Fatalf("open raw: %v", err)
	}
	tx, err := raw.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	if err := migrations[0].up(tx); err != nil {
		t.Fatalf("apply v1: %v", err)
	}
	if _, err := tx.Exec("PRAGMA user_version = 1"); err != nil {
		t.Fatalf("set version: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("commit: %v", err)
	}
	// Data an existing user would have.
	if _, err := raw.Exec(
		`INSERT INTO projects (id, name, path, last_active_at, created_at) VALUES ('p1','Keep','/tmp',1,1)`,
	); err != nil {
		t.Fatalf("seed project: %v", err)
	}
	if _, err := raw.Exec(
		`INSERT INTO sessions (id, project_id, tmux_name, created_at) VALUES ('s1','p1','vp_s1',1)`,
	); err != nil {
		t.Fatalf("seed session: %v", err)
	}
	raw.Close()

	// Opening with the current build must upgrade in place, not start over.
	db, err := Open(ctx, path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer db.Close()

	v, err := db.Version(ctx)
	if err != nil {
		t.Fatalf("Version: %v", err)
	}
	if v != schemaVersion {
		t.Errorf("version = %d, want %d", v, schemaVersion)
	}
	ps, err := db.ListProjects(ctx)
	if err != nil {
		t.Fatalf("ListProjects: %v", err)
	}
	if len(ps) != 1 || ps[0].Name != "Keep" {
		t.Fatalf("projects after upgrade = %+v, want the existing one", ps)
	}
	s, err := db.GetSession(ctx, "s1")
	if err != nil {
		t.Fatalf("GetSession: %v", err)
	}
	if s.Scratch {
		t.Error("an existing session came back through the upgrade as a scratch terminal")
	}

	// And the new column works on the upgraded database.
	if _, err := db.CreateSession(ctx, Session{
		ID: "s2", ProjectID: "p1", TmuxName: "vp_s2", Scratch: true,
	}); err != nil {
		t.Fatalf("CreateSession scratch: %v", err)
	}
	kids, err := db.ListScratchSessions(ctx, "p1")
	if err != nil {
		t.Fatalf("ListScratchSessions: %v", err)
	}
	if len(kids) != 1 || kids[0].ID != "s2" {
		t.Errorf("scratch = %+v, want one", kids)
	}
}

func strptr(s string) *string { return &s }

func TestMigrationIsAppliedOnlyOnce(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "twice.db")

	db, err := Open(ctx, path)
	if err != nil {
		t.Fatalf("first Open: %v", err)
	}
	if _, err := db.CreateProject(ctx, "p", "P", "/tmp"); err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	db.Close()

	// A migration that re-ran would fail on the duplicate ALTER TABLE, or
	// worse, quietly recreate something.
	db, err = Open(ctx, path)
	if err != nil {
		t.Fatalf("second Open: %v", err)
	}
	defer db.Close()
	ps, _ := db.ListProjects(ctx)
	if len(ps) != 1 {
		t.Errorf("projects after reopen = %d, want 1", len(ps))
	}
}

// The point of a revision rather than a timestamp: every interesting conflict
// happens inside one second, which is all the resolution updated_at has.
func TestNoteRevisionCatchesWritesInTheSameSecond(t *testing.T) {
	db := openTest(t)
	ctx := context.Background()
	const pid = "p-notes"
	if _, err := db.CreateProject(ctx, pid, "notes", t.TempDir()); err != nil {
		t.Fatal(err)
	}

	loaded, err := db.GetNote(ctx, pid)
	if err != nil {
		t.Fatal(err)
	}

	first, err := db.SetNoteIfUnchanged(ctx, pid, "written by A", loaded.Rev)
	if err != nil {
		t.Fatalf("first write: %v", err)
	}
	if first.Rev != loaded.Rev+1 {
		t.Errorf("rev = %d, want %d", first.Rev, loaded.Rev+1)
	}

	// B loaded at the same moment as A and saves right behind it. Both writes
	// land in the same second, so a timestamp precondition would let this
	// through and A's text would be gone with nothing said.
	_, err = db.SetNoteIfUnchanged(ctx, pid, "written by B", loaded.Rev)
	if !errors.Is(err, ErrNoteStale) {
		t.Fatalf("second write: %v, want ErrNoteStale", err)
	}
	got, err := db.GetNote(ctx, pid)
	if err != nil {
		t.Fatal(err)
	}
	if got.Content != "written by A" {
		t.Errorf("content = %q; the stale write was applied", got.Content)
	}

	// Reloading is what makes the write legal, and it must then succeed.
	if _, err := db.SetNoteIfUnchanged(ctx, pid, "written by B", got.Rev); err != nil {
		t.Errorf("write after reloading: %v", err)
	}

	// An unconditional write still moves the revision, or a client holding the
	// old one would be told it is current.
	forced, err := db.SetNote(ctx, pid, "written by the CLI")
	if err != nil {
		t.Fatal(err)
	}
	if forced.Rev <= got.Rev+1 {
		t.Errorf("rev after an unconditional write = %d, want more than %d", forced.Rev, got.Rev+1)
	}
}

// A session changing state counts as its project being active.
//
// Projects are ordered by last_active_at, and that column was written in
// exactly one place: creating a session. "Most active first" therefore meant
// "most recently given a new session first", and a project with a session
// waiting for a human stayed wherever it was — which is the one thing the
// ordering exists to prevent.
func TestSessionStateChangeMakesItsProjectRecent(t *testing.T) {
	db := openTest(t)
	ctx := context.Background()

	first, err := db.CreateProject(ctx, "p-first", "first", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// Distinct timestamps: now() has second resolution, and two projects made
	// in the same second fall through to created_at, which is equally tied —
	// leaving the order arbitrary and the precondition below meaningless.
	time.Sleep(1100 * time.Millisecond)
	second, err := db.CreateProject(ctx, "p-second", "second", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	sess, err := db.CreateSession(ctx, Session{
		ID: "s-quiet", ProjectID: first.ID, TmuxName: "vp_quiet",
		State: session.StateWorking,
	})
	if err != nil {
		t.Fatal(err)
	}

	// `second` was created last, so it leads until something happens in `first`.
	before, err := db.ListProjects(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if before[0].ID != second.ID {
		t.Fatalf("expected the newest project first to begin with, got %q", before[0].Name)
	}

	time.Sleep(1100 * time.Millisecond)
	if err := db.SetSessionState(ctx, sess.ID, session.StateWaiting, session.SourceHook); err != nil {
		t.Fatal(err)
	}

	after, err := db.ListProjects(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if after[0].ID != first.ID {
		t.Errorf("the project with a session now waiting is at position %d, not the top",
			indexOfProject(after, first.ID))
	}
}

// A hook reports on every event an agent fires, and most repeat the state
// already stored. Each of those used to touch the project, so a session doing
// nothing new moved its project to the top.
func TestARepeatedStateDoesNotMakeItsProjectRecent(t *testing.T) {
	db := openTest(t)
	ctx := context.Background()
	first, err := db.CreateProject(ctx, "p-first", "first", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	sess, err := db.CreateSession(ctx, Session{
		ID: "s-same", ProjectID: first.ID, TmuxName: "vp_same", State: session.StateWorking,
	})
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(1100 * time.Millisecond)
	second, err := db.CreateProject(ctx, "p-second", "second", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(1100 * time.Millisecond)
	if err := db.SetSessionState(ctx, sess.ID, session.StateWorking, session.SourceHook); err != nil {
		t.Fatal(err)
	}
	after, err := db.ListProjects(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if after[0].ID != second.ID {
		t.Errorf("a report of the state already stored moved its project to position %d",
			indexOfProject(after, first.ID))
	}
	got, err := db.GetSession(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.StateSource != session.SourceHook {
		t.Errorf("the source was not recorded: %q", got.StateSource)
	}
}

func indexOfProject(list []Project, id string) int {
	for i, p := range list {
		if p.ID == id {
			return i
		}
	}
	return -1
}

// The first migration is frozen. Editing it is the bug this guards.
//
// The rule in AGENTS.md is "additive steps only, and never an edit to an
// earlier one", and the reason is that a released binary has already run the
// old version of that step on somebody's machine. Change schema.sql and new
// installs get the change while every existing database silently does not —
// the difference showing up later as a query failing somewhere you cannot see.
//
// A pinned hash is the whole check. It is not a value to update when the file
// changes: if this fails, the change belongs in a new migration instead.
//
// (An earlier attempt at this compared the schema of a fresh database against
// one upgraded from v1 and asserted they matched. They cannot differ: both
// paths run migrations[0], which *is* schema.sql, so the comparison was of a
// thing against itself. It passed with a column added to schema.sql, which is
// exactly the change it was meant to catch.)
func TestTheFirstMigrationIsFrozen(t *testing.T) {
	sum := sha256.Sum256([]byte(schemaSQL))
	const pinned = "6ba8e200b650f112b50981ee41bd4d0ea02757edd24d586b6b08d351f325c938"
	if got := hex.EncodeToString(sum[:]); got != pinned {
		t.Errorf("schema.sql has changed (%s).\n"+
			"Every database in the world has already run the previous version of it, and none of "+
			"them will run this one. Add a migration instead; if you are certain this file has "+
			"never shipped, update the pin.", got)
	}
}

// Concurrent writers must not fail, they must wait.
//
// SQLite takes one write lock for the whole database, so two writers collide
// by design; busy_timeout is what turns the collision into a wait instead of
// an error. The DSN sets it and a comment explains why, and nothing had ever
// put enough writers against it to find out whether five seconds is enough.
//
// The panel does this constantly without anybody thinking about it: the poller
// writes state for every session on a timer while a person renames a tab and a
// hook reports from inside a session.
func TestConcurrentWritersDoNotCollide(t *testing.T) {
	db := openTest(t)
	ctx := context.Background()

	project, err := db.CreateProject(ctx, "p-busy", "busy", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for i := 0; i < 6; i++ {
		s, cerr := db.CreateSession(ctx, Session{
			ID: fmt.Sprintf("s-%d", i), ProjectID: project.ID,
			TmuxName: fmt.Sprintf("vp_%d", i), State: session.StateWorking,
		})
		if cerr != nil {
			t.Fatal(cerr)
		}
		ids = append(ids, s.ID)
	}

	var wg sync.WaitGroup
	// Non-blocking, with a count kept separately.
	//
	// A plain buffered channel deadlocks the moment there are more failures
	// than buffer: the workers block on the send, never see the stop signal,
	// and the test hangs instead of reporting. Which is what happened the first
	// time this was checked against a deliberately tiny busy_timeout — the
	// mutation that was supposed to prove the test works proved it hangs.
	var failures atomic.Int64
	errs := make(chan error, 64)
	record := func(e error) {
		failures.Add(1)
		select {
		case errs <- e:
		default:
		}
	}
	// Closed, not sent to. time.After delivers its value to exactly one
	// receiver, so a channel shared by twelve goroutines stops one of them
	// and leaves eleven spinning — which is how the first version of this
	// ran for four hundred seconds instead of two.
	stop := make(chan struct{})
	time.AfterFunc(2*time.Second, func() { close(stop) })

	// Writers of every kind the panel actually runs at once.
	for w := 0; w < 8; w++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			id := ids[n%len(ids)]
			for {
				select {
				case <-stop:
					return
				default:
				}
				switch n % 4 {
				case 0:
					if e := db.SetSessionState(ctx, id, session.StateWaiting, session.SourceHook); e != nil {
						record(fmt.Errorf("state: %w", e))
					}
				case 1:
					if e := db.SetSessionTitle(ctx, id, fmt.Sprintf("t%d", n), TitleManual); e != nil {
						record(fmt.Errorf("title: %w", e))
					}
				case 2:
					if e := db.TouchProject(ctx, project.ID); e != nil {
						record(fmt.Errorf("touch: %w", e))
					}
				case 3:
					if _, e := db.SetNote(ctx, project.ID, fmt.Sprintf("note %d", n)); e != nil {
						record(fmt.Errorf("note: %w", e))
					}
				}
			}
		}(w)
	}
	// And readers, which WAL is supposed to keep out of the way.
	for r := 0; r < 4; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				if _, e := db.ListSessions(ctx); e != nil {
					record(fmt.Errorf("list: %w", e))
				}
			}
		}()
	}

	wg.Wait()
	close(errs)
	var first error
	for e := range errs {
		if first == nil {
			first = e
		}
	}
	if n := failures.Load(); n > 0 {
		t.Errorf("%d concurrent operations failed; the first was: %v", n, first)
	}
}

// A reorder list that omits a project returns it to automatic ordering,
// inside the same transaction. Leaving a stale explicit position is how a
// manual order silently reorders itself: two projects sharing an index swap
// whenever one of them is active, and the drag that caused it said nothing.
func TestAReorderReturnsTheOmittedToAutomatic(t *testing.T) {
	ctx := context.Background()
	db := openTest(t)

	ids := []string{"proj-a", "proj-b", "proj-c", "proj-d"}
	for i, pid := range ids {
		if _, err := db.CreateProject(ctx, pid, string(rune('a'+i)), t.TempDir()); err != nil {
			t.Fatalf("CreateProject %s: %v", pid, err)
		}
	}
	// Two of them carry explicit positions from an earlier arrangement.
	five, six := 5, 6
	if err := db.SetProjectSortIndex(ctx, ids[2], &five); err != nil {
		t.Fatalf("SetProjectSortIndex: %v", err)
	}
	if err := db.SetProjectSortIndex(ctx, ids[3], &six); err != nil {
		t.Fatalf("SetProjectSortIndex: %v", err)
	}

	if err := db.ReorderProjects(ctx, []string{ids[1], ids[0]}); err != nil {
		t.Fatalf("ReorderProjects: %v", err)
	}

	ps, err := db.ListProjects(ctx)
	if err != nil {
		t.Fatalf("ListProjects: %v", err)
	}
	seen := map[string]*int{}
	for _, p := range ps {
		seen[p.ID] = p.SortIndex
	}
	if got := seen[ids[1]]; got == nil || *got != 0 {
		t.Errorf("%s sort_index = %v, want 0", ids[1], got)
	}
	if got := seen[ids[0]]; got == nil || *got != 1 {
		t.Errorf("%s sort_index = %v, want 1", ids[0], got)
	}
	for _, pid := range ids[2:] {
		if seen[pid] != nil {
			t.Errorf("%s kept sort_index %v; an omitted project returns to automatic", pid, *seen[pid])
		}
	}
}

func TestAutomaticOrderingKeepsTheArrangement(t *testing.T) {
	// Switching the sidebar to most-active-first used to run
	// `UPDATE projects SET sort_index = NULL`, so an arrangement somebody sat
	// down and made was destroyed by a clock icon with no confirmation — and
	// the icon then removed itself, because it only renders in manual mode, so
	// there was nothing left to click and no way back.
	//
	// Measured through the UI before the fix: four projects arranged
	// `delta bravo alpha charlie`, one click, `alpha bravo charlie delta`,
	// unrecoverable.
	//
	// The ordering and the positions are two things now, the same way a
	// panel's width and whether it is collapsed had to become two things.
	ctx := context.Background()
	db := openTest(t)

	ids := []string{"proj-a", "proj-b", "proj-c"}
	for i, pid := range ids {
		if _, err := db.CreateProject(ctx, pid, string(rune('a'+i)), t.TempDir()); err != nil {
			t.Fatalf("CreateProject %s: %v", pid, err)
		}
	}
	arranged := []string{ids[2], ids[0], ids[1]}
	if err := db.ReorderProjects(ctx, arranged); err != nil {
		t.Fatalf("ReorderProjects: %v", err)
	}
	if manual, _ := db.ProjectOrderIsManual(ctx); !manual {
		t.Fatal("arranging by hand did not select the manual ordering")
	}

	order := func() []string {
		ps, err := db.ListProjects(ctx)
		if err != nil {
			t.Fatalf("ListProjects: %v", err)
		}
		out := make([]string, 0, len(ps))
		for _, p := range ps {
			out = append(out, p.ID)
		}
		return out
	}
	same := func(a, b []string) bool {
		if len(a) != len(b) {
			return false
		}
		for i := range a {
			if a[i] != b[i] {
				return false
			}
		}
		return true
	}
	if got := order(); !same(got, arranged) {
		t.Fatalf("after arranging, order = %v, want %v", got, arranged)
	}

	if err := db.SetProjectOrderManual(ctx, false); err != nil {
		t.Fatalf("SetProjectOrderManual(false): %v", err)
	}
	if got := order(); same(got, arranged) {
		t.Error("switching to automatic changed nothing, so this test cannot tell the " +
			"two orderings apart and proves nothing about the one below")
	}
	has, err := db.HasProjectOrder(ctx)
	if err != nil {
		t.Fatalf("HasProjectOrder: %v", err)
	}
	if !has {
		t.Fatal("switching ordering discarded the arrangement; there is nothing to go " +
			"back to, and the control that did it is no longer in the sidebar")
	}

	if err := db.SetProjectOrderManual(ctx, true); err != nil {
		t.Fatalf("SetProjectOrderManual(true): %v", err)
	}
	if got := order(); !same(got, arranged) {
		t.Errorf("going back gave %v, want the arrangement %v", got, arranged)
	}
}

func TestPurgingExpiredSignInsKeepsTheLiveOnes(t *testing.T) {
	// Nothing called this, so the table only grew: one row per sign-in that
	// stopped meaning anything thirty days earlier. Not a security hole —
	// AuthSessionByToken filters on `expires_at > ?`, so an expired row cannot
	// authenticate — but a table that only grows is still a table that only
	// grows.
	//
	// The half worth pinning is the second one: a purge that took a live
	// session with it would sign everybody out at every restart, which is a
	// far louder bug than the one being fixed.
	ctx := context.Background()
	db := openTest(t)

	u, err := db.CreateUser(ctx, "user-1", "someone", "argon2id-hash")
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}
	live := []byte("live-token-hash")
	dead := []byte("dead-token-hash")
	if err := db.CreateAuthSession(ctx, live, u.ID, time.Hour, "browser", "127.0.0.1", "http://localhost:1", "password"); err != nil {
		t.Fatalf("CreateAuthSession live: %v", err)
	}
	if err := db.CreateAuthSession(ctx, dead, u.ID, -time.Hour, "browser", "127.0.0.1", "http://localhost:1", "password"); err != nil {
		t.Fatalf("CreateAuthSession expired: %v", err)
	}

	n, err := db.PurgeExpiredAuthSessions(ctx)
	if err != nil {
		t.Fatalf("PurgeExpiredAuthSessions: %v", err)
	}
	if n != 1 {
		t.Errorf("purged %d rows, want exactly the expired one", n)
	}
	if _, err := db.AuthSessionByToken(ctx, live); err != nil {
		t.Errorf("the live sign-in is gone after a purge: %v", err)
	}
	if _, err := db.AuthSessionByToken(ctx, dead); err == nil {
		t.Error("the expired sign-in is still there")
	}
}

// Migration v7 renames the two audit events that did not share a prefix.
//
// Driven directly rather than by opening an old database, because what matters
// is that the statement finds the rows: an UPDATE with a WHERE that matches
// nothing succeeds, so a migration with the spelling wrong is indistinguishable
// from one that worked.
func TestMigrationRenamesTheOldAuditEvents(t *testing.T) {
	ctx := context.Background()
	db := openTest(t)

	for _, e := range []AuditEntry{
		{Event: "password_changed", Username: "u", IP: "1.2.3.4", Detail: "old spelling"},
		{Event: "password_change_refused", Username: "u", IP: "1.2.3.4", Detail: "old spelling"},
		{Event: "login.failed", Username: "u", IP: "1.2.3.4", Detail: "untouched"},
	} {
		if err := db.Audit(ctx, e); err != nil {
			t.Fatalf("seed %s: %v", e.Event, err)
		}
	}

	tx, err := db.sql.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	// v7, by number, and the number is asserted rather than assumed.
	//
	// This said "the last migration in the list is the one under test; indexing
	// by a literal would quietly start testing a different one" -- and had it
	// exactly backwards. Migrations are append-only, so `len-1` is the one that
	// moves: adding v8 pointed this test at a table creation and it failed
	// claiming the rename had not happened. A literal is the stable end.
	const auditRename = 7
	if len(migrations) < auditRename {
		t.Fatalf("there are %d migrations and this test wants v%d", len(migrations), auditRename)
	}
	if err := migrations[auditRename-1].up(tx); err != nil {
		t.Fatalf("migration: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}

	rows, err := db.RecentAudit(ctx, 50)
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]int{}
	for _, r := range rows {
		seen[r.Event]++
	}
	if seen["password_changed"] != 0 || seen["password_change_refused"] != 0 {
		t.Errorf("the old spellings survived: %v. A history spelled two ways is worse than "+
			"either, because the GROUP BY this rename exists to fix still returns two rows "+
			"for one thing.", seen)
	}
	if seen["password.changed"] != 1 || seen["password.change_refused"] != 1 {
		t.Errorf("the renamed rows are not there: %v", seen)
	}
	if seen["login.failed"] != 1 {
		t.Errorf("the migration touched a row it should not have: %v", seen)
	}
}

// An older binary must refuse a newer database rather than open it.
//
// This is the rollback path, and it is the one place where being permissive
// destroys data silently: an old binary that opened a v9 database would read
// the tables it knows, ignore the columns it does not, and write rows back
// without them. Nothing would look wrong until somebody upgraded again and
// found the values gone.
//
// The check has a careful comment and had no test. Removing the guard lets this
// open a database from the future.
func TestAnOlderBinaryRefusesANewerDatabase(t *testing.T) {
	dir := t.TempDir()
	ctx := context.Background()
	db, err := Open(ctx, filepath.Join(dir, "vibepanel.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	have, err := db.Version(ctx)
	if err != nil {
		t.Fatalf("Version: %v", err)
	}
	if have != schemaVersion {
		t.Fatalf("a fresh database is at version %d, want %d", have, schemaVersion)
	}

	// A version from the future, the way a newer build would leave it.
	if _, err := db.SQL().ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", schemaVersion+1)); err != nil {
		t.Fatalf("bump user_version: %v", err)
	}
	if err := db.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	_, err = Open(ctx, filepath.Join(dir, "vibepanel.db"))
	if err == nil {
		t.Fatal("a database from a newer build opened without complaint; an older binary " +
			"reads the columns it knows and writes rows back without the rest")
	}
	// The message has to name both numbers and say what to do. An operator
	// reading it is mid-rollback and the panel is down.
	for _, want := range []string{
		fmt.Sprintf("%d", schemaVersion+1),
		fmt.Sprintf("%d", schemaVersion),
		"upgrade vibepanel",
	} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("the refusal does not mention %q: %v", want, err)
		}
	}
}

// v9 is the migration that makes a reboot survivable, and its shape is what the
// restore depends on.
//
// The number is a literal for the same reason the audit rename's is: migrations
// are append-only, so `len(migrations)-1` moves under the test and starts
// checking whatever was added last.
//
// What is actually pinned here is the *default* the ALTER leaves behind. Every
// session row that existed before this migration gets launch_command = ”, and
// ” has to keep meaning "nobody knows what this was running". The wrong
// default -- '[]' -- would mean "created with no command", which is a login
// shell, and every pre-upgrade agent session would silently offer to come back
// as a shell wearing the agent's name.
func TestMigrationV9RecordsWhatIsNeededToRebuildASession(t *testing.T) {
	ctx := context.Background()
	db := openTest(t)

	const restoreMigration = 9
	if len(migrations) < restoreMigration {
		t.Fatalf("there are %d migrations and this test wants v%d", len(migrations), restoreMigration)
	}

	cols := map[string]string{}
	rows, err := db.sql.QueryContext(ctx, `SELECT name, dflt_value FROM pragma_table_info('sessions')`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		var def sql.NullString
		if err := rows.Scan(&name, &def); err != nil {
			t.Fatal(err)
		}
		cols[name] = def.String
	}
	for _, want := range []struct{ col, def string }{
		{"launch_command", "''"},
		{"restore_on_boot", "0"},
		{"restored_at", "0"},
	} {
		got, ok := cols[want.col]
		if !ok {
			t.Errorf("sessions has no %s column; nothing can rebuild a session without it", want.col)
			continue
		}
		if got != want.def {
			t.Errorf("sessions.%s defaults to %q, want %q. The default is what every row "+
				"written before this migration gets, and '[]' would claim those sessions "+
				"were created with no command -- a login shell -- which is a different fact",
				want.col, got, want.def)
		}
	}

	// A row that predates the column, which is what the ALTER above produces.
	proj, err := db.CreateProject(ctx, "proj1", "p", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.sql.ExecContext(ctx, `
		INSERT INTO sessions (id, project_id, tmux_name, created_at)
		VALUES ('old', ?, 'vp_old', 1)`, proj.ID); err != nil {
		t.Fatal(err)
	}
	old, err := db.GetSession(ctx, "old")
	if err != nil {
		t.Fatal(err)
	}
	if old.LaunchRecorded {
		t.Error("a row from before v9 reports a recorded command; the restore would start a " +
			"shell and say nothing about it")
	}

	// And the archive goes away with its session. A blob keyed by a session id
	// that no longer exists is unreachable and unbounded.
	if err := db.PutScrollback(ctx, Scrollback{
		SessionID: "old", CapturedAt: 1, Content: []byte("something")}); err != nil {
		t.Fatal(err)
	}
	if err := db.DeleteSession(ctx, "old"); err != nil {
		t.Fatal(err)
	}
	n, bytes, err := db.ScrollbackBytes(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if n != 0 || bytes != 0 {
		t.Errorf("the archive outlived its session: %d rows, %d bytes", n, bytes)
	}
}

// v17 drops vnc_targets, and what it is really dropping is a column of
// passwords in the clear.
//
// The VNC feature is gone -- proxy, policy, routes, settings page, flags. v14
// stays, because migrations are positional and deleting one renumbers every
// step after it; so the table it creates has to be taken away by a step of its
// own, and this is the test that says the step does something. A migration
// that ran and dropped nothing is indistinguishable from one that was never
// written, exactly like the audit rename above.
//
// Two databases, because the two failures are different. A fresh one proves
// the DROP outlives the CREATE three steps earlier. An upgraded one proves the
// passwords a user already has stop being in their database -- which is the
// only reason this migration exists rather than an unread table being left to
// sit there.
//
// The number is a literal for the reason every other migration test here says:
// migrations are append-only, so len(migrations) moves and a relative index
// starts checking whatever was added last.
func TestMigrationV17DropsTheVncTableAndItsPasswords(t *testing.T) {
	ctx := context.Background()

	const dropVnc = 17
	if len(migrations) < dropVnc {
		t.Fatalf("there are %d migrations and this test wants v%d", len(migrations), dropVnc)
	}

	// A fresh database runs v14's CREATE and then this DROP.
	if n := tableCount(t, openTest(t), "vnc_targets"); n != 0 {
		t.Errorf("a database created by this build still has vnc_targets. Nothing reads it, "+
			"and its password column was in the clear (found %d)", n)
	}

	// A database from before this build, with a display and a password in it,
	// which is what an upgrade actually finds.
	path := filepath.Join(t.TempDir(), "old.db")
	raw, err := sql.Open("sqlite", path+"?_pragma=journal_mode(WAL)&_pragma=foreign_keys(ON)")
	if err != nil {
		t.Fatalf("open raw: %v", err)
	}
	tx, err := raw.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < dropVnc-1; i++ {
		if err := migrations[i].up(tx); err != nil {
			t.Fatalf("apply v%d: %v", i+1, err)
		}
	}
	if _, err := tx.Exec(fmt.Sprintf("PRAGMA user_version = %d", dropVnc-1)); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Exec(`
		INSERT INTO vnc_targets (id, name, host, port, view_only, password, created_at)
		VALUES ('v1','desk','127.0.0.1',5900,0,'hunter2',1)`); err != nil {
		t.Fatalf("seed display: %v", err)
	}
	// A row the upgrade must NOT take with it, so a DROP that reached for the
	// wrong name cannot pass this by wrecking the database instead.
	if _, err := raw.Exec(
		`INSERT INTO projects (id, name, path, last_active_at, created_at) VALUES ('p1','Keep','/tmp',1,1)`,
	); err != nil {
		t.Fatalf("seed project: %v", err)
	}
	raw.Close()

	db, err := Open(ctx, path)
	if err != nil {
		t.Fatalf("Open: a database written before this build no longer opens: %v", err)
	}
	defer db.Close()

	if v, verr := db.Version(ctx); verr != nil || v != schemaVersion {
		t.Fatalf("version = %d (err %v), want %d", v, verr, schemaVersion)
	}
	if n := tableCount(t, db, "vnc_targets"); n != 0 {
		t.Errorf("vnc_targets survived the upgrade. It holds VNC passwords in the clear and "+
			"nothing in this build will ever read them again (found %d)", n)
	}
	ps, err := db.ListProjects(ctx)
	if err != nil {
		t.Fatalf("ListProjects: %v", err)
	}
	if len(ps) != 1 || ps[0].Name != "Keep" {
		t.Errorf("the upgrade did not leave the rest of the database alone: %+v", ps)
	}
}

// tableCount reports how many tables of that name sqlite_master holds: 1 while
// it exists, 0 once it does not.
func tableCount(t *testing.T, db *DB, name string) int {
	t.Helper()
	var n int
	if err := db.sql.QueryRowContext(context.Background(),
		`SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?`,
		name).Scan(&n); err != nil {
		t.Fatalf("look for %s: %v", name, err)
	}
	return n
}

// The database is not readable by anybody else, whatever umask the process
// started with.
//
// This was `UMask=0077` in the service unit until it turned out that a umask
// is inherited: the tmux server starts inside the unit, so every file every
// agent in every session created came out 600 too. The mode belongs to the
// database, not to the process, and it has to hold for `vibepanel serve` run
// by hand -- which the unit's setting never covered.
//
// The -wal is checked as well and is the one worth checking. It is created by
// SQLite rather than by this package, it holds committed pages, and a readable
// -wal is readable password hashes.
func TestTheDatabaseIsNotReadableByOthers(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no Unix modes")
	}
	// A permissive umask, which is what a login shell has. Without the chmod
	// the database comes out 0644 here.
	old := syscall.Umask(0o022)
	defer syscall.Umask(old)

	dir := filepath.Join(t.TempDir(), "data")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "vibepanel.db")

	ctx := t.Context()
	db, err := Open(ctx, path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer db.Close()

	// Something that forces a write, so the -wal exists to be checked.
	if _, err := db.CreateUser(ctx, "u1", "tester", "hash"); err != nil {
		t.Fatalf("CreateUser: %v", err)
	}

	for _, c := range []struct {
		path string
		want os.FileMode
	}{
		{path, 0o600},
		{path + "-wal", 0o600},
		{dir, 0o700},
	} {
		fi, err := os.Stat(c.path)
		if err != nil {
			// A -shm or -wal may legitimately not exist yet on some builds;
			// the database and the directory always do.
			if os.IsNotExist(err) && strings.Contains(c.path, "-") {
				continue
			}
			t.Errorf("stat %s: %v", c.path, err)
			continue
		}
		if got := fi.Mode().Perm(); got != c.want {
			t.Errorf("%s is mode %04o, want %04o -- anybody on this machine can read it",
				filepath.Base(c.path), got, c.want)
		}
	}
}

// TestExistingBottomTerminalsSurviveTheMove pins the backfill.
//
// Somebody upgrading has scratch terminals already, and they exist in the
// database as `parent_session_id IS NOT NULL`. If the migration adds the flag
// without setting it, every one of those rows becomes an ordinary session: the
// strip comes up empty and three shells appear in the sidebar, which is not a
// failure anybody would report as a migration bug.
//
// The seed goes in at the version just before the change rather than at v1.
// TestMigrationUpgradesAnExistingDatabase starts at v1, where the parent column
// does not exist yet, so there is nothing there to convert -- and deleting the
// backfill from the migration leaves it green.
func TestExistingBottomTerminalsSurviveTheMove(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "old.db")

	raw, err := sql.Open("sqlite", path+"?_pragma=journal_mode(WAL)&_pragma=foreign_keys(ON)")
	if err != nil {
		t.Fatalf("open raw: %v", err)
	}
	tx, err := raw.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	// Everything before the scratch-terminal migration, which is the one under
	// test. A fixed index rather than `len(migrations) - 1`: that meant "the
	// last one" and was right exactly until the next migration was added, at
	// which point this seeded a database that had already dropped the column it
	// then tried to insert into. Migrations are positional and never
	// renumbered, so the number is stable.
	const scratchMigration = 19 // v20
	prior := scratchMigration
	for i := 0; i < prior; i++ {
		if err := migrations[i].up(tx); err != nil {
			t.Fatalf("apply migration %d: %v", i+1, err)
		}
	}
	if _, err := tx.Exec(fmt.Sprintf("PRAGMA user_version = %d", prior)); err != nil {
		t.Fatalf("set version: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("commit: %v", err)
	}

	for _, stmt := range []string{
		`INSERT INTO projects (id, name, path, last_active_at, created_at)
		     VALUES ('p1','Keep','/tmp',1,1)`,
		`INSERT INTO sessions (id, project_id, tmux_name, created_at)
		     VALUES ('s_agent','p1','vp_agent',1)`,
		`INSERT INTO sessions (id, project_id, tmux_name, created_at, parent_session_id)
		     VALUES ('s_shell','p1','vp_shell',2,'s_agent')`,
	} {
		if _, err := raw.Exec(stmt); err != nil {
			t.Fatalf("seed %q: %v", stmt, err)
		}
	}
	raw.Close()

	db, err := Open(ctx, path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer db.Close()

	shell, err := db.GetSession(ctx, "s_shell")
	if err != nil {
		t.Fatalf("GetSession: %v", err)
	}
	if !shell.Scratch {
		t.Error("a bottom terminal came through the upgrade as an ordinary session; " +
			"it has moved from the strip into the sidebar")
	}
	agent, err := db.GetSession(ctx, "s_agent")
	if err != nil {
		t.Fatalf("GetSession: %v", err)
	}
	if agent.Scratch {
		t.Error("an ordinary session came through the upgrade as a scratch terminal")
	}

	// And it is in the project's strip, which is the thing the flag is for.
	strip, err := db.ListScratchSessions(ctx, "p1")
	if err != nil {
		t.Fatalf("ListScratchSessions: %v", err)
	}
	if len(strip) != 1 || strip[0].ID != "s_shell" {
		t.Errorf("strip = %+v, want the one terminal", strip)
	}

	// The column it was read from is gone, so nothing can grow a cascade on it
	// again. Asking for it must fail.
	if _, err := db.GetSession(ctx, "s_agent"); err != nil {
		t.Fatalf("sanity: %v", err)
	}
	var n int
	if err := db.sql.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name = 'parent_session_id'`,
	).Scan(&n); err != nil {
		t.Fatalf("table_info: %v", err)
	}
	if n != 0 {
		t.Error("parent_session_id is still on the table; it is a dead foreign key " +
			"with ON DELETE CASCADE, which is a trap for the next person who finds it")
	}
}

// Two processes opening a database that needs migrating both come up. The
// panel and the CLI both open it now, and migrate read user_version once,
// outside any transaction: the second opener ran each step the first had
// already run, and the first ALTER TABLE ADD COLUMN it repeated failed with
// "duplicate column". Each step now reads the version inside its own
// transaction.
//
// The file is made first, in WAL and at version 0, as an upgrade finds it.
// Six openers on a file that does not exist yet also race on switching it to
// WAL, which SQLite answers with SQLITE_BUSY without consulting busy_timeout;
// that is a first start, not an upgrade, and not what this is about.
func TestOpenersRacingOnAnUpgradeBothMigrate(t *testing.T) {
	for round := 0; round < 5; round++ {
		path := filepath.Join(t.TempDir(), "race.db")
		seed, err := sql.Open("sqlite", path+"?_pragma=journal_mode(WAL)")
		if err != nil {
			t.Fatal(err)
		}
		if err := seed.Ping(); err != nil {
			t.Fatal(err)
		}
		seed.Close()
		errs := make(chan error, 6)
		var wg sync.WaitGroup
		for i := 0; i < 6; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				db, err := Open(context.Background(), path)
				if err == nil {
					db.Close()
				}
				errs <- err
			}()
		}
		wg.Wait()
		close(errs)
		for err := range errs {
			if err != nil {
				t.Fatalf("round %d: an opener failed: %v", round, err)
			}
		}
	}
}

// The schema's history, by name, in order. A step is added by appending to
// migrations and to this list; nothing above the end of it ever changes.
//
// Positional numbering is what migrate applies, so two branches that each
// append a step both call it the same number, and whichever merges second
// renumbers the other -- after a database somewhere may already have run it
// under the first number. Both branches editing the end of this list is a
// merge conflict, which is the moment to notice.
var migrationHistory = []string{
	"001-initial-schema", "002-bottom-terminals-as-sessions", "003-auth-sessions-and-audit",
	"004-webauthn-credential-data", "005-session-exit", "006-note-revisions", "007-audit-event-names",
	"008-api-tokens", "009-session-rebuild", "010-share-links", "011-token-usage", "012-share-link-board",
	"013-launch-profiles", "014-vnc-targets", "015-share-link-remark-and-lock", "016-session-events",
	"017-drop-vnc-targets", "018-global-note", "019-auth-session-origin", "020-scratch-terminals",
	"021-preview-links", "022-preview-allow-external", "023-share-pages", "024-page-backend",
	"025-drop-idx-sessions-state", "026-chat", "027-usage-file-reader", "028-session-message-menu",
	"029-claude-accounts", "030-project-archive", "031-plugins", "032-plugin-frames", "033-plugin-tokens",
	"034-plugin-access-tokens", "035-session-self-description",
	"036-usage-retain-and-dedupe", "037-share-protection-and-access",
	"038-ephemeral-projects",
	"039-ephemeral-upgrade-grace",
	"040-collab-seats", "041-device-details", "042-messages", "043-message-told",
}

func TestMigrationNamesAreAppendOnly(t *testing.T) {
	if len(migrations) != len(migrationHistory) {
		t.Fatalf("%d migrations and %d names in migrationHistory; a step is added to both, at the end", len(migrations), len(migrationHistory))
	}
	seen := map[string]bool{}
	for i, m := range migrations {
		if m.name != migrationHistory[i] {
			t.Errorf("step %d is %q, history says %q: a step was renamed, reordered or inserted", i+1, m.name, migrationHistory[i])
		}
		if want := fmt.Sprintf("%03d-", i+1); !strings.HasPrefix(m.name, want) {
			t.Errorf("step %d is named %q; its number is its position, %s", i+1, m.name, want)
		}
		if seen[m.name] {
			t.Errorf("two steps are named %q", m.name)
		}
		seen[m.name] = true
	}
}
