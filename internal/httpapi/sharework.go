package httpapi

import (
	"context"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/jiangmuran/vibepanel/internal/git"
	"github.com/jiangmuran/vibepanel/internal/pages"
	"github.com/jiangmuran/vibepanel/internal/session"
	"github.com/jiangmuran/vibepanel/internal/store"
)

// The two sections that answer "how did today go" and "what came out of it".
//
// The *structs* they fill live in share.go, deliberately, because red line 8 is
// that the redaction is one list in one file and a reviewer should be able to
// read it top to bottom. What is here is the arithmetic and the cost control,
// which is long enough to have buried that list.
//
// Both are subject to the same two rules as everything else on this surface:
//
//   - **A page can only subtract.** These sections are computed when the
//     page's manifest asks for them and not otherwise, and every option chooses
//     among precomputed answers rather than carrying a parameter into a query.
//     The one number a manifest does carry -- a day range -- is bounded by
//     pages.MaxDays when it is published and again here.
//
//   - **Nothing here may make the poll slow.** The event log is two indexed
//     queries over a table of at most a month. The repository half never runs
//     a process at all on this goroutine: it reads whatever internal/git's warm
//     cache has, and says how old it is. See internal/git/warm.go.

// shareFlowDays is the window the day-bucketed flow series covers when the
// manifest does not say.
//
// Fourteen, which is two weeks of columns on a tile -- long enough that a
// weekend is visible in the shape and short enough that each column is still
// wide enough to see. A page may ask for more; pages.MaxDays bounds it.
const shareFlowDays = 14

// shareFlowBucketSeconds is how finely "today" is cut: one hour.
//
// Twenty-four columns is the shape of a working day, which is the question
// somebody standing at a wall in the afternoon is asking. Anything finer is
// noise at that distance and anything coarser is four columns.
const shareFlowBucketSeconds = 3600

// shareRepoDaysDefault is the repository window when the manifest does not say.
const shareRepoDaysDefault = 14

// maxRepoProjects bounds how many working trees one dashboard reads.
//
// Every one is a `git log` and a `git status` behind the warm cache -- so the
// bound is not on the poll, which runs nothing, but on how many background
// refreshes a single link can keep alive. A dozen is the same number the git
// tab's session list uses, and a panel with more projects than that shows the
// twelve it read and says the list was cut.
const maxRepoProjects = 12

// shareFlowCacheFor is how long one reading of the event rollups is reused.
//
// The same arithmetic the spend cache carries, one section over: a wall polls
// every two seconds and never stops, and the flow section is three queries --
// two counts and a series -- walking up to EventRetentionDays of
// session_events per ask, with no index that reaches the scope filter. Fifteen
// seconds is invisible on a chart whose bucket is an hour or a day.
const shareFlowCacheFor = 15 * time.Second

// shareFlowCacheMax bounds the scopes held, on the same terms as the spend
// cache's cap: scopes are owner-created, and over the cap the map is dropped
// whole rather than evicted cleverly.
const shareFlowCacheMax = 32

type cachedFlow struct {
	at   time.Time
	flow shareFlow
}

func archivedEventIDs(allProjects []store.Project, allSessions []store.Session) (projIDs, sessIDs []string, projSet, sessSet map[string]bool) {
	projSet = map[string]bool{}
	for _, p := range allProjects {
		if p.ArchivedAt != nil {
			projSet[p.ID] = true
			projIDs = append(projIDs, p.ID)
		}
	}
	sort.Strings(projIDs)
	sessSet = map[string]bool{}
	for _, row := range allSessions {
		if row.ArchivedAt != nil && !projSet[row.ProjectID] {
			sessSet[row.ID] = true
			sessIDs = append(sessIDs, row.ID)
		}
	}
	sort.Strings(sessIDs)
	return projIDs, sessIDs, projSet, sessSet
}

func subFlowTotals(into *shareFlowTotals, sub store.EventBucket) {
	into.Started = max(0, into.Started-sub.Started)
	into.Waited = max(0, into.Waited-sub.Waited)
	into.Finished = max(0, into.Finished-sub.Finished)
	into.WaitSeconds = max(0, into.WaitSeconds-sub.WaitSeconds)
	into.WaitEnded = max(0, into.WaitEnded-sub.WaitEnded)
}

