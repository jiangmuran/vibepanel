// Package store owns the SQLite database: schema, migrations and typed access.
//
// SQLite via modernc.org/sqlite (a pure-Go translation, no cgo) because the
// whole distribution story is CGO_ENABLED=0 static binaries that cross-compile
// to arm64 without a toolchain. Linking the C library would trade that away for
// nothing this workload needs.
package store

import (
	"context"
	"database/sql"
	_ "embed"
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	"github.com/jiangmuran/vibepanel/internal/id"
	"github.com/jiangmuran/vibepanel/internal/secret"
)

//go:embed schema.sql
var schemaSQL string

// migrations are applied in order to bring a database up to date. Index 0 is
// the initial schema; each later entry is one step.
//
// Additive steps only, and never an edit to an earlier one: a released binary
// has to be able to open a database written by an older release, and a
// migration that has already run somewhere cannot be changed.
// migration is one step of the schema, by name.
//
// The name's number is the step's position, which is what user_version is
// after it runs; the rest says what it does. Positional numbering is what
// migrate applies and is not changing, and it is why two branches that each
// append a step collide: TestMigrationNamesAreAppendOnly lists every name in
// order, so a second branch's step is a conflict in that list at merge rather
// than a silent renumbering. Comment labels up to v24 always matched; v25 to
// v30 were labelled one higher than their position until 2026-10-13, so the
// build log before then calls drop-idx-sessions-state "v26", and so on.
type migration struct {
	name string
	up   func(tx *sql.Tx) error
}

