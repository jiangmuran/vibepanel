// Folders from the browser's machine, in a project (docs/client-mounts.md).
//
// MountsSection is the files panel's list of a project's folders and
// MountDialog is how one is added; driver.tsx keeps this tab serving them,
// and this file is its own chunk, fetched when the files panel draws. The words are the
// facts a person decides on -- who can read it, what can change, what
// ends it -- and nothing else.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  Circle,
  CircleCheck,
  CircleDot,
  Eye,
  History,
  Laptop,
  Pencil,
  RotateCcw,
  TriangleAlert,
  Unplug,
  X,
} from 'lucide-react'

import { api } from '../../protocol/api'
import type { MountChanges, MountMode, MountView } from '../../protocol/wire'
import { t, useLang, type Key } from '../../i18n'
import { confirmThen } from '../ask'
import { safeText } from '../text'
import { useDialogFocus } from '../useDialogFocus'
import { askPermission, canServeLive, directoryPicker, handles, undoLog, type DirHandle, type UndoEntry } from './fsa'
import { mountHost, mountsChanged, resumeMount, type Serving } from './host'
import { walk } from './serve'
import { MOUNTS_CHANGED } from './driver'

function useHost() {
  return useSyncExternalStore(mountHost.subscribe, mountHost.version)
}

// ─── state, as a shape and a word ────────────────────────────────────────

type Shown = 'live' | 'copy' | 'waiting' | 'stalled' | 'needs' | 'elsewhere' | 'ended'

/** What one folder is, from this tab's point of view. */
function shown(m: MountView, serving: Serving): Shown {
  if (m.state === 'ended') return 'ended'
  if (m.kind === 'snapshot') return m.state === 'connecting' ? 'waiting' : 'copy'
  if (m.mine && (serving === 'needs-permission' || serving === 'needs-folder')) return 'needs'
  if (m.state === 'live') return m.mine ? 'live' : 'elsewhere'
  if (m.state === 'stalled') return 'stalled'
  return 'waiting'
}

const SHAPE: Record<Shown, { icon: typeof Circle; tone: string; word: Key }> = {
  live: { icon: CircleCheck, tone: 'text-accent', word: 'mnt.state.live' },
  copy: { icon: CircleCheck, tone: 'text-accent', word: 'mnt.state.copy' },
  elsewhere: { icon: CircleDot, tone: 'text-ink-2', word: 'mnt.state.elsewhere' },
  waiting: { icon: Circle, tone: 'text-ink-3', word: 'mnt.state.waiting' },
  stalled: { icon: TriangleAlert, tone: 'text-warn-ink', word: 'mnt.state.stalled' },
  needs: { icon: TriangleAlert, tone: 'text-warn-ink', word: 'mnt.state.needs' },
  ended: { icon: Circle, tone: 'text-ink-3', word: 'mnt.state.ended' },
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1 << 20) return `${(n / 1024).toFixed(0)} KB`
  if (n < 1 << 30) return `${(n / (1 << 20)).toFixed(1)} MB`
  return `${(n / (1 << 30)).toFixed(1)} GB`
}

// ─── the files panel's section ───────────────────────────────────────────

