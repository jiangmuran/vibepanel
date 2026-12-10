package store

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
)

// UsageStamp is what the last pass saw of one transcript file.
//
// Size and ModifiedAt together are the cursor: a file whose stat matches what
// is recorded here contributed everything it is going to, and the pass skips
// it without opening it. That gate is the whole of the incremental design —
// without it every pass would re-read all 2.16 GB, which on the machine this
// was written on is 3.09 seconds instead of 35 milliseconds.
type UsageStamp struct {
	Size       int64
	ModifiedAt int64
	// Tool is which agent's root this file was found under. Carried so that
	// the pass can sweep the transcripts of the roots it actually managed to
	// enumerate and leave the others alone; without it the only choice is to
	// forget everything the walk did not see, and a root that was momentarily
	// unreadable takes every rollup for that agent with it.
	Tool string
	// Reader is the version of the reader that wrote this file's rows. See
	// migration v28: a stamp that matches the file on disk but not the
	// current reader is a file that has to be read again.
	Reader int
	// Gone is a transcript no longer on disk whose rows are kept. See
	// migration 036.
	Gone bool
}

// UsageFile is one transcript's contribution, as it goes into the database.
type UsageFile struct {
	Path       string
	Tool       string
	Size       int64
	ModifiedAt int64
	Skipped    int
	Problem    string
	// Reader is the reader version these rows came from.
	Reader int
	Rows   []UsageRow
	// Keys are the requests these rows count, for the agents whose records
	// carry an id. Each is claimed for this file unless another file already
	// holds it; the caller has already left out the ones another file holds.
	Keys []int64
}

// UsageRow is one (day, agent session, model) bucket.
type UsageRow struct {
	Day        string
	Tool       string
	Session    string
	CWD        string
	Model      string
	Input      int64
	Output     int64
	CacheRead  int64
	CacheWrite int64
	Requests   int64
}

// UsageStamps returns every transcript the last pass recorded.
func (d *DB) UsageStamps(ctx context.Context) (map[string]UsageStamp, error) {
	rows, err := d.sql.QueryContext(ctx, `SELECT path, size, modified_at, tool, reader, gone FROM usage_files`)
	if err != nil {
		return nil, fmt.Errorf("store: list usage files: %w", err)
	}
	defer rows.Close() //nolint:errcheck // read-only

	out := map[string]UsageStamp{}
	for rows.Next() {
		var p string
		var s UsageStamp
		if err := rows.Scan(&p, &s.Size, &s.ModifiedAt, &s.Tool, &s.Reader, &s.Gone); err != nil {
			return nil, fmt.Errorf("store: scan usage file: %w", err)
		}
		out[p] = s
	}
	return out, rows.Err()
}

