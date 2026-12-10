package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The units run the binary as root, so one that a user other than root can
// replace is refused.
func TestTheUnitsOnlyRunABinaryRootAloneCanChange(t *testing.T) {
	if err := checkRootBinary("/bin/sh"); err != nil {
		t.Fatalf("/bin/sh is root's on any machine this runs on: %v", err)
	}
	if os.Getuid() == 0 {
		t.Skip("the rest needs a file not owned by root")
	}
	mine := filepath.Join(t.TempDir(), "vibepanel")
	if err := os.WriteFile(mine, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	err := checkRootBinary(mine)
	if err == nil || !strings.Contains(err.Error(), "not root") {
		t.Errorf("a binary owned by uid %d: %v", os.Getuid(), err)
	}
}

// `sudo -E vibepanel host upgrade` with a mirror in the environment would
// fetch the binary and the SHA256SUMS that vouches for it from the same place:
// as root a mirror is a flag or nothing.
func TestAnUpgradeAsRootDoesNotTakeItsSourceFromTheEnvironment(t *testing.T) {
	t.Setenv("VIBEPANEL_API_URL", "http://mirror.invalid")
	if got := releaseURLAs("", "VIBEPANEL_API_URL", true); got != "" {
		t.Errorf("as root, the environment chose %q", got)
	}
	if got := releaseURLAs("https://flag.example", "VIBEPANEL_API_URL", true); got != "https://flag.example" {
		t.Errorf("as root, the flag was not used: %q", got)
	}
	if got := releaseURLAs("", "VIBEPANEL_API_URL", false); got != "http://mirror.invalid" {
		t.Errorf("not as root, the environment is still read: %q", got)
	}
}
