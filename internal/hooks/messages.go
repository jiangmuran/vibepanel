package hooks

import (
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
)

// What the settings page installs for session messages (docs/messages.md,
// "Installing"). The hooks already tell an agent who it is and that a
// message arrived (httpapi/hooktalk.go); these are the two things a hook
// cannot do:
//
//   - Codex's sandbox has no network, so `vibepanel me msg` cannot reach
//     the panel from inside it, and its MCP servers run outside it. The
//     block below is the one measured to work: env_vars passes the
//     session's three variables through, and default_tools_approval_mode
//     lets an exec run call the tools at all. Outside a session the server
//     lists no tools (cmd/vibepanel, meTools.toolList), so every other
//     Codex run is unaffected.
//   - Claude Code has its own channel to every Claude session on the
//     machine, ListAgents and SendMessage, which no project rule reaches.
//     Denied in its settings, the two tools are gone from its list.

// ErrForeign is a configuration the panel did not write in the place it
// would write its own: refused rather than merged into or replaced.
var ErrForeign = errors.New("hooks: a setting the panel did not write is already there")

const (
	codexMCPBegin = "# vibepanel: messages begin (the panel's settings page writes and removes this block)"
	codexMCPEnd   = "# vibepanel: messages end"
)

// CodexMCPBlock is what InstallCodexMCP appends to config.toml.
func CodexMCPBlock(bin string) string {
	return codexMCPBegin + "\n" +
		"[mcp_servers.vibepanel]\n" +
		"command = " + strconv.Quote(bin) + "\n" +
		`args = ["me", "mcp"]` + "\n" +
		`env_vars = ["VIBEPANEL_SESSION_ID", "VIBEPANEL_TOKEN", "VIBEPANEL_URL"]` + "\n" +
		`default_tools_approval_mode = "approve"` + "\n" +
		codexMCPEnd + "\n"
}

// MCPStatus is what the settings page shows for one of these.
type MCPStatus struct {
	Installed bool `json:"installed"`
	// Stale is our block naming a binary other than this one: an upgrade
	// that moved it, or another panel's.
	Stale bool `json:"stale"`
	// Foreign is a vibepanel MCP server somebody else configured.
	Foreign bool   `json:"foreign"`
	Path    string `json:"path"`
}

// codexMCPSpan finds our block as a [start, end) line range.
func codexMCPSpan(lines []string) (int, int, bool) {
	for i, l := range lines {
		if strings.TrimSpace(l) != codexMCPBegin {
			continue
		}
		for j := i + 1; j < len(lines); j++ {
			if strings.TrimSpace(lines[j]) == codexMCPEnd {
				return i, j + 1, true
			}
		}
	}
	return 0, 0, false
}

// foreignVibepanelMCP is a vibepanel server outside our block: a table or a
// dotted key. Either would make a second one a duplicate key, which Codex
// refuses to start with.
func foreignVibepanelMCP(lines []string) bool {
	for _, l := range lines {
		t := strings.TrimSpace(l)
		if strings.HasPrefix(t, "#") {
			continue
		}
		t = strings.ReplaceAll(t, `"`, "")
		t = strings.ReplaceAll(t, " ", "")
		if strings.HasPrefix(t, "[mcp_servers.vibepanel]") || strings.HasPrefix(t, "[mcp_servers.vibepanel.") ||
			strings.HasPrefix(t, "mcp_servers.vibepanel.") || strings.HasPrefix(t, "mcp_servers={") && strings.Contains(t, "vibepanel") {
			return true
		}
	}
	return false
}

func readLines(path string) ([]string, error) {
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("hooks: read %s: %w", path, err)
	}
	return strings.Split(string(b), "\n"), nil
}

// InspectCodexMCP reads config.toml for our block.
func InspectCodexMCP(bin string) MCPStatus {
	path, err := CodexConfigPath()
	if err != nil {
		return MCPStatus{}
	}
	st := MCPStatus{Path: path}
	lines, err := readLines(path)
	if err != nil {
		return st
	}
	start, end, ok := codexMCPSpan(lines)
	rest := lines
	if ok {
		st.Installed = true
		st.Stale = strings.Join(lines[start:end], "\n")+"\n" != CodexMCPBlock(bin)
		rest = append(append([]string{}, lines[:start]...), lines[end:]...)
	}
	st.Foreign = foreignVibepanelMCP(rest)
	return st
}

// InstallCodexMCP appends the block, or rewrites ours in place when it
// names another binary. A server of the same name that is not ours is
// refused: two would be a config Codex will not start with.
func InstallCodexMCP(bin string) (MCPStatus, error) {
	path, err := CodexConfigPath()
	if err != nil {
		return MCPStatus{}, err
	}
	lines, err := readLines(path)
	if err != nil {
		return MCPStatus{}, err
	}
	block := strings.Split(strings.TrimSuffix(CodexMCPBlock(bin), "\n"), "\n")
	var out []string
	if start, end, ok := codexMCPSpan(lines); ok {
		rest := append(append([]string{}, lines[:start]...), lines[end:]...)
		if foreignVibepanelMCP(rest) {
			return InspectCodexMCP(bin), ErrForeign
		}
		out = append(append(append([]string{}, lines[:start]...), block...), lines[end:]...)
	} else {
		if foreignVibepanelMCP(lines) {
			return InspectCodexMCP(bin), ErrForeign
		}
		// At the end, after a blank line: a table header there closes
		// whatever table the file ended in, which is what TOML means by it.
		out = append([]string{}, lines...)
		for len(out) > 0 && strings.TrimSpace(out[len(out)-1]) == "" {
			out = out[:len(out)-1]
		}
		if len(out) > 0 {
			out = append(out, "")
		}
		out = append(out, block...)
		out = append(out, "")
	}
	doc := strings.Join(out, "\n")
	if doc == strings.Join(lines, "\n") {
		return InspectCodexMCP(bin), nil
	}
	if err := os.MkdirAll(dirOf(path), 0o700); err != nil {
		return MCPStatus{}, err
	}
	if err := backup(path); err != nil {
		return MCPStatus{}, err
	}
	if err := writeFileLike(path, []byte(doc)); err != nil {
		return MCPStatus{}, err
	}
	return InspectCodexMCP(bin), nil
}

