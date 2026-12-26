import { describe, expect, it } from 'vitest'

import { FolderServer, fromB64, toB64, type Req } from './serve'
import type { DirHandle } from './fsa'
import { isProtected, isProtectedMove } from './protect'

// An in-memory folder with the handle calls FolderServer makes. The tab is
// the last thing between a session and the laptop's disk, so what it
// refuses is tested against what reaches this tree, not against what the
// server would have refused first.

type Tree = Map<string, Tree | Uint8Array>

function notFound() {
  return new DOMException('', 'NotFoundError')
}
function mismatch() {
  return new DOMException('', 'TypeMismatchError')
}

function fileHandle(parent: Tree, name: string): FileSystemFileHandle {
  return {
    kind: 'file',
    name,
    getFile: async () => new File([(parent.get(name) as Uint8Array) as BlobPart], name),
    createWritable: async () => {
      let buf = new Uint8Array(parent.get(name) as Uint8Array)
      return {
        write: async (op: { position: number; data: Uint8Array } | Blob) => {
          if (op instanceof Blob) {
            buf = new Uint8Array(await op.arrayBuffer())
            return
          }
          const end = op.position + op.data.length
          if (end > buf.length) {
            const n = new Uint8Array(end)
            n.set(buf)
            buf = n
          }
          buf.set(op.data, op.position)
        },
        truncate: async (n: number) => {
          const b = new Uint8Array(n)
          b.set(buf.subarray(0, n))
          buf = b
        },
        close: async () => {
          parent.set(name, buf)
        },
      }
    },
  } as unknown as FileSystemFileHandle
}

function dirHandle(tree: Tree, name = ''): DirHandle {
  const h = {
    kind: 'directory',
    name,
    getDirectoryHandle: async (n: string, o?: { create?: boolean }) => {
      const v = tree.get(n)
      if (v === undefined) {
        if (!o?.create) throw notFound()
        const t: Tree = new Map()
        tree.set(n, t)
        return dirHandle(t, n)
      }
      if (v instanceof Uint8Array) throw mismatch()
      return dirHandle(v, n)
    },
    getFileHandle: async (n: string, o?: { create?: boolean }) => {
      const v = tree.get(n)
      if (v === undefined) {
        if (!o?.create) throw notFound()
        tree.set(n, new Uint8Array())
      } else if (!(v instanceof Uint8Array)) throw mismatch()
      const fh = fileHandle(tree, n) as FileSystemFileHandle & { move: unknown }
      fh.move = async (dest: { _tree: Tree }, to: string) => {
        dest._tree.set(to, tree.get(n)!)
        tree.delete(n)
      }
      return fh
    },
    removeEntry: async (n: string) => {
      const v = tree.get(n)
      if (v === undefined) throw notFound()
      if (!(v instanceof Uint8Array) && v.size > 0) throw new DOMException('', 'InvalidModificationError')
      tree.delete(n)
    },
    entries: async function* () {
      for (const [n, v] of tree) yield [n, v instanceof Uint8Array ? fileHandle(tree, n) : dirHandle(v, n)]
    },
    _tree: tree,
  }
  return h as unknown as DirHandle
}

const enc = (s: string) => new TextEncoder().encode(s)
const dec = (u: Uint8Array | Tree | undefined) => (u instanceof Uint8Array ? new TextDecoder().decode(u) : undefined)

function laptop(): Tree {
  const git: Tree = new Map([['hooks', new Map()]])
  const src: Tree = new Map([['a.txt', enc('alpha\n')]])
  return new Map<string, Tree | Uint8Array>([
    ['notes.md', enc('# notes\n')],
    ['src', src],
    ['.git', git],
    ['big.bin', new Uint8Array(3 << 20)],
  ])
}

let id = 0
const req = (r: Omit<Req, 'id'>): Req => ({ id: ++id, ...r })

