//go:build linux

package mount

import (
	"context"
	"os"
	"os/exec"
	"path"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

// Available reports whether this machine can mount a live folder: the
// kernel's device and the setuid helper an unprivileged mount goes
// through. Without either the panel offers a snapshot instead, and says
// so before anything is picked.
func Available() (bool, string) {
	if _, err := os.Stat("/dev/fuse"); err != nil {
		return false, "/dev/fuse is not there"
	}
	for _, h := range []string{"fusermount3", "fusermount"} {
		if _, err := exec.LookPath(h); err == nil {
			return true, ""
		}
	}
	return false, "fusermount3 is not installed"
}

var errnos = map[string]syscall.Errno{
	"ENOENT": syscall.ENOENT, "EACCES": syscall.EACCES, "EIO": syscall.EIO, "EROFS": syscall.EROFS,
	"EFBIG": syscall.EFBIG, "ENOSPC": syscall.ENOSPC, "EEXIST": syscall.EEXIST, "ENOTDIR": syscall.ENOTDIR,
	"EISDIR": syscall.EISDIR, "ENOTEMPTY": syscall.ENOTEMPTY, "EXDEV": syscall.EXDEV, "ENOTSUP": syscall.ENOTSUP,
	"EINVAL": syscall.EINVAL, "EAGAIN": syscall.EAGAIN,
}

func errno(e string) syscall.Errno {
	if e == "" {
		return 0
	}
	if v, ok := errnos[e]; ok {
		return v
	}
	return syscall.EIO
}

// fsys is what every node shares.
type fsys struct {
	c        *Client
	writable bool
	maxRead  int
	uid, gid uint32
}

type node struct {
	fs.Inode
	f *fsys
}

var (
	_ = (fs.NodeLookuper)((*node)(nil))
	_ = (fs.NodeGetattrer)((*node)(nil))
	_ = (fs.NodeReaddirer)((*node)(nil))
	_ = (fs.NodeOpener)((*node)(nil))
	_ = (fs.NodeReader)((*node)(nil))
	_ = (fs.NodeWriter)((*node)(nil))
	_ = (fs.NodeCreater)((*node)(nil))
	_ = (fs.NodeMkdirer)((*node)(nil))
	_ = (fs.NodeUnlinker)((*node)(nil))
	_ = (fs.NodeRmdirer)((*node)(nil))
	_ = (fs.NodeRenamer)((*node)(nil))
	_ = (fs.NodeSetattrer)((*node)(nil))
	_ = (fs.NodeFlusher)((*node)(nil))
	_ = (fs.NodeReleaser)((*node)(nil))
)

func (n *node) rel() string { return n.Path(n.Root()) }

func (n *node) child(name string) string {
	if p := n.rel(); p != "" {
		return path.Join(p, name)
	}
	return name
}

func (n *node) do(ctx context.Context, r Request) Response { return n.f.c.Do(ctx, r) }

func (f *fsys) fill(a Attr, out *fuse.Attr) {
	out.Size = uint64(a.Size)
	if a.Mtime > 0 {
		t := time.UnixMilli(a.Mtime)
		out.SetTimes(&t, &t, &t)
	}
	out.Uid, out.Gid = f.uid, f.gid
	switch {
	case a.Dir && f.writable:
		out.Mode = syscall.S_IFDIR | 0o755
	case a.Dir:
		out.Mode = syscall.S_IFDIR | 0o555
	case f.writable:
		out.Mode = syscall.S_IFREG | 0o644
	default:
		out.Mode = syscall.S_IFREG | 0o444
	}
	out.Nlink = 1
	out.Blksize = 64 << 10
	out.Blocks = (out.Size + 511) / 512
}

func (n *node) newChild(ctx context.Context, name string, a Attr, out *fuse.EntryOut) *fs.Inode {
	n.f.fill(a, &out.Attr)
	mode := uint32(syscall.S_IFREG)
	if a.Dir {
		mode = syscall.S_IFDIR
	}
	return n.NewInode(ctx, &node{f: n.f}, fs.StableAttr{Mode: mode})
}

func (n *node) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	r := n.do(ctx, Request{Op: OpStat, Path: n.child(name)})
	if r.Err != "" || r.Attr == nil {
		if r.Err == "" {
			return nil, syscall.EIO
		}
		return nil, errno(r.Err)
	}
	return n.newChild(ctx, name, *r.Attr, out), 0
}

