package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/jiangmuran/vibepanel/internal/session"
)

// TitleSource records whether a session's title tracks the application or was
// chosen by the user.
type TitleSource string

const (
	// TitleAuto follows #{pane_title}, which the application sets via OSC 0/2.
	TitleAuto TitleSource = "auto"
	// TitleManual means the user renamed the tab; automatic updates must stop.
	TitleManual TitleSource = "manual"
)

// Session is one coding task backed by one tmux session.
type Session struct {
	ID             string         `json:"id"`
	ProjectID      string         `json:"projectId"`
	TmuxName       string         `json:"tmuxName"`
	Title          string         `json:"title"`
	TitleSource    TitleSource    `json:"titleSource"`
	State          session.State  `json:"state"`
	StateSource    session.Source `json:"stateSource"`
	StateChangedAt int64          `json:"stateChangedAt"`
	Pinned         bool           `json:"pinned"`
	SortIndex      *int           `json:"sortIndex"`
	CWD            string         `json:"cwd"`
	Command        string         `json:"command"`
	Cols           int            `json:"cols"`
	Rows           int            `json:"rows"`

	// LaunchCommand is the argv this session was created with, and it is the
	// only thing here that can be run again.
	//
	// Command above is #{pane_current_command}, rewritten by the poller every
	// couple of seconds with the name of whatever is running now. "node" is
	// what an agent looks like through it, "bash" is what a shell somebody
	// typed in looks like, and neither is something to exec. Written once, at
	// creation, and never touched afterwards.
	LaunchCommand []string `json:"launchCommand"`

	// LaunchRecorded distinguishes "created with no command" from "created
	// before the panel recorded commands at all".
	//
	// Both are an empty LaunchCommand and they mean opposite things: the first
	// is a login shell and restoring it is exact, the second is a session the
	// panel cannot honestly claim to be able to rebuild. Rows that predate
	// migration v9 are the second, and the restore dialog has to say so rather
	// than quietly starting a shell under an agent's name.
	LaunchRecorded bool `json:"launchRecorded"`

	// What the session says about itself (docs/cli.md, `vibepanel me`): a
	// one-line summary, a progress figure (0-100, -1 for none) and a few
	// labels. Written only by the session's own credential and the owner;
	// shown in the sidebar and on the chat card, so each is bounded as a
	// title is.
	Summary  string   `json:"summary"`
	Progress int      `json:"progress"`
	Labels   []string `json:"labels"`

	// LaunchProfileID is the profile this session was started with, empty for
	// one started without a profile.
	//
	// The id rather than the resolved variables, because a restore needs the
	// environment as well as the argv and copying the variables here would put
	// every key in a second table, once per session, where nothing redacts
	// them. The cost is that a profile deleted afterwards leaves this pointing
	// at nothing -- which is a fact the restore dialog can state, and a copy
	// would have hidden by restoring an endpoint the user has since removed.
	LaunchProfileID string `json:"launchProfileId"`

	// ClaudeAccountID is the Claude account the session was started under,
	// empty for the default ~/.claude.
	//
	// Copied from the profile at creation rather than looked up again the way
	// the profile's environment is. The environment is an endpoint and a key,
	// and following an edit to it is what people mean; an account is whose
	// subscription and whose organisation a conversation is sent to, and a
	// restore that followed a profile edited in the meantime would bring
	// somebody's work conversation back under their personal login.
	ClaudeAccountID string `json:"claudeAccountId"`

	// RestoreOnBoot means: when the tmux session is found missing at startup,
	// bring this one back without asking.
	//
	// Off by default and deliberately opt-in per session. A panel that silently
	// launched two dozen agents on every boot would be a worse failure than the
	// one restore exists to fix.
	RestoreOnBoot bool `json:"restoreOnBoot"`

	// RestoredAt is when this session was last rebuilt from a database row,
	// zero if never.
	//
	// The process behind a restored session is new — the agent's conversation
	// did not survive the reboot and nothing can bring it back. The pane gets a
	// banner saying so, but a banner scrolls off; this is what lets the UI keep
	// saying it after it has.
	RestoredAt int64 `json:"restoredAt"`

	// ScrollbackAt is when the archived scrollback for this session was
	// captured, zero if there is none. Joined in rather than stored here; see
	// session_scrollback.
	ScrollbackAt int64 `json:"scrollbackAt"`
	// Not sent. It changes at most once a second per session, and the state
	// snapshot is broadcast to every viewer whenever it differs from the last
	// one — so a single session producing output made every tick a broadcast,
	// which is the thing that comparison exists to prevent. Measured with six
	// sessions printing: ten ticks out of ten, 85 KiB/min per viewer, and at
	// two dozen sessions around 20 MB an hour on a phone.
	//
	// Nothing read it. It was declared in wire.ts and used nowhere, and the
	// ordering it drives is applied in SQL, so the array arrives already in
	// the right order. A display of "last active" should carry a value chosen
	// for display — bucketed, so it changes when the words would.
	LastOutputAt int64 `json:"-"`

	// Exited means the pane's process is gone and tmux is showing its last
	// screen. Orthogonal to State: the task may have been finished, abandoned
	// or killed, and only the exit status hints at which.
	Exited bool `json:"exited"`
	// ExitStatus is the wait status, meaningful only while Exited.
	//
	// ExitStatusVanished is the one value that is not a wait status: it marks a
	// session whose tmux session disappeared, where nothing was around to
	// observe how it ended.
	ExitStatus int `json:"exitStatus"`

	CreatedAt  int64  `json:"createdAt"`
	ArchivedAt *int64 `json:"archivedAt"`

	// Scratch marks a terminal in the strip under the main pane.
	//
	// These are ordinary sessions rather than their own kind of thing, so they
	// get attaching, replay, state detection and naming without a parallel
	// implementation of each. What makes one is this flag and its project --
	// it used to be a parent session, and the strip changed under you every
	// time you switched agents inside one project.
	Scratch bool `json:"scratch"`
}

