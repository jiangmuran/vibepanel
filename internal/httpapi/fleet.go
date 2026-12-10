package httpapi

import (
	"github.com/jiangmuran/vibepanel/internal/fleet"
	"github.com/jiangmuran/vibepanel/internal/store"
)

// The panel's whole part in a fleet (docs/fleet.md): read the grants file the
// host wrote, start sessions with its environment, and show its sentences on
// the settings page. Nothing here can widen anything. The controls are the
// host's -- ACLs, the firewall, the proxies -- and they hold whatever this
// file says; a panel that ignored it would have sessions that fail to reach
// an account, not sessions that reach more.

// fleetGrants reads the grants file, or nil for a panel that is not part of a
// fleet. Read on every use rather than once: `vibepanel host apply` rewrites
// it, and the next session should start with what the host says now, not
// with what it said when this panel started.
func (s *Server) fleetGrants() (*fleet.Grants, error) {
	g, err := fleet.ReadGrants(s.Cfg.FleetGrants)
	if err != nil {
		s.Log.Warn("fleet grants unreadable; sessions start without the host's environment", "err", err)
		return nil, err
	}
	return g, nil
}

// launchEnv is every session's environment, in the order that decides it:
// the host's, then the launch profile's, then the panel's own (store.LaunchEnv
// owns the last two, and why the panel's are last). Every place that creates a
// tmux session calls this, so the host's layer cannot be in two of them and
// missing from the third -- the drift store.LaunchEnv's comment records.
func (s *Server) launchEnv(profile *store.LaunchProfile, panel []string) []string {
	return append(s.fleetEnv(), store.LaunchEnv(profile, panel)...)
}

// fleetEnv is the bottom layer of a session's environment: first, so that a
// launch profile (and the panel's own variables after it) override it. The
// host gives a default; a launch profile is how a person chooses otherwise.
func (s *Server) fleetEnv() []string {
	g, _ := s.fleetGrants()
	return g.EnvPairs()
}

// fleetInfo is what the settings page draws. Never the environment: it holds
// the instance's token, and the page is no place for a credential nobody
// needs to copy.
type fleetInfo struct {
	Instance string       `json:"instance"`
	Preset   string       `json:"preset"`
	Lines    []fleet.Line `json:"lines"`
	// Error is why the grants file could not be read. A file that is there
	// and unreadable -- malformed, newer than this panel, carrying a key it
	// refuses -- is a panel whose sessions start without the host's layer,
	// and it looked exactly like a panel outside a fleet: no section, no
	// word, sessions failing to reach an account for no visible reason.
	Error string `json:"error,omitempty"`
}

func (s *Server) fleetSettingsInfo() *fleetInfo {
	g, err := s.fleetGrants()
	if err != nil {
		return &fleetInfo{Lines: []fleet.Line{}, Error: err.Error()}
	}
	if g == nil {
		return nil
	}
	lines := g.Lines
	if lines == nil {
		lines = []fleet.Line{}
	}
	return &fleetInfo{Instance: g.Instance, Preset: g.Preset, Lines: lines}
}
