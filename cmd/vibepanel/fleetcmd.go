package main

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"text/tabwriter"
	"time"

	"github.com/BurntSushi/toml"
)

// `vibepanel fleet` drives `vibepanel host` on many machines.
//
// Over SSH, and through nothing else. A control plane with an agent on every
// machine would be a new listening port and a new credential on each of
// them, both of which an operator with twenty VMs already has in the form of
// SSH; and every command it runs is a `vibepanel host` command somebody could
// have typed on that machine, so there is nothing it can do that the machine's
// root could not. The inventory is a file, so it lives in git beside the
// profiles it pushes.

const fleetUsage = `usage: vibepanel fleet <command> [flags]

Drive ` + "`vibepanel host`" + ` on many machines over SSH (docs/fleet-vm.md).

  status                   every instance on every machine: state, sessions, waiting
  push [--dry-run]         send each machine its host.toml and instances/*.toml
                           from the inventory's directories, check them there, apply
  run -- <host command>    run one ` + "`vibepanel host`" + ` command on every machine
  upgrade [--version tag]  upgrade one machine at a time

  --inventory <file>       default ./fleet.toml, or $VIBEPANEL_FLEET
  --host <name>            only this machine (repeatable)
  --parallel <n>           machines at once (default 8; upgrade is always 1)
`

// Inventory is fleet.toml.
type Inventory struct {
	Hosts []InvHost `toml:"host"`
}

// InvHost is one machine.
type InvHost struct {
	Name string `toml:"name"`
	// SSH is the destination: root@10.0.0.11, or a Host alias in ~/.ssh/config.
	SSH string `toml:"ssh"`
	// Exec replaces SSH with any command that runs its arguments on the
	// machine: ["docker", "exec", "-i", "vm1"], ["pct", "exec", "101", "--"],
	// ["lxc", "exec", "vm1", "--"].
	Exec []string `toml:"exec"`
	// Sudo prefixes `sudo -n` for an SSH user that is not root.
	Sudo bool `toml:"sudo"`
	// Dir holds this machine's host.toml and instances/, relative to the
	// inventory. Default: hosts/<name>.
	Dir string `toml:"dir"`
	// Bin is the vibepanel binary there. Default: vibepanel on PATH.
	Bin string `toml:"bin"`
}

type fleetOpts struct {
	inv      *Inventory
	invDir   string
	only     map[string]bool
	parallel int
	// stopOnFail runs the machines in order and skips the rest after the
	// first failure (upgrade).
	stopOnFail bool
}

type multiFlag []string

func (m *multiFlag) String() string     { return strings.Join(*m, ",") }
func (m *multiFlag) Set(v string) error { *m = append(*m, v); return nil }

func cmdFleet(args []string) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Print(fleetUsage)
		return nil
	}
	sub, rest := args[0], args[1:]
	fs := flag.NewFlagSet("vibepanel fleet "+sub, flag.ContinueOnError)
	invPath := fs.String("inventory", envOr("VIBEPANEL_FLEET", "fleet.toml"), "the inventory file")
	var hosts multiFlag
	fs.Var(&hosts, "host", "only this machine (repeatable)")
	parallel := fs.Int("parallel", 8, "machines at once")
	asJSON := fs.Bool("json", false, "print the result as JSON")
	dry := fs.Bool("dry-run", false, "push: check on each machine, write nothing")
	ver := fs.String("version", "", "upgrade: the release tag")
	if err := fs.Parse(rest); err != nil {
		return err
	}
	inv, err := loadInventory(*invPath)
	if err != nil {
		return err
	}
	o := fleetOpts{inv: inv, invDir: filepath.Dir(*invPath), only: map[string]bool{}, parallel: max(1, *parallel)}
	for _, h := range hosts {
		o.only[h] = true
	}
	for h := range o.only {
		if !inv.has(h) {
			return fmt.Errorf("no host %q in %s", h, *invPath)
		}
	}
	ctx := context.Background()
	switch sub {
	case "status":
		return fleetStatus(ctx, o, *asJSON)
	case "push":
		return fleetPush(ctx, o, *dry)
	case "run":
		if fs.NArg() == 0 {
			return errors.New("usage: vibepanel fleet run [--host h] -- <host command> [args]")
		}
		args := fs.Args()
		// `fleet run -- host list` is what a hand used to `vibepanel host
		// list` types, and every machine answered it with the whole usage
		// text. There is no host command called host.
		if args[0] == "host" {
			args = args[1:]
		}
		if len(args) == 0 {
			return errors.New("usage: vibepanel fleet run [--host h] -- <host command> [args]")
		}
		return fleetRun(ctx, o, args)
	case "upgrade":
		// One machine at a time, and the first that fails stops the rest: a
		// release that breaks one machine's panels breaks the next one's the
		// same way.
		o.parallel, o.stopOnFail = 1, true
		argv := []string{"upgrade"}
		if *ver != "" {
			argv = append(argv, "--version", *ver)
		}
		return fleetRun(ctx, o, argv)
	}
	return fmt.Errorf("unknown fleet command %q\n\n%s", sub, fleetUsage)
}

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func (inv *Inventory) has(name string) bool {
	for _, h := range inv.Hosts {
		if h.Name == name {
			return true
		}
	}
	return false
}