// CreateSession inserts a session row. The tmux session itself is created by
// the caller; this only records it.
func (d *DB) CreateSession(ctx context.Context, s Session) (Session, error) {
	if s.Cols <= 0 {
		s.Cols = 120
	}
	if s.Rows <= 0 {
		s.Rows = 32
	}
	if s.State == "" {
		s.State = session.StateWorking
	}
	if s.StateSource == "" {
		s.StateSource = session.SourceHeuristic
	}
	if s.TitleSource == "" {
		s.TitleSource = TitleAuto
	}
	s.CreatedAt = now()
	s.StateChangedAt = s.CreatedAt

	// Always recorded from here on, including the empty argv. A caller that
	// creates a session at all knows what it asked for, so "not recorded" is
	// reserved for rows written before this column existed — and a restore
	// that cannot tell the two apart has to guess at a shell for a session
	// that was running an agent.
	s.LaunchCommand = emptyIfNil(s.LaunchCommand)
	s.Labels = emptyIfNil(s.Labels)
	// Match the column DEFAULT (-1 = no progress reported), which the INSERT
	// below omits. Returning the Go zero value (0) made the frontend render a
	// 0% progress bar on freshly created sessions before the next state push.
	s.Progress = -1
	launch, err := json.Marshal(s.LaunchCommand)
	if err != nil {
		return Session{}, fmt.Errorf("store: encode launch command: %w", err)
	}
	s.LaunchRecorded = true

	_, err = d.sql.ExecContext(ctx, `
		INSERT INTO sessions
			(id, project_id, tmux_name, title, title_source, state, state_source,
			 state_changed_at, cwd, command, cols, rows, created_at, scratch,
			 launch_command, launch_profile_id, claude_account_id)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		s.ID, s.ProjectID, s.TmuxName, s.Title, s.TitleSource, s.State, s.StateSource,
		s.StateChangedAt, s.CWD, s.Command, s.Cols, s.Rows, s.CreatedAt, s.Scratch,
		string(launch), s.LaunchProfileID, s.ClaudeAccountID)
	if err != nil {
		return Session{}, fmt.Errorf("store: insert session: %w", err)
	}
	return s, nil
}

// emptyIfNil keeps a nil argv from marshalling as `null`.
//
// json.Marshal([]string(nil)) is "null", which reads back as nil and is
// indistinguishable from the column never having been written. The whole point
// of launch_command is telling those two apart.
func emptyIfNil(v []string) []string {
	if v == nil {
		return []string{}
	}
	return v
}

// sessionColumns is qualified because every read joins the scrollback archive.
//
// The join is a primary-key lookup per row and buys the one fact the restore UI
// cannot do without: whether there is anything to put back, and how old it is.
// The blob itself is deliberately not in this list — see ScrollbackAt.
const sessionColumns = `s.id, s.project_id, s.tmux_name, s.title, s.title_source, s.state,
	s.state_source, s.state_changed_at, s.pinned, s.sort_index, s.cwd, s.command, s.cols,
	s.rows, s.last_output_at, s.created_at, s.archived_at, s.scratch, s.exited,
	s.exit_status, s.launch_command, s.launch_profile_id, s.claude_account_id, s.restore_on_boot,
	s.restored_at, s.summary, s.progress, s.labels,
	COALESCE(sb.captured_at, 0)`

// sessionFrom is the FROM clause every session read shares.
const sessionFrom = `FROM sessions s LEFT JOIN session_scrollback sb ON sb.session_id = s.id`

func scanSession(sc interface{ Scan(...any) error }) (Session, error) {
	var s Session
	var sortIdx sql.NullInt64
	var archived sql.NullInt64
	var launch, labels string
	err := sc.Scan(&s.ID, &s.ProjectID, &s.TmuxName, &s.Title, &s.TitleSource,
		&s.State, &s.StateSource, &s.StateChangedAt, &s.Pinned, &sortIdx,
		&s.CWD, &s.Command, &s.Cols, &s.Rows, &s.LastOutputAt, &s.CreatedAt, &archived,
		&s.Scratch, &s.Exited, &s.ExitStatus, &launch, &s.LaunchProfileID, &s.ClaudeAccountID,
		&s.RestoreOnBoot,
		&s.RestoredAt, &s.Summary, &s.Progress, &labels, &s.ScrollbackAt)
	if err != nil {
		return Session{}, err
	}
	s.Labels = []string{}
	if labels != "" {
		_ = json.Unmarshal([]byte(labels), &s.Labels)
		if s.Labels == nil {
			s.Labels = []string{}
		}
	}
	if sortIdx.Valid {
		v := int(sortIdx.Int64)
		s.SortIndex = &v
	}
	if archived.Valid {
		s.ArchivedAt = &archived.Int64
	}
	// A row written before v9 has '' here, which is not JSON and must not be
	// reported as an empty argv: an empty argv is a login shell, and a session
	// that was running an agent restarted as a shell under the agent's name is
	// exactly the silent wrongness restore exists to avoid. Anything that fails
	// to parse is treated the same way — unrecorded — rather than surfaced as
	// an error that would take the whole sidebar down with it.
	if launch != "" {
		var argv []string
		if json.Unmarshal([]byte(launch), &argv) == nil {
			s.LaunchCommand = emptyIfNil(argv)
			s.LaunchRecorded = true
		}
	}
	if s.LaunchCommand == nil {
		s.LaunchCommand = []string{}
	}
	return s, nil
}

// ListScratchSessions returns a project's scratch terminals, oldest first.
//
// Ordered by creation rather than by state: these are tabs in a strip, and a
// tab strip that reorders itself while you are using it is hostile.
//
// By project, not by session. The strip holds the shells somebody keeps a
// build and a `git log` in, and those belong to the repository rather than to
// whichever agent happens to be selected above them.
func (d *DB) ListScratchSessions(ctx context.Context, projectID string) ([]Session, error) {
	rows, err := d.sql.QueryContext(ctx, fmt.Sprintf(`
		SELECT %s %s
		WHERE s.project_id = ? AND s.scratch = 1
		ORDER BY s.sort_index ASC, s.created_at ASC`, sessionColumns, sessionFrom), projectID)
	if err != nil {
		return nil, fmt.Errorf("store: list scratch sessions: %w", err)
	}
	defer rows.Close()
	var out []Session
	for rows.Next() {
		s, err := scanSession(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan scratch session: %w", err)
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// quietBucket is how coarsely "how long since this printed" is ranked.
//
// The sidebar is read by a person, so its order may only change when the
// answer a person would give changes. "Which of these printed most recently"
// is not such an answer when both of them are printing: the panel stamps
// last_output_at at most once a second per session (see the pump's debounce),
// each session on its own phase, so two agents both producing output take it
// in turns to hold the newer second.
//
// That was the whole of the reported defect. Two Claude Code sessions in one
// project, both working, both printing: identical state, no manual position,
// so the tie fell to last_output_at DESC and the pair swapped places roughly
// once a second, forever. Reproduced in TestABusySessionDoesNotOvertakeItsNeighbour
// as `ab ba ab ba` across ten seconds with nothing else changing. The poller
// then broadcasts, because the *array order* differs even though no field
// does, so every viewer redraws the sidebar into the new order.
//
// A minute is the grain because it is the grain of the answer: two sessions
// that both printed within the last minute are equally alive and should hold
// still, while one silent for an hour belongs below one that printed a moment
// ago. Measured against the clock rather than against each other -- an
// absolute bucket (last_output_at / 60) would still let the pair separate for
// up to a second whenever a wall-clock minute rolled over between their two
// stamps; a bucket counted back from now puts everything that printed
// recently in bucket zero, and two sessions that are both printing are always
// both in it.
const quietBucket = 60

// ListSessions returns every session in display order.
//
// Order: pinned first, then by state urgency (waiting before working before
// done), then manual position, then how long it has been quiet, then age. The
// state ranking is expressed as a CASE rather than a join so it cannot
// disagree with session.State.SortWeight — the test asserts the two match.
func (d *DB) ListSessions(ctx context.Context) ([]Session, error) {
	return d.listSessions(ctx, "", nil)
}

// ListVisibleSessions is ListSessions without the sessions of archived
// projects: what anything showing sessions to a person reads. The processes
// are still running; archiving a project hides it, nothing more.
func (d *DB) ListVisibleSessions(ctx context.Context) ([]Session, error) {
	return d.listSessions(ctx,
		"WHERE NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = s.project_id AND p.archived_at IS NOT NULL)", nil)
}

// SessionHidden reports whether a session's project is archived. For the
// paths that reach one session by id rather than through a list.
func (d *DB) SessionHidden(ctx context.Context, sessionID string) (bool, error) {
	var n int
	err := d.sql.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM sessions s JOIN projects p ON p.id = s.project_id
		WHERE s.id = ? AND p.archived_at IS NOT NULL`, sessionID).Scan(&n)
	if err != nil {
		return false, fmt.Errorf("store: session hidden: %w", err)
	}
	return n > 0, nil
}

