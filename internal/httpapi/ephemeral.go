package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/jiangmuran/vibepanel/internal/id"
	"github.com/jiangmuran/vibepanel/internal/store"
)

// Ephemeral workspaces (issue #57): a directory the panel made, an agent
// started in it through the ordinary session routes, and nothing a person
// has to remember to clean up. To the person it is a temporary *session* --
// the sidebar draws its sessions under one fixed group and never the
// workspace as a project. Ending the last session ends the workspace
// (markEnded) but deletes nothing: the directory is kept for the set hours
// (a day by default) and then removed by the sweep, and until then the
// sidebar shows it with three ways out -- start an agent in it again, keep
// it as a project, or delete it now. The workspace is a project with a flag rather than a new kind
// of thing -- sessions, notes, the chat bridge and the terminal all work on
// it unchanged -- and the flag's whole job is what differs: the sidebar
// groups these apart, the idle rule and the reorder game leave them alone,
// and the destroy route is the one flow in the panel that deletes a
// directory on purpose.
//
// The root lives outside the data dir (config.Validate refuses otherwise)
// for the reason the viewer's write refusal exists: the live database and
// secrets.key are under the data dir, and a workspace there would be one
// whose files nobody could save.

func (s *Server) registerEphemeralRoutes(r chi.Router) {
	r.Post("/ephemeral", s.handleCreateEphemeral)
	r.Delete("/ephemeral/{id}", s.handleDestroyEphemeral)
	r.Post("/ephemeral/{id}/keep", s.handleKeepEphemeral)
}

// handleCreateEphemeral makes a workspace and its project row. Starting the
// agent in it is the caller's ordinary POST /api/sessions with the returned
// project id: session creation is one path in this panel (a third copy of it
// is the alternative), and an ephemeral session is not a different kind of
// session.
func (s *Server) handleCreateEphemeral(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Title string `json:"title"`
	}
	if !decode(w, r, &req) {
		return
	}
	ctx := r.Context()
	// Where the storage setting puts temporary sessions (storage.go), made
	// on first use.
	root, err := s.ensureRoot(ctx, "temp", 0o755)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "cannot create the temporary-session directory "+root+": "+err.Error())
		return
	}
	pid := id.New()
	// Readable, because a shell puts its directory in the pane title and the
	// pane title becomes the session's name: "vp-474009d20780faaa" was the
	// first thing a temporary shell was called. When it was made, then enough
	// of the id to tell two apart within a minute; the full id when that is
	// not enough.
	dir := filepath.Join(root, time.Now().Format("0102-1504")+"-"+pid[:6])
	err = os.Mkdir(dir, 0o755)
	if errors.Is(err, os.ErrExist) {
		dir = filepath.Join(root, pid)
		err = os.Mkdir(dir, 0o755)
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "cannot create the workspace: "+err.Error())
		return
	}
	name := strings.TrimSpace(req.Title)
	if name == "" {
		name = ephemeralDefaultName(time.Now().Unix())
	}
	p, err := s.DB.CreateEphemeralProject(ctx, pid, name, dir)
	if err != nil {
		// The directory is the panel's own; a row that did not land takes it
		// back rather than littering the root.
		_ = os.Remove(dir)
		s.writeStoreErr(w, err)
		return
	}
	if u, ok := currentUserFrom(r); ok {
		s.audit(ctx, "ephemeral.created", u.Username, s.clientIP(r), p.Name)
	}
	s.notifyState()
	writeJSON(w, http.StatusCreated, p)
}

// errEphemeralOutsideRoot says a flagged row's directory is not under the
// ephemeral root, so it is not ours to remove.
var errEphemeralOutsideRoot = errors.New("outside the ephemeral root")

// codeEphemeralOutsideRoot is the refusal's code, for the screen's words.
const codeEphemeralOutsideRoot = "ephemeral_outside_root"

