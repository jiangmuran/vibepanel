package main

import (
	"context"
	"errors"
	"flag"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/jiangmuran/vibepanel/internal/mount"
)

// cmdMountd serves one folder from the browser's machine as a FUSE mount
// (internal/mount, docs/client-mounts.md). The panel starts it through
// tmux's run-shell, never directly: the process has to be the tmux
// server's child to be in the sessions' mount namespace, and has to
// outlive a panel restart, during which every read is EIO and the mount
// stays where it is.
//
// The secret is read from a file and the file removed, so it is not in
// the process's arguments for `ps` to show; it ties this process to the
// mount it was started for, which matters after a restart when the panel
// sorts out which mountd is which.
func cmdMountd(args []string) error {
	fs := flag.NewFlagSet("mountd", flag.ContinueOnError)
	socket := fs.String("socket", "", "the panel's mount socket")
	id := fs.String("id", "", "the mount's id")
	secretFile := fs.String("secret-file", "", "a file holding the mount's secret; removed once read")
	dir := fs.String("dir", "", "where to mount")
	mode := fs.String("mode", "ro", "ro or rw")
	name := fs.String("name", "folder", "the folder's name, for mount(8)")
	logPath := fs.String("log", "", "where to write why a mount failed")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *socket == "" || *id == "" || *secretFile == "" || *dir == "" {
		return errors.New("mountd: --socket, --id, --secret-file and --dir are all needed; the panel starts this, not a person")
	}
	raw, err := os.ReadFile(*secretFile)
	if err != nil {
		return err
	}
	_ = os.Remove(*secretFile)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	c := mount.Dial(*socket, *id, strings.TrimSpace(string(raw)))
	// Connect only once mounted: the panel takes a mountd that never
	// connects as a mount that failed, and says so on the page.
	err = mount.MountFUSE(ctx, c, mount.MountOptions{
		Dir: *dir, Writable: *mode == "rw", Name: *name,
		Mounted: func() { go c.Run(ctx) },
	})
	if err != nil && *logPath != "" {
		// The process's own output goes nowhere (tmux would draw it over a
		// session), so the reason is kept where the runbook says to look.
		_ = os.WriteFile(*logPath, []byte(time.Now().Format(time.RFC3339)+" "+err.Error()+"\n"), 0o600)
	}
	return err
}
