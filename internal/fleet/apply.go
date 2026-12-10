package fleet

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// Step is one change apply would make, in both languages.
//
// check decides whether it is needed against the machine as it is now; apply
// runs every check again just before the step, so a step that an earlier one
// made unnecessary (or necessary) is decided on what is there rather than on
// what the plan saw.
type Step struct {
	Instance string `json:"instance,omitempty"`
	EN       string `json:"en"`
	ZH       string `json:"zh"`
	// Lossy marks a change that cannot be undone by changing the profile
	// back: taking a share away from somebody who has already read it.
	Lossy bool `json:"lossy,omitempty"`
	// Err is a check that could not be answered; the step will fail.
	Err string `json:"error,omitempty"`

	check func(ctx context.Context) (bool, error)
	do    func(ctx context.Context) error
}

// Planner holds what every step needs.
type Planner struct {
	P     Paths
	H     *Host
	Sys   System
	Bin   string // the vibepanel binary the units start
	State *State

	// restart records instances whose panel must restart to read a changed
	// environment file. Grants need no restart: the panel reads them at
	// every session start.
	restart map[string]bool
	// daemonDirty is set when a file the host daemon reads would change, so
	// that plan shows the reload apply will make.
	daemonDirty bool
	// Warnings are things apply cannot decide for the operator: an
	// instance in the state with no profile any more.
	Warnings []string
}

// NewPlanner loads the host and its state.
func NewPlanner(p Paths, sys System, bin string) (*Planner, error) {
	h, err := LoadHost(p)
	if err != nil {
		return nil, err
	}
	st, err := LoadState(p)
	if err != nil {
		return nil, err
	}
	return &Planner{P: p, H: h, Sys: sys, Bin: bin, State: st, restart: map[string]bool{}}, nil
}

// HostUser runs the key proxy and the egress proxy.
const HostUser = "vibepanel-host"

// Resolve loads and resolves one instance's profile.
func (pl *Planner) Resolve(name string) (*Desired, error) {
	pr, err := LoadProfile(pl.P, name)
	if err != nil {
		return nil, err
	}
	d, err := Resolve(pl.H, name, pr)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", pl.P.ProfileFile(name), err)
	}
	return d, nil
}

