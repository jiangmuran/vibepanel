package fleet

import (
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"sort"
	"strconv"

	"golang.org/x/sys/unix"
)

// The ACLs on a shared tree are set here, in-process, rather than by
// `setfacl -R`.
//
// setfacl walks by path. -P stops it following a symlink it finds, but between
// the moment it looks at a path component and the moment it opens or
// changes it, a writer of the volume can replace that component with a link
// to /etc -- and root then gives the writer rwX, with a default entry, on
// /etc and everything under it. A deep tree is many chances per apply, and an
// apply on a timer is unlimited attempts. Here every level is opened relative
// to the descriptor of the one above with O_NOFOLLOW, and the entry is
// changed through the descriptor, so a name swapped underneath changes which
// inode is opened next, never which one is changed: a planted link is opened
// as a link, and links are skipped.

const (
	aclAccess  = "system.posix_acl_access"
	aclDefault = "system.posix_acl_default"

	aclUserObj  = 0x01
	aclUser     = 0x02
	aclGroupObj = 0x04
	aclGroup    = 0x08
	aclMask     = 0x10
	aclOther    = 0x20

	aclVersion   = 2
	aclUndefined = 0xffffffff
)

type aclEntry struct {
	tag  uint16
	perm uint16
	id   uint32
}

func parseACL(raw []byte) ([]aclEntry, error) {
	if len(raw) < 4 || binary.LittleEndian.Uint32(raw) != aclVersion || (len(raw)-4)%8 != 0 {
		return nil, errors.New("not a POSIX ACL")
	}
	var out []aclEntry
	for i := 4; i < len(raw); i += 8 {
		out = append(out, aclEntry{
			tag:  binary.LittleEndian.Uint16(raw[i:]),
			perm: binary.LittleEndian.Uint16(raw[i+2:]),
			id:   binary.LittleEndian.Uint32(raw[i+4:]),
		})
	}
	return out, nil
}

func encodeACL(es []aclEntry) []byte {
	sortACL(es)
	out := make([]byte, 4, 4+8*len(es))
	binary.LittleEndian.PutUint32(out, aclVersion)
	for _, e := range es {
		out = binary.LittleEndian.AppendUint16(out, e.tag)
		out = binary.LittleEndian.AppendUint16(out, e.perm)
		out = binary.LittleEndian.AppendUint32(out, e.id)
	}
	return out
}

// The kernel refuses an ACL whose entries are out of order.
func sortACL(es []aclEntry) {
	sort.Slice(es, func(i, j int) bool {
		if es[i].tag != es[j].tag {
			return es[i].tag < es[j].tag
		}
		return es[i].id < es[j].id
	})
}

// fromMode is the minimal ACL a mode stands for.
func fromMode(mode uint32) []aclEntry {
	return []aclEntry{
		{aclUserObj, uint16(mode>>6) & 7, aclUndefined},
		{aclGroupObj, uint16(mode>>3) & 7, aclUndefined},
		{aclOther, uint16(mode) & 7, aclUndefined},
	}
}

// withUser returns es with uid's named entry set to perm (removed for 0, when
// remove is true).
//
// The mask is the part to be careful with. On the access ACL it is only
// widened when there was none (a file that never had an ACL, where the mask
// stands for the group bits, so including the new entry widens nobody else):
// an existing mask is somebody's mode -- a file its author created 0600, a
// key, a credentials file -- and apply does not undo that for them. On a
// default ACL it is recomputed, as setfacl does: it shapes files not created
// yet, and is narrowed again by each one's creation mode.
func withUser(es []aclEntry, uid uint32, perm uint16, remove, isDefault bool) []aclEntry {
	out := make([]aclEntry, 0, len(es)+2)
	hadMask := false
	for _, e := range es {
		if e.tag == aclUser && e.id == uid {
			continue
		}
		if e.tag == aclMask {
			hadMask = true
		}
		out = append(out, e)
	}
	if !remove {
		out = append(out, aclEntry{aclUser, perm, uid})
	}
	named := false
	var union uint16
	for _, e := range out {
		switch e.tag {
		case aclUser, aclGroup:
			named = true
			union |= e.perm
		case aclGroupObj:
			union |= e.perm
		}
	}
	switch {
	case !named && !hadMask:
	case isDefault || !hadMask:
		out = setMask(out, union)
	}
	return out
}

