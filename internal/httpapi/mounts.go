package httpapi

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/go-chi/chi/v5"

	"github.com/jiangmuran/vibepanel/internal/auth"
	"github.com/jiangmuran/vibepanel/internal/id"
	"github.com/jiangmuran/vibepanel/internal/mount"
)

// A folder from the browser's machine, mounted into a project
// (internal/mount, docs/client-mounts.md).
//
// The owner's side is three routes and a socket: list, mount, unmount, and
// /ws/mount/{id}, which is the tab serving the folder. The socket is the
// signed-in browser's cookie and nothing else -- an API token, a seat, a
// share link or a plugin credential is refused at the handshake
// (TestOnlyTheBrowserThatMountedServesIt) -- and only the browser session
// that made the mount may serve it, so signing that browser out ends the
// mount. A session's side is one read: /api/me/v1/mounts.

type mountState struct {
	once   sync.Once
	broker *mount.Broker
	// secrets tie a mountd to its mount; kept with the specs so a mountd
	// that outlived a panel restart is recognised when it reconnects.
	mu      sync.Mutex
	secrets map[string]string
	// manifests are what each snapshot was uploaded as, path to sha256, so
	// the page can say what the sessions changed in the copy.
	manifests map[string]map[string]string
	mountdAt  map[string]time.Time
	// life is the server's, from StartMounts: what a waiter outlives a
	// request on.
	life context.Context
}

func (s *Server) mountsLife() context.Context {
	if s.mnt.life != nil {
		return s.mnt.life
	}
	return context.Background()
}

const mountsKey = "mounts.active"

// persistedMount is a spec with its secret, as the settings table keeps it.
type persistedMount struct {
	mount.Spec
	SessionHash string            `json:"sessionHash"`
	Secret      string            `json:"secret"`
	Manifest    map[string]string `json:"manifest,omitempty"`
}

func (s *Server) mountBroker() *mount.Broker {
	s.mnt.once.Do(func() {
		s.mnt.secrets = map[string]string{}
		s.mnt.manifests = map[string]map[string]string{}
		s.mnt.mountdAt = map[string]time.Time{}
		s.mnt.broker = mount.NewBroker(mount.DefaultLimits, s.persistMounts)
	})
	return s.mnt.broker
}

func (s *Server) persistMounts() {
	b := s.mnt.broker
	if b == nil || s.DB == nil {
		return
	}
	s.mnt.mu.Lock()
	var out []persistedMount
	for _, sp := range b.Specs() {
		out = append(out, persistedMount{Spec: sp, SessionHash: sp.Session, Secret: s.mnt.secrets[sp.ID], Manifest: s.mnt.manifests[sp.ID]})
	}
	s.mnt.mu.Unlock()
	raw, _ := json.Marshal(out)
	_ = s.DB.SetSetting(context.Background(), mountsKey, string(raw))
}

func (s *Server) mountsDir() string { return filepath.Join(s.Cfg.DataDir, "mounts") }

func (s *Server) mountSocket() string { return filepath.Join(s.mountsDir(), "broker.sock") }

// StartMounts listens for mountd, puts back the mounts a restart
// interrupted, and sweeps. Off the request path and off the poller's.
func (s *Server) StartMounts(ctx context.Context) error {
	b := s.mountBroker()
	s.mnt.life = ctx
	if err := os.MkdirAll(s.mountsDir(), 0o700); err != nil {
		return err
	}
	if err := b.Serve(ctx, s.mountSocket(), func(id string) string {
		s.mnt.mu.Lock()
		defer s.mnt.mu.Unlock()
		if sec := s.mnt.secrets[id]; sec != "" {
			s.mnt.mountdAt[id] = time.Now()
			return sec
		}
		return ""
	}); err != nil {
		return err
	}
	raw, _ := s.DB.GetSetting(ctx, mountsKey, "")
	var kept []persistedMount
	_ = json.Unmarshal([]byte(raw), &kept)
	for _, p := range kept {
		p.Spec.Session = p.SessionHash
		s.mnt.mu.Lock()
		s.mnt.secrets[p.ID] = p.Secret
		if p.Manifest != nil {
			s.mnt.manifests[p.ID] = p.Manifest
		}
		s.mnt.mu.Unlock()
		b.Adopt(p.Spec)
		sp := p.Spec
		b.SetCleanup(sp.ID, func() { s.unmountFallback(sp) })
		if sp.Kind == mount.Live {
			// A mountd that outlived the restart reconnects by itself. One
			// that did not (the machine rebooted) is started again, once.
			go func() {
				select {
				case <-ctx.Done():
					return
				case <-time.After(10 * time.Second):
				}
				s.mnt.mu.Lock()
				seen := !s.mnt.mountdAt[sp.ID].IsZero()
				s.mnt.mu.Unlock()
				if st, ok := b.Get(sp.ID); ok && st.State != mount.Ended && !seen {
					_ = s.startMountd(ctx, sp)
				}
			}()
		}
	}
	go func() {
		t := time.NewTicker(15 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				b.Sweep()
				s.endSignedOutMounts(ctx)
			}
		}
	}()
	return nil
}

