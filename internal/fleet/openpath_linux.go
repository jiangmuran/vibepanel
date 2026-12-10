package fleet

import "golang.org/x/sys/unix"

// openPath opens a directory to walk it by descriptor without reading it:
// O_PATH, so a directory root may enter but not list is still reachable.
const openPath = unix.O_PATH
