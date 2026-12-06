package httpapi

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// The pasted directory is pruned by age: a week unless set, only regular
// files directly in it, never what a link points at, never a subdirectory,
// and nothing at all when set to keep.
func TestThePastedDirectoryIsPrunedByAge(t *testing.T) {
	ts, srv := newTestServer(t)
	ctx := context.Background()
	dir := srv.pastedDir(context.Background())
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	old := now.Add(-8 * 24 * time.Hour)

	write := func(name string, at time.Time) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, at, at); err != nil {
			t.Fatal(err)
		}
		return p
	}
	stale := write("paste-old.png", old)
	fresh := write("paste-new.png", now)

	// A link whose own mtime is old, pointing at a file outside that is old
	// too: neither is the sweep's to remove.
	outside := filepath.Join(t.TempDir(), "keep.txt")
	if err := os.WriteFile(outside, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(outside, old, old)
	link := filepath.Join(dir, "link")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	sub := filepath.Join(dir, "sub")
	if err := os.Mkdir(sub, 0o700); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(sub, old, old)

	// Unset is a week.
	if d := srv.pasteKeepDays(ctx); d != 7 {
		t.Fatalf("default keep days = %d, want 7", d)
	}
	// Set to keep: nothing goes.
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/paste-keep", `{"days":0}`); code != http.StatusOK {
		t.Fatalf("set keep = %d: %s", code, body)
	}
	if n := srv.pastedPruneOnce(ctx, now); n != 0 {
		t.Fatalf("pruned %d while set to keep", n)
	}
	if code, body := doJSON(t, ts, http.MethodPut, "/api/settings/paste-keep", `{"days":7}`); code != http.StatusOK {
		t.Fatalf("set keep = %d: %s", code, body)
	}
	if n := srv.pastedPruneOnce(ctx, now); n != 1 {
		t.Fatalf("pruned %d, want 1", n)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("the stale file survived: %v", err)
	}
	for _, p := range []string{fresh, link, sub, outside} {
		if _, err := os.Lstat(p); err != nil {
			t.Errorf("%s was removed: %v", p, err)
		}
	}

	if code, _ := doJSON(t, ts, http.MethodPut, "/api/settings/paste-keep", `{"days":3}`); code != http.StatusBadRequest {
		t.Fatalf("an off-list value was accepted: %d", code)
	}
}

// A pasted directory that is itself a link points somewhere the panel did not
// make; nothing in it is the sweep's.
func TestALinkedPastedDirectoryIsLeftAlone(t *testing.T) {
	_, srv := newTestServer(t)
	elsewhere := t.TempDir()
	old := time.Now().Add(-30 * 24 * time.Hour)
	f := filepath.Join(elsewhere, "download.zip")
	if err := os.WriteFile(f, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(f, old, old)
	if err := os.MkdirAll(filepath.Dir(srv.pastedDir(context.Background())), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(elsewhere, srv.pastedDir(context.Background())); err != nil {
		t.Fatal(err)
	}
	if n := srv.pastedPruneOnce(context.Background(), time.Now()); n != 0 {
		t.Fatalf("pruned %d through a linked directory", n)
	}
	if _, err := os.Stat(f); err != nil {
		t.Fatalf("a file behind the link was removed: %v", err)
	}
}
