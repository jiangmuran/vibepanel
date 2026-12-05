package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

// The pasted directory is where a screenshot pasted into a terminal lands,
// along with a file dropped with "the panel's folder" as its destination and
// an image that arrived through the chat bridge. Moving them out of the
// project (panels.go) fixed the dirty git tree and left the other half of the
// complaint: nothing ever left. One panel measured 179 files and 250 MB in
// it, an .apk among them, every one of them a copy whose original is still
// on the device it came from.
//
// So it is pruned by age, on the hourly tick the idle rules use. A week by
// default: a pasted path matters while an agent reads it, which is minutes,
// and a week covers a session picked up again after a weekend.

// pastedDir is the panel's own directory for pasted and dropped files. The
// upload handler, the chat bridge and the sweep all name it here.
func (s *Server) pastedDir() string {
	return filepath.Join(s.Cfg.DataDir, "pasted")
}

const (
	pasteKeepKey     = "paste.keep_days"
	pasteKeepDefault = "7"
)

// pasteKeepChoices are fixed for the reason ephemeralIdleChoices are: a
// setting that deletes files should not do something surprising by a typo.
var pasteKeepChoices = []int{0, 1, 7, 30}

func (s *Server) pasteKeepDays(ctx context.Context) int {
	raw, _ := s.DB.GetSetting(ctx, pasteKeepKey, pasteKeepDefault)
	n, err := strconv.Atoi(raw)
	if err != nil {
		return 0
	}
	for _, c := range pasteKeepChoices {
		if n == c {
			return n
		}
	}
	return 0
}

func (s *Server) handlePutPasteKeep(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Days int `json:"days"`
	}
	if !decode(w, r, &req) {
		return
	}
	allowed := false
	for _, c := range pasteKeepChoices {
		allowed = allowed || req.Days == c
	}
	if !allowed {
		writeErr(w, http.StatusBadRequest, "days must be one of 0, 1, 7, 30")
		return
	}
	if err := s.DB.SetSetting(r.Context(), pasteKeepKey, strconv.Itoa(req.Days)); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if u, ok := currentUserFrom(r); ok {
		s.audit(r.Context(), "paste.keep_set", u.Username, s.clientIP(r), strconv.Itoa(req.Days)+"d")
	}
	writeJSON(w, http.StatusOK, map[string]int{"days": req.Days})
}

// pastedPruneOnce removes the files in the pasted directory older than the
// set number of days, and returns how many it removed.
//
// Only regular files directly in it, judged by Lstat: a symlink is never
// followed out of the directory and never removed, and a subdirectory is not
// something the panel put there. Nothing at all when the directory is itself
// a link.
func (s *Server) pastedPruneOnce(ctx context.Context, now time.Time) int {
	days := s.pasteKeepDays(ctx)
	if days <= 0 {
		return 0
	}
	dir := s.pastedDir()
	// The directory itself, not only its entries: one somebody pointed at
	// ~/Downloads with a symlink is a directory the panel did not make, and
	// "older than a week" there is half of somebody's files.
	if fi, err := os.Lstat(dir); err != nil || !fi.IsDir() {
		return 0
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0
	}
	cutoff := now.Add(-time.Duration(days) * 24 * time.Hour)
	n := 0
	var bytes int64
	for _, e := range entries {
		path := filepath.Join(dir, e.Name())
		fi, err := os.Lstat(path)
		if err != nil || !fi.Mode().IsRegular() || !fi.ModTime().Before(cutoff) {
			continue
		}
		if err := os.Remove(path); err != nil {
			s.Log.Warn("prune pasted file", "file", e.Name(), "err", err)
			continue
		}
		n++
		bytes += fi.Size()
	}
	if n > 0 {
		s.audit(ctx, "paste.pruned", "", "",
			fmt.Sprintf("%d file(s), %.1f MB, older than %dd", n, float64(bytes)/(1<<20), days))
	}
	return n
}