export function MountsSection({ projectId, onOpen }: { projectId: string; onOpen?: (path: string) => void }) {
  useLang()
  useHost()
  const [list, setList] = useState<MountView[] | null>(null)
  const [adding, setAdding] = useState(false)
  const [changes, setChanges] = useState<MountView | null>(null)
  const [live, setLive] = useState(true)
  const [why, setWhy] = useState('')

  const load = useCallback(() => {
    api
      .mounts(projectId)
      .then((st) => {
        setList(st.mounts.filter((m) => m.state !== 'ended'))
        setLive(st.live)
        setWhy(st.why ?? '')
      })
      .catch(() => setList([]))
  }, [projectId])

  useEffect(() => {
    load()
    const id = setInterval(load, 5000)
    window.addEventListener(MOUNTS_CHANGED, load)
    return () => {
      clearInterval(id)
      window.removeEventListener(MOUNTS_CHANGED, load)
    }
  }, [load])

  return (
    <section data-testid="mounts" className="border-b border-hairline px-2 py-1.5">
      <div className="flex items-center gap-2 px-1">
        <Laptop size={13} className="shrink-0 text-ink-3" aria-hidden="true" />
        <h3 className="min-w-0 flex-1 truncate text-vp-xs font-semibold tracking-wide text-ink-3 uppercase">
          {t('mnt.section')}
        </h3>
        <button
          type="button"
          data-testid="mount-add"
          onClick={() => setAdding(true)}
          className="vp-control text-vp-xs"
          title={t('mnt.add')}
        >
          {t('mnt.addShort')}
        </button>
      </div>
      {list && list.length > 0 && (
        <ul className="mt-1">
          {list.map((m) => (
            <MountRow
              key={m.id}
              m={m}
              onOpen={onOpen}
              onChanges={() => setChanges(m)}
              onEnded={() => {
                mountsChanged()
                load()
              }}
            />
          ))}
        </ul>
      )}
      {adding && (
        <MountDialog
          projectId={projectId}
          live={live}
          why={why}
          taken={(list ?? []).map((m) => m.name)}
          onClose={() => setAdding(false)}
          onDone={() => {
            setAdding(false)
            mountsChanged()
            load()
          }}
        />
      )}
      {changes && <ChangesDialog m={changes} onClose={() => setChanges(null)} />}
    </section>
  )
}

