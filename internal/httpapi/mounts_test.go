package httpapi

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/jiangmuran/vibepanel/internal/auth"
	"github.com/jiangmuran/vibepanel/internal/hooks"
	"github.com/jiangmuran/vibepanel/internal/mount"
	"github.com/jiangmuran/vibepanel/internal/store"
)

func makeMount(t *testing.T, ts *httptest.Server, projectID, body string) mount.Status {
	t.Helper()
	code, b := doJSON(t, ts, http.MethodPost, "/api/projects/"+projectID+"/mounts", body)
	if code != http.StatusCreated {
		t.Fatalf("mount %s: %d %s", body, code, b)
	}
	var st mount.Status
	if err := json.Unmarshal(b, &st); err != nil {
		t.Fatal(err)
	}
	return st
}

func mountWS(ts *httptest.Server, id string, header http.Header) (*websocket.Conn, int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, res, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(ts.URL, "http")+"/ws/mount/"+id, &websocket.DialOptions{HTTPHeader: header})
	code := 0
	if res != nil {
		code = res.StatusCode
	}
	return c, code, err
}

func cookieHeader(t *testing.T, c *http.Client, ts *httptest.Server) http.Header {
	t.Helper()
	u, _ := url.Parse(ts.URL)
	h := http.Header{}
	for _, k := range c.Jar.Cookies(u) {
		h.Add("Cookie", k.Name+"="+k.Value)
	}
	return h
}

// TestOnlyTheBrowserThatMountedServesIt: the socket a tab serves a folder
// on takes the cookie of the browser session that made the mount, and
// nothing else -- not an API token, not another browser of the same
// owner, not a page on another site carrying the cookie.
func TestOnlyTheBrowserThatMountedServesIt(t *testing.T) {
	ts, srv := newTestServer(t)
	project := postJSON[store.Project](t, ts, "/api/projects", `{"path":"`+t.TempDir()+`","name":"p"}`)
	st := makeMount(t, ts, project.ID, `{"name":"laptop","mode":"ro","snapshot":true}`)

	tok := mintToken(t, srv, "script")
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/projects/"+project.ID+"/mounts", strings.NewReader(`{"name":"x","mode":"ro","snapshot":true}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+tok)
	if res, err := anonymousClient(t).Do(req); err != nil || res.StatusCode != http.StatusForbidden {
		t.Errorf("an API token made a mount: %v %v", res.StatusCode, err)
	}

	if _, code, err := mountWS(ts, st.ID, nil); err == nil || code != http.StatusUnauthorized {
		t.Errorf("no credential: %d %v", code, err)
	}
	if _, code, err := mountWS(ts, st.ID, http.Header{"Authorization": {"Bearer " + tok}}); err == nil || code != http.StatusUnauthorized {
		t.Errorf("an API token on the socket: %d %v", code, err)
	}
	mine := cookieHeader(t, ts.Client(), ts)
	withTok := mine.Clone()
	withTok.Set("Authorization", "Bearer "+tok)
	if _, _, err := mountWS(ts, st.ID, withTok); err == nil {
		t.Errorf("a token beside the cookie was let through")
	}
	other := secondBrowser(t, ts, srv, "another browser")
	if _, code, err := mountWS(ts, st.ID, cookieHeader(t, other, ts)); err == nil || code != http.StatusNotFound {
		t.Errorf("another browser of the same owner: %d %v", code, err)
	}
	if res, err := other.Get(ts.URL + "/api/mounts"); err == nil {
		var seen mountsResponse
		_ = json.NewDecoder(res.Body).Decode(&seen)
		res.Body.Close()
		if len(seen.Mounts) != 1 || seen.Mounts[0].Mine {
			t.Errorf("another browser is told the folder is its own: %+v", seen.Mounts)
		}
	}
	foreign := mine.Clone()
	foreign.Set("Origin", "https://evil.example")
	if _, _, err := mountWS(ts, st.ID, foreign); err == nil {
		t.Errorf("a page on another site opened the socket with the cookie")
	}
	// The list never carries the key the browser's session is looked up by.
	_, listBody := doJSON(t, ts, http.MethodGet, "/api/mounts", "")
	u, _ := url.Parse(ts.URL)
	for _, ck := range ts.Client().Jar.Cookies(u) {
		if ck.Name == auth.CookieName && strings.Contains(string(listBody), hex.EncodeToString(auth.HashToken(ck.Value))) {
			t.Fatalf("the mount list carries the session hash: %s", listBody)
		}
	}
	if !strings.Contains(string(listBody), `"mine":true`) {
		t.Errorf("the browser that made it is not told it is its own: %s", listBody)
	}
	c, _, err := mountWS(ts, st.ID, mine)
	if err != nil {
		t.Fatalf("the browser that mounted it: %v", err)
	}
	c.Close(websocket.StatusNormalClosure, "")
}

