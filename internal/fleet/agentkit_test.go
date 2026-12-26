package fleet

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/jiangmuran/vibepanel/internal/agentkit"
)

// TestEveryAgentFileThePanelWritesIsInPanelWrites holds panelWrites to the
// one list of what the panel writes into an agent (internal/agentkit).
// It was a hand-kept copy, and a new integration that edits a file of an
// agent's is exactly the thing red line 11 says must never be shared by
// link: two panels writing one settings.json undo each other.
//
// The share skill is the exception and the reason is the mode list: a home
// file is shared only as read or seed (ModesFor[KindHome]). A skills
// directory shared read-only makes the instance's install fail with a
// permission error rather than write into another instance's tree, and a
// seeded one is the instance's own copy. Refusing .claude/skills would take
// away the example docs/fleet.md gives for what *should* be shared.
func TestEveryAgentFileThePanelWritesIsInPanelWrites(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", "")
	t.Setenv("XDG_CONFIG_HOME", "")
	for _, v := range []string{"PI_CODING_AGENT_DIR", "OMP_CODING_AGENT_DIR", "KIMI_CODE_HOME", "ZCODE_HOME"} {
		t.Setenv(v, "")
	}
	script := filepath.Join(t.TempDir(), "vibepanel-report.sh")
	if err := os.WriteFile(script, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	env := agentkit.Env{Script: script, Binary: "/opt/vp/vibepanel"}
	checked := 0
	for _, i := range agentkit.All() {
		for _, f := range i.Inspect(context.Background(), env).Files {
			rel, ok := agentkit.HomeRelative(f)
			if !ok {
				t.Errorf("%s writes %s, outside the home", i.ID(), f)
				continue
			}
			if i.Kind == agentkit.KindSkill {
				continue
			}
			checked++
			if err := checkHomeShareable(rel, Read); err == nil {
				t.Errorf("%s writes %s and fleet would share it by link; add it to panelWrites", i.ID(), rel)
			}
		}
	}
	if checked < 10 {
		t.Fatalf("only %d files checked: the integrations are not naming their files", checked)
	}
}
