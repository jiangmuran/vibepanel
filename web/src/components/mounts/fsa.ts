// The File System Access API as this code uses it, typed here because
// TypeScript's DOM library has the handles but not the picker, the
// permission calls, or move().

export interface PermissionDescriptorFS {
  mode: 'read' | 'readwrite'
}

export interface DirHandle extends FileSystemDirectoryHandle {
  queryPermission?: (d: PermissionDescriptorFS) => Promise<PermissionState>
  requestPermission?: (d: PermissionDescriptorFS) => Promise<PermissionState>
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>
}

export interface MovableHandle extends FileSystemHandle {
  move?: (dest: FileSystemDirectoryHandle, name: string) => Promise<void>
}

type Picker = (o?: { mode?: 'read' | 'readwrite'; id?: string }) => Promise<DirHandle>

/** The picker, or null where the browser has none (Safari, Firefox, phones). */
export function directoryPicker(): Picker | null {
  const w = window as unknown as { showDirectoryPicker?: Picker }
  return typeof w.showDirectoryPicker === 'function' ? w.showDirectoryPicker.bind(window) : null
}

/** Whether this browser can serve a live folder: a picker and Web Locks. */
export function canServeLive(): boolean {
  return directoryPicker() !== null && typeof navigator !== 'undefined' && !!navigator.locks
}

export async function permitted(h: DirHandle, mode: 'read' | 'readwrite'): Promise<boolean> {
  if (!h.queryPermission) return true
  return (await h.queryPermission({ mode })) === 'granted'
}

/** Asks again; only works inside a click. */
export async function askPermission(h: DirHandle, mode: 'read' | 'readwrite'): Promise<boolean> {
  if (!h.requestPermission) return true
  return (await h.requestPermission({ mode })) === 'granted'
}

// ─── the picked folders, kept across reloads ────────────────────────────

const DB = 'vibepanel-mounts'
const STORE = 'handles'

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1)
    r.onupgradeneeded = () => {
      r.result.createObjectStore(STORE)
      r.result.createObjectStore('undo', { keyPath: 'key' })
    }
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
}

async function tx<T>(store: string, mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db()
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode)
    const r = f(t.objectStore(store))
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
}

export const handles = {
  get: (id: string) => tx<DirHandle | undefined>(STORE, 'readonly', (s) => s.get(id) as IDBRequest<DirHandle | undefined>),
  put: (id: string, h: DirHandle) => tx(STORE, 'readwrite', (s) => s.put(h, id)),
  drop: (id: string) => tx(STORE, 'readwrite', (s) => s.delete(id)),
}

// ─── what was changed, for undo ──────────────────────────────────────────

export interface UndoEntry {
  key: string // `${mountId}:${seq}`
  mountId: string
  seq: number
  at: number
  op: 'write' | 'create' | 'remove' | 'rename' | 'mkdir'
  path: string
  to?: string
  /** The file as it was, in this browser's private storage; absent when it did not exist or was too big to keep. */
  backup?: string
  size?: number
  /** Set when the change could not be kept (over the budget). */
  unkept?: boolean
  undone?: boolean
}

export const undoLog = {
  all: async (mountId: string): Promise<UndoEntry[]> => {
    const rows = await tx<UndoEntry[]>('undo', 'readonly', (s) => s.getAll() as IDBRequest<UndoEntry[]>)
    return rows.filter((r) => r.mountId === mountId).sort((a, b) => b.seq - a.seq)
  },
  put: (e: UndoEntry) => tx('undo', 'readwrite', (s) => s.put(e)),
  drop: (key: string) => tx('undo', 'readwrite', (s) => s.delete(key)),
}

export async function opfsDir(mountId: string): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory()
  const base = await root.getDirectoryHandle('vp-mount-undo', { create: true })
  return base.getDirectoryHandle(mountId, { create: true })
}

/** Takes away a mount's backups and its log, when it is unmounted. */
export async function forgetMount(mountId: string) {
  await handles.drop(mountId).catch(() => {})
  for (const e of await undoLog.all(mountId).catch(() => [] as UndoEntry[])) await undoLog.drop(e.key).catch(() => {})
  try {
    const root = await navigator.storage.getDirectory()
    const base = await root.getDirectoryHandle('vp-mount-undo')
    await base.removeEntry(mountId, { recursive: true })
  } catch {
    /* nothing kept */
  }
}
