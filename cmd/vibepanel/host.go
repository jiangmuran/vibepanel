package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"os/user"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"text/tabwriter"
	"time"

	"github.com/jiangmuran/vibepanel/internal/config"
	"github.com/jiangmuran/vibepanel/internal/fleet"
	"github.com/jiangmuran/vibepanel/internal/version"
)

// `vibepanel host` runs several panels on one machine, each a Unix user of its
// own, and shares what host.toml offers between them. docs/fleet.md is the
// design and the operator's guide; internal/fleet is all of the logic, and
// this file is flags and printing.
//
// Nothing here is reached by a panel that was not set up as a fleet: the
// commands need root, and `serve` never calls into them.

const hostUsage = `usage: vibepanel host <command> [flags]

Run several panels on this machine, each in an environment of its own, and
say for every resource whether it is shared (docs/fleet.md).

  setup                    asks what to share and who gets a panel, then does it:
                           the way to start, at a terminal
  init                     prepare this machine: directories, units, the host daemon
  add <name> [flags]       declare an instance (--preset isolated|team|personal,
                           --login <user>, --memory 8G, --cpu 400%,
                           --egress all|none|allow-list|via:<exit>,
                           --allow github.com,registry.npmjs.org) and apply it
  plan [name...]           what apply would change, changing nothing
  apply [name...]          converge on the declarations (every instance by default)
  list                     every instance: state, sessions, port, address
  show <name>              what an instance has, sentence by sentence
  restart [name...]        restart panels one at a time (sessions keep running)
  rm <name> --yes          take an instance out: its panel, sessions and shares
                           (--purge also deletes its user and home)
  ingress                  a reverse-proxy config for the published instances
                           (--format caddy|nginx)
  usage                    each instance's use of each AI account, and what
                           the egress proxy refused
  upgrade                  replace the binary and restart everything, one at a time
                           (--binary <file> or --version <tag>; a mirror is
                           --api-url and --base-url, never the environment)
  receive                  read profiles as a tar on stdin (what ` + "`vibepanel fleet push`" + ` sends)
  doctor                   check what this machine needs for each kind of sharing

Most take --json, and --lang en|zh for the sentences (default: from LANG).
`

func cmdHost(args []string) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Print(hostUsage)
		return nil
	}
	sub, rest := args[0], args[1:]
	switch sub {
	// Run by the units and by apply, not by people.
	case "serve":
		return hostServe(rest)
	case "firewall":
		return fleet.LoadFirewall(context.Background(), fleet.RealSystem{}, fleet.DefaultPaths())
	case "link", "unlink":
		if len(rest) != 2 {
			return fmt.Errorf("usage: vibepanel host %s <target> <dest>", sub)
		}
		if sub == "link" {
			return fleet.Link(rest[0], rest[1])
		}
		return fleet.Unlink(rest[0], rest[1])
	case "seed":
		if len(rest) != 1 {
			return errors.New("usage: vibepanel host seed <home> < tar")
		}
		return fleet.SeedHome(rest[0], os.Stdin)
	}
	if os.Geteuid() != 0 {
		return fmt.Errorf("vibepanel host %s reads files only root can read; run it as root (sudo vibepanel host %s)", sub, sub)
	}
	// Every command below runs other programs as root. They are found in the
	// system's directories, never through a PATH inherited from `sudo -E` or
	// a login shell that put somebody's ~/bin first.
	os.Setenv("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
	switch sub {
	case "setup":
		return hostSetup(rest)
	case "init":
		return hostInit(rest)
	case "add":
		return hostAdd(rest)
	case "plan":
		return hostApply(rest, true)
	case "apply":
		return hostApply(rest, false)
	case "list", "ls":
		return hostList(rest)
	case "show":
		return hostShow(rest)
	case "restart":
		return hostRestart(rest)
	case "rm", "remove":
		return hostRemove(rest)
	case "ingress":
		return hostIngress(rest)
	case "usage":
		return hostUsageCmd(rest)
	case "upgrade":
		return hostUpgrade(rest)
	case "receive":
		return hostReceive(rest)
	case "doctor":
		return hostDoctor(rest)
	}
	return fmt.Errorf("unknown host command %q\n\n%s", sub, hostUsage)
}

// hostLang picks the language for sentences: --lang, then LANG.
func hostLang(flagVal string) string {
	if flagVal == "zh" || flagVal == "en" {
		return flagVal
	}
	for _, k := range []string{"LC_ALL", "LC_MESSAGES", "LANG"} {
		if v := os.Getenv(k); v != "" {
			if strings.HasPrefix(v, "zh") {
				return "zh"
			}
			return "en"
		}
	}
	return "en"
}

func pick(lang, en, zh string) string {
	if lang == "zh" {
		return zh
	}
	return en
}

// installedBin is where the units expect the binary.
const installedBin = "/usr/local/bin/vibepanel"

// hostBin is the binary the units start. The installed one when there is
// one: a unit pointing at ./vibepanel in somebody's download directory
// works until that directory is cleaned.
//
// And never one a user other than root can change. Every instance's
// ExecStartPre and the firewall unit run it as root, so a binary in
// somebody's home -- `sudo ./vibepanel host setup` from a download directory
// -- was that person's root shell at the next restart, and the next
// person's who could write the directory it was in.
func hostBin() (string, error) {
	bin := installedBin
	if _, err := os.Lstat(installedBin); err != nil {
		exe, err := os.Executable()
		if err != nil {
			return "", err
		}
		if bin, err = filepath.EvalSymlinks(exe); err != nil {
			return "", err
		}
	}
	if err := checkRootBinary(bin); err != nil {
		return "", fmt.Errorf("%w\nThe units run this binary as root. Install it where only root can change it, then run that one: sudo install -m 755 %s %s", err, bin, installedBin)
	}
	return bin, nil
}

// checkRootBinary refuses a binary that a user other than root could
// replace: its owner, its mode, and every directory on the way to it, the
// link's and its target's.
func checkRootBinary(path string) error {
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return err
	}
	fi, err := os.Lstat(real)
	if err != nil {
		return err
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || !fi.Mode().IsRegular() {
		return fmt.Errorf("%s is not a regular file", real)
	}
	if st.Uid != 0 {
		return fmt.Errorf("%s belongs to uid %d, not root", real, st.Uid)
	}
	if fi.Mode().Perm()&0o022 != 0 {
		return fmt.Errorf("%s can be written by users other than root (mode %o)", real, fi.Mode().Perm())
	}
	for _, p := range []string{path, real} {
		if err := fleet.TrustedPath(p, -1); err != nil {
			return err
		}
	}
	return nil
}

func newPlanner() (*fleet.Planner, error) {
	bin, err := hostBin()
	if err != nil {
		return nil, err
	}
	return fleet.NewPlanner(fleet.DefaultPaths(), fleet.RealSystem{}, bin)
}

