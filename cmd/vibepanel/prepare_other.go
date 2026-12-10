//go:build !linux

package main

import "errors"

// The system unit's root step -- mount namespaces, a hidden /proc, sessions
// started as another account -- is Linux and systemd, and lives in
// prepare_linux.go. These are what the darwin release links instead: it
// shares the command line, and without them it did not compile, which only
// the release build noticed.

var errPrepareLinuxOnly = errors.New("vibepanel service prepare runs under a Linux system unit only")

func servicePrepare([]string) error { return errPrepareLinuxOnly }

func serviceAnchor() error { return errPrepareLinuxOnly }

// procHidden is false: no /proc here to hide anything with.
func procHidden(int) bool { return false }
