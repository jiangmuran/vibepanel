package httpapi

import (
	"os"
	"strings"
)

// selfBinary is the path an MCP block or a hook names: this process's own
// executable, without the " (deleted)" Linux appends once an upgrade has
// replaced the file under a running panel -- a block naming that path
// would point Codex at nothing.
func selfBinary() string {
	p, err := os.Executable()
	if err != nil {
		return "vibepanel"
	}
	return strings.TrimSuffix(p, " (deleted)")
}
