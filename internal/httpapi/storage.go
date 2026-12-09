package httpapi

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/jiangmuran/vibepanel/internal/sysmon"
)

// Where the panel writes, and on which disk.
//
// Three places had three mechanisms: the data directory was a flag, the
// temporary-session root a flag or an environment variable and nothing else,
// the pasted files a path joined in code, and share pages a setting with a
// fallback chain. A machine with a second, bigger disk could move none of the
// first three from the settings page, and nothing said which disk anything
// was on. These are the two that can now be moved there -- temporary sessions
// and pasted files, the ones that grow -- resolved the way share pages are:
// the owner's directory when it is usable, the default otherwise, and the
// reason shown when the owner's was skipped.
//
// **A chosen directory must be empty or already the panel's.** Both of these
// places have something that deletes in them: the pasted sweep removes files
// older than a week, and a temporary workspace's directory is removed a day
// after it ends. Pointed at ~/Downloads, the first would be a week-old purge
// of somebody's downloads. So the panel takes a directory over only when there
// is nothing in it, and marks it with storageMarker; a directory with the
// marker is one the panel made its own, and is the only kind it deletes in.
// The marker also says the disk is there: an unmounted disk leaves an empty
// mount point behind, with no marker in it, and the panel falls back to the
// default rather than filling the root filesystem under the mount point.
//
// Moving a place does not move what is already there. Pasted files in the old
// place stay until they are pruned (the default directory is always pruned;
// see pastedPruneOnce); a temporary workspace's directory is wherever it was
// made, and its own parent is the root it is checked against.

// storageMarker is the file that says a directory is the panel's.
const storageMarker = ".vibepanel-root"

// storageMarkerText is its content: a person who finds the file should learn
// what the directory is without having to search for the name.
const storageMarkerText = `This directory is managed by vibepanel.

Temporary sessions are made in it and deleted a while after they end, or
pasted files are kept in it and deleted after the days set in the panel.
Delete this file and the panel stops using the directory.
`

// StorageKinds are the places that can be moved, by the name the route uses.
var storageKinds = map[string]string{
	"temp":   "storage.temp",
	"pasted": "storage.pasted",
}

// StorageRoot is where one kind of thing goes now, and why.
type StorageRoot struct {
	Kind string `json:"kind"`
	// Dir is where it goes right now.
	Dir string `json:"dir"`
	// Setting is the owner's choice, "" when there is none.
	Setting string `json:"setting"`
	// Default is where it goes without a setting.
	Default string `json:"default"`
	// Source is "setting" or "default".
	Source string `json:"source"`
	// Problem says why the setting was skipped, "" when it was not.
	Problem string `json:"problem"`
	// FS is the disk Dir is on; nil when it could not be read.
	FS *sysmon.Filesystem `json:"fs"`
}

func (s *Server) storageDefault(kind string) string {
	if kind == "temp" {
		return s.Cfg.EphemeralRoot()
	}
	return filepath.Join(s.Cfg.DataDir, "pasted")
}

// storageRoot resolves one kind. Cheap enough for every use: a settings read
// and two stats. It does not create the default -- that is the caller's, on
// first use -- so reading the settings page makes nothing.
func (s *Server) storageRoot(ctx context.Context, kind string) StorageRoot {
	out := StorageRoot{Kind: kind, Default: s.storageDefault(kind), Source: "default"}
	out.Dir = out.Default
	out.Setting, _ = s.DB.GetSetting(ctx, storageKinds[kind], "")
	if out.Setting != "" {
		if err := ownedRoot(out.Setting); err != nil {
			out.Problem = fmt.Sprintf("%s: %v", out.Setting, err)
		} else {
			out.Dir, out.Source = out.Setting, "setting"
		}
	}
	return out
}

// The refusals the settings page says in the person's language (errorText).
const (
	codeStorageNotOurs = "storage_not_ours"
	codeStorageOverlap = "storage_overlap"
)