function MountRow({
  m,
  onOpen,
  onChanges,
  onEnded,
}: {
  m: MountView
  onOpen?: (path: string) => void
  onChanges: () => void
  onEnded: () => void
}) {
  const serving = mountHost.state(m.id)
  const s = shown(m, serving)
  const Shape = SHAPE[s].icon
  const [busy, setBusy] = useState(false)
  const stats =
    m.kind === 'live'
      ? t('mnt.stats', { reads: m.reads.toLocaleString(), writes: m.writes.toLocaleString(), bytes: fmtBytes(m.bytesRead + m.bytesWritten) })
      : ''
  return (
    <li data-testid="mount-row" data-mount={m.name} data-state={s} className="group rounded-md px-1 py-1 hover:bg-surface-2">
      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid="mount-open"
          onClick={() => onOpen?.(`.client/${m.name}`)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <Shape size={13} className={`shrink-0 ${SHAPE[s].tone}`} aria-hidden="true" />
          <span className="min-w-0 truncate text-vp-sm text-ink">{safeText(m.name)}</span>
          <span
            data-testid="mount-mode"
            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-surface-2 px-1 py-0.5 text-vp-xs text-ink-2"
          >
            {m.mode === 'rw' ? <Pencil size={10} aria-hidden="true" /> : <Eye size={10} aria-hidden="true" />}
            {m.mode === 'rw' ? t('mnt.rwShort') : t('mnt.roShort')}
          </span>
        </button>
        {(m.mode === 'rw' || m.kind === 'snapshot') && m.mine && (
          <button type="button" data-testid="mount-changes" onClick={onChanges} className="vp-control" title={t('mnt.changes')}>
            <History size={13} />
          </button>
        )}
        <button
          type="button"
          data-testid="mount-end"
          disabled={busy}
          title={t('mnt.end')}
          onClick={() =>
            void confirmThen(
              {
                title: t('mnt.endTitle', { name: m.name }),
                body: m.kind === 'live' ? t('mnt.endBodyLive') : t('mnt.endBodyCopy'),
                confirm: t('mnt.end'),
                cancel: t('agents.cancel'),
                destructive: true,
              },
              async () => {
                setBusy(true)
                try {
                  await api.endMount(m.id)
                  onEnded()
                } finally {
                  setBusy(false)
                }
              },
            )
          }
          className="vp-control"
        >
          <Unplug size={13} />
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 pl-[21px] text-vp-xs text-ink-2">
        <span data-testid="mount-state">{t(SHAPE[s].word)}</span>
        {stats && <span className="tabular">{stats}</span>}
        {m.refused > 0 && <span className="text-warn-ink">{t('mnt.refused', { n: m.refused })}</span>}
        {s === 'needs' && serving === 'needs-permission' && (
          <ResumeButton m={m} />
        )}
        {s === 'needs' && serving === 'needs-folder' && <span>{t('mnt.needsFolder')}</span>}
      </div>
    </li>
  )
}

function ResumeButton({ m }: { m: MountView }) {
  return (
    <button
      type="button"
      data-testid="mount-resume"
      className="text-vp-xs text-accent underline underline-offset-2"
      onClick={async () => {
        const h = await handles.get(m.id)
        if (h && (await askPermission(h, m.mode === 'rw' ? 'readwrite' : 'read'))) resumeMount(m.id)
      }}
    >
      {t('mnt.resume')}
    </button>
  )
}

// ─── adding one ──────────────────────────────────────────────────────────

type Step = 'choose' | 'mounting' | 'copying' | 'error'

function MountDialog({
  projectId,
  live,
  why,
  taken: initialTaken,
  onClose,
  onDone,
}: {
  projectId: string
  live: boolean
  why: string
  taken: string[]
  onClose: () => void
  onDone: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useDialogFocus(ref, onClose)
  const [mode, setMode] = useState<MountMode>('ro')
  const [step, setStep] = useState<Step>('choose')
  const [error, setError] = useState('')
  const [copied, setCopied] = useState({ files: 0, bytes: 0, skipped: 0 })
  const picker = directoryPicker()
  // Live wants the server's FUSE and this browser's picker and locks; a copy
  // wants only a picker.
  const asCopy = !live || !canServeLive()
  const usable = picker !== null

  // Kept for "make a copy instead", so a failed live mount does not ask
  // for the folder twice.
  const [picked, setPicked] = useState<DirHandle | null>(null)
  const [failed, setFailed] = useState(false)

  const make = async (h: DirHandle, copy: boolean) => {
    // Names in use now, not when the section last fetched: a mount that
    // just failed has freed its name.
    const taken = await api
      .mounts(projectId)
      .then((st) => st.mounts.filter((m) => m.state !== 'ended').map((m) => m.name))
      .catch(() => initialTaken)
    let name = h.name.replace(/[^A-Za-z0-9\p{Script=Han}._ -]/gu, '-').replace(/^[^A-Za-z0-9\p{Script=Han}]+/u, '').slice(0, 40) || 'folder'
    for (let i = 2; taken.includes(name); i++) name = `${h.name.slice(0, 36)}-${i}`
    try {
      const m = await api.createMount(projectId, name, mode, copy)
      await handles.put(m.id, h)
      if (m.kind === 'snapshot') {
        setStep('copying')
        let files = 0
        let bytes = 0
        let skipped = 0
        for await (const it of walk(h)) {
          if ('skipped' in it) {
            skipped++
            setCopied({ files, bytes, skipped })
            continue
          }
          await api.snapshotPut(m.id, it.path, it.file)
          files++
          bytes += it.file.size
          setCopied({ files, bytes, skipped })
        }
        await api.snapshotDone(m.id)
        onDone()
        return
      }
      // Live: the panel ends a mount the server could not make within
      // fifteen seconds, with the reason. Wait for one or the other here,
      // so a failure is said in this dialog and not by a row vanishing.
      setStep('mounting')
      mountsChanged()
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 500))
        const now = (await api.mounts(projectId)).mounts.find((x) => x.id === m.id)
        if (now?.state === 'live') {
          onDone()
          return
        }
        if (!now || now.state === 'ended') {
          setFailed(true)
          setStep('error')
          setError(t('mnt.failed'))
          return
        }
      }
      onDone()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setStep('error')
    }
  }

  const pick = async () => {
    if (!picker) return
    let h: DirHandle
    try {
      h = await picker({ mode: mode === 'rw' ? 'readwrite' : 'read', id: 'vibepanel-mount' })
    } catch {
      return // cancelled
    }
    setPicked(h)
    await make(h, asCopy)
  }

  return createPortal(
    <div
      className="vp-backdrop vp-scrim fixed inset-0 z-40 flex items-center justify-center p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && step !== 'copying' && step !== 'mounting') onClose()
      }}
    >
      <div
        ref={ref}
        data-vp-modal="mount-add"
        data-testid="mount-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('mnt.add')}
        className="vp-panel-in @container flex max-h-full w-full max-w-lg flex-col overflow-hidden rounded-vp-lg border border-hairline bg-surface shadow-xl"
      >
        <header className="flex items-center gap-2 border-b border-hairline px-4 py-2.5">
          <Laptop size={15} className="shrink-0 text-ink-2" aria-hidden="true" />
          <h2 className="min-w-0 flex-1 truncate text-vp-md font-medium text-ink">{t('mnt.add')}</h2>
          <button type="button" onClick={onClose} disabled={step === 'copying' || step === 'mounting'} aria-label={t('agents.cancel')} className="vp-control">
            <X size={14} />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {!usable && (
            <p data-testid="mount-unsupported" className="mb-3 flex items-start gap-2 text-vp-sm text-warn-ink">
              <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
              {t('mnt.unsupported')}
            </p>
          )}
          {usable && asCopy && (
            <p data-testid="mount-copy-note" className="mb-3 flex items-start gap-2 text-vp-sm text-ink-2">
              <CircleDot size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span>
                {t('mnt.copyNote')}
                {why && <span className="block text-vp-xs text-ink-3">{safeText(why)}</span>}
              </span>
            </p>
          )}
          {step === 'choose' && (
            <div role="radiogroup" aria-label={t('mnt.mode')} className="grid gap-2 @md:grid-cols-2">
              <ModeCard
                on={mode === 'ro'}
                onPick={() => setMode('ro')}
                icon={Eye}
                title={t('mnt.ro')}
                body={asCopy ? t('mnt.roCopyBody') : t('mnt.roBody')}
                testid="mount-mode-ro"
              />
              <ModeCard
                on={mode === 'rw'}
                onPick={() => setMode('rw')}
                icon={Pencil}
                title={t('mnt.rw')}
                body={asCopy ? t('mnt.rwCopyBody') : t('mnt.rwBody')}
                warn={!asCopy}
                testid="mount-mode-rw"
              />
            </div>
          )}
          {step === 'choose' && (
            <ul className="mt-3 space-y-1 text-vp-sm text-ink-2">
              <li className="flex gap-2">
                <span aria-hidden="true">·</span>
                {t('mnt.factWhere')}
              </li>
              <li className="flex gap-2">
                <span aria-hidden="true">·</span>
                {t('mnt.factWho')}
              </li>
              {!asCopy && (
                <li className="flex gap-2">
                  <span aria-hidden="true">·</span>
                  {t('mnt.factEnds')}
                </li>
              )}
              {mode === 'rw' && !asCopy && (
                <li className="flex gap-2">
                  <span aria-hidden="true">·</span>
                  {t('mnt.factProtected')}
                </li>
              )}
            </ul>
          )}
          {step === 'copying' && (
            <p data-testid="mount-copying" className="tabular text-vp-sm text-ink">
              {t('mnt.copying', { files: copied.files.toLocaleString(), bytes: fmtBytes(copied.bytes) })}
              {copied.skipped > 0 && <span className="block text-vp-xs text-ink-2">{t('mnt.skipped', { n: copied.skipped })}</span>}
            </p>
          )}
          {step === 'mounting' && (
            <p data-testid="mount-mounting" className="text-vp-sm text-ink-2">
              {t('mnt.mounting')}
            </p>
          )}
          {step === 'error' && (
            <p data-testid="mount-error" className="flex items-start gap-2 text-vp-sm text-warn-ink">
              <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
              {safeText(error)}
            </p>
          )}
        </div>
        <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-hairline px-4 py-2.5">
          <button type="button" onClick={onClose} disabled={step === 'copying' || step === 'mounting'} className="vp-outline text-vp-sm">
            {t('agents.cancel')}
          </button>
          {step === 'error' && failed && picked && (
            <button
              type="button"
              data-testid="mount-as-copy"
              onClick={() => {
                setFailed(false)
                void make(picked, true)
              }}
              className="vp-primary text-vp-sm"
            >
              {t('mnt.asCopy')}
            </button>
          )}
          {step === 'choose' && (
            <button type="button" data-testid="mount-pick" disabled={!usable} onClick={() => void pick()} className="vp-primary text-vp-sm">
              {t('mnt.pick')}
            </button>
          )}
        </footer>
      </div>
    </div>,
    document.body,
  )
}

