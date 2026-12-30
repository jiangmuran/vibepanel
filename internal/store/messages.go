package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

// Messages between sessions, the owner and programs (docs/messages.md).
//
// The store keeps the envelope and the words; it decides nothing. Who may
// write to whom is internal/httpapi/messages.go's reach, one function, so the
// rule is in one place and the table cannot be read as permission by a
// caller that skipped it.

// Party kinds. A program is something holding an API token: it writes as the
// owner can, under the token's name, and is never written to.
const (
	PartySession = "session"
	PartyOwner   = "owner"
	PartyProgram = "program"
)

// Delivery modes (docs/messages.md, "Four ways in").
const (
	ModeInbox   = "inbox"
	ModeContext = "context"
	ModeFile    = "file"
	ModeStream  = "stream"
)

// Statuses. Refused is the panel's answer before delivery; rejected is the
// recipient's after it.
const (
	MsgQueued    = "queued"
	MsgDelivered = "delivered"
	MsgRead      = "read"
	MsgRefused   = "refused"
	MsgRejected  = "rejected"
)

// Rule kinds and their values.
const (
	RuleProjectReach  = "project-reach"
	RuleSessionAccept = "session-accept"

	ReachProject = "project" // the default: within the project, and its links
	ReachClosed  = "closed"  // no session here writes out or is written to

	AcceptInbox   = "inbox"   // the default
	AcceptContext = "context" // also typed into the prompt, when it is safe to
	AcceptClosed  = "closed"  // nothing from another session
)

// MaxMessageText is a message's length in runes. A message is a note to
// another agent, not a file; a file has its own mode.
const MaxMessageText = 8000

// Message is one envelope.
type Message struct {
	Seq         int64  `json:"seq"`
	ID          string `json:"id"`
	CreatedAt   int64  `json:"createdAt"`
	FromKind    string `json:"fromKind"`
	FromID      string `json:"fromId"`
	FromLabel   string `json:"fromLabel"`
	FromProject string `json:"fromProject"`
	ToKind      string `json:"toKind"`
	ToID        string `json:"toId"`
	ToLabel     string `json:"toLabel"`
	ToProject   string `json:"toProject"`
	ReplyTo     string `json:"replyTo"`
	Mode        string `json:"mode"`
	Text        string `json:"text"`
	FileName    string `json:"fileName"`
	// FilePath is where a file landed on the server, for the recipient to
	// read. Not sent to the page: it is a path on the server.
	FilePath  string `json:"-"`
	FileBytes int64  `json:"fileBytes"`
	Status    string `json:"status"`
	Why       string `json:"why"`
	StatusAt  int64  `json:"statusAt"`
	// ToldAt is when the recipient agent was told the message was there,
	// zero while nobody has; ToldHow is which of the Told* ways it was.
	ToldAt  int64  `json:"toldAt"`
	ToldHow string `json:"toldHow"`
	// IntroOf is, on one of an introduction's two messages, the session
	// the recipient was introduced to; IntroNote the person's line with it.
	IntroOf   string `json:"introOf"`
	IntroNote string `json:"introNote"`
}

// How an agent was told (Message.ToldHow).
const (
	// ToldBrief: counted in the brief its SessionStart hook was answered with.
	ToldBrief = "brief"
	// ToldNotice: named in a hook answer while it worked.
	ToldNotice = "notice"
	// ToldStop: handed over as the reason not to stop.
	ToldStop = "stop"
	// ToldTyped: typed into its prompt.
	ToldTyped = "typed"
	// ToldNudge: the owner had a line typed into its prompt about it.
	ToldNudge = "nudge"
	// ToldWake: it was at rest, and the panel typed one line into its
	// prompt naming who wrote; the words stayed in the inbox.
	ToldWake = "wake"
	// ToldRead: it read the message without having been told.
	ToldRead = "read"
)