// errNotOurs says a chosen directory has something in it and no marker.
var errNotOurs = errors.New("not empty, and not a directory the panel made")

// ownedRoot says whether dir is a directory the panel took over and can
// still see: there, a directory, carrying the marker.
func ownedRoot(dir string) error {
	fi, err := os.Stat(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return errors.New("missing (a disk not mounted?)")
		}
		return err
	}
	if !fi.IsDir() {
		return errors.New("not a directory")
	}
	if !hasMarker(dir) {
		return errors.New("the panel's marker file is gone (a disk not mounted?)")
	}
	return nil
}

func hasMarker(dir string) bool {
	fi, err := os.Lstat(filepath.Join(dir, storageMarker))
	return err == nil && fi.Mode().IsRegular()
}

// takeOver makes dir the panel's: created when missing, refused when it has
// anything in it that is not the panel's, proved writable, and marked.
func takeOver(dir string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if !hasMarker(dir) {
		f, err := os.Open(dir)
		if err != nil {
			return err
		}
		_, err = f.Readdirnames(1)
		f.Close()
		if err == nil {
			return errNotOurs
		}
		if !errors.Is(err, io.EOF) {
			return err
		}
	}
	if err := usableDir(dir); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, storageMarker), []byte(storageMarkerText), 0o644)
}

// ensureRoot is the resolved directory for a writer, made on first use. The
// default is the panel's by construction and is marked when it is made, so
// that a later setting pointing back at it finds it the panel's.
func (s *Server) ensureRoot(ctx context.Context, kind string, perm os.FileMode) (string, error) {
	root := s.storageRoot(ctx, kind)
	if err := os.MkdirAll(root.Dir, perm); err != nil {
		return "", err
	}
	if root.Source == "default" && !hasMarker(root.Dir) {
		_ = os.WriteFile(filepath.Join(root.Dir, storageMarker), []byte(storageMarkerText), 0o644)
	}
	return root.Dir, nil
}

// withFS fills in the disk a root is on.
func withFS(root StorageRoot) StorageRoot {
	root.FS = fsOf(root.Dir)
	return root
}

// fsOfBudget is how long the settings page waits for one statfs. A location
// on a network mount whose server has gone away blocks in statfs, and the
// page is where somebody goes to move it off that mount: it has to open.
const fsOfBudget = 2 * time.Second

// fsOf is sysmon.FilesystemOf with a deadline; nil past it, and the page
// shows the place without its disk. A call stuck in the kernel cannot be
// cancelled, so its goroutine is left to finish when the mount answers.
func fsOf(path string) *sysmon.Filesystem {
	done := make(chan *sysmon.Filesystem, 1)
	go func() {
		if fs, ok := sysmon.FilesystemOf(path); ok {
			done <- &fs
			return
		}
		done <- nil
	}()
	select {
	case fs := <-done:
		return fs
	case <-time.After(fsOfBudget):
		return nil
	}
}

// StorageView is the settings page's section: every place the panel writes.
type StorageView struct {
	// Data is the data directory: the database, secrets, the tmux config.
	// Shown, not movable from here -- it is a flag, because the database is
	// open while the panel runs.
	Data struct {
		Dir string             `json:"dir"`
		FS  *sysmon.Filesystem `json:"fs"`
	} `json:"data"`
	Temp   StorageRoot `json:"temp"`
	Pasted StorageRoot `json:"pasted"`
	// Pages is where new share pages go (pagesroot.go), with its disk.
	Pages struct {
		PagesRoot
		FS *sysmon.Filesystem `json:"fs"`
	} `json:"pages"`
}

func (s *Server) storageView(ctx context.Context) StorageView {
	var v StorageView
	v.Data.Dir = s.Cfg.DataDir
	v.Data.FS = fsOf(s.Cfg.DataDir)
	v.Temp = withFS(s.storageRoot(ctx, "temp"))
	v.Pasted = withFS(s.storageRoot(ctx, "pasted"))
	v.Pages.PagesRoot = s.pagesRoot(ctx)
	v.Pages.FS = fsOf(v.Pages.Dir)
	return v
}