const hostTemplate = `# What this machine offers its instances. docs/fleet.md describes every key.
# Nothing here is shared with anybody until an instance's profile (or its
# preset) says so: private is the default for every line.

# Instances are published at <name>.<domain> behind a reverse proxy
# (vibepanel host ingress). Leave it out to reach them over SSH or a VPN only.
# domain = "panel.example.com"

# [volumes.monorepo]
# path = "/srv/vibepanel/volumes/monorepo"
# team = "write"            # what the team preset gives: read (default) or write

# [accounts.anthropic-team]
# kind = "anthropic"        # or "openai" (and anything that speaks its protocol)
# key_file = "/etc/vibepanel/secrets/anthropic-team.key"
# team = "use"              # what the team preset gives: use (default) or private

# Files under /etc/vibepanel/home that instances may share, and what the team
# preset gives each: read (a live, read-only link) or seed (a copy, once).
# [home]
# ".gitconfig" = "read"
# ".claude/CLAUDE.md" = "read"
# ".claude/skills" = "read"
# ".ssh/config" = "seed"

# A route out that is not this machine's own address. You make the routing
# table (a WireGuard interface with Table = 100, say); this marks the packets.
# [exits.hk]
# mark = 256
# table = 100
`

func hostInit(args []string) error {
	fs := flag.NewFlagSet("vibepanel host init", flag.ContinueOnError)
	domain := fs.String("domain", "", "publish instances at <name>.<domain>")
	asJSON := fs.Bool("json", false, "print the result as JSON")
	lang := fs.String("lang", "", "en or zh")
	if err := fs.Parse(args); err != nil {
		return err
	}
	p := fleet.DefaultPaths()
	if _, err := os.Stat(p.HostFile()); errors.Is(err, os.ErrNotExist) {
		body := hostTemplate
		if *domain != "" {
			body = strings.Replace(body, `# domain = "panel.example.com"`, fmt.Sprintf("domain = %q", *domain), 1)
		}
		if err := fleet.WriteAtomic(p.HostFile(), []byte(body), 0o644); err != nil {
			return err
		}
	} else if *domain != "" {
		fmt.Fprintf(os.Stderr, "%s already exists and is left as it is; --domain was not used. Set domain = %q there.\n", p.HostFile(), *domain)
	}
	if err := hostApply(append([]string{"--json=" + strconv.FormatBool(*asJSON), "--lang=" + *lang}, fs.Args()...), false); err != nil {
		return err
	}
	if names, _ := fleet.ListProfiles(p); len(names) == 0 && !*asJSON {
		fmt.Println(pick(hostLang(*lang),
			"\nThe machine is ready and has no panels yet. Next: `sudo vibepanel host setup` asks what to share and who gets one;\n"+
				"or say what there is to share in "+p.HostFile()+" and `sudo vibepanel host add <name>`.",
			"\n机器已经准备好，还没有面板。下一步：`sudo vibepanel host setup` 会问你要共享什么、给谁建面板；\n"+
				"或者在 "+p.HostFile()+" 里写好要共享的东西，再 `sudo vibepanel host add <名字>`。"))
	}
	return nil
}

func hostAdd(args []string) error {
	if len(args) == 0 || strings.HasPrefix(args[0], "-") {
		return errors.New("usage: vibepanel host add <name> [--preset isolated|team|personal] [--login user] [--memory 8G] [--cpu 400%] [--egress all|none|allow-list|via:<exit>]")
	}
	name := args[0]
	fs := flag.NewFlagSet("vibepanel host add", flag.ContinueOnError)
	preset := fs.String("preset", fleet.PresetIsolated, "isolated, team or personal")
	login := fs.String("login", "", "create a panel account with this name (password written beside the profile)")
	memory := fs.String("memory", "", "cap the sessions' memory, like 8G")
	cpu := fs.String("cpu", "", "cap the sessions' CPU as a share of one, like 400%")
	egress := fs.String("egress", "", "all, none, allow-list or via:<exit>")
	allow := fs.String("allow", "", "with --egress allow-list: what it may reach, comma-separated")
	asJSON := fs.Bool("json", false, "print the result as JSON")
	lang := fs.String("lang", "", "en or zh")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	if !fleet.ValidName(name) {
		return fmt.Errorf("instance name %q: a-z, 0-9 and -, starting with a letter, at most 29", name)
	}
	p := fleet.DefaultPaths()
	file := p.ProfileFile(name)
	if _, err := os.Stat(file); err == nil {
		return fmt.Errorf("%s already exists; edit it and run `vibepanel host apply %s`", file, name)
	}
	h, err := fleet.LoadHost(p)
	if err != nil {
		return err
	}
	text := profileText(h, name, *preset, *login, *memory, *cpu, *egress, *allow)
	// Validate before writing: a profile that does not resolve is refused
	// here, not left on disk for the next apply --all to trip over.
	if err := checkProfile(h, name, text); err != nil {
		return err
	}
	if err := fleet.WriteAtomic(file, []byte(text), 0o644); err != nil {
		return err
	}
	if err := hostApply([]string{"--json=" + strconv.FormatBool(*asJSON), "--lang=" + *lang, name}, false); err != nil {
		return err
	}
	if !*asJSON {
		printSignIn(hostLang(*lang), []string{name}, false)
	}
	return nil
}

// profileText is a new instance's profile, with the lines a person is likely
// to want next written out as comments: this host's own accounts, volumes
// and home files, by the names host.toml gives them. It named
// "anthropic-team" and "monorepo" on every machine, which on a machine whose
// account is "claude" is a line that, uncommented, does not resolve.
func profileText(h *fleet.Host, name, preset, login, memory, cpu, egress, allow string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# The instance %s. docs/fleet.md describes every key; `vibepanel host apply %s` after editing.\n", name, name)
	fmt.Fprintf(&b, "preset = %q\n", preset)
	if login != "" {
		fmt.Fprintf(&b, "login = %q\n", login)
	}
	if memory != "" {
		fmt.Fprintf(&b, "memory = %q\n", memory)
	}
	if cpu != "" {
		fmt.Fprintf(&b, "cpu = %q\n", cpu)
	}
	b.WriteString("\n# Lines here override the preset, one resource at a time (private, or:)\n")
	if h != nil && len(h.Accounts) > 0 {
		b.WriteString("# [accounts]\n")
		for _, n := range sortedKeys(h.Accounts) {
			fmt.Fprintf(&b, "# %s = \"use\"\n", n)
		}
	}
	if h != nil && len(h.Volumes) > 0 {
		b.WriteString("# [volumes]\n")
		for _, n := range sortedKeys(h.Volumes) {
			fmt.Fprintf(&b, "# %s = \"read\"            # or \"write\"\n", n)
		}
	}
	if h != nil && len(h.Home) > 0 {
		b.WriteString("# [home]\n")
		for _, rel := range sortedKeys(h.Home) {
			fmt.Fprintf(&b, "# %q = %q\n", rel, string(h.Home[rel]))
		}
	}
	b.WriteString("\n")
	b.WriteString("[network]\n")
	if egress != "" {
		fmt.Fprintf(&b, "egress = %q\n", egress)
	} else {
		b.WriteString("# egress = \"all\"           # none | allow-list | via:<exit>\n")
	}
	if allow != "" {
		var q []string
		for _, a := range strings.Split(allow, ",") {
			if a = strings.TrimSpace(a); a != "" {
				q = append(q, strconv.Quote(a))
			}
		}
		fmt.Fprintf(&b, "allow = [%s]\n", strings.Join(q, ", "))
	} else {
		b.WriteString("# allow = [\"github.com\", \"*.githubusercontent.com\", \"registry.npmjs.org\"]\n")
	}
	return b.String()
}