// endSignedOutMounts ends the mounts of a browser that has been signed out
// or has expired.
func (s *Server) endSignedOutMounts(ctx context.Context) {
	b := s.mountBroker()
	for _, st := range b.List() {
		if st.State == mount.Ended {
			continue
		}
		hash, err := hex.DecodeString(st.Session)
		if err != nil {
			b.End(st.ID, "signed-out")
			continue
		}
		if _, err := s.DB.AuthSessionByToken(ctx, hash); err != nil {
			b.EndSession(st.Session)
		}
	}
}

func (s *Server) registerMountRoutes(r chi.Router) {
	r.Get("/mounts", s.handleListMounts)
	r.Post("/projects/{projectID}/mounts", s.handleCreateMount)
	r.Delete("/mounts/{mountID}", s.handleEndMount)
	r.Get("/mounts/{mountID}/changes", s.handleMountChanges)
	r.Put("/mounts/{mountID}/files", s.handleSnapshotPut)
	r.Get("/mounts/{mountID}/files", s.handleSnapshotGet)
	r.Post("/mounts/{mountID}/snapshot", s.handleSnapshotDone)
}

type mountsResponse struct {
	// Live is whether this machine can mount a live folder; Why is the
	// reason when it cannot, said on the page before anything is picked.
	Live   bool        `json:"live"`
	Why    string      `json:"why,omitempty"`
	Mounts []mountView `json:"mounts"`
}

// mountView is a mount as the owner's page draws it. Mine is whether this
// browser is the one serving it: the only one that can, and the one whose
// closing ends it.
type mountView struct {
	mount.Status
	Mine bool `json:"mine"`
}

func (s *Server) handleListMounts(w http.ResponseWriter, r *http.Request) {
	live, why := mount.Available()
	out := mountsResponse{Live: live, Why: why, Mounts: []mountView{}}
	project := r.URL.Query().Get("project")
	me := sessionHash(r)
	for _, st := range s.mountBroker().List() {
		if project == "" || st.ProjectID == project {
			out.Mounts = append(out.Mounts, mountView{Status: st, Mine: me != "" && st.Session == me})
		}
	}
	sort.Slice(out.Mounts, func(i, j int) bool { return out.Mounts[i].Created.Before(out.Mounts[j].Created) })
	writeJSON(w, http.StatusOK, out)
}

var mountName = regexp.MustCompile(`^[A-Za-z0-9\p{Han}][A-Za-z0-9\p{Han}._ -]{0,39}$`)

// sessionHash is the signed-in browser the request came from, "" for any
// other credential.
func sessionHash(r *http.Request) string {
	if bearerToken(r) != "" {
		return ""
	}
	tok := auth.TokenFromRequest(r)
	if tok == "" {
		return ""
	}
	return hex.EncodeToString(auth.HashToken(tok))
}

