// The tab's side of a live folder: answers each request the panel relays
// from a session, from the folder this browser picked.
//
// This is the boundary. A session runs as the same Unix user as the
// mount's helper, so anything the panel checks a session could reach
// around; nothing reaches around this file, because the laptop's disk is
// only reachable through it. So the mode, the protected paths and a
// byte budget are checked here again, and before a file is changed for
// the first time it is copied into this browser's private storage, so the
// change can be undone from the page.

import type { MountMode } from '../../protocol/wire'
import { cleanPath, isProtected, isProtectedMove } from './protect'
import { opfsDir, undoLog, type DirHandle, type MovableHandle, type UndoEntry } from './fsa'

export interface Req {
  id: number
  op: string
  path: string
  to?: string
  off?: number
  size?: number
  data?: string // base64
}

export interface Resp {
  id: number
  err?: string
  attr?: { size: number; mtime: number; dir: boolean }
  entries?: { name: string; size: number; mtime: number; dir: boolean }[]
  data?: string
  n?: number
}

const WRITES = new Set(['write', 'create', 'mkdir', 'remove', 'rename', 'truncate'])
// The panel's limits again, so a session that talks to the broker's
// socket by hand meets them here too.
const MAX_READ = 1 << 20
const MAX_FILE = 64 << 20
const WRITE_PER_HOUR = 512 << 20
// What this browser keeps to undo with, per folder.
const BACKUP_BUDGET = 256 << 20
const MAX_LIST = 5000

function errOf(e: unknown): string {
  const name = e instanceof DOMException ? e.name : ''
  switch (name) {
    case 'NotFoundError':
      return 'ENOENT'
    case 'TypeMismatchError':
      return 'ENOTDIR'
    case 'InvalidModificationError':
      return 'ENOTEMPTY'
    case 'NotAllowedError':
    case 'SecurityError':
      return 'EACCES'
    case 'QuotaExceededError':
      return 'ENOSPC'
    case 'NoModificationAllowedError':
      return 'EACCES'
  }
  return 'EIO'
}

export function toB64(u: Uint8Array): string {
  let s = ''
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000))
  return btoa(s)
}

