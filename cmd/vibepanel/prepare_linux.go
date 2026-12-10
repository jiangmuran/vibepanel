package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"os/user"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/jiangmuran/vibepanel/internal/cgroup"
	"github.com/jiangmuran/vibepanel/internal/config"
	"github.com/jiangmuran/vibepanel/internal/fleet"
	"github.com/jiangmuran/vibepanel/internal/resources"
	"github.com/jiangmuran/vibepanel/internal/sysmon"
	"github.com/jiangmuran/vibepanel/internal/tmux"
	"golang.org/x/sys/unix"
)

// `vibepanel service prepare` is the system unit's ExecStartPre=-+, and the
// only code in this binary that runs as root.
//
// It exists because a system unit's panel cannot move its sessions into a
// cgroup of their own: the panel's unit and the sessions' scope meet at
// system.slice, and cgroup v2 wants write access there to move a process
// between them. So before the panel starts, as root, this makes sure a tmux
// server is running, creates the scope around it, and moves into the scope
// everything the unit's cgroup still holds -- which, on a machine upgraded
// from a panel that kept its sessions in its own unit, is every session.
//
// What it will not do, because it is root:
//
//   - Run anything with the unit's environment. The unit reads the account's
//     own env file, and a PATH or LD_PRELOAD line there reached this process:
//     measured, it made root run a "systemctl" out of the account's home. So
//     the environment is read for two values and cleared, PATH is fixed, and
//     the account's environment goes only to processes that run as the
//     account.
//   - Run anything of the person's as root. tmux, and the login shell that
//     starts it, run with the account's credentials.
//   - Take the account from the environment. --as is written into the unit by
//     the installer.
//   - Move a process that is not entirely the account's -- every uid, checked
//     before and after the move -- or hand over a scope that holds one. cgroup
//     v2 does not ask who owns a process being moved, and the scope is the
//     account's to freeze and kill in.
//   - Trust where systemd says the scope is before checking it is under
//     system.slice and named as asked; that path is chowned.
//   - Do anything at all when the env file says --isolation=off, which only
//     takes something away.
//
// And it never stops the panel starting: the unit ignores its exit status
// ("-"), and every failure here is printed and returned as nil. A panel whose
// sessions are not isolated is worse; a panel that will not start is the thing
// this whole feature exists to prevent.
func servicePrepare(args []string) error {
	fs := flag.NewFlagSet("vibepanel service prepare", flag.ContinueOnError)
	as := fs.String("as", "", "the account the panel runs as")
	startServer := fs.Bool("start-server", false, "internal: start the tmux server as the calling user")
	serverPID := fs.Bool("server-pid", false, "internal: print the tmux server pid as the calling user")
	hideProcs := fs.Bool("hide-procs", false, "start the tmux server where other users' processes are not in /proc (vibepanel@.service)")
	hidden := fs.Bool("start-server-hidden", false, "internal: the root half of --hide-procs, in a mount namespace of its own")
	noResolver := fs.Bool("no-resolver", false, "internal: with --start-server-hidden, mask the machine's resolver (fleet.ResolverPaths)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	if *hidden {
		return startServerHidden(ctx, *as, *noResolver)
	}

	if *startServer {
		// The child half, already running as the account.
		cfg, err := config.Load(nil, os.Stderr)
		if err != nil {
			return err
		}
		if err := cfg.EnsureDirs(); err != nil {
			return err
		}
		return accountTmuxFor(cfg.TmuxSocket, cfg.TmuxDir()).EnsureServer(ctx)
	}
	if *serverPID {
		// Also the child half, already running as the account: resolves tmux
		// through the account's own PATH and config rather than root's PATH.
		socket := os.Getenv("VIBEPANEL_TMUX_SOCKET")
		if cfg, err := config.Load(nil, io.Discard); err == nil && cfg.TmuxSocket != "" {
			socket = cfg.TmuxSocket
		}
		if socket == "" {
			socket = config.Default().TmuxSocket
		}
		pid, err := accountTmuxFor(socket, "").ServerPID(ctx)
		if err != nil {
			return err
		}
		fmt.Println(pid)
		return nil
	}

	if err := prepare(ctx, *as, *hideProcs); err != nil {
		fmt.Fprintf(os.Stderr, "vibepanel: sessions were not moved into their own scope: %v\n", err)
	}
	return nil
}

// serviceAnchor holds a user manager's sessions scope open: systemd collects a
// scope with nothing in it, and this is the one process in it that is not a
// session or the tmux server. It does nothing, and ends on SIGTERM -- which is
// what stopping the scope sends.
func serviceAnchor() error {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGTERM, syscall.SIGINT)
	signal.Ignore(syscall.SIGHUP)
	<-ch
	return nil
}