func (s *Server) handleCreateMount(w http.ResponseWriter, r *http.Request) {
	// A mount is the browser that serves it, so only a browser makes one.
	sess := sessionHash(r)
	if sess == "" {
		writeErr(w, http.StatusForbidden, "a folder is mounted from a signed-in browser")
		return
	}
	var req struct {
		Name     string `json:"name"`
		Mode     string `json:"mode"`
		Snapshot bool   `json:"snapshot"`
	}
	if !decode(w, r, &req) {
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if !mountName.MatchString(req.Name) || strings.HasSuffix(req.Name, ".") {
		writeErr(w, http.StatusBadRequest, "a name of letters, digits, spaces, . _ and -, at most 40")
		return
	}
	mode := mount.Mode(req.Mode)
	if mode != mount.ReadOnly && mode != mount.ReadWrite {
		writeErr(w, http.StatusBadRequest, "mode is ro or rw")
		return
	}
	ctx := r.Context()
	p, err := s.DB.GetProject(ctx, chi.URLParam(r, "projectID"))
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	kind := mount.Snapshot
	if live, _ := mount.Available(); live && !req.Snapshot && s.Tmux != nil {
		kind = mount.Live
	}
	dir := filepath.Join(p.Path, ".client", req.Name)
	if err := prepareMountpoint(p.Path, dir); err != nil {
		writeErr(w, http.StatusConflict, err.Error())
		return
	}
	u, _ := currentUserFrom(r)
	spec := mount.Spec{
		ID: id.New(), ProjectID: p.ID, Name: req.Name, Mode: mode, Kind: kind, Dir: dir,
		Session: sess, User: u.Username, Created: time.Now(),
	}
	b := s.mountBroker()
	secret := make([]byte, 24)
	_, _ = rand.Read(secret)
	s.mnt.mu.Lock()
	s.mnt.secrets[spec.ID] = hex.EncodeToString(secret)
	s.mnt.mu.Unlock()
	if err := b.Add(spec, func() { s.unmountFallback(spec) }); err != nil {
		code := http.StatusConflict
		writeErr(w, code, err.Error())
		_ = os.Remove(dir)
		return
	}
	if kind == mount.Live {
		if err := s.startMountd(ctx, spec); err != nil {
			b.End(spec.ID, "mountd")
			writeErr(w, http.StatusInternalServerError, "could not start the mount: "+err.Error())
			return
		}
	}
	excludeClientDir(p.Path)
	s.audit(ctx, "mount.started", u.Username, s.clientIP(r), spec.ProjectID+"/"+spec.Name+" "+string(mode)+" "+string(kind))
	st, _ := b.Get(spec.ID)
	writeJSON(w, http.StatusCreated, mountView{Status: st, Mine: true})
}

// prepareMountpoint makes <project>/.client/<name>, refusing one that is
// there with something in it: a mount over somebody's files hides them,
// and a snapshot into them mixes two folders.
func prepareMountpoint(project, dir string) error {
	parent := filepath.Dir(dir)
	if fi, err := os.Lstat(parent); err == nil && fi.Mode()&fs.ModeSymlink != 0 {
		return errors.New(".client is a link; the folder is not mounted through it")
	}
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return err
	}
	if fi, err := os.Lstat(dir); err == nil {
		if !fi.IsDir() || fi.Mode()&fs.ModeSymlink != 0 {
			return errors.New(dir + " is there and is not an empty folder")
		}
		ents, err := os.ReadDir(dir)
		if err != nil {
			// A FUSE mount whose mountd is gone answers ENOTCONN here.
			return errors.New(dir + " is in use")
		}
		if len(ents) > 0 {
			return errors.New(dir + " is there and is not empty")
		}
		return nil
	}
	return os.Mkdir(dir, 0o755)
}

// excludeClientDir keeps .client out of git without touching .gitignore,
// which is the project's and would show up in a diff.
func excludeClientDir(project string) {
	gitDir := filepath.Join(project, ".git")
	if fi, err := os.Stat(gitDir); err != nil || !fi.IsDir() {
		return
	}
	path := filepath.Join(gitDir, "info", "exclude")
	raw, _ := os.ReadFile(path)
	for _, l := range strings.Split(string(raw), "\n") {
		if strings.TrimSpace(l) == "/.client/" {
			return
		}
	}
	_ = os.MkdirAll(filepath.Dir(path), 0o755)
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	prefix := ""
	if len(raw) > 0 && !strings.HasSuffix(string(raw), "\n") {
		prefix = "\n"
	}
	_, _ = f.WriteString(prefix + "# vibepanel: folders mounted from a browser's machine\n/.client/\n")
}