// checkProfile refuses a profile that does not resolve against h, before it
// is on disk for the next apply to trip over.
func checkProfile(h *fleet.Host, name, text string) error {
	pr, err := fleet.ParseProfile([]byte(text))
	if err != nil {
		return err
	}
	_, err = fleet.Resolve(h, name, pr)
	return err
}

// printSignIn ends add and setup with what the person who ran them came
// for: where each new panel is, and how to get in. It used to end on "reload
// the host daemon", with the password's path somewhere in the middle.
//
// The password itself only when show is true, which is setup's, at a
// terminal: add runs from scripts and cloud-init too, whose output is kept in
// logs that are not the password file's 0600.
func printSignIn(l string, names []string, show bool) {
	pl, err := newPlanner()
	if err != nil {
		return
	}
	fmt.Println()
	for _, n := range names {
		d, err := pl.Resolve(n)
		is := pl.State.Instances[n]
		if err != nil || is == nil {
			continue
		}
		addr := fmt.Sprintf("http://127.0.0.1:%d", is.Port)
		if pl.H.Domain != "" {
			addr = "https://" + n + "." + pl.H.Domain
		}
		fmt.Printf("%s  %s\n", n, addr)
		switch {
		case d.Login != "" && show:
			pw, _ := os.ReadFile(pl.P.PasswordFile(n))
			fmt.Printf(pick(l, "    sign in as %s, password %s (also in %s)\n", "    登录名 %s，密码 %s（也在 %s 里）\n"),
				d.Login, strings.TrimSpace(string(pw)), pl.P.PasswordFile(n))
		case d.Login != "":
			fmt.Printf(pick(l, "    sign in as %s; the password is in %s\n", "    登录名 %s；密码在 %s 里\n"), d.Login, pl.P.PasswordFile(n))
		}
		if pl.H.Domain == "" {
			fmt.Printf(pick(l, "    from another computer: ssh -L %d:127.0.0.1:%d <this machine>, then http://127.0.0.1:%d\n",
				"    从别的电脑访问：ssh -L %d:127.0.0.1:%d <这台机器>，然后打开 http://127.0.0.1:%d\n"), is.Port, is.Port, is.Port)
		}
	}
	if pl.H.Domain != "" {
		fmt.Println(pick(l, "\nPublish them: vibepanel host ingress --format caddy (or nginx) writes the reverse proxy's configuration.",
			"\n对外发布：vibepanel host ingress --format caddy（或 nginx）会生成反向代理配置。"))
	}
}

func hostApply(args []string, dry bool) error {
	verb := "apply"
	if dry {
		verb = "plan"
	}
	fs := flag.NewFlagSet("vibepanel host "+verb, flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "print the result as JSON")
	lang := fs.String("lang", "", "en or zh")
	if err := fs.Parse(args); err != nil {
		return err
	}
	unlock, err := lockHost()
	if err != nil {
		return err
	}
	defer unlock()
	pl, err := newPlanner()
	if err != nil {
		return err
	}
	steps, err := pl.AllSteps(fs.Args())
	if err != nil {
		return err
	}
	for _, w := range pl.Warnings {
		fmt.Fprintln(os.Stderr, "warning: "+w)
	}
	ctx := context.Background()
	if dry {
		return printSteps(fleet.Plan(ctx, steps), nil, *asJSON, hostLang(*lang), true)
	}
	results, err := fleet.Apply(ctx, steps)
	if perr := printSteps(nil, results, *asJSON, hostLang(*lang), false); perr != nil {
		return perr
	}
	if err != nil && !*asJSON {
		fmt.Println(pick(hostLang(*lang),
			"\nWhat failed is said above; everything else was done. Fix it and run `vibepanel host apply` again: it picks up where this stopped.",
			"\n失败的原因在上面；其余的都已完成。修好后再运行 `vibepanel host apply`，它会从停下的地方接着做。"))
	}
	return err
}

// clean keeps what a command printed from carrying terminal escapes onto the
// operator's screen: some of it was printed by a process running as an
// instance's user.
func clean(s string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 && r != '\t' || r == 0x7f || (r >= 0x80 && r < 0xa0) {
			return '?'
		}
		return r
	}, s)
}

// lockHost serialises applies: cron, a person and `fleet push` arriving at
// the same minute would otherwise each assign "the next free port".
func lockHost() (func(), error) {
	p := fleet.DefaultPaths()
	if err := os.MkdirAll(p.State, 0o750); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(p.State, "apply.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		f.Close()
		return nil, err
	}
	return func() { _ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN); f.Close() }, nil
}

