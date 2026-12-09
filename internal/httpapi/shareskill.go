package httpapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"

	"github.com/jiangmuran/vibepanel/internal/shareskill"
)

// Optional agent skill/plugin management for one-prompt share page creation
// across Claude Code, Codex, Antigravity CLI (agy), and DeepSeek Harness (dsh).
//
// Registered strictly under /api/settings/share-skill behind RequireAuth:
// share tokens never reach these routes, and installing or removing never
// touches any agent file outside the panel's dedicated vibepanel-share folder.

func (s *Server) handleShareSkillStatus(w http.ResponseWriter, r *http.Request) {
	st, err := shareskill.Inspect()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handleShareSkillInstall(w http.ResponseWriter, r *http.Request) {
	agents, ok := parseShareSkillAgents(w, r)
	if !ok {
		return
	}
	st, err := shareskill.InstallMany(agents)
	if err != nil {
		writeShareSkillErr(w, err)
		return
	}
	if u, ok := currentUserFrom(r); ok {
		s.audit(r.Context(), "shareskill.installed", u.Username, s.clientIP(r), joinShareSkillAgents(agents))
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handleShareSkillUninstall(w http.ResponseWriter, r *http.Request) {
	agents, ok := parseShareSkillAgents(w, r)
	if !ok {
		return
	}
	st, err := shareskill.UninstallMany(agents)
	if err != nil {
		writeShareSkillErr(w, err)
		return
	}
	if u, ok := currentUserFrom(r); ok {
		s.audit(r.Context(), "shareskill.removed", u.Username, s.clientIP(r), joinShareSkillAgents(agents))
	}
	writeJSON(w, http.StatusOK, st)
}

// writeShareSkillErr answers a refusal to touch a directory the panel did not
// write as a conflict the person can act on, not as a server fault.
func writeShareSkillErr(w http.ResponseWriter, err error) {
	if errors.Is(err, shareskill.ErrForeign) {
		writeErr(w, http.StatusConflict, err.Error())
		return
	}
	writeErr(w, http.StatusInternalServerError, err.Error())
}

// parseShareSkillAgents reads target agents from either ?agent=... or a JSON
// body ({"agent":"..."} or {"agents":[...]}). Refuses empty or unrecognised
// names rather than guessing which home directory to write into.
func parseShareSkillAgents(w http.ResponseWriter, r *http.Request) ([]shareskill.Agent, bool) {
	var raw []string
	if q := strings.TrimSpace(r.URL.Query().Get("agent")); q != "" {
		raw = append(raw, q)
	}
	if r.Body != nil {
		var body struct {
			Agent  string   `json:"agent"`
			Agents []string `json:"agents"`
		}
		// Allow an empty body when ?agent= was already given on the query string.
		if !decodeOptionalJSON(w, r, &body) {
			return nil, false
		}
		if strings.TrimSpace(body.Agent) != "" {
			raw = append(raw, body.Agent)
		}
		raw = append(raw, body.Agents...)
	}
	if len(raw) == 0 {
		writeErr(w, http.StatusBadRequest, "agent is required; want "+validShareSkillAgentList())
		return nil, false
	}

	seen := map[shareskill.Agent]bool{}
	var out []shareskill.Agent
	add := func(a shareskill.Agent) {
		if !seen[a] {
			seen[a] = true
			out = append(out, a)
		}
	}
	for _, token := range raw {
		for _, part := range strings.Split(token, ",") {
			p := strings.ToLower(strings.TrimSpace(part))
			if p == "" {
				continue
			}
			if p == "all" {
				for _, a := range shareskill.Agents {
					add(a)
				}
				continue
			}
			a, ok := shareskill.ParseAgent(p)
			if !ok {
				writeErr(w, http.StatusBadRequest, "unknown agent "+p+"; want "+validShareSkillAgentList())
				return nil, false
			}
			add(a)
		}
	}
	if len(out) == 0 {
		writeErr(w, http.StatusBadRequest, "agent is required; want "+validShareSkillAgentList())
		return nil, false
	}
	return out, true
}

func decodeOptionalJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<16))
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return false
	}
	if len(strings.TrimSpace(string(b))) == 0 {
		return true
	}
	if mt, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mt != "application/json" {
		writeErr(w, http.StatusUnsupportedMediaType, "a body here is JSON, sent as Content-Type: application/json")
		return false
	}
	if err := decodeStrictJSON(b, dst); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return false
	}
	return true
}

func decodeStrictJSON(b []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return errors.New("invalid JSON body")
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return errors.New("invalid JSON body")
	}
	return nil
}

func validShareSkillAgentList() string {
	names := make([]string, len(shareskill.Agents))
	for i, a := range shareskill.Agents {
		names[i] = string(a)
	}
	return strings.Join(names, ", ")
}

func joinShareSkillAgents(agents []shareskill.Agent) string {
	names := make([]string, len(agents))
	for i, a := range agents {
		names[i] = string(a)
	}
	return strings.Join(names, ",")
}
