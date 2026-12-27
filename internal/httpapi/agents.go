package httpapi

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/jiangmuran/vibepanel/internal/agentkit"
	"github.com/jiangmuran/vibepanel/internal/hooks"
	"github.com/jiangmuran/vibepanel/internal/store"
)

// The Agents page's routes (docs/agents.md): one list of what the panel
// writes into every coding agent, read from internal/agentkit, with one
// switch per entry. The page used to be four settings sections with four
// shapes of status and four words for "installed"; each new feature that
// needed something in an agent's home was going to add a fifth.
//
// Behind the owner's session, like every other route that edits a file in
// somebody's home. What this adds that the files cannot say is the last
// column: how many of the agent's running sessions have actually reported
// through a hook, because a file that says "installed" is not a hook that
// runs (red line 3's silent drift).

func (s *Server) registerAgentRoutes(r chi.Router) {
	r.Get("/settings/agents", s.handleAgents)
	r.Get("/settings/agents/{agent}/{kind}", s.handleAgentPreview)
	r.Post("/settings/agents/{agent}/{kind}", s.handleAgentSet)
}

type settingsStore struct{ db *store.DB }

func (s settingsStore) Get(ctx context.Context, k string) (string, error) {
	return s.db.GetSetting(ctx, k, "")
}
func (s settingsStore) Set(ctx context.Context, k, v string) error { return s.db.SetSetting(ctx, k, v) }

func (s *Server) agentEnv() (agentkit.Env, error) {
	script, err := s.scriptPath()
	if err != nil {
		return agentkit.Env{}, err
	}
	return agentkit.Env{Script: script, Binary: selfBinary(), Store: settingsStore{s.DB}}, nil
}

// agentItem is one integration on the page. Both languages travel, and the
// page picks, as the tuned keys always have.
type agentItem struct {
	Kind    agentkit.Kind  `json:"kind"`
	Title   string         `json:"title"`
	TitleZH string         `json:"titleZh"`
	What    string         `json:"what"`
	WhatZH  string         `json:"whatZh"`
	Cost    string         `json:"cost,omitempty"`
	CostZH  string         `json:"costZh,omitempty"`
	State   agentkit.State `json:"state"`
	Files   []string       `json:"files"`
	Note    string         `json:"note,omitempty"`
	NoteZH  string         `json:"noteZh,omitempty"`
	Error   string         `json:"error,omitempty"`
	// Switch is false for one that follows another; OneWay for one that
	// can be turned on and not back off.
	Switch bool `json:"switch"`
	OneWay bool `json:"oneWay"`
}

type agentView struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Detected bool   `json:"detected"`
	// Sessions running this agent now, and how many of them a hook has
	// reported for. The only proof the state integration works.
	Sessions  int         `json:"sessions"`
	Reporting int         `json:"reporting"`
	Items     []agentItem `json:"items"`
}

type agentsResponse struct {
	// Script is the reporter every hook runs, Binary the one an MCP block
	// names: the two paths a stale entry is stale against.
	Script string `json:"script"`
	Binary string `json:"binary"`
	// Home is the directory the paths are under, so the page can write
	// them as ~/… the way a person reads them.
	Home   string      `json:"home"`
	Agents []agentView `json:"agents"`
}

// agentOfSession is which agent a session runs, from what the panel
// launched or what tmux sees, "" when it is none the list knows.
func agentOfSession(row store.Session) string {
	if a := echoAgentOf(row); a != "" {
		return a
	}
	names := []string{row.Command}
	if strings.HasPrefix(row.LaunchProfileID, "builtin:") {
		names = append(names, strings.TrimPrefix(row.LaunchProfileID, "builtin:"))
	}
	if len(row.LaunchCommand) > 0 {
		names = append(names, filepath.Base(row.LaunchCommand[0]))
	}
	for _, a := range agentkit.Agents {
		for _, n := range names {
			if slices.Contains(a.Bins, n) {
				return a.ID
			}
		}
	}
	return ""
}

