package fleet

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

func testHost(t *testing.T) *Host {
	t.Helper()
	// Never read: policyFor gives each account a key of its own.
	key := "/etc/vibepanel/secrets/team.key"
	h := &Host{
		Domain: "panel.example.com",
		Volumes: map[string]Volume{
			"monorepo": {Path: "/srv/v/monorepo", Team: Write},
			"datasets": {Path: "/srv/v/datasets"},
		},
		Accounts: map[string]Account{
			"team":  {Kind: "anthropic", KeyFile: key},
			"oa":    {Kind: "openai", KeyFile: key, Team: Private},
			"spare": {Kind: "anthropic", KeyFile: key},
		},
		Exits: map[string]Exit{"hk": {Mark: 256, Table: 100}},
		Home:  map[string]Mode{".gitconfig": Read, ".ssh/config": Seed},
	}
	h.applyDefaults()
	if err := h.Validate(); err != nil {
		t.Fatal(err)
	}
	return h
}

func resolve(t *testing.T, h *Host, src string) (*Desired, error) {
	t.Helper()
	pr, err := ParseProfile([]byte(src))
	if err != nil {
		return nil, err
	}
	return Resolve(h, "alice", pr)
}

func TestPresetsStartWherePromisedAndLinesOverride(t *testing.T) {
	h := testHost(t)

	d, err := resolve(t, h, ``)
	if err != nil {
		t.Fatal(err)
	}
	// Nothing said is isolated: private is the default for every line.
	for kind, m := range map[string]map[string]Mode{"accounts": d.Accounts, "volumes": d.Volumes, "home": d.Home} {
		for n, mode := range m {
			if mode != Private {
				t.Errorf("isolated by default, but %s %s is %s", kind, n, mode)
			}
		}
	}

	d, err = resolve(t, h, `preset = "team"`)
	if err != nil {
		t.Fatal(err)
	}
	if d.Volumes["monorepo"] != Write || d.Volumes["datasets"] != Read {
		t.Errorf("team takes each volume's team mode: %v", d.Volumes)
	}
	if d.Accounts["team"] != Use || d.Accounts["oa"] != Private {
		t.Errorf("team takes each account's team mode: %v", d.Accounts)
	}
	if d.Home[".gitconfig"] != Read || d.Home[".ssh/config"] != Seed {
		t.Errorf("team takes each home file's mode: %v", d.Home)
	}

	d, err = resolve(t, h, "preset = \"team\"\n[volumes]\nmonorepo = \"read\"\n[accounts]\noa = \"use\"\n")
	if err != nil {
		t.Fatal(err)
	}
	if d.Volumes["monorepo"] != Read || d.Accounts["oa"] != Use {
		t.Errorf("a line overrides its preset: %v %v", d.Volumes, d.Accounts)
	}

	d, err = resolve(t, h, `preset = "personal"`)
	if err != nil {
		t.Fatal(err)
	}
	if d.Volumes["datasets"] != Write || d.Accounts["oa"] != Use {
		t.Errorf("personal is everything: %v %v", d.Volumes, d.Accounts)
	}
}

func TestProfilesAreRefusedRatherThanHalfRead(t *testing.T) {
	h := testHost(t)
	cases := map[string]string{
		"a misspelt key":                      "[network]\negres = \"none\"\n",
		"a volume the host does not have":     "[volumes]\nscratch = \"read\"\n",
		"a mode the kind does not take":       "[volumes]\nmonorepo = \"use\"\n",
		"an account written to":               "[accounts]\nteam = \"write\"\n",
		"an allow list that would do nothing": "[network]\nallow = [\"github.com\"]\n",
		"an exit the host does not have":      "[network]\negress = \"via:sg\"\n",
		"an unknown egress":                   "[network]\negress = \"some\"\n",
		"an unknown preset":                   "preset = \"everyone\"\n",
		"a memory cap that is a typo for G":   "memory = \"8\"\n",
		"a cpu cap without its percent":       "cpu = \"4\"\n",
		"a malformed allow entry":             "[network]\negress = \"allow-list\"\nallow = [\"http://github.com\"]\n",
		"a login that is not a name":          "login = \"a b\"\n",
	}
	for why, src := range cases {
		if _, err := resolve(t, h, src); err == nil {
			t.Errorf("%s: accepted %q", why, src)
		}
	}
	noDomain := testHost(t)
	noDomain.Domain = ""
	pr, _ := ParseProfile([]byte("[network]\ningress = \"subdomain\"\n"))
	if _, err := Resolve(noDomain, "alice", pr); err == nil {
		t.Error("published at a subdomain of nothing")
	}
	if _, err := Resolve(h, "Alice", &Profile{}); err == nil {
		t.Error("an instance name that is not a Unix user name")
	}
}