func (s *Server) handleGetStorage(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.storageView(r.Context()))
}

// handlePutStorage moves one kind, or with "" puts it back at the default.
// A directory that cannot be taken over is refused rather than stored, for
// the reason handlePutPagesRoot gives.
func (s *Server) handlePutStorage(w http.ResponseWriter, r *http.Request) {
	kind := chi.URLParam(r, "kind")
	key, ok := storageKinds[kind]
	if !ok {
		writeErr(w, http.StatusNotFound, "no such storage location")
		return
	}
	var req struct {
		Dir string `json:"dir"`
	}
	if !decode(w, r, &req) {
		return
	}
	dir := strings.TrimSpace(expandHome(strings.TrimSpace(req.Dir)))
	if dir != "" {
		if !filepath.IsAbs(dir) {
			writeErr(w, http.StatusBadRequest, "the directory must be an absolute path")
			return
		}
		dir = filepath.Clean(dir)
		if msg := s.storageConflict(r.Context(), kind, dir); msg != "" {
			writeErrCode(w, http.StatusBadRequest, codeStorageOverlap, msg)
			return
		}
		if err := takeOver(dir); err != nil {
			code := ""
			if errors.Is(err, errNotOurs) {
				code = codeStorageNotOurs
			}
			writeErrCode(w, http.StatusBadRequest, code, fmt.Sprintf("%s: %v", dir, err))
			return
		}
	}
	if err := s.DB.SetSetting(r.Context(), key, dir); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if u, ok := currentUserFrom(r); ok {
		detail := dir
		if detail == "" {
			detail = "(default)"
		}
		s.audit(r.Context(), "storage.changed", u.Username, s.clientIP(r), kind+": "+detail)
	}
	writeJSON(w, http.StatusOK, s.storageView(r.Context()))
}

// storageConflict refuses the directories that would mix one place with
// another: a root containing or inside the data directory (the viewer refuses
// writes there, see config.Validate), and two kinds sharing a directory,
// where one's sweep would be reading or deleting the other's files.
func (s *Server) storageConflict(ctx context.Context, kind, dir string) string {
	cleanDir := filepath.Clean(dir)
	resolvedDir := resolveDeepest(cleanDir)
	if s.Cfg.DataDir != "" {
		cleanData := filepath.Clean(s.Cfg.DataDir)
		if absData, err := filepath.Abs(cleanData); err == nil {
			cleanData = absData
		}
		resolvedData := resolveDeepest(cleanData)
		if anyWithin(cleanData, cleanDir) {
			return "that directory contains or is the panel's data directory"
		}
		inData := anyWithin(cleanDir, cleanData)
		switch kind {
		case "temp":
			if inData {
				return "temporary sessions cannot go inside the data directory"
			}
		case "pasted":
			if inData && resolvedDir != filepath.Join(resolvedData, "pasted") {
				return "pasted files cannot go inside the data directory (other than the default pasted/ folder)"
			}
		case "pages":
			if inData && resolvedDir != filepath.Join(resolvedData, "pages") {
				return "share pages cannot go inside the data directory (other than the default pages/ folder)"
			}
		}
	}
	for other := range storageKinds {
		if other == kind {
			continue
		}
		o := s.storageRoot(ctx, other).Dir
		if o != "" && pathsOverlap(dir, o) {
			return "that directory is already used for " + other
		}
	}
	if kind != "pages" {
		if pagesDir := s.pagesRoot(ctx).Dir; pagesDir != "" && pathsOverlap(dir, pagesDir) {
			return "that directory is already used for share pages"
		}
	}
	if p, ok := s.projectOverlapping(ctx, dir); ok {
		return "that directory overlaps the project " + p
	}
	return ""
}

