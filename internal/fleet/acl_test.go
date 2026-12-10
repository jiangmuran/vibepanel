package fleet

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

// entryFor reads uid's named entry on a path, from the real file system.
func entryFor(t *testing.T, path, name string, uid uint32) (uint16, bool) {
	t.Helper()
	fd, err := unix.Open(path, unix.O_PATH|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	es, _, err := getACL(fd, name)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range es {
		if e.tag == aclUser && e.id == uid {
			return e.perm, true
		}
	}
	return 0, false
}

func maskOf(t *testing.T, path string) (uint16, bool) {
	t.Helper()
	fd, err := unix.Open(path, unix.O_PATH|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	es, _, _ := getACL(fd, aclAccess)
	for _, e := range es {
		if e.tag == aclMask {
			return e.perm, true
		}
	}
	return 0, false
}

func TestTheTreeWalkNeverLeavesTheTree(t *testing.T) {
	root := t.TempDir()
	vol := filepath.Join(root, "vol")
	outside := filepath.Join(root, "outside")
	for _, d := range []string{filepath.Join(vol, "sub"), outside} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	files := map[string]os.FileMode{
		filepath.Join(vol, "sub", "plain"): 0o644,
		filepath.Join(vol, "run.sh"):       0o755,
		filepath.Join(outside, "secret"):   0o644,
	}
	for f, m := range files {
		if err := os.WriteFile(f, []byte("x"), m); err != nil {
			t.Fatal(err)
		}
		os.Chmod(f, m)
	}
	// What a writer of the volume would plant: links out of it.
	if err := os.Symlink(outside, filepath.Join(vol, "escape")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "secret"), filepath.Join(vol, "sub", "secret")); err != nil {
		t.Fatal(err)
	}
	const uid = 65534
	if _, err := TreeACL(vol, uid, Write, true); err != nil {
		if errors.Is(err, unix.EOPNOTSUPP) || errors.Is(err, unix.ENOTSUP) {
			t.Skip("no POSIX ACLs on the temporary directory's file system")
		}
		t.Fatal(err)
	}
	for _, p := range []string{outside, filepath.Join(outside, "secret")} {
		if _, ok := entryFor(t, p, aclAccess, uid); ok {
			t.Errorf("%s, reached through a link in the volume, was given an entry", p)
		}
	}
	if _, ok := entryFor(t, outside, aclDefault, uid); ok {
		t.Error("the directory a link points at got a default entry")
	}
	want := map[string]uint16{vol: 7, filepath.Join(vol, "sub"): 7, filepath.Join(vol, "sub", "plain"): 6, filepath.Join(vol, "run.sh"): 7}
	for p, perm := range want {
		got, ok := entryFor(t, p, aclAccess, uid)
		if !ok || got != perm {
			t.Errorf("%s: entry %o, want %o", p, got, perm)
		}
	}
	if p, ok := entryFor(t, filepath.Join(vol, "sub"), aclDefault, uid); !ok || p != 7 {
		t.Error("a directory in the volume has no default entry, so the next file made there is not shared")
	}
	if again, err := TreeACL(vol, uid, Write, false); err != nil || again {
		t.Errorf("a second walk would change something (%v, %v)", again, err)
	}

	// A file somebody makes in the volume afterwards inherits the entry from
	// the default ACL -- rwx, a directory's -- under a mask from its own
	// mode. What that lets uid do is what Write gives, so it is not a change:
	// a volume in use must not be rewritten by every apply.
	for name, mode := range map[string]uint32{"made-later": 0o644, "object": 0o444} {
		fd, err := unix.Open(filepath.Join(vol, "sub", name), unix.O_CREAT|unix.O_WRONLY|unix.O_CLOEXEC, mode)
		if err != nil {
			t.Fatal(err)
		}
		unix.Close(fd)
	}
	if p, ok := entryFor(t, filepath.Join(vol, "sub", "object"), aclAccess, uid); !ok || p != 7 {
		t.Fatalf("the new file's inherited entry is %o, %v; this test is about an rwx one", p, ok)
	}
	if again, err := TreeACL(vol, uid, Write, false); err != nil || again {
		t.Errorf("files made under the default ACL are seen as a change (%v, %v)", again, err)
	}

	// Write to read on a file whose mask already hides write is still a
	// change: the entry keeps w, and the next chmod g+w would hand it back.
	narrow := filepath.Join(vol, "sub", "narrow")
	if err := os.WriteFile(narrow, []byte("n"), 0o644); err != nil {
		t.Fatal(err)
	}
	os.Chmod(narrow, 0o644)
	if _, err := TreeACL(vol, uid, Write, true); err != nil {
		t.Fatal(err)
	}
	if _, err := TreeACL(vol, uid, Read, true); err != nil {
		t.Fatal(err)
	}
	if p, _ := entryFor(t, narrow, aclAccess, uid); p&2 != 0 {
		t.Errorf("moved to read, the entry on a 0644 file kept write (%o): a chmod g+w gives it back", p)
	}
	if _, err := TreeACL(vol, uid, Write, true); err != nil {
		t.Fatal(err)
	}

	// Read is narrower and is a change.
	if need, _ := TreeACL(vol, uid, Read, false); !need {
		t.Error("going from write to read is not seen as a change")
	}

	// A file its author made private keeps its mask: the new entry is there,
	// and does not widen what the author's mode allows.
	private := filepath.Join(vol, "key")
	if err := os.WriteFile(private, []byte("k"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := TreeACL(vol, uid, Write, true); err != nil {
		t.Fatal(err)
	}
	if m, ok := maskOf(t, private); !ok || m&6 != 0 {
		t.Errorf("a 0600 file's mask was widened to %o", m)
	}

	if _, err := TreeACL(vol, uid, Private, true); err != nil {
		t.Fatal(err)
	}
	for p := range want {
		if _, ok := entryFor(t, p, aclAccess, uid); ok {
			t.Errorf("%s still has an entry after it was taken back", p)
		}
	}
	if need, err := TreeACL(vol, uid, Private, false); err != nil || need {
		t.Errorf("taking back twice would change something (%v, %v)", need, err)
	}

	// The top itself must not be a link.
	link := filepath.Join(root, "link")
	_ = os.Symlink(vol, link)
	if _, err := TreeACL(link, uid, Read, true); err == nil {
		t.Error("a shared path that is a symlink was walked")
	}
}

func TestTheKeyProxyRefusesDotSegments(t *testing.T) {
	for _, p := range []string{"v1/messages", "v1/models/x"} {
		if !cleanPath(p) {
			t.Errorf("%q refused", p)
		}
	}
	for _, p := range []string{"../key/generate", "v1/../../admin", "v1//x", "./v1", "v1/%2e%2e/x", `v1\..\x`} {
		if cleanPath(p) {
			t.Errorf("%q accepted", p)
		}
	}
	h := testHost(t)
	b := &Broker{}
	b.SetPolicy(&Policy{byToken: map[[32]byte]*Desired{}, accounts: map[string]brokerAccount{}})
	_ = h
	req := httptest.NewRequest(http.MethodPost, "/a/acct/x", nil)
	req.URL.Path = "/a/acct/../../key/generate"
	w := httptest.NewRecorder()
	b.ServeHTTP(w, req)
	if w.Code != http.StatusBadRequest {
		t.Errorf("a dot-segment path answered %d", w.Code)
	}
}

func TestAPrettyPrintedResponseIsCounted(t *testing.T) {
	var in, out int64
	body := "{\n  \"id\": \"x\",\n  \"usage\": {\n    \"prompt_tokens\": 12,\n    \"completion_tokens\": 34\n  }\n}\n"
	m := &meterBody{rc: io.NopCloser(strings.NewReader(body)), whole: true, done: func(i, o int64) { in, out = i, o }}
	_, _ = io.ReadAll(m)
	m.Close()
	if in != 12 || out != 34 {
		t.Errorf("counted %d in, %d out from a pretty-printed body", in, out)
	}
}

func TestAnEmptyAllowListAndABadDomainAreRefused(t *testing.T) {
	h := testHost(t)
	pr, err := ParseProfile([]byte("[network]\negress = \"allow-list\"\n"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Resolve(h, "x", pr); err == nil {
		t.Error("an allow-list with nothing on it was accepted")
	}
	for _, d := range []string{"panel.example.com;\n}", "a b.com", "panel.example.com { }", "x"} {
		h2 := *h
		h2.Domain = d
		if h2.Validate() == nil {
			t.Errorf("domain %q accepted", d)
		}
	}
	h2 := *h
	h2.Domain = "panel.example.com"
	if err := h2.Validate(); err != nil {
		t.Errorf("a plain domain refused: %v", err)
	}
	h3 := *h
	h3.Accounts = map[string]Account{"a": {Kind: "anthropic", KeyFile: "/home/me/key"}}
	if h3.Validate() == nil {
		t.Error("a key under /home, which the host daemon cannot see, was accepted")
	}
}

func TestOneBrokenProfileDoesNotStopTheDaemon(t *testing.T) {
	dir := t.TempDir()
	p := Paths{Etc: filepath.Join(dir, "etc"), State: filepath.Join(dir, "state"), Units: dir}
	must := func(path, body string) {
		if err := WriteAtomic(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	must(p.HostFile(), "")
	must(p.ProfileFile("good"), "preset = \"team\"\n")
	must(p.ProfileFile("broken"), "egres = \"none\"\n")
	st := &State{Instances: map[string]*InstanceState{
		"good":   {Port: 19100, Token: "vpf_good"},
		"broken": {Port: 19101, Token: "vpf_broken"},
	}}
	must(p.StateFile(), string(st.Marshal()))
	pol, err := LoadPolicy(p)
	if err != nil {
		t.Fatalf("one broken profile stopped the daemon: %v", err)
	}
	if pol.Instance("vpf_good") == nil {
		t.Error("the good instance lost its token because another profile broke")
	}
	if pol.Instance("vpf_broken") != nil {
		t.Error("the broken profile's token still works")
	}
	if len(pol.Skipped) != 1 {
		t.Errorf("skipped %v", pol.Skipped)
	}
}

// A tree deeper than the walk goes is an error that says so, not a recursion
// as deep as a volume's writer cares to make it.
func TestTheTreeWalkHasABottom(t *testing.T) {
	old := maxTreeDepth
	maxTreeDepth = 3
	defer func() { maxTreeDepth = old }()
	root := filepath.Join(t.TempDir(), "vol")
	if err := os.MkdirAll(filepath.Join(root, "a", "b", "c", "d", "e"), 0o755); err != nil {
		t.Fatal(err)
	}
	_, err := TreeACL(root, os.Getuid()+1, Read, true)
	if err == nil || !strings.Contains(err.Error(), "deep") {
		t.Fatalf("a tree deeper than the bottom: %v", err)
	}
	shallow := filepath.Join(t.TempDir(), "vol")
	if err := os.MkdirAll(filepath.Join(shallow, "a", "b"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := TreeACL(shallow, os.Getuid()+1, Read, true); err != nil {
		t.Errorf("a tree above the bottom: %v", err)
	}
}