// ListProjectSessions returns the sessions of one project in display order.
func (d *DB) ListProjectSessions(ctx context.Context, projectID string) ([]Session, error) {
	return d.listSessions(ctx, "WHERE s.project_id = ?", []any{projectID})
}

func (d *DB) listSessions(ctx context.Context, where string, args []any) ([]Session, error) {
	q := fmt.Sprintf(`
		SELECT %s %s
		%s
		ORDER BY s.pinned DESC,
		         CASE s.state WHEN 'waiting' THEN 0 WHEN 'working' THEN 1 WHEN 'done' THEN 2 ELSE 3 END,
		         CASE WHEN s.sort_index IS NULL THEN 1 ELSE 0 END,
		         s.sort_index ASC,
		         (? - s.last_output_at) / %d ASC,
		         s.created_at DESC`, sessionColumns, sessionFrom, where, quietBucket)

	// Bound rather than computed in SQL, so a test can hold the clock still and
	// so there is one definition of "now" for the whole statement.
	args = append(append([]any(nil), args...), now())

	rows, err := d.sql.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("store: list sessions: %w", err)
	}
	defer rows.Close()

	var out []Session
	for rows.Next() {
		s, err := scanSession(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan session: %w", err)
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// GetSession returns one session by id.
func (d *DB) GetSession(ctx context.Context, id string) (Session, error) {
	row := d.sql.QueryRowContext(ctx,
		fmt.Sprintf(`SELECT %s %s WHERE s.id = ?`, sessionColumns, sessionFrom), id)
	s, err := scanSession(row)
	if err == sql.ErrNoRows {
		return Session{}, ErrNotFound
	}
	if err != nil {
		return Session{}, fmt.Errorf("store: get session: %w", err)
	}
	return s, nil
}

// SetSessionState records a new state along with what decided it.
//
// A change is only written when the state actually differs, so that
// state_changed_at means "when it last changed" rather than "when it was last
// polled" — the sidebar shows that timestamp to the user.
func (d *DB) SetSessionState(ctx context.Context, id string, st session.State, src session.Source) error {
	if !st.Valid() {
		return fmt.Errorf("store: invalid state %q", st)
	}
	// One transaction: a session whose new state is recorded while its
	// project's ordering is not has nothing that would ever notice the
	// difference.
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: set session state: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	// A session changing state is the project being active.
	//
	// Projects are ordered by last_active_at and the column was written in
	// exactly one place: creating a session. So "most active first" meant "most
	// recently given a new session first" — a project whose agents had been
	// working all day sat below one where a session was created in the morning
	// and never touched again. The consequence that matters is the ordering
	// nobody would think to question: a project that has a session waiting for
	// a human does not come to the top, which is the one thing this list is for.
	//
	// State changes rather than output, and only real changes. The hook path
	// reports on every event an agent fires, most of them repeating the state
	// already stored; touching the project on each of those was a write per
	// hook and moved a project to the top for a session that had done nothing
	// new. Written first, and as a write rather than a read of the old state,
	// so the transaction takes the write lock at its first statement: a read
	// that later upgrades is the SQLITE_BUSY_SNAPSHOT busy_timeout does not
	// wait out.
	if _, err := tx.ExecContext(ctx, `
		UPDATE projects SET last_active_at = ?
		WHERE id = (SELECT project_id FROM sessions WHERE id = ? AND state != ?)`, now(), id, st); err != nil {
		return fmt.Errorf("store: touch project for session state: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE sessions
		SET state = ?,
		    state_source = ?,
		    state_changed_at = CASE WHEN state != ? THEN ? ELSE state_changed_at END
		WHERE id = ?`, st, src, st, now(), id); err != nil {
		return fmt.Errorf("store: set session state: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: set session state: %w", err)
	}
	return nil
}

// SetSessionTitle renames a session and records where the name came from.
//
// An automatic update is ignored once the user has renamed the tab by hand:
// having a title you chose silently replaced by whatever the shell last set is
// exactly the behaviour this project exists to fix.
func (d *DB) SetSessionTitle(ctx context.Context, id, title string, src TitleSource) error {
	// Both sources are bounded. The automatic one is whatever the pane put in
	// its title, which is whatever an agent printed; the manual one is a text
	// field, and a field with no maximum is one somebody eventually pastes a
	// file into.
	title = session.TruncateTitle(title)
	if src == TitleAuto {
		_, err := d.sql.ExecContext(ctx,
			`UPDATE sessions SET title = ? WHERE id = ? AND title_source = 'auto'`, title, id)
		if err != nil {
			return fmt.Errorf("store: auto-title session: %w", err)
		}
		return nil
	}
	return d.exec1(ctx, `UPDATE sessions SET title = ?, title_source = ? WHERE id = ?`, title, src, id)
}

// SetSessionPinned pins a session to the top of its project.
func (d *DB) SetSessionPinned(ctx context.Context, id string, pinned bool) error {
	return d.exec1(ctx, `UPDATE sessions SET pinned = ? WHERE id = ?`, pinned, id)
}

// SetSessionSortIndex sets a manual position, or clears it with nil.
func (d *DB) SetSessionSortIndex(ctx context.Context, id string, idx *int) error {
	if idx == nil {
		return d.exec1(ctx, `UPDATE sessions SET sort_index = NULL WHERE id = ?`, id)
	}
	return d.exec1(ctx, `UPDATE sessions SET sort_index = ? WHERE id = ?`, *idx, id)
}

// ErrCannotMove is MoveSession asked for a move the sidebar never offers: a
// temporary session out of its workspace, anything into a temporary
// workspace or an archived project, or a terminal from the strip.
var ErrCannotMove = errors.New("store: that session cannot be moved there")

// MoveSession puts a session under another project: the sidebar's drag of a
// row from one project's group into another's.
//
// The process is not touched -- its directory, its environment and its tmux
// session stay what they were. VIBEPANEL_PROJECT_ID in that environment goes
// stale, which is acceptable only because nothing reads it (hooks.SessionEnv
// says so); if something ever starts reading it, this is where it breaks.
//
// One statement, so the checks and the write cannot be separated by a
// concurrent archive or sweep. Refused, rather than quietly allowed:
//
//   - out of a temporary workspace: the workspace with no session left in it
//     is what the sweep deletes, directory and all, while the moved agent is
//     still running inside that directory;
//   - into a temporary workspace: that one would then outlive its own sweep
//     with a project's agent in it, and the temporary group draws it as one;
//   - into an archived project: the row disappears on drop, and from the
//     person's side that reads as the session being lost;
//   - a scratch terminal: those live in the strip under the main pane and
//     belong to the repository they were opened in.
//
// The manual position is cleared: it was a position among the old project's
// sessions and means nothing among the new one's.
//
// Moving a session to the project it is already in is not an error and
// changes nothing.
func (d *DB) MoveSession(ctx context.Context, id, projectID string) error {
	res, err := d.sql.ExecContext(ctx, `
		UPDATE sessions SET project_id = ?, sort_index = NULL
		WHERE id = ? AND scratch = 0 AND project_id <> ?
		  AND NOT EXISTS (SELECT 1 FROM projects f WHERE f.id = sessions.project_id AND f.ephemeral = 1)
		  AND EXISTS (SELECT 1 FROM projects t WHERE t.id = ? AND t.ephemeral = 0 AND t.archived_at IS NULL)`,
		projectID, id, projectID, projectID)
	if err != nil {
		return fmt.Errorf("store: move session: %w", err)
	}
	if n, _ := res.RowsAffected(); n > 0 {
		return nil
	}
	// Nothing moved; say why. Read after the fact, so under a race this can
	// name the wrong reason, but never report a move that did not happen.
	s, err := d.GetSession(ctx, id)
	if err != nil {
		return err
	}
	if _, err := d.GetProject(ctx, projectID); err != nil {
		return err
	}
	if s.ProjectID == projectID && !s.Scratch {
		return nil
	}
	return ErrCannotMove
}

// SetSessionSize records the grid size agreed with the controlling viewer.
func (d *DB) SetSessionSize(ctx context.Context, id string, cols, rows int) error {
	if cols <= 0 || rows <= 0 {
		return fmt.Errorf("store: invalid size %dx%d", cols, rows)
	}
	return d.exec1(ctx, `UPDATE sessions SET cols = ?, rows = ? WHERE id = ?`, cols, rows, id)
}

// UpdateSessionRuntime records what tmux currently reports for a session.
//
// Deliberately does not touch last_output_at. That column means "when this
// session last produced output", and a poller that stamps it every tick makes
// it mean "when we last looked" — which breaks the sidebar's activity ordering
// and defeats any attempt to detect that a session has gone quiet.
func (d *DB) UpdateSessionRuntime(ctx context.Context, id, cwd, command string) error {
	_, err := d.sql.ExecContext(ctx,
		`UPDATE sessions SET cwd = ?, command = ? WHERE id = ?`, cwd, command, id)
	if err != nil {
		return fmt.Errorf("store: update session runtime: %w", err)
	}
	return nil
}

// ExitStatusVanished marks a session whose tmux session is simply gone.
//
// A real wait status is never negative, so this cannot collide with one. It is
// distinct from exiting cleanly because it is not the same fact: a clean exit
// was watched happening, this one was noticed afterwards.
const ExitStatusVanished = -1

// SetSessionExit records whether a session's process is still there.
//
// Written by the poller from #{pane_dead}, and cleared again on respawn, so a
// session restarted from the panel stops claiming to be dead without waiting
// for the next tick.
func (d *DB) SetSessionExit(ctx context.Context, id string, exited bool, status int) error {
	_, err := d.sql.ExecContext(ctx,
		`UPDATE sessions SET exited = ?, exit_status = ? WHERE id = ?`, exited, status, id)
	if err != nil {
		return fmt.Errorf("store: set session exit: %w", err)
	}
	return nil
}

// TouchSessionOutput records that a session produced output at the given time.
//
// Called from the PTY pump's signal path, not from the poller: only the pump
// knows when bytes actually arrived.
func (d *DB) TouchSessionOutput(ctx context.Context, id string, at int64) error {
	_, err := d.sql.ExecContext(ctx,
		`UPDATE sessions SET last_output_at = ? WHERE id = ?`, at, id)
	if err != nil {
		return fmt.Errorf("store: touch session output: %w", err)
	}
	return nil
}

// SetSessionRestoreOnBoot decides whether a startup that finds this session's
// tmux session missing should rebuild it without asking.
func (d *DB) SetSessionRestoreOnBoot(ctx context.Context, id string, on bool) error {
	return d.exec1(ctx, `UPDATE sessions SET restore_on_boot = ? WHERE id = ?`, on, id)
}

// MarkSessionRestored records that a session was rebuilt from its row.
//
// Kept rather than cleared on the next restart: it is a fact about the pane
// somebody is looking at — the scrollback above the banner belongs to a process
// that no longer exists — and it stays true until the session is killed.
func (d *DB) MarkSessionRestored(ctx context.Context, id string, at int64) error {
	return d.exec1(ctx, `UPDATE sessions SET restored_at = ? WHERE id = ?`, at, id)
}

// DeleteSession removes a session row.
func (d *DB) DeleteSession(ctx context.Context, id string) error {
	return d.exec1(ctx, `DELETE FROM sessions WHERE id = ?`, id)
}

// Session info limits: a summary is read on a phone under a title, labels
// are chips beside it.
const (
	MaxSessionSummary = 120
	MaxSessionLabels  = 5
	MaxSessionLabel   = 24
)

// SetSessionInfo writes what a session says about itself. A nil slice
// leaves that field as it is; an empty one clears it. Progress below zero
// clears it.
func (d *DB) SetSessionInfo(ctx context.Context, id string, summary *string, progress *int, labels []string) error {
	sets, args := []string{}, []any{}
	if summary != nil {
		sets = append(sets, "summary = ?")
		args = append(args, session.TruncateTitle(*summary))
	}
	if progress != nil {
		p := *progress
		if p < 0 {
			p = -1
		}
		if p > 100 {
			p = 100
		}
		sets = append(sets, "progress = ?")
		args = append(args, p)
	}
	if labels != nil {
		raw, _ := json.Marshal(labels)
		sets = append(sets, "labels = ?")
		args = append(args, string(raw))
	}
	if len(sets) == 0 {
		return nil
	}
	args = append(args, id)
	res, err := d.sql.ExecContext(ctx, `UPDATE sessions SET `+strings.Join(sets, ", ")+` WHERE id = ?`, args...)
	if err != nil {
		return fmt.Errorf("store: set session info: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}