func (n *node) Getattr(ctx context.Context, _ fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	r := n.do(ctx, Request{Op: OpStat, Path: n.rel()})
	if r.Err != "" {
		return errno(r.Err)
	}
	if r.Attr == nil {
		return syscall.EIO
	}
	n.f.fill(*r.Attr, &out.Attr)
	return 0
}

func (n *node) Readdir(ctx context.Context) (fs.DirStream, syscall.Errno) {
	r := n.do(ctx, Request{Op: OpList, Path: n.rel()})
	if r.Err != "" {
		return nil, errno(r.Err)
	}
	out := make([]fuse.DirEntry, 0, len(r.Entries))
	for _, e := range r.Entries {
		if _, err := CleanPath(e.Name); err != nil || e.Name == "" {
			continue
		}
		mode := uint32(syscall.S_IFREG)
		if e.Dir {
			mode = syscall.S_IFDIR
		}
		out = append(out, fuse.DirEntry{Name: e.Name, Mode: mode})
	}
	return fs.NewListDirStream(out), 0
}

func (n *node) Open(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	if !n.f.writable && flags&(syscall.O_WRONLY|syscall.O_RDWR|syscall.O_TRUNC|syscall.O_APPEND) != 0 {
		return nil, 0, syscall.EROFS
	}
	if flags&syscall.O_TRUNC != 0 {
		if r := n.do(ctx, Request{Op: OpTrunc, Path: n.rel(), Off: 0}); r.Err != "" {
			return nil, 0, errno(r.Err)
		}
	}
	// Direct I/O: the page cache would answer a second read from what the
	// laptop said a minute ago, and the laptop is where the file changes.
	return &openFile{write: flags&(syscall.O_WRONLY|syscall.O_RDWR|syscall.O_TRUNC|syscall.O_APPEND) != 0}, fuse.FOPEN_DIRECT_IO, 0
}

// openFile is one open of a file: whether it may have written, which is
// what decides whether closing it has anything to commit.
type openFile struct{ write bool }

func (n *node) Read(ctx context.Context, _ fs.FileHandle, dest []byte, off int64) (fuse.ReadResult, syscall.Errno) {
	got := 0
	for got < len(dest) {
		size := len(dest) - got
		if size > n.f.maxRead {
			size = n.f.maxRead
		}
		r := n.do(ctx, Request{Op: OpRead, Path: n.rel(), Off: off + int64(got), Size: size})
		if r.Err != "" {
			if got > 0 {
				break
			}
			return nil, errno(r.Err)
		}
		copy(dest[got:], r.Data)
		got += len(r.Data)
		if len(r.Data) < size {
			break
		}
	}
	return fuse.ReadResultData(dest[:got]), 0
}

func (n *node) Write(ctx context.Context, _ fs.FileHandle, data []byte, off int64) (uint32, syscall.Errno) {
	if !n.f.writable {
		return 0, syscall.EROFS
	}
	r := n.do(ctx, Request{Op: OpWrite, Path: n.rel(), Off: off, Data: data})
	if r.Err != "" {
		return 0, errno(r.Err)
	}
	return uint32(len(data)), 0
}

func (n *node) Create(ctx context.Context, name string, _ uint32, _ uint32, out *fuse.EntryOut) (*fs.Inode, fs.FileHandle, uint32, syscall.Errno) {
	if !n.f.writable {
		return nil, nil, 0, syscall.EROFS
	}
	p := n.child(name)
	if r := n.do(ctx, Request{Op: OpCreate, Path: p}); r.Err != "" {
		return nil, nil, 0, errno(r.Err)
	}
	return n.newChild(ctx, name, Attr{Mtime: time.Now().UnixMilli()}, out), &openFile{write: true}, fuse.FOPEN_DIRECT_IO, 0
}

func (n *node) Mkdir(ctx context.Context, name string, _ uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	if !n.f.writable {
		return nil, syscall.EROFS
	}
	if r := n.do(ctx, Request{Op: OpMkdir, Path: n.child(name)}); r.Err != "" {
		return nil, errno(r.Err)
	}
	return n.newChild(ctx, name, Attr{Dir: true, Mtime: time.Now().UnixMilli()}, out), 0
}