export function fromB64(s: string): Uint8Array {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export interface ServeStats {
  reads: number
  writes: number
  refused: number
  lastPath: string
}

export class FolderServer {
  readonly stats: ServeStats = { reads: 0, writes: 0, refused: 0, lastPath: '' }
  private writtenHour = 0
  private hourStart = Date.now()
  private backedUp = new Set<string>()
  private backupBytes = 0
  private seq = Date.now()
  private open = new Map<string, FileSystemWritableFileStream>()
  onChange: () => void = () => {}

  constructor(
    readonly mountId: string,
    readonly root: DirHandle,
    readonly mode: MountMode,
  ) {}

  private async dirOf(segs: string[], create = false): Promise<FileSystemDirectoryHandle> {
    let d: FileSystemDirectoryHandle = this.root
    for (const s of segs) d = await d.getDirectoryHandle(s, { create })
    return d
  }

  private split(p: string): { parent: string[]; name: string } {
    const segs = p.split('/')
    return { parent: segs.slice(0, -1), name: segs[segs.length - 1] }
  }

  private async handle(p: string): Promise<FileSystemHandle> {
    if (p === '') return this.root
    const { parent, name } = this.split(p)
    const d = await this.dirOf(parent)
    try {
      return await d.getFileHandle(name)
    } catch (e) {
      if (e instanceof DOMException && e.name === 'TypeMismatchError') return d.getDirectoryHandle(name)
      throw e
    }
  }

  private async file(p: string): Promise<FileSystemFileHandle> {
    const h = await this.handle(p)
    if (h.kind !== 'file') throw new DOMException('', 'TypeMismatchError')
    return h as FileSystemFileHandle
  }

  /** Commits what was written to a file, so a read sees it. */
  private async flush(p: string) {
    const w = this.open.get(p)
    if (!w) return
    this.open.delete(p)
    await w.close()
  }

  async closeAll() {
    for (const p of [...this.open.keys()]) await this.flush(p).catch(() => {})
  }

  private async writable(p: string): Promise<FileSystemWritableFileStream> {
    let w = this.open.get(p)
    if (!w) {
      w = await (await this.file(p)).createWritable({ keepExistingData: true })
      this.open.set(p, w)
    }
    return w
  }

  // ─── undo ──────────────────────────────────────────────────────────────

  private async record(e: Omit<UndoEntry, 'key' | 'mountId' | 'seq' | 'at'>) {
    const seq = ++this.seq
    await undoLog.put({ ...e, key: `${this.mountId}:${seq}`, mountId: this.mountId, seq, at: Date.now() }).catch(() => {})
    this.onChange()
  }

  /**
   * Before a file is first changed: keep it as it was. A removal is kept
   * whatever came before, since undoing it means having the last content.
   */
  private async keep(p: string, op: UndoEntry['op']) {
    if (op !== 'remove' && this.backedUp.has(p)) return
    this.backedUp.add(p)
    let f: File
    try {
      f = await (await this.file(p)).getFile()
    } catch {
      return // nothing there; the create is what gets recorded
    }
    if (this.backupBytes + f.size > BACKUP_BUDGET) {
      await this.record({ op, path: p, unkept: true, size: f.size })
      return
    }
    try {
      const dir = await opfsDir(this.mountId)
      const name = `${++this.seq}`
      const out = await (await dir.getFileHandle(name, { create: true })).createWritable()
      await out.write(f)
      await out.close()
      this.backupBytes += f.size
      await this.record({ op, path: p, backup: name, size: f.size })
    } catch {
      await this.record({ op, path: p, unkept: true, size: f.size })
    }
  }

  // ─── the protocol ───────────────────────────────────────────────────────

  async answer(r: Req): Promise<Resp> {
    const out: Resp = { id: r.id }
    const path = cleanPath(r.path)
    const to = r.op === 'rename' ? cleanPath(r.to ?? '') : ''
    if (path === null || to === null || (r.op === 'rename' && !to)) return { ...out, err: 'EINVAL' }
    const write = WRITES.has(r.op)
    const refuse = (err: string): Resp => {
      this.stats.refused++
      return { ...out, err }
    }
    if (write) {
      if (this.mode !== 'rw') return refuse('EROFS')
      const moving = r.op === 'rename' || r.op === 'remove' || r.op === 'mkdir'
      if (isProtected(path) || (moving && isProtectedMove(path)) || (r.op === 'rename' && isProtectedMove(to))) {
        return refuse('EACCES')
      }
      if (Date.now() - this.hourStart > 3600_000) {
        this.hourStart = Date.now()
        this.writtenHour = 0
      }
    }
    this.stats.lastPath = path
    try {
      switch (r.op) {
        case 'stat': {
          await this.flush(path)
          const h = await this.handle(path)
          if (h.kind === 'directory') out.attr = { size: 0, mtime: 0, dir: true }
          else {
            const f = await (h as FileSystemFileHandle).getFile()
            out.attr = { size: f.size, mtime: f.lastModified, dir: false }
          }
          break
        }
        case 'list': {
          const d = path === '' ? this.root : ((await this.dirOf(path.split('/'))) as DirHandle)
          out.entries = []
          for await (const [name, h] of d.entries()) {
            if (out.entries.length >= MAX_LIST) break
            if (h.kind === 'directory') out.entries.push({ name, size: 0, mtime: 0, dir: true })
            else {
              await this.flush(path ? `${path}/${name}` : name)
              const f = await (h as FileSystemFileHandle).getFile()
              out.entries.push({ name, size: f.size, mtime: f.lastModified, dir: false })
            }
          }
          break
        }
        case 'read': {
          await this.flush(path)
          const f = await (await this.file(path)).getFile()
          const off = Math.max(0, r.off ?? 0)
          const size = Math.min(MAX_READ, Math.max(0, r.size ?? MAX_READ))
          out.data = toB64(new Uint8Array(await f.slice(off, off + size).arrayBuffer()))
          this.stats.reads++
          break
        }
        case 'write': {
          const data = fromB64(r.data ?? '')
          const off = r.off ?? 0
          if (off + data.length > MAX_FILE) return refuse('EFBIG')
          if (this.writtenHour + data.length > WRITE_PER_HOUR) return refuse('ENOSPC')
          await this.keep(path, 'write')
          const w = await this.writable(path)
          await w.write({ type: 'write', position: off, data: data as unknown as BufferSource })
          this.writtenHour += data.length
          out.n = data.length
          this.stats.writes++
          break
        }
        case 'truncate': {
          if ((r.off ?? 0) > MAX_FILE) return refuse('EFBIG')
          await this.keep(path, 'write')
          const w = await this.writable(path)
          await w.truncate(r.off ?? 0)
          this.stats.writes++
          break
        }
        case 'create': {
          const { parent, name } = this.split(path)
          const d = await this.dirOf(parent)
          try {
            await d.getFileHandle(name)
            return { ...out, err: 'EEXIST' }
          } catch (e) {
            if (!(e instanceof DOMException && e.name === 'NotFoundError')) throw e
          }
          await d.getFileHandle(name, { create: true })
          this.backedUp.add(path)
          await this.record({ op: 'create', path })
          this.stats.writes++
          break
        }
        case 'mkdir': {
          const { parent, name } = this.split(path)
          const d = await this.dirOf(parent)
          try {
            await d.getDirectoryHandle(name)
            return { ...out, err: 'EEXIST' }
          } catch (e) {
            if (!(e instanceof DOMException && e.name === 'NotFoundError')) throw e
          }
          await d.getDirectoryHandle(name, { create: true })
          await this.record({ op: 'mkdir', path })
          this.stats.writes++
          break
        }
        case 'remove': {
          await this.flush(path)
          const h = await this.handle(path)
          if (h.kind === 'file') await this.keep(path, 'remove')
          const { parent, name } = this.split(path)
          await (await this.dirOf(parent)).removeEntry(name)
          if (h.kind === 'directory') await this.record({ op: 'remove', path })
          this.backedUp.delete(path)
          this.stats.writes++
          break
        }
        case 'rename': {
          await this.flush(path)
          await this.flush(to)
          const h = (await this.handle(path)) as MovableHandle
          if (!h.move) return refuse('ENOTSUP')
          // What the rename replaces is kept first, as a write would.
          try {
            await this.file(to)
            await this.keep(to, 'write')
          } catch {
            /* nothing there */
          }
          const { parent, name } = this.split(to)
          await h.move(await this.dirOf(parent), name)
          await this.record({ op: 'rename', path, to })
          this.backedUp.delete(path)
          this.stats.writes++
          break
        }
        case 'release':
          await this.flush(path)
          break
        default:
          return { ...out, err: 'ENOTSUP' }
      }
    } catch (e) {
      return { ...out, err: errOf(e) }
    }
    return out
  }

  // ─── undo, from the page ────────────────────────────────────────────────

  /** Puts one change back. The laptop's file becomes what it was before. */
  async undo(e: UndoEntry): Promise<void> {
    await this.closeAll()
    const { parent, name } = this.split(e.path)
    const d = await this.dirOf(parent, true)
    if (e.op === 'create') {
      await d.removeEntry(name).catch(() => {})
    } else if (e.op === 'mkdir') {
      await d.removeEntry(name)
    } else if (e.op === 'rename') {
      const h = (await this.handle(e.to ?? '')) as MovableHandle
      if (!h.move) throw new Error('move')
      await h.move(d, name)
    } else if (e.op === 'remove' && !e.backup) {
      // A folder: it was empty, or removing it would have failed.
      await d.getDirectoryHandle(name, { create: true })
    } else {
      if (!e.backup) throw new Error('unkept')
      const kept = await (await (await opfsDir(this.mountId)).getFileHandle(e.backup)).getFile()
      const w = await (await d.getFileHandle(name, { create: true })).createWritable()
      await w.write(kept)
      await w.close()
    }
    await undoLog.put({ ...e, undone: true })
    this.backedUp.delete(e.path)
    this.onChange()
  }
}

/** Walks a picked folder for a copy: files only, bounded. */
export async function* walk(
  root: DirHandle,
  limits = { files: 20000, bytes: 1 << 30, file: MAX_FILE },
): AsyncGenerator<{ path: string; file: File } | { skipped: string; why: 'big' | 'count' | 'total' }> {
  let files = 0
  let bytes = 0
  const stack: [string, DirHandle][] = [['', root]]
  while (stack.length) {
    const [prefix, d] = stack.pop()!
    for await (const [name, h] of d.entries()) {
      const p = prefix ? `${prefix}/${name}` : name
      if (h.kind === 'directory') {
        // node_modules and .git are what makes a copy of a project take an
        // hour; a session that needs them can install or clone.
        if (name === 'node_modules' || name === '.git') continue
        stack.push([p, h as DirHandle])
        continue
      }
      const f = await (h as FileSystemFileHandle).getFile()
      if (f.size > limits.file) {
        yield { skipped: p, why: 'big' }
        continue
      }
      if (files >= limits.files) {
        yield { skipped: p, why: 'count' }
        return
      }
      if (bytes + f.size > limits.bytes) {
        yield { skipped: p, why: 'total' }
        return
      }
      files++
      bytes += f.size
      yield { path: p, file: f }
    }
  }
}
