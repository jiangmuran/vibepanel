package fleet

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// Root does a handful of things by path: it makes the host's directories,
// closes a volume's top to other users, gives the key proxy traverse on the
// directories above a key, chowns the key. A path is only as trustworthy as
// every directory on the way to it: whoever can write one of them can swap
// what comes after it for a link, and root then chmods, chowns or ACLs
// whatever the link names. One instance pointing apply at another's home was
// the case found -- home_base inside a volume that instance could write.
//
// So before any of those, every directory from / down to the path's parent
// must be writable by root alone: owned by root (or, for a volume, by the
// one person whose directory it is in), and with no group or other write
// bit. A group write bit is refused even for group root, because the group
// bits of a directory with an ACL are its mask, and a named entry granting an
// instance write shows there and nowhere else in the mode. Links along the
// way are followed, and the directories they lead to are held to the same
// rule. The world-writable scratch trees (/tmp, /var/tmp, /dev/shm) fail it
// by their mode, which is the point: anybody can make a directory there
// before apply does.

// maxLinkHops bounds the links followed while checking one path, as the
// kernel's own limit does for resolving one.
const maxLinkHops = 40

// TrustedPath reports why path's ancestors are not root's alone, or nil.
// also is a uid besides root that may own them (a volume in a person's home),
// or -1.
func TrustedPath(path string, also int) error {
	if !filepath.IsAbs(path) {
		return fmt.Errorf("%s is not an absolute path", path)
	}
	hops := 0
	return trustedDirs(filepath.Dir(filepath.Clean(path)), also, &hops)
}

// trustedDirs checks dir and every directory above it.
func trustedDirs(dir string, also int, hops *int) error {
	cur := "/"
	if err := trustedDir(cur, also); err != nil {
		return err
	}
	for _, comp := range strings.Split(strings.TrimPrefix(dir, "/"), "/") {
		if comp == "" {
			continue
		}
		next := filepath.Join(cur, comp)
		fi, err := os.Lstat(next)
		if errors.Is(err, os.ErrNotExist) {
			// What does not exist yet is made by root, inside a directory
			// that was just found to be root's.
			return nil
		}
		if err != nil {
			return err
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			*hops++
			if *hops > maxLinkHops {
				return fmt.Errorf("%s: too many links", next)
			}
			target, err := os.Readlink(next)
			if err != nil {
				return err
			}
			if !filepath.IsAbs(target) {
				target = filepath.Join(cur, target)
			}
			target = filepath.Clean(target)
			// The link sits in a directory already checked, so only root
			// can change where it points; where it points is checked whole.
			if err := trustedDirs(target, also, hops); err != nil {
				return err
			}
			if cur, err = filepath.EvalSymlinks(target); err != nil {
				return err
			}
			continue
		}
		if err := trustedDir(next, also); err != nil {
			return err
		}
		cur = next
	}
	return nil
}

func trustedDir(dir string, also int) error {
	var st unix.Stat_t
	if err := unix.Lstat(dir, &st); err != nil {
		return &os.PathError{Op: "lstat", Path: dir, Err: err}
	}
	if st.Mode&unix.S_IFMT != unix.S_IFDIR {
		return fmt.Errorf("%s is not a directory", dir)
	}
	if st.Uid != 0 && (also < 0 || int(st.Uid) != also) {
		return fmt.Errorf("%s belongs to uid %d, not root: whoever owns it can swap what is below it for a link, and root would follow it; keep this path under directories only root can change", dir, st.Uid)
	}
	if st.Mode&0o022 != 0 {
		return fmt.Errorf("%s can be written by users other than its owner (mode %o): any of them can swap what is below it for a link, and root would follow it; use a path under directories only root can change", dir, st.Mode&0o7777)
	}
	return nil
}

// openNoFollow opens path for root's use without following a link in its
// last component, and refuses anything but a directory or a regular file: a
// fifo would hang the open, a device would be read.
func openNoFollow(path string) (*os.File, *unix.Stat_t, error) {
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC|unix.O_NOCTTY, 0)
	if err != nil {
		if errors.Is(err, unix.ELOOP) {
			return nil, nil, fmt.Errorf("%s is a symlink; it must be the thing itself", path)
		}
		return nil, nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		unix.Close(fd)
		return nil, nil, err
	}
	switch st.Mode & unix.S_IFMT {
	case unix.S_IFREG, unix.S_IFDIR:
	default:
		unix.Close(fd)
		return nil, nil, fmt.Errorf("%s is not a regular file or a directory", path)
	}
	return os.NewFile(uintptr(fd), path), &st, nil
}

// closeOthers is chmod o-rwx through a descriptor: the path's last component
// is not followed if it is a link, so it changes the thing at that path and
// never something a link there names.
func closeOthers(path string) error {
	f, st, err := openNoFollow(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return unix.Fchmod(int(f.Fd()), uint32(st.Mode&0o7777)&^0o007)
}

// prepareKey makes a key file root's, readable by the host daemon's group
// and nobody else, through a descriptor: a key_file that is a link to
// /etc/shadow was chowned to the daemon's group, and its content then went
// upstream as the account's key.
func prepareKey(path string, gid int) error {
	f, st, err := openNoFollow(path)
	if err != nil {
		return err
	}
	defer f.Close()
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		return fmt.Errorf("%s is not a regular file", path)
	}
	if err := unix.Fchown(int(f.Fd()), 0, gid); err != nil {
		return err
	}
	return unix.Fchmod(int(f.Fd()), 0o640)
}

// maxKeySize is more than any provider's key and far less than a file read
// by mistake.
const maxKeySize = 64 << 10

// ReadKeyFile reads a key the way the daemon does: not through a link in its
// last component, a regular file only, and no more than a key's worth.
func ReadKeyFile(path string) (string, error) {
	f, st, err := openNoFollow(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		return "", fmt.Errorf("%s is not a regular file", path)
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxKeySize+1))
	if err != nil {
		return "", err
	}
	if len(raw) > maxKeySize {
		return "", fmt.Errorf("%s is larger than a key", path)
	}
	key := strings.TrimSpace(string(raw))
	if key == "" {
		return "", fmt.Errorf("%s is empty", path)
	}
	return key, nil
}
