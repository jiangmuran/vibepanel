package fleet

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// State is what the host decided once and must keep deciding the same way:
// each instance's port and token. Kept apart from the profiles because those
// are the operator's to edit and copy between machines, and a port or a token
// copied with them would collide or leak.
type State struct {
	Instances map[string]*InstanceState `json:"instances"`
}

// InstanceState is one instance's assignments.
type InstanceState struct {
	Port int `json:"port"`
	// Token names the instance to the host daemon: the key proxy reads it
	// from the agent's API-key header, the egress proxy from
	// Proxy-Authorization. It reaches nothing else -- no route of the panel
	// knows it -- and it is in the instance's own grants file, which only
	// that instance's user can read.
	Token string `json:"token"`
	// AccountMade records that the first panel account was created, so a
	// later apply does not try again and report a failure that is not one.
	AccountMade bool `json:"accountMade,omitempty"`
	// Shared is every path apply has given this instance access to, with the
	// link in its home that goes with it. A path a profile can still name is
	// taken back by its line; this is for the ones it cannot -- a volume or a
	// home file removed from host.toml -- which would otherwise stay shared
	// by an ACL nothing describes.
	Shared map[string]string `json:"shared,omitempty"`
}

// LoadState reads state.json; missing is empty.
func LoadState(p Paths) (*State, error) {
	s := &State{Instances: map[string]*InstanceState{}}
	raw, err := os.ReadFile(p.StateFile())
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(raw, s); err != nil {
		return nil, fmt.Errorf("%s: %w", p.StateFile(), err)
	}
	if s.Instances == nil {
		s.Instances = map[string]*InstanceState{}
	}
	return s, nil
}

// Marshal is the bytes Save writes; apply compares them to decide whether the
// state changed at all.
func (s *State) Marshal() []byte {
	raw, _ := json.MarshalIndent(s, "", "  ")
	return append(raw, '\n')
}

// Ensure gives an instance a port and a token if it has none.
func (s *State) Ensure(name string, base int) *InstanceState {
	if is, ok := s.Instances[name]; ok {
		if is.Token == "" {
			is.Token = NewToken() // removed earlier and declared again
		}
		return is
	}
	used := map[int]bool{}
	for _, is := range s.Instances {
		used[is.Port] = true
	}
	port := base
	for used[port] {
		port++
	}
	is := &InstanceState{Port: port, Token: NewToken()}
	s.Instances[name] = is
	return is
}

// Names lists the instances the state knows, sorted.
func (s *State) Names() []string { return sortedKeys(s.Instances) }

// NewToken is a fresh instance token. The prefix is so that one found in a
// log or a paste says what it is.
func NewToken() string {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		panic(err) // crypto/rand does not fail on Linux; if it does, nothing here is safe
	}
	return "vpf_" + hex.EncodeToString(b)
}