// keepOutsideRoot turns a temporary workspace the panel may not delete into
// an ordinary project. That happens when the root it was made in stops being
// the panel's: the marker removed by hand, or --ephemeral-root changed. The
// refusal is right, and on its own it was a dead end -- a row the sweep
// tried and logged every hour, a delete that answered 409, and a sidebar
// counting down to a deletion that would never come. As a project it says
// what it is: a directory somebody has to deal with. Nothing is deleted.
func (s *Server) keepOutsideRoot(ctx context.Context, p store.Project, who, ip string) {
	if err := s.DB.KeepEphemeralProject(ctx, p.ID, ""); err != nil {
		if ctx.Err() == nil {
			s.Log.Warn("keep workspace outside the root", "project", p.ID, "err", err)
		}
		return
	}
	s.audit(ctx, "ephemeral.kept", who, ip, p.Name+": its directory is outside the panel's temporary locations, kept as a project")
}

// disposeEphemeral is what throwing away means: its sessions are ended the
// way every end works, then the row goes, then the directory -- only a
// directory under the ephemeral root that no other project points at -- and
// one audit line says all of it. The route, the last-session rule and the
// sweeps all come here, so there is one meaning of it.
//
// Under ephemeralMu, and from a fresh read of the row: keep, a session being
// started in the workspace and another dispose all take the same lock, so
// "still a temporary workspace" is true when the directory goes rather than
// when some caller looked. (The first version deleted the directory and then
// found, at the row, that a keep had landed meanwhile: a kept project with
// no directory.) The row is deleted *before* the directory for the same
// reason -- the conditional delete is the claim.
func (s *Server) disposeEphemeral(ctx context.Context, projectID, who, ip, reason string) error {
	s.ephemeralMu.Lock()
	defer s.ephemeralMu.Unlock()
	return s.disposeEphemeralLocked(ctx, projectID, who, ip, reason)
}

// ownedTempRoot says whether dir (symlinks resolved) is a directory the panel
// makes temporary workspaces in: the configured default, or one it took over
// and marked.
func (s *Server) ownedTempRoot(dir string) bool {
	if def := resolveDeepest(s.Cfg.EphemeralRoot()); def != "" && def == dir {
		return true
	}
	return hasMarker(dir)
}

// errNotEphemeral says the row is not (or no longer) a temporary workspace.
var errNotEphemeral = errors.New("not an ephemeral workspace")

func (s *Server) disposeEphemeralLocked(ctx context.Context, projectID, who, ip, reason string) error {
	p, err := s.DB.GetProject(ctx, projectID)
	if err != nil {
		return err
	}
	if !p.Ephemeral {
		return errNotEphemeral
	}
	// Decided before anything is ended: a refusal should leave the workspace
	// exactly as it was.
	//
	// The root is the directory's own parent, because the panel makes every
	// workspace directly in the root it used, and the root can be moved in
	// the settings since (storage.go): one made before the move is still
	// under the old root. That parent must be a root the panel owns -- the
	// configured default, or a directory carrying the panel's marker, which
	// only a directory it took over empty has -- so a row whose path is
	// anything else, a project somebody owns among them, is refused.
	dir, derr := filepath.EvalSymlinks(p.Path)
	removeDir := false
	switch {
	case derr != nil && !os.IsNotExist(derr):
		return derr
	case derr == nil && (!s.ownedTempRoot(filepath.Dir(dir)) || (s.Cfg.DataDir != "" && pathsOverlap(dir, s.Cfg.DataDir))):
		return errEphemeralOutsideRoot
	case derr == nil:
		removeDir = true
	}
	var shared []store.Project
	if removeDir {
		shared, err = s.DB.ProjectsSharingPath(ctx, p.ID, p.Path)
		if err != nil {
			return err
		}
		if dir != p.Path {
			more, err := s.DB.ProjectsSharingPath(ctx, p.ID, dir)
			if err != nil {
				return err
			}
			shared = append(shared, more...)
		}
		// ProjectsSharingPath compares SQL strings only; a project registered
		// through a symlink pointing at, inside or around this workspace would
		// miss both queries above and lose its files to os.RemoveAll(dir).
		all, err := s.DB.ListAllProjects(ctx)
		if err != nil {
			return err
		}
		seen := map[string]bool{p.ID: true}
		for _, sp := range shared {
			seen[sp.ID] = true
		}
		for _, other := range all {
			if seen[other.ID] || other.Path == "" {
				continue
			}
			if pathsOverlap(other.Path, dir) || pathsOverlap(other.Path, p.Path) {
				shared = append(shared, other)
				seen[other.ID] = true
			}
		}
	}

	sessions, err := s.DB.ListProjectSessions(ctx, p.ID)
	if err != nil {
		return err
	}
	for _, sess := range sessions {
		if err := s.tearDownSession(ctx, sess.ID, sess.TmuxName); err != nil {
			return fmt.Errorf("kill %s: %w", sess.TmuxName, err)
		}
	}
	if err := s.DB.DeleteEphemeralProject(ctx, p.ID); err != nil {
		return err
	}
	detail := p.Name + " (" + p.Path + "), " + strconv.Itoa(len(sessions)) + " session(s)"
	switch {
	case len(shared) > 0:
		// Somebody added this directory (or one around or inside it) as a
		// project of their own: it is theirs too, and stays.
		detail += ", directory kept: also project " + shared[0].Name
	case removeDir:
		if err := os.RemoveAll(dir); err != nil {
			s.audit(ctx, "ephemeral.destroyed", who, ip, detail+", directory not removed: "+err.Error())
			return err
		}
	}
	if reason != "" {
		detail += ", " + reason
	}
	s.audit(ctx, "ephemeral.destroyed", who, ip, detail)
	return nil
}

