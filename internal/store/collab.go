package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/jiangmuran/vibepanel/internal/id"
)

// A seat is one person's access to one session (docs/collab.md). Until it is
// claimed it is an invite: invite_hash is set and cookie_hash is NULL. A claim
// swaps the two in one statement. Neither hash is ever sent anywhere, and the
// row holds no token in any form that could be turned back into one -- unlike
// share links, there is no sealed copy, because nobody needs to copy an
// invite twice: it is single-use.
//
// These tables are consulted by the seat routes and the owner's routes and
// nothing else. currentUser does not read them, which is what makes a seat
// cookie presented anywhere else an unknown string.

// CollabSeat is a seat as the owner's list and the seat routes see it.
type CollabSeat struct {
	ID        string `json:"id"`
	SessionID string `json:"sessionId"`
	Level     string `json:"level"`
	Label     string `json:"label"`
	// HasCode says an invite asks for a code before it can be claimed. The
	// code's hash never leaves this package's callers.
	HasCode    bool   `json:"hasCode"`
	Device     string `json:"device"`
	OnlyOnline bool   `json:"onlyOnline"`
	// ClaimBy is when an unclaimed invite stops working; ExpiresAt is when
	// the seat does, claimed or not. Unix seconds, never zero.
	ClaimBy    int64 `json:"claimBy"`
	ExpiresAt  int64 `json:"expiresAt"`
	CreatedAt  int64 `json:"createdAt"`
	ClaimedAt  int64 `json:"claimedAt"`
	LastSeenAt int64 `json:"lastSeenAt"`

	codeHash     string
	codeFailures int
}

// CodeHash is the password hash of the invite's code, or "" when it has
// none. A method rather than a field so that no JSON encoding of a seat can
// carry it by accident.
func (s CollabSeat) CodeHash() string { return s.codeHash }

// CodeFailures is how many wrong codes the invite has been given.
func (s CollabSeat) CodeFailures() int { return s.codeFailures }

// NewCollabSeat is what the owner's invite becomes.
type NewCollabSeat struct {
	SessionID  string
	Level      string
	Label      string
	InviteHash []byte
	CodeHash   string
	OnlyOnline bool
	ClaimBy    int64
	ExpiresAt  int64
	Now        int64
}

const collabSeatColumns = `id, session_id, level, label, code_hash, code_failures,
	cookie_hash IS NOT NULL, device, only_online, claim_by, expires_at, created_at, claimed_at, last_seen_at`

func scanCollabSeat(row scanner) (CollabSeat, error) {
	var s CollabSeat
	var claimed bool
	err := row.Scan(&s.ID, &s.SessionID, &s.Level, &s.Label, &s.codeHash, &s.codeFailures,
		&claimed, &s.Device, &s.OnlyOnline, &s.ClaimBy, &s.ExpiresAt, &s.CreatedAt, &s.ClaimedAt, &s.LastSeenAt)
	s.HasCode = s.codeHash != ""
	if claimed && s.ClaimedAt == 0 {
		// Cannot happen through this package; said rather than assumed,
		// because "claimed" is read from ClaimedAt everywhere above here.
		s.ClaimedAt = s.CreatedAt
	}
	return s, err
}

