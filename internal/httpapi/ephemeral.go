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
// workspace as a project -- and its lifetime is its sessions': ending the
// last one removes the directory (disposeIfEmpty), forgetting it does after
// the idle hours (on by default), and "keep" is the way out for an
// experiment that turned into work. The workspace is a project with a flag rather than a new kind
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
	root := s.Cfg.EphemeralRoot()
	if err := os.MkdirAll(root, 0o755); err != nil {
		writeErr(w, http.StatusInternalServerError, "cannot create the ephemeral root "+root+": "+err.Error())
		return
	}
	pid := id.New()
	// Readable, because a shell puts its directory in the pane title and the
	// pane title becomes the session's name: "vp-474009d20780faaa" was the
	// first thing a temporary shell was called. When it was made, then enough
	// of the id to tell two apart within a minute; the full id when that is
	// not enough.
	dir := filepath.Join(root, time.Now().Format("0102-1504")+"-"+pid[:6])
	err := os.Mkdir(dir, 0o755)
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
	root, rerr := filepath.EvalSymlinks(s.Cfg.EphemeralRoot())
	dir, derr := filepath.EvalSymlinks(p.Path)
	removeDir := false
	switch {
	case rerr != nil:
		// No root, nothing we made: the row can still go.
	case derr != nil && !os.IsNotExist(derr):
		return derr
	case derr == nil && !underDir(dir, root):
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

// disposeIfEmpty throws a workspace away once its last agent session has
// ended -- "I'm done with this" is closing the session, not a second trip to
// a trash can. Scratch terminals do not hold it open: they are the shells
// beside the agent, invisible in the sidebar, and a workspace kept alive by
// a shell nobody can see is the forgotten directory again. The confirm on
// the close button says the directory goes.
//
// Called after a session was ended through the panel; a project that is not
// a throwaway, or still has an agent, is left alone. Errors are logged, not
// returned: the session the caller asked to end has ended.
func (s *Server) disposeIfEmpty(ctx context.Context, projectID, who, ip string) {
	s.ephemeralMu.Lock()
	defer s.ephemeralMu.Unlock()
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
		if !r.Scratch {
			return
		}
	}
	if err := s.disposeEphemeralLocked(ctx, p.ID, who, ip, "last session ended"); err != nil {
		s.Log.Warn("ephemeral: dispose after last session", "project", p.ID, "err", err)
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
			writeErr(w, http.StatusConflict, "that workspace's directory is outside the ephemeral root; remove it by hand")
			return
		}
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.notifyState()
	w.WriteHeader(http.StatusNoContent)
}

// ephemeralIdleKey is the sweep's setting; 0 means the sweep is off.
//
// On by default, at a day. It shipped off, on the reasoning that a directory
// disappearing overnight is something a person should have chosen -- and the
// person had chosen it, by pressing the button that says temporary. Off
// meant every forgotten experiment stayed forever, which is the clutter the
// feature exists to remove. What makes a day safe rather than surprising is
// that the session says so (the bar above the terminal names the rule), that
// any output, state change, note or todo restarts the clock, and that "keep"
// takes a workspace out of the rule entirely.
const (
	ephemeralIdleKey     = "ephemeral.idle_hours"
	ephemeralIdleDefault = "24"
)

// ephemeralIdleChoices are the offered values, fixed for the reason
// archiveIdleChoices is: a setting that can delete directories should not be
// able to do something surprising by a typo.
var ephemeralIdleChoices = []int{0, 6, 12, 24, 48, 72}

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
		writeErr(w, http.StatusBadRequest, "hours must be one of 0, 6, 12, 24, 48, 72")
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

// ephemeralEmptyGrace is how long a workspace may exist with no agent
// session before the sweep takes it: the CLI makes the workspace and then
// starts in it, two requests apart.
const ephemeralEmptyGrace = 10 * time.Minute

// ephemeralEmptyOnce disposes of temporary workspaces with no agent session.
// Whatever the idle setting says: "off keeps them until you end them", and
// one with nothing in it has been ended. Returns how many.
func (s *Server) ephemeralEmptyOnce(ctx context.Context, now time.Time) int {
	empty, err := s.DB.EmptyEphemeralProjects(ctx, now.Add(-ephemeralEmptyGrace).Unix())
	if err != nil {
		return 0
	}
	n := 0
	for _, p := range empty {
		dctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		s.disposeIfEmptyNow(dctx, p.ID, &n)
		cancel()
	}
	if n > 0 {
		s.notifyState()
	}
	return n
}

// disposeIfEmptyNow is disposeIfEmpty for the sweep: the same recheck under
// the lock, counting what it removed.
func (s *Server) disposeIfEmptyNow(ctx context.Context, projectID string, n *int) {
	s.ephemeralMu.Lock()
	defer s.ephemeralMu.Unlock()
	rest, err := s.DB.ListProjectSessions(ctx, projectID)
	if err != nil {
		return
	}
	for _, r := range rest {
		if !r.Scratch {
			return
		}
	}
	if err := s.disposeEphemeralLocked(ctx, projectID, "", "", "empty"); err == nil {
		*n++
	} else if ctx.Err() == nil && !errors.Is(err, errNotEphemeral) && !errors.Is(err, store.ErrNotFound) {
		s.Log.Warn("dispose empty workspace", "project", projectID, "err", err)
	}
}

// ephemeralIdleOnce disposes of the throwaway workspaces nothing has touched
// for the set number of hours. Returns how many it threw away.
func (s *Server) ephemeralIdleOnce(ctx context.Context, now time.Time) int {
	hours := s.ephemeralIdleHours(ctx)
	if hours <= 0 {
		return 0
	}
	cutoff := now.Add(-time.Duration(hours) * time.Hour).Unix()
	idle, err := s.DB.IdleEphemeralProjects(ctx, cutoff)
	if err != nil {
		if ctx.Err() == nil {
			s.Log.Warn("idle ephemeral workspaces", "err", err)
		}
		return 0
	}
	n := 0
	for _, p := range idle {
		dctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		err := func() error {
			s.ephemeralMu.Lock()
			defer s.ephemeralMu.Unlock()
			// The verdict, not the candidate list's: see EphemeralStillIdle.
			still, err := s.DB.EphemeralStillIdle(dctx, p.ID, cutoff)
			if err != nil || !still {
				return err
			}
			return s.disposeEphemeralLocked(dctx, p.ID, "", "", "idle "+strconv.Itoa(hours)+"h")
		}()
		cancel()
		if err != nil {
			if ctx.Err() == nil {
				s.Log.Warn("dispose idle workspace", "project", p.ID, "err", err)
			}
			continue
		}
		n++
	}
	if n > 0 {
		s.notifyState()
	}
	return n
}