// WriteAtomic writes a file by rename, so a reader never sees half of one.
func WriteAtomic(path string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// Grants is the file an instance's panel reads: what it was given, as words,
// and the environment its sessions start with.
//
// It is how the panel learns about the fleet at all, and it is one-way on
// purpose. A route the host could be asked through would be a door into the
// one process on the machine that is not any instance's; a file that the host
// writes and the instance reads is not a door.
type Grants struct {
	Version  int               `json:"version"`
	Instance string            `json:"instance"`
	Preset   string            `json:"preset"`
	Env      map[string]string `json:"env"`
	Lines    []Line            `json:"lines"`
}

// GrantsVersion is bumped when a field changes meaning. A panel newer than its
// host reads an older file; one older than its host refuses a newer one
// rather than drawing a page that is missing what was added.
const GrantsVersion = 1

// ReadGrants reads an instance's grants file. Missing is (nil, nil): a panel
// that is not part of a fleet, which is almost every panel.
func ReadGrants(path string) (*Grants, error) {
	if path == "" {
		return nil, nil
	}
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	// Bounded: it is read at every session start, and a file of any size
	// is a panel that stops starting sessions while it reads it.
	raw, err := io.ReadAll(io.LimitReader(f, maxGrantsSize+1))
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if len(raw) > maxGrantsSize {
		return nil, fmt.Errorf("%s is larger than %d bytes", path, maxGrantsSize)
	}
	g := &Grants{}
	if err := json.Unmarshal(raw, g); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if g.Version > GrantsVersion {
		return nil, fmt.Errorf("%s is version %d; this panel reads up to %d -- upgrade the panel", path, g.Version, GrantsVersion)
	}
	for k := range g.Env {
		if err := checkGrantsEnvKey(k); err != nil {
			return nil, fmt.Errorf("%s: %w", path, err)
		}
	}
	return g, nil
}

const maxGrantsSize = 1 << 20

var envKeyRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// checkGrantsEnvKey refuses what the host has no business setting in a
// session (red line 6: what arrives from outside the panel is checked).
//
// A key with "=" or a newline in it is not one variable: tmux -e splits at
// the first "=", so "A=B" as a key is A set to whatever followed. And
// VIBEPANEL_* is the panel's own: its token, its session and project ids,
// its hooks' address. The host's layer is the bottom one and the panel's
// variables are set after it, but a name the panel does not set today is one
// it may tomorrow, and a grants file that already sets it would then decide
// it for every session. VIBEPANEL_FLEET_* is the host's to say.
func checkGrantsEnvKey(k string) error {
	if !envKeyRe.MatchString(k) {
		return fmt.Errorf("env key %q is not a variable name", k)
	}
	if strings.HasPrefix(k, "VIBEPANEL_") && !strings.HasPrefix(k, "VIBEPANEL_FLEET_") {
		return fmt.Errorf("env key %s is the panel's own; a host may set VIBEPANEL_FLEET_* and nothing else under VIBEPANEL_", k)
	}
	return nil
}

// EnvPairs is the environment as KEY=value, sorted so that two reads of an
// unchanged file give a session the same environment in the same order.
func (g *Grants) EnvPairs() []string {
	if g == nil {
		return nil
	}
	out := make([]string, 0, len(g.Env))
	for _, k := range sortedKeys(g.Env) {
		out = append(out, k+"="+g.Env[k])
	}
	return out
}

// SessionEnv is what an instance's sessions start with.
//
// It is the base layer under a launch profile, not over it: the host gives a
// default, and a launch profile is how a person chooses otherwise -- their own
// key for one project, say. Nothing here is a control; the controls are the
// firewall and the proxies, which hold whatever the environment says.
func SessionEnv(d *Desired, h *Host, is *InstanceState, p Paths) map[string]string {
	// The grants file's path as well, so that `vibepanel session new` typed
	// in one of these sessions starts its session with the same layer.
	env := map[string]string{"VIBEPANEL_FLEET_INSTANCE": d.Name, "VIBEPANEL_FLEET_GRANTS": p.GrantsFile(d.Name)}
	broker := "http://127.0.0.1:" + strconv.Itoa(h.BrokerPort)
	// One account per protocol becomes the default, the first by name; the
	// others are reached by a launch profile naming /a/<account>, which the
	// account's line on the settings page spells out.
	var anthropic, openai string
	for _, n := range sortedKeys(d.Accounts) {
		if d.Accounts[n] != Use {
			continue
		}
		switch h.Accounts[n].Kind {
		case "anthropic":
			if anthropic == "" {
				anthropic = n
			}
		case "openai":
			if openai == "" {
				openai = n
			}
		}
	}
	if anthropic != "" {
		env["ANTHROPIC_BASE_URL"] = broker + "/a/" + anthropic
		// AUTH_TOKEN rather than API_KEY: Claude Code asks interactively
		// whether to trust an ANTHROPIC_API_KEY it has not seen before, and
		// a question in every new session is a question nobody reads.
		env["ANTHROPIC_AUTH_TOKEN"] = is.Token
	}
	if openai != "" {
		env["OPENAI_BASE_URL"] = broker + "/a/" + openai + "/v1"
		env["OPENAI_API_KEY"] = is.Token
	}
	if d.Egress == EgressAllowList {
		proxy := fmt.Sprintf("http://%s:%s@127.0.0.1:%d", d.Name, is.Token, h.ProxyPort)
		for _, k := range []string{"HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "ALL_PROXY"} {
			env[k] = proxy
		}
		for _, k := range []string{"NO_PROXY", "no_proxy"} {
			env[k] = "localhost,127.0.0.1,::1"
		}
	}
	// A shared repository belongs to whichever instance cloned it, and git
	// refuses to work in a repository another user owns ("dubious ownership").
	// safe.directory is read from the command-line scope, which is what
	// GIT_CONFIG_COUNT is, so this reaches every git in every session without
	// touching anybody's .gitconfig.
	//
	// What it gives up is exactly what that refusal protects: a repository's
	// .git/config can name a program (core.fsmonitor, a hook) that runs as
	// whoever runs git in it. Between instances sharing a volume that is not a
	// new hole -- whoever can write the volume can already put a Makefile in
	// front of everybody who reads it -- and the volume's line on the settings
	// page says so in those words rather than leaving it to be discovered.
	// "path/*" needs git 2.46; older git trusts the volume's top directory
	// only, which is where a monorepo volume keeps its repository.
	var shared []string
	for _, n := range sortedKeys(d.Volumes) {
		if d.Volumes[n] != Private {
			p := h.Volumes[n].Path
			shared = append(shared, p, p+"/*")
		}
	}
	if len(shared) > 0 {
		env["GIT_CONFIG_COUNT"] = strconv.Itoa(len(shared))
		for i, p := range shared {
			env["GIT_CONFIG_KEY_"+strconv.Itoa(i)] = "safe.directory"
			env["GIT_CONFIG_VALUE_"+strconv.Itoa(i)] = p
		}
	}
	return env
}

// PanelEnv is the instance unit's environment file: how its panel listens and
// what it calls itself.
func PanelEnv(d *Desired, h *Host, is *InstanceState, p Paths) string {
	lines := []string{
		"# Written by `vibepanel host apply`; edit the profile, not this file.",
		"VIBEPANEL_ADDR=127.0.0.1:" + strconv.Itoa(is.Port),
		"VIBEPANEL_FLEET_GRANTS=" + p.GrantsFile(d.Name),
	}
	if d.Ingress == IngressSubdomain {
		lines = append(lines,
			"VIBEPANEL_DOMAIN="+d.Name+"."+h.Domain,
			// The proxy in front terminates TLS on 443 and forwards over
			// loopback; without these the panel names a port nobody browses
			// to, and refuses the forwarded writes as cross-origin.
			"VIBEPANEL_PUBLIC_PORT=443",
			"VIBEPANEL_TRUSTED_PROXIES=127.0.0.1/32,::1/128",
		)
	}
	if NoResolver(d.Egress) {
		// `service prepare` reads this from the unit's environment and
		// masks ResolverPaths where the sessions run.
		lines = append(lines, "VIBEPANEL_FLEET_NO_RESOLVER=1")
	}
	if d.Egress == EgressAllowList {
		// The panel's own outbound requests that honour HTTPS_PROXY -- the
		// update check -- go through the same proxy its sessions do, or
		// nowhere. A share page's sources do not: pagesources.go dials the
		// address it checked itself and never through a proxy (red line 8),
		// so under allow-list they fail, and docs/fleet.md says so.
		proxy := fmt.Sprintf("http://%s:%s@127.0.0.1:%d", d.Name, is.Token, h.ProxyPort)
		lines = append(lines, "HTTPS_PROXY="+proxy, "HTTP_PROXY="+proxy, "NO_PROXY=localhost,127.0.0.1,::1")
	}
	sort.Strings(lines[1:])
	return joinLines(lines)
}

func joinLines(lines []string) string {
	out := ""
	for _, l := range lines {
		out += l + "\n"
	}
	return out
}