func TestTheFilesThePanelWritesAreNeverShared(t *testing.T) {
	for _, rel := range []string{".claude", ".claude/settings.json", ".claude.json", ".codex/hooks.json",
		".kimi-code/config.toml", ".zcode/cli/config.json", ".claude/projects/x", ".local/share/vibepanel",
		".gemini", ".gemini/config", ".gemini/config/hooks.json",
		".pi/agent/extensions", ".omp/agent", ".omp/agent/extensions/vibepanel.ts",
		".config/opencode/plugin/vibepanel.js"} {
		if err := checkHomeShareable(rel, Read); err == nil {
			t.Errorf("%s may be shared", rel)
		}
	}
	for _, rel := range []string{".claude/CLAUDE.md", ".claude/skills", ".gitconfig", ".config/git/ignore",
		".pi/agent/extensions/someone-elses.ts"} {
		if err := checkHomeShareable(rel, Read); err != nil {
			t.Errorf("%s refused: %v", rel, err)
		}
	}
	for _, rel := range []string{".ssh", ".ssh/id_ed25519", "certs/server.key", "x.pem", ".gnupg/secring.gpg"} {
		if err := checkHomeShareable(rel, Read); err == nil {
			t.Errorf("the key %s may be linked into several homes", rel)
		}
	}
	if err := checkHomeShareable(".ssh/id_ed25519.pub", Read); err != nil {
		t.Errorf("a public key refused: %v", err)
	}
	if err := checkHomeShareable(".ssh/id_ed25519", Seed); err != nil {
		t.Errorf("seeding a key is a copy, not a share: %v", err)
	}
}

