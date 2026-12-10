package httpapi

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jiangmuran/vibepanel/internal/config"
	"github.com/jiangmuran/vibepanel/internal/store"
)

// The host's layer is the bottom of a session's environment: a launch
// profile overrides it, and the panel's own variables override both. tmux
// takes the last -e for a name (store.LaunchEnv), so the order is the rule.
func TestTheHostsEnvironmentIsTheBottomLayer(t *testing.T) {
	grants := filepath.Join(t.TempDir(), "alice.grants.json")
	if err := os.WriteFile(grants, []byte(`{"version":1,"instance":"alice","preset":"team",
		"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:19090/a/team","VIBEPANEL_TOKEN":"from-the-host"},
		"lines":[{"kind":"volume","name":"v","mode":"read","en":"Can read v.","zh":"可以读 v。"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	s := &Server{Cfg: config.Config{FleetGrants: grants}}
	profile := &store.LaunchProfile{Env: []store.LaunchEnvVar{{Name: "ANTHROPIC_BASE_URL", Value: "https://mine.example"}}}
	env := s.launchEnv(profile, []string{"VIBEPANEL_TOKEN=the-panels"})

	last := map[string]string{}
	for _, kv := range env {
		k, v, _ := strings.Cut(kv, "=")
		last[k] = v
	}
	if last["ANTHROPIC_BASE_URL"] != "https://mine.example" {
		t.Errorf("a launch profile does not override the host: %v", env)
	}
	if last["VIBEPANEL_TOKEN"] != "the-panels" {
		t.Errorf("the host displaced the panel's own variable: %v", env)
	}
	if !strings.HasPrefix(env[0], "ANTHROPIC_BASE_URL=http://127.0.0.1:19090") {
		t.Errorf("the host's layer is not first: %v", env)
	}

	info := s.fleetSettingsInfo()
	if info == nil || info.Instance != "alice" || len(info.Lines) != 1 {
		t.Fatalf("settings info %+v", info)
	}

	// Not part of a fleet: nothing added, nothing shown.
	plain := &Server{Cfg: config.Config{FleetGrants: filepath.Join(t.TempDir(), "none")}}
	if got := plain.launchEnv(nil, []string{"A=1"}); len(got) != 1 {
		t.Errorf("a panel outside a fleet added %v", got)
	}
	if plain.fleetSettingsInfo() != nil {
		t.Error("a panel outside a fleet shows a fleet section")
	}
}