func prepare(ctx context.Context, as string, hideProcs bool) error {
	if os.Geteuid() != 0 {
		return errors.New("prepare runs as root, from the system unit; a user unit does this itself")
	}
	// The unit's environment includes the account's own env file. Everything
	// root does from here runs with none of it: a PATH or an LD_PRELOAD in that
	// file reached this process, and every program it ran as root -- systemctl,
	// busctl -- was then the account's choice of program. Measured: a PATH line
	// in the env file ran a "systemctl" from the account's home as root.
	// The two values this needs are read out of it first, and the account's
	// own processes, started with the account's credentials, get it back.
	unitEnv := os.Environ()
	os.Clearenv()
	_ = os.Setenv("PATH", "/usr/sbin:/usr/bin:/sbin:/bin")
	// A fleet instance whose egress is none or allow-list (the host wrote
	// it into the instance's environment file, which is root's). Only ever
	// takes something away.
	noResolver := envValue(unitEnv, "VIBEPANEL_FLEET_NO_RESOLVER") == "1"
	if envValue(unitEnv, "VIBEPANEL_ISOLATION") == "off" {
		// Turning isolation off only takes something away, so the account
		// may.
		return nil
	}
	if as == "" {
		return errors.New("--as is required")
	}
	u, err := user.Lookup(as)
	if err != nil {
		return err
	}
	uid, err1 := strconv.Atoi(u.Uid)
	gid, err2 := strconv.Atoi(u.Gid)
	if err1 != nil || err2 != nil || uid == 0 {
		return fmt.Errorf("refusing account %q", as)
	}
	if !cgroup.Unified() {
		return errors.New("the cgroup v2 hierarchy is not mounted")
	}
	rel, err := cgroup.Of(0)
	if err != nil {
		return err
	}
	if m, ok := cgroup.ServiceManager(rel); !ok || m != cgroup.System {
		return fmt.Errorf("not running in a system service's cgroup (%s)", rel)
	}
	socket := envValue(unitEnv, "VIBEPANEL_TMUX_SOCKET")
	if socket == "" {
		socket = config.Default().TmuxSocket
	}
	env := accountEnv(u, unitEnv)

	self, err := os.Executable()
	if err != nil {
		return err
	}
	// The pid is asked of the account's own tmux, found on its own PATH. The
	// child reads the socket from its environment; it is passed explicitly
	// so that it cannot disagree with the socket used for the scope's name.
	pidEnv := append(append([]string(nil), env...), "VIBEPANEL_TMUX_SOCKET="+socket)
	server := serverPIDAs(ctx, self, u, uid, gid, pidEnv)
	if server != 0 && hideProcs && !procHidden(server) {
		// Started before --hide-procs, and it keeps the /proc it started
		// with for as long as it runs: restarting the panel does not end it,
		// on purpose (red line 2). Said here, in the unit's log, and by
		// `host doctor`, rather than ended for the person using it.
		fmt.Fprintf(os.Stderr, "vibepanel: %s's tmux server (pid %d) was started before its processes were hidden; "+
			"its sessions can see other users' processes until it ends (its last session, or `tmux -L %s kill-server` as %s)\n",
			as, server, socket, as)
	}
	if server == 0 {
		started := false
		if hideProcs {
			// The account's environment goes over stdin, not into this
			// root child's own: see "What it will not do" above. Its
			// directory is /, not the account's home, which the unit's
			// WorkingDirectory made the current one.
			hargs := []string{"service", "prepare", "--start-server-hidden", "--as", as}
			if noResolver {
				hargs = append(hargs, "--no-resolver")
			}
			hidden := exec.CommandContext(ctx, self, hargs...)
			hidden.Env, hidden.Dir = []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin"}, "/"
			hidden.Stdin = strings.NewReader(strings.Join(env, "\x00"))
			hidden.SysProcAttr = &syscall.SysProcAttr{Cloneflags: syscall.CLONE_NEWNS}
			hidden.Stdout, hidden.Stderr = os.Stderr, os.Stderr
			if err := hidden.Run(); err != nil {
				// Linux before 5.8 has no hidepid=invisible, and there
				// ProtectProc= on the unit is a no-op as well. Starting the
				// server the ordinary way keeps the sessions' scope (red
				// line 9), which failing here would cost on top.
				fmt.Fprintf(os.Stderr, "vibepanel: %s's sessions will see other users' processes: %v\n", as, err)
			} else {
				started = true
			}
		}
		if !started && noResolver {
			// The ordinary start would give the sessions the machine's
			// resolver, which this instance's egress takes away. Left to the
			// panel instead, which starts tmux itself inside its own unit's
			// namespace, where the drop-in has masked the same paths: the
			// sessions are then outside their scope (red line 9's cost)
			// rather than able to resolve names out of the machine.
			return errors.New("the machine's resolver could not be masked for the sessions; the panel will start tmux in its own namespace")
		}
		if !started {
			cmd := exec.CommandContext(ctx, self, "service", "prepare", "--start-server")
			cmd.Env, cmd.Dir = env, u.HomeDir
			cmd.Stdout, cmd.Stderr = os.Stderr, os.Stderr
			cmd.SysProcAttr = asAccount(u, uid, gid)
			if err := cmd.Run(); err != nil {
				return fmt.Errorf("starting tmux as %s: %w", as, err)
			}
		}
		if server = serverPIDAs(ctx, self, u, uid, gid, pidEnv); server == 0 {
			return errors.New("tmux did not start")
		}
	}

	total, _ := sysmon.Memory()
	a := resources.Adoption{
		Manager: cgroup.System,
		Scope:   cgroup.ScopeName(cgroup.System, uid, socket),
		// No User here, on any systemd version: 252+ chown the delegation
		// files as part of creating the scope, which hands the account the
		// inside of it before the moves have finished being checked. The scope
		// stays root's and Adopt hands it over itself, last.
		Props: cgroup.ScopeProps{
			MemoryMax: total / 100 * resources.MaxPoolPercent,
			NoSwap:    true,
		},
		OwnerUID: uid, OwnerGID: gid,
		// Where a pid that was reused mid-move goes back to. Root's, and not
		// where the process had been, which is the account's to choose when
		// the "tmux server" is a fake on the panel's socket.
		Unit: cgroup.At(rel),
	}
	left := resources.Leftovers(cgroup.At(rel), os.Getpid(), resources.LazyProcs())
	if err := a.Adopt(ctx, server, left); err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "vibepanel: sessions are in %s (%d processes moved)\n", a.Scope, len(left))
	return nil
}