func TestHostFilesAreRefusedRatherThanHalfRead(t *testing.T) {
	cases := map[string]string{
		"a misspelt key":                "domian = \"x.com\"\n",
		"a volume at a relative path":   "[volumes.v]\npath = \"srv/v\"\n",
		"a volume at /":                 "[volumes.v]\npath = \"/\"\n",
		"a key over plain http":         "[accounts.a]\nkind = \"anthropic\"\nkey_file = \"/k\"\nbase_url = \"http://relay.example.com\"\n",
		"an unknown provider":           "[accounts.a]\nkind = \"gemini\"\nkey_file = \"/k\"\n",
		"an exit routed via main":       "[exits.e]\nmark = 1\ntable = 254\n",
		"two exits on one mark":         "[exits.a]\nmark = 1\ntable = 100\n[exits.b]\nmark = 1\ntable = 101\n",
		"a shared settings.json":        "[home]\n\".claude/settings.json\" = \"read\"\n",
		"a daemon port among instances": "broker_port = 19105\n",
	}
	for why, src := range cases {
		dir := t.TempDir()
		p := Paths{Etc: dir}
		if err := os.WriteFile(p.HostFile(), []byte(src), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := LoadHost(p); err == nil {
			t.Errorf("%s: accepted %q", why, src)
		}
	}
	p := Paths{Etc: t.TempDir()}
	if _, err := LoadHost(p); err != nil {
		t.Errorf("no host.toml is an empty host, not an error: %v", err)
	}
	if err := os.WriteFile(p.HostFile(), []byte("[accounts.local]\nkind = \"openai\"\nkey_file = \"/k\"\nbase_url = \"http://127.0.0.1:4000\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadHost(p); err != nil {
		t.Errorf("a gateway on loopback refused: %v", err)
	}
}

// TestEveryModeHasWords: a mode a person is never told about is the failure
// red line 10 names for plugins, and it is the same failure here.
func TestEveryModeHasWords(t *testing.T) {
	h := testHost(t)
	words := map[Kind]func(Mode) (string, string){
		KindAccount: func(m Mode) (string, string) { return accountWords("team", "anthropic", m) },
		KindVolume:  func(m Mode) (string, string) { return volumeWords("monorepo", m) },
		KindHome:    func(m Mode) (string, string) { return homeWords(".gitconfig", m) },
	}
	for kind, modes := range ModesFor {
		f, ok := words[kind]
		if !ok {
			t.Errorf("no words for the kind %s", kind)
			continue
		}
		for _, m := range modes {
			en, zh := f(m)
			if en == "" || zh == "" || strings.Contains(en+zh, "%!") {
				t.Errorf("%s %s: %q / %q", kind, m, en, zh)
			}
		}
	}
	for _, eg := range []string{EgressAll, EgressNone, EgressAllowList, "via:hk"} {
		for _, ai := range []bool{true, false} {
			en, zh := egressWords(eg, []Allow{{Raw: "github.com"}}, ai)
			if en == "" || zh == "" {
				t.Errorf("egress %s has no words", eg)
			}
		}
	}
	for _, in := range []string{IngressSubdomain, IngressNone} {
		if en, zh := ingressWords(in, "alice", h.Domain); en == "" || zh == "" {
			t.Errorf("ingress %s has no words", in)
		}
	}
}

func TestTheInstanceIsNotToldWhatItWasNotGiven(t *testing.T) {
	h := testHost(t)
	d, err := resolve(t, h, "[volumes]\nmonorepo = \"read\"\n")
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range Describe(d, h, false) {
		if l.Mode == string(Private) || strings.Contains(l.EN, "datasets") || strings.Contains(l.EN, "spare") {
			t.Errorf("the instance's page names something it was not given: %+v", l)
		}
	}
	all := Describe(d, h, true)
	found := false
	for _, l := range all {
		found = found || l.Name == "datasets"
	}
	if !found {
		t.Error("the operator's view leaves out the private lines")
	}
}

func TestTheFirewallMatchesOnlyWhatIsRestricted(t *testing.T) {
	rs := RenderNft([]NftInstance{
		{Name: "open", UID: 1001, Egress: EgressAll, Port: 19100},
		{Name: "shut", UID: 1002, Egress: EgressNone, Port: 19101},
		{Name: "listed", UID: 1003, Egress: EgressAllowList, Port: 19102},
		{Name: "routed", UID: 1004, Egress: "via:hk", Mark: 256, Port: 19103},
	}, 19100)
	for _, want := range []string{
		"meta skuid 1002 counter reject",
		"meta skuid 1003 counter reject",
		"meta skuid 1002 oifname \"lo\" meta l4proto { tcp, udp } ct original proto-dst { 53, 853 } counter reject",
		"meta skuid 1004 meta mark set 0x100",
		"oifname \"lo\" accept",
		"delete table inet vibepanel_fleet",
	} {
		if !strings.Contains(rs, want) {
			t.Errorf("ruleset lacks %q:\n%s", want, rs)
		}
	}
	if strings.Contains(rs, "skuid 1001 counter reject") || strings.Contains(rs, "skuid 1004 counter reject") ||
		strings.Contains(rs, "skuid 1001 meta l4proto") {
		t.Errorf("an instance with egress all or an exit has its egress closed:\n%s", rs)
	}
	// Loopback before the instance rules: the proxies and the instance's own
	// panel live there, and a reject above it is an instance with no AI.
	if strings.Index(rs, "oifname \"lo\" accept") > strings.Index(rs, "skuid 1002 counter reject") {
		t.Error("loopback is accepted after the instance rules")
	}
	// A resolver on loopback is refused before loopback is accepted, and
	// nothing accepts established traffic ahead of the instance rules: a
	// connection opened while egress was "all" must not outlive the change.
	if strings.Index(rs, "proto-dst { 53, 853 }") > strings.Index(rs, "oifname \"lo\" accept") {
		t.Error("the loopback resolver is refused after loopback is accepted")
	}
	if strings.Contains(rs, "established") {
		t.Errorf("established traffic is accepted ahead of the instance rules:\n%s", rs)
	}
}

// Both directions: "ct direction original" let the replies on a connection
// that came in carry data out of an instance whose egress is none.
func TestRestrictedEgressIsClosedInBothDirections(t *testing.T) {
	rs := RenderNft([]NftInstance{{Name: "shut", UID: 1002, Egress: EgressNone, Port: 19101}}, 19100)
	for _, l := range strings.Split(rs, "\n") {
		if strings.Contains(l, "egress none") && strings.Contains(l, "direction") {
			t.Errorf("egress none is closed in one direction only: %s", l)
		}
	}
}

// Every instance, whatever its egress, is refused the cloud's metadata
// service, and before loopback is accepted.
func TestNoInstanceReachesTheCloudMetadata(t *testing.T) {
	insts := []NftInstance{
		{Name: "open", UID: 1001, Egress: EgressAll, Port: 19100},
		{Name: "shut", UID: 1002, Egress: EgressNone, Port: 19101},
		{Name: "listed", UID: 1003, Egress: EgressAllowList, Port: 19102},
		{Name: "routed", UID: 1004, Egress: "via:hk", Mark: 256, Port: 19103},
	}
	rs := RenderNft(insts, 19100)
	accept := strings.Index(rs, "oifname \"lo\" accept")
	for _, in := range insts {
		for _, want := range []string{
			fmt.Sprintf("meta skuid %d ip daddr { 169.254.0.0/16, 100.100.100.200 } counter reject", in.UID),
			fmt.Sprintf("meta skuid %d ip6 daddr { fe80::/10, fd00:ec2::254 } counter reject", in.UID),
		} {
			i := strings.Index(rs, want)
			if i < 0 {
				t.Errorf("%s (egress %s) is not refused the metadata service: lacks %q", in.Name, in.Egress, want)
			} else if i > accept {
				t.Errorf("%s: the metadata rule comes after loopback is accepted", in.Name)
			}
		}
	}
}

// An instance reaches its own panel port and no other instance's: every
// instance's sessions connect from 127.0.0.1, which a published panel trusts
// for X-Forwarded-For. A user with no panel (removed, kept) reaches none.
func TestAnInstanceReachesOnlyItsOwnPanel(t *testing.T) {
	rs := RenderNft([]NftInstance{
		{Name: "alice", UID: 1001, Egress: EgressAll, Port: 19100},
		{Name: "bob", UID: 1002, Egress: EgressNone, Port: 19101},
		{Name: "gone", UID: 1003, Egress: EgressNone},
	}, 19100)
	accept := strings.Index(rs, "oifname \"lo\" accept")
	for _, want := range []string{
		"meta skuid 1001 oifname \"lo\" ct direction original tcp dport 19100-20099 tcp dport != 19100 counter reject with tcp reset",
		"meta skuid 1002 oifname \"lo\" ct direction original tcp dport 19100-20099 tcp dport != 19101 counter reject with tcp reset",
		"meta skuid 1003 oifname \"lo\" ct direction original tcp dport 19100-20099 counter reject with tcp reset",
	} {
		i := strings.Index(rs, want)
		if i < 0 {
			t.Errorf("ruleset lacks %q:\n%s", want, rs)
		} else if i > accept {
			t.Errorf("the panel-port rule comes after loopback is accepted: %s", want)
		}
	}
}

func TestTheTemplateKeepsTheSystemUnitsProperties(t *testing.T) {
	raw, err := os.ReadFile("../../deploy/vibepanel-system.service")
	if err != nil {
		t.Fatal(err)
	}
	tmpl := UnitTemplate("/usr/local/bin/vibepanel", "/var/lib/vibepanel/instances", "/etc/vibepanel")
	// Lines that name the account or its home are rewritten for an
	// instance; every other property the system unit argues for is kept.
	rewritten := map[string]bool{"User": true, "Environment": true, "ExecStart": true, "EnvironmentFile": true,
		"ExecStartPre": true, "WorkingDirectory": true, "Description": true, "Documentation": true, "After": true}
	sc := bufio.NewScanner(strings.NewReader(string(raw)))
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "[") {
			continue
		}
		key, _, _ := strings.Cut(line, "=")
		if rewritten[key] {
			continue
		}
		if !strings.Contains(tmpl, line+"\n") {
			t.Errorf("vibepanel@.service lacks %q from the system unit", line)
		}
	}
	// ProtectProc: the instance's token is on a tmux client's command line
	// for a moment at every session start, and other instances must not
	// see that process. It covers the panel only; --hide-procs is what
	// covers the tmux server and the sessions, which prepare starts.
	for _, want := range []string{"User=vp-%i", "ExecStartPre=-+/usr/local/bin/vibepanel service prepare --as vp-%i --hide-procs",
		"Environment=VIBEPANEL_SESSIONS_PREPARED=1", "KillMode=process", "ProtectProc=invisible"} {
		if !strings.Contains(tmpl, want+"\n") {
			t.Errorf("template lacks %q", want)
		}
	}
}

