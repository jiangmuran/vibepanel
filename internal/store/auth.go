package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// User is an account that can sign in.
type User struct {
	ID           string `json:"id"`
	Username     string `json:"username"`
	PasswordHash string `json:"-"`
	CreatedAt    int64  `json:"createdAt"`
}

// CountUsers reports how many accounts exist. Zero means the panel has never
// been set up, which is the only state in which the setup endpoint works.
func (d *DB) CountUsers(ctx context.Context) (int, error) {
	var n int
	err := d.sql.QueryRowContext(ctx, `SELECT COUNT(*) FROM users`).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("store: count users: %w", err)
	}
	return n, nil
}

// CreateUser inserts an account.
func (d *DB) CreateUser(ctx context.Context, id, username, passwordHash string) (User, error) {
	u := User{ID: id, Username: username, PasswordHash: passwordHash, CreatedAt: now()}
	_, err := d.sql.ExecContext(ctx,
		`INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)`,
		u.ID, u.Username, u.PasswordHash, u.CreatedAt)
	if err != nil {
		return User{}, fmt.Errorf("store: create user: %w", err)
	}
	return u, nil
}

// UserByName looks an account up for sign-in.
func (d *DB) UserByName(ctx context.Context, username string) (User, error) {
	var u User
	err := d.sql.QueryRowContext(ctx,
		`SELECT id, username, password_hash, created_at FROM users WHERE username = ?`, username).
		Scan(&u.ID, &u.Username, &u.PasswordHash, &u.CreatedAt)
	if err == sql.ErrNoRows {
		return User{}, ErrNotFound
	}
	if err != nil {
		return User{}, fmt.Errorf("store: user by name: %w", err)
	}
	return u, nil
}

// UserByID looks an account up by id.
func (d *DB) UserByID(ctx context.Context, id string) (User, error) {
	var u User
	err := d.sql.QueryRowContext(ctx,
		`SELECT id, username, password_hash, created_at FROM users WHERE id = ?`, id).
		Scan(&u.ID, &u.Username, &u.PasswordHash, &u.CreatedAt)
	if err == sql.ErrNoRows {
		return User{}, ErrNotFound
	}
	if err != nil {
		return User{}, fmt.Errorf("store: user by id: %w", err)
	}
	return u, nil
}

// SetPasswordHash replaces an account's password.
func (d *DB) SetPasswordHash(ctx context.Context, userID, hash string) error {
	return d.exec1(ctx, `UPDATE users SET password_hash = ? WHERE id = ?`, hash, userID)
}

// AuthSession is one signed-in browser.
type AuthSession struct {
	UserID     string `json:"userId"`
	CreatedAt  int64  `json:"createdAt"`
	ExpiresAt  int64  `json:"expiresAt"`
	LastSeenAt int64  `json:"lastSeenAt"`
	UserAgent  string `json:"userAgent"`
	IP         string `json:"ip"`

	// Origin is the scheme://host:port this sign-in was made at, and the only
	// one it works at. Empty means a row created before sessions were bound,
	// which BindAuthSessionOrigin fills in on first use.
	Origin string `json:"origin"`

	// Method is how it signed in: password, passkey, setup. Empty on a row
	// from before this was recorded.
	Method string `json:"method"`
	// TokenHash names the row to the server. Never sent: it is what the
	// cookie hashes to.
	TokenHash []byte `json:"-"`
}