// ReplaceUsageFile writes one transcript's whole contribution, replacing
// whatever it contributed before.
//
// Delete-then-insert inside one transaction, which is what makes reading a
// file twice harmless. The alternative — upserting the rows that are there now
// — leaves behind any bucket that has since stopped existing, and buckets do
// stop existing: Claude Code rewrites a transcript when a session is resumed
// from a earlier point, and the branch that was abandoned goes with it.
func (d *DB) ReplaceUsageFile(ctx context.Context, f UsageFile) error {
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin usage write: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck // no-op after a commit

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO usage_files (path, tool, size, modified_at, scanned_at, skipped, problem, reader, gone)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
		ON CONFLICT(path) DO UPDATE SET
			tool        = excluded.tool,
			size        = excluded.size,
			modified_at = excluded.modified_at,
			scanned_at  = excluded.scanned_at,
			skipped     = excluded.skipped,
			problem     = excluded.problem,
			reader      = excluded.reader,
			gone        = 0`,
		f.Path, f.Tool, f.Size, f.ModifiedAt, now(), f.Skipped, f.Problem, f.Reader); err != nil {
		return fmt.Errorf("store: put usage file %s: %w", f.Path, err)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM usage_daily WHERE path = ?`, f.Path); err != nil {
		return fmt.Errorf("store: clear usage rows for %s: %w", f.Path, err)
	}
	stmt, err := tx.PrepareContext(ctx, `
		INSERT INTO usage_daily
			(path, day, tool, agent_session, cwd, model,
			 input, output, cache_read, cache_write, requests)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return fmt.Errorf("store: prepare usage insert: %w", err)
	}
	defer stmt.Close() //nolint:errcheck // closed by the transaction anyway
	for _, r := range f.Rows {
		if _, err := stmt.ExecContext(ctx, f.Path, r.Day, f.Tool, r.Session, r.CWD, r.Model,
			r.Input, r.Output, r.CacheRead, r.CacheWrite, r.Requests); err != nil {
			return fmt.Errorf("store: insert usage row for %s: %w", f.Path, err)
		}
	}
	// The requests this file counts, replaced like its rows. INSERT OR IGNORE
	// because the caller asked before reading which keys another file holds,
	// and nothing else writes in between -- one pass, one goroutine -- so an
	// ignored key here would be a request counted twice that the check
	// missed, not a race.
	if _, err := tx.ExecContext(ctx, `DELETE FROM usage_requests WHERE path = ?`, f.Path); err != nil {
		return fmt.Errorf("store: clear usage requests for %s: %w", f.Path, err)
	}
	if len(f.Keys) > 0 {
		kstmt, err := tx.PrepareContext(ctx, `INSERT OR IGNORE INTO usage_requests (key, path) VALUES (?, ?)`)
		if err != nil {
			return fmt.Errorf("store: prepare usage request insert: %w", err)
		}
		defer kstmt.Close() //nolint:errcheck // closed by the transaction anyway
		for _, k := range f.Keys {
			if _, err := kstmt.ExecContext(ctx, k, f.Path); err != nil {
				return fmt.Errorf("store: insert usage request for %s: %w", f.Path, err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit usage %s: %w", f.Path, err)
	}
	return nil
}

// UsageKeysHeldElsewhere returns which of keys another transcript than path
// already counts.
//
// Asked in chunks: SQLite caps the parameters of one statement, and a long
// session's transcript has tens of thousands of requests.
func (d *DB) UsageKeysHeldElsewhere(ctx context.Context, path string, keys []int64) (map[int64]bool, error) {
	held := map[int64]bool{}
	const chunk = 500
	for start := 0; start < len(keys); start += chunk {
		end := min(start+chunk, len(keys))
		part := keys[start:end]
		args := make([]any, 0, len(part)+1)
		args = append(args, path)
		for _, k := range part {
			args = append(args, k)
		}
		rows, err := d.sql.QueryContext(ctx,
			`SELECT key FROM usage_requests WHERE path <> ? AND key IN (?`+strings.Repeat(",?", len(part)-1)+`)`,
			args...)
		if err != nil {
			return nil, fmt.Errorf("store: usage requests held elsewhere: %w", err)
		}
		for rows.Next() {
			var k int64
			if err := rows.Scan(&k); err != nil {
				rows.Close() //nolint:errcheck,gosec // returning the scan error
				return nil, fmt.Errorf("store: scan usage request: %w", err)
			}
			held[k] = true
		}
		err = rows.Err()
		rows.Close() //nolint:errcheck,gosec // read-only
		if err != nil {
			return nil, err
		}
	}
	return held, nil
}

// RetireUsageFiles marks transcripts that are no longer on disk, keeping
// what they counted.
//
// They used to be deleted, on the reasoning that numbers nothing on disk backs
// up any more are an unfalsifiable claim. What that meant in practice: Claude
// Code deletes transcripts after thirty days by default, so the month view and
// the year heatmap emptied themselves a month at a time -- the oldest Claude
// day here was five weeks ago on a panel that had been counting since August
// -- and every workflow run older than that vanished from the totals. The
// rows were read from the transcript when it existed; that is the record.
//
// A retired file is not read again (there is nothing to read) and keeps the
// requests it holds, so a copy of one of them in another transcript stays
// uncounted. If a file at the same path appears again it is read as new.
func (d *DB) RetireUsageFiles(ctx context.Context, paths []string) error {
	if len(paths) == 0 {
		return nil
	}
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin usage retire: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck // no-op after a commit
	for _, p := range paths {
		if _, err := tx.ExecContext(ctx, `UPDATE usage_files SET gone = 1 WHERE path = ?`, p); err != nil {
			return fmt.Errorf("store: retire usage file %s: %w", p, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit usage retire: %w", err)
	}
	return nil
}

// UsageFilter narrows a query. Every field is optional; the zero value asks
// for everything.
type UsageFilter struct {
	// From and To are inclusive YYYY-MM-DD in the server's local zone, the
	// same form the rows are keyed by.
	From, To string
	Tool     string
	// CWDPrefix keeps only work done inside a directory. Compared with substr
	// rather than LIKE because a project path may legitimately contain % or _,
	// and a LIKE pattern built from user data is a filter that quietly matches
	// the wrong directories.
	CWDPrefix string
	// Exclude removes directories inside CWDPrefix that belong to somebody
	// else: the projects nested in the one asked for. Each is a directory in
	// the same form as CWDPrefix.
	//
	// Without it a project's own view and its row in the project table are
	// two different numbers. The table gives nested work to the innermost
	// project, so a parent's row leaves its child out, while a prefix filter
	// alone takes the child's spend too. Measured here: a project whose
	// filtered total was 176M, 77M of which the table put on the project
	// inside it. The sum of the per-project views was more than was spent.
	Exclude []string
	// NoCacheRead ranks by a total that leaves cache reads out, the panel's
	// setting of the same name (countCacheReadsKey in httpapi). It decides only the
	// order of the ranked queries; every row still carries all four columns.
	NoCacheRead bool
}

// orderTotal is the expression the ranked queries sort by: the same total
// the panel shows, so the biggest row by that total is first.
func (f UsageFilter) orderTotal() string {
	if f.NoCacheRead {
		return "SUM(input) + SUM(output) + SUM(cache_write)"
	}
	return "SUM(input) + SUM(output) + SUM(cache_read) + SUM(cache_write)"
}

func (f UsageFilter) where() (string, []any) {
	var clauses []string
	var args []any
	if f.From != "" {
		clauses = append(clauses, "day >= ?")
		args = append(args, f.From)
	}
	if f.To != "" {
		clauses = append(clauses, "day <= ?")
		args = append(args, f.To)
	}
	if f.Tool != "" {
		clauses = append(clauses, "tool = ?")
		args = append(args, f.Tool)
	}
	if f.CWDPrefix != "" {
		p := strings.TrimSuffix(f.CWDPrefix, "/")
		under := p + "/"
		// length(?) rather than Go's len(): substr() counts characters and Go
		// counts bytes, so any non-ASCII character in the path asked for more
		// characters than the prefix has and the comparison was false for
		// every row *below* the directory. A project under /home/me/项目
		// reported the root's own spend and nothing else -- a confident zero
		// on a wall, from a filter that looked right in ASCII tests.
		clauses = append(clauses, "(cwd = ? OR substr(cwd, 1, length(?)) = ?)")
		args = append(args, p, under, under)
	}
	for _, x := range f.Exclude {
		x = strings.TrimSuffix(x, "/")
		clauses = append(clauses, "NOT (cwd = ? OR substr(cwd, 1, length(?)) = ?)")
		args = append(args, x, x+"/", x+"/")
	}
	if len(clauses) == 0 {
		return "", nil
	}
	return " WHERE " + strings.Join(clauses, " AND "), args
}

// UsageTotals is one row of any grouped usage query.
type UsageTotals struct {
	Input      int64 `json:"input"`
	Output     int64 `json:"output"`
	CacheRead  int64 `json:"cacheRead"`
	CacheWrite int64 `json:"cacheWrite"`
	Requests   int64 `json:"requests"`
}

// Total is every token the rows were billed for, cache included.
func (u UsageTotals) Total() int64 { return u.Input + u.Output + u.CacheRead + u.CacheWrite }

// Counted is the total the panel shows: Total, or Total without cache reads
// when the panel is set not to count them. A cache read is the same context
// read again on every turn, so on a long conversation it is nearly all of
// Total; some people want the figure to mean only what was not served from
// the cache.
func (u UsageTotals) Counted(cacheRead bool) int64 {
	if cacheRead {
		return u.Total()
	}
	return u.Input + u.Output + u.CacheWrite
}

// UsageDay is one calendar day's spend.
type UsageDay struct {
	Day string `json:"day"`
	UsageTotals
}

// UsageAgentSession is one agent session's spend, across every day it ran.
type UsageAgentSession struct {
	// Session is the *agent's* id, from its own transcript. It is not a
	// vibepanel session id and there is no mapping between them; see
	// internal/usage.
	Session   string `json:"session"`
	Tool      string `json:"tool"`
	CWD       string `json:"cwd"`
	Models    string `json:"models"`
	FirstDay  string `json:"firstDay"`
	LastDay   string `json:"lastDay"`
	DaysCount int    `json:"days"`
	UsageTotals
}

// UsageByDay returns a row per day that has any usage, oldest first.
func (d *DB) UsageByDay(ctx context.Context, f UsageFilter) ([]UsageDay, error) {
	where, args := f.where()
	rows, err := d.sql.QueryContext(ctx, `
		SELECT day,
		       SUM(input), SUM(output), SUM(cache_read), SUM(cache_write), SUM(requests)
		FROM usage_daily`+where+`
		GROUP BY day ORDER BY day`, args...)
	if err != nil {
		return nil, fmt.Errorf("store: usage by day: %w", err)
	}
	defer rows.Close() //nolint:errcheck // read-only

	out := []UsageDay{}
	for rows.Next() {
		var u UsageDay
		if err := rows.Scan(&u.Day, &u.Input, &u.Output, &u.CacheRead, &u.CacheWrite,
			&u.Requests); err != nil {
			return nil, fmt.Errorf("store: scan usage day: %w", err)
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

// UsageModelDay keeps the model on each daily bucket so the chart never has
// to invent daily shares from whole-window model totals.
type UsageModelDay struct {
	Day   string `json:"day"`
	Model string `json:"model"`
	UsageTotals
}

func (d *DB) UsageByDayModel(ctx context.Context, f UsageFilter) ([]UsageModelDay, error) {
	where, args := f.where()
	rows, err := d.sql.QueryContext(ctx, `
		SELECT day, model,
		       SUM(input), SUM(output), SUM(cache_read), SUM(cache_write), SUM(requests)
		FROM usage_daily`+where+`
		GROUP BY day, model ORDER BY day, model`, args...)
	if err != nil {
		return nil, fmt.Errorf("store: usage by day and model: %w", err)
	}
	defer rows.Close() //nolint:errcheck // read-only

	out := []UsageModelDay{}
	for rows.Next() {
		var u UsageModelDay
		if err := rows.Scan(&u.Day, &u.Model, &u.Input, &u.Output, &u.CacheRead, &u.CacheWrite,
			&u.Requests); err != nil {
			return nil, fmt.Errorf("store: scan usage model day: %w", err)
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

// UsageByMonth returns a row per calendar month, oldest first.
//
// substr rather than strftime, because `day` is a bucket label and not a date.
// It was written as a *local* calendar day by the reader; strftime is a date
// parse, and a parse can fail — SQLite answers NULL for anything it does not
// recognise, so a single unexpected value would appear as a month called
// "null" sitting in the middle of the chart rather than as itself. Slicing
// seven characters cannot fail and cannot reinterpret the zone.
func (d *DB) UsageByMonth(ctx context.Context, f UsageFilter) ([]UsageDay, error) {
	where, args := f.where()
	rows, err := d.sql.QueryContext(ctx, `
		SELECT substr(day, 1, 7) AS month,
		       SUM(input), SUM(output), SUM(cache_read), SUM(cache_write), SUM(requests)
		FROM usage_daily`+where+`
		GROUP BY month ORDER BY month`, args...)
	if err != nil {
		return nil, fmt.Errorf("store: usage by month: %w", err)
	}
	defer rows.Close() //nolint:errcheck // read-only

	out := []UsageDay{}
	for rows.Next() {
		var u UsageDay
		if err := rows.Scan(&u.Day, &u.Input, &u.Output, &u.CacheRead, &u.CacheWrite,
			&u.Requests); err != nil {
			return nil, fmt.Errorf("store: scan usage month: %w", err)
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

// UsageBySession returns a row per agent session, biggest first.
//
// Capped, because a year of history is thousands of sessions and the panel
// asks this question to answer "what did the expensive ones cost". The caller
// is told how many there were in total so it can say the list is partial
// rather than implying it is all of them -- the same reasoning as the file
// browser's truncation.
func (d *DB) UsageBySession(ctx context.Context, f UsageFilter, limit int) ([]UsageAgentSession, int, error) {
	where, args := f.where()
	var total int
	if err := d.sql.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM (SELECT 1 FROM usage_daily`+where+
			` GROUP BY tool, agent_session)`, args...).Scan(&total); err != nil {
		return nil, 0, fmt.Errorf("store: count usage sessions: %w", err)
	}

	q := `
		SELECT agent_session, tool,
		       cwd,
		       group_concat(DISTINCT model),
		       MIN(day), MAX(day), COUNT(DISTINCT day),
		       SUM(input), SUM(output), SUM(cache_read), SUM(cache_write), SUM(requests)
		FROM usage_daily` + where + `
		GROUP BY tool, agent_session
		ORDER BY ` + f.orderTotal() + ` DESC
		LIMIT ?`
	rows, err := d.sql.QueryContext(ctx, q, append(append([]any{}, args...), limit)...)
	if err != nil {
		return nil, 0, fmt.Errorf("store: usage by session: %w", err)
	}
	defer rows.Close() //nolint:errcheck // read-only

	out := []UsageAgentSession{}
	for rows.Next() {
		var s UsageAgentSession
		var models sql.NullString
		if err := rows.Scan(&s.Session, &s.Tool, &s.CWD, &models, &s.FirstDay, &s.LastDay,
			&s.DaysCount, &s.Input, &s.Output, &s.CacheRead, &s.CacheWrite,
			&s.Requests); err != nil {
			return nil, 0, fmt.Errorf("store: scan usage session: %w", err)
		}
		s.Models = models.String
		out = append(out, s)
	}
	return out, total, rows.Err()
}