// ephemeralDefaultName is what a workspace is called until a session in it
// has a title: when it was made, which is enough to tell two apart and is
// not a name anybody has to undo ("ephemeral" x5 was the alternative, and
// nobody should have to rename a thing they never named). Comparable from
// CreatedAt alone, so "still default" is a test rather than a flag.
func ephemeralDefaultName(createdAt int64) string {
	return time.Unix(createdAt, 0).Format("01-02 15:04")
}

// nameWorkspaceFromSession gives a throwaway workspace its first session's
// title, once one arrives -- the agent names the task, the workspace follows
// it, and only while the name is still the default, so a person's rename (or
// a title given at creation) is never stomped.
func (s *Server) nameWorkspaceFromSession(ctx context.Context, projectID, title string) {
	if title == "" {
		return
	}
	p, err := s.DB.GetProject(ctx, projectID)
	if err != nil || !p.Ephemeral || p.Name != ephemeralDefaultName(p.CreatedAt) {
		return
	}
	if err := s.DB.RenameProject(ctx, p.ID, title); err != nil {
		s.Log.Debug("name ephemeral workspace", "project", p.ID, "err", err)
	}
}

// markEnded records that a temporary workspace's last agent session has
// ended, and nothing else. The directory stays: it is kept for the set hours
// and the sweep (ephemeralExpiredOnce) removes it after that, counting from
// now -- last_active_at is the clock the sweep reads.
//
// The first version deleted the directory right here, which made closing a
// session the one click in the panel that destroyed files, behind a confirm
// that was the only thing between a person and their afternoon's work. Ended
// now means "you are done with the agent", and the files wait for a day in
// case you were not done with them.
//
// Called after a session was ended through the panel. Errors are logged, not
// returned: the session the caller asked to end has ended.
// endedOnItsOwn is markEnded for an agent nobody ended through the panel:
// it exited, or its process was gone after a reboot. Without it the kept
// hours counted from the workspace's last output, so an agent that had been
// quiet for a day and then exited was swept at the next hourly pass, never
// having shown a countdown. Off the poller's goroutine, because ending the
// shells beside it is tmux work.
func (s *Server) endedOnItsOwn(projectID string) {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		s.ephemeralMu.Lock()
		defer s.ephemeralMu.Unlock()
		s.markEnded(ctx, projectID)
	}()
}