// TestACopyStaysInsideItsFolderAndSaysWhatChanged: a snapshot's files
// land in .client/<name> and nowhere else, whatever path is asked for or
// a session has planted there; the changes view names what the sessions
// changed, added and removed; unmounting takes the copy away.
func TestACopyStaysInsideItsFolderAndSaysWhatChanged(t *testing.T) {
	ts, srv := newTestServer(t)
	proj := t.TempDir()
	if err := os.MkdirAll(filepath.Join(proj, ".git", "info"), 0o755); err != nil {
		t.Fatal(err)
	}
	project := postJSON[store.Project](t, ts, "/api/projects", `{"path":"`+proj+`","name":"p"}`)
	st := makeMount(t, ts, project.ID, `{"name":"laptop","mode":"rw","snapshot":true}`)
	if st.Kind != mount.Snapshot || st.Dir != filepath.Join(proj, ".client", "laptop") {
		t.Fatalf("%+v", st)
	}
	put := func(p, body string) int {
		t.Helper()
		req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/mounts/"+st.ID+"/files?path="+url.QueryEscape(p), strings.NewReader(body))
		res, err := ts.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		return res.StatusCode
	}
	for p, body := range map[string]string{"a.txt": "one", "src/b.txt": "two", "src/c.txt": "three"} {
		if code := put(p, body); code != http.StatusOK {
			t.Fatalf("put %s: %d", p, code)
		}
	}
	for _, p := range []string{"../escape.txt", "/etc/x", "src/../../x", ""} {
		if code := put(p, "x"); code != http.StatusBadRequest {
			t.Errorf("put %q: %d", p, code)
		}
	}
	// A link a session planted in the copy is not followed out of it.
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(st.Dir, "out")); err != nil {
		t.Fatal(err)
	}
	if code := put("out/pwned.txt", "x"); code == http.StatusOK {
		t.Errorf("a write followed a link out of the copy")
	}
	if _, err := os.Stat(filepath.Join(outside, "pwned.txt")); err == nil {
		t.Fatal("a file landed outside the copy")
	}
	_ = os.Remove(filepath.Join(st.Dir, "out"))
	if code, _ := doJSON(t, ts, http.MethodPost, "/api/mounts/"+st.ID+"/snapshot", `{}`); code != http.StatusOK {
		t.Fatalf("done: %d", code)
	}
	if got, _ := srv.mountBroker().Get(st.ID); got.State != mount.LiveState {
		t.Fatalf("a finished copy is %s", got.State)
	}
	if raw, _ := os.ReadFile(filepath.Join(proj, ".git", "info", "exclude")); !strings.Contains(string(raw), "/.client/") {
		t.Errorf(".client is not kept out of git: %q", raw)
	}

	// What the sessions did to the copy.
	_ = os.WriteFile(filepath.Join(st.Dir, "a.txt"), []byte("ONE"), 0o644)
	_ = os.WriteFile(filepath.Join(st.Dir, "src", "new.txt"), []byte("new"), 0o644)
	_ = os.Remove(filepath.Join(st.Dir, "src", "c.txt"))
	code, b := doJSON(t, ts, http.MethodGet, "/api/mounts/"+st.ID+"/changes", "")
	var ch struct {
		Changed []map[string]string `json:"changed"`
	}
	if code != http.StatusOK || json.Unmarshal(b, &ch) != nil {
		t.Fatalf("%d %s", code, b)
	}
	got := map[string]string{}
	for _, c := range ch.Changed {
		got[c["path"]] = c["change"]
	}
	if got["a.txt"] != "changed" || got["src/new.txt"] != "added" || got["src/c.txt"] != "removed" || len(got) != 3 {
		t.Fatalf("changes: %v", got)
	}
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/mounts/"+st.ID+"/files?path=a.txt", nil)
	res, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	_, _ = buf.ReadFrom(res.Body)
	res.Body.Close()
	if buf.String() != "ONE" || res.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("bringing a.txt back: %q %v", buf.String(), res.Header)
	}

	// The session's view: the name and path, not who or from where.
	sess := postJSON[store.Session](t, ts, "/api/sessions", `{"projectId":"`+project.ID+`","command":["sleep","60"]}`)
	root, _ := srv.HookToken(t.Context())
	status, body := meCall(t, ts, http.MethodGet, "/api/me/v1/mounts", sess.ID, hooks.ReportToken(root, sess.ID), "")
	if status != http.StatusOK || !strings.Contains(string(body), `".client/laptop"`) || strings.Contains(string(body), "tester") {
		t.Fatalf("me/v1/mounts: %d %s", status, body)
	}

	// The brief a session starts with says so, and a session of another
	// project is told nothing.
	row, _ := srv.DB.GetSession(t.Context(), sess.ID)
	if brief := srv.sessionBrief(t.Context(), row); !strings.Contains(brief, ".client/laptop (writable, changes land on their computer, a copy)") {
		t.Errorf("the brief: %s", brief)
	}
	elsewhere := postJSON[store.Project](t, ts, "/api/projects", `{"path":"`+t.TempDir()+`","name":"q"}`)
	other := postJSON[store.Session](t, ts, "/api/sessions", `{"projectId":"`+elsewhere.ID+`","command":["sleep","60"]}`)
	orow, _ := srv.DB.GetSession(t.Context(), other.ID)
	if brief := srv.sessionBrief(t.Context(), orow); strings.Contains(brief, ".client") {
		t.Errorf("another project's session was told: %s", brief)
	}
	if status, body := meCall(t, ts, http.MethodGet, "/api/me/v1/mounts", other.ID, hooks.ReportToken(root, other.ID), ""); status != http.StatusOK || string(body) != "[]\n" {
		t.Errorf("another project's session lists: %d %q", status, body)
	}

	if code, _ := doJSON(t, ts, http.MethodDelete, "/api/mounts/"+st.ID, ""); code != http.StatusNoContent {
		t.Fatalf("unmount: %d", code)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(st.Dir); os.IsNotExist(err) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the copy outlived its mount")
		}
		time.Sleep(50 * time.Millisecond)
	}
	if code := put("a.txt", "x"); code != http.StatusGone {
		t.Errorf("a put after unmounting: %d", code)
	}
}