// projectOverlapping names a project whose directory is dir, is inside it
// or contains it. An empty project directory passes takeOver's "missing or
// empty" test, and the pasted sweep then removes every week-old top-level
// file in it: the project's go.mod and README. Archived projects count; a
// temporary workspace does not, being the panel's own and under the temp
// root already.
func (s *Server) projectOverlapping(ctx context.Context, dir string) (string, bool) {
	projects, err := s.DB.ListAllProjects(ctx)
	if err != nil {
		// Unknown is not "no overlap": the callers are about to take a
		// directory over or delete files in it.
		return "(the project list could not be read)", true
	}
	for _, p := range projects {
		if p.Ephemeral {
			continue
		}
		if p.Path != "" && pathsOverlap(dir, p.Path) {
			return p.Name, true
		}
	}
	return "", false
}

// resolveDeepest cleans p, walks up to the deepest existing ancestor on disk,
// resolves it with filepath.EvalSymlinks, and re-joins any non-existent
// trailing path components.
func resolveDeepest(p string) string {
	if p == "" {
		return ""
	}
	if abs, err := filepath.Abs(p); err == nil {
		p = abs
	} else {
		p = filepath.Clean(p)
	}
	var tail []string
	cur := p
	for hops := 0; ; {
		if real, err := filepath.EvalSymlinks(cur); err == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				real = filepath.Join(real, tail[i])
			}
			return filepath.Clean(real)
		}
		if hops < 16 {
			if target, lerr := os.Readlink(cur); lerr == nil {
				if !filepath.IsAbs(target) {
					target = filepath.Join(filepath.Dir(cur), target)
				}
				cur = filepath.Clean(target)
				hops++
				continue
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			for i := len(tail) - 1; i >= 0; i-- {
				cur = filepath.Join(cur, tail[i])
			}
			return filepath.Clean(cur)
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func pathForms(p string) []string {
	if p == "" {
		return nil
	}
	clean := filepath.Clean(p)
	if abs, err := filepath.Abs(clean); err == nil {
		clean = abs
	}
	if real := resolveDeepest(clean); real != "" && real != clean {
		return []string{clean, real}
	}
	return []string{clean}
}

func anyWithin(path, dir string) bool {
	ps, ds := pathForms(path), pathForms(dir)
	for _, pf := range ps {
		for _, df := range ds {
			if within(pf, df) {
				return true
			}
		}
	}
	return false
}

func pathsOverlap(a, b string) bool {
	return anyWithin(a, b) || anyWithin(b, a)
}

// within says whether path is dir or inside it, lexically.
func within(path, dir string) bool {
	rel, err := filepath.Rel(dir, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// DiskPlaces is what the monitor's disk list is about: the data directory,
// every place the panel writes, and every project's directory. Read by the
// sampler's background refresh, never on a request.
//
// The share-pages root is the setting or the default as written, not
// ResolvePagesRoot: that proves the directory writable by writing a file,
// which is right before a page is made and wrong every five seconds.
func (s *Server) DiskPlaces() []sysmon.Place {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out := []sysmon.Place{{Path: s.Cfg.DataDir, Role: "data"}}
	out = append(out,
		sysmon.Place{Path: s.storageRoot(ctx, "temp").Dir, Role: "temp"},
		sysmon.Place{Path: s.storageRoot(ctx, "pasted").Dir, Role: "pasted"},
	)
	pages, _ := s.DB.GetSetting(ctx, pagesRootKey, "")
	if pages == "" {
		pages = s.Cfg.PagesDir()
	}
	out = append(out, sysmon.Place{Path: pages, Role: "pages"})
	if projects, err := s.DB.ListProjects(ctx); err == nil {
		for _, p := range projects {
			// A temporary workspace is under the temp root, which is
			// already listed; counting it as a project too would say a
			// project is somewhere nobody made one.
			if !p.Ephemeral {
				out = append(out, sysmon.Place{Path: p.Path, Role: "project"})
			}
		}
	}
	return out
}