func (s *Server) markEnded(ctx context.Context, projectID string) {
	p, err := s.DB.GetProject(ctx, projectID)
	if err != nil || !p.Ephemeral {
		return
	}
	rest, err := s.DB.ListProjectSessions(ctx, p.ID)
	if err != nil {
		s.Log.Warn("ephemeral: list sessions", "project", p.ID, "err", err)
		return
	}
	for _, r := range rest {
		if !r.Scratch && !r.Exited {
			return
		}
	}
	// The shells beside the agent go with it, as they would have gone with
	// the directory: invisible in the sidebar, one left running for the kept
	// day would be a process nobody can see. Starting an agent in the
	// workspace again gives it new ones.
	for _, r := range rest {
		if r.Scratch {
			if err := s.tearDownSession(ctx, r.ID, r.TmuxName); err != nil {
				s.Log.Warn("ephemeral: end scratch shell", "session", r.ID, "err", err)
			}
		}
	}
	if err := s.DB.TouchProject(ctx, p.ID); err != nil {
		s.Log.Warn("ephemeral: mark ended", "project", p.ID, "err", err)
	}
}

// handleKeepEphemeral makes a throwaway into a project: the flag goes and the
// directory stays where it is. The name, when none is given, is the first
// agent session's title -- what the work turned out to be -- so the project
// does not arrive called "12-05 15:04".
func (s *Server) handleKeepEphemeral(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name string `json:"name"`
	}
	if !decode(w, r, &req) {
		return
	}
	ctx := r.Context()
	// The lock a dispose holds: a keep either lands before it, and the
	// dispose then finds an ordinary project and stops, or after it, and
	// finds nothing to keep.
	s.ephemeralMu.Lock()
	defer s.ephemeralMu.Unlock()
	p, err := s.DB.GetProject(ctx, chi.URLParam(r, "id"))
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if !p.Ephemeral {
		writeErr(w, http.StatusConflict, "that project is not a temporary workspace")
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		if rows, err := s.DB.ListProjectSessions(ctx, p.ID); err == nil {
			for _, sess := range rows {
				if !sess.Scratch && strings.TrimSpace(sess.Title) != "" {
					name = sess.Title
					break
				}
			}
		}
	}
	if err := s.DB.KeepEphemeralProject(ctx, p.ID, name); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	who := ""
	if u, ok := currentUserFrom(r); ok {
		who = u.Username
	}
	kept, _ := s.DB.GetProject(ctx, p.ID)
	s.audit(ctx, "ephemeral.kept", who, s.clientIP(r), kept.Name+" ("+p.Path+")")
	s.notifyState()
	writeJSON(w, http.StatusOK, kept)
}