// The firewall fails closed: an instance does not start without the unit
// that loads it, and that unit loads it again after nftables flushes it.
func TestAnInstanceDoesNotStartWithoutItsFirewall(t *testing.T) {
	tmpl := UnitTemplate("/usr/local/bin/vibepanel", "/var/lib/vibepanel/instances", "/etc/vibepanel")
	if !strings.Contains(tmpl, "\nRequires="+FirewallUnitName+"\n") {
		t.Error("vibepanel@.service does not require the firewall: a failed firewall leaves instances starting open")
	}
	if !regexp.MustCompile(`\nAfter=[^\n]*\b` + regexp.QuoteMeta(FirewallUnitName)).MatchString(tmpl) {
		t.Error("vibepanel@.service is not ordered after the firewall")
	}
	fw := FirewallUnit("/usr/local/bin/vibepanel")
	for _, want := range []string{"PartOf=nftables.service", "ReloadPropagatedFrom=nftables.service",
		"After=nftables.service", "Type=oneshot", "RemainAfterExit=yes", "ExecStart=/usr/local/bin/vibepanel host firewall"} {
		if !strings.Contains(fw, want+"\n") && !strings.Contains(fw, want+" ") {
			t.Errorf("%s lacks %q", FirewallUnitName, want)
		}
	}
}