// TestSigningOutEndsTheMount: the mount is the browser; the browser gone
// is the mount gone.
func TestSigningOutEndsTheMount(t *testing.T) {
	ts, srv := newTestServer(t)
	project := postJSON[store.Project](t, ts, "/api/projects", `{"path":"`+t.TempDir()+`","name":"p"}`)
	st := makeMount(t, ts, project.ID, `{"name":"laptop","mode":"ro","snapshot":true}`)
	u, _ := url.Parse(ts.URL)
	for _, c := range ts.Client().Jar.Cookies(u) {
		if c.Name == auth.CookieName {
			if err := srv.DB.DeleteAuthSession(t.Context(), auth.HashToken(c.Value)); err != nil {
				t.Fatal(err)
			}
		}
	}
	srv.endSignedOutMounts(t.Context())
	if got, _ := srv.mountBroker().Get(st.ID); got.State != mount.Ended || got.Reason != "signed-out" {
		t.Fatalf("after signing out: %s %s", got.State, got.Reason)
	}
}

// TestAFolderIsNotMountedOverFiles: a mountpoint with something in it is
// refused, since a mount hides what is under it.
func TestAFolderIsNotMountedOverFiles(t *testing.T) {
	ts, _ := newTestServer(t)
	proj := t.TempDir()
	if err := os.MkdirAll(filepath.Join(proj, ".client", "laptop"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(proj, ".client", "laptop", "keep.txt"), []byte("mine"), 0o644); err != nil {
		t.Fatal(err)
	}
	project := postJSON[store.Project](t, ts, "/api/projects", `{"path":"`+proj+`","name":"p"}`)
	if code, _ := doJSON(t, ts, http.MethodPost, "/api/projects/"+project.ID+"/mounts", `{"name":"laptop","mode":"ro","snapshot":true}`); code != http.StatusConflict {
		t.Fatalf("over a folder with files in it: %d", code)
	}
	for _, name := range []string{"../up", ".hidden", "a/b", "", strings.Repeat("x", 41)} {
		if code, _ := doJSON(t, ts, http.MethodPost, "/api/projects/"+project.ID+"/mounts", `{"name":"`+name+`","mode":"ro","snapshot":true}`); code != http.StatusBadRequest {
			t.Errorf("name %q: %d", name, code)
		}
	}
	for i := range 4 {
		makeMount(t, ts, project.ID, `{"name":"m`+string(rune('0'+i))+`","mode":"ro","snapshot":true}`)
	}
	if code, _ := doJSON(t, ts, http.MethodPost, "/api/projects/"+project.ID+"/mounts", `{"name":"fifth","mode":"ro","snapshot":true}`); code != http.StatusConflict {
		t.Fatalf("a fifth folder: %d", code)
	}
}