// CreateAuthSession records a sign-in.
//
// The token is stored hashed, never in the clear: a database that leaks should
// not hand over live sessions along with it.
func (d *DB) CreateAuthSession(ctx context.Context, tokenHash []byte, userID string, ttl time.Duration, userAgent, ip, origin, method string) error {
	n := now()
	_, err := d.sql.ExecContext(ctx, `
		INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at, last_seen_at, user_agent, ip, origin, method)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		tokenHash, userID, n, time.Now().Add(ttl).Unix(), n, userAgent, ip, origin, method)
	if err != nil {
		return fmt.Errorf("store: create auth session: %w", err)
	}
	return nil
}

// AuthSessionByToken returns a live session, or ErrNotFound if it is unknown
// or expired.
func (d *DB) AuthSessionByToken(ctx context.Context, tokenHash []byte) (AuthSession, error) {
	var s AuthSession
	err := d.sql.QueryRowContext(ctx, `
		SELECT user_id, created_at, expires_at, last_seen_at, user_agent, ip, origin
		FROM auth_sessions WHERE token_hash = ? AND expires_at > ?`,
		tokenHash, now()).
		Scan(&s.UserID, &s.CreatedAt, &s.ExpiresAt, &s.LastSeenAt, &s.UserAgent, &s.IP, &s.Origin)
	if err == sql.ErrNoRows {
		return AuthSession{}, ErrNotFound
	}
	if err != nil {
		return AuthSession{}, fmt.Errorf("store: auth session: %w", err)
	}
	return s, nil
}

// BindAuthSessionOrigin records the origin a session may be used at, but only
// while it has none.
//
// The empty-string test in the WHERE clause is the whole safety of this: two
// requests arriving together from two origins cannot both bind, and the second
// is then a mismatch and refused. Without it the row could be re-bound by
// whoever asked last, which is the hole this column exists to close.
func (d *DB) BindAuthSessionOrigin(ctx context.Context, tokenHash []byte, origin string) error {
	_, err := d.sql.ExecContext(ctx,
		`UPDATE auth_sessions SET origin = ? WHERE token_hash = ? AND origin = ''`, origin, tokenHash)
	if err != nil {
		return fmt.Errorf("store: bind auth session origin: %w", err)
	}
	return nil
}

// TouchAuthSession records that a session was used.
func (d *DB) TouchAuthSession(ctx context.Context, tokenHash []byte) error {
	_, err := d.sql.ExecContext(ctx,
		`UPDATE auth_sessions SET last_seen_at = ? WHERE token_hash = ?`, now(), tokenHash)
	if err != nil {
		return fmt.Errorf("store: touch auth session: %w", err)
	}
	return nil
}

// DeleteAuthSession signs one browser out.
func (d *DB) DeleteAuthSession(ctx context.Context, tokenHash []byte) error {
	_, err := d.sql.ExecContext(ctx, `DELETE FROM auth_sessions WHERE token_hash = ?`, tokenHash)
	if err != nil {
		return fmt.Errorf("store: delete auth session: %w", err)
	}
	return nil
}

// ListAuthSessions is every browser signed in to an account, most recently
// used first.
func (d *DB) ListAuthSessions(ctx context.Context, userID string) ([]AuthSession, error) {
	rows, err := d.sql.QueryContext(ctx, `
		SELECT token_hash, user_id, created_at, expires_at, last_seen_at, user_agent, ip, origin, method
		FROM auth_sessions WHERE user_id = ? AND expires_at > ?
		ORDER BY last_seen_at DESC, created_at DESC`, userID, now())
	if err != nil {
		return nil, fmt.Errorf("store: list auth sessions: %w", err)
	}
	defer rows.Close()
	var out []AuthSession
	for rows.Next() {
		var s AuthSession
		if err := rows.Scan(&s.TokenHash, &s.UserID, &s.CreatedAt, &s.ExpiresAt, &s.LastSeenAt,
			&s.UserAgent, &s.IP, &s.Origin, &s.Method); err != nil {
			return nil, fmt.Errorf("store: scan auth session: %w", err)
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// DeleteOtherAuthSessions signs out every browser of an account but one, and
// says how many.
func (d *DB) DeleteOtherAuthSessions(ctx context.Context, userID string, keep []byte) (int64, error) {
	res, err := d.sql.ExecContext(ctx,
		`DELETE FROM auth_sessions WHERE user_id = ? AND token_hash != ?`, userID, keep)
	if err != nil {
		return 0, fmt.Errorf("store: delete other auth sessions: %w", err)
	}
	return res.RowsAffected()
}

// DeleteUserAPITokens revokes every API token of an account, and says how
// many.
func (d *DB) DeleteUserAPITokens(ctx context.Context, userID string) (int64, error) {
	res, err := d.sql.ExecContext(ctx, `DELETE FROM api_tokens WHERE user_id = ?`, userID)
	if err != nil {
		return 0, fmt.Errorf("store: delete api tokens: %w", err)
	}
	return res.RowsAffected()
}

// DeleteUserAuthSessions signs every browser out for one account. Used when
// the password changes: the point of changing it is that whoever had the old
// one stops having access.
func (d *DB) DeleteUserAuthSessions(ctx context.Context, userID string) error {
	_, err := d.sql.ExecContext(ctx, `DELETE FROM auth_sessions WHERE user_id = ?`, userID)
	if err != nil {
		return fmt.Errorf("store: delete user auth sessions: %w", err)
	}
	return nil
}

// LiveAuthSessionOrigins lists the distinct origins unexpired sessions are
// bound to: the addresses people are signed in to the panel at, right now.
//
// The share-origin setting asks this before it turns a name into a host that
// serves share links only. Configuration cannot answer it on a panel with no
// domain set, and the request that makes the change may come from the command
// line on loopback.
func (d *DB) LiveAuthSessionOrigins(ctx context.Context) ([]string, error) {
	rows, err := d.sql.QueryContext(ctx,
		`SELECT DISTINCT origin FROM auth_sessions WHERE origin != '' AND expires_at > ?`, now())
	if err != nil {
		return nil, fmt.Errorf("store: auth session origins: %w", err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var o string
		if err := rows.Scan(&o); err != nil {
			return nil, fmt.Errorf("store: auth session origins: %w", err)
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

// PurgeExpiredAuthSessions removes sessions past their expiry.
func (d *DB) PurgeExpiredAuthSessions(ctx context.Context) (int64, error) {
	res, err := d.sql.ExecContext(ctx, `DELETE FROM auth_sessions WHERE expires_at <= ?`, now())
	if err != nil {
		return 0, fmt.Errorf("store: purge auth sessions: %w", err)
	}
	return res.RowsAffected()
}

// AuditEntry is one recorded security-relevant event.
type AuditEntry struct {
	At       int64  `json:"at"`
	Event    string `json:"event"`
	Username string `json:"username"`
	IP       string `json:"ip"`
	Detail   string `json:"detail"`
}

// Audit records an event.
func (d *DB) Audit(ctx context.Context, e AuditEntry) error {
	if e.At == 0 {
		e.At = now()
	}
	_, err := d.sql.ExecContext(ctx,
		`INSERT INTO audit_log (at, event, username, ip, detail) VALUES (?, ?, ?, ?, ?)`,
		e.At, e.Event, e.Username, e.IP, e.Detail)
	if err != nil {
		return fmt.Errorf("store: audit: %w", err)
	}
	return nil
}

// RecentAudit returns the most recent entries, newest first.
func (d *DB) RecentAudit(ctx context.Context, limit int) ([]AuditEntry, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	rows, err := d.sql.QueryContext(ctx,
		`SELECT at, event, username, ip, detail FROM audit_log ORDER BY at DESC, id DESC LIMIT ?`, limit)
	if err != nil {
		return nil, fmt.Errorf("store: recent audit: %w", err)
	}
	defer rows.Close()
	var out []AuditEntry
	for rows.Next() {
		var e AuditEntry
		if err := rows.Scan(&e.At, &e.Event, &e.Username, &e.IP, &e.Detail); err != nil {
			return nil, fmt.Errorf("store: scan audit: %w", err)
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// RecentAuditPrefix is RecentAudit narrowed to events starting with prefix,
// which is how the chat page shows its own log without a table of its own.
func (d *DB) RecentAuditPrefix(ctx context.Context, prefix string, limit int) ([]AuditEntry, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	rows, err := d.sql.QueryContext(ctx,
		`SELECT at, event, username, ip, detail FROM audit_log
		 WHERE event >= ? AND event < ? ORDER BY at DESC, id DESC LIMIT ?`,
		prefix, prefix+"\uffff", limit)
	if err != nil {
		return nil, fmt.Errorf("store: recent audit: %w", err)
	}
	defer rows.Close()
	var out []AuditEntry
	for rows.Next() {
		var e AuditEntry
		if err := rows.Scan(&e.At, &e.Event, &e.Username, &e.IP, &e.Detail); err != nil {
			return nil, fmt.Errorf("store: scan audit: %w", err)
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// AuditKeep is how many audit rows are worth holding on to.
//
// The settings page shows fifty. This is three orders of magnitude more than
// anybody reads, and about two megabytes — chosen so that trimming never
// throws away something a person was going to look for, while the table still
// has a ceiling.
const AuditKeep = 50000

// TrimAuditLog drops all but the newest keep rows.
//
// Nothing removed an audit row before this existed. Every refused sign-in on a
// panel exposed to the internet added one, permanently, to the same disk the
// projects live on.
func (d *DB) TrimAuditLog(ctx context.Context, keep int) (int64, error) {
	if keep <= 0 {
		return 0, nil
	}
	// By rowid rather than by a subquery over the whole table: id is the
	// primary key, so this reads one row to find the boundary and then deletes
	// a contiguous range below it.
	res, err := d.sql.ExecContext(ctx, `
		DELETE FROM audit_log WHERE id <= (
			SELECT id FROM audit_log ORDER BY id DESC LIMIT 1 OFFSET ?
		)`, keep)
	if err != nil {
		return 0, fmt.Errorf("store: trim audit log: %w", err)
	}
	return res.RowsAffected()
}

// APIToken is a credential a program uses instead of a session cookie.
type APIToken struct {
	ID string `json:"id"`
	// Prefix is the first few characters of the token, kept in the clear so the
	// settings page can name the one you are about to revoke. Short enough that
	// it is not a meaningful head start on guessing the rest.
	Prefix     string `json:"prefix"`
	Name       string `json:"name"`
	CreatedAt  int64  `json:"createdAt"`
	LastUsedAt int64  `json:"lastUsedAt"`
	// LastIP and LastUserAgent are where it was last used from; empty until
	// it has been used since they were recorded.
	LastIP        string `json:"lastIp"`
	LastUserAgent string `json:"lastUserAgent"`
}

func (d *DB) CreateAPIToken(ctx context.Context, id string, tokenHash []byte, prefix, name, userID string) (APIToken, error) {
	n := now()
	_, err := d.sql.ExecContext(ctx,
		`INSERT INTO api_tokens (id, token_hash, prefix, name, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		id, tokenHash, prefix, name, userID, n)
	if err != nil {
		return APIToken{}, fmt.Errorf("store: create api token: %w", err)
	}
	return APIToken{ID: id, Prefix: prefix, Name: name, CreatedAt: n}, nil
}

func (d *DB) ListAPITokens(ctx context.Context) ([]APIToken, error) {
	rows, err := d.sql.QueryContext(ctx,
		`SELECT id, prefix, name, created_at, last_used_at, last_ip, last_user_agent FROM api_tokens ORDER BY created_at DESC`)
	if err != nil {
		return nil, fmt.Errorf("store: list api tokens: %w", err)
	}
	defer rows.Close()
	out := []APIToken{}
	for rows.Next() {
		var t APIToken
		if err := rows.Scan(&t.ID, &t.Prefix, &t.Name, &t.CreatedAt, &t.LastUsedAt, &t.LastIP, &t.LastUserAgent); err != nil {
			return nil, fmt.Errorf("store: scan api token: %w", err)
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// UserByAPIToken answers who a token belongs to.
//
// The last-used stamp is a separate TouchAPIToken call, so a caller that is
// asked several times a second does not take the write lock once per ask;
// nothing reads last_used_at at that granularity.
func (d *DB) UserByAPIToken(ctx context.Context, tokenHash []byte) (User, error) {
	var userID string
	err := d.sql.QueryRowContext(ctx,
		`SELECT user_id FROM api_tokens WHERE token_hash = ?`, tokenHash).Scan(&userID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return User{}, ErrNotFound
		}
		return User{}, fmt.Errorf("store: api token lookup: %w", err)
	}
	return d.UserByID(ctx, userID)
}

// TouchAPIToken records that a token was used, and from where, and returns
// the row as it was before: the caller compares the two addresses to say
// "this token has turned up somewhere new".
//
// Best effort by the caller, for the same reason TouchAuthSession's is: a
// failure to record that a token was used must not fail the request it was
// used for.
func (d *DB) TouchAPIToken(ctx context.Context, tokenHash []byte, ip, userAgent string) (APIToken, error) {
	var t APIToken
	err := d.sql.QueryRowContext(ctx,
		`SELECT id, prefix, name, created_at, last_used_at, last_ip, last_user_agent
		 FROM api_tokens WHERE token_hash = ?`, tokenHash).
		Scan(&t.ID, &t.Prefix, &t.Name, &t.CreatedAt, &t.LastUsedAt, &t.LastIP, &t.LastUserAgent)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return APIToken{}, ErrNotFound
		}
		return APIToken{}, fmt.Errorf("store: touch api token: %w", err)
	}
	if len(userAgent) > 256 {
		userAgent = userAgent[:256]
	}
	_, err = d.sql.ExecContext(ctx,
		`UPDATE api_tokens SET last_used_at = ?, last_ip = ?, last_user_agent = ? WHERE token_hash = ?`,
		now(), ip, userAgent, tokenHash)
	if err != nil {
		return APIToken{}, fmt.Errorf("store: touch api token: %w", err)
	}
	return t, nil
}

func (d *DB) DeleteAPIToken(ctx context.Context, id string) error {
	res, err := d.sql.ExecContext(ctx, `DELETE FROM api_tokens WHERE id = ?`, id)
	if err != nil {
		return fmt.Errorf("store: delete api token: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}