// startMountd starts `vibepanel mountd` through tmux, so it is in the
// sessions' mount namespace and outlives the panel.
func (s *Server) startMountd(ctx context.Context, sp mount.Spec) error {
	s.mnt.mu.Lock()
	secret := s.mnt.secrets[sp.ID]
	s.mnt.mu.Unlock()
	if err := os.MkdirAll(s.mountsDir(), 0o700); err != nil {
		return err
	}
	secretFile := filepath.Join(s.mountsDir(), sp.ID+".secret")
	if err := os.WriteFile(secretFile, []byte(secret), 0o600); err != nil {
		return err
	}
	logFile := filepath.Join(s.mountsDir(), sp.ID+".log")
	_ = os.Remove(logFile)
	if err := s.Tmux.RunBackground(ctx, []string{
		selfBinary(), "mountd",
		"--socket", s.mountSocket(), "--id", sp.ID, "--secret-file", secretFile,
		"--dir", sp.Dir, "--mode", string(sp.Mode), "--name", sp.Name, "--log", logFile,
	}); err != nil {
		return err
	}
	// mountd connects once the kernel has the mount. One that has not
	// connected in mountdWait failed to mount -- no /dev/fuse in a
	// container, fusermount3 refused under NoNewPrivileges -- and the
	// folder ends now with the reason, rather than sitting at connecting
	// for the five minutes a stalled tab gets.
	life := s.mountsLife()
	go func() {
		select {
		case <-life.Done():
			return
		case <-time.After(mountdWait):
		}
		s.mnt.mu.Lock()
		seen := !s.mnt.mountdAt[sp.ID].IsZero()
		s.mnt.mu.Unlock()
		if st, ok := s.mountBroker().Get(sp.ID); ok && st.State != mount.Ended && !seen {
			why, _ := os.ReadFile(logFile)
			s.Log.Warn("mount failed", "mount", sp.ID, "dir", sp.Dir, "why", strings.TrimSpace(string(why)))
			s.mountBroker().End(sp.ID, "mount-failed")
		}
	}()
	return nil
}

// mountdWait is how long mountd has to mount and connect.
var mountdWait = 15 * time.Second

// unmountFallback is what ending a mount does after mountd has been told:
// for a live one whose mountd is not connected, unmount it from the
// sessions' namespace; then take away the empty mountpoint, and a
// snapshot's copy.
func (s *Server) unmountFallback(sp mount.Spec) {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if sp.Kind == mount.Live {
			time.Sleep(time.Second)
			if s.Tmux != nil {
				_ = s.Tmux.RunBackground(ctx, []string{"fusermount3", "-uz", sp.Dir})
			}
			for i := 0; i < 20; i++ {
				if os.Remove(sp.Dir) == nil {
					break
				}
				time.Sleep(250 * time.Millisecond)
			}
		} else {
			// The copy is the laptop's files on this machine; it goes with
			// the mount. Only inside .client, only if not a mountpoint.
			if strings.Contains(sp.Dir, string(filepath.Separator)+".client"+string(filepath.Separator)) {
				_ = os.RemoveAll(sp.Dir)
			}
		}
		s.mnt.mu.Lock()
		delete(s.mnt.secrets, sp.ID)
		delete(s.mnt.manifests, sp.ID)
		s.mnt.mu.Unlock()
		_ = os.Remove(filepath.Join(s.mountsDir(), sp.ID+".secret"))
	}()
}

func (s *Server) ownMount(w http.ResponseWriter, r *http.Request) (mount.Spec, bool) {
	sp, ok := s.mountBroker().Spec(chi.URLParam(r, "mountID"))
	if !ok {
		writeErr(w, http.StatusNotFound, "no such mount")
	}
	return sp, ok
}