func setMask(es []aclEntry, perm uint16) []aclEntry {
	for i := range es {
		if es[i].tag == aclMask {
			es[i].perm = perm
			return es
		}
	}
	return append(es, aclEntry{aclMask, perm, aclUndefined})
}

func sameACL(a, b []aclEntry) bool {
	if len(a) != len(b) {
		return false
	}
	a, b = append([]aclEntry(nil), a...), append([]aclEntry(nil), b...)
	sortACL(a)
	sortACL(b)
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// sameEffect reports whether uid's entry is perm but for an x bit the mask
// takes away, which is what every file made under a directory's default ACL
// carries.
//
// This is what keeps a shared volume quiet. A file another instance creates
// inherits every sharer's entry from the directory's default ACL, which has
// x because a directory needs it; the file's mask is its creation mode's
// group bits, rw- or r--. Compared entry for entry, each such file was
// "changed" again by the next apply, so `apply` twice did something the
// second time on any volume somebody was working in.
//
// Only x is forgiven, and only where the mask hides it. The first version
// compared what the entry allows through the mask, and that hid a narrowing:
// a sharer moved from write to read kept rw- on a file whose mask was r--,
// equal through the mask, and got write back from the next chmod g+w.
func sameEffect(es []aclEntry, uid uint32, perm uint16) bool {
	var mask, have uint16
	hasMask, hasEntry := false, false
	for _, e := range es {
		switch {
		case e.tag == aclMask:
			mask, hasMask = e.perm, true
		case e.tag == aclUser && e.id == uid:
			have, hasEntry = e.perm, true
		}
	}
	return hasMask && hasEntry && have&^1 == perm&^1 && (have&1 == perm&1 || mask&1 == 0)
}

// treePerm is the entry a mode gives on one inode: what setfacl's rX / rwX
// would, so a directory is entered and a file is executable only if somebody
// may already execute it.
func treePerm(m Mode, dir bool, mode uint32) uint16 {
	var p uint16 = 4
	if m == Write {
		p |= 2
	}
	if dir || mode&0o111 != 0 {
		p |= 1
	}
	return p
}

func fdPath(fd int) string { return "/proc/self/fd/" + strconv.Itoa(fd) }

func getACL(fd int, name string) ([]aclEntry, bool, error) {
	buf := make([]byte, 1024)
	for {
		n, err := unix.Getxattr(fdPath(fd), name, buf)
		if errors.Is(err, unix.ENODATA) {
			return nil, false, nil
		}
		if errors.Is(err, unix.ERANGE) {
			buf = make([]byte, len(buf)*4)
			continue
		}
		if err != nil {
			return nil, false, err
		}
		es, err := parseACL(buf[:n])
		return es, true, err
	}
}

// fixInode brings one inode's entries for uid to what m says, or reports
// whether it would (apply false).
func fixInode(fd int, st *unix.Stat_t, uid uint32, m Mode, apply bool) (bool, error) {
	dir := st.Mode&unix.S_IFMT == unix.S_IFDIR
	remove := m == Private
	perm := treePerm(m, dir, uint32(st.Mode))
	changed := false

	have, ok, err := getACL(fd, aclAccess)
	if err != nil {
		return false, err
	}
	base := have
	if !ok {
		base = fromMode(uint32(st.Mode))
	}
	want := withUser(base, uid, perm, remove, false)
	if !(remove && !ok) && !sameACL(base, want) && !(ok && !remove && sameEffect(have, uid, perm)) {
		changed = true
		if apply {
			if err := unix.Setxattr(fdPath(fd), aclAccess, encodeACL(want), 0); err != nil {
				return true, err
			}
		}
	}
	if !dir {
		return changed, nil
	}
	// Default entries on every directory, so a file another instance creates
	// in the volume tomorrow is shared like the ones here today.
	dhave, dok, err := getACL(fd, aclDefault)
	if err != nil {
		return changed, err
	}
	if remove && !dok {
		return changed, nil
	}
	dbase := dhave
	if !dok {
		dbase = fromMode(uint32(st.Mode))
	}
	dwant := withUser(dbase, uid, perm, remove, true)
	if !dok || !sameACL(dhave, dwant) {
		changed = true
		if apply {
			if err := unix.Setxattr(fdPath(fd), aclDefault, encodeACL(dwant), 0); err != nil {
				return true, err
			}
		}
	}
	return changed, nil
}

// TreeACL walks root and brings every directory and regular file under it to
// what m gives uid; Private removes uid's entries. With apply false it changes
// nothing and reports whether anything would change. Symlinks, devices,
// sockets and fifos are skipped and never followed; root itself must not be a
// link.
func TreeACL(root string, uid int, m Mode, apply bool) (bool, error) {
	fd, err := unix.Open(root, openPath|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return false, &os.PathError{Op: "open", Path: root, Err: err}
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		unix.Close(fd)
		return false, err
	}
	if st.Mode&unix.S_IFMT == unix.S_IFLNK {
		unix.Close(fd)
		return false, fmt.Errorf("%s is a symlink; a shared path must be the thing itself", root)
	}
	return walkACL(fd, uint32(uid), m, apply)
}

// maxTreeDepth bounds how deep a shared tree is walked. A volume's writer
// decides its depth, and the walk holds a descriptor per level: a tree made
// a hundred thousand levels deep was a recursion as deep, and as many open
// descriptors, in a process running as root. Far deeper than any real
// checkout; a variable so a test can reach it.
var maxTreeDepth = 512

// walkACL walks the tree under fd, which it closes, by an explicit stack of
// open directories, each child opened relative to its parent with
// O_NOFOLLOW.
func walkACL(root int, uid uint32, m Mode, apply bool) (bool, error) {
	type frame struct {
		fd    int
		names []string
		depth int
	}
	var stack []*frame
	defer func() {
		for _, f := range stack {
			unix.Close(f.fd)
		}
	}()
	changed := false
	// visit fixes one inode and, for a directory, pushes it with its
	// entries. It owns fd: closed, or on the stack.
	visit := func(fd, depth int) error {
		var st unix.Stat_t
		if err := unix.Fstat(fd, &st); err != nil {
			unix.Close(fd)
			return err
		}
		switch st.Mode & unix.S_IFMT {
		case unix.S_IFREG, unix.S_IFDIR:
		default:
			unix.Close(fd)
			return nil
		}
		c, err := fixInode(fd, &st, uid, m, apply)
		changed = changed || c
		if err != nil || (changed && !apply) || st.Mode&unix.S_IFMT != unix.S_IFDIR {
			unix.Close(fd)
			return err
		}
		if depth >= maxTreeDepth {
			unix.Close(fd)
			return fmt.Errorf("the tree is more than %d directories deep; nothing below that was shared or taken back", maxTreeDepth)
		}
		dfd, err := unix.Openat(fd, ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
		if err != nil {
			unix.Close(fd)
			return err
		}
		f := os.NewFile(uintptr(dfd), "dir")
		names, err := f.Readdirnames(-1)
		f.Close()
		if err != nil {
			unix.Close(fd)
			return err
		}
		sort.Strings(names)
		stack = append(stack, &frame{fd: fd, names: names, depth: depth})
		return nil
	}
	if err := visit(root, 0); err != nil || (changed && !apply) {
		return changed, err
	}
	for len(stack) > 0 {
		top := stack[len(stack)-1]
		if len(top.names) == 0 {
			unix.Close(top.fd)
			stack = stack[:len(stack)-1]
			continue
		}
		n := top.names[0]
		top.names = top.names[1:]
		cfd, err := unix.Openat(top.fd, n, openPath|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if errors.Is(err, unix.ENOENT) {
			continue // gone since the listing: nothing to share
		}
		if err != nil {
			return changed, err
		}
		if err := visit(cfd, top.depth+1); err != nil || (changed && !apply) {
			return changed, err
		}
	}
	return changed, nil
}