// shareFlowFor buckets the session-event log for one link.
func (s *Server) shareFlowFor(ctx context.Context, scope scopeOf, needs pages.Needs,
	allProjects []store.Project, allSessions []store.Session,
	now time.Time, dayStart int64) shareFlow {
	es := store.EventScope{ProjectID: scope.projectID, SessionID: scope.sessionID}
	// A scope that names a row which is gone must show nothing rather than
	// everything. The empty filter is "the whole panel", which is exactly the
	// failure scopeOf exists to prevent, so it is checked here as well as
	// there. `missing` as well as the empty ids, and this is the one place on
	// the surface where the two come apart. The log deliberately outlives the
	// rows it names -- deleting a project must not rewrite an afternoon
	// somebody has already read -- so a scoped link whose project has been
	// deleted still has matching rows in this table, where it has no matching
	// sessions anywhere else. A dashboard that went on drawing them would be a
	// link somebody sent about one project quietly outliving that project.
	if scope.kind != store.ShareWhole &&
		(scope.missing || (es.ProjectID == "" && es.SessionID == "")) {
		return shareFlow{Every: shareFlowBucketSeconds, Buckets: []shareFlowBucket{}}
	}

	days := daysOr(needs.FlowDays, shareFlowDays)
	byHour := needs.FlowHours
	archProjs, archSess, _, _ := archivedEventIDs(allProjects, allSessions)

	// Keyed by scope and window, before the per-link renaming: the ids here
	// are the panel's own, and a cache on the far side of the renaming would
	// be keyed by a credential.
	key := es.ProjectID + "|" + es.SessionID + "|" +
		strconv.Itoa(days) + "|" + strconv.FormatBool(byHour)
	if scope.kind == store.ShareWhole && (len(archProjs) > 0 || len(archSess) > 0) {
		key += "|" + strings.Join(archProjs, ",") + "|" + strings.Join(archSess, ",")
	}
	s.flowMu.Lock()
	hit, ok := s.flowCache[key]
	s.flowMu.Unlock()
	if ok && time.Since(hit.at) < shareFlowCacheFor {
		return hit.flow
	}

	out := shareFlow{WindowDays: days, Buckets: []shareFlowBucket{}}

	if today, err := s.DB.CountSessionEvents(ctx, dayStart, es); err == nil {
		out.Today = flowTotals(today)
	} else {
		// Empty rather than fatal, the same way the checklist counts are: a
		// section that cannot be read leaves a gap and the rest of the screen
		// is still true.
		s.Log.Debug("share flow today", "err", err)
	}
	windowStart := startOfLocalDay(now.AddDate(0, 0, -(days - 1)))
	if window, err := s.DB.CountSessionEvents(ctx, windowStart, es); err == nil {
		out.Window = flowTotals(window)
	} else {
		s.Log.Debug("share flow window", "err", err)
	}

	var subScopes []store.EventScope
	if scope.kind == store.ShareWhole {
		for _, pid := range archProjs {
			subScopes = append(subScopes, store.EventScope{ProjectID: pid})
		}
		for _, sid := range archSess {
			subScopes = append(subScopes, store.EventScope{SessionID: sid})
		}
		for _, sub := range subScopes {
			if subToday, err := s.DB.CountSessionEvents(ctx, dayStart, sub); err == nil {
				subFlowTotals(&out.Today, subToday)
			}
			if subWin, err := s.DB.CountSessionEvents(ctx, windowStart, sub); err == nil {
				subFlowTotals(&out.Window, subWin)
			}
		}
	}

	since, bucket := windowStart, 24*3600
	if byHour {
		since, bucket = dayStart, shareFlowBucketSeconds
	}
	out.Every, out.Since = bucket, since
	// Up to the end of the current bucket, not to now: a chart whose last
	// column is three minutes wide reads as a collapse in activity every hour,
	// on the hour.
	until := since + int64(bucket)*(((now.Unix()-since)/int64(bucket))+1)
	rows, err := s.DB.SessionEventSeries(ctx, since, until, bucket, es)
	if err != nil {
		s.Log.Debug("share flow series", "err", err)
		s.putFlow(key, out)
		return out
	}
	for _, sub := range subScopes {
		if subRows, serr := s.DB.SessionEventSeries(ctx, since, until, bucket, sub); serr == nil {
			for i := 0; i < len(rows) && i < len(subRows); i++ {
				rows[i].Started = max(0, rows[i].Started-subRows[i].Started)
				rows[i].Waited = max(0, rows[i].Waited-subRows[i].Waited)
				rows[i].Finished = max(0, rows[i].Finished-subRows[i].Finished)
				rows[i].WaitSeconds = max(0, rows[i].WaitSeconds-subRows[i].WaitSeconds)
				rows[i].WaitEnded = max(0, rows[i].WaitEnded-subRows[i].WaitEnded)
			}
		}
	}
	for _, r := range rows {
		out.Buckets = append(out.Buckets, bucketOfFlow(r.At, flowTotals(r)))
	}
	s.putFlow(key, out)
	return out
}