func (s *Server) handleEndMount(w http.ResponseWriter, r *http.Request) {
	sp, ok := s.ownMount(w, r)
	if !ok {
		return
	}
	s.mountBroker().End(sp.ID, "owner")
	if u, ok := currentUserFrom(r); ok {
		s.audit(r.Context(), "mount.ended", u.Username, s.clientIP(r), sp.ProjectID+"/"+sp.Name)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleMountChanges(w http.ResponseWriter, r *http.Request) {
	sp, ok := s.ownMount(w, r)
	if !ok {
		return
	}
	out := map[string]any{"log": emptyIfNil(s.mountBroker().Changes(sp.ID))}
	if sp.Kind == mount.Snapshot {
		out["changed"] = s.snapshotChanged(sp)
	}
	writeJSON(w, http.StatusOK, out)
}

// ─── the socket ───────────────────────────────────────────────────────────

type wsTab struct {
	c   *websocket.Conn
	ctx context.Context
	mu  sync.Mutex
}

func (t *wsTab) Send(req mount.Request) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	ctx, cancel := context.WithTimeout(t.ctx, 10*time.Second)
	defer cancel()
	raw, _ := json.Marshal(req)
	return t.c.Write(ctx, websocket.MessageText, raw)
}

func (t *wsTab) Close(reason string) { t.c.Close(websocket.StatusNormalClosure, "ended:"+reason) }

// handleMountSocket is the tab serving a folder.
func (s *Server) handleMountSocket(w http.ResponseWriter, r *http.Request) {
	// Off --allow-from is off: this route is not behind RequireAuth, which
	// is where every other route gets that check.
	if s.refuseAddress(r.Context(), w, r) {
		return
	}
	// The browser that made the mount and nothing else: not an API token,
	// a seat, a share link or a plugin's credential, whatever cookie or
	// header carries it.
	u, ok, err := s.currentUserBySessionOnly(r)
	if err != nil || !ok {
		writeErr(w, http.StatusUnauthorized, "sign in")
		return
	}
	sp, found := s.mountBroker().Spec(chi.URLParam(r, "mountID"))
	if !found || sp.Session != sessionHash(r) {
		writeErr(w, http.StatusNotFound, "no such mount for this browser")
		return
	}
	// No OriginPatterns: coder/websocket accepts only a handshake whose
	// Origin is this host, so another site cannot open it with the cookie.
	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionContextTakeover})
	if err != nil {
		return
	}
	c.SetReadLimit(int64(mount.DefaultLimits.MaxRead)*2 + 64<<10)
	ctx := r.Context()
	tab := &wsTab{c: c, ctx: ctx}
	b := s.mountBroker()
	detach, err := b.Attach(sp.ID, tab)
	if err != nil {
		c.Close(websocket.StatusPolicyViolation, "ended")
		return
	}
	defer detach()
	s.audit(ctx, "mount.served", u.Username, s.clientIP(r), sp.ProjectID+"/"+sp.Name)
	for {
		_, raw, err := c.Read(ctx)
		if err != nil {
			return
		}
		var resp mount.Response
		if json.Unmarshal(raw, &resp) != nil {
			continue
		}
		b.Deliver(sp.ID, resp)
	}
}

// ─── snapshots ────────────────────────────────────────────────────────────

const snapshotMaxFile = 64 << 20

func (s *Server) snapshotMount(w http.ResponseWriter, r *http.Request) (mount.Spec, *os.Root, string, bool) {
	sp, ok := s.ownMount(w, r)
	if !ok {
		return sp, nil, "", false
	}
	if sp.Kind != mount.Snapshot {
		writeErr(w, http.StatusConflict, "this folder is live, not a copy")
		return sp, nil, "", false
	}
	if sp.Session != sessionHash(r) {
		writeErr(w, http.StatusForbidden, "only the browser that mounted it fills its copy")
		return sp, nil, "", false
	}
	if st, _ := s.mountBroker().Get(sp.ID); st.State == mount.Ended {
		writeErr(w, http.StatusGone, "this folder was unmounted")
		return sp, nil, "", false
	}
	p, err := mount.CleanPath(r.URL.Query().Get("path"))
	if err != nil || p == "" {
		writeErr(w, http.StatusBadRequest, "path is a clean path inside the folder")
		return sp, nil, "", false
	}
	// os.Root: every open is relative to the copy's directory and cannot
	// leave it, whatever a session has made of the tree since -- a link
	// planted in the copy is not followed out of it.
	root, err := os.OpenRoot(sp.Dir)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return sp, nil, "", false
	}
	return sp, root, p, true
}

