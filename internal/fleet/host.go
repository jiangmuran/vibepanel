// Package fleet runs several panels on one machine, each in an environment of
// its own, and says for every resource whether it is shared and how.
//
// It is optional and outside the panel. A machine where `vibepanel host` was
// never run is exactly what it was before this package existed: nothing here is
// imported by the server except grants.go, which reads a file that is not there.
//
// The shape, which docs/fleet.md argues for at length:
//
//   - An instance is a Unix user (vp-<name>) running an ordinary panel under
//     vibepanel@<name>.service. The user is the isolation: its home, its tmux
//     directory, its cgroup scope and every agent's configuration file are its
//     own, so nothing the panel does to ~/.claude needed to learn about other
//     panels. One user with several data directories was the alternative, and
//     two panels merging hooks into one settings.json undo each other.
//   - Every resource has one vocabulary: private, use, read, write, seed.
//     Private is the default and sharing is a list. That rule is the one the
//     Claude accounts feature learned (docs/design.md, "Claude accounts share
//     everything but the login"): a list of what is private shares, silently,
//     whatever appears next.
//   - The operating system enforces it, the panel only shows it. ACLs for
//     directories and files, nftables matched on the instance's uid for the
//     network, a proxy holding the keys for AI accounts. The panel reads a
//     grants file and draws it; it has no code path that widens anything.
//   - One declaration per instance, and `apply` converges on it. Running apply
//     twice does nothing the second time, which is what makes it safe to run
//     from cron, from cloud-init, or from `vibepanel fleet` across machines.
package fleet

import (
	"bytes"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/BurntSushi/toml"
)

// Paths is where a host keeps its configuration and state. Everything is
// relative to these so that tests and a second fleet-check container can use
// throwaway directories; the defaults are what a real host uses.
type Paths struct {
	Etc   string // /etc/vibepanel: host.toml, instances/, home/
	State string // /var/lib/vibepanel-host: state.json, usage/, the applied ruleset
	Units string // /etc/systemd/system
}

// DefaultPaths is a real host.
func DefaultPaths() Paths {
	return Paths{Etc: "/etc/vibepanel", State: "/var/lib/vibepanel-host", Units: "/etc/systemd/system"}
}

func (p Paths) HostFile() string               { return filepath.Join(p.Etc, "host.toml") }
func (p Paths) InstancesDir() string           { return filepath.Join(p.Etc, "instances") }
func (p Paths) ProfileFile(name string) string { return filepath.Join(p.InstancesDir(), name+".toml") }
func (p Paths) EnvFile(name string) string     { return filepath.Join(p.InstancesDir(), name+".env") }
func (p Paths) GrantsFile(name string) string {
	return filepath.Join(p.InstancesDir(), name+".grants.json")
}
func (p Paths) PasswordFile(name string) string {
	return filepath.Join(p.InstancesDir(), name+".password")
}
func (p Paths) StateFile() string   { return filepath.Join(p.State, "state.json") }
func (p Paths) UsageDir() string    { return filepath.Join(p.State, "usage") }
func (p Paths) RulesetFile() string { return filepath.Join(p.State, "fleet.nft") }

// Host is /etc/vibepanel/host.toml: what this machine has to give.
//
// Instances refer to these by name and never by path, so a profile can be
// copied between machines whose volumes live in different places, and so the
// file an instance's owner may be shown never contains a key file's path.
type Host struct {
	// Domain is the parent of every instance's name: alice.<domain>. Empty
	// means instances are not published and are reached over the host's own
	// loopback (an SSH tunnel, a VPN), which is a fine way to run this.
	Domain string `toml:"domain"`

	// ListenBase is the first loopback port an instance listens on. Ports are
	// assigned once and kept in state.json, so removing one instance does not
	// renumber the others behind a reverse proxy that still names them.
	ListenBase int `toml:"listen_base"`

	// BrokerPort and ProxyPort are the host daemon's two loopback listeners:
	// the AI key proxy and the egress proxy.
	BrokerPort int `toml:"broker_port"`
	ProxyPort  int `toml:"proxy_port"`

	// InstancesRoot holds every instance's home directory.
	InstancesRoot string `toml:"instances_root"`

	// HomeBase is the host's copy of the files instances may share: a
	// .gitconfig, a CLAUDE.md, a skills directory.
	HomeBase string `toml:"home_base"`

	Volumes  map[string]Volume  `toml:"volumes"`
	Accounts map[string]Account `toml:"accounts"`
	Exits    map[string]Exit    `toml:"exits"`

	// Home names the files under HomeBase that exist to be shared, each with
	// the mode the team preset gives it. A file not named here cannot be
	// shared at all, which is what keeps "share ~/.claude" from being one
	// careless line.
	Home map[string]Mode `toml:"home"`
}