func printSteps(plan []fleet.Step, done []fleet.Result, asJSON bool, lang string, dry bool) error {
	if asJSON {
		var v any = done
		if dry {
			v = plan
		}
		if v == nil || (dry && len(plan) == 0) || (!dry && len(done) == 0) {
			v = []any{}
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(v)
	}
	if dry {
		if len(plan) == 0 {
			fmt.Println(pick(lang, "Nothing to change.", "没有需要改的。"))
			return nil
		}
		for _, s := range plan {
			mark := "+"
			if s.Lossy {
				mark = "!"
			}
			if s.Err != "" {
				mark = "x"
			}
			fmt.Printf("%s %-12s %s\n", mark, s.Instance, pick(lang, s.EN, s.ZH))
			if s.Err != "" {
				fmt.Printf("  %-12s %s\n", "", clean(s.Err))
			}
		}
		fmt.Println(pick(lang,
			"\n+ a change   ! takes something away that was already seen   x cannot be done as things are",
			"\n+ 一处改动   ! 收回已经给出去的东西   x 按现状做不到"))
		return nil
	}
	if len(done) == 0 {
		fmt.Println(pick(lang, "Nothing to change; everything is as declared.", "没有需要改的，一切都和声明一致。"))
		return nil
	}
	for _, r := range done {
		mark := "ok"
		if !r.Done {
			mark = "FAIL"
		}
		fmt.Printf("%-4s %-12s %s\n", mark, r.Instance, pick(lang, r.EN, r.ZH))
		if r.Err != "" {
			fmt.Printf("     %-12s %s\n", "", clean(r.Err))
		}
	}
	return nil
}

// instanceRow is one line of `host list`.
type instanceRow struct {
	Name     string `json:"name"`
	Preset   string `json:"preset"`
	Active   string `json:"active"`
	Port     int    `json:"port"`
	URL      string `json:"url,omitempty"`
	Sessions int    `json:"sessions"`
	Waiting  int    `json:"waiting"`
	Memory   uint64 `json:"memoryBytes"`
	Egress   string `json:"egress"`
	Error    string `json:"error,omitempty"`
}

func hostList(args []string) error {
	fs := flag.NewFlagSet("vibepanel host list", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "print the result as JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	pl, err := newPlanner()
	if err != nil {
		return err
	}
	ds, err := pl.ResolveAll()
	if err != nil {
		return err
	}
	ctx := context.Background()
	sys := fleet.RealSystem{}
	rows := []instanceRow{}
	for _, d := range ds {
		row := instanceRow{Name: d.Name, Preset: d.Preset, Egress: d.Egress}
		if is, ok := pl.State.Instances[d.Name]; ok {
			row.Port = is.Port
		}
		if d.Ingress == fleet.IngressSubdomain {
			row.URL = "https://" + d.Name + "." + pl.H.Domain
		} else if row.Port > 0 {
			row.URL = "http://127.0.0.1:" + strconv.Itoa(row.Port)
		}
		row.Active, _ = sys.Run(ctx, nil, "systemctl", "is-active", "vibepanel@"+d.Name)
		if uid, _, home, ok, _ := sys.LookupUser(d.User); ok {
			if out, err := sys.Run(ctx, nil, "systemctl", "show", "-p", "MemoryCurrent", "--value", fleet.ScopeUnit(uid)); err == nil {
				row.Memory, _ = strconv.ParseUint(strings.TrimSpace(out), 10, 64)
			}
			if row.Active == "active" {
				// Asked of the instance's own panel, as its own user, through
				// the CLI's own token: the host reads no instance's database.
				sctx, cancel := context.WithTimeout(ctx, 8*time.Second)
				out, err := sys.RunAs(sctx, d.User, home, nil, pl.Bin, "status", "--json")
				cancel()
				if err != nil {
					row.Error = clean(firstLine(out))
				} else {
					var st struct {
						Sessions []struct {
							State string `json:"state"`
						} `json:"sessions"`
					}
					if json.Unmarshal([]byte(out), &st) == nil {
						row.Sessions = len(st.Sessions)
						for _, s := range st.Sessions {
							if s.State == "waiting" {
								row.Waiting++
							}
						}
					}
				}
			}
		}
		rows = append(rows, row)
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(rows)
	}
	tw := tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
	// MEMORY NOW: the sessions' scope's memory.current at this moment, not a
	// cap and not a peak. It counts what was charged to the scope, and a
	// page is charged to whoever touched it first: an idle shell's libraries
	// are page cache somebody else already read, so a live idle session can
	// be under a megabyte here (fleet-check's alice, with one, shows <1M).
	fmt.Fprintln(tw, "NAME\tPRESET\tSTATE\tSESSIONS\tWAITING\tMEMORY NOW\tEGRESS\tPORT\tADDRESS")
	for _, r := range rows {
		mem := "-"
		if r.Memory > 0 && r.Memory < 1<<62 {
			// A few idle shells are tens of megabytes, which "0.0G" said was
			// nothing at all; under a megabyte was "0M", which said the same.
			mem = fmt.Sprintf("%.1fG", float64(r.Memory)/(1<<30))
			if r.Memory < 1<<30 {
				mem = fmt.Sprintf("%dM", r.Memory>>20)
			}
			if r.Memory < 1<<20 {
				mem = "<1M"
			}
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%d\t%d\t%s\t%s\t%d\t%s\n", r.Name, r.Preset, r.Active, r.Sessions, r.Waiting, mem, r.Egress, r.Port, r.URL)
	}
	if err := tw.Flush(); err != nil {
		return err
	}
	for _, r := range rows {
		if r.Error != "" {
			fmt.Printf("\n%s: %s", r.Name, r.Error)
		}
	}
	return nil
}

func firstLine(s string) string {
	l, _, _ := strings.Cut(strings.TrimSpace(s), "\n")
	return l
}

func hostShow(args []string) error {
	if len(args) == 0 || strings.HasPrefix(args[0], "-") {
		return errors.New("usage: vibepanel host show <name> [--json] [--lang en|zh]")
	}
	name := args[0]
	if !fleet.ValidName(name) {
		return fmt.Errorf("no instance named %q", name)
	}
	fs := flag.NewFlagSet("vibepanel host show", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "print the result as JSON")
	lang := fs.String("lang", "", "en or zh")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	pl, err := newPlanner()
	if err != nil {
		return err
	}
	if _, err := os.Stat(pl.P.ProfileFile(name)); errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("no instance named %q (no %s)", name, pl.P.ProfileFile(name))
	}
	d, err := pl.Resolve(name)
	if err != nil {
		return err
	}
	lines := fleet.Describe(d, pl.H, true)
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(lines)
	}
	l := hostLang(*lang)
	fmt.Println(pick(l, fmt.Sprintf("%s (%s, preset %s)", name, d.User, d.Preset),
		fmt.Sprintf("%s（%s，预设 %s）", name, d.User, d.Preset)))
	if is, ok := pl.State.Instances[name]; ok {
		fmt.Printf("%s 127.0.0.1:%d\n", pick(l, "panel at", "面板在"), is.Port)
	}
	if d.Login != "" {
		fmt.Println(pick(l, fmt.Sprintf("signs in as %s (first password in %s)", d.Login, pl.P.PasswordFile(name)),
			fmt.Sprintf("登录名 %s（初始密码在 %s）", d.Login, pl.P.PasswordFile(name))))
	}
	fmt.Println()
	for _, ln := range lines {
		mark := "·"
		if ln.Mode == string(fleet.Private) {
			mark = " "
		}
		fmt.Printf("%s %s\n", mark, pick(l, ln.EN, ln.ZH))
	}
	return nil
}

func hostRestart(args []string) error {
	pl, err := newPlanner()
	if err != nil {
		return err
	}
	// The declared instances, not the state's: an instance removed with
	// `host rm` keeps its entry for a re-declaration, and restarting its
	// disabled unit would start it again without its environment.
	declared, err := fleet.ListProfiles(pl.P)
	if err != nil {
		return err
	}
	names := args
	for _, n := range names {
		// Asked before anything restarts: a name nobody declared was
		// "nosuch did not come back; 0 of 1 were not restarted".
		if !slices.Contains(declared, n) {
			return fmt.Errorf("no instance named %q (no %s)", n, pl.P.ProfileFile(n))
		}
	}
	if len(names) == 0 {
		names = declared
	}
	return rollingRestart(context.Background(), pl, names, nil)
}

// rollingRestart restarts panels one at a time and waits for each to answer
// on its port again: an upgrade across twenty instances is twenty short
// blinks, never all twenty down at once. The sessions are not restarted at
// all.
//
// It stops at the first panel that does not come back. Going on would take
// down every other panel the same way, which is the opposite of what one at
// a time is for. onFail, when given, runs then (the upgrade's rollback) and
// the failed panel is restarted once more after it.
func rollingRestart(ctx context.Context, pl *fleet.Planner, names []string, onFail func() error) error {
	sys := fleet.RealSystem{}
	up := func(n string) bool {
		unit := "vibepanel@" + n
		if _, err := sys.Run(ctx, nil, "systemctl", "restart", unit); err != nil {
			return false
		}
		port := 0
		if is, ok := pl.State.Instances[n]; ok {
			port = is.Port
		}
		for i := 0; i < 60; i++ {
			if out, _ := sys.Run(ctx, nil, "systemctl", "is-active", unit); out == "active" {
				// Active is only "the process exists" for Type=exec; a
				// panel that exits a second later on a bad flag was active.
				if port == 0 {
					return true
				}
				if c, err := net.DialTimeout("tcp", "127.0.0.1:"+strconv.Itoa(port), time.Second); err == nil {
					c.Close()
					return true
				}
			}
			time.Sleep(500 * time.Millisecond)
		}
		return false
	}
	for i, n := range names {
		if up(n) {
			fmt.Printf("ok   %s\n", n)
			continue
		}
		fmt.Printf("FAIL %s did not come back; stopping here\n", n)
		if onFail != nil {
			if err := onFail(); err != nil {
				return fmt.Errorf("%s did not come back, and rolling back failed too: %w", n, err)
			}
			// Every panel restarted before this one is running the new
			// binary; the rollback is all of them or it is a machine on two
			// versions with the old one's units.
			for _, m := range append(append([]string(nil), names[:i]...), n) {
				if up(m) {
					fmt.Printf("ok   %s is back on the previous binary\n", m)
				} else {
					fmt.Printf("FAIL %s did not come back on the previous binary either\n", m)
				}
			}
		}
		return fmt.Errorf("%s did not come back; %d of %d were not restarted", n, len(names)-i-1, len(names))
	}
	return nil
}

func hostRemove(args []string) error {
	if len(args) == 0 || strings.HasPrefix(args[0], "-") {
		return errors.New("usage: vibepanel host rm <name> --yes [--purge]")
	}
	name := args[0]
	if !fleet.ValidName(name) {
		return fmt.Errorf("no instance named %q", name)
	}
	fs := flag.NewFlagSet("vibepanel host rm", flag.ContinueOnError)
	yes := fs.Bool("yes", false, "really: this ends the instance's sessions")
	purge := fs.Bool("purge", false, "also delete its user and its home directory")
	asJSON := fs.Bool("json", false, "print the result as JSON")
	lang := fs.String("lang", "", "en or zh")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	unlock, err := lockHost()
	if err != nil {
		return err
	}
	defer unlock()
	pl, err := newPlanner()
	if err != nil {
		return err
	}
	_, inState := pl.State.Instances[name]
	_, profErr := os.Stat(pl.P.ProfileFile(name))
	if !inState && profErr != nil {
		return fmt.Errorf("no instance named %q (no %s, and this machine never applied one)", name, pl.P.ProfileFile(name))
	}
	// The others must resolve, because the firewall is written for all of
	// them; the one being removed need not -- a profile that broke is a
	// reason to remove an instance, not a reason it cannot be.
	names, err := fleet.ListProfiles(pl.P)
	if err != nil {
		return err
	}
	var rest []*fleet.Desired
	for _, n := range names {
		if n == name {
			continue
		}
		d, err := pl.Resolve(n)
		if err != nil {
			return err
		}
		rest = append(rest, d)
	}
	steps := append(pl.RemoveSteps(name, *purge), pl.FinishSteps(rest)...)
	ctx := context.Background()
	if !*yes {
		_ = printSteps(fleet.Plan(ctx, steps), nil, *asJSON, hostLang(*lang), true)
		return errors.New("nothing was done: add --yes to remove it (its sessions end)")
	}
	results, err := fleet.Apply(ctx, steps)
	if perr := printSteps(nil, results, *asJSON, hostLang(*lang), false); perr != nil {
		return perr
	}
	return err
}

func hostIngress(args []string) error {
	fs := flag.NewFlagSet("vibepanel host ingress", flag.ContinueOnError)
	format := fs.String("format", "caddy", "caddy or nginx")
	if err := fs.Parse(args); err != nil {
		return err
	}
	pl, err := newPlanner()
	if err != nil {
		return err
	}
	if pl.H.Domain == "" {
		return errors.New("host.toml has no domain, so no instance is published; set domain = \"...\" first")
	}
	ds, err := pl.ResolveAll()
	if err != nil {
		return err
	}
	var insts []fleet.IngressInstance
	for _, d := range ds {
		if d.Ingress != fleet.IngressSubdomain {
			continue
		}
		is := pl.State.Ensure(d.Name, pl.H.ListenBase)
		insts = append(insts, fleet.IngressInstance{Name: d.Name, Port: is.Port})
	}
	switch *format {
	case "caddy":
		fmt.Print(fleet.RenderCaddy(pl.H.Domain, insts))
	case "nginx":
		fmt.Print(fleet.RenderNginx(pl.H.Domain, insts))
	default:
		return fmt.Errorf("--format %q: caddy or nginx", *format)
	}
	return nil
}

func hostUsageCmd(args []string) error {
	fs := flag.NewFlagSet("vibepanel host usage", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "print the result as JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	p := fleet.DefaultPaths()
	u := fleet.NewUsage(p.UsageFile())
	refused := map[string]map[string]int{}
	if raw, err := os.ReadFile(p.RefusedFile()); err == nil {
		_ = json.Unmarshal(raw, &refused)
	}
	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(map[string]any{"accounts": u, "refused": refused})
	}
	tw := tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintf(tw, "INSTANCE\tACCOUNT\tREQUESTS\tERRORS\tINPUT\tOUTPUT\tLAST\n")
	for _, inst := range sortedStrings(u.By) {
		for _, acct := range sortedStrings(u.By[inst]) {
			c := u.By[inst][acct]
			last := "-"
			if c.Last > 0 {
				last = time.Unix(c.Last, 0).Format("2006-01-02 15:04")
			}
			fmt.Fprintf(tw, "%s\t%s\t%d\t%d\t%d\t%d\t%s\n", inst, acct, c.Requests, c.Errors, c.Input, c.Output, last)
		}
	}
	if err := tw.Flush(); err != nil {
		return err
	}
	if len(refused) > 0 {
		fmt.Println("\nRefused by the egress proxy. A name: add it to network.allow if it is wanted. " +
			"Marked " + fleet.RefusedNotPublic + ": it is listed already, and allow also needs the address prefix it resolves to.")
		for _, inst := range sortedStrings(refused) {
			for _, host := range sortedStrings(refused[inst]) {
				fmt.Printf("  %-12s %s ×%d\n", inst, host, refused[inst][host])
			}
		}
	}
	return nil
}

type instanceServer struct {
	name string
	pid  int
}

// instanceServers finds every instance's tmux server: a process of a vp-
// user whose name tmux gives its server.
func instanceServers() []instanceServer {
	var out []instanceServer
	ents, _ := os.ReadDir("/proc")
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		comm, err := os.ReadFile("/proc/" + e.Name() + "/comm")
		if err != nil || !strings.HasPrefix(string(comm), "tmux: server") {
			continue
		}
		fi, err := os.Stat("/proc/" + e.Name())
		if err != nil {
			continue
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok {
			continue
		}
		u, err := user.LookupId(strconv.Itoa(int(st.Uid)))
		if err != nil || !strings.HasPrefix(u.Username, fleet.UserFor("")) {
			continue
		}
		out = append(out, instanceServer{strings.TrimPrefix(u.Username, fleet.UserFor("")), pid})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].name < out[j].name })
	return out
}