func (s *Server) agentView(ctx context.Context, env agentkit.Env, a agentkit.Agent, rows []store.Session) agentView {
	v := agentView{ID: a.ID, Name: a.Name, Detected: a.Detected(), Items: []agentItem{}}
	for _, row := range rows {
		if row.Exited || agentOfSession(row) != a.ID {
			continue
		}
		v.Sessions++
		if s.Detector != nil && !s.Detector.LastHook(row.ID).IsZero() {
			v.Reporting++
		}
	}
	for _, i := range agentkit.For(a.ID) {
		st := i.Inspect(ctx, env)
		if st.Files == nil {
			// A list the page maps over; null there is a blank page.
			st.Files = []string{}
		}
		v.Items = append(v.Items, agentItem{
			Kind: i.Kind, Title: i.Words.Title, TitleZH: i.Words.TitleZH,
			What: i.Words.What, WhatZH: i.Words.WhatZH, Cost: i.Words.Cost, CostZH: i.Words.CostZH,
			State: st.State, Files: st.Files, Note: st.Note, NoteZH: st.NoteZH, Error: st.Error,
			Switch: i.Apply != nil, OneWay: i.OneWay,
		})
	}
	return v
}

func (s *Server) agentsResponse(ctx context.Context, env agentkit.Env) agentsResponse {
	rows, _ := s.DB.ListSessions(ctx)
	home, _ := os.UserHomeDir()
	out := agentsResponse{Script: env.Script, Binary: env.Binary, Home: home, Agents: []agentView{}}
	for _, a := range agentkit.Agents {
		out.Agents = append(out.Agents, s.agentView(ctx, env, a, rows))
	}
	return out
}

func (s *Server) handleAgents(w http.ResponseWriter, r *http.Request) {
	env, err := s.agentEnv()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, s.agentsResponse(r.Context(), env))
}

func (s *Server) integrationOf(w http.ResponseWriter, r *http.Request) (agentkit.Integration, bool) {
	i, ok := agentkit.Find(chi.URLParam(r, "agent"), agentkit.Kind(chi.URLParam(r, "kind")))
	if !ok {
		writeErr(w, http.StatusNotFound, "no such integration")
	}
	return i, ok
}

// handleAgentPreview is what turning it on would write, exactly, and where.
func (s *Server) handleAgentPreview(w http.ResponseWriter, r *http.Request) {
	i, ok := s.integrationOf(w, r)
	if !ok {
		return
	}
	env, err := s.agentEnv()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	text := ""
	if i.Preview != nil {
		text = i.Preview(r.Context(), env)
	}
	writeJSON(w, http.StatusOK, map[string]any{"text": text, "files": i.Inspect(r.Context(), env).Files})
}

func (s *Server) handleAgentSet(w http.ResponseWriter, r *http.Request) {
	i, ok := s.integrationOf(w, r)
	if !ok {
		return
	}
	var req struct {
		On bool `json:"on"`
	}
	if !decode(w, r, &req) {
		return
	}
	env, err := s.agentEnv()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	ctx := r.Context()
	if _, err := agentkit.Set(ctx, i, env, req.On); err != nil {
		code := http.StatusInternalServerError
		switch {
		case errors.Is(err, agentkit.ErrNoSwitch):
			code = http.StatusConflict
		case errors.Is(err, hooks.ErrForeign):
			// Somebody's own entry where the panel's would go: refused,
			// never merged, and the page says whose it is.
			code = http.StatusConflict
		}
		writeErr(w, code, err.Error())
		return
	}
	if i.Kind == agentkit.KindState {
		// The snapshot's "states are being guessed" notice reads a cached
		// answer; without this it says to install hooks for a TTL after.
		s.forgetHookStatus()
		s.notifyState()
	}
	if u, ok := currentUserFrom(r); ok {
		if req.On {
			s.audit(ctx, "agents.integration_on", u.Username, s.clientIP(r), i.ID())
		} else {
			s.audit(ctx, "agents.integration_off", u.Username, s.clientIP(r), i.ID())
		}
	}
	rows, _ := s.DB.ListSessions(ctx)
	a, _ := agentkit.AgentByID(i.Agent)
	writeJSON(w, http.StatusOK, s.agentView(ctx, env, a, rows))
}
