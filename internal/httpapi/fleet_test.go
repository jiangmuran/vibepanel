package httpapi

import (
	"io"
	"log/slog"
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
		"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:19090/a/team","VIBEPANEL_FLEET_INSTANCE":"alice"},
		"lines":[{"kind":"volume","name":"v","mode":"read","en":"Can read v.","zh":"可以读 v。"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	s := &Server{Cfg: config.Config{FleetGrants: grants}}
	profile := &store.LaunchProfile{Env: []store.LaunchEnvVar{{Name: "ANTHROPIC_BASE_URL", Value: "https://mine.example"}}}
	env := s.launchEnv(profile, []string{"VIBEPANEL_FLEET_INSTANCE=the-panels"})

	last := map[string]string{}
	for _, kv := range env {
		k, v, _ := strings.Cut(kv, "=")
		last[k] = v
	}
	if last["ANTHROPIC_BASE_URL"] != "https://mine.example" {
		t.Errorf("a launch profile does not override the host: %v", env)
	}
	if last["VIBEPANEL_FLEET_INSTANCE"] != "the-panels" {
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

// A grants file that is there and cannot be read is said on the settings
// page, with why; it used to look exactly like a panel outside a fleet.
func TestAnUnreadableGrantsFileIsSaid(t *testing.T) {
	for why, body := range map[string]string{
		"malformed":        `{"version":1,`,
		"newer":            `{"version":99,"instance":"alice"}`,
		"the panel's own":  `{"version":1,"instance":"alice","env":{"VIBEPANEL_TOKEN":"x"}}`,
		"not one variable": `{"version":1,"instance":"alice","env":{"A=B":"x"}}`,
	} {
		grants := filepath.Join(t.TempDir(), "alice.grants.json")
		if err := os.WriteFile(grants, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		s := &Server{Cfg: config.Config{FleetGrants: grants}, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
		info := s.fleetSettingsInfo()
		if info == nil || info.Error == "" {
			t.Errorf("%s: settings info %+v", why, info)
			continue
		}
		if !strings.Contains(info.Error, grants) {
			t.Errorf("%s: the error does not name the file: %s", why, info.Error)
		}
		if env := s.launchEnv(nil, nil); len(env) != 0 {
			t.Errorf("%s: sessions start with %v from a file that was refused", why, env)
		}
	}
}
