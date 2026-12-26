// Which of this browser's folders this tab is serving, and serving them.
//
// One tab serves each folder: a Web Lock named for the mount is held for
// as long as the tab serves it, and every other tab of this browser that
// has the folder queues on the same lock, so closing the serving tab
// hands the folder to the next one with nothing on the server deciding.
// A tab that cannot take it -- the handle needs permission again, which
// only a click can give -- says so through needs(), and the page shows a
// button.

import type { MountView } from '../../protocol/wire'
import { forgetMount, handles, permitted, type DirHandle } from './fsa'
import { FolderServer, type Req } from './serve'
import { MOUNTS_CHANGED } from './driver'

export type Serving = 'serving' | 'queued' | 'needs-permission' | 'needs-folder' | 'off'

interface Slot {
  view: MountView
  server?: FolderServer
  ws?: WebSocket
  state: Serving
  release?: () => void
  stopped?: boolean
}

const slots = new Map<string, Slot>()
const listeners = new Set<() => void>()
let version = 0

function changed() {
  version++
  for (const l of listeners) l()
}

export const mountHost = {
  subscribe(f: () => void) {
    listeners.add(f)
    return () => listeners.delete(f)
  },
  version: () => version,
  state: (id: string): Serving => slots.get(id)?.state ?? 'off',
  server: (id: string): FolderServer | undefined => slots.get(id)?.server,
  /** The folders the page last reported, so a view can draw before its fetch. */
  views: (): MountView[] => [...slots.values()].map((s) => s.view),
}

function set(slot: Slot, state: Serving) {
  if (slot.state !== state) {
    slot.state = state
    changed()
  }
}

/** Called with every list the page fetches: starts what is new, stops what ended. */
export function reconcileMounts(views: MountView[]) {
  const live = new Set<string>()
  for (const v of views) {
    if (!v.mine || v.kind !== 'live' || v.state === 'ended') continue
    live.add(v.id)
    const slot = slots.get(v.id)
    if (slot) {
      slot.view = v
      continue
    }
    const s: Slot = { view: v, state: 'off' }
    slots.set(v.id, s)
    void start(s)
  }
  for (const [id, s] of slots) {
    if (!live.has(id)) stop(s, views.some((v) => v.id === id && v.state === 'ended') || !views.some((v) => v.id === id))
  }
  changed()
}

/** After the folder's permission is given again in a click. */
export function resumeMount(id: string) {
  const s = slots.get(id)
  if (s && (s.state === 'needs-permission' || s.state === 'off')) void start(s)
}

async function start(s: Slot) {
  const h = await handles.get(s.view.id).catch(() => undefined)
  if (!h) return set(s, 'needs-folder')
  const mode = s.view.mode === 'rw' ? 'readwrite' : 'read'
  if (!(await permitted(h, mode))) return set(s, 'needs-permission')
  set(s, 'queued')
  // The lock is held by the promise below for as long as this tab serves.
  void navigator.locks.request(`vibepanel-mount-${s.view.id}`, () => {
    if (s.stopped) return Promise.resolve()
    return new Promise<void>((release) => {
      s.release = release
      serve(s, h)
    })
  })
}

function serve(s: Slot, h: DirHandle, attempt = 0) {
  if (s.stopped) return
  if (!s.server) {
    s.server = new FolderServer(s.view.id, h, s.view.mode)
    s.server.onChange = changed
  }
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const ws = new WebSocket(`${scheme}//${location.host}/ws/mount/${encodeURIComponent(s.view.id)}`)
  s.ws = ws
  ws.onopen = () => {
    attempt = 0
    set(s, 'serving')
  }
  ws.onmessage = async (ev) => {
    let r: Req
    try {
      r = JSON.parse(String(ev.data)) as Req
    } catch {
      return
    }
    const resp = await s.server!.answer(r)
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(resp))
    changed()
  }
  ws.onclose = (ev) => {
    if (s.stopped) return
    if (ev.reason.startsWith('ended') || ev.code === 1008) {
      stop(s, true)
      return
    }
    set(s, 'queued')
    // The panel restarting, or the network: try again, slower each time.
    const wait = Math.min(15000, 500 * 2 ** attempt)
    setTimeout(() => serve(s, h, attempt + 1), wait)
  }
}

function stop(s: Slot, ended: boolean) {
  s.stopped = true
  s.ws?.close()
  void s.server?.closeAll()
  s.release?.()
  slots.delete(s.view.id)
  // The backups go when the folder is unmounted, not when a tab closes.
  if (ended) void forgetMount(s.view.id)
  changed()
}

// Before the tab goes: commit open writes, so a half-written file is not
// left in the browser's swap file.
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    for (const s of slots.values()) void s.server?.closeAll()
  })
}

/** Tells every list on the page to fetch again now. */
export function mountsChanged() {
  window.dispatchEvent(new Event(MOUNTS_CHANGED))
}
