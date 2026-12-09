package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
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

// pastedDir is the panel's own directory for pasted and dropped files, where
// the storage setting puts it (storage.go). The upload handler, the chat
// bridge and the sweep all name it here.
func (s *Server) pastedDir(ctx context.Context) string {
	return s.storageRoot(ctx, "pasted").Dir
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
	// The current directory, and the default as well when the files have
	// been moved: what was pasted before the move is still the panel's, and
	// would otherwise stay there forever. A chosen directory is only ever one
	// the panel took over (storage.go), so the sweep is in the panel's files
	// either way.
	cutoff := now.Add(-time.Duration(days) * 24 * time.Hour)
	root := s.storageRoot(ctx, "pasted")
	n := s.prunePasted(ctx, root.Dir, cutoff, days)
	if root.Dir != root.Default {
		n += s.prunePasted(ctx, root.Default, cutoff, days)
	}
	return n
}

func (s *Server) prunePasted(ctx context.Context, dir string, cutoff time.Time, days int) int {
	// The directory itself, not only its entries: one somebody pointed at
	// ~/Downloads with a symlink is a directory the panel did not make, and
	// "older than a week" there is half of somebody's files.
	if fi, err := os.Lstat(dir); err != nil || !fi.IsDir() {
		return 0
	}
	// Asked again here, not only when the location was chosen: a project
	// can be added at that directory afterwards (or a symlink above it moved
	// onto DataDir, temp, pages or a project), and those files are not
	// pasted files however old they are.
	if msg := s.storageConflict(ctx, "pasted", dir); msg != "" {
		s.Log.Warn("not pruning pasted files: "+msg, "dir", dir)
		return 0
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0
	}
	n := 0
	var bytes int64
	for _, e := range entries {
		// The marker that says the directory is the panel's is a regular
		// file older than a week, and the one file here not to remove.
		if strings.HasPrefix(e.Name(), ".vibepanel-") {
			continue
		}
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
