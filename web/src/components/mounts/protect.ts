// The paths a writable folder still refuses, checked here in the tab
// before anything touches the laptop's disk.
//
// This copy is the one that matters. internal/mount checks the same list,
// but a session runs as the same user as the mount's helper and could
// speak to the panel's socket itself; the tab is the last thing between
// an agent and the laptop, so the tab says no. TestTheTwoProtectedListsAgree
// holds the two lists together.
//
// Why these: each is a file the laptop runs by itself the next time
// somebody uses the folder, without them running anything -- a hook at
// the next commit, core.fsmonitor or core.sshCommand at the next git
// status, a folderOpen task when the folder is opened.

export const PROTECTED_EXACT = ['.git/config', '.vscode/tasks.json', '.vscode/settings.json', '.envrc', '.gitmodules']
export const PROTECTED_DIRS = ['.git/hooks']
// Not moved, made or removed: a folder renamed to .git with hooks/ inside
// is a hook nobody wrote at .git/hooks.
export const PROTECTED_NAMES = ['.git', '.vscode']

export function isProtected(path: string): boolean {
  const p = path.toLowerCase()
  for (const e of PROTECTED_EXACT) if (p === e || p.endsWith('/' + e)) return true
  for (const d of PROTECTED_DIRS) {
    if (p === d || p.startsWith(d + '/') || p.includes('/' + d + '/') || p.endsWith('/' + d)) return true
  }
  return false
}

export function isProtectedMove(path: string): boolean {
  if (isProtected(path)) return true
  const last = path.toLowerCase().split('/').pop() ?? ''
  return PROTECTED_NAMES.includes(last)
}

/** A clean relative path inside the folder, or null. */
export function cleanPath(p: string): string | null {
  if (p === '' || p === '.') return ''
  if (p.startsWith('/') || p.includes('\\') || p.includes('\0')) return null
  const segs = p.split('/')
  if (segs.some((s) => s === '' || s === '.' || s === '..')) return null
  return p
}