// startServerHidden starts the account's tmux server in a mount namespace
// whose /proc shows other users' processes to nobody (hidepid=invisible), for
// `--hide-procs`. It runs as root, in the namespace prepare cloned for it.
//
// ProtectProc=invisible on vibepanel@.service does not reach the sessions on
// its own, which is why this exists. systemd applies a unit's namespacing to
// ExecStart and not to a "+" ExecStartPre, and the tmux server is started
// here, in the "+" one: every session was in a mount namespace with an
// ordinary /proc. Measured in a container: a session of one instance listed
// another's tmux server and could read the command lines its panel's tmux
// clients ran, which carry that instance's token for the moment a session
// starts. The check that should have caught it looked inside the panel's
// namespace, where the panel is, rather than the sessions'.
func startServerHidden(ctx context.Context, as string, noResolver bool) error {
	if os.Geteuid() != 0 {
		return errors.New("--start-server-hidden runs as root, from prepare")
	}
	// Mounting over /proc in the namespace this was started in would cover
	// the whole machine's /proc. Refuse unless the namespace is new.
	mine, err1 := os.Readlink("/proc/self/ns/mnt")
	parent, err2 := os.Readlink("/proc/" + strconv.Itoa(os.Getppid()) + "/ns/mnt")
	host, err3 := os.Readlink("/proc/1/ns/mnt")
	if err1 != nil || err2 != nil || err3 != nil || mine == parent || mine == host {
		return fmt.Errorf("not in a mount namespace of its own (%s, %s, %s)", mine, parent, host)
	}
	// Slave before anything is mounted: the namespace starts as a copy whose
	// mounts may be shared with the host's, and a mount on a shared one
	// propagates back. Slave still lets the host's later mounts (a volume
	// mounted under /srv next week) arrive here, which private would not.
	if err := unix.Mount("", "/", "", unix.MS_REC|unix.MS_SLAVE, ""); err != nil {
		return fmt.Errorf("making / a slave mount: %w", err)
	}
	if err := unix.Mount("proc", "/proc", "proc", unix.MS_NOSUID|unix.MS_NODEV|unix.MS_NOEXEC, "hidepid=invisible"); err != nil {
		return fmt.Errorf("mounting /proc with hidepid=invisible (Linux 5.8 or newer): %w", err)
	}
	if noResolver {
		// An empty, read-only directory over each of the resolver's doors
		// that this machine has. The firewall refuses the instance a
		// resolver on port 53; these are root daemons that resolve for
		// whoever connects to a socket, which no rule on the uid sees.
		for _, p := range fleet.ResolverPaths {
			if fi, err := os.Stat(p); err != nil || !fi.IsDir() {
				continue
			}
			if err := unix.Mount("tmpfs", p, "tmpfs", unix.MS_RDONLY|unix.MS_NOSUID|unix.MS_NODEV|unix.MS_NOEXEC, "mode=0555,size=4k"); err != nil {
				return fmt.Errorf("masking %s: %w", p, err)
			}
		}
	}
	raw, err := io.ReadAll(os.Stdin)
	if err != nil {
		return err
	}
	var env []string
	for _, kv := range strings.Split(string(raw), "\x00") {
		if kv != "" {
			env = append(env, kv)
		}
	}
	u, err := user.Lookup(as)
	if err != nil {
		return err
	}
	uid, err1 := strconv.Atoi(u.Uid)
	gid, err2 := strconv.Atoi(u.Gid)
	if err1 != nil || err2 != nil || uid == 0 {
		return fmt.Errorf("refusing account %q", as)
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.CommandContext(ctx, self, "service", "prepare", "--start-server")
	cmd.Env, cmd.Dir = env, u.HomeDir
	cmd.Stdout, cmd.Stderr = os.Stderr, os.Stderr
	cmd.SysProcAttr = asAccount(u, uid, gid)
	return cmd.Run()
}

// procHidden reports whether pid's /proc hides other users' processes: the
// topmost mount on /proc in its namespace has hidepid=invisible (or 2, its
// older spelling).
func procHidden(pid int) bool {
	raw, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/mountinfo")
	if err != nil {
		return false
	}
	hidden := false
	for _, line := range strings.Split(string(raw), "\n") {
		f := strings.Fields(line)
		if len(f) < 5 || f[4] != "/proc" {
			continue
		}
		// Later lines are mounted over earlier ones; the last is what is seen.
		hidden = strings.Contains(line, "hidepid=invisible") || strings.Contains(line, "hidepid=2")
	}
	return hidden
}

func envValue(env []string, key string) string {
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok && k == key {
			return v
		}
	}
	return ""
}

