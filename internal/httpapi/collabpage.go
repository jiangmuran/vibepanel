package httpapi

import (
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/jiangmuran/vibepanel/internal/webui"
)

// registerCollabPageRoutes serves the guest page: collab.html, the build's
// second entry, at /c/ (where an invite lands, its token in the fragment)
// and /c/{seat} (where a claimed seat lives, so a reload finds it). The page
// is not a credential and reveals nothing by being fetched; everything it
// shows comes from the seat routes.
//
// Never the panel's index.html: that is the sign-in page.
func (s *Server) registerCollabPageRoutes(r chi.Router) {
	page := webui.Page(s.Cfg.StaticDir, "collab.html")
	serve := func(w http.ResponseWriter, r *http.Request) {
		// An address outside --allow-from gets nothing here either: the
		// operator's network rule is about the whole panel, guests included.
		if s.refuseAddress(r.Context(), w, r) {
			return
		}
		// The page holds an invite token in its fragment for a moment, and
		// links an agent printed to the screen are clickable: no referrer,
		// which securityHeaders already sends, and no framing.
		w.Header().Set("X-Frame-Options", "DENY")
		page.ServeHTTP(w, r)
	}
	r.Get("/c", func(w http.ResponseWriter, r *http.Request) {
		if s.refuseAddress(r.Context(), w, r) {
			return
		}
		http.Redirect(w, r, "/c/", http.StatusPermanentRedirect)
	})
	r.Get("/c/", serve)
	r.Get("/c/{seat}", serve)
}
