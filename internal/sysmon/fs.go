package sysmon

import (
	"bufio"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// Filesystem is the disk a path is on: where it is mounted, what backs it,
// and how full it is.
//
// The panel reported one disk, the data directory's, and a machine with its
// projects on a second disk showed that second disk filling up as nothing at
// all. Every place the panel writes, and every project, is resolved to one of
// these, and two paths on the same filesystem are the same disk.
type Filesystem struct {
	// Mount is the mount point, "/" or "/mnt/data". "" where there is no
	// mount table to read (not Linux), in which case the path itself stands
	// in for it.
	Mount string `json:"mount"`
	// Device is what the mount table says backs it: /dev/sdb1,
	// /dev/mapper/vg-root, a pool name. Shown, never acted on.
	Device string `json:"device"`
	FSType string `json:"fsType"`
	Total  uint64 `json:"total"`
	Free   uint64 `json:"free"`
	// DevID is the kernel's major:minor for the mount, which is how
	// /proc/diskstats names the same device. Internal: it identifies, it is
	// not something anybody reads.
	DevID string `json:"-"`
}

// mountEntry is one line of /proc/self/mountinfo, the fields used.
type mountEntry struct {
	devID, mount, fsType, source string
}

// readMounts reads the mount table. Nil off Linux.
func readMounts() []mountEntry {
	f, err := os.Open("/proc/self/mountinfo")
	if err != nil {
		return nil
	}
	defer f.Close()
	return parseMountinfo(f)
}

// parseMountinfo reads mountinfo(5): "36 35 98:0 /mnt1 /mnt/parent rw - ext3
// /dev/root rw". The optional fields between the options and the "-" vary in
// number, so the line is split at the separator rather than counted.
func parseMountinfo(r io.Reader) []mountEntry {
	var out []mountEntry
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		left, right, ok := strings.Cut(sc.Text(), " - ")
		if !ok {
			continue
		}
		lf := strings.Fields(left)
		rf := strings.Fields(right)
		if len(lf) < 5 || len(rf) < 2 {
			continue
		}
		out = append(out, mountEntry{
			devID:  lf[2],
			mount:  unescapeMount(lf[4]),
			fsType: rf[0],
			source: unescapeMount(rf[1]),
		})
	}
	return out
}

// unescapeMount undoes the kernel's octal escapes: a space in a mount point
// is written \040, a tab \011, a newline \012, a backslash \134.
func unescapeMount(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+4 <= len(s) {
			if n, err := strconv.ParseUint(s[i+1:i+4], 8, 8); err == nil {
				b.WriteByte(byte(n))
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// mountFor is the entry whose mount point is the longest prefix of path:
// the last one mounted there, when something was mounted over another.
func mountFor(mounts []mountEntry, path string) (mountEntry, bool) {
	best, found := mountEntry{}, false
	for _, m := range mounts {
		if !underMount(path, m.mount) {
			continue
		}
		if !found || len(m.mount) >= len(best.mount) {
			best, found = m, true
		}
	}
	return best, found
}

func underMount(path, mount string) bool {
	if mount == "/" {
		return strings.HasPrefix(path, "/")
	}
	return path == mount || strings.HasPrefix(path, mount+"/")
}

// existing is path with symlinks resolved, or its nearest ancestor that
// exists: a directory the panel will make on first use is on the disk its
// parent is on, and the question is asked before it exists.
func existing(path string) (string, error) {
	p := filepath.Clean(path)
	for {
		if r, err := filepath.EvalSymlinks(p); err == nil {
			return r, nil
		}
		parent := filepath.Dir(p)
		if parent == p {
			return "", errors.New("no existing ancestor")
		}
		p = parent
	}
}

// FilesystemOf says which filesystem path is on, with its size. ok is false
// when nothing on the way to it can be read at all.
//
// statfs on a network mount that has gone away can block; callers on a
// request path ask through a Sampler, which bounds it.
func FilesystemOf(path string) (Filesystem, bool) {
	return filesystemOf(readMounts(), path)
}

func filesystemOf(mounts []mountEntry, path string) (Filesystem, bool) {
	if !filepath.IsAbs(path) {
		return Filesystem{}, false
	}
	real, err := existing(path)
	if err != nil {
		return Filesystem{}, false
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(real, &st); err != nil {
		return Filesystem{}, false
	}
	fs := Filesystem{
		Total: st.Blocks * uint64(st.Bsize),
		// Bavail, not Bfree: see Sample.
		Free: st.Bavail * uint64(st.Bsize),
	}
	if m, ok := mountFor(mounts, real); ok {
		fs.Mount, fs.Device, fs.FSType, fs.DevID = m.mount, m.source, m.fsType, m.devID
	} else {
		fs.Mount = real
	}
	return fs, true
}
