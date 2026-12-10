package store

import (
	"context"
	"errors"
	"path/filepath"
	"sync"
	"testing"
)

func collabDB(t *testing.T) (*DB, context.Context) {
	t.Helper()
	ctx := context.Background()
	db, err := Open(ctx, filepath.Join(t.TempDir(), "panel.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := db.CreateProject(ctx, "p", "proj", "/tmp/p"); err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{"a", "b"} {
		if _, err := db.CreateSession(ctx, Session{ID: s, ProjectID: "p", TmuxName: "vp_" + s}); err != nil {
			t.Fatal(err)
		}
	}
	return db, ctx
}

func invite(t *testing.T, db *DB, ctx context.Context, session, hash string, now, life int64) CollabSeat {
	t.Helper()
	s, err := db.CreateCollabSeat(ctx, NewCollabSeat{
		SessionID: session, Level: "view", InviteHash: []byte(hash),
		ClaimBy: now + 100, ExpiresAt: now + life, Now: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestAnInviteIsClaimedOnce(t *testing.T) {
	db, ctx := collabDB(t)
	const now = 1000
	s := invite(t, db, ctx, "a", "inv", now, 3600)
	if s.ClaimedAt != 0 || s.HasCode {
		t.Fatalf("fresh invite: %+v", s)
	}
	got, err := db.CollabInviteByHash(ctx, []byte("inv"), now)
	if err != nil || got.ID != s.ID {
		t.Fatalf("invite lookup: %v %+v", err, got)
	}

	// Two browsers at once: exactly one gets the seat.
	var wg sync.WaitGroup
	results := make([]error, 8)
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i] = db.ClaimCollabSeat(ctx, s.ID, []byte("inv"), []byte{byte('c'), byte(i)}, "Mac", now+1)
		}(i)
	}
	wg.Wait()
	won := 0
	for _, err := range results {
		if err == nil {
			won++
		} else if !errors.Is(err, ErrNotFound) {
			t.Fatalf("claim: %v", err)
		}
	}
	if won != 1 {
		t.Fatalf("%d claims succeeded, want 1", won)
	}
	if _, err := db.CollabInviteByHash(ctx, []byte("inv"), now+2); !errors.Is(err, ErrNotFound) {
		t.Errorf("a claimed invite still resolves: %v", err)
	}
	var cookie []byte
	for i, err := range results {
		if err == nil {
			cookie = []byte{byte('c'), byte(i)}
		}
	}
	seat, err := db.CollabSeatByCookie(ctx, cookie, now+2)
	if err != nil || seat.ID != s.ID || seat.Device != "Mac" || seat.ClaimedAt != now+1 {
		t.Fatalf("seat by cookie: %v %+v", err, seat)
	}
}

func TestExpiryIsInTheQueryNotTheSweep(t *testing.T) {
	db, ctx := collabDB(t)
	const now = 1000
	s := invite(t, db, ctx, "a", "inv", now, 50)
	// The claim window (100) outlasts the seat (50): the seat's end wins.
	if s.ClaimBy != now+50 {
		t.Errorf("claim_by %d outlives the seat", s.ClaimBy)
	}
	if _, err := db.CollabInviteByHash(ctx, []byte("inv"), now+50); !errors.Is(err, ErrNotFound) {
		t.Errorf("an expired invite resolves: %v", err)
	}
	if err := db.ClaimCollabSeat(ctx, s.ID, []byte("inv"), []byte("c"), "", now+60); !errors.Is(err, ErrNotFound) {
		t.Errorf("an expired invite is claimable: %v", err)
	}

	s2 := invite(t, db, ctx, "a", "inv2", now, 3600)
	if err := db.ClaimCollabSeat(ctx, s2.ID, []byte("inv2"), []byte("c2"), "", now+1); err != nil {
		t.Fatal(err)
	}
	if _, err := db.CollabSeatByCookie(ctx, []byte("c2"), now+3600); !errors.Is(err, ErrNotFound) {
		t.Errorf("an expired seat resolves by cookie: %v", err)
	}
	if _, err := db.CollabSeatByCookie(ctx, nil, now); !errors.Is(err, ErrNotFound) {
		t.Errorf("an empty cookie resolves: %v", err)
	}
}

func TestASeatEndsWithItsSession(t *testing.T) {
	db, ctx := collabDB(t)
	const now = 1000
	s := invite(t, db, ctx, "a", "inv", now, 3600)
	if err := db.ClaimCollabSeat(ctx, s.ID, []byte("inv"), []byte("c"), "", now); err != nil {
		t.Fatal(err)
	}
	if _, err := db.CreateCollabProposal(ctx, s.ID, "a", "hello", now, 10); err != nil {
		t.Fatal(err)
	}
	other := invite(t, db, ctx, "b", "inv-b", now, 3600)
	if err := db.DeleteSession(ctx, "a"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.CollabSeatByCookie(ctx, []byte("c"), now); !errors.Is(err, ErrNotFound) {
		t.Errorf("a seat outlived its session: %v", err)
	}
	var n int
	if err := db.sql.QueryRowContext(ctx, `SELECT COUNT(*) FROM collab_proposals`).Scan(&n); err != nil || n != 0 {
		t.Errorf("proposals outlived their session: %d %v", n, err)
	}
	if _, err := db.CollabSeatByID(ctx, other.ID); err != nil {
		t.Errorf("another session's seat went too: %v", err)
	}
}

func TestWrongCodesBurnTheInvite(t *testing.T) {
	db, ctx := collabDB(t)
	const now = 1000
	s, err := db.CreateCollabSeat(ctx, NewCollabSeat{
		SessionID: "a", Level: "keys", InviteHash: []byte("inv"), CodeHash: "argon",
		ClaimBy: now + 100, ExpiresAt: now + 3600, Now: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !s.HasCode || s.CodeHash() != "argon" {
		t.Fatalf("code not kept: %+v", s)
	}
	// Eight at once, as a script would send them: five get a try, three
	// find none left, whatever order they land in.
	var wg sync.WaitGroup
	var mu sync.Mutex
	tries := map[int]bool{}
	refused := 0
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			n, err := db.SpendCollabCodeTry(ctx, s.ID, 5)
			mu.Lock()
			defer mu.Unlock()
			if errors.Is(err, ErrNotFound) {
				refused++
				return
			}
			if err != nil {
				t.Error(err)
				return
			}
			tries[n] = true
		}()
	}
	wg.Wait()
	if len(tries) != 5 || refused != 3 {
		t.Fatalf("tries %v and %d refused, want 1-5 and 3", tries, refused)
	}
	if err := db.BurnCollabInvite(ctx, s.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.CollabInviteByHash(ctx, []byte("inv"), now); !errors.Is(err, ErrNotFound) {
		t.Errorf("a burned invite resolves: %v", err)
	}
}

func TestBurningLeavesAClaimedSeat(t *testing.T) {
	db, ctx := collabDB(t)
	const now = 1000
	s := invite(t, db, ctx, "a", "inv", now, 3600)
	if err := db.ClaimCollabSeat(ctx, s.ID, []byte("inv"), []byte("cookie"), "", now); err != nil {
		t.Fatal(err)
	}
	if err := db.BurnCollabInvite(ctx, s.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.CollabSeatByCookie(ctx, []byte("cookie"), now); err != nil {
		t.Errorf("burning a claimed seat took it away: %v", err)
	}
}

func TestAProposalQueueIsCappedInTheInsert(t *testing.T) {
	db, ctx := collabDB(t)
	const now = 1000
	s := invite(t, db, ctx, "a", "inv", now, 3600)
	var wg sync.WaitGroup
	var mu sync.Mutex
	made, full := 0, 0
	for range 10 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := db.CreateCollabProposal(ctx, s.ID, "a", "x", now, 5)
			mu.Lock()
			defer mu.Unlock()
			switch {
			case err == nil:
				made++
			case errors.Is(err, ErrProposalQueueFull):
				full++
			default:
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if made != 5 || full != 5 {
		t.Errorf("%d made and %d refused, want 5 and 5", made, full)
	}
}

func TestAProposalIsDecidedOnce(t *testing.T) {
	db, ctx := collabDB(t)
	const now = 1000
	s := invite(t, db, ctx, "a", "inv", now, 3600)
	p, err := db.CreateCollabProposal(ctx, s.ID, "a", "run the tests", now, 10)
	if err != nil {
		t.Fatal(err)
	}
	pend, err := db.PendingCollabProposals(ctx, now)
	if err != nil || len(pend) != 1 || pend[0].ID != p.ID {
		t.Fatalf("pending: %v %+v", err, pend)
	}
	var wg sync.WaitGroup
	won := make(chan struct{}, 8)
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := db.DecideCollabProposal(ctx, p.ID, ProposalSent, now+1); err == nil {
				won <- struct{}{}
			}
		}()
	}
	wg.Wait()
	close(won)
	if len(won) != 1 {
		t.Fatalf("%d approvals went through, want 1: the line would be typed that many times", len(won))
	}
	if _, err := db.DecideCollabProposal(ctx, p.ID, "pending", now); err == nil {
		t.Error("decided as pending")
	}
	if err := db.UndecideCollabProposal(ctx, p.ID); err != nil {
		t.Fatal(err)
	}
	if n, _ := db.CountPendingProposals(ctx, s.ID, now+2); n != 1 {
		t.Errorf("undecided proposal not pending: %d", n)
	}
	// A day later nobody can approve it any more.
	if _, err := db.DecideCollabProposal(ctx, p.ID, ProposalSent, now+ProposalPendingLife+1); !errors.Is(err, ErrNotFound) {
		t.Errorf("a stale proposal was approved: %v", err)
	}
}

func TestTheSweepTakesWhatCannotBeUsed(t *testing.T) {
	db, ctx := collabDB(t)
	const now = 1000
	unclaimed := invite(t, db, ctx, "a", "u", now, 3600)
	expired := invite(t, db, ctx, "a", "e", now, 3600)
	if err := db.ClaimCollabSeat(ctx, expired.ID, []byte("e"), []byte("ce"), "", now); err != nil {
		t.Fatal(err)
	}
	live := invite(t, db, ctx, "a", "l", now, 3*24*3600)
	if err := db.ClaimCollabSeat(ctx, live.ID, []byte("l"), []byte("cl"), "", now); err != nil {
		t.Fatal(err)
	}
	old, _ := db.CreateCollabProposal(ctx, live.ID, "a", "old pending", now, 10)
	decided, _ := db.CreateCollabProposal(ctx, live.ID, "a", "decided", now, 10)
	if _, err := db.DecideCollabProposal(ctx, decided.ID, ProposalRejected, now); err != nil {
		t.Fatal(err)
	}

	at := int64(now + 3600)
	gone, err := db.SweepCollab(ctx, at)
	if err != nil {
		t.Fatal(err)
	}
	if len(gone) != 2 {
		t.Errorf("swept %v, want the unclaimed invite and the expired seat", gone)
	}
	for _, id := range []string{unclaimed.ID, expired.ID} {
		if _, err := db.CollabSeatByID(ctx, id); !errors.Is(err, ErrNotFound) {
			t.Errorf("%s survived the sweep", id)
		}
	}
	if _, err := db.CollabSeatByID(ctx, live.ID); err != nil {
		t.Errorf("a live seat was swept: %v", err)
	}
	// A day on, the pending proposal is stale; the decided one is kept a week.
	if _, err := db.SweepCollab(ctx, now+ProposalPendingLife); err != nil {
		t.Fatal(err)
	}
	if _, err := db.CollabProposal(ctx, old.ID); !errors.Is(err, ErrNotFound) {
		t.Error("a day-old pending proposal survived")
	}
	if _, err := db.CollabProposal(ctx, decided.ID); err != nil {
		t.Error("a decided proposal went before its week")
	}
}

func TestLevelChangeMovesTheExpiry(t *testing.T) {
	db, ctx := collabDB(t)
	const now = 1000
	s := invite(t, db, ctx, "a", "inv", now, 7*24*3600)
	if err := db.SetCollabSeatLevel(ctx, s.ID, "drive", now+24*3600, true); err != nil {
		t.Fatal(err)
	}
	got, _ := db.CollabSeatByID(ctx, s.ID)
	if got.Level != "drive" || got.ExpiresAt != now+24*3600 || !got.OnlyOnline || got.ClaimBy > got.ExpiresAt {
		t.Errorf("after level change: %+v", got)
	}
	all, one, err := db.CountLiveCollabSeats(ctx, "a", now)
	if err != nil || all != 1 || one != 1 {
		t.Errorf("count: %d %d %v", all, one, err)
	}
	ids, err := db.DeleteAllCollabSeats(ctx)
	if err != nil || len(ids) != 1 {
		t.Errorf("delete all: %v %v", ids, err)
	}
}

func TestSeatProposalsAreTheLatest(t *testing.T) {
	db, ctx := collabDB(t)
	const now = 1000
	s := invite(t, db, ctx, "a", "inv", now, 3600)
	for i := range 5 {
		if _, err := db.CreateCollabProposal(ctx, s.ID, "a", string(rune('a'+i)), now+int64(i), 10); err != nil {
			t.Fatal(err)
		}
	}
	got, err := db.SeatProposals(ctx, s.ID, 3, now+10)
	if err != nil || len(got) != 3 || got[0].Text != "c" || got[2].Text != "e" {
		t.Fatalf("latest three oldest first: %v %+v", err, got)
	}
}