// Volume is a directory several instances may see.
type Volume struct {
	Path string `toml:"path"`
	// Team is what the team preset gives: read unless the host says write.
	Team Mode `toml:"team"`
}

// Account is an AI provider key the host holds on the instances' behalf.
type Account struct {
	// Kind is the wire protocol: "anthropic" or "openai" (and anything that
	// speaks the OpenAI protocol, through BaseURL).
	Kind string `toml:"kind"`
	// KeyFile holds the key. It is read by the host daemon and nothing else;
	// an instance is given a token that names it, never the key.
	KeyFile string `toml:"key_file"`
	// BaseURL replaces the provider's default upstream.
	BaseURL string `toml:"base_url"`
	// Team is what the team preset gives: use unless the host says private.
	Team Mode `toml:"team"`
}

// Exit is a route out that is not the default one: a WireGuard tunnel, a
// second uplink. The host prepares the routing table; this only marks the
// instance's packets for it.
type Exit struct {
	Mark  uint32 `toml:"mark"`
	Table int    `toml:"table"`
}

// AccountKinds is every wire protocol the key proxy speaks.
var AccountKinds = []string{"anthropic", "openai"}

// DefaultUpstream is where an account goes when its BaseURL is empty.
func DefaultUpstream(kind string) string {
	switch kind {
	case "anthropic":
		return "https://api.anthropic.com"
	case "openai":
		return "https://api.openai.com"
	}
	return ""
}

func (h *Host) applyDefaults() {
	if h.ListenBase == 0 {
		h.ListenBase = 19100
	}
	if h.BrokerPort == 0 {
		h.BrokerPort = 19090
	}
	if h.ProxyPort == 0 {
		h.ProxyPort = 19091
	}
	if h.InstancesRoot == "" {
		h.InstancesRoot = "/var/lib/vibepanel/instances"
	}
	if h.HomeBase == "" {
		h.HomeBase = "/etc/vibepanel/home"
	}
	for name, v := range h.Volumes {
		if v.Team == "" {
			v.Team = Read
			h.Volumes[name] = v
		}
	}
	for name, a := range h.Accounts {
		if a.Team == "" {
			a.Team = Use
			h.Accounts[name] = a
		}
	}
}

// nameRe is every name the fleet uses: instances, volumes, accounts, exits.
//
// An instance name becomes a Unix user (vp-<name>, at most 32 characters
// for useradd), a systemd instance, a DNS label and a file name, so the
// character set is the intersection of all four, and the length leaves room
// for the prefix.
var nameRe = regexp.MustCompile(`^[a-z][a-z0-9-]{0,28}$`)

// ValidName reports whether a name may be used.
func ValidName(s string) bool { return nameRe.MatchString(s) && !strings.HasSuffix(s, "-") }

// LoadHost reads host.toml. A missing file is an empty host, which is a host
// that can run isolated instances and nothing else.
func LoadHost(p Paths) (*Host, error) {
	raw, err := os.ReadFile(p.HostFile())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	h, err := ParseHost(raw)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", p.HostFile(), err)
	}
	if p.State != DefaultPaths().State {
		if err := h.checkApart(p.State); err != nil {
			return nil, fmt.Errorf("%s: %w", p.HostFile(), err)
		}
	}
	return h, nil
}

// ParseHost is LoadHost for text in hand: how `host setup` checks an edit
// before it is written.
func ParseHost(raw []byte) (*Host, error) {
	h := &Host{}
	if err := strictDecode(raw, h); err != nil {
		return nil, err
	}
	h.applyDefaults()
	if err := h.Validate(); err != nil {
		return nil, err
	}
	return h, nil
}

