// Package mount is a folder on the browser's machine, served into a
// project as a directory the sessions can read (docs/client-mounts.md).
//
// Three parties and one protocol:
//
//	tab  ──/ws/mount/{id}──  broker (the panel)  ──unix socket──  mountd ── FUSE
//
// The tab holds the folder (File System Access API) and answers file
// operations. mountd is `vibepanel mountd`, started through tmux so the
// mount is in the sessions' mount namespace, and turns FUSE calls into
// requests. The broker is in the panel: it relays, applies the limits, and
// is the one place that knows a mount's state.
//
// The trust line is the tab, not the broker. Sessions run as the same
// Unix user as mountd and can read the panel's data directory, so an agent
// that wanted to could talk to the broker's socket itself. What keeps the
// laptop's files safe from that is that the browser answers: it serves
// only the folder the person picked, refuses the protected paths in
// writable mode, and keeps its own byte budget. The broker enforces the
// same rules so a well-behaved mountd never even asks, and so the panel's
// audit says what was refused.
package mount

import (
	"errors"
	"path"
	"strings"
)

// Op is one file operation.
type Op string

const (
	OpStat    Op = "stat"
	OpList    Op = "list"
	OpRead    Op = "read"
	OpWrite   Op = "write"
	OpCreate  Op = "create"
	OpMkdir   Op = "mkdir"
	OpRemove  Op = "remove"
	OpRename  Op = "rename"
	OpTrunc   Op = "truncate"
	OpRelease Op = "release"
)

// Writes is every op that changes the laptop's folder.
var Writes = []Op{OpWrite, OpCreate, OpMkdir, OpRemove, OpRename, OpTrunc}

// IsWrite reports whether an op changes anything.
func IsWrite(op Op) bool {
	for _, w := range Writes {
		if op == w {
			return true
		}
	}
	return false
}

// Request is what mountd asks, relayed by the broker to the tab.
// Data travels as base64 in JSON: a binary frame would save a third of
// the bytes and cost a second framing for the one kind of message where
// the browser and Go must agree on every field.
type Request struct {
	ID   uint64 `json:"id"`
	Op   Op     `json:"op"`
	Path string `json:"path"`
	// To is the new path of a rename.
	To   string `json:"to,omitempty"`
	Off  int64  `json:"off,omitempty"`
	Size int    `json:"size,omitempty"`
	Data []byte `json:"data,omitempty"`
}

// Attr is what stat says about one name.
type Attr struct {
	Size  int64 `json:"size"`
	Mtime int64 `json:"mtime"` // milliseconds since the epoch
	Dir   bool  `json:"dir"`
}

// Entry is one name in a listing.
type Entry struct {
	Name string `json:"name"`
	Attr
}

// Response is the tab's answer. Err is an errno name from Errnos, empty
// for success.
type Response struct {
	ID      uint64  `json:"id"`
	Err     string  `json:"err,omitempty"`
	Attr    *Attr   `json:"attr,omitempty"`
	Entries []Entry `json:"entries,omitempty"`
	Data    []byte  `json:"data,omitempty"`
	N       int     `json:"n,omitempty"`
}

// Errnos are the only failures the tab may answer with; mountd maps each
// to the syscall errno an agent sees. EIO is what "the laptop is not
// answering" looks like, and it is never ENOENT: an agent told a file is
// gone recreates it.
var Errnos = []string{"ENOENT", "EACCES", "EIO", "EROFS", "EFBIG", "ENOSPC", "EEXIST", "ENOTDIR", "EISDIR", "ENOTEMPTY", "EXDEV", "ENOTSUP", "EINVAL", "EAGAIN"}

// ValidErr reports whether an answer's errno is one of Errnos.
func ValidErr(e string) bool {
	if e == "" {
		return true
	}
	for _, v := range Errnos {
		if v == e {
			return true
		}
	}
	return false
}

// ErrBadPath is a path that is not a clean relative path inside the mount.
var ErrBadPath = errors.New("mount: not a clean path inside the folder")

// CleanPath checks a path inside the mount: relative, slash-separated, no
// "..", no empty or "." segments. "" is the folder itself.
func CleanPath(p string) (string, error) {
	if p == "" || p == "." {
		return "", nil
	}
	if strings.HasPrefix(p, "/") || strings.Contains(p, "\\") || strings.ContainsRune(p, 0) {
		return "", ErrBadPath
	}
	if path.Clean(p) != p {
		return "", ErrBadPath
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", ErrBadPath
		}
	}
	return p, nil
}

// Protected reports whether a path is one a writable mount still refuses:
// files the laptop runs on its own when somebody next uses the folder,
// without them running anything. A changed hook runs at the next commit;
// core.fsmonitor and core.sshCommand in .git/config run on the next git
// status; a folderOpen task runs when the folder is next opened.
//
// The same list is in web/src/components/mounts/protect.ts, which is the
// copy that matters (the package comment says why), and
// TestTheTwoProtectedListsAgree holds them together.
func Protected(p string) bool {
	lower := strings.ToLower(p)
	for _, exact := range ProtectedExact {
		if lower == exact || strings.HasSuffix(lower, "/"+exact) {
			return true
		}
	}
	for _, dir := range ProtectedDirs {
		if lower == dir || strings.HasPrefix(lower, dir+"/") || strings.Contains(lower, "/"+dir+"/") || strings.HasSuffix(lower, "/"+dir) {
			return true
		}
	}
	return false
}

// ProtectedExact and ProtectedDirs are Protected's list, at any depth (a
// submodule has its own .git).
var (
	ProtectedExact = []string{".git/config", ".vscode/tasks.json", ".vscode/settings.json", ".envrc", ".gitmodules"}
	ProtectedDirs  = []string{".git/hooks"}
)

// ProtectedMove reports whether renaming or removing a path could put a
// protected file in place without writing it: a folder renamed to .git
// with hooks/pre-commit inside is a hook nobody wrote at .git/hooks.
// So .git, .vscode and .git/hooks themselves are not moved, made or
// removed either, at any depth.
func ProtectedMove(p string) bool {
	if Protected(p) {
		return true
	}
	lower := strings.ToLower(p)
	last := lower[strings.LastIndex(lower, "/")+1:]
	for _, n := range ProtectedNames {
		if last == n {
			return true
		}
	}
	return false
}

// ProtectedNames are the folders ProtectedMove keeps in place.
var ProtectedNames = []string{".git", ".vscode"}

// CleanName checks one entry of a listing: a name, not a path.
func CleanName(n string) bool {
	return n != "" && n != "." && n != ".." && !strings.ContainsAny(n, "/\\\x00")
}
