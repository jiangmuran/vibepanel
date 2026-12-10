package main

import (
	"context"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"testing"
)

func TestServerPIDAsResolvesTmuxThroughAccountEnvWhenParentPathOmitsIt(t *testing.T) {
	u, err := user.Current()
	if err != nil {
		t.Fatal(err)
	}
	uid, _ := strconv.Atoi(u.Uid)
	gid, _ := strconv.Atoi(u.Gid)

	// Fake tmux in a directory absent from the parent's locked-down PATH, as
	// /usr/local/bin/tmux is when prepare() sets root's PATH to
	// /usr/sbin:/usr/bin:/sbin:/bin.
	accountBin := t.TempDir()
	fakeTmux := filepath.Join(accountBin, "tmux")
	script := "#!/bin/sh\ncase \"$*\" in\n  *\"-L vp-test-sock\"*\"display-message\"*)\n    echo 42424\n    exit 0\n    ;;\nesac\nexit 1\n"
	if err := os.WriteFile(fakeTmux, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	parentBin := t.TempDir() // contains NO tmux executable
	t.Setenv("PATH", parentBin)

	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	env := []string{
		"HOME=" + home,
		"USER=" + u.Username,
		"LOGNAME=" + u.Username,
		"PATH=" + accountBin,
		"VIBEPANEL_DATA_DIR=" + filepath.Join(home, "data"),
		"VIBEPANEL_TMUX_SOCKET=vp-test-sock",
	}
	uCopy := *u
	uCopy.HomeDir = home

	pid := serverPIDAs(context.Background(), self, &uCopy, uid, gid, env)
	if pid != 42424 {
		t.Fatalf("serverPIDAs = %d, want 42424 resolved via account's PATH", pid)
	}
}
