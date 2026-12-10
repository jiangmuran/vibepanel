package fleet

import (
	"errors"
	"fmt"
	"net/netip"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// Mode is how much of a resource an instance gets. One vocabulary for every
// kind, with each kind accepting the subset that means something for it.
type Mode string

const (
	// Private is the default for everything: the instance does not see it.
	Private Mode = "private"
	// Use is for an AI account: requests go through the host's key proxy, and
	// the key never reaches the instance.
	Use Mode = "use"
	// Read can see and not change.
	Read Mode = "read"
	// Write can change, and every instance that shares it sees the change.
	Write Mode = "write"
	// Seed is a copy made once, when the instance first gets it; after that
	// it is the instance's own.
	Seed Mode = "seed"
)

// Kind is a class of resource.
type Kind string

const (
	KindAccount Kind = "account"
	KindVolume  Kind = "volume"
	KindHome    Kind = "home"
	KindEgress  Kind = "egress"
	KindIngress Kind = "ingress"
	KindLimit   Kind = "limit"
)

// ModesFor is every mode each kind accepts. Describe has a sentence for every
// pair, and TestEveryModeHasWords fails the build when one is added without.
var ModesFor = map[Kind][]Mode{
	KindAccount: {Private, Use},
	KindVolume:  {Private, Read, Write},
	KindHome:    {Private, Read, Seed},
}

func checkMode(k Kind, m Mode) error {
	for _, ok := range ModesFor[k] {
		if m == ok {
			return nil
		}
	}
	words := make([]string, len(ModesFor[k]))
	for i, m := range ModesFor[k] {
		words[i] = string(m)
	}
	return fmt.Errorf("%q is not a mode for %s (one of %s)", m, k, strings.Join(words, ", "))
}

// Egress modes. "via:<exit>" is the fourth.
const (
	EgressAll       = "all"
	EgressNone      = "none"
	EgressAllowList = "allow-list"
	egressVia       = "via:"
)

// Ingress modes.
const (
	IngressSubdomain = "subdomain"
	IngressNone      = "none"
)

// Presets are where a profile starts; every line in it overrides.
const (
	// PresetIsolated shares nothing: a stranger's instance. The default,
	// because private is the default for every single line as well.
	PresetIsolated = "isolated"
	// PresetTeam shares what the host marked for the team.
	PresetTeam = "team"
	// PresetPersonal is one person running several: everything the host has,
	// volumes writable.
	PresetPersonal = "personal"
)

// Presets lists them in the order a person reads them.
var Presets = []string{PresetIsolated, PresetTeam, PresetPersonal}

// Profile is /etc/vibepanel/instances/<name>.toml.
type Profile struct {
	Preset string `toml:"preset"`
	// Login is the panel account created on the first apply. Its password is
	// generated and written beside the profile, readable by root only.
	Login string `toml:"login"`
	// Memory caps the instance's sessions: "8G", "512M". Empty is no cap
	// beyond the panel's own budget.
	Memory string `toml:"memory"`
	// CPU caps them as a share of one CPU: "400%" is four.
	CPU string `toml:"cpu"`

	Accounts map[string]Mode `toml:"accounts"`
	Volumes  map[string]Mode `toml:"volumes"`
	Home     map[string]Mode `toml:"home"`
	Network  Network         `toml:"network"`
}

// Network is the instance's way in and out.
type Network struct {
	Egress  string   `toml:"egress"`
	Allow   []string `toml:"allow"`
	Ingress string   `toml:"ingress"`
}

// LoadProfile reads one instance's declaration.
func LoadProfile(p Paths, name string) (*Profile, error) {
	raw, err := os.ReadFile(p.ProfileFile(name))
	if err != nil {
		return nil, err
	}
	pr, err := ParseProfile(raw)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", p.ProfileFile(name), err)
	}
	return pr, nil
}

// ParseProfile decodes a declaration without looking at the host.
func ParseProfile(raw []byte) (*Profile, error) {
	pr := &Profile{}
	if err := strictDecode(raw, pr); err != nil {
		return nil, err
	}
	return pr, nil
}

// ListProfiles names every declared instance, sorted.
func ListProfiles(p Paths) ([]string, error) {
	entries, err := os.ReadDir(p.InstancesDir())
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []string
	for _, e := range entries {
		n := e.Name()
		if strings.HasSuffix(n, ".toml") && !e.IsDir() {
			name := strings.TrimSuffix(n, ".toml")
			if ValidName(name) {
				out = append(out, name)
			}
		}
	}
	sort.Strings(out)
	return out, nil
}