var migrations = []migration{
	{"001-initial-schema", func(tx *sql.Tx) error {
		_, err := tx.Exec(schemaSQL)
		return err
	}},
	// v2: bottom terminals become ordinary sessions with a parent.
	//
	// They were their own table, which would have meant a parallel
	// implementation of everything sessions already have — attaching, replay,
	// state detection, naming. A nullable parent column gets all of it for
	// free, and "a terminal is a session" is one fewer concept.
	{"002-bottom-terminals-as-sessions", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`ALTER TABLE sessions ADD COLUMN parent_session_id TEXT
			     REFERENCES sessions(id) ON DELETE CASCADE`,
			`CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id)`,
			`DROP TABLE IF EXISTS bottom_terminals`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},
	// v3: browser sessions and an audit trail.
	//
	// Login sessions are their own table rather than a signed cookie so they
	// can be revoked: a panel that hands out a terminal on the public internet
	// needs a way to say "not that device any more" without changing the
	// password everywhere.
	{"003-auth-sessions-and-audit", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS auth_sessions (
			     token_hash   BLOB PRIMARY KEY,
			     user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			     created_at   INTEGER NOT NULL,
			     expires_at   INTEGER NOT NULL,
			     last_seen_at INTEGER NOT NULL,
			     user_agent   TEXT NOT NULL DEFAULT '',
			     ip           TEXT NOT NULL DEFAULT ''
			 )`,
			`CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id)`,
			`CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry ON auth_sessions(expires_at)`,
			`CREATE TABLE IF NOT EXISTS audit_log (
			     id       INTEGER PRIMARY KEY AUTOINCREMENT,
			     at       INTEGER NOT NULL,
			     event    TEXT NOT NULL,
			     username TEXT NOT NULL DEFAULT '',
			     ip       TEXT NOT NULL DEFAULT '',
			     detail   TEXT NOT NULL DEFAULT ''
			 )`,
			`CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at DESC)`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},
	// v4: store the whole WebAuthn credential.
	//
	// The v1 table decomposed it into columns, which loses the fields the
	// library adds over time (attestation type, backup state, the transport
	// list, flags). Keeping the marshalled credential means an upgrade of the
	// library does not silently drop something a browser relies on; the
	// individual columns stay for indexing and for the settings page.
	{"004-webauthn-credential-data", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`ALTER TABLE credentials ADD COLUMN data BLOB NOT NULL DEFAULT x''`,
			`ALTER TABLE credentials ADD COLUMN user_handle BLOB NOT NULL DEFAULT x''`,
			`CREATE INDEX IF NOT EXISTS idx_credentials_handle ON credentials(user_handle)`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},
	// v5: a session's process can be gone while the session is still there.
	//
	// tmux keeps a dead pane on screen (remain-on-exit), and the panel used to
	// read that as "done" — the same thing it says about an agent that finished
	// the job. A crash and a success looked identical in the sidebar, which is
	// the one comparison the sidebar exists to make.
	{"005-session-exit", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`ALTER TABLE sessions ADD COLUMN exited INTEGER NOT NULL DEFAULT 0`,
			`ALTER TABLE sessions ADD COLUMN exit_status INTEGER NOT NULL DEFAULT 0`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},
	// v6: notes get a revision counter.
	//
	// The first attempt at "refuse a write that lands on somebody else's" used
	// updated_at, which is unix seconds — and two people editing the same note
	// collide inside one second by definition. A counter cannot be blind that
	// way. Starting at 1 for existing rows so that a client which has never
	// heard of revisions still fails the check rather than passing it with a
	// zero.
	{"006-note-revisions", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`ALTER TABLE notes ADD COLUMN rev INTEGER NOT NULL DEFAULT 0`,
			`UPDATE notes SET rev = 1`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// v7: the two audit events that did not share a prefix with their pair.
	//
	// Eleven of the thirteen are dot-separated -- login / login.failed,
	// setup.completed / setup.rejected, passkey.registered / passkey.removed --
	// and `password_changed` / `password_change_refused` were not, so the one
	// pair a reader most wants together did not group under `GROUP BY event`,
	// which is the query the runbook hands the operator, and did not share a
	// prefix for a fail2ban rule to match on.
	//
	// The rows already written are migrated rather than left, because a history
	// spelled two ways is worse than either spelling: the group-by that the
	// rename exists to fix would still return two rows for one thing. Anyone
	// with a fail2ban rule on the old spelling has to update it, and the README
	// does not advertise one.
	{"007-audit-event-names", func(tx *sql.Tx) error {
		for from, to := range map[string]string{
			"password_changed":        "password.changed",
			"password_change_refused": "password.change_refused",
		} {
			if _, err := tx.Exec(`UPDATE audit_log SET event = ? WHERE event = ?`, to, from); err != nil {
				return fmt.Errorf("rename audit event %s: %w", from, err)
			}
		}
		return nil
	}},

	// v8: API tokens, so a program can drive the panel.
	//
	// The session cookie is a browser's credential: it expires, it is bound to
	// SameSite=Strict, and getting one means posting a password to a login
	// endpoint and keeping a jar. An agent asked to "open a session in the
	// billing project and tell me when it stops" should not have to do any of
	// that, and should not have to be given the password either -- a token can
	// be revoked without changing what you type.
	//
	// Same storage shape as an auth session: the hash, never the token. The
	// prefix is stored in the clear so the settings page can show you which one
	// you are about to revoke without being able to reconstruct it.
	{"008-api-tokens", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS api_tokens (
			     id          TEXT PRIMARY KEY,
			     token_hash  BLOB NOT NULL UNIQUE,
			     prefix      TEXT NOT NULL,
			     name        TEXT NOT NULL,
			     user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			     created_at  INTEGER NOT NULL,
			     last_used_at INTEGER NOT NULL DEFAULT 0
			 )`,
			`CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id)`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// v9: enough to rebuild a session the machine took with it.
	//
	// tmux outliving the *panel* is the premise of the project. tmux does not
	// outlive the *machine*: a reboot takes the server and every session in it,
	// and what was left was a sidebar full of rows marked GONE with no way
	// back. Every column needed to recreate one was already here except the
	// one that matters most.
	//
	// launch_command is that one. `command` holds #{pane_current_command} --
	// the name of whatever was running last, "node" for an agent and "bash" for
	// a shell somebody used -- which the poller overwrites every two seconds. It
	// is a label, not an argv, and handleRestartSession already says so in as
	// many words and falls back to a login shell because of it. This is the argv
	// the session was created with, JSON, and it is never written again after
	// creation. Empty string means "not recorded" -- every row that predates
	// this migration, and nothing else; `[]` is the recorded fact that a session
	// was asked for with no command, which is a login shell and is exactly
	// reproducible. The two have to be distinguishable, because one of them is
	// something the UI must admit to and the other is not.
	//
	// restore_on_boot is the opt-in. Rebuilding two dozen agents unasked on
	// every boot is a worse failure than the one this fixes, so the default is
	// off and the panel offers rather than acts.
	//
	// restored_at is what stops a restored screen reading as a live one. The
	// pane carries a banner of its own, but a banner scrolls; this is the fact
	// the sidebar and the header can keep showing.
	//
	// The scrollback goes in its own table, not in a column here. `sessions` is
	// read whole by ListSessions on every poll tick and on every state
	// broadcast -- at two dozen sessions that is a couple of dozen rows twice a
	// second -- and a few hundred kilobytes of blob per row would be dragged
	// through all of it. A separate table is read only by the thing that
	// restores.
	{"009-session-rebuild", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`ALTER TABLE sessions ADD COLUMN launch_command TEXT NOT NULL DEFAULT ''`,
			`ALTER TABLE sessions ADD COLUMN restore_on_boot INTEGER NOT NULL DEFAULT 0`,
			`ALTER TABLE sessions ADD COLUMN restored_at INTEGER NOT NULL DEFAULT 0`,
			`CREATE TABLE IF NOT EXISTS session_scrollback (
			     session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
			     captured_at INTEGER NOT NULL,
			     lines       INTEGER NOT NULL DEFAULT 0,
			     truncated   INTEGER NOT NULL DEFAULT 0,
			     content     BLOB NOT NULL
			 )`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// v10: read-only share links, for a dashboard on a second screen.
	//
	// A separate table from api_tokens rather than a `scope` column on it, and
	// that is the whole security design in one decision. A scope column is a
	// flag a handler reads, which means every handler that forgets to read it
	// is a hole, and the handler that forgets is the one added next year. Two
	// tables means the question "can this credential reach the terminal" is
	// answered by which table the lookup went to, and the lookup is written
	// once, in the middleware for one route.
	//
	// Same storage as api_tokens otherwise: the hash, never the token, plus a
	// prefix in the clear so a row can be named on the way to being revoked.
	//
	// expires_at is 0 for "never", not NULL. Every caller handles the
	// never-expires case anyway, and a NULL that means the same thing as 0 is
	// one more way to write the comparison wrong.
	{"010-share-links", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS share_links (
			     id          TEXT PRIMARY KEY,
			     token_hash  BLOB NOT NULL UNIQUE,
			     prefix      TEXT NOT NULL,
			     name        TEXT NOT NULL,
			     -- 'counts' or 'names'; see store.ShareDetail.
			     detail      TEXT NOT NULL DEFAULT 'counts',
			     user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			     created_at  INTEGER NOT NULL,
			     expires_at  INTEGER NOT NULL DEFAULT 0,
			     last_used_at INTEGER NOT NULL DEFAULT 0
			 )`,
			`CREATE INDEX IF NOT EXISTS idx_share_links_user ON share_links(user_id)`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// v11: what the agents recorded about their own token spend.
	//
	// Two tables because they answer two different questions and rot at
	// different rates.
	//
	// usage_files is the cursor. A pass compares (size, modified_at) against
	// what is on disk and reads nothing when they match — which is the whole
	// of the incremental design, because on the machine this was written on
	// the transcripts are 2.16 GB across 568 files and all but a handful of
	// them have not changed since the last pass.
	//
	// The cursor is a whole file, not a byte offset, and that is deliberate.
	// A byte offset is the obvious answer and it is wrong for Claude Code: a
	// resumed session replays its entire history back into the same transcript,
	// so records already counted reappear later in the file. Deduplicating
	// across a resume boundary needs the keys from before the offset, and there
	// are 67,339 of them here — more state than re-reading costs. Measured, a
	// full cold pass over all 2.16 GB is 3.09 s; a pass where nothing changed is
	// 35 ms, and one where a single 395 MB transcript grew is 539 ms. The
	// measurement lives in internal/usage's TestIngestPassCost.
	//
	// usage_daily is the fact table, already rolled up to (day, agent session,
	// model). A row per API request is the obvious shape and would be about
	// 650,000 rows and 40 MB a year — larger than everything else in this
	// database together — to answer questions that are all per-day anyway.
	//
	// path is the foreign key rather than an id, so replacing a file's
	// contribution is one DELETE and then inserts, inside a transaction. A
	// re-read of a whole file replaces the whole of what it said, which is what
	// makes reading it twice harmless.
	//
	// project_id is absent on purpose. The cwd is stored raw and matched
	// against projects at query time: projects are created, renamed and deleted
	// long after the transcripts were written, and baking the answer in at
	// ingest would mean a project added today never sees the history that
	// belongs to it.
	{"011-token-usage", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS usage_files (
			     path        TEXT PRIMARY KEY,
			     tool        TEXT NOT NULL,
			     size        INTEGER NOT NULL,
			     modified_at INTEGER NOT NULL,
			     scanned_at  INTEGER NOT NULL,
			     skipped     INTEGER NOT NULL DEFAULT 0,
			     problem     TEXT NOT NULL DEFAULT ''
			 )`,
			`CREATE TABLE IF NOT EXISTS usage_daily (
			     path          TEXT NOT NULL REFERENCES usage_files(path) ON DELETE CASCADE,
			     day           TEXT NOT NULL,
			     tool          TEXT NOT NULL,
			     agent_session TEXT NOT NULL,
			     cwd           TEXT NOT NULL,
			     model         TEXT NOT NULL,
			     input         INTEGER NOT NULL DEFAULT 0,
			     output        INTEGER NOT NULL DEFAULT 0,
			     cache_read    INTEGER NOT NULL DEFAULT 0,
			     cache_write   INTEGER NOT NULL DEFAULT 0,
			     requests      INTEGER NOT NULL DEFAULT 0,
			     PRIMARY KEY (path, day, agent_session, model)
			 )`,
			// The heatmap and the day table both scan by day across every
			// file, which is the one access pattern that would otherwise be a
			// full table scan.
			`CREATE INDEX IF NOT EXISTS idx_usage_daily_day ON usage_daily(day)`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// v12: a share link carries the board it opens.
	//
	// One TEXT column holding JSON rather than a widgets table, and the reason
	// is what a board is: a document that is written whole, read whole, and
	// never queried across. Nothing asks "which links show a heatmap"; every
	// read is "give me this link's board". A table would buy joins nobody
	// performs and cost an ordering column, a cascade and a transaction on
	// every edit.
	//
	// Defaulted to the empty string rather than to a JSON literal, so that
	// every link written before this migration is "no board recorded" — which
	// store.DecodeBoard turns into the default board, the arrangement the
	// dashboard had before boards existed. Baking a literal in here would fix
	// today's default into rows written years ago.
	//
	// Nothing in the column is trusted on the way out. It is validated field by
	// field against the widget registry on every read, because the row is the
	// one part of a board that a future build, a hand-edited database or a
	// half-finished write can change without anyone looking.
	//
	// scope and scope_id arrive in the same step because they are the same
	// idea: a link is about the whole panel, one project, or one session.
	// scope_id holds the panel's real id and is the only real id a share row
	// keeps -- it is the input to the per-link renaming rather than anything a
	// client ever sees. Empty scope means the whole panel, which is what every
	// link written before this migration was.
	//
	// Deliberately no foreign key. A project deleted out from under a scoped
	// link must leave the link resolving to nothing -- an empty dashboard --
	// rather than either cascading the row away or, far worse, leaving a scope
	// that matches no project and falling back to showing everything. The
	// handler decides that, and a test pins it.
	{"012-share-link-board", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`ALTER TABLE share_links ADD COLUMN board TEXT NOT NULL DEFAULT ''`,
			`ALTER TABLE share_links ADD COLUMN scope TEXT NOT NULL DEFAULT ''`,
			`ALTER TABLE share_links ADD COLUMN scope_id TEXT NOT NULL DEFAULT ''`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// v13: launch profiles -- a name, an argv and an environment.
	//
	// The panel could be told what to run and nothing about what to run it
	// with, which is the half that matters when the same agent is pointed at
	// three different endpoints. See internal/store/profiles.go for why this is
	// environment variables rather than an "API host" column, and for what the
	// panel does about the fact that a base URL usually arrives with a key.
	//
	// command and env are each one TEXT column holding JSON, for the same
	// reason a share link's board is: a profile is written whole, read whole,
	// and never queried across. Nothing asks which profiles set
	// ANTHROPIC_BASE_URL; every read is "give me this profile". A pair of child
	// tables would buy joins nobody performs and cost an ordering column, two
	// cascades and a transaction on every edit.
	//
	// No rows are seeded. The built-in profiles are Go constants, because a
	// seeded name is a string in whichever language the installer was using,
	// frozen at install time, in a panel where every other string has both --
	// and because a built-in that turned out to be wrong can then be corrected
	// by a release instead of surviving in everybody's database.
	//
	// launch_profile_id on sessions is how a restore rebuilds the environment
	// as well as the argv. Storing the resolved variables on the session row
	// instead would have copied every key into a second table, once per
	// session, where nothing redacts them. Deliberately no foreign key: a
	// profile deleted out from under a session must leave the session able to
	// say the profile is gone -- a cascade to NULL would make it
	// indistinguishable from a session started before profiles existed, which
	// is exactly the distinction launch_command already had to add a second
	// column for.
	{"013-launch-profiles", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS launch_profiles (
			     id         TEXT PRIMARY KEY,
			     name       TEXT NOT NULL,
			     -- JSON arrays. '' is a row written by something that did not
			     -- know better; both decoders read it as empty.
			     command    TEXT NOT NULL DEFAULT '',
			     env        TEXT NOT NULL DEFAULT '',
			     created_at INTEGER NOT NULL,
			     updated_at INTEGER NOT NULL
			 )`,
			`ALTER TABLE sessions ADD COLUMN launch_profile_id TEXT NOT NULL DEFAULT ''`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// v14: the VNC displays the panel is allowed to reach.
	//
	// **Superseded by v17, which drops this table.** It is kept, in full,
	// because migrations are positional: removing this entry would renumber
	// every step after it rather than remove a step. The rest of the comment
	// is why the table looked the way it did, and it is left as written --
	// `store.VncTarget` and the handler it describes are gone.
	//
	// A table rather than a row in `settings`, which is where the webhook list
	// lives. The difference is that a webhook is only ever read as a whole
	// list by the code that fires all of them, while a display is fetched by
	// id on every socket open -- and that id is the only thing the browser
	// ever supplies about where a TCP connection goes. A row keyed by id is
	// what makes "the address is not in the request" a property of the schema
	// instead of a habit of the handler.
	//
	// `password` is a column in the clear. There is no key on this machine
	// that is not in the same 0600 directory as the database, and the protocol
	// verifies it with single-DES over eight bytes, so encrypting the column
	// would protect nothing and imply otherwise. See store.VncTarget.
	{"014-vnc-targets", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS vnc_targets (
			     id         TEXT PRIMARY KEY,
			     name       TEXT NOT NULL DEFAULT '',
			     host       TEXT NOT NULL,
			     port       INTEGER NOT NULL,
			     view_only  INTEGER NOT NULL DEFAULT 0,
			     password   TEXT NOT NULL DEFAULT '',
			     created_at INTEGER NOT NULL
			 )`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// v15: a remark on a share link, and a lock on its board.
	//
	// Both are the owner's, and both are read by the dashboard on its next
	// poll -- which is the whole of how a change reaches a wall somebody else
	// is standing in front of. No socket, no second route: the dashboard
	// already asks every two seconds, and every one of those asks re-reads this
	// row.
	//
	// remark is free text and the second piece of it on a share row, after
	// name. Bounded in runes at MaxRemark on the way in and rendered through
	// safeText on the way out, exactly like a caption widget -- a byte slice
	// through a multi-byte character renders the last one as U+FFFD, and this
	// string is a heading somebody put on a television.
	//
	// locked is a product control and not a boundary, and the column comment is
	// the place to say so before somebody builds on it: it tells the viewer's
	// browser not to offer the local rearrangement below, and a viewer's local
	// rearrangement never reaches the server in the first place. There is
	// nothing here for a server to enforce and nothing a locked link discloses
	// less of. Read it as "this board is fixed", not as "this viewer is
	// restricted".
	//
	// Defaulted rather than backfilled: every link written before this step is
	// an unlocked link with no remark, which is what they all were.
	{"015-share-link-remark-and-lock", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`ALTER TABLE share_links ADD COLUMN remark TEXT NOT NULL DEFAULT ''`,
			`ALTER TABLE share_links ADD COLUMN locked INTEGER NOT NULL DEFAULT 0`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// v16: what a session used to be doing.
	//
	// The panel kept state and no history, and every trend on the read-only
	// dashboard was therefore unbuildable: `sessions.state_changed_at` says
	// when the current state began and nothing says what came before it. A
	// board asking "how did today go" had one current number to draw, which is
	// how a television ended up showing two zeroes and a request count.
	//
	// Deliberately not a foreign key to `sessions`. A deleted session must not
	// take yesterday's afternoon with it -- a cascade here would rewrite a
	// chart somebody has already read, silently, on a wall nobody is standing
	// in front of. The same reasoning `launch_profile_id` records one file up,
	// with a sharper edge because this table is only ever read in aggregate.
	//
	// Two ids and two states per row and nothing else. No title, no command, no
	// path: the share surface renames the ids under a per-link secret, and a
	// title in here would be a name that has to be redacted in a second place.
	//
	// `for_seconds` is written at the transition rather than derived. The
	// poller is holding the row it is about to overwrite, so the dwell is a
	// subtraction that costs nothing there; computing it later is a self-join
	// against each session's previous event, which is the one query shape this
	// table would need an index it does not have.
	//
	// One index, on `at`. Every read is a window of time -- a series between
	// two moments, the feed since a moment, the sweep before a moment -- and a
	// second index on session_id would be paid for on every insert to serve no
	// query that exists. The scope filters narrow *within* a window that the
	// index has already cut down.
	//
	// It is swept rather than kept: see store.EventRetentionDays. Nothing else
	// in this database grows per event, and a wall that has been up a month is
	// the case this table has to stay small under.
	{"016-session-events", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS session_events (
			     at          INTEGER NOT NULL,
			     session_id  TEXT NOT NULL,
			     project_id  TEXT NOT NULL,
			     from_state  TEXT NOT NULL,
			     to_state    TEXT NOT NULL,
			     for_seconds INTEGER NOT NULL DEFAULT 0
			 )`,
			`CREATE INDEX IF NOT EXISTS idx_session_events_at ON session_events(at)`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// v17: drop vnc_targets, because the feature it belonged to is gone.
	//
	// Two halves to this, and the first is why v14 above is still here in
	// full even though nothing reads the table it creates. Migrations are
	// positional -- `schemaVersion = len(migrations)`, and `migrate` applies
	// `migrations[v]` for each v the database is behind -- so deleting v14
	// would not remove a step, it would renumber every step after it. A
	// database sitting at 14 would then be declared up to date while missing
	// launch profiles' successors: share remarks, session events, and this.
	// Retracting a feature never means editing history; it means adding to it.
	//
	// The second half is why this step exists at all, rather than leaving an
	// unread table behind. `vnc_targets.password` held VNC passwords **in the
	// clear**. That was a defensible trade while something read them -- see
	// v14, and the argument that eight bytes verified by single-DES is not a
	// secret worth encrypting beside its own key -- and it is not defensible
	// for a column nothing will ever read again. A retracted feature that
	// leaves credentials in everybody's database has not been retracted, it
	// has been abandoned. DROP is the only version of this that is finished.
	//
	// IF EXISTS because both orderings have to work: a database upgraded from
	// v13 runs v14's CREATE and then this DROP, and one that somehow lacks the
	// table must not fail on a name it never had.
	{"017-drop-vnc-targets", func(tx *sql.Tx) error {
		if _, err := tx.Exec(`DROP TABLE IF EXISTS vnc_targets`); err != nil {
			return fmt.Errorf("drop vnc_targets: %w", err)
		}
		return nil
	}},

	// v18: one note that belongs to nobody.
	//
	// `notes.project_id` is `REFERENCES projects(id) ON DELETE CASCADE`, which
	// is right for a project's scratchpad and is exactly what a note that
	// outlives every project cannot use. A sentinel id in that table would
	// need a fake project row to point at, and would be deleted with it.
	//
	// Same shape otherwise, `rev` included: the editor detects a conflicting
	// write by comparing revisions, and a global note is the one more likely
	// to be open in two tabs at once.
	//
	// A single row, pinned by the CHECK. There is one of these, and a table
	// that could hold two would eventually hold two.
	{"018-global-note", func(tx *sql.Tx) error {
		if _, err := tx.Exec(`
			CREATE TABLE IF NOT EXISTS global_note (
			    id          INTEGER PRIMARY KEY CHECK (id = 1),
			    content_md  TEXT NOT NULL DEFAULT '',
			    updated_at  INTEGER NOT NULL,
			    rev         INTEGER NOT NULL DEFAULT 0
			)`); err != nil {
			return fmt.Errorf("create global_note: %w", err)
		}
		return nil
	}},

	// A sign-in is now bound to the origin it was made at.
	//
	// Cookies are not scoped by port and, for SameSite, a different port and a
	// different scheme are the same site. So a session cookie issued by the
	// panel on :18443 was sent by the browser to anything else on that host --
	// and, the other way round, a page served by anything else on that host
	// could drive the panel as the signed-in user. On a machine that is also
	// running a ttyd on :7681 that is not theoretical, and the capability at
	// the end of it is a shell.
	//
	// Existing rows get '', which means "not bound yet" rather than "bound to
	// nothing": the next request to present one records the origin it arrived
	// at and the row is bound from then on. Rejecting them instead would have
	// signed everybody out on upgrade to close a hole they were not being
	// attacked through.
	{"019-auth-session-origin", func(tx *sql.Tx) error {
		if _, err := tx.Exec(
			`ALTER TABLE auth_sessions ADD COLUMN origin TEXT NOT NULL DEFAULT ''`); err != nil {
			return fmt.Errorf("add auth_sessions.origin: %w", err)
		}
		return nil
	}},

	// A scratch terminal belongs to the project, not to a session.
	//
	// 「下方term跟随项目走吧 别跟随session走」. The strip under the terminal was
	// scoped to whichever main session was selected, so switching from one
	// agent to another in the same project put a different set of shells on
	// screen -- and the shells are where somebody keeps a `git log`, a build
	// and a tail of the same repository. They follow the work, and the work is
	// the project.
	//
	// A flag rather than a re-pointed parent. `parent_session_id` is
	// `REFERENCES sessions(id) ON DELETE CASCADE`, and that cascade is the
	// reason this cannot be done by changing the query alone: with the strip
	// scoped to the project, deleting one agent would silently take the
	// project's terminals with it. Closing a session must not close a shell
	// that was never under it.
	//
	// The column goes rather than being left NULL. A dead foreign key with a
	// cascade on it is a loaded gun for whoever writes the next feature that
	// finds a use for a "parent" column, and this is exactly the kind of thing
	// nobody reads a migration to discover. Its index has to go first: SQLite
	// refuses to drop an indexed column.
	{"020-scratch-terminals", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`ALTER TABLE sessions ADD COLUMN scratch INTEGER NOT NULL DEFAULT 0`,
			`UPDATE sessions SET scratch = 1 WHERE parent_session_id IS NOT NULL`,
			`DROP INDEX IF EXISTS idx_sessions_parent`,
			`ALTER TABLE sessions DROP COLUMN parent_session_id`,
			`CREATE INDEX IF NOT EXISTS idx_sessions_scratch
			     ON sessions(project_id, scratch)`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// v21: a directory served as a page, for previewing what an agent built.
	//
	// 「在文件管理里可以将任何一个目录作为 Python 的 simple server」. A link,
	// made while signed in, that renders the HTML in a directory with its
	// relative assets working — so a page an agent just wrote is one click away
	// rather than a download and a local server.
	//
	// The token is stored as a hash, the same as `share_links` and API tokens:
	// the value is readable once, at creation, and a copy of this database is
	// not a set of working links.
	//
	// `root` is an absolute directory. It is not a project id, because the
	// thing being previewed is often a build output that sits beside a project
	// rather than inside one — and because a link that survives its project's
	// deletion is a link that serves a directory nobody is looking after. It
	// cascades from the user instead, which is the account that vouched for it.
	{"021-preview-links", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS preview_links (
			     id          TEXT PRIMARY KEY,
			     token_hash  BLOB NOT NULL UNIQUE,
			     prefix      TEXT NOT NULL,
			     name        TEXT NOT NULL,
			     root        TEXT NOT NULL,
			     user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			     created_at  INTEGER NOT NULL,
			     expires_at  INTEGER NOT NULL DEFAULT 0,
			     last_used_at INTEGER NOT NULL DEFAULT 0
			 )`,
			`CREATE INDEX IF NOT EXISTS idx_preview_links_user ON preview_links(user_id)`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// A preview may reach a CDN, if the person who made the link says so.
	//
	// The CSP forbids every outbound request, which is the promise that makes
	// a preview safe to click -- and it is also why an agent-written page is
	// usually broken in one: three.js from cdnjs, a font from Google, and the
	// console fills with CSP refusals while the page renders blank. 「预览的
	// 时候好像会报错好多」.
	//
	// Per link and off by default, because it is a real trade rather than a
	// setting: a script fetched from anywhere can put anything in its own URL,
	// so allowing one is allowing the page to send the directory somewhere.
	// The person turning it on is the owner, looking at a directory they just
	// picked; the default stays the safe one for every link they do not think
	// about.
	{"022-preview-allow-external", func(tx *sql.Tx) error {
		_, err := tx.Exec(
			`ALTER TABLE preview_links ADD COLUMN allow_external INTEGER NOT NULL DEFAULT 0`)
		return err
	}},

	// v23: share pages -- HTML the owner wrote, served on a share link.
	//
	// The board's limit was its vocabulary, not its data: every new way of
	// drawing a number was a Go widget kind and a React component. A page is a
	// bundle of static files that draws the same redacted snapshot through the
	// SDK. See docs/share-pages.md.
	//
	// In the database rather than on disk. A page is served to anybody holding
	// a token, and a directory is something a symlink, a rename or an agent
	// can change under a wall. A version is immutable once written; blobs are
	// content-addressed so publishing version 8 with one changed file stores
	// one file.
	//
	// The link gains five columns and none of them is a permission. `page_id`
	// chooses what is drawn ('' is the board, as every link before this was);
	// `pin_version` and `pin_until` choose which version; `params` is the
	// owner's values for the page's declared knobs; `purpose` separates the
	// short-lived links the Preview pane mints from the ones a person handed
	// out. What a link *discloses* is still `detail` and `scope`, set once.
	//
	// No foreign key from share_links.page_id: SQLite will only add a
	// referencing column with a NULL default, and '' meaning "the board" is
	// what every existing row already means. Deleting a page a link still
	// points at is refused in the handler instead, because the alternative
	// cascade -- a wall silently reverting to some other drawing -- is the
	// failure a wall with nobody at it cannot report.
	{"023-share-pages", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS share_pages (
			     id                TEXT PRIMARY KEY,
			     user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			     name              TEXT NOT NULL,
			     source_dir        TEXT NOT NULL DEFAULT '',
			     published_version INTEGER NOT NULL DEFAULT 0,
			     created_at        INTEGER NOT NULL,
			     updated_at        INTEGER NOT NULL
			 )`,
			`CREATE TABLE IF NOT EXISTS share_page_versions (
			     page_id    TEXT NOT NULL REFERENCES share_pages(id) ON DELETE CASCADE,
			     version    INTEGER NOT NULL,
			     manifest   TEXT NOT NULL,
			     note       TEXT NOT NULL DEFAULT '',
			     bytes      INTEGER NOT NULL DEFAULT 0,
			     files      INTEGER NOT NULL DEFAULT 0,
			     commit_sha TEXT NOT NULL DEFAULT '',
			     dirty      INTEGER NOT NULL DEFAULT 0,
			     candidate  INTEGER NOT NULL DEFAULT 0,
			     created_at INTEGER NOT NULL,
			     PRIMARY KEY (page_id, version)
			 )`,
			`CREATE TABLE IF NOT EXISTS share_page_blobs (
			     sha256 BLOB PRIMARY KEY,
			     data   BLOB NOT NULL
			 )`,
			`CREATE TABLE IF NOT EXISTS share_page_files (
			     page_id      TEXT NOT NULL,
			     version      INTEGER NOT NULL,
			     path         TEXT NOT NULL,
			     content_type TEXT NOT NULL,
			     sha256       BLOB NOT NULL REFERENCES share_page_blobs(sha256),
			     PRIMARY KEY (page_id, version, path),
			     FOREIGN KEY (page_id, version)
			         REFERENCES share_page_versions(page_id, version) ON DELETE CASCADE
			 )`,
			`ALTER TABLE share_links ADD COLUMN page_id TEXT NOT NULL DEFAULT ''`,
			`ALTER TABLE share_links ADD COLUMN pin_version INTEGER NOT NULL DEFAULT 0`,
			`ALTER TABLE share_links ADD COLUMN pin_until INTEGER NOT NULL DEFAULT 0`,
			`ALTER TABLE share_links ADD COLUMN params TEXT NOT NULL DEFAULT '{}'`,
			`ALTER TABLE share_links ADD COLUMN purpose TEXT NOT NULL DEFAULT ''`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// A page with a backend: docs/page-backend.md.
	//
	// token_enc is the link's token sealed under <data dir>/secrets.key, so its
	// address can be shown again; a copy of this file alone still opens no
	// link. interactive is the per-link switch visitor actions need, and is
	// read by exactly one handler.
	//
	// Grants hold the hash of the auth session that minted them, not a
	// foreign key: an auth session is deleted by sign-out and by a password
	// change, and a grant whose session row is gone is dead at its next
	// request because the lookup joins on it -- the same answer as a cascade,
	// without a second place deciding it.
	{"024-page-backend", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`ALTER TABLE share_links ADD COLUMN token_enc BLOB NOT NULL DEFAULT x''`,
			`ALTER TABLE share_links ADD COLUMN interactive INTEGER NOT NULL DEFAULT 0`,
			`CREATE TABLE IF NOT EXISTS share_page_data (
			     page_id    TEXT NOT NULL REFERENCES share_pages(id) ON DELETE CASCADE,
			     ns         TEXT NOT NULL,
			     key        TEXT NOT NULL,
			     value      TEXT NOT NULL,
			     updated_at INTEGER NOT NULL,
			     updated_by TEXT NOT NULL DEFAULT '',
			     PRIMARY KEY (page_id, ns, key)
			 )`,
			`CREATE TABLE IF NOT EXISTS page_admin_grants (
			     token_hash   BLOB PRIMARY KEY,
			     page_id      TEXT NOT NULL REFERENCES share_pages(id) ON DELETE CASCADE,
			     user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			     session_hash BLOB NOT NULL,
			     draft        INTEGER NOT NULL DEFAULT 0,
			     created_at   INTEGER NOT NULL,
			     expires_at   INTEGER NOT NULL
			 )`,
			`CREATE TABLE IF NOT EXISTS share_page_hosts (
			     page_id     TEXT NOT NULL REFERENCES share_pages(id) ON DELETE CASCADE,
			     host        TEXT NOT NULL,
			     approved_at INTEGER NOT NULL,
			     PRIMARY KEY (page_id, host)
			 )`,
			`CREATE TABLE IF NOT EXISTS share_page_secrets (
			     page_id   TEXT NOT NULL REFERENCES share_pages(id) ON DELETE CASCADE,
			     name      TEXT NOT NULL,
			     value_enc BLOB NOT NULL,
			     set_at    INTEGER NOT NULL,
			     PRIMARY KEY (page_id, name)
			 )`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// v25: drop idx_sessions_state.
	//
	// It was created with the sessions table and never used: no query filters
	// by state -- the sidebar reads every row and orders by sort_weight -- so
	// the index was maintained on every state change, the panel's hottest
	// write, for no reader at all. The first migration is frozen, so every
	// database still gains the index at v1 and sheds it here.
	{"025-drop-idx-sessions-state", func(tx *sql.Tx) error {
		if _, err := tx.Exec(`DROP INDEX IF EXISTS idx_sessions_state`); err != nil {
			return fmt.Errorf("drop idx_sessions_state: %w", err)
		}
		return nil
	}},

	// v26: chat -- what a session said, and the IM peers it is said to.
	//
	// session_messages is what an agent's hook reported it said, one row per
	// report, so the panel has something to send to a phone besides a state
	// word. Text is what arrived, validated and bounded by the server before it
	// reaches here (red line 6); the table does not decide that.
	//
	// session_transcripts is its own table rather than a column on sessions,
	// because Session is marshalled to the browser field by field and pinned by
	// TestTypeScriptRowsMatchWhatIsSent: a path nothing in the UI reads would be
	// a field in every snapshot, and a path on somebody's disk in every
	// browser's memory.
	//
	// chat_handles is the short number a person types on a phone. Monotonic and
	// never reused: a number that meant one session on Tuesday and another on
	// Wednesday is how "y" lands in the wrong shell.
	//
	// chat_outbound maps a message the panel sent (by the adapter's own id) to
	// the session it was about, which is what turns a quoted reply into an
	// address. chat_status is the one message per (chat, session) an adapter
	// that can edit keeps editing, so a session's day is one line in the chat
	// rather than forty.
	//
	// None of the chat tables cascade from sessions, for the reason
	// session_events gives: a session deleted this afternoon must not unmap a
	// reply somebody is typing right now. Rows that point at nothing are swept.
	{"026-chat", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS session_messages (
			     id         INTEGER PRIMARY KEY AUTOINCREMENT,
			     session_id TEXT NOT NULL,
			     at         INTEGER NOT NULL,
			     kind       TEXT NOT NULL,
			     text       TEXT NOT NULL,
			     tool       TEXT NOT NULL DEFAULT ''
			 )`,
			`CREATE INDEX IF NOT EXISTS session_messages_session ON session_messages (session_id, id)`,
			`CREATE TABLE IF NOT EXISTS session_transcripts (
			     session_id TEXT PRIMARY KEY,
			     tool       TEXT NOT NULL,
			     path       TEXT NOT NULL,
			     updated_at INTEGER NOT NULL
			 )`,
			`CREATE TABLE IF NOT EXISTS chat_channels (
			     kind       TEXT PRIMARY KEY,
			     enabled    INTEGER NOT NULL DEFAULT 0,
			     config_enc BLOB NOT NULL,
			     updated_at INTEGER NOT NULL
			 )`,
			`CREATE TABLE IF NOT EXISTS chat_peers (
			     channel           TEXT NOT NULL,
			     peer_id           TEXT NOT NULL,
			     display           TEXT NOT NULL DEFAULT '',
			     status            TEXT NOT NULL,
			     pairing_code      TEXT NOT NULL DEFAULT '',
			     mode              TEXT NOT NULL DEFAULT 'normal',
			     focus_session     TEXT NOT NULL DEFAULT '',
			     context_token     TEXT NOT NULL DEFAULT '',
			     created_at        INTEGER NOT NULL,
			     last_seen_at      INTEGER NOT NULL DEFAULT 0,
			     PRIMARY KEY (channel, peer_id)
			 )`,
			`CREATE TABLE IF NOT EXISTS chat_handles (
			     session_id TEXT PRIMARY KEY,
			     handle     INTEGER NOT NULL UNIQUE
			 )`,
			`CREATE TABLE IF NOT EXISTS chat_outbound (
			     channel    TEXT NOT NULL,
			     peer_id    TEXT NOT NULL,
			     ref        TEXT NOT NULL,
			     session_id TEXT NOT NULL,
			     kind       TEXT NOT NULL,
			     message_id INTEGER NOT NULL DEFAULT 0,
			     at         INTEGER NOT NULL,
			     PRIMARY KEY (channel, peer_id, ref)
			 )`,
			`CREATE INDEX IF NOT EXISTS chat_outbound_recent ON chat_outbound (channel, peer_id, at)`,
			`CREATE INDEX IF NOT EXISTS chat_outbound_message ON chat_outbound (session_id, message_id)`,
			`CREATE TABLE IF NOT EXISTS chat_status (
			     channel    TEXT NOT NULL,
			     peer_id    TEXT NOT NULL,
			     session_id TEXT NOT NULL,
			     ref        TEXT NOT NULL,
			     updated_at INTEGER NOT NULL,
			     PRIMARY KEY (channel, peer_id, session_id)
			 )`,
			`CREATE TABLE IF NOT EXISTS chat_mutes (
			     channel    TEXT NOT NULL,
			     peer_id    TEXT NOT NULL,
			     session_id TEXT NOT NULL,
			     until      INTEGER NOT NULL,
			     PRIMARY KEY (channel, peer_id, session_id)
			 )`,
			`CREATE TABLE IF NOT EXISTS chat_spend (
			     day   TEXT PRIMARY KEY,
			     usd   REAL NOT NULL DEFAULT 0,
			     calls INTEGER NOT NULL DEFAULT 0
			 )`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// v27: which reader wrote a transcript's rows.
	//
	// The cursor was (size, mtime), which answers "has this file changed" and
	// not "were these rows read correctly". When a reader is fixed, every file
	// that has not changed since keeps the rows the broken reader wrote, for
	// ever: the Claude output fix of September 2026 would have corrected new
	// sessions and left a month of history at half its real output, on a
	// screen that no longer had any bug to explain it.
	//
	// So each file records the reader version that produced its rows, and a
	// pass re-reads any file whose version is not the current one. Existing
	// rows default to 0, older than every version, which is what makes the
	// upgrade re-read everything once without a step here that deletes it.
	// Deleting instead would be simpler and worse: the panel would report zero
	// until the first pass finished, where this way each file's old rows stay
	// on screen until its new ones replace them in one transaction.
	{"027-usage-file-reader", func(tx *sql.Tx) error {
		_, err := tx.Exec(`ALTER TABLE usage_files ADD COLUMN reader INTEGER NOT NULL DEFAULT 0`)
		return err
	}},

	// v28: a session message can carry the menu it asked with.
	//
	// Claude Code's questions with options, and its plan approval, are one
	// tool call each whose input is the whole menu. Kept beside the text as
	// JSON rather than in tables of their own: the bridge reads one message's
	// menu to draw a card and to know which keys an answer is, and nothing
	// ever queries inside one.
	{"028-session-message-menu", func(tx *sql.Tx) error {
		_, err := tx.Exec(`ALTER TABLE session_messages ADD COLUMN menu TEXT NOT NULL DEFAULT ''`)
		return err
	}},

	// v29: Claude accounts, and which one a profile and a session use.
	//
	// The account is a row and a directory (internal/claudeaccount); the
	// directory's path is derived from the id, never stored, because on macOS
	// the login lives in a Keychain entry named after a hash of that path and a
	// stored path is one that can be edited into a different login.
	//
	// sessions.claude_account_id is copied from the profile when the session
	// is created and read from the session on restore, unlike the profile's
	// environment, which is looked up again. A profile edited to use another
	// account must not bring an existing session back under a different
	// person's subscription.
	{"029-claude-accounts", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS claude_accounts (
			     id         TEXT PRIMARY KEY,
			     name       TEXT NOT NULL,
			     isolated   INTEGER NOT NULL DEFAULT 0,
			     created_at INTEGER NOT NULL,
			     updated_at INTEGER NOT NULL
			 )`,
			`ALTER TABLE launch_profiles ADD COLUMN claude_account_id TEXT NOT NULL DEFAULT ''`,
			`ALTER TABLE sessions ADD COLUMN claude_account_id TEXT NOT NULL DEFAULT ''`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// v30: a project can be archived.
	//
	// Archived means hidden and nothing else: its sessions keep running in
	// tmux, its notes and todos stay, and restoring it puts it back exactly as
	// it was. So it is a timestamp on the row rather than a move to another
	// table -- every foreign key into projects keeps pointing at the same id.
	//
	// archived_auto records who did it, because the list of archived projects
	// is where somebody goes looking for the project that vanished overnight,
	// and "the panel did this, after 30 idle days" is the answer they need.
	//
	// Not sessions.archived_at, which is a different, unbuilt idea (a session
	// whose tmux session is gone; see the build log) and is per session.
	{"030-project-archive", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`ALTER TABLE projects ADD COLUMN archived_at INTEGER`,
			`ALTER TABLE projects ADD COLUMN archived_auto INTEGER NOT NULL DEFAULT 0`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// Plugins: docs/plugins.md.
	//
	// A plugin's id is the manifest's id, not a generated one: it is the
	// namespace everything else is keyed by (routes, data, settings, the
	// theme attribute, a cgroup leaf), and a second install of the same
	// plugin is an upgrade of the first rather than a second row.
	//
	// Versions and files have the share page's shape, and files share the
	// page's content-addressed blob table: one file stored once however many
	// versions of however many things carry it. gcPageBlobs reads both file
	// tables for that reason.
	//
	// plugin_caps is the grant decision -- what the owner ticked on the
	// install screen -- attached to the id, so a newer version cannot widen
	// it by being newer. installed_version is the version that runs; 0 is
	// a plugin that arrived (an import, a draft) and has not been through
	// the screen. enabled is the switch; both are read by whatever serves a
	// plugin, and neither is read by currentUser.
	{"031-plugins", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS plugins (
			     id                TEXT PRIMARY KEY,
			     user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			     enabled           INTEGER NOT NULL DEFAULT 0,
			     installed_version INTEGER NOT NULL DEFAULT 0,
			     source_dir        TEXT NOT NULL DEFAULT '',
			     dev               INTEGER NOT NULL DEFAULT 0,
			     created_at        INTEGER NOT NULL,
			     updated_at        INTEGER NOT NULL
			 )`,
			`CREATE TABLE IF NOT EXISTS plugin_versions (
			     plugin_id  TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
			     version    INTEGER NOT NULL,
			     manifest   TEXT NOT NULL,
			     note       TEXT NOT NULL DEFAULT '',
			     bytes      INTEGER NOT NULL DEFAULT 0,
			     files      INTEGER NOT NULL DEFAULT 0,
			     hash       TEXT NOT NULL DEFAULT '',
			     created_at INTEGER NOT NULL,
			     PRIMARY KEY (plugin_id, version)
			 )`,
			`CREATE TABLE IF NOT EXISTS plugin_files (
			     plugin_id    TEXT NOT NULL,
			     version      INTEGER NOT NULL,
			     path         TEXT NOT NULL,
			     content_type TEXT NOT NULL,
			     sha256       BLOB NOT NULL REFERENCES share_page_blobs(sha256),
			     PRIMARY KEY (plugin_id, version, path),
			     FOREIGN KEY (plugin_id, version)
			         REFERENCES plugin_versions(plugin_id, version) ON DELETE CASCADE
			 )`,
			`CREATE TABLE IF NOT EXISTS plugin_caps (
			     plugin_id  TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
			     cap        TEXT NOT NULL,
			     granted_at INTEGER NOT NULL,
			     granted_by TEXT NOT NULL DEFAULT '',
			     PRIMARY KEY (plugin_id, cap)
			 )`,
			`CREATE TABLE IF NOT EXISTS plugin_settings (
			     plugin_id  TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
			     key        TEXT NOT NULL,
			     value      TEXT NOT NULL,
			     updated_at INTEGER NOT NULL,
			     PRIMARY KEY (plugin_id, key)
			 )`,
			`CREATE TABLE IF NOT EXISTS plugin_secrets (
			     plugin_id TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
			     name      TEXT NOT NULL,
			     value_enc BLOB NOT NULL,
			     set_at    INTEGER NOT NULL,
			     PRIMARY KEY (plugin_id, name)
			 )`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// Plugin frames: docs/plugins.md §5, rung 1.
	//
	// plugin_grants has the admin grant's shape and the admin grant's
	// revocation: the lookup joins on auth_sessions, so a grant whose session
	// was signed out resolves to nothing on its next request. What a grant may
	// reach is read from plugin_caps at each request rather than copied onto
	// the row, so a box unticked on the settings page is withdrawn from every
	// open frame at once rather than at its next mint.
	//
	// plugin_data is the share page's data table with a plugin for an owner:
	// the same two namespaces (live for the installed version, draft for dev
	// mode), the same shapes, checked by the same code.
	{"032-plugin-frames", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS plugin_grants (
			     token_hash   BLOB PRIMARY KEY,
			     plugin_id    TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
			     user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			     session_hash BLOB NOT NULL,
			     created_at   INTEGER NOT NULL,
			     expires_at   INTEGER NOT NULL
			 )`,
			`CREATE TABLE IF NOT EXISTS plugin_data (
			     plugin_id  TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
			     ns         TEXT NOT NULL,
			     key        TEXT NOT NULL,
			     value      TEXT NOT NULL,
			     updated_at INTEGER NOT NULL,
			     updated_by TEXT NOT NULL DEFAULT '',
			     PRIMARY KEY (plugin_id, ns, key)
			 )`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},

	// Plugin processes: docs/plugins.md §5, rung 3.
	//
	// A token is the credential a supervised process holds, in its
	// environment, minted when it starts and deleted when the plugin stops.
	// Its own table rather than a row in api_tokens: an API token is the
	// owner, a plugin token reaches /api/plugin/{cred}/v1/ and nothing else,
	// and currentUser consults neither this table nor plugin_grants.
	{"033-plugin-tokens", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS plugin_tokens (
			     token_hash BLOB PRIMARY KEY,
			     plugin_id  TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
			     created_at INTEGER NOT NULL
			 )`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},
	// A plugin access token is the owner's credential for one plugin's door
	// on the panel's port (docs/plugins.md §5, "a process on the panel's
	// port"): minted on the card, named, revoked one at a time. Hash only.
	{"034-plugin-access-tokens", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS plugin_access_tokens (
			     id           TEXT PRIMARY KEY,
			     plugin_id    TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
			     name         TEXT NOT NULL,
			     token_hash   BLOB NOT NULL UNIQUE,
			     created_at   INTEGER NOT NULL,
			     last_used_at INTEGER NOT NULL DEFAULT 0,
			     revoked_at   INTEGER NOT NULL DEFAULT 0
			 )`,
			`CREATE INDEX IF NOT EXISTS plugin_access_tokens_plugin ON plugin_access_tokens(plugin_id)`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},
	// What a session says about itself (`vibepanel me`): a summary line, a
	// progress figure and labels, beside the title and the state it could
	// already set through its hook token.
	{"035-session-self-description", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`ALTER TABLE sessions ADD COLUMN summary TEXT NOT NULL DEFAULT ''`,
			`ALTER TABLE sessions ADD COLUMN progress INTEGER NOT NULL DEFAULT -1`,
			`ALTER TABLE sessions ADD COLUMN labels TEXT NOT NULL DEFAULT ''`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},
	// What the agents spent outlives the transcripts it was read from, and one
	// API request is counted once however many transcripts carry it.
	//
	// `gone` marks a transcript that is no longer on disk. Its rows used to be
	// deleted with it, and Claude Code deletes transcripts after thirty days by
	// default: the month view, the year heatmap and every total older than
	// that emptied themselves out, a month at a time, while saying they were
	// complete. Now a vanished file keeps its rows and is simply never read
	// again.
	//
	// usage_requests holds the requests of the agents whose records carry an
	// id (Claude Code's message.id and requestId, hashed to 64 bits), with the
	// transcript that counted each. The same request turned up in two to eight
	// files -- a resumed session replaying its history into a new transcript,
	// a forked subagent inheriting its parent's -- and each file counted it:
	// 1,359 of 80,901 requests here, 0.41B tokens, about 2%. The first file to
	// record a request owns it; the others skip it.
	{"036-usage-retain-and-dedupe", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`ALTER TABLE usage_files ADD COLUMN gone INTEGER NOT NULL DEFAULT 0`,
			`CREATE TABLE IF NOT EXISTS usage_requests (
			     key  INTEGER PRIMARY KEY,
			     path TEXT NOT NULL REFERENCES usage_files(path) ON DELETE CASCADE
			 )`,
			`CREATE INDEX IF NOT EXISTS usage_requests_path ON usage_requests(path)`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},
	// Password protection (shared or per-link) and per-IP access analytics for
	// share links.
	//
	// share_access_ips keeps one row per (link_id, ip) so summary queries are
	// cheap and bounded by distinct visitors. share_access_events holds recent
	// visits, unlocks, failures and visitor actions, trimmed by age and count.
	{"037-share-protection-and-access", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`ALTER TABLE share_links ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'none'`,
			`ALTER TABLE share_links ADD COLUMN password_hash TEXT NOT NULL DEFAULT ''`,
			`ALTER TABLE share_links ADD COLUMN password_enc BLOB NOT NULL DEFAULT x''`,
			`ALTER TABLE share_links ADD COLUMN password_epoch INTEGER NOT NULL DEFAULT 1`,
			`CREATE TABLE IF NOT EXISTS share_access_ips (
			     link_id           TEXT NOT NULL REFERENCES share_links(id) ON DELETE CASCADE,
			     ip                TEXT NOT NULL,
			     first_seen_at     INTEGER NOT NULL,
			     last_seen_at      INTEGER NOT NULL,
			     visit_count       INTEGER NOT NULL DEFAULT 0,
			     unlock_ok_count   INTEGER NOT NULL DEFAULT 0,
			     unlock_fail_count INTEGER NOT NULL DEFAULT 0,
			     last_ua           TEXT NOT NULL DEFAULT '',
			     last_event        TEXT NOT NULL DEFAULT '',
			     PRIMARY KEY (link_id, ip)
			 )`,
			`CREATE INDEX IF NOT EXISTS idx_share_access_ips_last ON share_access_ips(link_id, last_seen_at DESC)`,
			`CREATE TABLE IF NOT EXISTS share_access_events (
			     id      INTEGER PRIMARY KEY AUTOINCREMENT,
			     link_id TEXT NOT NULL REFERENCES share_links(id) ON DELETE CASCADE,
			     at      INTEGER NOT NULL,
			     ip      TEXT NOT NULL,
			     event   TEXT NOT NULL,
			     ua      TEXT NOT NULL DEFAULT '',
			     detail  TEXT NOT NULL DEFAULT ''
			 )`,
			`CREATE INDEX IF NOT EXISTS idx_share_access_events_link_at ON share_access_events(link_id, at DESC, id DESC)`,
			`CREATE INDEX IF NOT EXISTS idx_share_access_events_at ON share_access_events(at)`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},
	{"038-ephemeral-projects", func(tx *sql.Tx) error {
		if _, err := tx.Exec(`ALTER TABLE projects ADD COLUMN ephemeral INTEGER NOT NULL DEFAULT 0`); err != nil {
			return fmt.Errorf("alter projects: %w", err)
		}
		return nil
	}},
	// v40: the idle sweep for temporary workspaces became on-by-default (24h)
	// in the same release that redrew them. Workspaces made before it were
	// made under "off", and their owner has not yet seen the bar that names
	// the rule; a fresh touch gives each one a full day of it rather than a
	// sweep in the first hour after the upgrade.
	{"039-ephemeral-upgrade-grace", func(tx *sql.Tx) error {
		if _, err := tx.Exec(`UPDATE projects SET last_active_at = CAST(strftime('%s','now') AS INTEGER) WHERE ephemeral = 1`); err != nil {
			return fmt.Errorf("touch ephemeral projects: %w", err)
		}
		return nil
	}},
	// v40: sharing a session with a person (docs/collab.md).
	//
	// One row is an invite until it is claimed and a seat after: the owner's
	// list is one list either way ("not opened yet" is a seat with no
	// cookie), and a claim is one UPDATE that clears invite_hash in the same
	// statement that sets cookie_hash, so the invite cannot be claimed twice.
	//
	// Cascades from the session on purpose, the opposite of the chat tables:
	// a credential whose session is gone must do nothing, and the cheapest
	// way to be sure of that is for it not to exist. Neither table is
	// consulted by currentUser (red line 8's reasoning, applied again).
	{"040-collab-seats", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS collab_seats (
			     id            TEXT PRIMARY KEY,
			     session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
			     level         TEXT NOT NULL,
			     label         TEXT NOT NULL DEFAULT '',
			     invite_hash   BLOB UNIQUE,
			     code_hash     TEXT NOT NULL DEFAULT '',
			     code_failures INTEGER NOT NULL DEFAULT 0,
			     cookie_hash   BLOB UNIQUE,
			     device        TEXT NOT NULL DEFAULT '',
			     only_online   INTEGER NOT NULL DEFAULT 0,
			     claim_by      INTEGER NOT NULL,
			     expires_at    INTEGER NOT NULL,
			     created_at    INTEGER NOT NULL,
			     claimed_at    INTEGER NOT NULL DEFAULT 0,
			     last_seen_at  INTEGER NOT NULL DEFAULT 0
			 )`,
			`CREATE INDEX IF NOT EXISTS idx_collab_seats_session ON collab_seats(session_id)`,
			`CREATE INDEX IF NOT EXISTS idx_collab_seats_expiry ON collab_seats(expires_at)`,
			`CREATE TABLE IF NOT EXISTS collab_proposals (
			     id         TEXT PRIMARY KEY,
			     seat_id    TEXT NOT NULL REFERENCES collab_seats(id) ON DELETE CASCADE,
			     session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
			     text       TEXT NOT NULL,
			     state      TEXT NOT NULL,
			     created_at INTEGER NOT NULL,
			     decided_at INTEGER NOT NULL DEFAULT 0
			 )`,
			`CREATE INDEX IF NOT EXISTS idx_collab_proposals_seat ON collab_proposals(seat_id, created_at)`,
			`CREATE INDEX IF NOT EXISTS idx_collab_proposals_session ON collab_proposals(session_id, state)`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},
	// v42: what the devices list says about each way in. How a browser signed
	// in was only in the audit log, which is trimmed and not keyed to the
	// session; where a token was last used from was recorded nowhere, so a
	// token copied to another machine looked exactly like the same token.
	//
	// '' on existing rows is "not recorded", and is shown as that: a guess
	// here would be a statement about somebody's sign-in the panel never saw.
	{"041-device-details", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`ALTER TABLE auth_sessions ADD COLUMN method TEXT NOT NULL DEFAULT ''`,
			`ALTER TABLE api_tokens ADD COLUMN last_ip TEXT NOT NULL DEFAULT ''`,
			`ALTER TABLE api_tokens ADD COLUMN last_user_agent TEXT NOT NULL DEFAULT ''`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},
	// v43: messages between sessions, the owner and programs
	// (docs/messages.md). No foreign key to sessions: a conversation outlives
	// the session that had it, the way the activity log does, and is trimmed
	// by age instead. A refused message keeps its envelope and not its words,
	// so the graph can show that somebody tried without the panel keeping
	// what it was asked not to deliver.
	{"042-messages", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`CREATE TABLE IF NOT EXISTS messages (
			     seq          INTEGER PRIMARY KEY AUTOINCREMENT,
			     id           TEXT NOT NULL UNIQUE,
			     created_at   INTEGER NOT NULL,
			     from_kind    TEXT NOT NULL,
			     from_id      TEXT NOT NULL,
			     from_label   TEXT NOT NULL,
			     from_project TEXT NOT NULL DEFAULT '',
			     to_kind      TEXT NOT NULL,
			     to_id        TEXT NOT NULL,
			     to_label     TEXT NOT NULL,
			     to_project   TEXT NOT NULL DEFAULT '',
			     reply_to     TEXT NOT NULL DEFAULT '',
			     mode         TEXT NOT NULL,
			     text         TEXT NOT NULL,
			     file_name    TEXT NOT NULL DEFAULT '',
			     file_path    TEXT NOT NULL DEFAULT '',
			     file_bytes   INTEGER NOT NULL DEFAULT 0,
			     status       TEXT NOT NULL,
			     why          TEXT NOT NULL DEFAULT '',
			     status_at    INTEGER NOT NULL
			 )`,
			`CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(to_kind, to_id, seq)`,
			`CREATE INDEX IF NOT EXISTS idx_messages_from ON messages(from_kind, from_id, seq)`,
			`CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at)`,
			`CREATE TABLE IF NOT EXISTS message_blocks (
			     holder     TEXT NOT NULL,
			     blocked    TEXT NOT NULL,
			     by         TEXT NOT NULL,
			     created_at INTEGER NOT NULL,
			     PRIMARY KEY (holder, blocked)
			 )`,
			`CREATE TABLE IF NOT EXISTS message_rules (
			     kind  TEXT NOT NULL,
			     id    TEXT NOT NULL,
			     value TEXT NOT NULL,
			     PRIMARY KEY (kind, id)
			 )`,
			`CREATE TABLE IF NOT EXISTS message_links (
			     a          TEXT NOT NULL,
			     b          TEXT NOT NULL,
			     created_at INTEGER NOT NULL,
			     PRIMARY KEY (a, b)
			 )`,
			`CREATE TABLE IF NOT EXISTS message_intros (
			     a          TEXT NOT NULL,
			     b          TEXT NOT NULL,
			     created_at INTEGER NOT NULL,
			     PRIMARY KEY (a, b)
			 )`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},
	// When, and how, the recipient agent was told a message was there
	// (docs/messages.md, "Delivered is not told"). Delivered meant "in the
	// inbox", and an inbox nobody is told about is a message lost: the page
	// said delivered for every message to a session whose agent never heard
	// of it. Kept here rather than in the process, which forgot on every
	// restart and announced the same messages again.
	{"043-message-told", func(tx *sql.Tx) error {
		for _, stmt := range []string{
			`ALTER TABLE messages ADD COLUMN told_at INTEGER NOT NULL DEFAULT 0`,
			`ALTER TABLE messages ADD COLUMN told_how TEXT NOT NULL DEFAULT ''`,
			// An introduction's two messages name the other session and
			// carry the person's own line apart from the sentence the agent
			// is given, so the page can say what happened in its words.
			`ALTER TABLE messages ADD COLUMN intro_of TEXT NOT NULL DEFAULT ''`,
			`ALTER TABLE messages ADD COLUMN intro_note TEXT NOT NULL DEFAULT ''`,
		} {
			if _, err := tx.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}},
}

// scanner is *sql.Row and *sql.Rows both, so one scan function serves a
// lookup by id and a listing.
//
// Here rather than beside either of them: two files each invented it
// independently and the package stopped compiling the day they met, which is
// the compiler catching what a reviewer would not have.
type scanner interface{ Scan(dest ...any) error }

// schemaVersion is the version this build writes.
var schemaVersion = len(migrations)

// DB wraps the connection pool with the queries the panel needs.
type DB struct {
	sql *sql.DB
	// handleMu serialises chat handle assignment. Two connections assigning
	// at once both compute MAX+1 under their own read snapshot and the
	// second INSERT fails with SQLITE_BUSY_SNAPSHOT, which busy_timeout does
	// not wait out; one panel process is the only writer, so a mutex is the
	// whole fix.
	handleMu sync.Mutex
	// seal is the secrets key, opened on first use: sealed.go.
	seal sealer
}

// Open connects to the database at path, applying the schema if needed.
func Open(ctx context.Context, path string) (*DB, error) {
	// Pragmas go in the DSN so they apply to every pooled connection.
	// busy_timeout in particular: without it a concurrent writer fails
	// immediately with SQLITE_BUSY instead of waiting, which shows up as
	// random save failures under two browser tabs.
	//
	// _txlock=immediate because busy_timeout does not cover the other way two
	// writers collide. A deferred BEGIN whose first statement is a SELECT
	// holds a read snapshot; if another connection commits before its first
	// write, the upgrade fails with SQLITE_BUSY_SNAPSHOT and no busy handler
	// runs. Installing a plugin, adding a version and publishing a page all
	// read first, and the poller and the hooks are always writing, so those
	// failed 426 times in 1000 against a ten-millisecond writer. BEGIN
	// IMMEDIATE takes the write lock up front, where the timeout does apply.
	// Reads outside a transaction are untouched.
	dsn := path + "?_pragma=journal_mode(WAL)" +
		"&_pragma=busy_timeout(5000)" +
		"&_pragma=foreign_keys(ON)" +
		"&_pragma=synchronous(NORMAL)" +
		"&_txlock=immediate"

	sqlDB, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("store: open %s: %w", path, err)
	}

	// SQLite takes a single write lock for the whole database. More than one
	// writer connection buys nothing and turns lock contention into errors, so
	// the pool is deliberately kept small.
	sqlDB.SetMaxOpenConns(4)
	sqlDB.SetMaxIdleConns(4)
	sqlDB.SetConnMaxLifetime(0)

	if err := sqlDB.PingContext(ctx); err != nil {
		sqlDB.Close()
		return nil, fmt.Errorf("store: ping %s: %w", path, err)
	}

	db := &DB{sql: sqlDB}
	db.seal.path = keyPathFor(path)
	if err := db.migrate(ctx); err != nil {
		sqlDB.Close()
		return nil, err
	}
	restrict(path)
	return db, nil
}

// restrict makes the database unreadable by anybody else.
//
// This used to be `UMask=0077` in the service unit, which worked and also
// applied to every file every agent in every session ever created, because the
// tmux server starts inside the unit and a umask is inherited. Removing it
// from there means the database has to say so itself -- and it now says so for
// `vibepanel serve` started by hand as well, which the unit never covered.
//
// Best effort on purpose. A database on a filesystem with no Unix modes behind
// it, or one owned by somebody else, is not a reason to refuse to start: the
// panel would be refusing to run over a permission it cannot set, on a file it
// has already opened successfully.
//
// The -wal and -shm matter as much as the database. They are created by SQLite
// with the process umask when WAL mode is entered, and a -wal holds committed
// pages: readable -wal, readable password hashes.
func restrict(path string) {
	_ = os.Chmod(path, 0o600)
	_ = os.Chmod(path+"-wal", 0o600)
	_ = os.Chmod(path+"-shm", 0o600)
	// The directory too: a mode-700 database in a mode-755 directory is fine,
	// but the directory also holds backups written by `--purge` and whatever
	// else lands beside it.
	if dir := filepath.Dir(path); dir != "" && dir != "." {
		_ = os.Chmod(dir, 0o700)
	}
}

// Close releases the pool.
func (d *DB) Close() error { return d.sql.Close() }

// SQL exposes the underlying handle for packages that need their own queries.
func (d *DB) SQL() *sql.DB { return d.sql }

// migrate brings the database up to schemaVersion, one step at a time.
func (d *DB) migrate(ctx context.Context) error {
	var current int
	if err := d.sql.QueryRowContext(ctx, "PRAGMA user_version").Scan(&current); err != nil {
		return fmt.Errorf("store: read user_version: %w", err)
	}
	if current > schemaVersion {
		// Refuse rather than guess. An older binary opening a newer database
		// and silently ignoring columns it does not know about is how data gets
		// quietly dropped on a rollback.
		return fmt.Errorf("store: database is version %d but this build only knows %d; "+
			"upgrade vibepanel or restore an older copy of the database",
			current, schemaVersion)
	}

	for {
		// Each step in its own transaction, and user_version moves inside it:
		// a migration that fails half way must leave the database on the
		// version it actually is, not the one it was heading for.
		//
		// And the version is read inside it too. It was read once, above,
		// outside any transaction, and the panel and the CLI both open this
		// file: the second opener ran every step the first had just run, and
		// the first ALTER TABLE ADD COLUMN it repeated failed with "duplicate
		// column". BEGIN takes the write lock (_txlock=immediate), so one
		// opener migrates while the other waits, then reads where it got to.
		tx, err := d.sql.BeginTx(ctx, nil)
		if err != nil {
			return fmt.Errorf("store: begin migration: %w", err)
		}
		var v int
		if err := tx.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v); err != nil {
			tx.Rollback() //nolint:errcheck
			return fmt.Errorf("store: read user_version: %w", err)
		}
		if v >= schemaVersion {
			tx.Rollback() //nolint:errcheck // nothing was written
			if v > schemaVersion {
				return fmt.Errorf("store: database is version %d but this build only knows %d; "+
					"upgrade vibepanel or restore an older copy of the database", v, schemaVersion)
			}
			break
		}
		if err := migrations[v].up(tx); err != nil {
			tx.Rollback() //nolint:errcheck // the error below is the useful one
			return fmt.Errorf("store: migration %s: %w", migrations[v].name, err)
		}
		// PRAGMA does not accept a bound parameter.
		if _, err := tx.Exec(fmt.Sprintf("PRAGMA user_version = %d", v+1)); err != nil {
			tx.Rollback() //nolint:errcheck
			return fmt.Errorf("store: set user_version after migration %d: %w", v+1, err)
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("store: commit migration %d: %w", v+1, err)
		}
	}
	return nil
}

// Version reports the schema version currently on disk.
func (d *DB) Version(ctx context.Context) (int, error) {
	var v int
	err := d.sql.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v)
	return v, err
}

// now is the timestamp helper used across the package. Seconds, not
// milliseconds: every consumer is a human-facing "when did this last do
// something", and integer seconds keep the JSON small and the comparisons
// obvious.
func now() int64 { return time.Now().Unix() }

// GetSetting reads a settings row, returning def when absent.
func (d *DB) GetSetting(ctx context.Context, key, def string) (string, error) {
	var v string
	err := d.sql.QueryRowContext(ctx, `SELECT value FROM settings WHERE key = ?`, key).Scan(&v)
	if err == sql.ErrNoRows {
		return def, nil
	}
	if err != nil {
		return "", fmt.Errorf("store: get setting %s: %w", key, err)
	}
	return v, nil
}

// SetSetting writes a settings row.
func (d *DB) SetSetting(ctx context.Context, key, value string) error {
	_, err := d.sql.ExecContext(ctx,
		`INSERT INTO settings (key, value) VALUES (?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value)
	if err != nil {
		return fmt.Errorf("store: set setting %s: %w", key, err)
	}
	return nil
}

// HookToken returns the root secret that authenticates state reports,
// creating it on first use.
//
// Here rather than on the API server because the admin CLI needs the same
// value when it creates a session: without it the hook inside that session has
// nothing to authenticate with and every report is rejected, silently, because
// the hook script suppresses its own errors by design.
//
// 32 hex characters from crypto/rand. It travels in an Authorization header on
// loopback and is written into the user's agent config, so it wants to be
// unguessable but does not need to be long.
//
// Sealed at rest under the panel's secrets key when a box is given, because a
// token that authenticates writes to any session is exactly the kind of value
// a copied database must not hand over. A nil box keeps the historical
// plaintext row: a panel whose key cannot be opened still works, which is the
// same tolerance sealShareToken extends. Migration seals the *value* already
// there -- running sessions hold it in their environment, and generating a new
// one here would reject every report from every session started before this
// change, silently, which is the drift red line 3 is about.
func (d *DB) HookToken(ctx context.Context, box *secret.Box) (string, error) {
	if box != nil {
		enc, err := d.GetSetting(ctx, hookTokenSealedSetting, "")
		if err != nil {
			return "", err
		}
		if enc != "" {
			if raw, derr := base64.StdEncoding.DecodeString(enc); derr == nil {
				if out, uerr := box.Unseal(raw, hookTokenSealContext); uerr == nil {
					return string(out), nil
				}
			}
			// Sealed under a key that has since been replaced, or tampered
			// with. Fall through and mint a new token: the reports it rejects
			// until each session restarts are the cost of a rotated key, and
			// the fallback to the output heuristic is the documented one.
		}
	}
	legacy, err := d.GetSetting(ctx, hookTokenSetting, "")
	if err != nil {
		return "", err
	}
	if legacy != "" {
		if box != nil {
			if err := d.storeHookToken(ctx, box, legacy); err != nil {
				return "", err
			}
		}
		return legacy, nil
	}
	token := id.New() + id.New()
	if err := d.storeHookToken(ctx, box, token); err != nil {
		return "", err
	}
	return token, nil
}

// PeekHookToken reads the token without creating one.
//
// For `doctor`, which must not make a credential as a side effect of
// diagnosing -- the same rule CheckWritable follows with its rolled-back
// probe. Empty means none exists yet.
func (d *DB) PeekHookToken(ctx context.Context, box *secret.Box) (string, error) {
	if box != nil {
		enc, err := d.GetSetting(ctx, hookTokenSealedSetting, "")
		if err != nil {
			return "", err
		}
		if enc != "" {
			if raw, derr := base64.StdEncoding.DecodeString(enc); derr == nil {
				if out, uerr := box.Unseal(raw, hookTokenSealContext); uerr == nil {
					return string(out), nil
				}
			}
			return "", nil
		}
	}
	return d.GetSetting(ctx, hookTokenSetting, "")
}

const (
	hookTokenSetting       = "hook_token"
	hookTokenSealedSetting = "hook_token_sealed"
	// The seal is bound to a purpose, so a ciphertext moved to a row or key
	// meant for something else does not open there -- the same binding the
	// share tokens and page secrets carry.
	hookTokenSealContext = "hook-token"
)

// storeHookToken writes the token, sealed when a box is available, and removes
// the plaintext row it migrated from: keeping both would make the seal
// decorative.
func (d *DB) storeHookToken(ctx context.Context, box *secret.Box, token string) error {
	if box == nil {
		return d.SetSetting(ctx, hookTokenSetting, token)
	}
	sealed := base64.StdEncoding.EncodeToString(
		box.Seal([]byte(token), hookTokenSealContext))
	if err := d.SetSetting(ctx, hookTokenSealedSetting, sealed); err != nil {
		return err
	}
	_, err := d.sql.ExecContext(ctx, `DELETE FROM settings WHERE key = ?`, hookTokenSetting)
	if err != nil {
		return fmt.Errorf("store: remove plaintext hook token: %w", err)
	}
	return nil
}

// CheckWritable reports whether the database will actually accept a write.
//
// Opening a database and reading from it says nothing about writing to it. A
// panel whose disk has filled reads perfectly well: `doctor` reported every
// check ok and exited 0 against a database that could not take a single row,
// which is the failure the runbook sends people to `doctor` to find.
//
// Inside a transaction that is rolled back, so a diagnostic leaves nothing
// behind. The write still has to reach the write-ahead log to be rolled back,
// which is what makes it a real test rather than a lock acquisition.
func (d *DB) CheckWritable(ctx context.Context) error {
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin write check: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck // the rollback is the point
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO settings (key, value) VALUES ('doctor.write_check', ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		fmt.Sprint(now())); err != nil {
		return fmt.Errorf("store: write check: %w", err)
	}
	return nil
}
