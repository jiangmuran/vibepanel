package httpapi

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/jiangmuran/vibepanel/internal/id"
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
		name = "ephemeral"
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

	// Sessions first, so nothing is left running in a directory about to go.
	sessions, err := s.DB.ListProjectSessions(opCtx, pid)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	for _, sess := range sessions {
		if err := s.tearDownSession(opCtx, sess.ID, sess.TmuxName); err != nil {
			writeErr(w, http.StatusInternalServerError, "kill "+sess.TmuxName+": "+err.Error())
			return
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
		writeErr(w, http.StatusInternalServerError, "cannot resolve "+p.Path+": "+derr.Error())
		return
	case derr == nil && !underDir(dir, root):
		s.audit(opCtx, "ephemeral.destroyed", who, s.clientIP(r),
			"refused: "+p.Name+"'s directory is outside the ephemeral root")
		writeErr(w, http.StatusConflict, "that workspace's directory is outside the ephemeral root; remove it by hand")
		return
	case derr == nil:
		if err := os.RemoveAll(dir); err != nil {
			writeErr(w, http.StatusInternalServerError, "cannot remove "+dir+": "+err.Error())
			return
		}
	}
	if err := s.DB.DeleteEphemeralProject(opCtx, pid); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.audit(opCtx, "ephemeral.destroyed", who, s.clientIP(r),
		p.Name+" ("+p.Path+"), "+strconv.Itoa(len(sessions))+" session(s)")
	s.notifyState()
	w.WriteHeader(http.StatusNoContent)
}