// UninstallCodexMCP takes our block out and leaves everything else as it
// was, a foreign vibepanel server included.
func UninstallCodexMCP(bin string) (MCPStatus, error) {
	path, err := CodexConfigPath()
	if err != nil {
		return MCPStatus{}, err
	}
	lines, err := readLines(path)
	if err != nil {
		return MCPStatus{}, err
	}
	start, end, ok := codexMCPSpan(lines)
	if !ok {
		return InspectCodexMCP(bin), nil
	}
	// The blank line the install put above it goes with it.
	if start > 0 && strings.TrimSpace(lines[start-1]) == "" {
		start--
	}
	out := append(append([]string{}, lines[:start]...), lines[end:]...)
	if err := backup(path); err != nil {
		return MCPStatus{}, err
	}
	if err := writeFileLike(path, []byte(strings.Join(out, "\n"))); err != nil {
		return MCPStatus{}, err
	}
	return InspectCodexMCP(bin), nil
}

func dirOf(path string) string {
	if i := strings.LastIndexByte(path, '/'); i > 0 {
		return path[:i]
	}
	return "."
}

// ClaudeOwnTools are Claude Code's own way to every Claude session on the
// machine.
var ClaudeOwnTools = []string{"SendMessage", "ListAgents"}

// ClaudeOwnToolsDenied lists which of ClaudeOwnTools settings.json denies.
func ClaudeOwnToolsDenied() ([]string, error) {
	path, err := ClaudeSettingsPath()
	if err != nil {
		return nil, err
	}
	doc, err := readSettings(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	deny := denyList(doc)
	var out []string
	for _, t := range ClaudeOwnTools {
		if slices.Contains(deny, t) {
			out = append(out, t)
		}
	}
	return out, nil
}

func denyList(doc map[string]any) []string {
	perms, _ := doc["permissions"].(map[string]any)
	raw, _ := perms["deny"].([]any)
	var out []string
	for _, v := range raw {
		if s, ok := v.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

// DenyClaudeOwnTools adds whichever of ClaudeOwnTools is not denied yet and
// returns what it added, which is all AllowClaudeOwnTools takes back out:
// a deny the person wrote is theirs.
func DenyClaudeOwnTools() ([]string, error) {
	return editClaudeDeny(func(deny []any) ([]any, []string) {
		var added []string
		for _, t := range ClaudeOwnTools {
			if !slices.ContainsFunc(deny, func(v any) bool { return v == t }) {
				deny = append(deny, t)
				added = append(added, t)
			}
		}
		return deny, added
	})
}

// AllowClaudeOwnTools removes the entries named, and only those.
func AllowClaudeOwnTools(added []string) error {
	_, err := editClaudeDeny(func(deny []any) ([]any, []string) {
		out := deny[:0:0]
		for _, v := range deny {
			if s, ok := v.(string); ok && slices.Contains(added, s) && slices.Contains(ClaudeOwnTools, s) {
				continue
			}
			out = append(out, v)
		}
		return out, nil
	})
	return err
}

func editClaudeDeny(edit func([]any) ([]any, []string)) ([]string, error) {
	path, err := ClaudeSettingsPath()
	if err != nil {
		return nil, err
	}
	doc, err := readSettings(path)
	if errors.Is(err, os.ErrNotExist) {
		doc = map[string]any{}
	} else if err != nil {
		return nil, err
	}
	perms, ok := doc["permissions"].(map[string]any)
	if !ok {
		if doc["permissions"] != nil {
			return nil, fmt.Errorf("hooks: %s has a permissions value that is not an object; not editing it", path)
		}
		perms = map[string]any{}
	}
	deny, ok := perms["deny"].([]any)
	if !ok && perms["deny"] != nil {
		return nil, fmt.Errorf("hooks: %s has a permissions.deny that is not a list; not editing it", path)
	}
	was := slices.Clone(deny)
	deny, changed := edit(deny)
	// Nothing to do is no write: re-encoding someone's settings.json to
	// change nothing would still reformat it.
	if slices.EqualFunc(was, deny, func(a, b any) bool { return a == b }) {
		return changed, nil
	}
	if len(deny) == 0 {
		delete(perms, "deny")
	} else {
		perms["deny"] = deny
	}
	if len(perms) == 0 {
		delete(doc, "permissions")
	} else {
		doc["permissions"] = perms
	}
	if err := backup(path); err != nil {
		return nil, err
	}
	return changed, writeSettings(path, doc)
}