// handleSnapshotPut writes one file of the copy, as the tab read it.
func (s *Server) handleSnapshotPut(w http.ResponseWriter, r *http.Request) {
	sp, root, p, ok := s.snapshotMount(w, r)
	if !ok {
		return
	}
	defer root.Close()
	if dir := filepath.Dir(filepath.FromSlash(p)); dir != "." {
		if err := root.MkdirAll(dir, 0o755); err != nil {
			writeErr(w, http.StatusConflict, err.Error())
			return
		}
	}
	mode := os.FileMode(0o644)
	if sp.Mode == mount.ReadOnly {
		mode = 0o444
	}
	_ = root.Remove(filepath.FromSlash(p))
	f, err := root.OpenFile(filepath.FromSlash(p), os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		writeErr(w, http.StatusConflict, err.Error())
		return
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), http.MaxBytesReader(w, r.Body, snapshotMaxFile))
	f.Close()
	if err != nil {
		_ = root.Remove(filepath.FromSlash(p))
		writeErr(w, http.StatusRequestEntityTooLarge, "a file in a copy is at most 64 MiB")
		return
	}
	s.mnt.mu.Lock()
	m := s.mnt.manifests[sp.ID]
	if m == nil {
		m = map[string]string{}
		s.mnt.manifests[sp.ID] = m
	}
	m[p] = hex.EncodeToString(h.Sum(nil))
	s.mnt.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{"path": p, "size": n})
}

// handleSnapshotGet reads one file of the copy as the sessions left it,
// for bringing a change back to the laptop.
func (s *Server) handleSnapshotGet(w http.ResponseWriter, r *http.Request) {
	_, root, p, ok := s.snapshotMount(w, r)
	if !ok {
		return
	}
	defer root.Close()
	f, err := root.Open(filepath.FromSlash(p))
	if err != nil {
		writeErr(w, http.StatusNotFound, "no such file in the copy")
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = io.Copy(w, io.LimitReader(f, snapshotMaxFile))
}

// handleSnapshotDone marks the copy complete: the sessions can use it.
func (s *Server) handleSnapshotDone(w http.ResponseWriter, r *http.Request) {
	sp, ok := s.ownMount(w, r)
	if !ok {
		return
	}
	if sp.Kind != mount.Snapshot || sp.Session != sessionHash(r) {
		writeErr(w, http.StatusConflict, "not this browser's copy")
		return
	}
	s.mountBroker().Ready(sp.ID)
	s.persistMounts()
	st, _ := s.mountBroker().Get(sp.ID)
	writeJSON(w, http.StatusOK, st)
}

// snapshotChanged is every file of the copy that is not what was
// uploaded: changed, added, or gone. Read on demand, from the page's
// changes view, never on a poll.
func (s *Server) snapshotChanged(sp mount.Spec) []map[string]string {
	s.mnt.mu.Lock()
	manifest := map[string]string{}
	for k, v := range s.mnt.manifests[sp.ID] {
		manifest[k] = v
	}
	s.mnt.mu.Unlock()
	out := []map[string]string{}
	seen := map[string]bool{}
	root, err := os.OpenRoot(sp.Dir)
	if err != nil {
		return out
	}
	defer root.Close()
	_ = fs.WalkDir(root.FS(), ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || len(out) > 2000 {
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		seen[p] = true
		f, err := root.Open(p)
		if err != nil {
			return nil
		}
		h := sha256.New()
		_, _ = io.Copy(h, io.LimitReader(f, snapshotMaxFile))
		f.Close()
		sum := hex.EncodeToString(h.Sum(nil))
		switch was, ok := manifest[p]; {
		case !ok:
			out = append(out, map[string]string{"path": p, "change": "added"})
		case was != sum:
			out = append(out, map[string]string{"path": p, "change": "changed"})
		}
		return nil
	})
	for p := range manifest {
		if !seen[p] {
			out = append(out, map[string]string{"path": p, "change": "removed"})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i]["path"] < out[j]["path"] })
	return out
}

// ─── a session's side ────────────────────────────────────────────────────

type sessionMount struct {
	Name  string      `json:"name"`
	Path  string      `json:"path"`
	Mode  mount.Mode  `json:"mode"`
	Kind  mount.Kind  `json:"kind"`
	State mount.State `json:"state"`
}

// mountsFor is what a session in a project is told about its folders:
// the name, the path relative to the project, the mode, and whether it
// is answering. Not who mounted it or from where.
func (s *Server) mountsFor(projectID string) []sessionMount {
	out := []sessionMount{}
	if s.mnt.broker == nil {
		return out
	}
	for _, st := range s.mnt.broker.List() {
		if st.ProjectID != projectID || st.State == mount.Ended {
			continue
		}
		out = append(out, sessionMount{Name: st.Name, Path: ".client/" + st.Name, Mode: st.Mode, Kind: st.Kind, State: st.State})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}
