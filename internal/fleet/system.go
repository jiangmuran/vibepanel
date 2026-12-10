package fleet

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"strconv"
	"strings"
	"syscall"
)

// System is every side effect apply has on the machine. The real one runs
// commands; the tests' one records them, which is how a plan is checked for
// what it would do without a root shell.
type System interface {
	// LookupUser returns ok=false for a user that does not exist.
	LookupUser(name string) (uid, gid int, home string, ok bool, err error)
	// UserName is the name a uid belongs to; ok=false for a uid nobody has.
	UserName(uid int) (name string, ok bool)
	// Run runs a command as root.
	Run(ctx context.Context, stdin []byte, argv ...string) (string, error)
	// RunAs runs a command as an instance's user, with a cleared environment.
	RunAs(ctx context.Context, user, home string, stdin []byte, argv ...string) (string, error)
	ReadFile(path string) ([]byte, error)
	// WriteFile writes atomically and sets owner and mode.
	WriteFile(path string, data []byte, mode os.FileMode, uid, gid int) error
	Remove(path string) error
	Lstat(path string) (os.FileInfo, error)
	Readlink(path string) (string, error)
	Stat(path string) (os.FileInfo, error)
	MkdirAll(path string, mode os.FileMode, uid, gid int) error
	// TreeACL is acl.go's walk: with apply false it only reports whether
	// anything would change.
	TreeACL(path string, uid int, m Mode, apply bool) (bool, error)
	// Trusted is TrustedPath (trust.go): nil when every directory above
	// path is writable by root alone (or by also, a uid; -1 for none).
	Trusted(path string, also int) error
	// CloseOthers is chmod o-rwx without following a link at path.
	CloseOthers(path string) error
	// PrepareKey makes a key file 0640 root:gid without following a link.
	PrepareKey(path string, gid int) error
}

// RealSystem is the machine.
type RealSystem struct{}

func (RealSystem) LookupUser(name string) (int, int, string, bool, error) {
	u, err := user.Lookup(name)
	var unknown user.UnknownUserError
	if errors.As(err, &unknown) {
		return 0, 0, "", false, nil
	}
	if err != nil {
		return 0, 0, "", false, err
	}
	uid, _ := strconv.Atoi(u.Uid)
	gid, _ := strconv.Atoi(u.Gid)
	return uid, gid, u.HomeDir, true, nil
}

func (RealSystem) UserName(uid int) (string, bool) {
	u, err := user.LookupId(strconv.Itoa(uid))
	if err != nil {
		return "", false
	}
	return u.Username, true
}

// sysPath is the PATH every command runs with. Root runs nothing found
// through an inherited PATH: prepare.go records the time that ran a
// "systemctl" out of an account's home.
const sysPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

func (RealSystem) Run(ctx context.Context, stdin []byte, argv ...string) (string, error) {
	// Looked up in sysPath, not in whatever PATH root was started with:
	// exec.Command resolves the name with the process's own PATH, which
	// cmd.Env does not change.
	bin, err := lookSys(argv[0])
	if err != nil {
		return "", err
	}
	cmd := exec.CommandContext(ctx, bin, argv[1:]...)
	cmd.Env = []string{"PATH=" + sysPath, "LC_ALL=C"}
	return runCmd(cmd, stdin)
}

func (RealSystem) RunAs(ctx context.Context, name, home string, stdin []byte, argv ...string) (string, error) {
	// runuser rather than setuid in-process: it sets up supplementary groups
	// and the login environment the way every other tool on the machine
	// expects, and it is in util-linux, which is everywhere systemd is.
	full := append([]string{"runuser", "-u", name, "--", "env", "-i",
		"HOME=" + home, "USER=" + name, "LOGNAME=" + name, "PATH=" + sysPath, "LC_ALL=C"}, argv...)
	runuser, err := lookSys("runuser")
	if err != nil {
		return "", err
	}
	cmd := exec.CommandContext(ctx, runuser, full[1:]...)
	cmd.Env = []string{"PATH=" + sysPath}
	cmd.Dir = "/"
	// A session of its own and no terminal: a process running as the
	// instance that shares root's controlling terminal can push keystrokes
	// into the operator's shell (TIOCSTI) or read what is typed there.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	return runCmd(cmd, stdin)
}

// lookSys finds a command in sysPath only.
func lookSys(name string) (string, error) {
	if strings.Contains(name, "/") {
		return name, nil
	}
	for _, dir := range strings.Split(sysPath, ":") {
		p := dir + "/" + name
		if fi, err := os.Stat(p); err == nil && fi.Mode().IsRegular() && fi.Mode()&0o111 != 0 {
			return p, nil
		}
	}
	return "", fmt.Errorf("%s: not found in %s", name, sysPath)
}

func runCmd(cmd *exec.Cmd, stdin []byte) (string, error) {
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	err := cmd.Run()
	s := strings.TrimSpace(out.String())
	if err != nil {
		if s != "" {
			return s, fmt.Errorf("%s: %w: %s", strings.Join(cmd.Args, " "), err, firstLines(s, 4))
		}
		return s, fmt.Errorf("%s: %w", strings.Join(cmd.Args, " "), err)
	}
	return s, nil
}

func firstLines(s string, n int) string {
	lines := strings.SplitN(s, "\n", n+1)
	if len(lines) > n {
		lines = lines[:n]
	}
	return strings.Join(lines, " | ")
}

func (RealSystem) ReadFile(path string) ([]byte, error) { return os.ReadFile(path) }

func (RealSystem) WriteFile(path string, data []byte, mode os.FileMode, uid, gid int) error {
	if err := WriteAtomic(path, data, mode); err != nil {
		return err
	}
	return os.Lchown(path, uid, gid)
}

func (RealSystem) Remove(path string) error {
	err := os.Remove(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func (RealSystem) Lstat(path string) (os.FileInfo, error) { return os.Lstat(path) }
func (RealSystem) Stat(path string) (os.FileInfo, error)  { return os.Stat(path) }
func (RealSystem) Readlink(path string) (string, error)   { return os.Readlink(path) }
func (RealSystem) MkdirAll(path string, mode os.FileMode, uid, gid int) error {
	if err := os.MkdirAll(path, mode); err != nil {
		return err
	}
	if err := os.Chmod(path, mode); err != nil {
		return err
	}
	return os.Lchown(path, uid, gid)
}

func (RealSystem) TreeACL(path string, uid int, m Mode, apply bool) (bool, error) {
	return TreeACL(path, uid, m, apply)
}

func (RealSystem) Trusted(path string, also int) error   { return TrustedPath(path, also) }
func (RealSystem) CloseOthers(path string) error         { return closeOthers(path) }
func (RealSystem) PrepareKey(path string, gid int) error { return prepareKey(path, gid) }

// owner is a file's uid and gid, or -1s when the platform has none.
func owner(fi os.FileInfo) (int, int) {
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		return int(st.Uid), int(st.Gid)
	}
	return -1, -1
}