// UsageDirectory is one working directory's spend.
type UsageDirectory struct {
	CWD string `json:"cwd"`
	UsageTotals
}

// UsageByDirectory lists the working directories that have any usage, biggest
// first.
//
// Returned as directories rather than as projects because the two are not the
// same set, and the difference is the interesting part: an agent run in a
// directory the panel has never been told about still spent money, and folding
// it into "no project" in SQL would hide where it went. The caller matches
// these against the projects it knows and keeps the rest.
func (d *DB) UsageByDirectory(ctx context.Context, f UsageFilter) ([]UsageDirectory, error) {
	where, args := f.where()
	rows, err := d.sql.QueryContext(ctx, `
		SELECT cwd, SUM(input), SUM(output), SUM(cache_read), SUM(cache_write), SUM(requests)
		FROM usage_daily`+where+`
		GROUP BY cwd
		ORDER BY `+f.orderTotal()+` DESC`, args...)
	if err != nil {
		return nil, fmt.Errorf("store: usage directories: %w", err)
	}
	defer rows.Close() //nolint:errcheck // read-only

	out := []UsageDirectory{}
	for rows.Next() {
		var u UsageDirectory
		if err := rows.Scan(&u.CWD, &u.Input, &u.Output, &u.CacheRead, &u.CacheWrite,
			&u.Requests); err != nil {
			return nil, fmt.Errorf("store: scan usage directory: %w", err)
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

// UsageModel is one model's spend.
type UsageModel struct {
	Model string `json:"model"`
	UsageTotals
}

// UsageByModel returns a row per model, biggest first.
//
// The column has been there since the rows were first written and nothing read
// it across the whole table until a board asked "which model is doing the
// work". A model name is the vendor's — claude-opus-4, gpt-5-codex — so unlike
// a cwd it names nothing of the user's, which is why a share link may carry it.
func (d *DB) UsageByModel(ctx context.Context, f UsageFilter) ([]UsageModel, error) {
	where, args := f.where()
	rows, err := d.sql.QueryContext(ctx, `
		SELECT model, SUM(input), SUM(output), SUM(cache_read), SUM(cache_write), SUM(requests)
		FROM usage_daily`+where+`
		GROUP BY model
		ORDER BY `+f.orderTotal()+` DESC`, args...)
	if err != nil {
		return nil, fmt.Errorf("store: usage by model: %w", err)
	}
	defer rows.Close() //nolint:errcheck // read-only

	out := []UsageModel{}
	for rows.Next() {
		var m UsageModel
		if err := rows.Scan(&m.Model, &m.Input, &m.Output, &m.CacheRead, &m.CacheWrite,
			&m.Requests); err != nil {
			return nil, fmt.Errorf("store: scan usage model: %w", err)
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// UsageToolTotals is what one agent contributed, and what could not be read
// while working it out.
type UsageToolTotals struct {
	Tool string `json:"tool"`
	UsageTotals
	// Files and Skipped come from usage_files rather than from the rows, so
	// that a tool whose transcripts were all unreadable reports as read-and-
	// empty rather than as absent.
	Files    int    `json:"files"`
	Skipped  int    `json:"skipped"`
	Problems int    `json:"problems"`
	Problem  string `json:"problem"`
}

// UsageByTool returns a row per agent, whether or not it spent anything.
func (d *DB) UsageByTool(ctx context.Context, f UsageFilter) (map[string]UsageToolTotals, error) {
	out := map[string]UsageToolTotals{}

	where, args := f.where()
	rows, err := d.sql.QueryContext(ctx, `
		SELECT tool, SUM(input), SUM(output), SUM(cache_read), SUM(cache_write), SUM(requests)
		FROM usage_daily`+where+`
		GROUP BY tool`, args...)
	if err != nil {
		return nil, fmt.Errorf("store: usage by tool: %w", err)
	}
	defer rows.Close() //nolint:errcheck // read-only
	for rows.Next() {
		var t UsageToolTotals
		if err := rows.Scan(&t.Tool, &t.Input, &t.Output, &t.CacheRead, &t.CacheWrite,
			&t.Requests); err != nil {
			return nil, fmt.Errorf("store: scan usage tool: %w", err)
		}
		out[t.Tool] = t
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// The file side is not filtered by day: "how many transcripts did the last
	// pass read" is a fact about the pass, not about the range on screen, and
	// scoping it to the range would report zero files for a range with no
	// traffic in it.
	fileRows, err := d.sql.QueryContext(ctx, `
		SELECT tool, COUNT(*), SUM(skipped), SUM(CASE WHEN problem <> '' THEN 1 ELSE 0 END),
		       COALESCE(MAX(problem), '')
		FROM usage_files WHERE gone = 0 GROUP BY tool`)
	if err != nil {
		return nil, fmt.Errorf("store: usage file stats: %w", err)
	}
	defer fileRows.Close() //nolint:errcheck // read-only
	for fileRows.Next() {
		var tool, problem string
		var files, skipped, problems int
		if err := fileRows.Scan(&tool, &files, &skipped, &problems, &problem); err != nil {
			return nil, fmt.Errorf("store: scan usage file stats: %w", err)
		}
		t := out[tool]
		t.Tool = tool
		t.Files, t.Skipped, t.Problems, t.Problem = files, skipped, problems, problem
		out[tool] = t
	}
	return out, fileRows.Err()
}

// ForgetEveryUsageFile drops the whole scan cursor, so the next pass re-reads
// every transcript.
//
// Except the retired ones: a transcript that is gone cannot be read again, so
// forgetting it would delete what it counted with nothing to rebuild it from.
// Its days keep the zone they were read in.
//
// Used when the time zone changes, and only then. The day a record belongs to
// is decided at ingest and written into usage_daily.day as a string; every
// query afterwards is a string comparison. So a new zone does not re-label
// history -- it has to be read again.
//
// usage_daily is not deleted here. It cascades: its `path` references
// usage_files with ON DELETE CASCADE, so removing the cursor removes the rows
// that were derived from it, in one statement and one transaction. Deleting
// both by hand would be two statements that can disagree, and the half-done
// state is a panel reporting zero usage forever.
func (d *DB) ForgetEveryUsageFile(ctx context.Context) (int64, error) {
	res, err := d.sql.ExecContext(ctx, `DELETE FROM usage_files WHERE gone = 0`)
	if err != nil {
		return 0, fmt.Errorf("store: forget usage files: %w", err)
	}
	return res.RowsAffected()
}