// CreateCollabSeat stores a new invite.
func (d *DB) CreateCollabSeat(ctx context.Context, in NewCollabSeat) (CollabSeat, error) {
	if len(in.InviteHash) == 0 || in.ExpiresAt <= in.Now || in.ClaimBy <= in.Now {
		return CollabSeat{}, errors.New("store: an invite needs a token and a future expiry")
	}
	seatID := id.New()
	_, err := d.sql.ExecContext(ctx, `INSERT INTO collab_seats
		(id, session_id, level, label, invite_hash, code_hash, only_online, claim_by, expires_at, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		seatID, in.SessionID, in.Level, in.Label, in.InviteHash, in.CodeHash, in.OnlyOnline,
		min(in.ClaimBy, in.ExpiresAt), in.ExpiresAt, in.Now)
	if err != nil {
		return CollabSeat{}, fmt.Errorf("store: create collab seat: %w", err)
	}
	return d.CollabSeatByID(ctx, seatID)
}

// CollabSeatByID is a seat by its id, live or not. For the owner's routes,
// which then decide; the seat routes resolve by cookie.
func (d *DB) CollabSeatByID(ctx context.Context, seatID string) (CollabSeat, error) {
	s, err := scanCollabSeat(d.sql.QueryRowContext(ctx,
		`SELECT `+collabSeatColumns+` FROM collab_seats WHERE id = ?`, seatID))
	if errors.Is(err, sql.ErrNoRows) {
		return CollabSeat{}, ErrNotFound
	}
	if err != nil {
		return CollabSeat{}, fmt.Errorf("store: collab seat: %w", err)
	}
	return s, nil
}

// CollabInviteByHash is the unclaimed, unexpired invite with this token, or
// ErrNotFound. "Used", "expired" and "never existed" are one answer on
// purpose: the person holding the link learns nothing from which it was.
func (d *DB) CollabInviteByHash(ctx context.Context, inviteHash []byte, now int64) (CollabSeat, error) {
	s, err := scanCollabSeat(d.sql.QueryRowContext(ctx,
		`SELECT `+collabSeatColumns+` FROM collab_seats
		 WHERE invite_hash = ? AND cookie_hash IS NULL AND claim_by > ? AND expires_at > ?`,
		inviteHash, now, now))
	if errors.Is(err, sql.ErrNoRows) {
		return CollabSeat{}, ErrNotFound
	}
	if err != nil {
		return CollabSeat{}, fmt.Errorf("store: collab invite: %w", err)
	}
	return s, nil
}

// SpendCollabCodeTry takes one of an invite's code tries, before the code
// is checked, and says which try it is (from 1). ErrNotFound means the invite
// is claimed, gone, or out of tries.
//
// Before, not after: counting a wrong code once it had been checked let a
// burst of parallel claims each be checked before any of them was counted,
// so "five tries" was five plus however many arrived at once. Taken here, in
// one guarded UPDATE, the sixth request finds none left whatever the timing.
//
// The code is six digits, so it is guessable by anyone allowed to keep
// guessing; the invite going away after a handful is what makes it worth
// having. The owner sees the row vanish and makes another.
func (d *DB) SpendCollabCodeTry(ctx context.Context, seatID string, max int) (int, error) {
	var n int
	err := d.sql.QueryRowContext(ctx, `UPDATE collab_seats SET code_failures = code_failures + 1
		WHERE id = ? AND cookie_hash IS NULL AND code_failures < ? RETURNING code_failures`, seatID, max).Scan(&n)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrNotFound
	}
	if err != nil {
		return 0, fmt.Errorf("store: spend collab code try: %w", err)
	}
	return n, nil
}

// BurnCollabInvite deletes an invite nobody has claimed. A claimed seat is
// left alone: the right code arriving beside four wrong ones wins the seat,
// and the fifth wrong one must not then take it away.
func (d *DB) BurnCollabInvite(ctx context.Context, seatID string) error {
	if _, err := d.sql.ExecContext(ctx, `DELETE FROM collab_seats WHERE id = ? AND cookie_hash IS NULL`, seatID); err != nil {
		return fmt.Errorf("store: burn collab invite: %w", err)
	}
	return nil
}

// ClaimCollabSeat turns an invite into a seat: the invite's hash is cleared
// and the cookie's set in one statement, which is guarded on the invite's
// hash still being there. Two browsers claiming at once: one row changes,
// the other claim gets ErrNotFound.
func (d *DB) ClaimCollabSeat(ctx context.Context, seatID string, inviteHash, cookieHash []byte, device string, now int64) error {
	if len(cookieHash) == 0 {
		return errors.New("store: a seat needs a cookie")
	}
	return d.exec1(ctx, `UPDATE collab_seats
		SET invite_hash = NULL, cookie_hash = ?, device = ?, claimed_at = ?, last_seen_at = ?
		WHERE id = ? AND invite_hash = ? AND cookie_hash IS NULL AND claim_by > ? AND expires_at > ?`,
		cookieHash, device, now, now, seatID, inviteHash, now, now)
}

// CollabSeatByCookie is the live seat this cookie claimed, or ErrNotFound.
// Expiry is in the query: an expired seat is not a seat, whether or not the
// sweep has reached it yet.
func (d *DB) CollabSeatByCookie(ctx context.Context, cookieHash []byte, now int64) (CollabSeat, error) {
	if len(cookieHash) == 0 {
		return CollabSeat{}, ErrNotFound
	}
	s, err := scanCollabSeat(d.sql.QueryRowContext(ctx,
		`SELECT `+collabSeatColumns+` FROM collab_seats WHERE cookie_hash = ? AND expires_at > ?`,
		cookieHash, now))
	if errors.Is(err, sql.ErrNoRows) {
		return CollabSeat{}, ErrNotFound
	}
	if err != nil {
		return CollabSeat{}, fmt.Errorf("store: collab seat by cookie: %w", err)
	}
	return s, nil
}

// TouchCollabSeat records that the seat was used.
func (d *DB) TouchCollabSeat(ctx context.Context, seatID string, now int64) error {
	_, err := d.sql.ExecContext(ctx, `UPDATE collab_seats SET last_seen_at = ? WHERE id = ?`, now, seatID)
	return err
}

// liveSeat is the filter for a row that is still somebody's access or still
// an invite somebody could open.
const liveSeat = `expires_at > ? AND (cookie_hash IS NOT NULL OR claim_by > ?)`

// ListCollabSeats is every live seat and invite, oldest first.
func (d *DB) ListCollabSeats(ctx context.Context, now int64) ([]CollabSeat, error) {
	rows, err := d.sql.QueryContext(ctx,
		`SELECT `+collabSeatColumns+` FROM collab_seats WHERE `+liveSeat+` ORDER BY created_at, id`, now, now)
	if err != nil {
		return nil, fmt.Errorf("store: list collab seats: %w", err)
	}
	defer rows.Close()
	out := []CollabSeat{}
	for rows.Next() {
		s, err := scanCollabSeat(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan collab seat: %w", err)
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// CountLiveCollabSeats is how many seats and invites are live, everywhere
// and for one session.
func (d *DB) CountLiveCollabSeats(ctx context.Context, sessionID string, now int64) (all, session int, err error) {
	err = d.sql.QueryRowContext(ctx, `SELECT COUNT(*), COALESCE(SUM(session_id = ?), 0)
		FROM collab_seats WHERE `+liveSeat, sessionID, now, now).Scan(&all, &session)
	if err != nil {
		return 0, 0, fmt.Errorf("store: count collab seats: %w", err)
	}
	return all, session, nil
}

// SetCollabSeatLevel changes what a seat may do, and with it the expiry and
// the online rule, which the caller has already worked out for the level.
func (d *DB) SetCollabSeatLevel(ctx context.Context, seatID, level string, expiresAt int64, onlyOnline bool) error {
	return d.exec1(ctx, `UPDATE collab_seats SET level = ?, expires_at = ?, only_online = ?,
		claim_by = MIN(claim_by, ?) WHERE id = ?`, level, expiresAt, onlyOnline, expiresAt, seatID)
}

// DeleteCollabSeat removes one seat, and its proposals with it.
func (d *DB) DeleteCollabSeat(ctx context.Context, seatID string) error {
	return d.exec1(ctx, `DELETE FROM collab_seats WHERE id = ?`, seatID)
}

// DeleteAllCollabSeats removes every seat and invite: "take everything back".
// Returns the ids, so the caller can close what each had open.
func (d *DB) DeleteAllCollabSeats(ctx context.Context) ([]string, error) {
	rows, err := d.sql.QueryContext(ctx, `DELETE FROM collab_seats RETURNING id`)
	if err != nil {
		return nil, fmt.Errorf("store: delete collab seats: %w", err)
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			return nil, err
		}
		ids = append(ids, s)
	}
	return ids, rows.Err()
}

// Proposal states.
const (
	ProposalPending  = "pending"
	ProposalSent     = "sent"
	ProposalRejected = "rejected"
)

// Proposal lifetimes: a pending one nobody answered within a day is stale
// (the screen it was about has moved on), and a decided one is kept a week
// so its author can see what became of it.
const (
	ProposalPendingLife = 24 * 60 * 60
	ProposalKeep        = 7 * 24 * 60 * 60
)

// CollabProposal is a line a guest wrote for the owner to approve.
type CollabProposal struct {
	ID        string `json:"id"`
	SeatID    string `json:"seatId"`
	SessionID string `json:"sessionId"`
	Text      string `json:"text"`
	State     string `json:"state"`
	CreatedAt int64  `json:"createdAt"`
	DecidedAt int64  `json:"decidedAt"`
	// Label is the seat's label, filled in by the owner's listing.
	Label string `json:"label"`
}

const proposalColumns = `p.id, p.seat_id, p.session_id, p.text, p.state, p.created_at, p.decided_at, s.label`

func scanProposal(row scanner) (CollabProposal, error) {
	var p CollabProposal
	err := row.Scan(&p.ID, &p.SeatID, &p.SessionID, &p.Text, &p.State, &p.CreatedAt, &p.DecidedAt, &p.Label)
	return p, err
}

// ErrProposalQueueFull is a seat with as many proposals waiting as it may have.
var ErrProposalQueueFull = errors.New("store: too many proposals waiting")

// CreateCollabProposal stores a guest's line as pending, unless the seat
// already has max waiting. The count is inside the INSERT: counting first
// and inserting after let parallel requests each see room for one more.
func (d *DB) CreateCollabProposal(ctx context.Context, seatID, sessionID, text string, now int64, max int) (CollabProposal, error) {
	pid := id.New()
	res, err := d.sql.ExecContext(ctx, `INSERT INTO collab_proposals (id, seat_id, session_id, text, state, created_at)
		SELECT ?, ?, ?, ?, ?, ?
		WHERE (SELECT COUNT(*) FROM collab_proposals WHERE seat_id = ? AND state = ? AND created_at > ?) < ?`,
		pid, seatID, sessionID, text, ProposalPending, now,
		seatID, ProposalPending, now-ProposalPendingLife, max)
	if err != nil {
		return CollabProposal{}, fmt.Errorf("store: create proposal: %w", err)
	}
	if n, err := res.RowsAffected(); err == nil && n == 0 {
		return CollabProposal{}, ErrProposalQueueFull
	}
	return d.CollabProposal(ctx, pid)
}

// CollabProposal is one proposal by id.
func (d *DB) CollabProposal(ctx context.Context, proposalID string) (CollabProposal, error) {
	p, err := scanProposal(d.sql.QueryRowContext(ctx, `SELECT `+proposalColumns+`
		FROM collab_proposals p JOIN collab_seats s ON s.id = p.seat_id WHERE p.id = ?`, proposalID))
	if errors.Is(err, sql.ErrNoRows) {
		return CollabProposal{}, ErrNotFound
	}
	if err != nil {
		return CollabProposal{}, fmt.Errorf("store: proposal: %w", err)
	}
	return p, nil
}

// CountPendingProposals is how many of a seat's proposals are waiting.
func (d *DB) CountPendingProposals(ctx context.Context, seatID string, now int64) (int, error) {
	var n int
	err := d.sql.QueryRowContext(ctx, `SELECT COUNT(*) FROM collab_proposals
		WHERE seat_id = ? AND state = ? AND created_at > ?`, seatID, ProposalPending, now-ProposalPendingLife).Scan(&n)
	return n, err
}

// PendingCollabProposals is every proposal waiting for the owner, oldest
// first, from seats that are still live.
func (d *DB) PendingCollabProposals(ctx context.Context, now int64) ([]CollabProposal, error) {
	rows, err := d.sql.QueryContext(ctx, `SELECT `+proposalColumns+`
		FROM collab_proposals p JOIN collab_seats s ON s.id = p.seat_id
		WHERE p.state = ? AND p.created_at > ? AND s.expires_at > ?
		ORDER BY p.created_at, p.id`, ProposalPending, now-ProposalPendingLife, now)
	if err != nil {
		return nil, fmt.Errorf("store: pending proposals: %w", err)
	}
	return collectProposals(rows)
}

// SeatProposals is a seat's latest proposals, oldest first: what its author
// sees about what became of them.
func (d *DB) SeatProposals(ctx context.Context, seatID string, limit int, now int64) ([]CollabProposal, error) {
	rows, err := d.sql.QueryContext(ctx, `SELECT * FROM (SELECT `+proposalColumns+`
		FROM collab_proposals p JOIN collab_seats s ON s.id = p.seat_id
		WHERE p.seat_id = ? AND (p.state != ? OR p.created_at > ?)
		ORDER BY p.created_at DESC, p.id DESC LIMIT ?) ORDER BY 6, 1`,
		seatID, ProposalPending, now-ProposalPendingLife, limit)
	if err != nil {
		return nil, fmt.Errorf("store: seat proposals: %w", err)
	}
	return collectProposals(rows)
}

func collectProposals(rows *sql.Rows) ([]CollabProposal, error) {
	defer rows.Close()
	out := []CollabProposal{}
	for rows.Next() {
		p, err := scanProposal(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan proposal: %w", err)
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// DecideCollabProposal moves a pending proposal to sent or rejected, and
// ErrNotFound if it is not pending any more. The guard is what keeps two
// approvals of one proposal -- two tabs, a double click -- from typing it
// twice: only one UPDATE finds it pending.
func (d *DB) DecideCollabProposal(ctx context.Context, proposalID, state string, now int64) (CollabProposal, error) {
	if state != ProposalSent && state != ProposalRejected {
		return CollabProposal{}, fmt.Errorf("store: a proposal is decided as sent or rejected, not %q", state)
	}
	if err := d.exec1(ctx, `UPDATE collab_proposals SET state = ?, decided_at = ?
		WHERE id = ? AND state = ? AND created_at > ?`,
		state, now, proposalID, ProposalPending, now-ProposalPendingLife); err != nil {
		return CollabProposal{}, err
	}
	return d.CollabProposal(ctx, proposalID)
}

// UndecideCollabProposal puts a proposal back to pending: an approval whose
// paste failed must not say it was sent.
func (d *DB) UndecideCollabProposal(ctx context.Context, proposalID string) error {
	return d.exec1(ctx, `UPDATE collab_proposals SET state = ?, decided_at = 0 WHERE id = ?`, ProposalPending, proposalID)
}

// DueCollabSeats is what SweepCollab is about to delete, asked first so the
// guests watching can be told it expired rather than that it vanished.
func (d *DB) DueCollabSeats(ctx context.Context, now int64) ([]string, error) {
	rows, err := d.sql.QueryContext(ctx, `SELECT id FROM collab_seats
		WHERE expires_at <= ? OR (cookie_hash IS NULL AND claim_by <= ?)`, now, now)
	if err != nil {
		return nil, fmt.Errorf("store: due collab seats: %w", err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// SweepCollab deletes what can no longer be used: seats past their expiry,
// invites past their claim window, pending proposals nobody answered in a
// day and decided ones older than a week. Returns the seats it deleted.
func (d *DB) SweepCollab(ctx context.Context, now int64) ([]string, error) {
	rows, err := d.sql.QueryContext(ctx, `DELETE FROM collab_seats
		WHERE expires_at <= ? OR (cookie_hash IS NULL AND claim_by <= ?) RETURNING id`, now, now)
	if err != nil {
		return nil, fmt.Errorf("store: sweep collab seats: %w", err)
	}
	var gone []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			rows.Close()
			return nil, err
		}
		gone = append(gone, s)
	}
	// A cursor that stopped early on an error looks like the end of the
	// list: the seats after it would be deleted with nobody told to end
	// their screens. Those screens still end at their next look at the
	// seat; the error is what says why they were late.
	if err := rows.Err(); err != nil {
		rows.Close()
		return gone, fmt.Errorf("store: sweep collab seats: %w", err)
	}
	rows.Close()
	if _, err := d.sql.ExecContext(ctx, `DELETE FROM collab_proposals
		WHERE (state = ? AND created_at <= ?) OR (state != ? AND decided_at <= ?)`,
		ProposalPending, now-ProposalPendingLife, ProposalPending, now-ProposalKeep); err != nil {
		return gone, fmt.Errorf("store: sweep proposals: %w", err)
	}
	return gone, nil
}
