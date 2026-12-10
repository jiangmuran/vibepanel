package main

import (
	"bufio"
	"errors"
	"strings"
	"testing"

	"github.com/jiangmuran/vibepanel/internal/fleet"
)

func scripted(answers ...string) (*asker, *strings.Builder) {
	out := &strings.Builder{}
	return &asker{in: bufio.NewReader(strings.NewReader(strings.Join(answers, "\n") + "\n")), out: out, l: "en"}, out
}

// A wrong answer is said to be wrong, at the question it was given to, and
// the question is asked again. The first version re-printed a choice without
// a word, and checked a sign-in name only at the next question, which then
// refused every memory size with the login's error until input ran out.
func TestSetupRefusesAnAnswerWhereItIsGiven(t *testing.T) {
	h, err := fleet.ParseHost([]byte(hostTemplate))
	if err != nil {
		t.Fatal(err)
	}
	a, out := scripted(
		"Bad Name", "alice", // name: refused, then taken
		"x", "1", // preset: not a choice, then team
		"Bad Login", "alice", // login: refused here, not at memory
		"1",            // internet: all
		"lots", "512M", // memory: refused, then taken
		"alice", "bob", "3", "", "3", "", // a second panel: alice is taken now
		"", // no more
	)
	sp := &setupPlan{profiles: map[string]string{}}
	if err := setupInstances(a, fleet.Paths{}, h, nil, sp); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	said := out.String()
	for _, want := range []string{
		"a-z, 0-9 and -",                  // the bad name
		"a number from 1 to 3",            // the bad choice
		`login "Bad Login"`,               // at the login question
		`memory: "lots"`,                  // at the memory question
		"there is a panel with that name", // alice again
	} {
		if !strings.Contains(said, want) {
			t.Errorf("not said: %q\n%s", want, said)
		}
	}
	if strings.Count(said, `login "Bad Login"`) != 1 {
		t.Errorf("the login's error was repeated at a later question:\n%s", said)
	}
	if len(sp.order) != 2 || !strings.Contains(sp.profiles["alice"], `memory = "512M"`) ||
		!strings.Contains(sp.profiles["bob"], `preset = "personal"`) || !strings.Contains(sp.profiles["bob"], `egress = "none"`) {
		t.Errorf("profiles: %v %v", sp.order, sp.profiles)
	}
}

// Input that ends part way is an answer to nothing, and setup stops before
// writing anything rather than taking the defaults for the rest.
func TestSetupStopsWhenTheAnswersEnd(t *testing.T) {
	h, _ := fleet.ParseHost([]byte(hostTemplate))
	a, _ := scripted("alice", "1")
	err := setupInstances(a, fleet.Paths{}, h, nil, &setupPlan{profiles: map[string]string{}})
	if !errors.Is(err, errSetupEOF) {
		t.Errorf("ended input gave %v", err)
	}
}

// A shared directory is checked against host.toml's rules when its path is
// typed: /etc was accepted, and would have been closed to every service.
func TestSetupRefusesASystemDirectoryAtOnce(t *testing.T) {
	raw := []byte(hostTemplate)
	h, _ := fleet.ParseHost(raw)
	a, out := scripted("/etc", "/", "")
	sp := &setupPlan{raw: raw}
	if err := setupVolumes(a, h, func([]byte) error { return nil }, sp); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "the system's") || !strings.Contains(out.String(), "cannot be /") {
		t.Errorf("not refused at the path:\n%s", out)
	}
	if strings.Contains(out.String(), "Its name") {
		t.Errorf("asked for a name for a path it was about to refuse:\n%s", out)
	}
}