function ModeCard({
  on,
  onPick,
  icon: Icon,
  title,
  body,
  warn,
  testid,
}: {
  on: boolean
  onPick: () => void
  icon: typeof Eye
  title: string
  body: string
  warn?: boolean
  testid: string
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      data-testid={testid}
      onClick={onPick}
      className={`flex items-start gap-2 rounded-vp border p-2.5 text-left ${on ? 'border-accent bg-accent/10' : 'border-hairline hover:bg-surface-2'}`}
    >
      {on ? <CircleCheck size={14} className="mt-0.5 shrink-0 text-accent" aria-hidden="true" /> : <Circle size={14} className="mt-0.5 shrink-0 text-ink-3" aria-hidden="true" />}
      <span className="min-w-0">
        <span className="flex items-center gap-1.5 text-vp-sm font-medium text-ink">
          <Icon size={12} aria-hidden="true" />
          {title}
        </span>
        <span className={`mt-0.5 block text-vp-xs ${warn ? 'text-warn-ink' : 'text-ink-2'}`}>{body}</span>
      </span>
    </button>
  )
}

// ─── what changed ────────────────────────────────────────────────────────

function ChangesDialog({ m, onClose }: { m: MountView; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useDialogFocus(ref, onClose)
  useHost()
  const [local, setLocal] = useState<UndoEntry[]>([])
  const [remote, setRemote] = useState<MountChanges | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const v = mountHost.version()

  useEffect(() => {
    let ignore = false
    if (m.kind === 'live') {
      void undoLog.all(m.id).then((l) => {
        if (!ignore) setLocal(l)
      })
    }
    api
      .mountChanges(m.id)
      .then((c) => {
        if (!ignore) setRemote(c)
      })
      .catch(() => {})
    return () => {
      ignore = true
    }
  }, [m.id, m.kind, v])

  const undo = async (e: UndoEntry) => {
    const srv = mountHost.server(m.id)
    if (!srv) {
      setError(t('mnt.undoNeedsServing'))
      return
    }
    setBusy(e.key)
    try {
      await srv.undo(e)
      setLocal(await undoLog.all(m.id))
    } catch {
      setError(t('mnt.undoFailed', { path: e.path }))
    } finally {
      setBusy('')
    }
  }

  // A copy's change, brought back to the folder on this computer.
  const bringBack = async (path: string, change: string) => {
    setBusy(path)
    try {
      const h = await handles.get(m.id)
      if (!h || !(await askPermission(h, 'readwrite'))) throw new Error('permission')
      const segs = path.split('/')
      let d: FileSystemDirectoryHandle = h
      for (const s of segs.slice(0, -1)) d = await d.getDirectoryHandle(s, { create: change !== 'removed' })
      const name = segs[segs.length - 1]
      if (change === 'removed') await d.removeEntry(name)
      else {
        const blob = await api.snapshotGet(m.id, path)
        const w = await (await d.getFileHandle(name, { create: true })).createWritable()
        await w.write(blob)
        await w.close()
      }
      setRemote((r) => (r ? { ...r, changed: r.changed?.filter((c) => c.path !== path) } : r))
    } catch {
      setError(t('mnt.bringFailed', { path }))
    } finally {
      setBusy('')
    }
  }

  const word: Record<string, Key> = {
    write: 'mnt.op.write',
    create: 'mnt.op.create',
    mkdir: 'mnt.op.mkdir',
    remove: 'mnt.op.remove',
    rename: 'mnt.op.rename',
    added: 'mnt.op.create',
    changed: 'mnt.op.write',
    removed: 'mnt.op.remove',
  }

  const refusedLog = (remote?.log ?? []).filter((c) => c.err === 'EACCES')

  return createPortal(
    <div
      className="vp-backdrop vp-scrim fixed inset-0 z-40 flex items-center justify-center p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={ref}
        data-vp-modal="mount-changes"
        data-testid="mount-changes-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('mnt.changesTitle', { name: m.name })}
        className="vp-panel-in flex max-h-full w-full max-w-xl flex-col overflow-hidden rounded-vp-lg border border-hairline bg-surface shadow-xl"
      >
        <header className="flex items-center gap-2 border-b border-hairline px-4 py-2.5">
          <History size={15} className="shrink-0 text-ink-2" aria-hidden="true" />
          <h2 className="min-w-0 flex-1 truncate text-vp-md font-medium text-ink">{t('mnt.changesTitle', { name: m.name })}</h2>
          <button type="button" onClick={onClose} aria-label={t('agents.cancel')} className="vp-control">
            <X size={14} />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          <p className="mb-2 text-vp-xs text-ink-2">{m.kind === 'live' ? t('mnt.changesLive') : t('mnt.changesCopy')}</p>
          {error && <p className="mb-2 text-vp-sm text-warn-ink">{error}</p>}
          <ul data-testid="mount-change-list" className="divide-y divide-hairline">
            {m.kind === 'live' &&
              local.map((e) => (
                <li key={e.key} data-testid="mount-change" className="flex items-center gap-2 py-1.5">
                  <span className="w-14 shrink-0 text-vp-xs text-ink-2">{t(word[e.op])}</span>
                  <code className="min-w-0 flex-1 truncate font-mono text-vp-xs text-ink" title={e.path}>
                    {safeText(e.path)}
                    {e.to ? ` → ${safeText(e.to)}` : ''}
                  </code>
                  {e.undone ? (
                    <span className="shrink-0 text-vp-xs text-ink-3">{t('mnt.undone')}</span>
                  ) : e.unkept ? (
                    <span className="shrink-0 text-vp-xs text-ink-3" title={t('mnt.unkeptWhy')}>
                      {t('mnt.unkept')}
                    </span>
                  ) : (
                    <button
                      type="button"
                      data-testid="mount-undo"
                      disabled={busy !== ''}
                      onClick={() => void undo(e)}
                      className="vp-outline inline-flex shrink-0 items-center gap-1 text-vp-xs"
                    >
                      <RotateCcw size={11} aria-hidden="true" />
                      {t('mnt.undo')}
                    </button>
                  )}
                </li>
              ))}
            {m.kind === 'snapshot' &&
              (remote?.changed ?? []).map((c) => (
                <li key={c.path} data-testid="mount-change" className="flex items-center gap-2 py-1.5">
                  <span className="w-14 shrink-0 text-vp-xs text-ink-2">{t(word[c.change])}</span>
                  <code className="min-w-0 flex-1 truncate font-mono text-vp-xs text-ink" title={c.path}>
                    {safeText(c.path)}
                  </code>
                  {m.mode === 'rw' && (
                    <button
                      type="button"
                      data-testid="mount-bring"
                      disabled={busy !== ''}
                      onClick={() => void bringBack(c.path, c.change)}
                      className="vp-outline shrink-0 text-vp-xs"
                    >
                      {t('mnt.bring')}
                    </button>
                  )}
                </li>
              ))}
          </ul>
          {((m.kind === 'live' && local.length === 0) || (m.kind === 'snapshot' && (remote?.changed ?? []).length === 0)) && (
            <p data-testid="mount-no-changes" className="py-4 text-center text-vp-sm text-ink-3">
              {t('mnt.noChanges')}
            </p>
          )}
          {refusedLog.length > 0 && (
            <>
              <p className="mt-3 mb-1 text-vp-xs font-semibold tracking-wide text-ink-3 uppercase">{t('mnt.refusedTitle')}</p>
              <ul className="space-y-0.5">
                {refusedLog.slice(0, 50).map((c, i) => (
                  <li key={i} data-testid="mount-refused" className="flex items-center gap-2">
                    <TriangleAlert size={11} className="shrink-0 text-warn-ink" aria-hidden="true" />
                    <code className="min-w-0 truncate font-mono text-vp-xs text-ink-2">{safeText(c.to || c.path)}</code>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}
