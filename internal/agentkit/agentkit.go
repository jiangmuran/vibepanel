// Package agentkit is the one list of what the panel writes into a coding
// agent's own configuration (docs/agents.md).
//
// Every such write -- the state hooks, the pi/omp extension, the opencode
// plugin, Codex's MCP block, the share skill, Claude Code's tuned settings,
// Claude Code's own cross-session tools denied -- is an Integration here,
// with the same five things: which agent, what it is for in both
// languages, which files it touches, what it would write, and a status in
// one vocabulary. The settings page, the Agents page, `vibepanel agents`
// and `vibepanel doctor` read this list and nothing else, so a sixth kind
// of write is one entry, not a sixth section with its own words for
// "installed".
//
// The writes themselves stay where they were (internal/hooks,
// internal/shareskill): each knows its own file format and has been
// measured against its agent. What this package adds is the contract
// around them, and the tests that hold every entry to it:
// TestEveryIntegrationHasWords, and internal/fleet's check that every file
// listed here is one fleet will not share by link (red line 11).
package agentkit

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// Kind is what an integration is for. The order is the order a card lists
// them in: the thing every other one depends on first.
type Kind string

const (
	// KindState reports the session's state from the agent's own hooks.
	KindState Kind = "state"
	// KindTalk is the panel's answer to those hooks reaching the model:
	// who the session is, new messages, a message handed over at a turn's
	// end. It writes nothing of its own; it is on when KindState is.
	KindTalk Kind = "talk"
	// KindMCP registers `vibepanel me mcp` with the agent.
	KindMCP Kind = "mcp"
	// KindSkill installs the share skill or plugin.
	KindSkill Kind = "skill"
	// KindTune sets keys in the agent's settings.
	KindTune Kind = "tune"
	// KindDeny turns off one of the agent's own features.
	KindDeny Kind = "deny"
)

// Kinds in card order.
var Kinds = []Kind{KindState, KindTalk, KindMCP, KindSkill, KindTune, KindDeny}

// State is an integration's status, in the one vocabulary every surface
// draws: each has a shape on the page, so none is told by colour alone.
type State string

const (
	// On: what the panel would write is there.
	On State = "on"
	// Off: nothing of the panel's is there.
	Off State = "off"
	// Stale: the panel's is there and is not what this build writes (an
	// older script path, another binary, events added since).
	Stale State = "stale"
	// Foreign: something the panel did not write is where it would write,
	// and it refuses to touch it.
	Foreign State = "foreign"
	// Blocked: written, and the agent will not run it until a person does
	// something in the agent (Codex's /hooks trust).
	Blocked State = "blocked"
	// Follows: no file of its own; on exactly when another is.
	Follows State = "follows"
	// Broken: the file could not be read.
	Broken State = "broken"
)

// Words are one sentence each, both languages. What is what it does, Cost
// is what it costs when there is a cost worth a person's decision, Needs a
// thing the person must do outside the panel.
type Words struct {
	Title, TitleZH string
	What, WhatZH   string
	Cost, CostZH   string
}

// Status is what Inspect found.
type Status struct {
	State State `json:"state"`
	// Files are the absolute paths the integration writes or would write.
	Files []string `json:"files"`
	// Note is one line about this state that the state word does not
	// already say: which events are missing, whose entry is in the way.
	// Both languages, like Words.
	Note   string `json:"note,omitempty"`
	NoteZH string `json:"noteZh,omitempty"`
	// Error is why the file could not be read.
	Error string `json:"error,omitempty"`
}

// Env is what an integration needs from the panel: where its reporter
// script is, which binary to name, and a small store for what the panel
// itself added (so taking it back removes only that).
type Env struct {
	Script string
	Binary string
	Store  Store
}

// Store keeps a value per key across restarts: the settings table.
type Store interface {
	Get(ctx context.Context, key string) (string, error)
	Set(ctx context.Context, key, value string) error
}

