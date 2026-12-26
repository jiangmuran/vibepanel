package hooks

import (
	"bytes"
	_ "embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// piMarker is the extension's first line. Uninstall removes a vibepanel.ts
// only if it starts with this: somebody's own extension of that name is not
// ours to delete, and every version the panel has written begins with it.
const piMarker = "// vibepanel session state reporter for pi and omp."

// piExtension is the reporter pi and omp load. One file for both; see its
// header for what each event means and what was measured.
//
//go:embed pi-extension.ts
var piExtension []byte

// piExtensionName is the file this panel owns in each agent's extensions
// directory. Owning one filename is what lets uninstall be a delete that cannot
// take somebody else's extension with it -- opencode's arrangement, for the
// same reason.
const piExtensionName = "vibepanel.ts"

// PiFamily names the agents that load piExtension.
var PiFamily = []string{"pi", "omp"}

// PiExtensionPath is where the reporter goes for pi or omp.
//
// Both read user extensions from <agent-dir>/extensions/ with no settings entry
// (pi's docs/configuration.md; omp's loader, read out of its binary). Both
// take the agent directory from PI_CODING_AGENT_DIR when it is set -- omp kept
// pi's variable when it forked -- and otherwise from ~/.pi/agent and
// ~/.omp/agent. The panel's own environment is what is read here, which is
// the systemd unit's, so a variable set only in somebody's shell profile is
// not seen; the settings page shows the path for exactly that reason.
func PiExtensionPath(agent string) (string, error) {
	var sub string
	switch agent {
	case "pi":
		sub = ".pi"
	case "omp":
		sub = ".omp"
	default:
		return "", fmt.Errorf("hooks: %q does not load pi extensions", agent)
	}
	dir := os.Getenv("PI_CODING_AGENT_DIR")
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", fmt.Errorf("hooks: home directory: %w", err)
		}
		dir = filepath.Join(home, sub, "agent")
	}
	return filepath.Join(dir, "extensions", piExtensionName), nil
}

// PiExtensionInstalled reports whether the file in place is ours and current:
// byte equality, as for opencode, because an older reporter left by an older
// build is installed and wrong.
func PiExtensionInstalled(agent string) bool {
	path, err := PiExtensionPath(agent)
	if err != nil {
		return false
	}
	have, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	return bytes.Equal(bytes.TrimSpace(have), bytes.TrimSpace(piExtension))
}

// InstallPiExtension writes the reporter into the agent's extensions
// directory. A file already exactly right is left alone, so its mtime does not
// move every time somebody presses the button.
//
// No backup, for opencode's reason: the directory loads every *.ts in it, and
// vibepanel.ts.bak beside it would be harmless only by luck of the suffix.
func InstallPiExtension(agent string) error {
	path, err := PiExtensionPath(agent)
	if err != nil {
		return err
	}
	if PiExtensionInstalled(agent) {
		return nil
	}
	if have, err := os.ReadFile(path); err == nil && !bytes.HasPrefix(have, []byte(piMarker)) {
		return fmt.Errorf("hooks: %s is not the panel's; move it aside to install", path)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return fmt.Errorf("hooks: create %s: %w", filepath.Dir(path), err)
	}
	// Beside it and renamed, as InstallScript does: an agent starting in
	// another session reads this directory at moments nobody controls, and a
	// truncated extension is one that fails to load.
	// A name of its own each time, created exclusively, so a link left at a
	// fixed name cannot redirect the write. It ends in .tmp, which neither
	// agent loads.
	f, err := os.CreateTemp(filepath.Dir(path), "."+piExtensionName+".*.tmp")
	if err != nil {
		return fmt.Errorf("hooks: write %s: %w", filepath.Dir(path), err)
	}
	tmp := f.Name()
	_, err = f.Write(piExtension)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp, path)
	}
	if err != nil {
		os.Remove(tmp) //nolint:errcheck
		return fmt.Errorf("hooks: replace %s: %w", path, err)
	}
	return nil
}

// UninstallPiExtension removes the reporter and nothing else: a vibepanel.ts
// that does not begin with the panel's first line is somebody's own, and stays.
func UninstallPiExtension(agent string) error {
	path, err := PiExtensionPath(agent)
	if err != nil {
		return err
	}
	have, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("hooks: read %s: %w", path, err)
	}
	if !bytes.HasPrefix(have, []byte(piMarker)) {
		return fmt.Errorf("hooks: %s is not the panel's; left in place", path)
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("hooks: remove %s: %w", path, err)
	}
	return nil
}

// PiExtension is the file InstallPiExtension writes, for the same review.
func PiExtension() string { return string(piExtension) }