const messageColumns = `seq, id, created_at, from_kind, from_id, from_label, from_project,
	to_kind, to_id, to_label, to_project, reply_to, mode, text, file_name, file_path, file_bytes,
	status, why, status_at, told_at, told_how, intro_of, intro_note`

func scanMessage(r scanner) (Message, error) {
	var m Message
	err := r.Scan(&m.Seq, &m.ID, &m.CreatedAt, &m.FromKind, &m.FromID, &m.FromLabel, &m.FromProject,
		&m.ToKind, &m.ToID, &m.ToLabel, &m.ToProject, &m.ReplyTo, &m.Mode, &m.Text, &m.FileName, &m.FilePath,
		&m.FileBytes, &m.Status, &m.Why, &m.StatusAt, &m.ToldAt, &m.ToldHow, &m.IntroOf, &m.IntroNote)
	return m, err
}

// AddMessage records one envelope and fills in its seq.
func (d *DB) AddMessage(ctx context.Context, m *Message) error {
	n := now()
	if m.CreatedAt == 0 {
		m.CreatedAt = n
	}
	m.StatusAt = n
	res, err := d.sql.ExecContext(ctx, `
		INSERT INTO messages (id, created_at, from_kind, from_id, from_label, from_project,
			to_kind, to_id, to_label, to_project, reply_to, mode, text, file_name, file_path, file_bytes,
			status, why, status_at, intro_of, intro_note)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		m.ID, m.CreatedAt, m.FromKind, m.FromID, m.FromLabel, m.FromProject,
		m.ToKind, m.ToID, m.ToLabel, m.ToProject, m.ReplyTo, m.Mode, m.Text, m.FileName, m.FilePath, m.FileBytes,
		m.Status, m.Why, m.StatusAt, m.IntroOf, m.IntroNote)
	if err != nil {
		return fmt.Errorf("store: add message: %w", err)
	}
	m.Seq, _ = res.LastInsertId()
	return nil
}

// GetMessage is one envelope by id.
func (d *DB) GetMessage(ctx context.Context, id string) (Message, error) {
	m, err := scanMessage(d.sql.QueryRowContext(ctx, `SELECT `+messageColumns+` FROM messages WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return Message{}, ErrNotFound
	}
	if err != nil {
		return Message{}, fmt.Errorf("store: get message: %w", err)
	}
	return m, nil
}