// putFlow records a reading. Called with the result in hand, success or not:
// a failure cached for fifteen seconds is a gap for fifteen seconds, and
// caching only successes would make a database blip the one thing that runs
// the queries at full rate.
func (s *Server) putFlow(key string, flow shareFlow) {
	s.flowMu.Lock()
	defer s.flowMu.Unlock()
	if s.flowCache == nil || len(s.flowCache) >= shareFlowCacheMax {
		s.flowCache = map[string]cachedFlow{}
	}
	s.flowCache[key] = cachedFlow{at: time.Now(), flow: flow}
}

func flowTotals(b store.EventBucket) shareFlowTotals {
	return shareFlowTotals{
		Started: b.Started, Waited: b.Waited, Finished: b.Finished,
		WaitSeconds: b.WaitSeconds, WaitEnded: b.WaitEnded,
	}
}

// shareFeedFor is the last few transitions, renamed for this link.
//
// The window is the same day the counts are on rather than "the last N events",
// so a feed on a quiet morning is short instead of showing yesterday evening as
// though it had just happened.
func (s *Server) shareFeedFor(ctx context.Context, sessions []store.Session,
	allProjects []store.Project, allSessions []store.Session, secret []byte,
	named bool, scope scopeOf, dayStart int64) shareFeed {
	out := shareFeed{Entries: []shareFeedEntry{}}
	es := store.EventScope{ProjectID: scope.projectID, SessionID: scope.sessionID}
	// `missing` as well as the empty ids, and this is the one place on the
	// surface where the two come apart. The log deliberately outlives the rows
	// it names -- deleting a project must not rewrite an afternoon somebody has
	// already read -- so a scoped link whose project has been deleted still has
	// matching rows in this table, where it has no matching sessions anywhere
	// else. A dashboard that went on drawing them would be a link somebody sent
	// about one project quietly outliving that project.
	if scope.kind != store.ShareWhole &&
		(scope.missing || (es.ProjectID == "" && es.SessionID == "")) {
		return out
	}
	archProjs, archSess, archProjSet, archSessSet := archivedEventIDs(allProjects, allSessions)
	rows, err := s.DB.RecentSessionEvents(ctx, dayStart, store.MaxEventFeed, es)
	if err != nil {
		s.Log.Debug("share feed", "err", err)
		return out
	}
	if scope.kind == store.ShareWhole && (len(archProjSet) > 0 || len(archSessSet) > 0) {
		filtered := make([]store.SessionEvent, 0, len(rows))
		for _, ev := range rows {
			if archProjSet[ev.ProjectID] || archSessSet[ev.SessionID] {
				continue
			}
			filtered = append(filtered, ev)
		}
		if len(rows) == store.MaxEventFeed && len(filtered) < store.MaxEventFeed {
			if more, qerr := s.recentUnarchivedEvents(ctx, dayStart, store.MaxEventFeed, archProjs, archSess); qerr == nil {
				filtered = more
			}
		}
		rows = filtered
	}
	title := map[string]string{}
	if named {
		for _, row := range sessions {
			title[row.ID] = row.Title
		}
	}
	for _, ev := range rows {
		entry := shareFeedEntry{
			At:        ev.At,
			SessionID: shareID(secret, ev.SessionID),
			ProjectID: shareID(secret, ev.ProjectID),
			From:      ev.From, To: ev.To, ForSeconds: ev.ForSeconds,
		}
		// A session that has since been deleted has no title to look up, and
		// that is the ordinary case rather than a failure: the log outlives the
		// row on purpose so that deleting a session does not rewrite an
		// afternoon somebody has already read.
		entry.Name = title[ev.SessionID]
		out.Entries = append(out.Entries, entry)
	}
	return out
}

