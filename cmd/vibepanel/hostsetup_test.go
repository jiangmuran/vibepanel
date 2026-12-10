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