// strictDecode refuses keys nothing reads.
//
// A misspelt key in a permission file is the dangerous kind of typo: `egres =
// "none"` that parses and is ignored leaves an instance on the internet while
// its operator believes it is off it.
func strictDecode(raw []byte, v any) error {
	md, err := toml.NewDecoder(bytes.NewReader(raw)).Decode(v)
	if err != nil {
		return err
	}
	if und := md.Undecoded(); len(und) > 0 {
		keys := make([]string, len(und))
		for i, k := range und {
			keys[i] = k.String()
		}
		sort.Strings(keys)
		return fmt.Errorf("unknown key %s", strings.Join(keys, ", "))
	}
	return nil
}

var domainRe = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$`)

// Validate checks what host.toml says on its own.
func (h *Host) Validate() error {
	if h.Domain != "" {
		// It is written into a Caddyfile, an nginx server_name and the
		// panel's environment, so it is a host name and nothing else.
		if !domainRe.MatchString(h.Domain) {
			return fmt.Errorf("domain %q is not a host name", h.Domain)
		}
	}
	if h.BrokerPort == h.ProxyPort {
		return fmt.Errorf("broker_port and proxy_port are both %d", h.ProxyPort)
	}
	for _, p := range []int{h.ListenBase, h.BrokerPort, h.ProxyPort} {
		if p < 1024 || p > 65000 {
			return fmt.Errorf("port %d is outside 1024-65000", p)
		}
	}
	if h.ListenBase+PanelPortSpan-1 > 65535 {
		// The firewall names the whole span; nft refuses a port past 65535.
		return fmt.Errorf("listen_base %d leaves no room for %d panel ports below 65536", h.ListenBase, PanelPortSpan)
	}
	if h.BrokerPort >= h.ListenBase && h.BrokerPort < h.ListenBase+PanelPortSpan ||
		h.ProxyPort >= h.ListenBase && h.ProxyPort < h.ListenBase+PanelPortSpan {
		// Instances are numbered upward from listen_base; a daemon port in
		// that range is the port the 12th instance is given one day, and
		// the firewall refuses every instance every panel port but its own.
		return fmt.Errorf("broker_port and proxy_port must be outside listen_base..listen_base+%d", PanelPortSpan-1)
	}
	for _, d := range []struct{ key, val string }{{"instances_root", h.InstancesRoot}, {"home_base", h.HomeBase}} {
		if err := checkAbs(d.val); err != nil {
			return fmt.Errorf("%s: %w", d.key, err)
		}
	}
	for name, v := range h.Volumes {
		if !ValidName(name) {
			return fmt.Errorf("volume name %q: use a-z, 0-9 and -", name)
		}
		if err := checkAbs(v.Path); err != nil {
			return fmt.Errorf("volume %s: %w", name, err)
		}
		if err := h.checkVolumePath(v.Path); err != nil {
			return fmt.Errorf("volume %s: %w", name, err)
		}
		if err := checkMode(KindVolume, v.Team); err != nil {
			return fmt.Errorf("volume %s: team: %w", name, err)
		}
	}
	for name, a := range h.Accounts {
		if !ValidName(name) {
			return fmt.Errorf("account name %q: use a-z, 0-9 and -", name)
		}
		if DefaultUpstream(a.Kind) == "" {
			return fmt.Errorf("account %s: kind %q is not one of %s", name, a.Kind, strings.Join(AccountKinds, ", "))
		}
		if err := checkAbs(a.KeyFile); err != nil {
			return fmt.Errorf("account %s: key_file: %w", name, err)
		}
		// The host daemon runs with ProtectHome=yes: a key there is a key
		// it cannot see, and an account that answers 503 for a reason
		// nobody would guess.
		for _, hidden := range []string{"/home/", "/root/", "/run/user/"} {
			if strings.HasPrefix(filepath.Clean(a.KeyFile)+"/", hidden) {
				return fmt.Errorf("account %s: key_file %s is under %s, which the host daemon cannot see; keep keys in /etc/vibepanel/secrets", name, a.KeyFile, strings.TrimSuffix(hidden, "/"))
			}
		}
		if a.BaseURL != "" {
			if err := checkUpstream(a.BaseURL); err != nil {
				return fmt.Errorf("account %s: base_url: %w", name, err)
			}
		}
		if err := checkMode(KindAccount, a.Team); err != nil {
			return fmt.Errorf("account %s: team: %w", name, err)
		}
	}
	marks := map[uint32]string{}
	for name, e := range h.Exits {
		if !ValidName(name) {
			return fmt.Errorf("exit name %q: use a-z, 0-9 and -", name)
		}
		if e.Mark == 0 {
			return fmt.Errorf("exit %s: mark must be set and not 0", name)
		}
		if other, dup := marks[e.Mark]; dup {
			return fmt.Errorf("exits %s and %s share mark %d", other, name, e.Mark)
		}
		marks[e.Mark] = name
		// 253-255 are the kernel's default, main and local tables: routing an
		// instance's marked packets "through" main is a rule that does
		// nothing while reading as though it did something.
		if e.Table <= 0 || e.Table >= 253 && e.Table <= 255 {
			return fmt.Errorf("exit %s: table must be a routing table you made (not 0, 253, 254 or 255)", name)
		}
	}
	if err := h.checkApart(DefaultPaths().State); err != nil {
		return err
	}
	for rel, m := range h.Home {
		if err := checkHomePath(rel); err != nil {
			return fmt.Errorf("home %q: %w", rel, err)
		}
		if err := checkMode(KindHome, m); err != nil {
			return fmt.Errorf("home %q: %w", rel, err)
		}
		if err := checkHomeShareable(rel, m); err != nil {
			return fmt.Errorf("home %q: %w", rel, err)
		}
	}
	return nil
}

// Where a volume may not be. Apply closes a volume's top to other users
// (chmod o-rwx) and walks everything under it as root: "/etc" as a volume,
// which `host setup` accepted when asked, was the machine's /etc closed to
// every service that is not root.
var (
	systemTrees = []string{"/etc", "/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32",
		"/boot", "/dev", "/proc", "/sys", "/run", "/var/lib/vibepanel-host"}
	tooWide = []string{"/home", "/root", "/var", "/var/lib", "/srv", "/opt", "/tmp", "/var/tmp", "/mnt", "/media"}
)

func (h *Host) checkVolumePath(p string) error {
	under := func(root string) bool { return p == root || strings.HasPrefix(p, root+"/") }
	for _, t := range systemTrees {
		if under(t) {
			return fmt.Errorf("%s is the system's (%s); share a directory of your own", p, t)
		}
	}
	for _, t := range tooWide {
		if p == t {
			return fmt.Errorf("%s is too wide to share: everything under it would be walked and closed to other users; share a directory inside it", p)
		}
	}
	for _, t := range []string{h.InstancesRoot, h.HomeBase} {
		if t != "" && under(t) {
			return fmt.Errorf("%s is inside %s, which apply manages", p, t)
		}
	}
	return nil
}

// scratchTrees are writable by every user. A path below one is a path
// anybody could have made first, as a link to wherever they liked: a
// key_file in /tmp planted as a link to /etc/shadow was chowned by apply to
// the daemon's group and sent upstream as the key. Apply checks every
// directory above what it changes (trust.go) and would refuse these too;
// refusing them here says so when host.toml is written.
var scratchTrees = []string{"/tmp", "/var/tmp", "/dev/shm", "/run/user", "/run/lock"}

// checkApart refuses any of the paths root manages inside another.
//
// Each of them is somewhere root acts by path -- makes, chmods, ACLs,
// chowns, walks -- and a volume is somewhere an instance writes. home_base
// inside a writable volume was the case found: the instance swapped
// home_base's directory for a link to another instance's home, and the next
// apply gave it that home's files. Nested volumes are refused for the same
// reason, and because two volumes' ACLs on one tree say two things.
func (h *Host) checkApart(stateDir string) error {
	type named struct{ what, path string }
	var all []named
	for _, n := range sortedKeys(h.Volumes) {
		all = append(all, named{"volume " + n, h.Volumes[n].Path})
	}
	all = append(all, named{"home_base", h.HomeBase}, named{"instances_root", h.InstancesRoot})
	if stateDir != "" {
		all = append(all, named{"the host's state directory", stateDir})
	}
	for _, n := range sortedKeys(h.Accounts) {
		all = append(all, named{"account " + n + "'s key_file", h.Accounts[n].KeyFile})
	}
	within := func(p, root string) bool { return p == root || strings.HasPrefix(p, root+"/") }
	for i, a := range all {
		for _, t := range scratchTrees {
			if within(a.path, t) {
				return fmt.Errorf("%s %s is under %s, where any user can make a path first; keep it under directories only root can change", a.what, a.path, t)
			}
		}
		for _, b := range all[i+1:] {
			if a.path == "" || b.path == "" {
				continue
			}
			// Two accounts may name one key file: it is the same key.
			if strings.HasSuffix(a.what, "key_file") && strings.HasSuffix(b.what, "key_file") && a.path == b.path {
				continue
			}
			if within(a.path, b.path) || within(b.path, a.path) {
				return fmt.Errorf("%s (%s) and %s (%s) overlap: each is somewhere apply changes by path, and one inside the other lets whoever writes the outer one decide what the inner one is", a.what, a.path, b.what, b.path)
			}
		}
	}
	return nil
}

func checkAbs(p string) error {
	if p == "" {
		return errors.New("is empty")
	}
	if !filepath.IsAbs(p) || filepath.Clean(p) != p {
		return fmt.Errorf("%q must be an absolute, clean path", p)
	}
	if p == "/" {
		return errors.New("cannot be /")
	}
	return nil
}

// checkUpstream allows https anywhere and http only on loopback: a local
// gateway (LiteLLM, a corporate relay on the same host) is a real setup, and
// a key sent over plain http to anywhere else is a key for whoever is on the
// path.
func checkUpstream(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return fmt.Errorf("%q is not a URL", raw)
	}
	switch u.Scheme {
	case "https":
		return nil
	case "http":
		h := u.Hostname()
		if h == "127.0.0.1" || h == "localhost" || h == "::1" {
			return nil
		}
		return fmt.Errorf("%q is plain http and not loopback: the key would cross the network in the clear", raw)
	}
	return fmt.Errorf("%q: only https (or http on loopback)", raw)
}

// checkHomePath: relative, clean, inside the home directory.
func checkHomePath(rel string) error {
	if rel == "" || strings.HasPrefix(rel, "/") || path.Clean(rel) != rel || rel == "." ||
		rel == ".." || strings.HasPrefix(rel, "../") || strings.Contains(rel, "\\") {
		return errors.New("must be a clean path inside the home directory, like .gitconfig or .claude/skills")
	}
	return nil
}

// panelWrites are the files the panel and the agents write into, in every
// instance's home, all day.
//
// A read-only link there is not "shared configuration": Claude Code writes
// through symlinks (measured, docs/design.md), so a link to a file the instance
// cannot write is an agent that fails to start, and a link to one it can write
// is every instance's hooks merged into one file -- the exact collision that
// made an instance a Unix user. The list follows the files red line 3 names.
var panelWrites = []string{
	".claude", ".claude/settings.json", ".claude.json", ".claude/projects",
	".codex", ".codex/hooks.json", ".codex/config.toml",
	".kimi-code", ".kimi-code/config.toml",
	".zcode", ".zcode/cli/config.json",
	".gemini/config/hooks.json",
	".pi/agent/extensions/vibepanel.ts", ".omp/agent/extensions/vibepanel.ts",
	".config/opencode", ".config/opencode/plugin/vibepanel.js",
	".local/share/vibepanel", ".config/vibepanel.env",
}

// checkHomeShareable refuses the two things that cannot be shared by link:
// files the panel writes, and private keys.
func checkHomeShareable(rel string, m Mode) error {
	for _, w := range panelWrites {
		if rel == w || strings.HasPrefix(w, rel+"/") {
			return fmt.Errorf("the panel and the agents write here (%s); share a file inside it, such as .claude/CLAUDE.md or .claude/skills", w)
		}
		if strings.HasPrefix(rel, w+"/") && (w == ".claude/projects" || w == ".local/share/vibepanel") {
			return fmt.Errorf("%s is per-instance by design", w)
		}
	}
	if m == Read && isSecretPath(rel) {
		return errors.New("a key is never linked into several homes; use seed, or forward an ssh-agent")
	}
	return nil
}

func isSecretPath(rel string) bool {
	base := path.Base(rel)
	if rel == ".ssh" || rel == ".gnupg" || strings.HasPrefix(rel, ".gnupg/") {
		return true
	}
	if strings.HasPrefix(base, "id_") && !strings.HasSuffix(base, ".pub") {
		return true
	}
	return strings.HasSuffix(base, ".key") || strings.HasSuffix(base, ".pem")
}