// A home file added by a later setup reaches the panels already there, and
// the summary says so, panel by panel, before anything is written.
func TestSetupSaysWhatExistingPanelsGain(t *testing.T) {
	before, err := fleet.ParseHost([]byte(hostTemplate))
	if err != nil {
		t.Fatal(err)
	}
	after, err := fleet.ParseHost(fleet.AddHome([]byte(hostTemplate), ".gitconfig", fleet.Read))
	if err != nil {
		t.Fatal(err)
	}
	p := fleet.Paths{Etc: t.TempDir()}
	if err := fleet.WriteAtomic(p.ProfileFile("alice"), []byte("preset = \"team\"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := fleet.WriteAtomic(p.ProfileFile("carol"), []byte("preset = \"isolated\"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	sp := &setupPlan{profiles: map[string]string{"dave": "preset = \"team\"\n"}, order: []string{"dave"}}
	got := strings.Join(panelChanges("en", p, before, after, []string{"alice", "carol"}, sp), "\n")
	if !strings.Contains(got, "the panel alice gets:") || !strings.Contains(got, ".gitconfig") {
		t.Errorf("alice's new file is not said:\n%s", got)
	}
	if strings.Contains(got, "carol") {
		t.Errorf("carol, isolated, gains nothing and is named:\n%s", got)
	}
	if !strings.Contains(got, "the new panel dave gets:") {
		t.Errorf("what the new panel gets is not said:\n%s", got)
	}
	// And the other way: what a panel had and will not have is said too.
	lost := strings.Join(panelChanges("en", p, after, before, []string{"alice"}, &setupPlan{}), "\n")
	if !strings.Contains(lost, "the panel alice loses:") || !strings.Contains(lost, ".gitconfig") {
		t.Errorf("alice's lost file is not said:\n%s", lost)
	}
	zh := strings.Join(panelChanges("zh", p, before, after, []string{"alice"}, &setupPlan{}), "\n")
	if !strings.Contains(zh, "已有面板 alice 将获得") {
		t.Errorf("not said in Chinese:\n%s", zh)
	}
}

// A profile's commented lines name this host's own resources.
func TestANewProfileNamesThisHostsResources(t *testing.T) {
	raw := fleet.AddTable([]byte(hostTemplate), "accounts", "claude", [][2]string{{"kind", "anthropic"}, {"key_file", "/etc/vibepanel/secrets/claude.key"}})
	h, err := fleet.ParseHost(raw)
	if err != nil {
		t.Fatal(err)
	}
	text := profileText(h, "alice", "isolated", "", "", "", "", "")
	if !strings.Contains(text, "# claude = \"use\"") || strings.Contains(text, "anthropic-team") {
		t.Errorf("the profile's comments:\n%s", text)
	}
}

// "Its AI accounts still work" is said of a panel that has one.
func TestEgressNoneOnlyPromisesAIWhenThereIsSome(t *testing.T) {
	h, _ := fleet.ParseHost([]byte(hostTemplate))
	a, out := scripted("alice", "2", "alice", "3", "", "")
	sp := &setupPlan{profiles: map[string]string{}}
	if err := setupInstances(a, fleet.Paths{}, h, nil, sp); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if strings.Contains(out.String(), "still work") || !strings.Contains(out.String(), "no AI either") {
		t.Errorf("an isolated panel with no account was promised AI:\n%s", out)
	}
	raw := fleet.AddTable([]byte(hostTemplate), "accounts", "claude", [][2]string{{"kind", "anthropic"}, {"key_file", "/etc/vibepanel/secrets/claude.key"}})
	h2, err := fleet.ParseHost(raw)
	if err != nil {
		t.Fatal(err)
	}
	a, out = scripted("bob", "1", "bob", "3", "", "")
	if err := setupInstances(a, fleet.Paths{}, h2, nil, &setupPlan{profiles: map[string]string{}}); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if !strings.Contains(out.String(), "still work") {
		t.Errorf("a team panel with an account was not told its AI works:\n%s", out)
	}
	// An account on the host is not one the panel has: isolated gets none.
	a, out = scripted("carol", "2", "carol", "3", "", "")
	if err := setupInstances(a, fleet.Paths{}, h2, nil, &setupPlan{profiles: map[string]string{}}); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if strings.Contains(out.String(), "still work") {
		t.Errorf("an isolated panel on a host with an account was promised AI:\n%s", out)
	}
}
