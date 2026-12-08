package store

import (
	"context"
	"errors"
	"testing"

	"github.com/jiangmuran/vibepanel/internal/session"
)

// The sidebar's drag of a session into another project's group. Each refusal
// below has a test that the move would otherwise make, because each one is a
// way of losing a running agent or its directory rather than a nicety.
func TestMoveSession(t *testing.T) {
	ctx := context.Background()
	db := openTest(t)
	mk := func(id string) Project {
		p, err := db.CreateProject(ctx, id, id, "/tmp/"+id)
		if err != nil {
			t.Fatalf("CreateProject %s: %v", id, err)
		}
		return p
	}
	a, b := mk("a"), mk("b")
	archived := mk("old")
	if err := db.ArchiveProject(ctx, archived.ID, false); err != nil {
		t.Fatalf("ArchiveProject: %v", err)
	}
	temp, err := db.CreateEphemeralProject(ctx, "tmp", "tmp", "/tmp/tmp")
	if err != nil {
		t.Fatalf("CreateEphemeralProject: %v", err)
	}
	sess := func(id, pid string, scratch bool) {
		if _, err := db.CreateSession(ctx, Session{ID: id, ProjectID: pid, TmuxName: "vp_" + id, State: session.StateWorking, Scratch: scratch}); err != nil {
			t.Fatalf("CreateSession %s: %v", id, err)
		}
	}
	sess("s1", a.ID, false)
	sess("strip", a.ID, true)
	sess("t1", temp.ID, false)
	idx := 3
	if err := db.SetSessionSortIndex(ctx, "s1", &idx); err != nil {
		t.Fatalf("SetSessionSortIndex: %v", err)
	}

	projectOf := func(id string) Session {
		t.Helper()
		s, err := db.GetSession(ctx, id)
		if err != nil {
			t.Fatalf("GetSession %s: %v", id, err)
		}
		return s
	}

	if err := db.MoveSession(ctx, "s1", b.ID); err != nil {
		t.Fatalf("move s1 to b: %v", err)
	}
	got := projectOf("s1")
	if got.ProjectID != b.ID {
		t.Fatalf("s1 is in %s after moving it to b", got.ProjectID)
	}
	// A position among a's sessions is not one among b's.
	if got.SortIndex != nil {
		t.Errorf("s1 kept sort index %d across the move", *got.SortIndex)
	}
	if ss, _ := db.ListProjectSessions(ctx, b.ID); len(ss) != 1 || ss[0].ID != "s1" {
		t.Errorf("b lists %+v, want s1", ss)
	}

	// Into the project it is already in: nothing to do, nothing wrong.
	if err := db.MoveSession(ctx, "s1", b.ID); err != nil {
		t.Errorf("moving s1 to the project it is in: %v", err)
	}

	refused := []struct {
		name, id, to string
	}{
		{"into an archived project", "s1", archived.ID},
		{"into a temporary workspace", "s1", temp.ID},
		{"out of a temporary workspace", "t1", a.ID},
		{"a terminal from the strip", "strip", b.ID},
	}
	for _, c := range refused {
		before := projectOf(c.id).ProjectID
		if err := db.MoveSession(ctx, c.id, c.to); !errors.Is(err, ErrCannotMove) {
			t.Errorf("%s: err = %v, want ErrCannotMove", c.name, err)
		}
		if after := projectOf(c.id).ProjectID; after != before {
			t.Errorf("%s: refused, and the session moved anyway (%s -> %s)", c.name, before, after)
		}
	}

	if err := db.MoveSession(ctx, "nope", a.ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("unknown session: err = %v, want ErrNotFound", err)
	}
	if err := db.MoveSession(ctx, "s1", "nope"); !errors.Is(err, ErrNotFound) {
		t.Errorf("unknown project: err = %v, want ErrNotFound", err)
	}
}
