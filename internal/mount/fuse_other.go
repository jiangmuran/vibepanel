//go:build !linux

package mount

import (
	"context"
	"errors"
)

// Available is false off Linux: a live folder needs FUSE, and the panel
// offers a snapshot instead.
func Available() (bool, string) { return false, "a live folder needs Linux FUSE" }

// MountOptions is what mountd mounts with.
type MountOptions struct {
	Dir      string
	Writable bool
	MaxRead  int
	Name     string
	Mounted  func()
}

// MountFUSE is not available here.
func MountFUSE(context.Context, *Client, MountOptions) error {
	return errors.New("mount: a live folder needs Linux FUSE")
}
