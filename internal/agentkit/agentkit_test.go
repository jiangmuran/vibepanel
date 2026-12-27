package agentkit

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"unicode/utf8"
)

type mapStore map[string]string

func (m mapStore) Get(_ context.Context, k string) (string, error) { return m[k], nil }
func (m mapStore) Set(_ context.Context, k, v string) error        { m[k] = v; return nil }

// TestEveryIntegrationHasWords: a write into somebody's agent that the page
// cannot describe in both languages is the failure red line 10 names for
// plugins, and the same here.
func TestEveryIntegrationHasWords(t *testing.T) {
	seen := map[string]bool{}
	for _, i := range All() {
		if seen[i.ID()] {
			t.Errorf("%s is listed twice", i.ID())
		}
		seen[i.ID()] = true
		if _, ok := AgentByID(i.Agent); !ok {
			t.Errorf("%s: no such agent", i.ID())
		}
		if !slices.Contains(Kinds, i.Kind) {
			t.Errorf("%s: kind %q is not in Kinds", i.ID(), i.Kind)
		}
		w := i.Words
		if w.Title == "" || w.TitleZH == "" || w.What == "" || w.WhatZH == "" {
			t.Errorf("%s: words missing: %+v", i.ID(), w)
		}
		// The panel's prose budget (web/src/i18n.prose.test.ts): these are
		// drawn on the same page, so the same rule holds.
		for _, pair := range [][2]string{{w.Title, w.TitleZH}, {w.What, w.WhatZH}, {w.Cost, w.CostZH}} {
			if len(pair[0]) > 105 || utf8.RuneCountInString(pair[1]) > 38 {
				t.Errorf("%s: says more than the page's budget: %q / %q", i.ID(), pair[0], pair[1])
			}
		}
		if (w.Cost == "") != (w.CostZH == "") {
			t.Errorf("%s: a cost in one language only", i.ID())
		}
		if i.Inspect == nil {
			t.Errorf("%s: no Inspect", i.ID())
		}
		if (i.Apply == nil) != (i.Kind == KindTalk) {
			t.Errorf("%s: only talk follows another and has no switch", i.ID())
		}
		if i.Apply != nil && i.Preview == nil {
			t.Errorf("%s: writes without a preview of what it writes", i.ID())
		}
	}
	for _, a := range Agents {
		if len(For(a.ID)) == 0 {
			t.Errorf("agent %s has nothing", a.ID)
		}
	}
}

// TestEveryIntegrationGoesOnAndComesOff, against a throwaway home: off, on,
// off again, with the status saying so each time and nothing of the
// panel's left behind.
func TestEveryIntegrationGoesOnAndComesOff(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	for _, v := range []string{"PI_CODING_AGENT_DIR", "OMP_CODING_AGENT_DIR", "KIMI_CODE_HOME", "ZCODE_HOME"} {
		t.Setenv(v, "")
	}
	script := filepath.Join(t.TempDir(), "vibepanel-report.sh")
	if err := os.WriteFile(script, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	env := Env{Script: script, Binary: "/opt/vp/vibepanel", Store: mapStore{}}
	ctx := context.Background()
	for _, i := range All() {
		if i.Apply == nil {
			continue
		}
		t.Run(i.ID(), func(t *testing.T) {
			if st := i.Inspect(ctx, env); st.State != Off {
				t.Fatalf("before: %+v", st)
			}
			if i.Preview(ctx, env) == "" {
				t.Errorf("an empty preview")
			}
			st, err := Set(ctx, i, env, true)
			want := On
			if i.Agent == "codex" && i.Kind == KindState {
				want = Blocked // nobody has trusted them in Codex
			}
			if err != nil || st.State != want {
				t.Fatalf("on: %+v %v", st, err)
			}
			if len(st.Files) == 0 {
				t.Errorf("on, with no file named")
			}
			if i.OneWay {
				if _, err := Set(ctx, i, env, false); err != ErrNoSwitch {
					t.Errorf("a one-way integration was taken back: %v", err)
				}
				return
			}
			if st, err := Set(ctx, i, env, false); err != nil || st.State != Off {
				t.Fatalf("off: %+v %v", st, err)
			}
		})
	}
	// Talk follows state.
	talk, _ := Find("claude", KindTalk)
	if st := talk.Inspect(ctx, env); st.State != Follows {
		t.Errorf("talk: %+v", st)
	}
}

// TestAPartInstallIsStale: hooks for some events and not the others -- a
// build that added events since, or one edited out by hand -- is neither
// on nor off, and the page offers Update.
func TestAPartInstallIsStale(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	script := filepath.Join(t.TempDir(), "vibepanel-report.sh")
	if err := os.WriteFile(script, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	env := Env{Script: script, Store: mapStore{}}
	i, _ := Find("claude", KindState)
	if _, err := Set(context.Background(), i, env, true); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, ".claude", "settings.json")
	var doc map[string]any
	b, _ := os.ReadFile(path)
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	delete(doc["hooks"].(map[string]any), "Stop")
	b, _ = json.Marshal(doc)
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	if st := i.Inspect(context.Background(), env); st.State != Stale || st.Note == "" || st.NoteZH == "" {
		t.Fatalf("one event taken out: %+v", st)
	}
}

// TestSetNeverTakesBackAOneWayIntegration holds Set's own check, not the
// entry's: tune's Apply also refuses "off", and that second refusal hid
// the first from every other test.
func TestSetNeverTakesBackAOneWayIntegration(t *testing.T) {
	called := false
	i := Integration{
		Agent: "claude", Kind: KindTune, OneWay: true,
		Inspect: func(context.Context, Env) Status { return Status{State: On} },
		Apply:   func(context.Context, Env, bool) error { called = true; return nil },
	}
	if _, err := Set(context.Background(), i, Env{}, false); err != ErrNoSwitch || called {
		t.Fatalf("a one-way integration was taken back: err %v, applied %v", err, called)
	}
	if _, err := Set(context.Background(), i, Env{}, true); err != nil || !called {
		t.Fatalf("turning it on: err %v, applied %v", err, called)
	}
}
