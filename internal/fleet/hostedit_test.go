package fleet

import (
	"strings"
	"testing"
)

const commentedHost = `# What this machine offers. Every line is the owner's.
# domain = "panel.example.com"

# [volumes.monorepo]
# path = "/srv/x"
`

func TestHostEditsKeepTheFileAndMeanWhatTheySay(t *testing.T) {
	raw := []byte(commentedHost)
	raw = SetDomain(raw, "panel.example.org")
	raw = AddTable(raw, "volumes", "mono", [][2]string{{"path", "/srv/mono"}, {"team", "write"}})
	raw = AddTable(raw, "accounts", "claude", [][2]string{{"kind", "anthropic"}, {"key_file", "/etc/vibepanel/secrets/claude.key"}, {"base_url", ""}})
	raw = AddHome(raw, ".gitconfig", Read)
	raw = AddHome(raw, ".claude/CLAUDE.md", Seed)
	// A domain set again replaces the line rather than adding a second key.
	raw = SetDomain(raw, "panel.example.net")

	h, err := ParseHost(raw)
	if err != nil {
		t.Fatalf("the edited file does not parse: %v\n%s", err, raw)
	}
	if h.Domain != "panel.example.net" || h.Volumes["mono"].Path != "/srv/mono" || h.Volumes["mono"].Team != Write ||
		h.Accounts["claude"].KeyFile != "/etc/vibepanel/secrets/claude.key" ||
		h.Home[".gitconfig"] != Read || h.Home[".claude/CLAUDE.md"] != Seed {
		t.Errorf("the edits do not say what was asked: %+v", h)
	}
	if !strings.Contains(string(raw), "# What this machine offers. Every line is the owner's.") ||
		!strings.Contains(string(raw), `# path = "/srv/x"`) {
		t.Errorf("a comment was lost:\n%s", raw)
	}
	if strings.Count(string(raw), "[home]") != 1 {
		t.Errorf("[home] twice:\n%s", raw)
	}
	if strings.Contains(string(raw), "base_url") {
		t.Error("an empty value was written")
	}
}

func TestADomainIsPutWhereATopLevelKeyBelongs(t *testing.T) {
	// The only domain line is inside a table, where it is not the host's;
	// the host's goes above the first table.
	raw := []byte("[volumes.a]\npath = \"/srv/a\"\n")
	h, err := ParseHost(SetDomain(raw, "x.example.com"))
	if err != nil || h.Domain != "x.example.com" || h.Volumes["a"].Path != "/srv/a" {
		t.Errorf("%v %+v", err, h)
	}
	if _, err := ParseHost(SetDomain(nil, "not a domain")); err == nil {
		t.Error("a bad domain parses")
	}
}

func TestTOMLStringSurvivesAwkwardPaths(t *testing.T) {
	for _, p := range []string{`/srv/a "quoted" dir`, `/srv/back\slash`, "/srv/tab\there", "/srv/中文"} {
		raw := AddTable(nil, "volumes", "v", [][2]string{{"path", p}})
		h, err := ParseHost(raw)
		if err != nil || h.Volumes["v"].Path != p {
			t.Errorf("%q came back as %v %+v", p, err, h)
		}
	}
}

func TestAVolumeIsNeverTheSystemsOrTooWide(t *testing.T) {
	for _, p := range []string{"/etc", "/etc/nginx", "/usr/local", "/home", "/srv", "/var/lib", "/proc/1",
		"/var/lib/vibepanel/instances/alice/work", "/etc/vibepanel/home/x"} {
		if _, err := ParseHost(AddTable(nil, "volumes", "v", [][2]string{{"path", p}})); err == nil {
			t.Errorf("%s accepted as a volume: apply would close it to every other user and walk it as root", p)
		}
	}
	for _, p := range []string{"/srv/mono", "/home/dev/work/repo", "/data/sets", "/var/lib/repos"} {
		if _, err := ParseHost(AddTable(nil, "volumes", "v", [][2]string{{"path", p}})); err != nil {
			t.Errorf("%s refused: %v", p, err)
		}
	}
}
