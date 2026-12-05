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
// started in it through the ordinary session routes, and one action that
// ends both. The workspace is a project with a flag rather than a new kind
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
	dir := filepath.Join(root, "vp-"+pid)
	if err := os.Mkdir(dir, 0o755); err != nil {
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
// way every end works, then the directory is removed -- only a directory
// under the ephemeral root -- then the row, and one audit line says all of
// it. The route and the idle sweep both come here, so there is one meaning
// of it.
func (s *Server) disposeEphemeral(ctx context.Context, p store.Project, who, ip, reason string) error {
	sessions, err := s.DB.ListProjectSessions(ctx, p.ID)
	if err != nil {
		return err
	}
	for _, sess := range sessions {
		if err := s.tearDownSession(ctx, sess.ID, sess.TmuxName); err != nil {
			return fmt.Errorf("kill %s: %w", sess.TmuxName, err)
		}
	}
	// The directory, and only a directory the panel put under the ephemeral
	// root: the flag says the row was made here, and this says the path still
	// is where such a row put it. A row restored from elsewhere, or pointed
	// by hand, does not become deletable by being flagged.
	root, rerr := filepath.EvalSymlinks(s.Cfg.EphemeralRoot())
	dir, derr := filepath.EvalSymlinks(p.Path)
	switch {
	case rerr != nil:
		// No root, nothing we made: fall through to the row deletion, which
		// is the part that can still succeed.
	case derr != nil && !os.IsNotExist(derr):
		return derr
	case derr == nil && !underDir(dir, root):
		return errEphemeralOutsideRoot
	case derr == nil:
		if err := os.RemoveAll(dir); err != nil {
			return err
		}
	}
	if err := s.DB.DeleteEphemeralProject(ctx, p.ID); err != nil {
		return err
	}
	detail := p.Name + " (" + p.Path + "), " + strconv.Itoa(len(sessions)) + " session(s)"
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
	if err := s.disposeEphemeral(opCtx, p, who, s.clientIP(r), ""); err != nil {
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

// ephemeralIdleKey is the sweep's setting; 0 means the sweep is off, which is
// the default: a directory disappearing overnight is something a person
// should have chosen.
const ephemeralIdleKey = "ephemeral.idle_hours"

// ephemeralIdleChoices are the offered values, fixed for the reason
// archiveIdleChoices is: a setting that can delete directories should not be
// able to do something surprising by a typo.
var ephemeralIdleChoices = []int{0, 6, 12, 24, 48, 72}

func (s *Server) ephemeralIdleHours(ctx context.Context) int {
	raw, _ := s.DB.GetSetting(ctx, ephemeralIdleKey, "0")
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
		err := s.disposeEphemeral(dctx, p, "", "", "idle "+strconv.Itoa(hours)+"h")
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