func sortedStrings[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func hostServe(args []string) error {
	if len(args) > 0 {
		return errors.New("usage: vibepanel host serve (run by vibepanel-host.service)")
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	return fleet.Serve(ctx, fleet.DefaultPaths(), log)
}

// hostReceive reads host.toml and instances/*.toml as a tar on stdin, checks
// all of it, and writes it only if every file is valid against the host it
// will be applied to. `vibepanel fleet push` is its caller.
func hostReceive(args []string) error {
	fs := flag.NewFlagSet("vibepanel host receive", flag.ContinueOnError)
	dry := fs.Bool("dry-run", false, "check, and write nothing")
	if err := fs.Parse(args); err != nil {
		return err
	}
	files := map[string][]byte{}
	tr := tar.NewReader(io.LimitReader(os.Stdin, 16<<20))
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		if hdr.Typeflag != tar.TypeReg {
			continue
		}
		name := path.Clean(hdr.Name)
		ok := name == "host.toml"
		if dir, file := path.Split(name); dir == "instances/" && strings.HasSuffix(file, ".toml") && fleet.ValidName(strings.TrimSuffix(file, ".toml")) {
			ok = true
		}
		if !ok {
			return fmt.Errorf("refusing %q: only host.toml and instances/<name>.toml are received", hdr.Name)
		}
		raw, err := io.ReadAll(io.LimitReader(tr, 1<<20))
		if err != nil {
			return err
		}
		files[name] = raw
	}
	p := fleet.DefaultPaths()
	// Check against a copy of /etc/vibepanel with the new files laid over it,
	// so a profile that names a volume the new host.toml adds is valid, and
	// one that names a volume it removes is not.
	tmp, err := os.MkdirTemp("", "vibepanel-receive-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	tp := fleet.Paths{Etc: tmp, State: p.State, Units: p.Units}
	if raw, err := os.ReadFile(p.HostFile()); err == nil {
		_ = os.WriteFile(tp.HostFile(), raw, 0o600)
	}
	if names, err := fleet.ListProfiles(p); err == nil {
		for _, n := range names {
			if raw, err := os.ReadFile(p.ProfileFile(n)); err == nil {
				_ = fleet.WriteAtomic(tp.ProfileFile(n), raw, 0o600)
			}
		}
	}
	for name, raw := range files {
		if err := fleet.WriteAtomic(filepath.Join(tmp, name), raw, 0o600); err != nil {
			return err
		}
	}
	h, err := fleet.LoadHost(tp)
	if err != nil {
		return err
	}
	names, err := fleet.ListProfiles(tp)
	if err != nil {
		return err
	}
	for _, n := range names {
		pr, err := fleet.LoadProfile(tp, n)
		if err != nil {
			return fmt.Errorf("instances/%s.toml: %w", n, err)
		}
		if _, err := fleet.Resolve(h, n, pr); err != nil {
			return fmt.Errorf("instances/%s.toml: %w", n, err)
		}
	}
	if *dry {
		fmt.Printf("%d files checked; nothing written\n", len(files))
		return nil
	}
	for name, raw := range files {
		if err := fleet.WriteAtomic(filepath.Join(p.Etc, name), raw, 0o644); err != nil {
			return err
		}
	}
	fmt.Printf("%d files received\n", len(files))
	return nil
}

func hostDoctor(args []string) error {
	fs := flag.NewFlagSet("vibepanel host doctor", flag.ContinueOnError)
	lang := fs.String("lang", "", "en or zh")
	if err := fs.Parse(args); err != nil {
		return err
	}
	l := hostLang(*lang)
	ctx := context.Background()
	sys := fleet.RealSystem{}
	bad := 0
	check := func(ok bool, en, zh, fixEN, fixZH string) {
		if ok {
			fmt.Printf("ok    %s\n", pick(l, en, zh))
			return
		}
		bad++
		fmt.Printf("FAIL  %s\n      %s\n", pick(l, en, zh), pick(l, fixEN, fixZH))
	}
	_, err := sys.Run(ctx, nil, "systemctl", "--version")
	check(err == nil, "systemd runs the instances", "systemd 负责运行实例",
		"each instance is a system unit; this needs systemd as PID 1", "每个实例都是一个系统单元，需要 systemd 作为 1 号进程")
	_, err = sys.Run(ctx, nil, "tmux", "-V")
	check(err == nil, "tmux is installed", "已安装 tmux", "install tmux 3.2 or newer", "安装 tmux 3.2 或更新的版本")
	_, err = sys.Run(ctx, nil, "setfacl", "--version")
	check(err == nil, "setfacl is installed (volumes and shared files)", "已安装 setfacl（共享目录和共享文件要用）",
		"install the acl package", "安装 acl 软件包")
	_, err = sys.Run(ctx, nil, "nft", "--version")
	check(err == nil, "nft is installed (egress none, allow-list and exits)", "已安装 nft（禁止出网、白名单和出口要用）",
		"install the nftables package", "安装 nftables 软件包")
	if out, err := sys.Run(ctx, nil, "git", "--version"); err == nil {
		// Not a failure: a monorepo volume keeps its repository at the top,
		// which every git trusts. Repositories below the top need 2.46.
		var major, minor int
		fmt.Sscanf(strings.TrimPrefix(out, "git version "), "%d.%d", &major, &minor)
		if major < 2 || major == 2 && minor < 46 {
			fmt.Printf("note  %s\n", pick(l,
				out+": git in a shared volume works at the volume's top directory only; 2.46 or newer trusts repositories below it",
				out+"：共享目录里的 git 只在目录顶层可用；2.46 及以上才信任下面各层的仓库"))
		}
	}
	raw, _ := os.ReadFile("/proc/sys/fs/protected_hardlinks")
	check(strings.TrimSpace(string(raw)) == "1", "fs.protected_hardlinks is on", "fs.protected_hardlinks 已打开",
		"sysctl -w fs.protected_hardlinks=1: without it a hard link in a shared volume can carry an ACL onto another user's file",
		"sysctl -w fs.protected_hardlinks=1：不开的话，共享目录里的硬链接能把 ACL 带到别人的文件上")
	// Before init there is nothing to check, and "host.toml is valid" about
	// a file that is not there was the first thing a new machine was told.
	if _, serr := os.Stat(fleet.DefaultPaths().HostFile()); serr != nil {
		fmt.Println(pick(l, "note  no host.toml yet: `sudo vibepanel host setup` asks what to share and with whom, and makes it",
			"note  还没有 host.toml：`sudo vibepanel host setup` 会问你要共享什么、给谁用，然后建好"))
		if bad > 0 {
			return errSilentFailure
		}
		return nil
	}
	pl, err := newPlanner()
	check(err == nil, "host.toml and every profile are valid", "host.toml 和每个实例声明都有效", fmt.Sprint(err), fmt.Sprint(err))
	egress := map[string]string{}
	if err == nil {
		ds, err := pl.ResolveAll()
		check(err == nil, "every profile resolves against host.toml", "每个实例声明都能对上 host.toml", fmt.Sprint(err), fmt.Sprint(err))
		for _, d := range ds {
			egress[d.Name] = d.Egress
		}
	}
	// Asked as the daemon's own user, which is the only answer that counts:
	// a key root could read and the daemon could not -- a 0700 directory
	// above it -- was "ok" here while every session got 503.
	if pl != nil {
		_, _, _, hostUser, _ := sys.LookupUser(fleet.HostUser)
		for _, a := range sortedStrings(pl.H.Accounts) {
			key := pl.H.Accounts[a].KeyFile
			if !hostUser {
				fmt.Printf("note  %s\n", pick(l, "the key of account "+a+" is checked once `host init` has made the key proxy's user",
					"账号 "+a+" 的密钥要等 `host init` 建好密钥代理的用户后才检查"))
				continue
			}
			fi, lerr := os.Lstat(key)
			_, rerr := sys.RunAs(ctx, fleet.HostUser, "/", nil, "test", "-r", key)
			ok := lerr == nil && fi.Mode().IsRegular() && rerr == nil
			why := "`sudo vibepanel host apply` gives the key proxy's group traverse on the directories above it"
			whyZH := "`sudo vibepanel host apply` 会给密钥代理的组加上经过上层目录的权限"
			switch {
			case lerr != nil:
				why, whyZH = lerr.Error(), lerr.Error()
			case !fi.Mode().IsRegular():
				why, whyZH = key+" is not a regular file (a link is refused)", key+" 不是普通文件（不接受符号链接）"
			}
			check(ok, "the key proxy can open the key of account "+a, "密钥代理能打开账号 "+a+" 的密钥", why, whyZH)
		}
	}
	// A tmux server keeps the /proc it started with for as long as it runs,
	// and a restart of its panel does not end it, so one started before its
	// unit hid processes goes on showing its sessions everybody's. The same
	// for the resolver an instance's egress takes away.
	for _, s := range instanceServers() {
		user, sock := fleet.UserFor(s.name), instanceSocket(s.name)
		check(procHidden(s.pid), s.name+"'s sessions see only their own processes", s.name+" 的会话只能看到自己的进程",
			fmt.Sprintf("its tmux server (pid %d) started before they were hidden; it keeps that until it ends: `runuser -u %s -- tmux -L %s kill-server` ends it and its sessions, and the next restart of vibepanel@%s starts a hidden one",
				s.pid, user, sock, s.name),
			fmt.Sprintf("它的 tmux 服务器（pid %d）是在隐藏进程之前启动的，结束之前都会保持这样：`runuser -u %s -- tmux -L %s kill-server` 会结束它和它的会话，下次重启 vibepanel@%s 时会启动一个隐藏的",
				s.pid, user, sock, s.name))
		if fleet.NoResolver(egress[s.name]) {
			check(resolverMasked(s.pid), s.name+"'s sessions cannot use this machine's resolver (egress "+egress[s.name]+")",
				s.name+" 的会话用不了本机的域名解析（出网："+egress[s.name]+"）",
				fmt.Sprintf("its tmux server (pid %d) started before its egress was restricted, and keeps the resolver until it ends: `runuser -u %s -- tmux -L %s kill-server` ends it and its sessions, and the next restart of vibepanel@%s starts one without",
					s.pid, user, sock, s.name),
				fmt.Sprintf("它的 tmux 服务器（pid %d）是在限制出网之前启动的，结束之前都能用本机的域名解析：`runuser -u %s -- tmux -L %s kill-server` 会结束它和它的会话，下次重启 vibepanel@%s 时会启动一个用不了的",
					s.pid, user, sock, s.name))
		}
	}
	if bad > 0 {
		return errSilentFailure
	}
	return nil
}

// instanceSocket is the tmux socket an instance's panel uses: its
// environment file's, or the panel's default.
func instanceSocket(name string) string {
	raw, _ := os.ReadFile(fleet.DefaultPaths().EnvFile(name))
	for _, line := range strings.Split(string(raw), "\n") {
		if v, ok := strings.CutPrefix(line, "VIBEPANEL_TMUX_SOCKET="); ok && v != "" {
			return v
		}
	}
	return config.Default().TmuxSocket
}

// resolverMasked reports whether every one of the machine's resolver
// directories that exists here has a mount over it where pid runs.
func resolverMasked(pid int) bool {
	raw, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/mountinfo")
	if err != nil {
		return false
	}
	mounted := map[string]bool{}
	for _, line := range strings.Split(string(raw), "\n") {
		if f := strings.Fields(line); len(f) >= 5 {
			mounted[f[4]] = true
		}
	}
	for _, p := range fleet.ResolverPaths {
		if fi, err := os.Stat(p); err == nil && fi.IsDir() && !mounted[p] {
			return false
		}
	}
	return true
}

// releaseRepo is where `host upgrade` looks, the same place install.sh does.
const releaseRepo = "jiangmuran/vibepanel"

func hostUpgrade(args []string) error {
	fs := flag.NewFlagSet("vibepanel host upgrade", flag.ContinueOnError)
	binary := fs.String("binary", "", "install this file instead of downloading")
	ver := fs.String("version", "", "the release tag to download (default: the latest)")
	finish := fs.Bool("finish", false, "internal: the host's units, written by the binary just installed")
	apiURL := fs.String("api-url", "", "where to ask for the latest release (a mirror)")
	baseURL := fs.String("base-url", "", "where the release archives and SHA256SUMS are (a mirror)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	ctx := context.Background()
	if *finish {
		// The parent holds the lock and is waiting on this, so it takes
		// none -- but it proves somebody does, or `--finish` typed by hand
		// would be an apply that skips the lock.
		if err := lockHeldElsewhere(); err != nil {
			return err
		}
		return upgradeUnits(ctx)
	}
	unlock, err := lockHost()
	if err != nil {
		return err
	}
	defer unlock()
	var raw []byte
	if *binary != "" {
		raw, err = os.ReadFile(*binary)
	} else {
		raw, err = downloadRelease(ctx, *ver, releaseURL(*apiURL, "VIBEPANEL_API_URL"), releaseURL(*baseURL, "VIBEPANEL_BASE_URL"))
	}
	if err != nil {
		return err
	}
	dest, err := hostBin()
	if err != nil {
		return err
	}
	tmp := dest + ".new"
	if err := os.WriteFile(tmp, raw, 0o755); err != nil {
		return err
	}
	// Run it before it replaces anything: a binary for the wrong
	// architecture, or a truncated one, is caught here and not by twenty
	// units failing to start.
	out, err := fleet.RealSystem{}.Run(ctx, nil, tmp, "version")
	if err != nil {
		os.Remove(tmp)
		return fmt.Errorf("the new binary does not run: %w", err)
	}
	// The binary being replaced is kept beside it, for the rollback below
	// and for a person who wants it back later.
	old := dest + ".old"
	if prev, err := os.ReadFile(dest); err == nil {
		if err := fleet.WriteAtomic(old, prev, 0o755); err != nil {
			return err
		}
	}
	// From here to the end, an interrupted run leaves the new binary in place
	// with the old one in .old, and a second run would copy the new one over
	// .old: the good binary gone. A dropped SSH session or a Ctrl-C does not
	// stop it; a rollback that is under way finishes.
	signal.Ignore(syscall.SIGINT, syscall.SIGHUP)
	if err := os.Rename(tmp, dest); err != nil {
		return err
	}
	fmt.Printf("installed %s (was %s; the previous binary is %s)\n", strings.TrimSpace(out), version.String(), old)
	// Back to the binary that is running this: put it back, and have it
	// write the units as it would, since the new one may have rewritten them.
	rollback := func() error {
		prev, err := os.ReadFile(old)
		if err != nil {
			return err
		}
		if err := fleet.WriteAtomic(dest, prev, 0o755); err != nil {
			return err
		}
		fmt.Printf("rolled back to %s\n", old)
		return upgradeUnits(ctx)
	}
	// The units are rendered from the binary, so the new one writes them:
	// written by this one, a property the new version added to
	// vibepanel@.service reached no instance until somebody ran apply and
	// restarted everything a second time. As a child, not an exec: this
	// process keeps the rollback, which a new binary that fails here could
	// not be trusted to do.
	cmd := exec.CommandContext(ctx, dest, "host", "upgrade", "--finish")
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		fmt.Printf("FAIL the new binary could not write the host's units: %v\n", err)
		if rerr := rollback(); rerr != nil {
			return fmt.Errorf("the new binary failed, and rolling back failed too: %w", rerr)
		}
		return fmt.Errorf("the new binary failed; nothing was restarted, and %s is the previous binary again", dest)
	}
	pl, err := newPlanner()
	if err != nil {
		return err
	}
	names, err := fleet.ListProfiles(pl.P)
	if err != nil {
		return err
	}
	return rollingRestart(ctx, pl, names, rollback)
}

// upgradeUnits writes the host's units and restarts its daemon as the binary
// running it would: `host upgrade --finish`, run by the binary just installed,
// and by the old one again when rolling back.
func upgradeUnits(ctx context.Context) error {
	pl, err := newPlanner()
	if err != nil {
		return err
	}
	results, aerr := fleet.Apply(ctx, pl.HostSteps())
	if err := printSteps(nil, results, false, hostLang(""), false); err != nil {
		return err
	}
	if aerr != nil {
		return aerr
	}
	// Said and not returned: the daemon is the proxies, and a flaky restart
	// of it is no reason to take a good binary away from every panel.
	if _, err := (fleet.RealSystem{}).Run(ctx, nil, "systemctl", "restart", "vibepanel-host"); err != nil {
		fmt.Printf("FAIL vibepanel-host: %v\n", err)
	}
	return nil
}

// lockHeldElsewhere succeeds only while another process holds the apply
// lock: flock refuses a second open of the same file, even from root.
func lockHeldElsewhere() error {
	f, err := os.OpenFile(filepath.Join(fleet.DefaultPaths().State, "apply.lock"), os.O_RDWR, 0)
	if err != nil {
		return errors.New("--finish is run by `host upgrade`, which holds the apply lock; there is none")
	}
	defer f.Close()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err == nil {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		return errors.New("--finish is run by `host upgrade`, which holds the apply lock; nobody does")
	}
	return nil
}

// releaseURL is a flag's value, or the environment variable's when not root.
//
// install.sh reads VIBEPANEL_API_URL and VIBEPANEL_BASE_URL, and so did
// this. As root that is a variable whoever ran `sudo -E` (or a login
// profile) carried into the process that replaces the binary every unit runs
// as root: SHA256SUMS is fetched from the same place, so it checks nothing
// against a mirror the variable chose. A flag is typed by the person running
// it.
func releaseURL(flagVal, env string) string {
	return releaseURLAs(flagVal, env, os.Geteuid() == 0)
}

func releaseURLAs(flagVal, env string, root bool) string {
	if flagVal != "" {
		return flagVal
	}
	if v := os.Getenv(env); v != "" {
		if root {
			fmt.Fprintf(os.Stderr, "%s is set and is not used as root; pass it as a flag to use it\n", env)
			return ""
		}
		return v
	}
	return ""
}

func downloadRelease(ctx context.Context, tag, api, base string) ([]byte, error) {
	client := &http.Client{Timeout: 5 * time.Minute}
	get := func(url string) ([]byte, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return nil, err
		}
		resp, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return nil, fmt.Errorf("%s: %s", url, resp.Status)
		}
		return io.ReadAll(io.LimitReader(resp.Body, 256<<20))
	}
	if tag == "" {
		if api == "" {
			api = "https://api.github.com/repos/" + releaseRepo + "/releases/latest"
		}
		raw, err := get(api)
		if err != nil {
			return nil, err
		}
		var rel struct {
			Tag string `json:"tag_name"`
		}
		if err := json.Unmarshal(raw, &rel); err != nil || rel.Tag == "" {
			return nil, fmt.Errorf("could not read the latest release from %s", api)
		}
		tag = rel.Tag
	}
	if base == "" {
		base = "https://github.com/" + releaseRepo + "/releases/download/" + tag
	}
	name := fmt.Sprintf("vibepanel_%s_%s_%s.tar.gz", tag, runtime.GOOS, runtime.GOARCH)
	archive, err := get(base + "/" + name)
	if err != nil {
		return nil, err
	}
	sums, err := get(base + "/SHA256SUMS")
	if err != nil {
		return nil, fmt.Errorf("downloaded %s but not its SHA256SUMS, so there is nothing to check it against: %w", name, err)
	}
	sum := sha256.Sum256(archive)
	want := ""
	for _, line := range strings.Split(string(sums), "\n") {
		f := strings.Fields(line)
		if len(f) == 2 && strings.TrimPrefix(f[1], "*") == name {
			want = f[0]
		}
	}
	if want == "" {
		return nil, fmt.Errorf("SHA256SUMS does not mention %s", name)
	}
	if hex.EncodeToString(sum[:]) != want {
		return nil, fmt.Errorf("%s does not match its SHA256SUMS line; not installing it", name)
	}
	gz, err := gzip.NewReader(bytes.NewReader(archive))
	if err != nil {
		return nil, err
	}
	tr := tar.NewReader(gz)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil, fmt.Errorf("%s has no vibepanel binary in it", name)
		}
		if err != nil {
			return nil, err
		}
		if hdr.Typeflag == tar.TypeReg && path.Base(hdr.Name) == "vibepanel" {
			return io.ReadAll(io.LimitReader(tr, 256<<20))
		}
	}
}

// fleetSessionEnv is the host's layer of a session's environment for a
// session the command line starts itself; nothing outside a fleet.
func fleetSessionEnv(path string) []string {
	g, err := fleet.ReadGrants(path)
	if err != nil {
		fmt.Fprintln(os.Stderr, "vibepanel: fleet grants unreadable; the session starts without the host's environment:", err)
		return nil
	}
	return g.EnvPairs()
}
