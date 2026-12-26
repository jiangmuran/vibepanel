package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"

	"github.com/jiangmuran/vibepanel/internal/hooks"
)

// The settings page's "Session messages" pair (docs/messages.md,
// "Installing"): Codex's MCP block and Claude Code's own channel denied.
// Owner routes, under RequireAuth like every other settings route; each
// write is backed up first and audited.

// messageToolsKey holds which of Claude's tools the panel denied, so that
// taking the setting back removes those and never a deny the person wrote.
const messageToolsKey = "messages.claude_denied_by_panel"

type messageToolsView struct {
	CodexMCP hooks.MCPStatus `json:"codexMcp"`
	// ClaudeDenied is which of the two Claude's settings deny now, by
	// whomever; ClaudeByPanel the ones the panel added.
	ClaudeDenied  []string `json:"claudeDenied"`
	ClaudeByPanel []string `json:"claudeByPanel"`
	ClaudePath    string   `json:"claudePath"`
	ClaudeError   string   `json:"claudeError,omitempty"`
}

// selfBinary is the path Codex should start for `vibepanel me mcp`. An
// upgrade renames a new binary over this one, after which /proc/self/exe
// reads "<path> (deleted)" -- and the path itself is the new binary.
func selfBinary() string {
	p, err := os.Executable()
	if err != nil {
		return "vibepanel"
	}
	return strings.TrimSuffix(p, " (deleted)")
}

func (s *Server) messageToolsView(r *http.Request) messageToolsView {
	v := messageToolsView{CodexMCP: hooks.InspectCodexMCP(selfBinary()), ClaudeDenied: []string{}, ClaudeByPanel: []string{}}
	if d, err := hooks.ClaudeOwnToolsDenied(); err != nil {
		v.ClaudeError = err.Error()
	} else if d != nil {
		v.ClaudeDenied = d
	}
	v.ClaudeByPanel = s.claudeDeniedByPanel(r)
	v.ClaudePath, _ = hooks.ClaudeSettingsPath()
	return v
}

func (s *Server) claudeDeniedByPanel(r *http.Request) []string {
	raw, _ := s.DB.GetSetting(r.Context(), messageToolsKey, "")
	var out []string
	if json.Unmarshal([]byte(raw), &out) != nil || out == nil {
		return []string{}
	}
	return out
}

func (s *Server) handleMessageToolsStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.messageToolsView(r))
}

// handleMessageTools turns one of the two on or off: {"item":
// "codex-mcp"|"claude-own-tools", "on": bool}.
func (s *Server) handleMessageTools(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Item string `json:"item"`
		On   bool   `json:"on"`
	}
	if !decode(w, r, &req) {
		return
	}
	u, _ := currentUserFrom(r)
	ctx := r.Context()
	var err error
	switch req.Item {
	case "codex-mcp":
		if req.On {
			if _, err = hooks.InstallCodexMCP(selfBinary()); err == nil {
				s.audit(ctx, "messages.codex_mcp_installed", u.Username, s.clientIP(r), selfBinary())
			}
		} else if _, err = hooks.UninstallCodexMCP(selfBinary()); err == nil {
			s.audit(ctx, "messages.codex_mcp_removed", u.Username, s.clientIP(r), "")
		}
	case "claude-own-tools":
		if req.On {
			var added []string
			if added, err = hooks.DenyClaudeOwnTools(); err == nil {
				all := append(s.claudeDeniedByPanel(r), added...)
				b, _ := json.Marshal(all)
				err = s.DB.SetSetting(ctx, messageToolsKey, string(b))
				s.audit(ctx, "messages.claude_tools_denied", u.Username, s.clientIP(r), strings.Join(added, ","))
			}
		} else {
			mine := s.claudeDeniedByPanel(r)
			if err = hooks.AllowClaudeOwnTools(mine); err == nil {
				err = s.DB.SetSetting(ctx, messageToolsKey, "[]")
				s.audit(ctx, "messages.claude_tools_allowed", u.Username, s.clientIP(r), strings.Join(mine, ","))
			}
		}
	default:
		writeErr(w, http.StatusBadRequest, "item is codex-mcp or claude-own-tools")
		return
	}
	if errors.Is(err, hooks.ErrForeign) {
		writeErr(w, http.StatusConflict, "config.toml already has an MCP server named vibepanel that the panel did not write")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, s.messageToolsView(r))
}