func (n *node) remove(ctx context.Context, name string) syscall.Errno {
	if !n.f.writable {
		return syscall.EROFS
	}
	return errno(n.do(ctx, Request{Op: OpRemove, Path: n.child(name)}).Err)
}

func (n *node) Unlink(ctx context.Context, name string) syscall.Errno { return n.remove(ctx, name) }
func (n *node) Rmdir(ctx context.Context, name string) syscall.Errno  { return n.remove(ctx, name) }

func (n *node) Rename(ctx context.Context, name string, newParent fs.InodeEmbedder, newName string, flags uint32) syscall.Errno {
	if !n.f.writable {
		return syscall.EROFS
	}
	if flags != 0 {
		// RENAME_EXCHANGE and RENAME_NOREPLACE have no browser equivalent.
		return syscall.ENOTSUP
	}
	to := newParent.EmbeddedInode().Path(n.Root())
	if to != "" {
		to = path.Join(to, newName)
	} else {
		to = newName
	}
	return errno(n.do(ctx, Request{Op: OpRename, Path: n.child(name), To: to}).Err)
}

func (n *node) Setattr(ctx context.Context, f fs.FileHandle, in *fuse.SetAttrIn, out *fuse.AttrOut) syscall.Errno {
	if sz, ok := in.GetSize(); ok {
		if !n.f.writable {
			return syscall.EROFS
		}
		if r := n.do(ctx, Request{Op: OpTrunc, Path: n.rel(), Off: int64(sz)}); r.Err != "" {
			return errno(r.Err)
		}
	}
	// Modes, owners and times are not the laptop's to take from here: the
	// browser cannot set them. Succeed without doing it, as most network
	// filesystems do, so a `cp -p` does not fail on the last step.
	return n.Getattr(ctx, f, out)
}

// Flush is close(2). Only a file opened for writing has anything to
// commit, and only its close can fail: a read-only close that answered
// EIO while the panel restarted crashed node outright (an assertion on
// close's result), and every tool has some version of that.
func (n *node) Flush(ctx context.Context, fh fs.FileHandle) syscall.Errno {
	if of, ok := fh.(*openFile); !n.f.writable || !ok || !of.write {
		return 0
	}
	return errno(n.do(ctx, Request{Op: OpRelease, Path: n.rel()}).Err)
}

func (n *node) Release(ctx context.Context, _ fs.FileHandle) syscall.Errno { return 0 }

// MountOptions is what mountd mounts with.
type MountOptions struct {
	Dir      string
	Writable bool
	MaxRead  int
	Name     string
	// Mounted is called once the kernel has the mount. mountd connects to
	// the panel only then, so a connected mountd is a mounted folder and a
	// mount that failed is one the panel never hears from.
	Mounted func()
}

// MountFUSE mounts the folder at dir and serves it until it is unmounted
// or the panel ends it. Never allow_other: only this Unix user sees it,
// which is also why root and other fleet instances do not.
func MountFUSE(ctx context.Context, c *Client, o MountOptions) error {
	opts := []string{"nosuid", "nodev", "noexec"}
	if !o.Writable {
		opts = append(opts, "ro")
	}
	if o.MaxRead <= 0 {
		o.MaxRead = DefaultLimits.MaxRead
	}
	sec := time.Second
	root := &node{f: &fsys{c: c, writable: o.Writable, maxRead: o.MaxRead, uid: uint32(os.Getuid()), gid: uint32(os.Getgid())}}
	srv, err := fs.Mount(o.Dir, root, &fs.Options{
		EntryTimeout: &sec,
		AttrTimeout:  &sec,
		MountOptions: fuse.MountOptions{
			Options: opts,
			FsName:  "vibepanel:" + o.Name,
			Name:    "vibepanel",
			// Under a pipe's 1 MiB with the header on top: go-fuse splices
			// reads through a pipe, and a 1 MiB read plus its header logged
			// "splice: want 1052688 bytes" on every large file.
			MaxWrite:   512 << 10,
			AllowOther: false,
		},
	})
	if err != nil {
		return err
	}
	if o.Mounted != nil {
		o.Mounted()
	}
	go func() {
		select {
		case <-ctx.Done():
		case <-c.Ended():
		}
		_ = srv.Unmount()
	}()
	srv.Wait()
	return nil
}