describe('FolderServer', () => {
  it('serves reads, and cuts one read at a megabyte', async () => {
    const t = laptop()
    const s = new FolderServer('m', dirHandle(t), 'ro')
    const st = await s.answer(req({ op: 'stat', path: 'notes.md' }))
    expect(st.attr).toMatchObject({ size: 8, dir: false })
    const r = await s.answer(req({ op: 'read', path: 'notes.md', off: 2, size: 5 }))
    expect(new TextDecoder().decode(fromB64(r.data!))).toBe('notes')
    const big = await s.answer(req({ op: 'read', path: 'big.bin', size: 8 << 20 }))
    expect(fromB64(big.data!).length).toBe(1 << 20)
    const ls = await s.answer(req({ op: 'list', path: '' }))
    expect(ls.entries!.map((e) => e.name).sort()).toEqual(['.git', 'big.bin', 'notes.md', 'src'])
    expect((await s.answer(req({ op: 'stat', path: 'gone' }))).err).toBe('ENOENT')
  })

  it('refuses every write in a read-only folder, and the folder is unchanged', async () => {
    const t = laptop()
    const s = new FolderServer('m', dirHandle(t), 'ro')
    for (const op of ['write', 'create', 'mkdir', 'remove', 'rename', 'truncate']) {
      const r = await s.answer(req({ op, path: 'notes.md', to: 'x.md', data: toB64(enc('x')) }))
      expect(r.err, op).toBe('EROFS')
    }
    expect(dec(t.get('notes.md'))).toBe('# notes\n')
    expect(t.has('x.md')).toBe(false)
  })

  it('refuses what the laptop would run by itself, at any depth, and by rename', async () => {
    const t = laptop()
    ;(t.get('src') as Tree).set('evil.sh', enc('#!/bin/sh\n'))
    ;(t.get('src') as Tree).set('dir', new Map())
    const s = new FolderServer('m', dirHandle(t), 'rw')
    const refused: [Omit<Req, 'id'>, string][] = [
      [{ op: 'create', path: '.git/hooks/pre-commit' }, 'EACCES'],
      [{ op: 'write', path: '.git/config', data: toB64(enc('[core]')) }, 'EACCES'],
      [{ op: 'create', path: 'src/.vscode/tasks.json' }, 'EACCES'],
      [{ op: 'rename', path: 'src/evil.sh', to: '.git/hooks/post-checkout' }, 'EACCES'],
      [{ op: 'rename', path: 'src/dir', to: 'src/.git' }, 'EACCES'],
      [{ op: 'remove', path: '.git' }, 'EACCES'],
      [{ op: 'mkdir', path: 'src/.vscode' }, 'EACCES'],
      [{ op: 'read', path: '../outside' }, 'EINVAL'],
      [{ op: 'rename', path: 'notes.md', to: '../x' }, 'EINVAL'],
      [{ op: 'write', path: 'notes.md', off: 64 << 20, data: toB64(enc('x')) }, 'EFBIG'],
    ]
    for (const [r, want] of refused) expect((await s.answer(req(r))).err, `${r.op} ${r.path} ${r.to ?? ''}`).toBe(want)
    expect([...(t.get('.git') as Tree).keys()]).toEqual(['hooks'])
    expect((t.get('.git') as Tree).get('hooks')).toEqual(new Map())
    expect((t.get('src') as Tree).has('.git')).toBe(false)
    expect(s.stats.refused).toBe(refused.length - 2)
    // And an ordinary write still lands.
    expect((await s.answer(req({ op: 'write', path: 'src/a.txt', off: 0, data: toB64(enc('ALPHA')) }))).err).toBeUndefined()
    await s.closeAll()
    expect(dec((t.get('src') as Tree).get('a.txt'))).toBe('ALPHA\n')
  })

  it('commits a write before the same file is read', async () => {
    const t = laptop()
    const s = new FolderServer('m', dirHandle(t), 'rw')
    await s.answer(req({ op: 'write', path: 'notes.md', off: 2, data: toB64(enc('NOTES')) }))
    const r = await s.answer(req({ op: 'read', path: 'notes.md', size: 100 }))
    expect(new TextDecoder().decode(fromB64(r.data!))).toBe('# NOTES\n')
  })
})

describe('protect', () => {
  it('names the same things the broker does', () => {
    expect(isProtected('.git/hooks/pre-commit')).toBe(true)
    expect(isProtected('a/b/.GIT/config')).toBe(true)
    expect(isProtected('.github/workflows/ci.yml')).toBe(false)
    expect(isProtected('.gitignore')).toBe(false)
    expect(isProtectedMove('x/.git')).toBe(true)
    expect(isProtectedMove('x/git')).toBe(false)
  })
})