func TestSessionsAreHandedTheProxiesAndNotTheKey(t *testing.T) {
	h := testHost(t)
	d, err := resolve(t, h, "preset = \"team\"\n[network]\negress = \"allow-list\"\nallow = [\"github.com\"]\n")
	if err != nil {
		t.Fatal(err)
	}
	is := &InstanceState{Port: 19100, Token: "vpf_tok"}
	env := SessionEnv(d, h, is, Paths{Etc: "/etc/vibepanel"})
	if env["ANTHROPIC_BASE_URL"] != "http://127.0.0.1:19090/a/spare" && env["ANTHROPIC_BASE_URL"] != "http://127.0.0.1:19090/a/team" {
		t.Errorf("ANTHROPIC_BASE_URL = %q", env["ANTHROPIC_BASE_URL"])
	}
	if env["ANTHROPIC_AUTH_TOKEN"] != "vpf_tok" {
		t.Errorf("the session's token is %q", env["ANTHROPIC_AUTH_TOKEN"])
	}
	for k, v := range env {
		if strings.Contains(v, "sk-real") {
			t.Errorf("%s carries the key", k)
		}
	}
	if !strings.Contains(env["HTTPS_PROXY"], "alice:vpf_tok@127.0.0.1:19091") {
		t.Errorf("HTTPS_PROXY = %q", env["HTTPS_PROXY"])
	}
	if env["GIT_CONFIG_COUNT"] != "4" || env["GIT_CONFIG_KEY_0"] != "safe.directory" {
		t.Errorf("shared volumes are not safe.directory: %v", env)
	}
	if _, ok := env["OPENAI_BASE_URL"]; ok {
		t.Error("an account the team preset keeps private is in the environment")
	}
}

func TestGrantsAreOptionalAndVersioned(t *testing.T) {
	if g, err := ReadGrants(""); g != nil || err != nil {
		t.Error("no path is not a fleet")
	}
	if g, err := ReadGrants(filepath.Join(t.TempDir(), "nope")); g != nil || err != nil {
		t.Error("a missing file is not a fleet")
	}
	path := filepath.Join(t.TempDir(), "g.json")
	_ = os.WriteFile(path, []byte(`{"version": 99}`), 0o600)
	if _, err := ReadGrants(path); err == nil {
		t.Error("a grants file newer than the panel is drawn as though it were understood")
	}
	_ = os.WriteFile(path, []byte(`{"version": 1, "env": {"B": "2", "A": "1"}}`), 0o600)
	g, err := ReadGrants(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(g.EnvPairs(), " "); got != "A=1 B=2" {
		t.Errorf("EnvPairs = %q", got)
	}
}

func TestPortsAreKeptAndNeverShared(t *testing.T) {
	s := &State{Instances: map[string]*InstanceState{}}
	a := s.Ensure("a", 19100)
	b := s.Ensure("b", 19100)
	if a.Port == b.Port || a.Token == b.Token {
		t.Fatalf("two instances share a port or a token: %+v %+v", a, b)
	}
	delete(s.Instances, "a")
	c := s.Ensure("c", 19100)
	if c.Port != 19100 {
		t.Errorf("a freed port is not reused: %d", c.Port)
	}
	if s.Ensure("b", 19100).Port != b.Port {
		t.Error("an instance's port moved")
	}
}

// policyFor builds a policy without files.
func policyFor(h *Host, insts map[string]*Desired, tokens map[string]string, upstream string) *Policy {
	pol := &Policy{byToken: map[[32]byte]*Desired{}, accounts: map[string]brokerAccount{}}
	for name, d := range insts {
		pol.byToken[hashToken(tokens[name])] = d
	}
	u, _ := url.Parse(upstream)
	for n, a := range h.Accounts {
		pol.accounts[n] = brokerAccount{kind: a.Kind, upstream: u, k: &keyCell{key: "sk-" + n}}
	}
	return pol
}

func TestTheKeyProxySubstitutesTheKeyAndNothingElse(t *testing.T) {
	var got http.Header
	var gotPath string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got, gotPath = r.Header.Clone(), r.URL.Path
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":120,\"output_tokens\":1}}}\n\n")
		io.WriteString(w, "event: message_delta\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":40}}\n\n")
	}))
	defer up.Close()

	h := testHost(t)
	alice, _ := resolve(t, h, `preset = "team"`)
	bob, _ := Resolve(h, "bob", &Profile{})
	pol := policyFor(h, map[string]*Desired{"alice": alice, "bob": bob}, map[string]string{"alice": "tok-a", "bob": "tok-b"}, up.URL)
	b := &Broker{Usage: NewUsage(filepath.Join(t.TempDir(), "u.json"))}
	b.SetPolicy(pol)
	srv := httptest.NewServer(b)
	defer srv.Close()

	call := func(path, header, val string) int {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+path, strings.NewReader("{}"))
		if header != "" {
			req.Header.Set(header, val)
		}
		req.Header.Set("Cookie", "vp_session=whatever")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		return resp.StatusCode
	}
	if code := call("/a/team/v1/messages", "Authorization", "Bearer tok-a"); code != 200 {
		t.Fatalf("alice on her account: %d", code)
	}
	if got.Get("X-Api-Key") != "sk-team" || got.Get("Authorization") != "" || got.Get("Cookie") != "" {
		t.Errorf("upstream saw %v", got)
	}
	if gotPath != "/v1/messages" {
		t.Errorf("upstream path %q", gotPath)
	}
	if c := b.Usage.By["alice"]["team"]; c == nil || c.Input != 120 || c.Output != 40 || c.Requests != 1 {
		t.Errorf("usage %+v: the stream's output is cumulative, not summed", c)
	}
	if code := call("/a/oa/v1/chat", "Authorization", "Bearer tok-a"); code != http.StatusForbidden {
		t.Errorf("alice on an account the team keeps private: %d", code)
	}
	if code := call("/a/team/v1/messages", "X-Api-Key", "tok-b"); code != http.StatusForbidden {
		t.Errorf("bob (isolated) on the team account: %d", code)
	}
	if code := call("/a/team/v1/messages", "X-Api-Key", "sk-team"); code != http.StatusUnauthorized {
		t.Errorf("the key itself presented as a token: %d", code)
	}
	if code := call("/a/team/v1/messages", "", ""); code != http.StatusUnauthorized {
		t.Errorf("no token: %d", code)
	}
	if code := call("/a/nope/v1/messages", "X-Api-Key", "tok-a"); code != http.StatusForbidden {
		t.Errorf("an account that does not exist answers differently from one that is not yours: %d", code)
	}
}

