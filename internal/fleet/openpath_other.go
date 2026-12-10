//go:build !linux

package fleet

import "golang.org/x/sys/unix"

// openPath is O_RDONLY where O_PATH does not exist. The fleet sets up
// systemd units and runs on Linux only; this is here so the darwin release,
// which links the same command, still compiles. The release build broke on
// exactly that: O_PATH and a uint16 st.Mode are Linux-shaped, and nothing in
// make check builds for darwin.
const openPath = unix.O_RDONLY