func loadInventory(path string) (*Inventory, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("the inventory: %w (see docs/fleet-vm.md for its shape)", err)
	}
	inv := &Inventory{}
	md, err := toml.Decode(string(raw), inv)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if und := md.Undecoded(); len(und) > 0 {
		return nil, fmt.Errorf("%s: unknown key %s", path, und[0].String())
	}
	if len(inv.Hosts) == 0 {
		return nil, fmt.Errorf("%s has no [[host]]; see docs/fleet-vm.md for its shape", path)
	}
	seen := map[string]bool{}
	for _, h := range inv.Hosts {
		if h.Name == "" || seen[h.Name] {
			return nil, fmt.Errorf("%s: every [[host]] needs a name of its own", path)
		}
		seen[h.Name] = true
		if (h.SSH == "") == (len(h.Exec) == 0) {
			return nil, fmt.Errorf("%s: host %s needs exactly one of ssh and exec", path, h.Name)
		}
	}
	return inv, nil
}

// remote is the argv that runs `vibepanel host <args>` on a machine.
func (h InvHost) remote(args ...string) []string {
	bin := h.Bin
	if bin == "" {
		bin = "vibepanel"
	}
	cmd := append([]string{bin, "host"}, args...)
	if h.Sudo {
		cmd = append([]string{"sudo", "-n"}, cmd...)
	}
	if len(h.Exec) > 0 {
		return append(append([]string{}, h.Exec...), cmd...)
	}
	// ssh joins its arguments with spaces and hands them to the remote
	// shell, so each is quoted: a profile name is safe, an argument a person
	// typed after `fleet run --` need not be.
	quoted := make([]string, len(cmd))
	for i, a := range cmd {
		quoted[i] = shellQuote(a)
	}
	return []string{"ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", h.SSH, "--", strings.Join(quoted, " ")}
}

func shellQuote(s string) string {
	if s != "" && strings.Trim(s, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_./=:@%+,") == "" {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

type hostResult struct {
	host    string
	out     []byte
	err     error
	skipped bool
}

// each runs f on every selected machine, at most o.parallel at once, and
// returns the results in inventory order.
func (o fleetOpts) each(ctx context.Context, f func(context.Context, InvHost) ([]byte, error)) []hostResult {
	var sel []InvHost
	for _, h := range o.inv.Hosts {
		if len(o.only) == 0 || o.only[h.Name] {
			sel = append(sel, h)
		}
	}
	res := make([]hostResult, len(sel))
	if o.stopOnFail {
		for i, h := range sel {
			out, err := f(ctx, h)
			res[i] = hostResult{host: h.Name, out: out, err: err}
			if err != nil {
				for j := i + 1; j < len(sel); j++ {
					res[j] = hostResult{host: sel[j].Name, skipped: true}
				}
				break
			}
		}
		return res
	}
	sem := make(chan struct{}, o.parallel)
	var wg sync.WaitGroup
	for i, h := range sel {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			out, err := f(ctx, h)
			res[i] = hostResult{host: h.Name, out: out, err: err}
		}()
	}
	wg.Wait()
	return res
}

func runArgv(ctx context.Context, argv []string, stdin []byte, timeout time.Duration) ([]byte, error) {
	out, errOut, err := runArgvSplit(ctx, argv, stdin, timeout)
	return append(out, errOut...), err
}

// runArgvSplit keeps stderr apart, for output that is parsed: ssh's
// "Permanently added ... to the list of known hosts" on stderr would
// otherwise make a healthy machine's JSON unreadable.
func runArgvSplit(ctx context.Context, argv []string, stdin []byte, timeout time.Duration) ([]byte, []byte, error) {
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(cctx, argv[0], argv[1:]...)
	var out, errOut bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	err := cmd.Run()
	return out.Bytes(), errOut.Bytes(), err
}

func fleetStatus(ctx context.Context, o fleetOpts, asJSON bool) error {
	stderrs := sync.Map{}
	res := o.each(ctx, func(ctx context.Context, h InvHost) ([]byte, error) {
		out, errOut, err := runArgvSplit(ctx, h.remote("list", "--json"), nil, 60*time.Second)
		stderrs.Store(h.Name, string(errOut))
		return out, err
	})
	type row struct {
		Host string `json:"host"`
		instanceRow
	}
	var rows []row
	failed := 0
	unreachable := map[string]string{}
	for _, r := range res {
		var list []instanceRow
		if r.err != nil || json.Unmarshal(r.out, &list) != nil {
			failed++
			e, _ := stderrs.Load(r.host)
			why := strings.TrimSpace(e.(string))
			if why == "" {
				why = strings.TrimSpace(string(r.out))
			}
			if r.err != nil {
				why = strings.TrimSpace(why + " (" + r.err.Error() + ")")
			}
			unreachable[r.host] = firstLine(why)
			continue
		}
		for _, in := range list {
			rows = append(rows, row{Host: r.host, instanceRow: in})
		}
	}
	if asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		if rows == nil {
			rows = []row{}
		}
		if err := enc.Encode(map[string]any{"instances": rows, "unreachable": unreachable}); err != nil {
			return err
		}
		if failed > 0 {
			return errSilentFailure // a monitor reading the exit code is told too
		}
		return nil
	}
	tw := tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "HOST\tINSTANCE\tSTATE\tSESSIONS\tWAITING\tEGRESS\tADDRESS")
	total, waiting := 0, 0
	for _, r := range rows {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%d\t%d\t%s\t%s\n", r.Host, r.Name, r.Active, r.Sessions, r.Waiting, r.Egress, r.URL)
		total += r.Sessions
		waiting += r.Waiting
	}
	_ = tw.Flush()
	fmt.Printf("\n%d instances, %d sessions, %d waiting for somebody\n", len(rows), total, waiting)
	hosts := make([]string, 0, len(unreachable))
	for h := range unreachable {
		hosts = append(hosts, h)
	}
	sort.Strings(hosts)
	for _, h := range hosts {
		fmt.Printf("UNREACHABLE %s: %s\n", h, unreachable[h])
	}
	if failed > 0 {
		return errSilentFailure
	}
	return nil
}

