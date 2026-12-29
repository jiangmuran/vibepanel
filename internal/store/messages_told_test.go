package store

import (
	"context"
	"testing"
)

// Told is the first telling: a later one does not rewrite how it was told,
// reading counts as telling only for what nothing told, and Untold is what
// is left.
func TestToldIsTheFirstTelling(t *testing.T) {
	ctx := context.Background()
	db := openTest(t)
	add := func(id string) Message {
		m := Message{ID: id, FromKind: PartySession, FromID: "a", FromLabel: "a", ToKind: PartySession, ToID: "b", ToLabel: "b", Mode: ModeInbox, Text: "x", Status: MsgDelivered}
		if err := db.AddMessage(ctx, &m); err != nil {
			t.Fatal(err)
		}
		return m
	}
	one, two, three := add("m1"), add("m2"), add("m3")
	untold := func() []string {
		l, err := db.Untold(ctx, "b", 10)
		if err != nil {
			t.Fatal(err)
		}
		ids := []string{}
		for _, m := range l {
			ids = append(ids, m.ID)
		}
		return ids
	}
	if got := untold(); len(got) != 3 {
		t.Fatalf("untold at first: %v", got)
	}
	if err := db.MarkTold(ctx, ToldNotice, one.ID); err != nil {
		t.Fatal(err)
	}
	if err := db.MarkTold(ctx, ToldWake, one.ID, two.ID); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]string{one.ID: ToldNotice, two.ID: ToldWake} {
		m, err := db.GetMessage(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		if m.ToldHow != want || m.ToldAt == 0 {
			t.Errorf("%s told %q at %d, want %q", id, m.ToldHow, m.ToldAt, want)
		}
	}
	if got := untold(); len(got) != 1 || got[0] != three.ID {
		t.Fatalf("untold after two tellings: %v", got)
	}
	if _, err := db.MarkMessagesRead(ctx, PartySession, "b", 1<<62); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]string{one.ID: ToldNotice, three.ID: ToldRead} {
		m, _ := db.GetMessage(ctx, id)
		if m.ToldHow != want {
			t.Errorf("after reading, %s told %q, want %q", id, m.ToldHow, want)
		}
	}
	if got := untold(); len(got) != 0 {
		t.Fatalf("untold after reading: %v", got)
	}
}