// shareRepoFor reads what the working trees produced, without running anything.
//
// Every figure comes from internal/git's warm cache: the poll takes what is
// there, a refresh happens on a goroutine of its own at most once per
// repository per ninety seconds, and the age of the answer is on the wire so
// the screen can say it. A wall polls every two seconds forever, so the version
// of this that calls ReadActivity directly is not a slower feature, it is a
// panel forking a process a second per project.
//
// Uncommitted work is invisible to all of this: an agent that has been editing
// for an hour without committing produces zero here, and the dirty count beside
// it is the only hint. That is said in docs/api.md rather than on the screen --
// a wall is not the place to explain its own measurement.
func (s *Server) shareRepoWork(ctx context.Context, projects []store.Project, secret []byte,
	named bool, needs pages.Needs, scope scopeOf, dayStart int64) shareRepo {
	days := daysOr(needs.RepoDays, shareRepoDaysDefault)
	out := shareRepo{
		AgeSeconds: -1, WindowDays: days,
		Days: []shareRepoDay{}, ByProject: []shareRepoProject{},
	}
	today := s.today(ctx)
	byDay := map[string]*shareRepoDay{}
	if needs.RepoDays > 0 {
		// The frame is built before anything is read, so a day nothing happened
		// on is a zero column rather than a missing one. A series drawn only
		// from the days with commits in them has no weekends in it.
		start := s.nowIn(ctx).AddDate(0, 0, -(days - 1))
		for i := 0; i < days; i++ {
			label := dayShift(s.loc(ctx), start, i)
			out.Days = append(out.Days, shareRepoDay{Label: label})
		}
		for i := range out.Days {
			byDay[out.Days[i].Label] = &out.Days[i]
		}
	}

	oldest := int64(-1)
	for _, p := range projects {
		if p.Ephemeral || !scope.coversProject(p.ID) || p.Path == "" {
			continue
		}
		if out.Projects >= maxRepoProjects {
			break
		}
		out.Projects++
		snap, ready, age := s.Git.Repo(p.Path, days, s.loc(ctx))
		if !ready {
			// Nothing read yet for this project. Counted in Projects so the
			// widget can say how many it is still waiting on, and left out of
			// everything else -- a zero here would be indistinguishable from a
			// morning with no commits in it.
			continue
		}
		out.Readable = true
		if age >= 0 && (oldest < 0 || age > oldest) {
			oldest = age
		}
		item := shareRepoProject{ID: shareID(secret, p.ID), Repo: snap.Repo}
		if named {
			item.Name = p.Name
		}
		if !snap.Repo {
			// A project directory that is not a checkout contributes nothing
			// and says so, which has to look deliberate rather than broken.
			out.ByProject = append(out.ByProject, item)
			continue
		}
		out.Repos++
		item.Ahead, item.Behind = snap.Status.Ahead, snap.Status.Behind
		item.Dirty = snap.Status.Staged + snap.Status.Unstaged +
			snap.Status.Untracked + snap.Status.Conflicted
		for _, d := range snap.Activity.Days {
			t := shareRepoTotals{
				Commits: d.Commits, Added: d.Insertions, Removed: d.Deletions, Files: d.Files,
			}
			addRepo(&item.Window, t)
			addRepo(&out.Window, t)
			if d.Day == today {
				addRepo(&item.Today, t)
				addRepo(&out.Today, t)
			}
			if row, ok := byDay[d.Day]; ok {
				row.add(t)
			}
		}
		out.ByProject = append(out.ByProject, item)
	}
	if oldest >= 0 {
		out.AgeSeconds = oldest
	}
	if needs.RepoPRs {
		prs := s.sharePRsFor(projects, named, scope, dayStart)
		out.PRs = &prs
	}
	return out
}

func addRepo(into *shareRepoTotals, add shareRepoTotals) {
	into.Commits += add.Commits
	into.Added += add.Added
	into.Removed += add.Removed
	into.Files += add.Files
}

