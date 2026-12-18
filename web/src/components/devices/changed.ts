/**
 * "The list of devices changed", from the socket to whichever list is open.
 *
 * A module-level set rather than a prop through the settings dialog: the
 * dialog is opened from a dozen places and none of them has the socket.
 */
const listeners = new Set<() => void>()

export function onDevicesChanged(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

export function devicesChanged() {
  for (const fn of listeners) fn()
}