// SetMessageStatus moves an envelope on, and its mode with it when given:
// a context message that could not be typed in arrives in the inbox.
func (d *DB) SetMessageStatus(ctx context.Context, id, status, why, mode string) error {
	q := `UPDATE messages SET status = ?, why = ?, status_at = ? WHERE id = ?`
	args := []any{status, why, now(), id}
	if mode != "" {
		q = `UPDATE messages SET status = ?, why = ?, status_at = ?, mode = ? WHERE id = ?`
		args = []any{status, why, now(), mode, id}
	}
	res, err := d.sql.ExecContext(ctx, q, args...)
	if err != nil {
		return fmt.Errorf("store: set message status: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// MessageFilter selects a listing.
type MessageFilter struct {
	// ToKind/ToID: what was written to this party. FromKind/FromID: what this
	// party wrote. Both set: either direction (a conversation with a party).
	ToKind, ToID     string
	FromKind, FromID string
	Either           bool
	// Peer, with Either: only between the two parties (FromID and ToID name
	// one side each way).
	PeerKind, PeerID string
	// ID: only this message (still within the party filter above, so a
	// party cannot look one up that it was not a side of).
	ID     string
	After  int64
	Since  int64
	Unread bool
	// Received: only what reached the recipient. A refused message was never
	// delivered and a queued one not yet, so neither is in an inbox.
	Received bool
	Limit    int
	// Newest: the last Limit, still returned oldest first.
	Newest bool
}

// ListMessages lists envelopes oldest first.
func (d *DB) ListMessages(ctx context.Context, f MessageFilter) ([]Message, error) {
	var where []string
	var args []any
	switch {
	case f.Either && f.PeerKind != "":
		where = append(where, `((from_kind = ? AND from_id = ? AND to_kind = ? AND to_id = ?) OR
			(from_kind = ? AND from_id = ? AND to_kind = ? AND to_id = ?))`)
		args = append(args, f.ToKind, f.ToID, f.PeerKind, f.PeerID, f.PeerKind, f.PeerID, f.ToKind, f.ToID)
	case f.Either:
		where = append(where, `((to_kind = ? AND to_id = ?) OR (from_kind = ? AND from_id = ?))`)
		args = append(args, f.ToKind, f.ToID, f.ToKind, f.ToID)
	default:
		if f.ToKind != "" {
			where = append(where, `to_kind = ? AND to_id = ?`)
			args = append(args, f.ToKind, f.ToID)
		}
		if f.FromKind != "" {
			where = append(where, `from_kind = ? AND from_id = ?`)
			args = append(args, f.FromKind, f.FromID)
		}
	}
	if f.ID != "" {
		where = append(where, `id = ?`)
		args = append(args, f.ID)
	}
	if f.After > 0 {
		where = append(where, `seq > ?`)
		args = append(args, f.After)
	}
	if f.Since > 0 {
		where = append(where, `created_at >= ?`)
		args = append(args, f.Since)
	}
	if f.Unread {
		where = append(where, `status = '`+MsgDelivered+`'`)
	}
	if f.Received {
		where = append(where, `status IN ('`+MsgDelivered+`','`+MsgRead+`','`+MsgRejected+`')`)
	}
	q := `SELECT ` + messageColumns + ` FROM messages`
	if len(where) > 0 {
		q += ` WHERE ` + strings.Join(where, ` AND `)
	}
	limit := f.Limit
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	if f.Newest {
		q = `SELECT * FROM (` + q + ` ORDER BY seq DESC LIMIT ?) ORDER BY seq`
	} else {
		q += ` ORDER BY seq LIMIT ?`
	}
	args = append(args, limit)
	rows, err := d.sql.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("store: list messages: %w", err)
	}
	defer rows.Close()
	out := []Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan message: %w", err)
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// MarkMessagesRead marks what a party has been shown, up to and including
// seq, as read.
func (d *DB) MarkMessagesRead(ctx context.Context, toKind, toID string, upTo int64) (int64, error) {
	n := now()
	res, err := d.sql.ExecContext(ctx, `UPDATE messages SET status = ?, status_at = ?,
		told_how = CASE told_at WHEN 0 THEN ? ELSE told_how END,
		told_at = CASE told_at WHEN 0 THEN ? ELSE told_at END
		WHERE to_kind = ? AND to_id = ? AND seq <= ? AND status = ?`,
		MsgRead, n, ToldRead, n, toKind, toID, upTo, MsgDelivered)
	if err != nil {
		return 0, fmt.Errorf("store: mark messages read: %w", err)
	}
	return res.RowsAffected()
}

// OldestQueuedContext is the next message waiting to be typed into a
// session's prompt.
func (d *DB) OldestQueuedContext(ctx context.Context, sessionID string) (Message, bool, error) {
	m, err := scanMessage(d.sql.QueryRowContext(ctx, `SELECT `+messageColumns+` FROM messages
		WHERE to_kind = ? AND to_id = ? AND mode = ? AND status = ? ORDER BY seq LIMIT 1`,
		PartySession, sessionID, ModeContext, MsgQueued))
	if errors.Is(err, sql.ErrNoRows) {
		return Message{}, false, nil
	}
	if err != nil {
		return Message{}, false, fmt.Errorf("store: queued context: %w", err)
	}
	return m, true, nil
}

// ExpiredQueuedContext lists the context messages older than cutoff that are
// still waiting for a prompt. The caller decides each one, because whether
// it may still be delivered at all is reach's question, asked again now.
func (d *DB) ExpiredQueuedContext(ctx context.Context, cutoff int64) ([]Message, error) {
	rows, err := d.sql.QueryContext(ctx, `SELECT `+messageColumns+` FROM messages
		WHERE mode = ? AND status = ? AND created_at < ? ORDER BY seq LIMIT 500`, ModeContext, MsgQueued, cutoff)
	if err != nil {
		return nil, fmt.Errorf("store: expired queued: %w", err)
	}
	defer rows.Close()
	var out []Message
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan message: %w", err)
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// RefuseMessage turns a message that was waiting into a refusal, and forgets
// its words, as a refusal at the door would never have kept them.
func (d *DB) RefuseMessage(ctx context.Context, id, why string) error {
	_, err := d.sql.ExecContext(ctx, `UPDATE messages SET status = ?, why = ?, text = '', intro_note = '', status_at = ? WHERE id = ?`,
		MsgRefused, why, now(), id)
	if err != nil {
		return fmt.Errorf("store: refuse message: %w", err)
	}
	return nil
}

// MarkMessagesReadIDs marks exactly these as read: what a reader was shown,
// and nothing that arrived around it. A queued message is delivered later
// than its seq says, so "up to a seq" would mark one nobody saw.
func (d *DB) MarkMessagesReadIDs(ctx context.Context, toKind, toID string, ids []string) error {
	for _, id := range ids {
		n := now()
		if _, err := d.sql.ExecContext(ctx, `UPDATE messages SET status = ?, status_at = ?,
			told_how = CASE told_at WHEN 0 THEN ? ELSE told_how END,
			told_at = CASE told_at WHEN 0 THEN ? ELSE told_at END
			WHERE id = ? AND to_kind = ? AND to_id = ? AND status = ?`,
			MsgRead, n, ToldRead, n, id, toKind, toID, MsgDelivered); err != nil {
			return fmt.Errorf("store: mark messages read: %w", err)
		}
	}
	return nil
}

// CountMessageBlocks is how many a holder has made.
func (d *DB) CountMessageBlocks(ctx context.Context, holder string) (int, error) {
	var n int
	err := d.sql.QueryRowContext(ctx, `SELECT COUNT(*) FROM message_blocks WHERE holder = ?`, holder).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("store: count blocks: %w", err)
	}
	return n, nil
}

// PruneMessages forgets envelopes older than cutoff, and returns the files
// they carried so the caller can remove them.
func (d *DB) PruneMessages(ctx context.Context, cutoff int64) ([]string, error) {
	rows, err := d.sql.QueryContext(ctx, `SELECT file_path FROM messages WHERE created_at < ? AND file_path != ''`, cutoff)
	if err != nil {
		return nil, fmt.Errorf("store: prune messages: %w", err)
	}
	var files []string
	for rows.Next() {
		var p string
		if err := rows.Scan(&p); err == nil {
			files = append(files, p)
		}
	}
	rows.Close()
	if _, err := d.sql.ExecContext(ctx, `DELETE FROM messages WHERE created_at < ?`, cutoff); err != nil {
		return nil, fmt.Errorf("store: prune messages: %w", err)
	}
	return files, nil
}

// MessageEdge is the traffic between two parties since a time, for the graph.
type MessageEdge struct {
	FromKind  string `json:"fromKind"`
	FromID    string `json:"fromId"`
	FromLabel string `json:"fromLabel"`
	ToKind    string `json:"toKind"`
	ToID      string `json:"toId"`
	Delivered int    `json:"delivered"`
	Refused   int    `json:"refused"`
	Rejected  int    `json:"rejected"`
	Queued    int    `json:"queued"`
	Last      int64  `json:"last"`
}

// MessageEdges aggregates by direction.
func (d *DB) MessageEdges(ctx context.Context, since int64) ([]MessageEdge, error) {
	rows, err := d.sql.QueryContext(ctx, `SELECT from_kind, from_id, MAX(from_label), to_kind, to_id,
		SUM(CASE WHEN status IN ('delivered','read') THEN 1 ELSE 0 END),
		SUM(CASE WHEN status = 'refused' THEN 1 ELSE 0 END),
		SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END),
		SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END),
		MAX(created_at)
		FROM messages WHERE created_at >= ?
		GROUP BY from_kind, from_id, to_kind, to_id
		ORDER BY MAX(created_at) DESC LIMIT 400`, since)
	if err != nil {
		return nil, fmt.Errorf("store: message edges: %w", err)
	}
	defer rows.Close()
	out := []MessageEdge{}
	for rows.Next() {
		var e MessageEdge
		if err := rows.Scan(&e.FromKind, &e.FromID, &e.FromLabel, &e.ToKind, &e.ToID, &e.Delivered, &e.Refused, &e.Rejected, &e.Queued, &e.Last); err != nil {
			return nil, fmt.Errorf("store: scan edge: %w", err)
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// UnreadAfter lists up to limit unread messages to a session after seq,
// oldest first: what its agent has not been told about yet.
func (d *DB) UnreadAfter(ctx context.Context, sessionID string, after int64, limit int) ([]Message, error) {
	rows, err := d.sql.QueryContext(ctx, `SELECT `+messageColumns+` FROM messages
		WHERE to_kind = ? AND to_id = ? AND status = ? AND seq > ? ORDER BY seq LIMIT ?`,
		PartySession, sessionID, MsgDelivered, after, limit)
	if err != nil {
		return nil, fmt.Errorf("store: unread after: %w", err)
	}
	defer rows.Close()
	var out []Message
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// Untold is what is in a session's inbox that its agent has not been told
// of, oldest first.
func (d *DB) Untold(ctx context.Context, sessionID string, limit int) ([]Message, error) {
	rows, err := d.sql.QueryContext(ctx, `SELECT `+messageColumns+` FROM messages
		WHERE to_kind = ? AND to_id = ? AND status = ? AND told_at = 0 ORDER BY seq LIMIT ?`,
		PartySession, sessionID, MsgDelivered, limit)
	if err != nil {
		return nil, fmt.Errorf("store: untold: %w", err)
	}
	defer rows.Close()
	var out []Message
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// MarkTold records that the recipient was told of these messages, how, and
// now. A message already told keeps the first answer: that is when it heard.
func (d *DB) MarkTold(ctx context.Context, how string, ids ...string) error {
	if len(ids) == 0 {
		return nil
	}
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: mark told: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck
	at := now()
	for _, id := range ids {
		if _, err := tx.ExecContext(ctx, `UPDATE messages SET told_at = ?, told_how = ? WHERE id = ? AND told_at = 0`, at, how, id); err != nil {
			return fmt.Errorf("store: mark told: %w", err)
		}
	}
	return tx.Commit()
}

// CountUnread is how many messages to a party have not been read.
func (d *DB) CountUnread(ctx context.Context, toKind, toID string) (int, error) {
	var n int
	err := d.sql.QueryRowContext(ctx, `SELECT COUNT(*) FROM messages WHERE to_kind = ? AND to_id = ? AND status = ?`,
		toKind, toID, MsgDelivered).Scan(&n)
	return n, err
}

// ── blocks ────────────────────────────────────────────────────────────────

// MessageBlock is one refusal: holder (a session id, or "owner") takes
// nothing from blocked ("s:<session>" or "p:<project>").
type MessageBlock struct {
	Holder    string `json:"holder"`
	Blocked   string `json:"blocked"`
	By        string `json:"by"`
	CreatedAt int64  `json:"createdAt"`
}

func (d *DB) SetMessageBlock(ctx context.Context, holder, blocked, by string, on bool) error {
	var err error
	if on {
		_, err = d.sql.ExecContext(ctx, `INSERT INTO message_blocks (holder, blocked, by, created_at) VALUES (?, ?, ?, ?)
			ON CONFLICT(holder, blocked) DO NOTHING`, holder, blocked, by, now())
	} else {
		_, err = d.sql.ExecContext(ctx, `DELETE FROM message_blocks WHERE holder = ? AND blocked = ?`, holder, blocked)
	}
	if err != nil {
		return fmt.Errorf("store: message block: %w", err)
	}
	return nil
}

// MessageBlocked reports whether holder refuses any of the given senders.
func (d *DB) MessageBlocked(ctx context.Context, holder string, senders ...string) (bool, error) {
	if len(senders) == 0 {
		return false, nil
	}
	q := `SELECT COUNT(*) FROM message_blocks WHERE holder = ? AND blocked IN (?` + strings.Repeat(",?", len(senders)-1) + `)`
	args := []any{holder}
	for _, s := range senders {
		args = append(args, s)
	}
	var n int
	if err := d.sql.QueryRowContext(ctx, q, args...).Scan(&n); err != nil {
		return false, fmt.Errorf("store: message blocked: %w", err)
	}
	return n > 0, nil
}

func (d *DB) ListMessageBlocks(ctx context.Context) ([]MessageBlock, error) {
	rows, err := d.sql.QueryContext(ctx, `SELECT holder, blocked, by, created_at FROM message_blocks ORDER BY created_at`)
	if err != nil {
		return nil, fmt.Errorf("store: list message blocks: %w", err)
	}
	defer rows.Close()
	out := []MessageBlock{}
	for rows.Next() {
		var b MessageBlock
		if err := rows.Scan(&b.Holder, &b.Blocked, &b.By, &b.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

// ── rules and links ───────────────────────────────────────────────────────

// MessageRule is a value set for one project or session; missing is the
// default.
func (d *DB) MessageRule(ctx context.Context, kind, id string) (string, error) {
	var v string
	err := d.sql.QueryRowContext(ctx, `SELECT value FROM message_rules WHERE kind = ? AND id = ?`, kind, id).Scan(&v)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("store: message rule: %w", err)
	}
	return v, nil
}

// SetMessageRule writes a value; "" removes it, back to the default.
func (d *DB) SetMessageRule(ctx context.Context, kind, id, value string) error {
	var err error
	if value == "" {
		_, err = d.sql.ExecContext(ctx, `DELETE FROM message_rules WHERE kind = ? AND id = ?`, kind, id)
	} else {
		_, err = d.sql.ExecContext(ctx, `INSERT INTO message_rules (kind, id, value) VALUES (?, ?, ?)
			ON CONFLICT(kind, id) DO UPDATE SET value = excluded.value`, kind, id, value)
	}
	if err != nil {
		return fmt.Errorf("store: set message rule: %w", err)
	}
	return nil
}

// MessageRules is every value of one kind, by id.
func (d *DB) MessageRules(ctx context.Context, kind string) (map[string]string, error) {
	rows, err := d.sql.QueryContext(ctx, `SELECT id, value FROM message_rules WHERE kind = ?`, kind)
	if err != nil {
		return nil, fmt.Errorf("store: message rules: %w", err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var id, v string
		if err := rows.Scan(&id, &v); err != nil {
			return nil, err
		}
		out[id] = v
	}
	return out, rows.Err()
}

func linkPair(a, b string) (string, string) {
	if b < a {
		return b, a
	}
	return a, b
}

// SetMessageLink opens or closes the way between two projects. A link has
// no direction: the two projects' sessions may write to each other.
func (d *DB) SetMessageLink(ctx context.Context, a, b string, on bool) error {
	a, b = linkPair(a, b)
	var err error
	if on {
		_, err = d.sql.ExecContext(ctx, `INSERT INTO message_links (a, b, created_at) VALUES (?, ?, ?)
			ON CONFLICT(a, b) DO NOTHING`, a, b, now())
	} else {
		_, err = d.sql.ExecContext(ctx, `DELETE FROM message_links WHERE a = ? AND b = ?`, a, b)
	}
	if err != nil {
		return fmt.Errorf("store: message link: %w", err)
	}
	return nil
}

func (d *DB) MessageLinked(ctx context.Context, a, b string) (bool, error) {
	a, b = linkPair(a, b)
	var n int
	if err := d.sql.QueryRowContext(ctx, `SELECT COUNT(*) FROM message_links WHERE a = ? AND b = ?`, a, b).Scan(&n); err != nil {
		return false, fmt.Errorf("store: message linked: %w", err)
	}
	return n > 0, nil
}

// MessageLink is one pair.
type MessageLink struct {
	A         string `json:"a"`
	B         string `json:"b"`
	CreatedAt int64  `json:"createdAt"`
}

func (d *DB) ListMessageLinks(ctx context.Context) ([]MessageLink, error) {
	rows, err := d.sql.QueryContext(ctx, `SELECT a, b, created_at FROM message_links ORDER BY created_at`)
	if err != nil {
		return nil, fmt.Errorf("store: list message links: %w", err)
	}
	defer rows.Close()
	out := []MessageLink{}
	for rows.Next() {
		var l MessageLink
		if err := rows.Scan(&l.A, &l.B, &l.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

// SetMessageIntro opens or closes the way between two sessions: the owner
// gave each the other's contact. Narrower than a link, which opens two whole
// projects, and the same in having no direction.
func (d *DB) SetMessageIntro(ctx context.Context, a, b string, on bool) error {
	a, b = linkPair(a, b)
	var err error
	if on {
		_, err = d.sql.ExecContext(ctx, `INSERT INTO message_intros (a, b, created_at) VALUES (?, ?, ?)
			ON CONFLICT(a, b) DO NOTHING`, a, b, now())
	} else {
		_, err = d.sql.ExecContext(ctx, `DELETE FROM message_intros WHERE a = ? AND b = ?`, a, b)
	}
	if err != nil {
		return fmt.Errorf("store: message intro: %w", err)
	}
	return nil
}

func (d *DB) MessageIntroduced(ctx context.Context, a, b string) (bool, error) {
	a, b = linkPair(a, b)
	var n int
	if err := d.sql.QueryRowContext(ctx, `SELECT COUNT(*) FROM message_intros WHERE a = ? AND b = ?`, a, b).Scan(&n); err != nil {
		return false, fmt.Errorf("store: message introduced: %w", err)
	}
	return n > 0, nil
}

// ListMessageIntros is every pair whose two sessions both still exist. A
// pair outlives a deleted session only until the next listing: a session id
// is never reused, so the row could reopen nothing, and it is dropped here
// rather than by every place a session is deleted.
func (d *DB) ListMessageIntros(ctx context.Context) ([]MessageLink, error) {
	if _, err := d.sql.ExecContext(ctx, `DELETE FROM message_intros
		WHERE a NOT IN (SELECT id FROM sessions) OR b NOT IN (SELECT id FROM sessions)`); err != nil {
		return nil, fmt.Errorf("store: prune message intros: %w", err)
	}
	rows, err := d.sql.QueryContext(ctx, `SELECT a, b, created_at FROM message_intros ORDER BY created_at`)
	if err != nil {
		return nil, fmt.Errorf("store: list message intros: %w", err)
	}
	defer rows.Close()
	out := []MessageLink{}
	for rows.Next() {
		var l MessageLink
		if err := rows.Scan(&l.A, &l.B, &l.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

// APITokenName is the name a token was given, for a message a program
// writes: "ci" is who it is from, not the account the token belongs to.
func (d *DB) APITokenName(ctx context.Context, tokenHash []byte) (id, name string, err error) {
	err = d.sql.QueryRowContext(ctx, `SELECT id, name FROM api_tokens WHERE token_hash = ?`, tokenHash).Scan(&id, &name)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", ErrNotFound
	}
	return id, name, err
}