// sharePRsFor is the pull-request rollup, for the one shape of link that may
// have it.
//
// Four conditions, all of them decisions somebody signed in made, and none of
// them a default:
//
//   - the page's manifest asks for pull requests, so nothing is fetched for a
//     page that does not draw them;
//   - the link is scoped to one project, because a whole-panel link has no
//     single repository and a session-scoped one would be disclosing which
//     project a session belongs to;
//   - the link is in `names` mode, because reaching github.com for a repository
//     is the same disclosure ScopeRepoOwner is gated on -- a counts-mode link
//     must not cause an outbound request naming the customer;
//   - a token is in the panel's environment, which is not something a settings
//     page can put there.
//
// And behind all four, internal/git/warm.go: at most one request per repository
// per GitHubTTL, on a goroutine of its own, shared by every viewer, and stopped
// entirely when nobody is looking.
func (s *Server) sharePRsFor(projects []store.Project, named bool, scope scopeOf,
	dayStart int64) shareRepoPRs {
	out := shareRepoPRs{AgeSeconds: -1}
	if !named || scope.kind != store.ShareProject || scope.missing || scope.cwd == "" {
		return out
	}
	token := git.Token()
	if token == "" {
		return out
	}
	// The remote through the *warm* cache, never Cache.Read. Read runs status,
	// log and remote on this goroutine, so the version of this line that used it
	// was three processes per poll for a repository name -- and one of the three
	// was the log with subjects and author names in its format string, which is
	// the disclosure red line 8 refuses at both detail settings. Remote.GitHub()
	// is still the one place allowed to decide what a remote string means.
	remote, haveRemote := s.Git.Remote(scope.cwd)
	if !haveRemote || !remote.GitHub() {
		return out
	}
	client := s.GitHub
	client.Token = token
	sum, ready, age := s.Git.PRs(client, remote.Owner, remote.Name, dayStart)
	if !ready {
		return out
	}
	// Restated field by field rather than embedded, exactly like shareMachine:
	// a field added to git.PRSummary must not become a field on a wall.
	out = shareRepoPRs{
		Readable: true, AgeSeconds: age,
		Open: sum.Open, Draft: sum.Draft,
		Green: sum.Green, Red: sum.Red, Pending: sum.Pending,
		Approved: sum.Approved, ChangesRequested: sum.ChangesRequested,
		MergedToday: sum.MergedToday, MergedPartial: sum.MergedPartial,
	}
	_ = projects
	return out
}

// daysOr is a manifest's day range, or the section's default when it named
// none, cut to pages.MaxDays.
//
// Cut again here although the manifest was checked when it was published: a
// stored version is decoded leniently (pages.DecodeStored), and a bound that
// only holds for rows written by this build is not a bound on what the query
// below it is handed.
func daysOr(days, fallback int) int {
	if days <= 0 {
		days = fallback
	}
	return min(days, pages.MaxDays)
}

func (s *Server) recentUnarchivedEvents(ctx context.Context, since int64, limit int, archProjs, archSess []string) ([]store.SessionEvent, error) {
	query := `SELECT at, session_id, project_id, from_state, to_state, for_seconds FROM session_events WHERE at >= ?`
	args := []any{since}
	if len(archProjs) > 0 {
		query += ` AND project_id NOT IN (?` + strings.Repeat(",?", len(archProjs)-1) + `)`
		for _, p := range archProjs {
			args = append(args, p)
		}
	}
	if len(archSess) > 0 {
		query += ` AND session_id NOT IN (?` + strings.Repeat(",?", len(archSess)-1) + `)`
		for _, sid := range archSess {
			args = append(args, sid)
		}
	}
	query += ` ORDER BY at DESC, rowid DESC LIMIT ?`
	args = append(args, limit)
	qrows, err := s.DB.SQL().QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer qrows.Close()
	var out []store.SessionEvent
	for qrows.Next() {
		var ev store.SessionEvent
		var from, to string
		if err := qrows.Scan(&ev.At, &ev.SessionID, &ev.ProjectID, &from, &to, &ev.ForSeconds); err != nil {
			return nil, err
		}
		ev.From, ev.To = session.State(from), session.State(to)
		out = append(out, ev)
	}
	return out, qrows.Err()
}