// A key the daemon could not read when it loaded is read when it can be:
// setup's 0700 secrets directory, fixed by apply, was a 503 until somebody
// restarted the daemon by hand, and the 503s were counted nowhere.
func TestAKeyThatBecomesReadableIsUsed(t *testing.T) {
	var got string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { got = r.Header.Get("X-Api-Key") }))
	defer up.Close()
	h := testHost(t)
	alice, _ := resolve(t, h, `preset = "team"`)
	pol := policyFor(h, map[string]*Desired{"alice": alice}, map[string]string{"alice": "tok-a"}, up.URL)
	keyFile := filepath.Join(t.TempDir(), "team.key")
	cell := &keyCell{last: time.Now()}
	acct := pol.accounts["team"]
	acct.keyFile, acct.k = keyFile, cell
	pol.accounts["team"] = acct
	b := &Broker{Usage: NewUsage(filepath.Join(t.TempDir(), "u.json"))}
	b.SetPolicy(pol)
	srv := httptest.NewServer(b)
	defer srv.Close()
	call := func() int {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/a/team/v1/messages", strings.NewReader("{}"))
		req.Header.Set("X-Api-Key", "tok-a")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	if code := call(); code != http.StatusServiceUnavailable {
		t.Fatalf("no key: %d", code)
	}
	if c := b.Usage.By["alice"]["team"]; c == nil || c.Errors != 1 {
		t.Errorf("the 503 was not counted: %+v", c)
	}
	if err := os.WriteFile(keyFile, []byte("sk-late\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cell.mu.Lock()
	cell.last = time.Time{} // as if keyRetry had passed
	cell.mu.Unlock()
	if code := call(); code != 200 || got != "sk-late" {
		t.Errorf("a key that became readable was not used: %d, upstream saw %q", code, got)
	}
}

func TestTheAllowListDecidesByNameAndChecksTheAddress(t *testing.T) {
	h := testHost(t)
	d, err := resolve(t, h, "[network]\negress = \"allow-list\"\nallow = [\"github.com\", \"*.npmjs.org\", \"git.internal\", \"10.1.0.0/16\", \"api.example.com:8443\"]\n")
	if err != nil {
		t.Fatal(err)
	}
	dns := map[string][]netip.Addr{
		"github.com":         {netip.MustParseAddr("140.82.112.3")},
		"registry.npmjs.org": {netip.MustParseAddr("104.16.0.1")},
		"git.internal":       {netip.MustParseAddr("10.1.2.3")},
		"rebound.npmjs.org":  {netip.MustParseAddr("169.254.169.254")},
		"api.example.com":    {netip.MustParseAddr("93.184.216.34")},
	}
	e := &Egress{Resolve: func(_ context.Context, host string) ([]netip.Addr, error) {
		if a, ok := dns[host]; ok {
			return a, nil
		}
		return nil, &net.DNSError{Err: "no such host", Name: host}
	}}
	ctx := context.Background()
	ok := map[string]int{"github.com": 443, "registry.npmjs.org": 443, "git.internal": 443, "10.1.9.9": 22, "api.example.com": 8443}
	for host, port := range ok {
		if _, err := e.Check(ctx, d, host, port); err != nil {
			t.Errorf("%s:%d refused: %v", host, port, err)
		}
	}
	refused := map[string]int{
		"example.org":        443, // not on the list
		"npmjs.org":          443, // the wildcard is subdomains only
		"github.com.evil.io": 443,
		"rebound.npmjs.org":  443, // on the list by name, resolves to metadata
		"10.2.0.1":           443, // an address no prefix covers
		"169.254.169.254":    80,
		"github.com:22":      22,
		"api.example.com":    443, // listed with its port, asked on another
	}
	for host, port := range refused {
		host = strings.TrimSuffix(host, ":22")
		if addr, err := e.Check(ctx, d, host, port); err == nil {
			t.Errorf("%s:%d allowed (dial %s)", host, port, addr)
		}
	}
	// The two refusals an operator fixes differently are told apart: a name
	// to add, and a listed name whose address needs a prefix.
	if _, err := e.Check(ctx, d, "example.org", 443); !errors.Is(err, ErrNotAllowed) {
		t.Errorf("an unlisted name: %v", err)
	}
	if _, err := e.Check(ctx, d, "rebound.npmjs.org", 443); !errors.Is(err, ErrNotPublic) {
		t.Errorf("a listed name at a private address: %v", err)
	}
	e.refuse(httptest.NewRecorder(), d, "rebound.npmjs.org", fmt.Errorf("x %w", ErrNotPublic))
	e.refuse(httptest.NewRecorder(), d, "example.org", ErrNotAllowed)
	if e.Refused[d.Name]["rebound.npmjs.org "+RefusedNotPublic] != 1 || e.Refused[d.Name]["example.org"] != 1 {
		t.Errorf("the refusals are not recorded by reason: %v", e.Refused)
	}
	addr, _ := e.Check(ctx, d, "github.com", 443)
	if addr != "140.82.112.3:443" {
		t.Errorf("the checked address is not the one dialled: %s", addr)
	}
	open, _ := Resolve(h, "bob", &Profile{})
	if _, err := e.Check(ctx, open, "github.com", 443); err == nil {
		t.Error("an instance that is not allow-list is served by the proxy")
	}
}

// What a listed name resolves to stays the host's, also when the dial fails.
func TestAFailedDialDoesNotSayTheAddress(t *testing.T) {
	h := testHost(t)
	d, _ := resolve(t, h, "[network]\negress = \"allow-list\"\nallow = [\"allowed.test\"]\n")
	e := &Egress{
		Resolve: func(context.Context, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		},
		Dial: func(ctx context.Context, n, addr string) (net.Conn, error) {
			return nil, &net.OpError{Op: "dial", Net: "tcp", Addr: &net.TCPAddr{IP: net.ParseIP("93.184.216.34"), Port: 443}, Err: errors.New("connection refused")}
		},
	}
	e.SetPolicy(policyFor(h, map[string]*Desired{"alice": d}, map[string]string{"alice": "tok-a"}, "https://x"))
	srv := httptest.NewServer(e)
	defer srv.Close()
	auth := "Basic " + base64.StdEncoding.EncodeToString([]byte("alice:tok-a"))
	for _, method := range []string{http.MethodConnect, http.MethodGet} {
		c, err := net.Dial("tcp", srv.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		if method == http.MethodConnect {
			fmt.Fprintf(c, "CONNECT allowed.test:443 HTTP/1.1\r\nHost: allowed.test:443\r\nProxy-Authorization: %s\r\n\r\n", auth)
		} else {
			fmt.Fprintf(c, "GET http://allowed.test/ HTTP/1.1\r\nHost: allowed.test\r\nProxy-Authorization: %s\r\nConnection: close\r\n\r\n", auth)
		}
		resp, err := http.ReadResponse(bufio.NewReader(c), nil)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		c.Close()
		if resp.StatusCode != http.StatusBadGateway || strings.Contains(string(body), "93.184") {
			t.Errorf("%s: %d %q", method, resp.StatusCode, body)
		}
	}
}

func TestTheEgressProxyTunnelsOnlyForItsInstance(t *testing.T) {
	h := testHost(t)
	d, _ := resolve(t, h, "[network]\negress = \"allow-list\"\nallow = [\"allowed.test\"]\n")
	other, _ := Resolve(h, "bob", &Profile{Network: Network{Egress: EgressAllowList, Allow: []string{"allowed.test"}}})
	upstream, _ := net.Listen("tcp", "127.0.0.1:0")
	defer upstream.Close()
	go func() {
		for {
			c, err := upstream.Accept()
			if err != nil {
				return
			}
			go func() { io.Copy(c, c); c.Close() }()
		}
	}()
	e := &Egress{
		Resolve: func(context.Context, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		},
		Dial: func(ctx context.Context, n, addr string) (net.Conn, error) {
			return net.Dial("tcp", upstream.Addr().String())
		},
	}
	e.SetPolicy(policyFor(h, map[string]*Desired{"alice": d, "bob": other}, map[string]string{"alice": "tok-a", "bob": "tok-b"}, "https://x"))
	srv := httptest.NewServer(e)
	defer srv.Close()

	connect := func(target, user, pass string) (string, net.Conn) {
		c, err := net.Dial("tcp", srv.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		auth := ""
		if user != "" {
			auth = "Proxy-Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+pass)) + "\r\n"
		}
		io.WriteString(c, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\n"+auth+"\r\n")
		line, _ := bufio.NewReader(c).ReadString('\n')
		return line, c
	}
	line, c := connect("allowed.test:443", "alice", "tok-a")
	if !strings.Contains(line, "200") {
		t.Fatalf("alice to an allowed host: %q", line)
	}
	io.WriteString(c, "ping")
	buf := make([]byte, 4)
	io.ReadFull(c, buf)
	if string(buf) != "ping" {
		t.Errorf("the tunnel carried %q", buf)
	}
	c.Close()
	for _, tc := range []struct{ target, user, pass, want string }{
		{"elsewhere.test:443", "alice", "tok-a", "403"},
		{"allowed.test:443", "alice", "tok-b", "407"}, // bob's token under alice's name
		{"allowed.test:443", "", "", "407"},
	} {
		line, c := connect(tc.target, tc.user, tc.pass)
		c.Close()
		if !strings.Contains(line, tc.want) {
			t.Errorf("%+v: %q", tc, line)
		}
	}
	if e.Refused["alice"]["elsewhere.test"] != 1 {
		t.Errorf("the refusal is not counted for the operator: %v", e.Refused)
	}
}

func TestHelpersStayInsideTheHome(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	target := filepath.Join(t.TempDir(), "base")
	if err := Link(target, filepath.Join(home, "volumes", "v")); err != nil {
		t.Fatal(err)
	}
	if err := Link(target, filepath.Join(home, "volumes", "v")); err != nil {
		t.Errorf("a second link to the same target is not success: %v", err)
	}
	if err := Link(target, "/etc/passwd-x"); err == nil {
		t.Error("linked outside the home")
	}
	if err := Link(target, filepath.Join(home, "volumes", "..", "..", "x")); err == nil {
		t.Error("linked outside the home through ..")
	}
	_ = os.WriteFile(filepath.Join(home, ".gitconfig"), []byte("mine"), 0o600)
	if err := Link(target, filepath.Join(home, ".gitconfig")); err == nil {
		t.Error("a file of the instance's own was replaced by a link")
	}
	if err := Unlink("/other", filepath.Join(home, "volumes", "v")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(home, "volumes", "v")); err != nil {
		t.Error("unlink removed a link to somewhere else")
	}
	if err := Unlink(target, filepath.Join(home, "volumes", "v")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(home, "volumes", "v")); err == nil {
		t.Error("unlink left our link")
	}

	src := t.TempDir()
	_ = os.MkdirAll(filepath.Join(src, "skills", "a"), 0o755)
	_ = os.WriteFile(filepath.Join(src, "skills", "a", "SKILL.md"), []byte("host"), 0o644)
	tarball, err := tarTree(filepath.Join(src, "skills"), ".claude/skills")
	if err != nil {
		t.Fatal(err)
	}
	_ = os.MkdirAll(filepath.Join(home, ".claude", "skills", "a"), 0o755)
	_ = os.WriteFile(filepath.Join(home, ".claude", "skills", "a", "SKILL.md"), []byte("theirs"), 0o644)
	if err := SeedHome(home, strings.NewReader(string(tarball))); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(filepath.Join(home, ".claude", "skills", "a", "SKILL.md")); string(raw) != "theirs" {
		t.Errorf("a seed overwrote the instance's own copy: %q", raw)
	}
	if err := SeedHome("/tmp", strings.NewReader(string(tarball))); err == nil {
		t.Error("seeded somewhere that is not the home")
	}
}

func TestUsageSurvivesARestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "u.json")
	u := NewUsage(path)
	u.record("alice", "team", 200, 10, 5)
	if err := u.Save(path); err != nil {
		t.Fatal(err)
	}
	v := NewUsage(path)
	if c := v.By["alice"]["team"]; c == nil || c.Input != 10 {
		t.Errorf("reloaded %+v", v.By)
	}
	raw, _ := json.Marshal(v)
	if strings.Contains(string(raw), "sk-") {
		t.Error("usage carries a key")
	}
}
