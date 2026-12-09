package pages

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestWriteMetaIgnoresPlantedTmpSymlinkAndStagesSafely(t *testing.T) {
	root := filepath.Join(t.TempDir(), "page")
	meta := filepath.Join(root, MetaDir)
	if err := os.MkdirAll(meta, 0o755); err != nil {
		t.Fatal(err)
	}

	outside := filepath.Join(t.TempDir(), "victim.txt")
	if err := os.WriteFile(outside, []byte("untouched"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Plant .vibepanel/server.log.tmp pointing outside the page directory.
	planted := filepath.Join(meta, "server.log.tmp")
	if err := os.Symlink(outside, planted); err != nil {
		t.Fatal(err)
	}

	if err := WriteMeta(root, "server.log", []byte("fresh log\n")); err != nil {
		t.Fatalf("WriteMeta: %v", err)
	}

	gotVictim, err := os.ReadFile(outside)
	if err != nil {
		t.Fatal(err)
	}
	if string(gotVictim) != "untouched" {
		t.Fatalf("planted .tmp symlink target was overwritten: got %q, want %q", gotVictim, "untouched")
	}

	target := filepath.Join(meta, "server.log")
	info, err := os.Lstat(target)
	if err != nil {
		t.Fatal(err)
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0o644 {
		t.Errorf("server.log mode = %v, want regular 0644", info.Mode())
	}
	gotLog, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if string(gotLog) != "fresh log\n" {
		t.Errorf("server.log = %q, want %q", gotLog, "fresh log\n")
	}

	// Concurrent writes neither collide on a shared temp name nor leave staging
	// files behind.
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := WriteMeta(root, "server.log", []byte("concurrent flush\n")); err != nil {
				t.Errorf("concurrent WriteMeta: %v", err)
			}
		}()
	}
	wg.Wait()

	entries, err := os.ReadDir(meta)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.Contains(e.Name(), ".vp-") {
			t.Errorf("staging temp file %q was left behind in %s", e.Name(), MetaDir)
		}
	}
}