// ResolveAll resolves every declared instance, stopping at the first error:
// a firewall written from some of the profiles is a firewall that forgot the
// others.
func (pl *Planner) ResolveAll() ([]*Desired, error) {
	names, err := ListProfiles(pl.P)
	if err != nil {
		return nil, err
	}
	var out []*Desired
	for _, n := range names {
		d, err := pl.Resolve(n)
		if err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, nil
}

// Plan returns the steps that are needed, without running any.
func Plan(ctx context.Context, steps []Step) []Step {
	var out []Step
	for _, s := range steps {
		need, err := s.check(ctx)
		if err != nil {
			s.Err = err.Error()
			out = append(out, s)
			continue
		}
		if need {
			out = append(out, s)
		}
	}
	return out
}

// Result is what one step did.
type Result struct {
	Step
	Done bool `json:"done"`
}

// Apply runs every needed step, in order, and goes on after a failure: one
// instance whose volume is missing is not a reason to leave the next one
// without its firewall rule. The returned error says how many failed.
func Apply(ctx context.Context, steps []Step) ([]Result, error) {
	var out []Result
	failed := 0
	for _, s := range steps {
		need, err := s.check(ctx)
		if err == nil && !need {
			continue
		}
		if err == nil {
			err = s.do(ctx)
		}
		r := Result{Step: s, Done: err == nil}
		if err != nil {
			r.Err = err.Error()
			failed++
		}
		out = append(out, r)
	}
	if failed > 0 {
		return out, fmt.Errorf("%d of %d changes failed", failed, len(out))
	}
	return out, nil
}

func always(context.Context) (bool, error) { return true, nil }

// fileStep writes a file when its content, mode or owner differ.
//
// flag runs whenever the file is found to need writing, in a plan as well as
// in an apply, so that a step that depends on it (a restart, a reload) is in
// the plan too rather than appearing only when apply runs it.
func (pl *Planner) fileStep(inst, path string, content func() ([]byte, error), mode os.FileMode, uid func() (int, int, error), en, zh string, flag func()) Step {
	differs := func() (bool, error) {
		want, err := content()
		if err != nil {
			return false, err
		}
		have, err := pl.Sys.ReadFile(path)
		if err != nil || !bytes.Equal(have, want) {
			return true, nil
		}
		fi, err := pl.Sys.Stat(path)
		if err != nil || fi.Mode().Perm() != mode {
			return true, nil
		}
		u, g, err := uid()
		if err != nil {
			return true, nil
		}
		hu, hg := owner(fi)
		return hu != u || hg != g, nil
	}
	after := flag
	return Step{Instance: inst, EN: en, ZH: zh,
		check: func(ctx context.Context) (bool, error) {
			need, err := differs()
			if need && err == nil && flag != nil {
				flag()
			}
			return need, err
		},
		do: func(ctx context.Context) error {
			want, err := content()
			if err != nil {
				return err
			}
			u, g, err := uid()
			if err != nil {
				return err
			}
			if err := pl.Sys.WriteFile(path, want, mode, u, g); err != nil {
				return err
			}
			if after != nil {
				after()
			}
			return nil
		}}
}

func rootOwner() (int, int, error) { return 0, 0, nil }

// HostSteps prepare the machine itself: directories, the daemon's user, the
// two unit files, the key files' ownership.
func (pl *Planner) HostSteps() []Step {
	var steps []Step
	// The daemon's user first: two of the directories below are its, and
	// a step that cannot name its owner yet fails rather than waits.
	steps = append(steps, Step{EN: "create the system user " + HostUser + " for the key and egress proxies",
		ZH: "为密钥代理和出口代理建系统用户 " + HostUser,
		check: func(ctx context.Context) (bool, error) {
			_, _, _, ok, err := pl.Sys.LookupUser(HostUser)
			return !ok, err
		},
		do: func(ctx context.Context) error {
			_, err := pl.Sys.Run(ctx, nil, "useradd", "--system", "--user-group", "--no-create-home",
				"--home-dir", "/nonexistent", "--shell", "/usr/sbin/nologin", HostUser)
			return err
		}})
	dirs := []struct {
		path string
		mode os.FileMode
		who  func() (int, int, error)
	}{
		{pl.P.Etc, 0o755, rootOwner},
		{pl.P.InstancesDir(), 0o755, rootOwner},
		// Traverse only: what an instance may read under it is decided per
		// path by an ACL, so listing it would already say too much.
		{pl.H.HomeBase, 0o711, rootOwner},
		{pl.H.InstancesRoot, 0o755, rootOwner},
		{pl.P.State, 0o750, pl.hostGroup},
		{pl.P.UsageDir(), 0o750, pl.hostOwner},
	}
	for _, d := range dirs {
		steps = append(steps, pl.dirStep("", d.path, d.mode, d.who,
			"make "+d.path, "建目录 "+d.path))
	}
	for _, v := range sortedKeys(pl.H.Volumes) {
		path := pl.H.Volumes[v].Path
		steps = append(steps, Step{EN: "make the volume " + v + " at " + path, ZH: "建共享目录 " + v + "（" + path + "）",
			check: func(ctx context.Context) (bool, error) {
				// In the plan too: an "x" there, rather than a "+" that
				// apply then refuses.
				if err := pl.trust(path); err != nil {
					return false, err
				}
				_, err := pl.Sys.Stat(path)
				return errors.Is(err, fs.ErrNotExist), nil
			},
			// 0770 root:root: nobody but root by mode. Every instance that may
			// see it is a named ACL entry, so "private" needs no rule at all.
			do: func(ctx context.Context) error {
				if err := pl.trust(path); err != nil {
					return err
				}
				return pl.Sys.MkdirAll(path, 0o770, 0, 0)
			}})
	}
	for _, a := range sortedKeys(pl.H.Accounts) {
		steps = append(steps, pl.keyStep(a, pl.H.Accounts[a].KeyFile))
	}
	// Closed to everybody the ACLs do not name. A volume or a shared file
	// the operator made with an ordinary 0755/0644 is readable by every
	// instance, private or not, and "private is the default" would be true
	// only on paper. The top of each path is enough: nothing under a
	// directory is reachable without passing through it.
	var closed []string
	for _, v := range sortedKeys(pl.H.Volumes) {
		closed = append(closed, pl.H.Volumes[v].Path)
	}
	for _, rel := range sortedKeys(pl.H.Home) {
		closed = append(closed, filepath.Join(pl.H.HomeBase, rel))
	}
	for _, path := range closed {
		steps = append(steps, Step{EN: "close " + path + " to everybody it is not shared with",
			ZH: "让没被共享的实例碰不到 " + path,
			check: func(ctx context.Context) (bool, error) {
				fi, err := pl.Sys.Lstat(path)
				if err != nil {
					return false, nil // the steps that need it say it is missing
				}
				if err := pl.trust(path); err != nil {
					return false, err
				}
				if fi.Mode()&os.ModeSymlink != 0 {
					return false, fmt.Errorf("%s is a symlink; a shared path must be the thing itself", path)
				}
				return fi.Mode().Perm()&0o007 != 0, nil
			},
			// Through a descriptor, after the directories above it are
			// checked: chmod by path follows a link, and a link put where a
			// volume was is a chmod of whatever it names.
			do: func(ctx context.Context) error {
				if err := pl.trust(path); err != nil {
					return err
				}
				return pl.Sys.CloseOthers(path)
			}})
	}
	// A volume somebody owns -- a checkout in their home, shared with the
	// team's panels -- stays theirs to work in. Without this its owner could
	// not change a file an instance made there, nor make one in a directory
	// an instance made: those carry the default entries, which name the
	// instances and not the owner. Measured, with a directory shared by
	// `host setup` from the home of whoever ran sudo.
	//
	// Only for a person: an owner that is a user with a name, and not root (a
	// volume apply made, or the operator's in /srv), not the host daemon, not
	// nobody, and never an instance's user, current or removed -- that would
	// hand an instance write on a whole volume because it happened to create
	// the top. A uid with no name is refused too: it is what a purged
	// instance leaves behind, and the next account made may be given it.
	for _, v := range sortedKeys(pl.H.Volumes) {
		path := pl.H.Volumes[v].Path
		owner := func() int {
			fi, err := pl.Sys.Lstat(path)
			if err != nil || fi.Mode()&os.ModeSymlink != 0 {
				return -1 // the volume's own steps say what is wrong with it
			}
			st, ok := fi.Sys().(*syscall.Stat_t)
			if !ok || st.Uid == 0 {
				return -1
			}
			name, ok := pl.Sys.UserName(int(st.Uid))
			if !ok || name == HostUser || name == "nobody" || strings.HasPrefix(name, UserFor("")) {
				return -1
			}
			return int(st.Uid)
		}
		steps = append(steps, Step{EN: "keep the owner of " + path + " able to change what instances make in it",
			ZH: "让 " + path + " 的所有者仍能修改实例在里面建的东西",
			check: func(ctx context.Context) (bool, error) {
				uid := owner()
				if uid < 0 {
					return false, nil
				}
				return pl.treeACL(path, uid, Write, false)
			},
			do: func(ctx context.Context) error {
				uid := owner()
				if uid < 0 {
					return nil
				}
				_, err := pl.treeACL(path, uid, Write, true)
				return err
			}})
	}
	reload := false
	steps = append(steps,
		pl.fileStep("", filepath.Join(pl.P.Units, "vibepanel@.service"),
			func() ([]byte, error) { return []byte(UnitTemplate(pl.Bin, pl.H.InstancesRoot, pl.P.Etc)), nil },
			0o644, rootOwner, "write the instance unit vibepanel@.service", "写实例单元 vibepanel@.service",
			func() { reload = true }),
		pl.fileStep("", filepath.Join(pl.P.Units, "vibepanel-host.service"),
			func() ([]byte, error) { return []byte(HostUnit(pl.Bin, pl.P.State)), nil },
			0o644, rootOwner, "write the host unit vibepanel-host.service", "写主机单元 vibepanel-host.service",
			func() { reload = true }),
		pl.fileStep("", filepath.Join(pl.P.Units, FirewallUnitName),
			func() ([]byte, error) { return []byte(FirewallUnit(pl.Bin)), nil },
			0o644, rootOwner, "write the firewall unit "+FirewallUnitName, "写防火墙单元 "+FirewallUnitName,
			func() { reload = true }),
		Step{EN: "reload systemd", ZH: "让 systemd 重新读取单元",
			check: func(context.Context) (bool, error) { return reload, nil },
			do: func(ctx context.Context) error {
				_, err := pl.Sys.Run(ctx, nil, "systemctl", "daemon-reload")
				return err
			}},
	)
	return steps
}

func (pl *Planner) hostOwner() (int, int, error) {
	uid, gid, _, ok, err := pl.Sys.LookupUser(HostUser)
	if err != nil || !ok {
		return 0, 0, fmt.Errorf("no user %s yet", HostUser)
	}
	return uid, gid, nil
}

func (pl *Planner) hostGroup() (int, int, error) {
	_, gid, err := pl.hostOwner()
	return 0, gid, err
}

func (pl *Planner) dirStep(inst, path string, mode os.FileMode, who func() (int, int, error), en, zh string) Step {
	return Step{Instance: inst, EN: en, ZH: zh,
		check: func(ctx context.Context) (bool, error) {
			if err := pl.Sys.Trusted(path, -1); err != nil {
				return false, err
			}
			fi, err := pl.Sys.Lstat(path)
			if err == nil && fi.Mode()&os.ModeSymlink != 0 {
				return false, fmt.Errorf("%s is a symlink; make it a directory", path)
			}
			if err != nil || !fi.IsDir() || fi.Mode().Perm() != mode {
				return true, nil
			}
			u, g, err := who()
			if err != nil {
				return true, nil
			}
			hu, hg := owner(fi)
			return hu != u || hg != g, nil
		},
		do: func(ctx context.Context) error {
			if err := pl.Sys.Trusted(path, -1); err != nil {
				return err
			}
			u, g, err := who()
			if err != nil {
				return err
			}
			return pl.Sys.MkdirAll(path, mode, u, g)
		}}
}

// trust checks the directories above a path root is about to change by path
// (trust.go). A volume may sit in a person's directory -- a checkout in the
// home of whoever ran setup -- so for a volume the one person who owns the
// nearest directory that exists may own its ancestors too; never an
// instance, the daemon or nobody.
func (pl *Planner) trust(path string) error {
	also := -1
	for _, v := range pl.H.Volumes {
		if v.Path == path {
			also = pl.personNear(path)
		}
	}
	return pl.Sys.Trusted(path, also)
}

// personNear is the owner of path, or of the nearest directory above it that
// exists, when that owner is a person: a user with a name that is not root,
// not the host daemon, not nobody and not an instance's.
func (pl *Planner) personNear(path string) int {
	for p := path; p != "/" && p != "."; p = filepath.Dir(p) {
		fi, err := pl.Sys.Lstat(p)
		if err != nil {
			continue
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok || st.Uid == 0 {
			return -1
		}
		name, ok := pl.Sys.UserName(int(st.Uid))
		if !ok || name == HostUser || name == "nobody" || strings.HasPrefix(name, UserFor("")) {
			return -1
		}
		return int(st.Uid)
	}
	return -1
}

// treeACL is TreeACL after trust: TreeACL opens the top of the tree by path,
// following links above it, and walks by descriptor from there.
func (pl *Planner) treeACL(path string, uid int, m Mode, apply bool) (bool, error) {
	if err := pl.trust(path); err != nil {
		return false, err
	}
	return pl.Sys.TreeACL(path, uid, m, apply)
}

// keyStep lets the key proxy read an account's key, and proves it can.
//
// The file is not enough: setup made /etc/vibepanel/secrets 0700 root:root,
// the key in it 0640 root:vibepanel-host, and the daemon could not get past
// the directory. Every session got 503, and doctor, plan and usage all said
// nothing was wrong, because each looked at the file as root. So the check is
// the daemon's own user opening it, and what is done for it is the group's
// traverse (an ACL entry, --x, nothing listable) on every directory above
// the key that others cannot already pass. An instance is in neither.
func (pl *Planner) keyStep(acct, key string) Step {
	canRead := func(ctx context.Context) error {
		if _, _, err := pl.hostOwner(); err != nil {
			return err
		}
		if _, err := pl.Sys.RunAs(ctx, HostUser, "/", nil, "test", "-r", key); err != nil {
			return fmt.Errorf("the key proxy (user %s) cannot open %s", HostUser, key)
		}
		return nil
	}
	return Step{EN: "let the key proxy read " + key, ZH: "让密钥代理能读 " + key,
		check: func(ctx context.Context) (bool, error) {
			if err := pl.Sys.Trusted(key, -1); err != nil {
				return false, fmt.Errorf("account %s: key file: %w", acct, err)
			}
			fi, err := pl.Sys.Lstat(key)
			if err != nil {
				return false, fmt.Errorf("account %s: key file %s: %w", acct, key, err)
			}
			if !fi.Mode().IsRegular() {
				return false, fmt.Errorf("account %s: key file %s is not a regular file (a link is refused: root would chown what it names)", acct, key)
			}
			_, hg, err := pl.hostGroup()
			if err != nil {
				return true, nil
			}
			u, g := owner(fi)
			need := fi.Mode().Perm() != 0o640 || u != 0 || g != hg || canRead(ctx) != nil
			if need {
				// What the daemon could not read at its last load it
				// reads at the reload this makes part of the plan.
				pl.daemonDirty = true
			}
			return need, nil
		},
		do: func(ctx context.Context) error {
			if err := pl.Sys.Trusted(key, -1); err != nil {
				return err
			}
			_, hg, err := pl.hostGroup()
			if err != nil {
				return err
			}
			if err := pl.Sys.PrepareKey(key, hg); err != nil {
				return err
			}
			// The directories above are root's alone (Trusted), so setfacl
			// by path names what was checked.
			for dir := filepath.Dir(key); dir != "/" && dir != "."; dir = filepath.Dir(dir) {
				fi, err := pl.Sys.Stat(dir)
				if err != nil {
					return err
				}
				if fi.Mode().Perm()&0o001 == 0 {
					if _, err := pl.Sys.Run(ctx, nil, "setfacl", "-m", "g:"+HostUser+":--x", "--", dir); err != nil {
						return err
					}
				}
			}
			// Said here, rather than found later as a 503 in somebody's
			// session.
			if err := canRead(ctx); err != nil {
				return fmt.Errorf("%w, even with traverse on every directory above it", err)
			}
			pl.daemonDirty = true
			return nil
		}}
}

// instUser looks up an instance's user at the moment a step needs it.
func (pl *Planner) instUser(d *Desired) (uid, gid int, home string, err error) {
	uid, gid, home, ok, err := pl.Sys.LookupUser(d.User)
	if err != nil {
		return 0, 0, "", err
	}
	if !ok {
		return 0, 0, "", fmt.Errorf("no user %s", d.User)
	}
	return uid, gid, home, nil
}

// InstanceSteps converge one instance: everything up to starting its panel,
// which StartSteps does once the firewall that holds it is loaded.
func (pl *Planner) InstanceSteps(d *Desired) []Step {
	n := d.Name
	is := pl.State.Ensure(n, pl.H.ListenBase)
	home := filepath.Join(pl.H.InstancesRoot, n)
	var steps []Step

	steps = append(steps, Step{Instance: n,
		EN: "create the user " + d.User + " with its home at " + home,
		ZH: "建用户 " + d.User + "，家目录 " + home,
		check: func(ctx context.Context) (bool, error) {
			_, _, _, ok, err := pl.Sys.LookupUser(d.User)
			return !ok, err
		},
		do: func(ctx context.Context) error {
			_, err := pl.Sys.Run(ctx, nil, "useradd", "--system", "--user-group", "--create-home",
				"--home-dir", home, "--shell", "/bin/bash", d.User)
			return err
		}})
	// 0700 whatever useradd's HOME_MODE says: the home is the instance.
	steps = append(steps, pl.dirStep(n, home, 0o700, func() (int, int, error) {
		uid, gid, _, err := pl.instUser(d)
		return uid, gid, err
	}, "make "+home+" its own (0700)", "把 "+home+" 设成只有它自己能进（0700）"))

	envStep := pl.fileStep(n, pl.P.EnvFile(n),
		func() ([]byte, error) { return []byte(PanelEnv(d, pl.H, is, pl.P)), nil },
		0o600, rootOwner, "write its panel's environment (port "+strconv.Itoa(is.Port)+")",
		"写它的面板的环境（端口 "+strconv.Itoa(is.Port)+"）",
		func() { pl.restart[n] = true })
	// The restart it owes is written down before it is owed: an apply that
	// dies, or a restart that fails, between the two would otherwise leave
	// a panel running on the old port or proxy with an environment file
	// that already matches, and no later apply would ever notice.
	marker := pl.restartMarker(n)
	writeEnv := envStep.do
	envStep.do = func(ctx context.Context) error {
		if err := pl.Sys.WriteFile(marker, []byte("restart\n"), 0o600, 0, 0); err != nil {
			return err
		}
		return writeEnv(ctx)
	}
	steps = append(steps, envStep)

	steps = append(steps, pl.fileStep(n, pl.P.GrantsFile(n),
		func() ([]byte, error) {
			if is.Token == "" {
				return nil, fmt.Errorf("%s has no token; apply again", n)
			}
			g := Grants{Version: GrantsVersion, Instance: n, Preset: d.Preset,
				Env: SessionEnv(d, pl.H, is, pl.P), Lines: Describe(d, pl.H, false)}
			raw, err := json.MarshalIndent(g, "", "  ")
			return append(raw, '\n'), err
		},
		// Group-readable by the instance and nobody else: it holds the
		// instance's token.
		0o640, func() (int, int, error) {
			_, gid, _, err := pl.instUser(d)
			return 0, gid, err
		}, "write what it was given (the grants file its panel shows)", "写它被授予了什么（面板里显示的那份）", nil))

	// What is shared now, by path, with the link that goes with it. Kept in
	// the state so that a volume or a file taken out of host.toml altogether
	// -- which no profile line can name any more -- is taken back too, rather
	// than left shared by an ACL nothing describes.
	now := map[string]string{}
	// Paths a step below already brings to what the profile says, shared or
	// taken away. The reclaim loop is for what nothing below names; without
	// this a volume made private in a profile was taken back twice in the
	// plan, the second time "because it is no longer in host.toml", which it
	// still was, and apply then did one of the two.
	handled := map[string]bool{}
	for _, v := range sortedKeys(d.Volumes) {
		vol := pl.H.Volumes[v]
		rel := filepath.Join("volumes", v)
		handled[vol.Path] = true
		steps = append(steps, pl.aclStep(d, vol.Path, d.Volumes[v], "volume "+v, "共享目录 "+v, true))
		steps = append(steps, pl.linkStep(d, is, home, rel, vol.Path, d.Volumes[v] != Private))
		if d.Volumes[v] != Private {
			now[vol.Path] = rel
		}
	}
	for _, rel := range sortedKeys(d.Home) {
		m := d.Home[rel]
		base := filepath.Join(pl.H.HomeBase, rel)
		handled[base] = true
		aclMode := Private
		if m == Read {
			aclMode = Read
			now[base] = rel
		}
		steps = append(steps, pl.aclStep(d, base, aclMode, "~/"+rel, "~/"+rel, false))
		switch m {
		case Read:
			steps = append(steps, pl.linkStep(d, is, home, rel, base, true))
		case Seed:
			steps = append(steps, pl.seedStep(d, home, rel, base))
		case Private:
			steps = append(steps, pl.linkStep(d, is, home, rel, base, false))
		}
	}
	for _, path := range sortedKeys(is.Shared) {
		if _, ok := now[path]; ok || handled[path] {
			continue
		}
		rel := is.Shared[path]
		steps = append(steps, pl.reclaimStep(d, is, path))
		steps = append(steps, pl.linkStep(d, is, home, rel, path, false))
	}
	if is.Shared == nil {
		is.Shared = map[string]string{}
	}
	for path, rel := range now {
		is.Shared[path] = rel
	}

	steps = append(steps, pl.limitStep(d))
	steps = append(steps, pl.resolverStep(d))
	steps = append(steps, pl.accountStep(d, is))
	return steps
}

// StartSteps start an instance's panel, or restart it to read what changed.
//
// After FinishSteps, never before: a panel started before its firewall rule
// is loaded is an instance whose egress is "none" on paper and the internet
// in fact, for as long as the rest of apply takes, and on the first apply of
// a machine that was every instance.
func (pl *Planner) StartSteps(d *Desired) []Step {
	n := d.Name
	marker := pl.restartMarker(n)
	var steps []Step
	unit := "vibepanel@" + n
	steps = append(steps, Step{Instance: n, EN: "start its panel and start it at boot (" + unit + ")",
		ZH: "启动它的面板，并设为开机启动（" + unit + "）",
		check: func(ctx context.Context) (bool, error) {
			en, _ := pl.Sys.Run(ctx, nil, "systemctl", "is-enabled", unit)
			ac, _ := pl.Sys.Run(ctx, nil, "systemctl", "is-active", unit)
			return en != "enabled" || ac != "active", nil
		},
		do: func(ctx context.Context) error {
			ac, _ := pl.Sys.Run(ctx, nil, "systemctl", "is-active", unit)
			_, err := pl.Sys.Run(ctx, nil, "systemctl", "enable", "--now", unit)
			if err == nil && ac != "active" {
				// Started just now, so it read the environment as it is.
				pl.restart[n] = false
				return pl.Sys.Remove(marker)
			}
			return err
		}})
	// Safe because of red line 2: the sessions belong to the tmux server, and
	// restarting the panel is restarting a viewer.
	steps = append(steps, Step{Instance: n, EN: "restart its panel to read the new environment (sessions keep running)",
		ZH: "重启它的面板以读取新环境（会话不受影响）",
		check: func(ctx context.Context) (bool, error) {
			if pl.restart[n] {
				return true, nil
			}
			_, err := pl.Sys.Lstat(marker)
			return err == nil, nil
		},
		do: func(ctx context.Context) error {
			if _, err := pl.Sys.Run(ctx, nil, "systemctl", "restart", unit); err != nil {
				return err
			}
			pl.restart[n] = false
			return pl.Sys.Remove(marker)
		}})
	return steps
}

func (pl *Planner) restartMarker(n string) string {
	return filepath.Join(pl.P.State, "restart-"+n)
}

// aclStep gives an instance's user exactly the access a mode says on a path.
//
// Recursive, and with a default entry on every directory so that a file one
// instance creates in a shared volume is readable (or writable) by the others
// that share it -- without that, "shared" lasts until the first new file.
// acl.go does the walk, by descriptor, so a writer of the volume cannot steer
// root's walk out of it with a symlink swapped in mid-walk. A hard link to
// somebody else's file is the other way out, and fs.protected_hardlinks (on by
// default everywhere systemd is) refuses to create one; `host doctor` says so
// when it is off.
//
// made says whether apply creates the path itself (a volume): on a machine
// where it does not exist yet the plan shows the step rather than an error.
func (pl *Planner) aclStep(d *Desired, path string, m Mode, what, whatZH string, made bool) Step {
	en, zh := fmt.Sprintf("let %s %s %s", d.User, map[Mode]string{Read: "read", Write: "read and change"}[m], path),
		fmt.Sprintf("让 %s %s %s（%s）", d.User, map[Mode]string{Read: "读取", Write: "读写"}[m], path, whatZH)
	if m == Private {
		en, zh = fmt.Sprintf("take %s away from %s", what, d.User), fmt.Sprintf("收回 %s 对 %s 的访问", d.User, whatZH)
	}
	return Step{Instance: d.Name, EN: en, ZH: zh, Lossy: m == Private,
		check: func(ctx context.Context) (bool, error) {
			if err := pl.trust(path); err != nil {
				return false, err
			}
			if _, err := pl.Sys.Lstat(path); err != nil {
				switch {
				case m == Private:
					return false, nil
				case made:
					return true, nil
				}
				return false, fmt.Errorf("%s does not exist: create it, or take %s out of [home] in %s",
					path, what, pl.P.HostFile())
			}
			uid, _, _, ok, err := pl.Sys.LookupUser(d.User)
			if err != nil || !ok {
				return m != Private, err
			}
			return pl.treeACL(path, uid, m, false)
		},
		do: func(ctx context.Context) error {
			uid, _, _, err := pl.instUser(d)
			if err != nil {
				return err
			}
			if _, err := pl.treeACL(path, uid, m, true); err != nil {
				return err
			}
			if m == Private {
				return nil
			}
			// Every directory above it that the user cannot already pass
			// through gets traverse and nothing more. These are the host's
			// (/srv, /etc/vibepanel/home), never an instance's, so setfacl by
			// path is safe here.
			for dir := filepath.Dir(path); dir != "/" && dir != "."; dir = filepath.Dir(dir) {
				fi, err := pl.Sys.Stat(dir)
				if err != nil {
					return err
				}
				if fi.Mode().Perm()&0o001 == 0 {
					if _, err := pl.Sys.Run(ctx, nil, "setfacl", "-m", "u:"+d.User+":--x", "--", dir); err != nil {
						return err
					}
				}
			}
			return nil
		}}
}

// reclaimStep takes back a path that was shared and is no longer declared at
// all: a volume or a home file removed from host.toml.
func (pl *Planner) reclaimStep(d *Desired, is *InstanceState, path string) Step {
	return Step{Instance: d.Name, EN: "take " + path + " back from " + d.User + " (no longer in host.toml)",
		ZH: "收回 " + d.User + " 对 " + path + " 的访问（host.toml 里已经没有它）", Lossy: true,
		check: func(ctx context.Context) (bool, error) {
			uid, _, _, ok, err := pl.Sys.LookupUser(d.User)
			if err != nil || !ok {
				return false, err
			}
			if _, err := pl.Sys.Lstat(path); err != nil {
				delete(is.Shared, path)
				return false, nil
			}
			need, err := pl.treeACL(path, uid, Private, false)
			if err == nil && !need {
				delete(is.Shared, path)
			}
			return need, err
		},
		do: func(ctx context.Context) error {
			uid, _, _, err := pl.instUser(d)
			if err != nil {
				return err
			}
			if _, err := pl.treeACL(path, uid, Private, true); err != nil {
				return err
			}
			delete(is.Shared, path)
			return nil
		}}
}

// linkStep puts a symlink in the instance's home, or takes ours away.
//
// Done as the instance's user, through `vibepanel host link`, never as root:
// the home is the instance's, and root creating a path inside a directory
// somebody else controls is the textbook way for that somebody to point
// root at /etc.
func (pl *Planner) linkStep(d *Desired, is *InstanceState, home, rel, target string, want bool) Step {
	dest := filepath.Join(home, rel)
	en, zh := "link ~/"+rel+" to "+target, "把 ~/"+rel+" 链接到 "+target
	if !want {
		en, zh = "remove the link ~/"+rel, "去掉链接 ~/"+rel
	}
	// A link this machine made earlier and that now points somewhere else:
	// the volume moved, or the instance was given the host's file where it
	// had been given a copy. Replaced; a link the instance made itself is not.
	stale := func() (string, bool) {
		have, err := pl.Sys.Readlink(dest)
		if err != nil || have == target {
			return "", false
		}
		if _, ok := is.Shared[have]; ok || strings.HasPrefix(have, pl.H.HomeBase+"/") {
			return have, true
		}
		for _, v := range pl.H.Volumes {
			if have == v.Path {
				return have, true
			}
		}
		return "", false
	}
	return Step{Instance: d.Name, EN: en, ZH: zh,
		check: func(ctx context.Context) (bool, error) {
			have, err := pl.Sys.Readlink(dest)
			ours := err == nil && have == target
			if !want {
				return ours, nil
			}
			if ours {
				return false, nil
			}
			if _, err := pl.Sys.Lstat(target); err != nil && !strings.HasPrefix(target, pl.H.HomeBase+"/") {
				return true, nil // a volume apply has not made yet
			} else if err != nil {
				return false, fmt.Errorf("%s does not exist, so ~/%s would point at nothing", target, rel)
			}
			fi, lerr := pl.Sys.Lstat(dest)
			switch {
			case lerr != nil:
				return true, nil
			case fi.Mode()&os.ModeSymlink == 0:
				return false, fmt.Errorf("~/%s in %s is the instance's own (a copy seeded earlier, or its own file); move it away to share the host's", rel, d.Name)
			}
			if _, ok := stale(); !ok {
				return false, fmt.Errorf("~/%s in %s is a link to %s, which this machine did not make; remove it to share the host's", rel, d.Name, have)
			}
			return true, nil
		},
		do: func(ctx context.Context) error {
			if !want {
				_, err := pl.Sys.RunAs(ctx, d.User, home, nil, pl.Bin, "host", "unlink", target, dest)
				return err
			}
			if old, ok := stale(); ok {
				if _, err := pl.Sys.RunAs(ctx, d.User, home, nil, pl.Bin, "host", "unlink", old, dest); err != nil {
					return err
				}
			}
			_, err := pl.Sys.RunAs(ctx, d.User, home, nil, pl.Bin, "host", "link", target, dest)
			return err
		}}
}

// seedStep copies a file or tree into the instance's home once.
//
// Root reads the host's copy and hands it over as a tar on stdin; the
// instance's user writes it. The user never needs read access to the host's
// copy, and root never writes into the user's home.
func (pl *Planner) seedStep(d *Desired, home, rel, base string) Step {
	dest := filepath.Join(home, rel)
	return Step{Instance: d.Name, EN: "copy " + base + " to ~/" + rel + " (once; it is the instance's own after this)",
		ZH: "把 " + base + " 复制到 ~/" + rel + "（只复制这一次，之后归实例自己）",
		check: func(ctx context.Context) (bool, error) {
			// A link to the host's copy is what `read` left behind; `seed`
			// replaces it with a copy. Anything else there is the instance's.
			if have, err := pl.Sys.Readlink(dest); err == nil && have != base {
				return false, nil
			} else if err != nil {
				if _, err := pl.Sys.Lstat(dest); err == nil {
					return false, nil
				}
			}
			if _, err := pl.Sys.Stat(base); err != nil {
				return false, fmt.Errorf("%s does not exist: create it, or take ~/%s out of [home] in %s", base, rel, pl.P.HostFile())
			}
			return true, nil
		},
		do: func(ctx context.Context) error {
			if err := pl.trust(base); err != nil {
				return err
			}
			tarball, err := tarTree(base, rel)
			if err != nil {
				return err
			}
			if _, err := pl.Sys.RunAs(ctx, d.User, home, nil, pl.Bin, "host", "unlink", base, dest); err != nil {
				return err
			}
			_, err = pl.Sys.RunAs(ctx, d.User, home, tarball, pl.Bin, "host", "seed", home)
			return err
		}}
}

// tarTree packs base as rel. Regular files and directories only: a symlink in
// the host's copy would arrive as a link into the host's tree, which is a read
// share by another name.
func tarTree(base, rel string) ([]byte, error) {
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	err := filepath.WalkDir(base, func(p string, de fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		fi, err := de.Info()
		if err != nil {
			return err
		}
		if !fi.Mode().IsRegular() && !fi.IsDir() {
			return nil
		}
		sub, _ := filepath.Rel(base, p)
		name := filepath.ToSlash(filepath.Join(rel, sub))
		hdr := &tar.Header{Name: name, Mode: int64(fi.Mode().Perm()), ModTime: fi.ModTime()}
		if fi.IsDir() {
			hdr.Typeflag, hdr.Name = tar.TypeDir, name+"/"
			return tw.WriteHeader(hdr)
		}
		hdr.Typeflag, hdr.Size = tar.TypeReg, fi.Size()
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		_, err = tw.Write(raw)
		return err
	})
	if err != nil {
		return nil, err
	}
	if err := tw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// ScopeUnit is the sessions' scope for an instance's user: the system
// manager's name for it (cgroup.ScopeName), since every instance is a system
// unit.
func ScopeUnit(uid int) string { return "vibepanel-sessions-" + strconv.Itoa(uid) + ".scope" }

// limitStep caps the instance's sessions.
//
// On the sessions' scope, never on vibepanel@<name>.service: red line 9. One
// instance's sessions filling a limit the panel is also inside is the panel
// that stops answering exactly when somebody needs to see why. A drop-in, so
// the cap holds for a scope that does not exist yet and for one made again
// after a reboot; set-property --runtime as well, so a running one takes it
// now.
func (pl *Planner) limitStep(d *Desired) Step {
	content := ""
	if d.MemoryMax > 0 || d.CPUQuota > 0 {
		content = "# Written by `vibepanel host apply`.\n[Scope]\n"
		if d.MemoryMax > 0 {
			content += "MemoryMax=" + strconv.FormatUint(d.MemoryMax, 10) + "\n"
		}
		if d.CPUQuota > 0 {
			content += "CPUQuota=" + strconv.Itoa(d.CPUQuota) + "%\n"
		}
	}
	dropin := func() (string, string, error) {
		uid, _, _, err := pl.instUser(d)
		if err != nil {
			return "", "", err
		}
		unit := ScopeUnit(uid)
		return unit, filepath.Join(pl.P.Units, unit+".d", "50-fleet.conf"), nil
	}
	en, zh := "cap its sessions", "给它的会话设上限"
	if content == "" {
		en, zh = "remove the cap on its sessions", "去掉它的会话上限"
	}
	return Step{Instance: d.Name, EN: en, ZH: zh,
		check: func(ctx context.Context) (bool, error) {
			_, path, err := dropin()
			if err != nil {
				return content != "", nil
			}
			have, rerr := pl.Sys.ReadFile(path)
			if content == "" {
				return rerr == nil, nil
			}
			return rerr != nil || string(have) != content, nil
		},
		do: func(ctx context.Context) error {
			unit, path, err := dropin()
			if err != nil {
				return err
			}
			if content == "" {
				if err := pl.Sys.Remove(path); err != nil {
					return err
				}
			} else if err := pl.Sys.WriteFile(path, []byte(content), 0o644, 0, 0); err != nil {
				return err
			}
			if _, err := pl.Sys.Run(ctx, nil, "systemctl", "daemon-reload"); err != nil {
				return err
			}
			if ac, _ := pl.Sys.Run(ctx, nil, "systemctl", "is-active", unit); ac == "active" {
				mem, cpu := "infinity", ""
				if d.MemoryMax > 0 {
					mem = strconv.FormatUint(d.MemoryMax, 10)
				}
				if d.CPUQuota > 0 {
					cpu = strconv.Itoa(d.CPUQuota) + "%"
				}
				if _, err := pl.Sys.Run(ctx, nil, "systemctl", "set-property", "--runtime", unit,
					"MemoryMax="+mem, "CPUQuota="+cpu); err != nil {
					return err
				}
			}
			return nil
		}}
}

// ResolverPaths are the ways to ask the machine's resolver for a name without
// a packet to port 53: systemd-resolved's varlink socket (nss-resolve's way),
// the system D-Bus (resolved's other door, org.freedesktop.resolve1), and
// nscd's socket, which resolves hosts for whoever asks it. The firewall
// refuses an instance with egress none or allow-list the loopback resolver;
// each of these is a root daemon doing the lookup on its behalf, which no rule
// on the instance's uid sees. A name looked up is a question sent out, and a
// tunnel can be built from questions.
var ResolverPaths = []string{"/run/systemd/resolve", "/run/dbus", "/run/nscd"}

// NoResolver is whether an egress mode takes the machine's resolver away.
func NoResolver(egress string) bool { return egress == EgressNone || egress == EgressAllowList }

// resolverStep takes the resolver's doors away from a restricted instance's
// panel, by a drop-in on its unit. The sessions are in the tmux server's
// namespace, which `service prepare` makes and masks the same paths in
// (VIBEPANEL_FLEET_NO_RESOLVER in the environment file says to). Both are
// needed: a session can reach any directory through /proc/<pid>/root of a
// process of its own user, and the panel is one.
func (pl *Planner) resolverStep(d *Desired) Step {
	path := filepath.Join(pl.P.Units, "vibepanel@"+d.Name+".service.d", "50-fleet.conf")
	content := ""
	if NoResolver(d.Egress) {
		content = "# Written by `vibepanel host apply`: egress " + d.Egress + " has no resolver.\n[Service]\nInaccessiblePaths="
		for i, p := range ResolverPaths {
			if i > 0 {
				content += " "
			}
			content += "-" + p
		}
		content += "\n"
	}
	en, zh := "take the machine's resolver away from its panel and sessions", "不让它的面板和会话使用本机的域名解析"
	if content == "" {
		en, zh = "give its panel the machine's resolver back", "恢复它的面板对本机域名解析的使用"
	}
	return Step{Instance: d.Name, EN: en, ZH: zh,
		check: func(ctx context.Context) (bool, error) {
			have, err := pl.Sys.ReadFile(path)
			need := content == "" && err == nil || content != "" && (err != nil || string(have) != content)
			if need {
				pl.restart[d.Name] = true
			}
			return need, nil
		},
		do: func(ctx context.Context) error {
			if content == "" {
				if err := pl.Sys.Remove(path); err != nil {
					return err
				}
			} else if err := pl.Sys.WriteFile(path, []byte(content), 0o644, 0, 0); err != nil {
				return err
			}
			// Written down before it is owed, as the environment's restart is.
			if err := pl.Sys.WriteFile(pl.restartMarker(d.Name), []byte("restart\n"), 0o600, 0, 0); err != nil {
				return err
			}
			pl.restart[d.Name] = true
			_, err := pl.Sys.Run(ctx, nil, "systemctl", "daemon-reload")
			return err
		}}
}

// accountStep creates the panel's first account, so the instance is usable
// without anybody opening a browser to a setup token first.
//
// The password is generated, handed over on stdin (there is no --password
// flag anywhere, cmd/vibepanel/account.go says why) and left beside the
// profile for root to read and pass on.
func (pl *Planner) accountStep(d *Desired, is *InstanceState) Step {
	return Step{Instance: d.Name, EN: "create its panel account " + d.Login + " (password in " + pl.P.PasswordFile(d.Name) + ")",
		ZH:    "建它的面板账号 " + d.Login + "（密码在 " + pl.P.PasswordFile(d.Name) + "）",
		check: func(context.Context) (bool, error) { return d.Login != "" && !is.AccountMade, nil },
		do: func(ctx context.Context) error {
			_, _, home, err := pl.instUser(d)
			if err != nil {
				return err
			}
			pwPath := pl.P.PasswordFile(d.Name)
			pw, err := pl.Sys.ReadFile(pwPath)
			if err != nil {
				b := make([]byte, 18)
				if _, err := rand.Read(b); err != nil {
					return err
				}
				pw = []byte(base64.RawURLEncoding.EncodeToString(b) + "\n")
				if err := pl.Sys.WriteFile(pwPath, pw, 0o600, 0, 0); err != nil {
					return err
				}
			}
			out, err := pl.Sys.RunAs(ctx, d.User, home, pw, pl.Bin, "account", "create",
				"--username", d.Login, "--password-stdin")
			if err != nil && !strings.Contains(out, "already has an account") {
				return err
			}
			is.AccountMade = true
			return nil
		}}
}

// FinishSteps write the state and the firewall, and tell the host daemon,
// once every instance is done.
func (pl *Planner) FinishSteps(ds []*Desired) []Step {
	statePath := pl.P.StateFile()
	dirty := func() { pl.daemonDirty = true }
	stateStep := pl.fileStep("", statePath, func() ([]byte, error) { return pl.State.Marshal(), nil },
		0o640, pl.hostGroup, "record ports and tokens in "+statePath, "把端口和令牌记进 "+statePath, dirty)

	ruleset := func() ([]byte, error) {
		var insts []NftInstance
		for _, d := range ds {
			uid, _, _, ok, err := pl.Sys.LookupUser(d.User)
			if err != nil {
				return nil, err
			}
			if !ok {
				continue
			}
			in := NftInstance{Name: d.Name, UID: uid, Egress: d.Egress}
			if is, ok := pl.State.Instances[d.Name]; ok {
				in.Port = is.Port
			}
			if e, ok := pl.H.Exits[d.ExitName()]; ok {
				in.Mark = e.Mark
			}
			insts = append(insts, in)
		}
		// Every user this machine made for an instance that no profile
		// declares now reaches nothing. Two ways to be one: the profile
		// deleted by hand rather than by `host rm` (a token still live,
		// nothing to say what it may reach), and `host rm` without --purge,
		// which keeps the user and its home for a re-declaration -- and
		// kept it with whatever egress the machine has, since its rules
		// went with its profile. Failing open would be the firewall quietly
		// forgetting either.
		declared := map[string]bool{}
		for _, d := range ds {
			declared[d.Name] = true
		}
		for _, n := range pl.State.Names() {
			if declared[n] {
				continue
			}
			uid, _, _, ok, err := pl.Sys.LookupUser(UserFor(n))
			if err != nil {
				return nil, err
			}
			if ok {
				// No port: it has no panel, so every panel's port is
				// another's.
				insts = append(insts, NftInstance{Name: n, UID: uid, Egress: EgressNone})
			}
		}
		return []byte(RenderNft(insts, pl.H.ListenBase)), nil
	}
	fwDirty := false
	fwStep := pl.fileStep("", pl.P.RulesetFile(), ruleset, 0o644, rootOwner,
		"write the firewall table "+NftTable, "写防火墙表 "+NftTable, func() { fwDirty = true })

	// Loaded by its own unit (FirewallUnit), which every instance's unit
	// requires, and before StartSteps: AllSteps puts this ahead of every
	// panel it starts.
	fwPrintFile := filepath.Join(pl.P.State, "firewall.sha256")
	fwPrint := func() string {
		raw, _ := pl.Sys.ReadFile(pl.P.RulesetFile())
		sum := sha256.Sum256(raw)
		return hex.EncodeToString(sum[:])
	}
	loadStep := Step{EN: "load the firewall (" + FirewallUnitName + ")", ZH: "加载防火墙（" + FirewallUnitName + "）",
		check: func(ctx context.Context) (bool, error) {
			have, _ := pl.Sys.ReadFile(fwPrintFile)
			if fwDirty || strings.TrimSpace(string(have)) != fwPrint() {
				return true, nil
			}
			ac, _ := pl.Sys.Run(ctx, nil, "systemctl", "is-active", FirewallUnitName)
			return ac != "active", nil
		},
		do: func(ctx context.Context) error {
			if _, err := pl.Sys.Run(ctx, nil, "systemctl", "enable", FirewallUnitName); err != nil {
				return err
			}
			if _, err := pl.Sys.Run(ctx, nil, "systemctl", "reload-or-restart", FirewallUnitName); err != nil {
				return err
			}
			fwDirty = false
			return pl.Sys.WriteFile(fwPrintFile, []byte(fwPrint()+"\n"), 0o644, 0, 0)
		}}

	// The daemon reads the profiles, the state and the keys when it starts
	// and when it is reloaded; the fingerprint is how apply knows whether
	// anything it reads changed since the last reload.
	print := func() string {
		h := sha256.New()
		for _, f := range []string{pl.P.HostFile(), statePath} {
			raw, _ := pl.Sys.ReadFile(f)
			h.Write(raw)
		}
		for _, d := range ds {
			raw, _ := pl.Sys.ReadFile(pl.P.ProfileFile(d.Name))
			h.Write([]byte(d.Name))
			h.Write(raw)
		}
		for _, a := range sortedKeys(pl.H.Accounts) {
			raw, _ := pl.Sys.ReadFile(pl.H.Accounts[a].KeyFile)
			h.Write(raw)
		}
		return hex.EncodeToString(h.Sum(nil))
	}
	printFile := filepath.Join(pl.P.State, "applied.sha256")
	reloadStep := Step{EN: "reload the host daemon (key proxy, egress proxy)",
		ZH: "重新加载主机守护进程（密钥代理、出口代理）",
		check: func(ctx context.Context) (bool, error) {
			have, _ := pl.Sys.ReadFile(printFile)
			if pl.daemonDirty || strings.TrimSpace(string(have)) != print() {
				return true, nil
			}
			ac, _ := pl.Sys.Run(ctx, nil, "systemctl", "is-active", "vibepanel-host")
			return ac != "active", nil
		},
		do: func(ctx context.Context) error {
			if _, err := pl.Sys.Run(ctx, nil, "systemctl", "enable", "vibepanel-host"); err != nil {
				return err
			}
			if _, err := pl.Sys.Run(ctx, nil, "systemctl", "reload-or-restart", "vibepanel-host"); err != nil {
				return err
			}
			pl.daemonDirty = false
			return pl.Sys.WriteFile(printFile, []byte(print()+"\n"), 0o644, 0, 0)
		}}
	return []Step{stateStep, fwStep, loadStep, reloadStep}
}

// FirewallUnitName loads the fleet's nftables table.
const FirewallUnitName = "vibepanel-firewall.service"

// orphans are instances the state holds a live token for and no profile
// declares.
func (pl *Planner) orphans(ds []*Desired) []string {
	declared := map[string]bool{}
	for _, d := range ds {
		declared[d.Name] = true
	}
	var out []string
	for _, n := range pl.State.Names() {
		if !declared[n] && pl.State.Instances[n].Token != "" {
			out = append(out, n)
		}
	}
	return out
}

// AllSteps is a whole apply: the host, every named instance, the finish.
// The finish always sees every declared instance, named or not, because the
// firewall is one table for all of them.
func (pl *Planner) AllSteps(names []string) ([]Step, error) {
	all, err := pl.ResolveAll()
	if err != nil {
		return nil, err
	}
	want := map[string]bool{}
	for _, n := range names {
		want[n] = true
	}
	steps := pl.HostSteps()
	var start []Step
	for _, d := range all {
		if len(names) == 0 || want[d.Name] {
			steps = append(steps, pl.InstanceSteps(d)...)
			start = append(start, pl.StartSteps(d)...)
			delete(want, d.Name)
		}
	}
	for n := range want {
		return nil, fmt.Errorf("no instance %q (no %s)", n, pl.P.ProfileFile(n))
	}
	// Ports for instances not named this time still have to be in the
	// state before it is written.
	for _, d := range all {
		pl.State.Ensure(d.Name, pl.H.ListenBase)
	}
	for _, n := range pl.orphans(all) {
		pl.Warnings = append(pl.Warnings, fmt.Sprintf(
			"%s has no profile (%s) but was never removed: its egress is closed until `vibepanel host rm %s --yes` takes it down or the profile is put back",
			n, pl.P.ProfileFile(n), n))
	}
	// The firewall before any panel starts: StartSteps' comment says why.
	steps = append(steps, pl.FinishSteps(all)...)
	return append(steps, start...), nil
}

// RemoveSteps take an instance out of the fleet.
//
// Its panel stops and its sessions end -- the sessions' scope is stopped,
// because a tmux server left running as a user nobody manages any more is a
// process holding the instance's last token and nobody's attention. Its
// shares are taken back and its files in /etc go. The user and its home stay
// unless purge says otherwise: a removal is undone by declaring the same name
// again, and the home is where somebody's work is.
func (pl *Planner) RemoveSteps(name string, purge bool) []Step {
	d := &Desired{Name: name, User: UserFor(name), Accounts: map[string]Mode{}, Volumes: map[string]Mode{}, Home: map[string]Mode{}}
	unit := "vibepanel@" + name
	exists := func() bool {
		_, _, _, ok, _ := pl.Sys.LookupUser(d.User)
		return ok
	}
	steps := []Step{{Instance: name, EN: "stop its panel and do not start it at boot", ZH: "停掉它的面板，取消开机启动",
		check: func(ctx context.Context) (bool, error) {
			en, _ := pl.Sys.Run(ctx, nil, "systemctl", "is-enabled", unit)
			ac, _ := pl.Sys.Run(ctx, nil, "systemctl", "is-active", unit)
			return en == "enabled" || ac == "active", nil
		},
		do: func(ctx context.Context) error {
			_, err := pl.Sys.Run(ctx, nil, "systemctl", "disable", "--now", unit)
			return err
		}},
		{Instance: name, EN: "end its sessions", ZH: "结束它的会话", Lossy: true,
			check: func(ctx context.Context) (bool, error) {
				uid, _, _, err := pl.instUser(d)
				if err != nil {
					return false, nil
				}
				ac, _ := pl.Sys.Run(ctx, nil, "systemctl", "is-active", ScopeUnit(uid))
				return ac == "active", nil
			},
			do: func(ctx context.Context) error {
				uid, _, _, err := pl.instUser(d)
				if err != nil {
					return err
				}
				_, err = pl.Sys.Run(ctx, nil, "systemctl", "stop", ScopeUnit(uid))
				return err
			}},
	}
	paths := map[string]string{}
	for _, v := range sortedKeys(pl.H.Volumes) {
		paths[pl.H.Volumes[v].Path] = "the volume " + v
	}
	for _, rel := range sortedKeys(pl.H.Home) {
		paths[filepath.Join(pl.H.HomeBase, rel)] = "~/" + rel
	}
	if is, ok := pl.State.Instances[name]; ok {
		for p := range is.Shared {
			if _, ok := paths[p]; !ok {
				paths[p] = p
			}
		}
	}
	for _, path := range sortedKeys(paths) {
		steps = append(steps, Step{Instance: name, EN: "take " + paths[path] + " back", ZH: "收回 " + paths[path],
			check: func(ctx context.Context) (bool, error) {
				uid, _, _, ok, err := pl.Sys.LookupUser(d.User)
				if err != nil || !ok {
					return false, err
				}
				if _, err := pl.Sys.Lstat(path); err != nil {
					return false, nil
				}
				return pl.treeACL(path, uid, Private, false)
			},
			do: func(ctx context.Context) error {
				uid, _, _, err := pl.instUser(d)
				if err != nil {
					return err
				}
				_, err = pl.treeACL(path, uid, Private, true)
				return err
			}})
	}
	for _, f := range []string{pl.P.EnvFile(name), pl.P.GrantsFile(name), pl.P.ProfileFile(name)} {
		steps = append(steps, Step{Instance: name, EN: "remove " + f, ZH: "删除 " + f,
			check: func(context.Context) (bool, error) { _, err := pl.Sys.Lstat(f); return err == nil, nil },
			do:    func(context.Context) error { return pl.Sys.Remove(f) }})
	}
	steps = append(steps, Step{Instance: name, EN: "remove the cap on its sessions", ZH: "去掉它的会话上限",
		check: func(context.Context) (bool, error) {
			uid, _, _, err := pl.instUser(d)
			if err != nil {
				return false, nil
			}
			_, err = pl.Sys.Lstat(filepath.Join(pl.P.Units, ScopeUnit(uid)+".d", "50-fleet.conf"))
			return err == nil, nil
		},
		do: func(context.Context) error {
			uid, _, _, err := pl.instUser(d)
			if err != nil {
				return err
			}
			return pl.Sys.Remove(filepath.Join(pl.P.Units, ScopeUnit(uid)+".d", "50-fleet.conf"))
		}})
	if purge {
		steps = append(steps, Step{Instance: name, EN: "delete the user " + d.User + " and its home, with everything in it",
			ZH: "删除用户 " + d.User + " 和它的家目录，连同里面的一切", Lossy: true,
			check: func(context.Context) (bool, error) { return exists(), nil },
			do: func(ctx context.Context) error {
				_, err := pl.Sys.Run(ctx, nil, "userdel", "--remove", d.User)
				return err
			}})
		steps = append(steps, Step{Instance: name, EN: "forget its port, token and password", ZH: "忘掉它的端口、令牌和密码",
			check: func(context.Context) (bool, error) {
				_, ok := pl.State.Instances[name]
				return ok, nil
			},
			do: func(context.Context) error {
				delete(pl.State.Instances, name)
				return pl.Sys.Remove(pl.P.PasswordFile(name))
			}})
	} else if is, ok := pl.State.Instances[name]; ok {
		// Kept for a re-declaration under the same name, but not usable:
		// the token goes now, so nothing that copied it still works.
		// Empty, not replaced: an empty token is one no request can present
		// (Policy skips it), and a re-declaration gets a fresh one.
		steps = append(steps, Step{Instance: name,
			EN:    "revoke its token; " + d.User + " and its home stay, with no network, until it is declared again or removed with --purge",
			ZH:    "吊销它的令牌；" + d.User + " 和它的家目录保留，但不能联网，直到重新声明或用 --purge 删除",
			check: func(context.Context) (bool, error) { return is.Token != "", nil },
			do: func(context.Context) error {
				is.Token = ""
				is.Shared = nil
				return nil
			}})
	}
	return steps
}