// Integration is one thing the panel can write into one agent.
type Integration struct {
	Agent string
	Kind  Kind
	Words Words
	// Inspect reads the files; it never writes.
	Inspect func(ctx context.Context, env Env) Status
	// Apply writes (on) or takes out (off) the panel's part. Nil means the
	// integration has no switch of its own (KindTalk follows KindState).
	Apply func(ctx context.Context, env Env, on bool) error
	// OneWay is an integration that can be applied and not taken back:
	// Claude's tuned keys replace values, and the old ones are in the
	// backup, not in anything the panel could restore by itself.
	OneWay bool
	// Preview is what Apply(on) would put there, exactly, for the page's
	// review before a write.
	Preview func(ctx context.Context, env Env) string
}

// ID is "<agent>/<kind>", the route and audit name.
func (i Integration) ID() string { return i.Agent + "/" + string(i.Kind) }

// Agent is one coding agent the panel knows.
type Agent struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	// Bins are the commands that mean it is on this machine.
	Bins []string `json:"-"`
	// Home is the directory under $HOME it keeps its configuration in,
	// which also means it is on this machine.
	Home string `json:"-"`
}

// Agents in the order the page lists them.
var Agents = []Agent{
	{ID: "claude", Name: "Claude Code", Bins: []string{"claude"}, Home: ".claude"},
	{ID: "codex", Name: "Codex", Bins: []string{"codex"}, Home: ".codex"},
	{ID: "pi", Name: "pi", Bins: []string{"pi"}, Home: ".pi"},
	{ID: "omp", Name: "omp", Bins: []string{"omp"}, Home: ".omp"},
	{ID: "opencode", Name: "opencode", Bins: []string{"opencode"}, Home: ".config/opencode"},
	{ID: "agy", Name: "Antigravity CLI (agy)", Bins: []string{"agy"}, Home: ".gemini"},
	{ID: "kimi", Name: "Kimi Code", Bins: []string{"kimi"}, Home: ".kimi-code"},
	{ID: "zcode", Name: "zcode", Bins: []string{"zcode"}, Home: ".zcode"},
	{ID: "dsh", Name: "DeepSeek Harness (dsh)", Bins: []string{"dsh"}, Home: ".dsh"},
}

// AgentByID finds one.
func AgentByID(id string) (Agent, bool) {
	for _, a := range Agents {
		if a.ID == id {
			return a, true
		}
	}
	return Agent{}, false
}

// Detected is whether the agent is on this machine: its command on PATH or
// its configuration directory in the home.
func (a Agent) Detected() bool {
	for _, b := range a.Bins {
		if _, err := exec.LookPath(b); err == nil {
			return true
		}
	}
	if home, err := os.UserHomeDir(); err == nil && a.Home != "" {
		if _, err := os.Stat(filepath.Join(home, a.Home)); err == nil {
			return true
		}
	}
	return false
}

// For lists one agent's integrations in Kinds order.
func For(agent string) []Integration {
	var out []Integration
	for _, k := range Kinds {
		for _, i := range All() {
			if i.Agent == agent && i.Kind == k {
				out = append(out, i)
			}
		}
	}
	return out
}

// Find is one integration by agent and kind.
func Find(agent string, kind Kind) (Integration, bool) {
	for _, i := range All() {
		if i.Agent == agent && i.Kind == kind {
			return i, true
		}
	}
	return Integration{}, false
}

// ErrNoSwitch is an Apply on an integration that has none, or an off on a
// one-way one.
var ErrNoSwitch = errors.New("agentkit: this integration has no switch for that")

// Set applies one, through the checks every caller would otherwise repeat.
func Set(ctx context.Context, i Integration, env Env, on bool) (Status, error) {
	if i.Apply == nil || (!on && i.OneWay) {
		return i.Inspect(ctx, env), ErrNoSwitch
	}
	if err := i.Apply(ctx, env, on); err != nil {
		return i.Inspect(ctx, env), err
	}
	return i.Inspect(ctx, env), nil
}

// HomeRelative is a path under $HOME as "~/…"-less relative path, for the
// fleet check; ok is false for a path outside the home.
func HomeRelative(path string) (string, bool) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", false
	}
	rel, err := filepath.Rel(home, path)
	if err != nil || rel == "." || strings.HasPrefix(rel, "..") {
		return "", false
	}
	return rel, true
}