// accountEnv is the unit's environment with the identity variables replaced by
// the account's own. Only ever given to processes that run as the account,
// for whom the env file is their own business.
func accountEnv(u *user.User, unitEnv []string) []string {
	shell := "/bin/sh"
	if b, err := os.ReadFile("/etc/passwd"); err == nil {
		for _, line := range strings.Split(string(b), "\n") {
			f := strings.Split(line, ":")
			if len(f) >= 7 && f[0] == u.Username && f[6] != "" {
				shell = f[6]
			}
		}
	}
	over := map[string]string{"HOME": u.HomeDir, "USER": u.Username, "LOGNAME": u.Username, "SHELL": shell}
	var env []string
	for _, kv := range unitEnv {
		k, _, _ := strings.Cut(kv, "=")
		if _, ok := over[k]; ok {
			continue
		}
		env = append(env, kv)
	}
	for k, v := range over {
		env = append(env, k+"="+v)
	}
	return env
}

func asAccount(u *user.User, uid, gid int) *syscall.SysProcAttr {
	var groups []uint32
	if ids, err := u.GroupIds(); err == nil {
		for _, g := range ids {
			if n, err := strconv.Atoi(g); err == nil {
				groups = append(groups, uint32(n))
			}
		}
	}
	return &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid), Groups: groups}}
}

func accountTmuxFor(socket, tmuxDir string) *tmux.Client {
	var tm *tmux.Client
	if tmuxDir != "" {
		tm = tmux.New(socket, tmuxDir)
	} else {
		tm = &tmux.Client{Socket: socket, Bin: "tmux"}
	}
	if bin := findAccountTmux(); bin != "" {
		tm.Bin = bin
	}
	return tm
}

func findAccountTmux() string {
	if p, err := exec.LookPath("tmux"); err == nil {
		return p
	}
	for _, candidate := range []string{"/usr/local/bin/tmux", "/opt/homebrew/bin/tmux"} {
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() && info.Mode().Perm()&0o111 != 0 {
			return candidate
		}
	}
	return ""
}

// serverPIDAs asks the account's tmux for its server pid; 0 when there is none.
// Re-execs `service prepare --server-pid` as the account so tmux is resolved
// through the account's own PATH and config (including /usr/local/bin/tmux)
// rather than root's locked-down parent PATH, and so tmux looks under
// /tmp/tmux-<uid>.
func serverPIDAs(ctx context.Context, self string, u *user.User, uid, gid int, env []string) int {
	cmd := exec.CommandContext(ctx, self, "service", "prepare", "--server-pid")
	cmd.Env, cmd.Dir = env, u.HomeDir
	if os.Geteuid() == 0 {
		cmd.SysProcAttr = asAccount(u, uid, gid)
	}
	out, err := cmd.Output()
	if err != nil {
		return 0
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(out)))
	if err != nil {
		return 0
	}
	return pid
}