// packHostDir tars host.toml and instances/*.toml from a machine's directory.
func packHostDir(dir string) ([]byte, int, error) {
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	n := 0
	add := func(rel string) error {
		raw, err := os.ReadFile(filepath.Join(dir, rel))
		if err != nil {
			return err
		}
		if err := tw.WriteHeader(&tar.Header{Name: filepath.ToSlash(rel), Mode: 0o644, Size: int64(len(raw)), Typeflag: tar.TypeReg}); err != nil {
			return err
		}
		_, err = tw.Write(raw)
		n++
		return err
	}
	if _, err := os.Stat(filepath.Join(dir, "host.toml")); err == nil {
		if err := add("host.toml"); err != nil {
			return nil, 0, err
		}
	}
	matches, _ := filepath.Glob(filepath.Join(dir, "instances", "*.toml"))
	sort.Strings(matches)
	for _, m := range matches {
		if err := add(filepath.Join("instances", filepath.Base(m))); err != nil {
			return nil, 0, err
		}
	}
	if err := tw.Close(); err != nil {
		return nil, 0, err
	}
	return buf.Bytes(), n, nil
}

func fleetPush(ctx context.Context, o fleetOpts, dry bool) error {
	res := o.each(ctx, func(ctx context.Context, h InvHost) ([]byte, error) {
		dir := h.Dir
		if dir == "" {
			dir = filepath.Join("hosts", h.Name)
		}
		if !filepath.IsAbs(dir) {
			dir = filepath.Join(o.invDir, dir)
		}
		if fi, err := os.Stat(dir); err != nil || !fi.IsDir() {
			return nil, fmt.Errorf("no directory %s for this machine (set dir = \"...\" in the inventory, or make it)", dir)
		}
		tarball, n, err := packHostDir(dir)
		if err != nil {
			return nil, err
		}
		if n == 0 {
			// A typo in dir would otherwise read as a successful deploy.
			return nil, fmt.Errorf("%s has neither host.toml nor instances/*.toml", dir)
		}
		args := []string{"receive"}
		if dry {
			args = append(args, "--dry-run")
		}
		out, err := runArgv(ctx, h.remote(args...), tarball, 60*time.Second)
		if err != nil || dry {
			return out, err
		}
		more, err := runArgv(ctx, h.remote("apply"), nil, 15*time.Minute)
		return append(out, more...), err
	})
	return printHostResults(res)
}

func fleetRun(ctx context.Context, o fleetOpts, argv []string) error {
	res := o.each(ctx, func(ctx context.Context, h InvHost) ([]byte, error) {
		return runArgv(ctx, h.remote(argv...), nil, 30*time.Minute)
	})
	return printHostResults(res)
}

func printHostResults(res []hostResult) error {
	failed := 0
	for _, r := range res {
		if r.skipped {
			fmt.Printf("── %s skipped: an earlier machine failed\n", r.host)
			failed++
			continue
		}
		status := "ok"
		if r.err != nil {
			status = "FAIL"
			failed++
		}
		fmt.Printf("── %s %s\n", r.host, status)
		for _, line := range strings.Split(strings.TrimRight(string(r.out), "\n"), "\n") {
			if line != "" {
				fmt.Printf("   %s\n", clean(line))
			}
		}
		if r.err != nil {
			fmt.Printf("   %v\n", r.err)
		}
	}
	if failed > 0 {
		return fmt.Errorf("%d of %d machines failed", failed, len(res))
	}
	return nil
}