// Desired is a profile resolved against a host: every line concrete, nothing
// left to a default. It is what apply converges on, what the host daemon
// enforces, and what Describe turns into sentences.
type Desired struct {
	Name   string
	User   string
	Preset string
	Login  string

	MemoryMax uint64 // bytes; 0 is no cap
	CPUQuota  int    // percent of one CPU; 0 is no cap

	// Each map holds every resource the host declares, private ones included,
	// so an apply that turns one private knows to take it away.
	Accounts map[string]Mode
	Volumes  map[string]Mode
	Home     map[string]Mode

	Egress  string // all | none | allow-list | via:<exit>
	Allow   []Allow
	Ingress string
}

// UserFor is the Unix user an instance runs as.
func UserFor(name string) string { return "vp-" + name }

// ExitName is the exit an egress of "via:<exit>" names, or "".
func (d *Desired) ExitName() string { return strings.TrimPrefix(d.Egress, egressVia) }

// Uses reports whether the instance may use an account.
func (d *Desired) Uses(account string) bool { return d.Accounts[account] == Use }

// Resolve applies the preset and the profile's lines to what the host has.
func Resolve(h *Host, name string, pr *Profile) (*Desired, error) {
	if !ValidName(name) {
		return nil, fmt.Errorf("instance name %q: a-z, 0-9 and -, starting with a letter, at most 29", name)
	}
	preset := pr.Preset
	if preset == "" {
		preset = PresetIsolated
	}
	d := &Desired{
		Name: name, User: UserFor(name), Preset: preset, Login: pr.Login,
		Accounts: map[string]Mode{}, Volumes: map[string]Mode{}, Home: map[string]Mode{},
	}
	switch preset {
	case PresetIsolated, PresetTeam, PresetPersonal:
	default:
		return nil, fmt.Errorf("preset %q is not one of %s", preset, strings.Join(Presets, ", "))
	}
	for n, a := range h.Accounts {
		d.Accounts[n] = Private
		switch preset {
		case PresetTeam:
			d.Accounts[n] = a.Team
		case PresetPersonal:
			d.Accounts[n] = Use
		}
	}
	for n, v := range h.Volumes {
		d.Volumes[n] = Private
		switch preset {
		case PresetTeam:
			d.Volumes[n] = v.Team
		case PresetPersonal:
			d.Volumes[n] = Write
		}
	}
	for rel, m := range h.Home {
		d.Home[rel] = Private
		if preset != PresetIsolated {
			d.Home[rel] = m
		}
	}

	set := func(kind Kind, into map[string]Mode, lines map[string]Mode) error {
		for n, m := range lines {
			if _, declared := into[n]; !declared {
				return fmt.Errorf("%s %q is not declared in host.toml", kind, n)
			}
			if err := checkMode(kind, m); err != nil {
				return fmt.Errorf("%s %q: %w", kind, n, err)
			}
			into[n] = m
		}
		return nil
	}
	if err := set(KindAccount, d.Accounts, pr.Accounts); err != nil {
		return nil, err
	}
	if err := set(KindVolume, d.Volumes, pr.Volumes); err != nil {
		return nil, err
	}
	if err := set(KindHome, d.Home, pr.Home); err != nil {
		return nil, err
	}
	for rel, m := range d.Home {
		if err := checkHomeShareable(rel, m); err != nil {
			return nil, fmt.Errorf("home %q: %w", rel, err)
		}
	}

	if pr.Login != "" && !loginRe.MatchString(pr.Login) {
		return nil, fmt.Errorf("login %q: letters, digits, . _ and -, at most 64", pr.Login)
	}
	var err error
	if d.MemoryMax, err = parseBytes(pr.Memory); err != nil {
		return nil, fmt.Errorf("memory: %w", err)
	}
	if d.CPUQuota, err = parsePercent(pr.CPU); err != nil {
		return nil, fmt.Errorf("cpu: %w", err)
	}

	d.Egress = pr.Network.Egress
	if d.Egress == "" {
		d.Egress = EgressAll
	}
	switch {
	case d.Egress == EgressAll, d.Egress == EgressNone, d.Egress == EgressAllowList:
	case strings.HasPrefix(d.Egress, egressVia):
		if _, ok := h.Exits[d.ExitName()]; !ok {
			return nil, fmt.Errorf("network.egress %q: no exit of that name in host.toml", d.Egress)
		}
	default:
		return nil, fmt.Errorf("network.egress %q: one of all, none, allow-list, via:<exit>", d.Egress)
	}
	if len(pr.Network.Allow) > 0 && d.Egress != EgressAllowList {
		// Not ignored silently: a list that does nothing reads exactly like a
		// list that does something.
		return nil, fmt.Errorf("network.allow is set but network.egress is %q; it only means something with allow-list", d.Egress)
	}
	for _, raw := range pr.Network.Allow {
		a, err := ParseAllow(raw)
		if err != nil {
			return nil, fmt.Errorf("network.allow: %w", err)
		}
		d.Allow = append(d.Allow, a)
	}
	if d.Egress == EgressAllowList && len(d.Allow) == 0 {
		// Reaches nothing, while reading like a list somebody keeps.
		return nil, fmt.Errorf(`network.egress is allow-list with nothing on network.allow; list what it may reach, or say egress = "none"`)
	}

	d.Ingress = pr.Network.Ingress
	if d.Ingress == "" {
		d.Ingress = IngressNone
		if h.Domain != "" {
			d.Ingress = IngressSubdomain
		}
	}
	switch d.Ingress {
	case IngressNone:
	case IngressSubdomain:
		if h.Domain == "" {
			return nil, errors.New("network.ingress is subdomain but host.toml has no domain")
		}
	default:
		return nil, fmt.Errorf("network.ingress %q: subdomain or none", d.Ingress)
	}
	return d, nil
}

var loginRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

func parseBytes(s string) (uint64, error) {
	if s == "" {
		return 0, nil
	}
	mult := uint64(1)
	num := strings.ToUpper(strings.TrimSpace(s))
	for suffix, m := range map[string]uint64{"K": 1 << 10, "M": 1 << 20, "G": 1 << 30, "T": 1 << 40} {
		if strings.HasSuffix(num, suffix) {
			num, mult = strings.TrimSuffix(num, suffix), m
			break
		}
	}
	n, err := strconv.ParseUint(num, 10, 64)
	if err != nil || n == 0 {
		return 0, fmt.Errorf("%q: a size like 512M or 8G", s)
	}
	if n*mult < 256<<20 {
		// Below this a panel cannot start a shell and an agent beside it; a
		// cap that small is a typo for G.
		return 0, fmt.Errorf("%q is less than 256M", s)
	}
	return n * mult, nil
}

func parsePercent(s string) (int, error) {
	if s == "" {
		return 0, nil
	}
	n, err := strconv.Atoi(strings.TrimSuffix(s, "%"))
	if err != nil || !strings.HasSuffix(s, "%") || n < 10 || n > 100000 {
		return 0, fmt.Errorf("%q: a share of one CPU like 200%% (two CPUs)", s)
	}
	return n, nil
}

// Allow is one entry of an egress allow-list.
//
// A name matches names; a prefix matches addresses. Both are needed and they
// do different jobs: a name entry says which host may be asked for, and
// whatever it resolves to must still be a public address unless a prefix entry
// also covers that address. So "git.internal" plus "10.0.0.0/8" is an internal
// git server, and "git.internal" alone is refused once it resolves to 10.x --
// which is the DNS-rebinding case, where a name on the list is pointed at the
// metadata service.
type Allow struct {
	Raw    string
	Host   string       // exact name, or the suffix of a wildcard
	Wild   bool         // *.example.com: subdomains, not example.com itself
	Prefix netip.Prefix // set for an address or prefix entry
	Port   int          // 0 is 80 and 443
}

// ParseAllow reads one entry: example.com, *.example.com, example.com:8443,
// 203.0.113.7, 10.0.0.0/8.
func ParseAllow(raw string) (Allow, error) {
	a := Allow{Raw: raw}
	s := strings.TrimSpace(strings.ToLower(raw))
	if s == "" {
		return a, errors.New("an empty entry")
	}
	if p, err := netip.ParsePrefix(s); err == nil {
		a.Prefix = p.Masked()
		return a, nil
	}
	if ip, err := netip.ParseAddr(s); err == nil {
		a.Prefix = netip.PrefixFrom(ip, ip.BitLen())
		return a, nil
	}
	if host, port, ok := strings.Cut(s, ":"); ok {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 {
			return a, fmt.Errorf("%q: bad port", raw)
		}
		s, a.Port = host, n
	}
	if strings.HasPrefix(s, "*.") {
		a.Wild, s = true, s[2:]
	}
	if !hostRe.MatchString(s) {
		return a, fmt.Errorf("%q is not a host name, address or prefix", raw)
	}
	a.Host = s
	return a, nil
}

var hostRe = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`)

// MatchName reports whether a requested host and port are on the list by name.
func (a Allow) MatchName(host string, port int) bool {
	if a.Host == "" {
		return false
	}
	if a.Port != 0 && a.Port != port || a.Port == 0 && port != 80 && port != 443 {
		return false
	}
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	if a.Wild {
		return strings.HasSuffix(host, "."+a.Host)
	}
	return host == a.Host
}

// MatchAddr reports whether an address is covered by a prefix entry.
func (a Allow) MatchAddr(ip netip.Addr) bool {
	return a.Prefix.IsValid() && a.Prefix.Contains(ip.Unmap())
}