// handleDestroyEphemeral throws a workspace away: its sessions are ended the
// way every end works, then the directory is removed, then the row. Not
// archive -- archiving keeps sessions and directories alive, and deleting the
// directory is the point.
func (s *Server) handleDestroyEphemeral(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	pid := chi.URLParam(r, "id")

	// Detached, with a bound, for the reason handleDeleteProject gives:
	// everything below destroys something, and half of it is worse than none.
	opCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()

	p, err := s.DB.GetProject(opCtx, pid)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	who := ""
	if u, ok := currentUserFrom(r); ok {
		who = u.Username
	}
	if !p.Ephemeral {
		// A named project's directory is the user's; this door does not delete
		// those, and the row's flag -- not the caller's claim -- is what says
		// which is which.
		s.audit(opCtx, "ephemeral.destroyed", who, s.clientIP(r), "refused: "+p.Name+" is not an ephemeral workspace")
		writeErr(w, http.StatusForbidden, "that project is not an ephemeral workspace")
		return
	}
	if err := s.disposeEphemeral(opCtx, p.ID, who, s.clientIP(r), ""); err != nil {
		if errors.Is(err, errNotEphemeral) {
			writeErr(w, http.StatusConflict, "that workspace was just kept as a project")
			return
		}
		if errors.Is(err, errEphemeralOutsideRoot) {
			s.audit(opCtx, "ephemeral.destroyed", who, s.clientIP(r),
				"refused: "+p.Name+"'s directory is outside the ephemeral root")
			s.keepOutsideRoot(opCtx, p, who, s.clientIP(r))
			s.notifyState()
			writeErrCode(w, http.StatusConflict, codeEphemeralOutsideRoot,
				"that workspace's directory is outside the panel's temporary locations; it is kept as a project, remove the directory by hand")
			return
		}
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.notifyState()
	w.WriteHeader(http.StatusNoContent)
}

// ephemeralIdleKey is how many hours an ended temporary workspace is kept
// before the sweep deletes it; 0 keeps it until deleted by hand. The key's
// name is from when it counted idle hours of running workspaces too.
//
// A day by default. What makes that safe rather than surprising is that the
// sidebar shows every ended workspace with the time it goes, beside "delete
// now" and "keep as project", and that a running agent is never swept.
const (
	ephemeralIdleKey     = "ephemeral.idle_hours"
	ephemeralIdleDefault = "24"
)

// ephemeralIdleChoices are the accepted values, fixed for the reason
// archiveIdleChoices is: a setting that can delete directories should not be
// able to do something surprising by a typo. The settings page offers
// 1, 24, 168 and 0; 6, 12, 48 and 72 were the choices before and stay valid
// so nobody's setting is reset by an upgrade.
var ephemeralIdleChoices = []int{0, 1, 6, 12, 24, 48, 72, 168}

func (s *Server) ephemeralIdleHours(ctx context.Context) int {
	raw, _ := s.DB.GetSetting(ctx, ephemeralIdleKey, ephemeralIdleDefault)
	n, err := strconv.Atoi(raw)
	if err != nil {
		return 0
	}
	for _, c := range ephemeralIdleChoices {
		if n == c {
			return n
		}
	}
	return 0
}

func (s *Server) handlePutEphemeralIdle(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Hours int `json:"hours"`
	}
	if !decode(w, r, &req) {
		return
	}
	allowed := false
	for _, c := range ephemeralIdleChoices {
		allowed = allowed || req.Hours == c
	}
	if !allowed {
		writeErr(w, http.StatusBadRequest, "hours must be one of 0, 1, 6, 12, 24, 48, 72, 168")
		return
	}
	if err := s.DB.SetSetting(r.Context(), ephemeralIdleKey, strconv.Itoa(req.Hours)); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if u, ok := currentUserFrom(r); ok {
		s.audit(r.Context(), "ephemeral.idle_set", u.Username, s.clientIP(r), strconv.Itoa(req.Hours)+"h")
	}
	writeJSON(w, http.StatusOK, map[string]int{"hours": req.Hours})
}

// ephemeralExpiredOnce deletes the ended temporary workspaces nothing has
// touched for the kept hours. Returns how many.
func (s *Server) ephemeralExpiredOnce(ctx context.Context, now time.Time) int {
	hours := s.ephemeralIdleHours(ctx)
	if hours <= 0 {
		return 0
	}
	cutoff := now.Add(-time.Duration(hours) * time.Hour).Unix()
	expired, err := s.DB.ExpiredEphemeralProjects(ctx, cutoff)
	if err != nil {
		if ctx.Err() == nil {
			s.Log.Warn("expired ephemeral workspaces", "err", err)
		}
		return 0
	}
	n := 0
	changed := false
	for _, p := range expired {
		dctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		err := func() error {
			s.ephemeralMu.Lock()
			defer s.ephemeralMu.Unlock()
			// The verdict, not the candidate list's: see EphemeralStillExpired.
			still, err := s.DB.EphemeralStillExpired(dctx, p.ID, cutoff)
			if err != nil || !still {
				return err
			}
			err = s.disposeEphemeralLocked(dctx, p.ID, "", "", "kept "+strconv.Itoa(hours)+"h after it ended")
			if errors.Is(err, errEphemeralOutsideRoot) {
				s.keepOutsideRoot(dctx, p, "", "")
				changed = true
				return nil
			}
			if err == nil {
				changed = true
				n++
			}
			return err
		}()
		cancel()
		if err != nil {
			if ctx.Err() == nil {
				s.Log.Warn("dispose expired workspace", "project", p.ID, "err", err)
			}
			continue
		}
	}
	if changed {
		s.notifyState()
	}
	return n
}
