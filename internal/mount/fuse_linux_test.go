package mount

import (
	"context"
	"os"
	"strings"
	"syscall"
	"testing"

	"github.com/hanwen/go-fuse/v2/fuse"
)

// TestAReadOnlyFolderRefusesInEveryHandler: the kernel's ro option
// refuses a write before these run, so a mount test cannot see them; they
// are the refusal if the options ever lose ro, and each is called here
// directly. Each answers EROFS without asking anything (the client is nil,
// so a handler that got as far as asking would panic).
func TestAReadOnlyFolderRefusesInEveryHandler(t *testing.T) {
	n := &node{f: &fsys{writable: false}}
	ctx := context.Background()
	if _, _, e := n.Open(ctx, syscall.O_WRONLY); e != syscall.EROFS {
		t.Errorf("open for writing: %v", e)
	}
	if _, _, e := n.Open(ctx, syscall.O_RDONLY|syscall.O_TRUNC); e != syscall.EROFS {
		t.Errorf("open with O_TRUNC: %v", e)
	}
	if _, e := n.Write(ctx, nil, []byte("x"), 0); e != syscall.EROFS {
		t.Errorf("write: %v", e)
	}
	if _, _, _, e := n.Create(ctx, "x", 0, 0, &fuse.EntryOut{}); e != syscall.EROFS {
		t.Errorf("create: %v", e)
	}
	if _, e := n.Mkdir(ctx, "x", 0, &fuse.EntryOut{}); e != syscall.EROFS {
		t.Errorf("mkdir: %v", e)
	}
	if e := n.Unlink(ctx, "x"); e != syscall.EROFS {
		t.Errorf("unlink: %v", e)
	}
	if e := n.Rmdir(ctx, "x"); e != syscall.EROFS {
		t.Errorf("rmdir: %v", e)
	}
	if e := n.Rename(ctx, "x", n, "y", 0); e != syscall.EROFS {
		t.Errorf("rename: %v", e)
	}
	in := &fuse.SetAttrIn{}
	in.Valid = fuse.FATTR_SIZE
	if e := n.Setattr(ctx, nil, in, &fuse.AttrOut{}); e != syscall.EROFS {
		t.Errorf("truncate: %v", e)
	}
}

// TestTheMountOptions: ro for a read-only folder, and never allow_other,
// which is what keeps root and the other fleet instances out of it.
func TestTheMountOptions(t *testing.T) {
	_, _, dir, _ := mountForTest(t, ReadOnly)
	raw, _ := os.ReadFile("/proc/self/mounts")
	var line string
	for _, l := range strings.Split(string(raw), "\n") {
		if f := strings.Fields(l); len(f) > 3 && f[1] == dir {
			line = l
		}
	}
	opts := ","
	if f := strings.Fields(line); len(f) > 3 {
		opts = "," + f[3] + ","
	}
	for _, want := range []string{",ro,", ",nosuid,", ",nodev,", ",noexec,"} {
		if !strings.Contains(opts, want) {
			t.Errorf("mount options %s lack %s", opts, want)
		}
	}
	if strings.Contains(line, "allow_other") {
		t.Errorf("mounted with allow_other: %s", line)
	}
}
