import { useCallback, useEffect, useRef, useState } from 'react'
import { Globe, Folder, TriangleAlert } from 'lucide-react'

import { api, ConflictError, GLOBAL_NOTE } from '../../protocol/api'
import type { PanelSocket } from '../../protocol/socket'
import { t, useLang } from '../../i18n'
import { formatAgo } from './ago'

/** How long typing has to pause before a save goes out. */
const SAVE_DEBOUNCE_MS = 800

/**
 * Browser `fetch(..., { keepalive: true })` enforces a 64 KiB body cap across
 * all pending requests; notes larger than this use an ordinary fetch instead of
 * deterministically failing to save.
 */
const KEEPALIVE_MAX_BYTES = 60 * 1024

/**
 * A project's scratchpad (or the panel-wide global scratchpad).
 *
 * Saves on a pause rather than behind a button: a note you have to remember to
 * save is a note you lose. The status line says plainly whether what is on
 * screen has reached the server, because "did that save?" is otherwise
 * unanswerable.
 */
export function Notes({
  projectId,
  socket,
  onToggleScope,
}: {
  projectId: string
  socket: PanelSocket
  onToggleScope?: () => void
}) {
  // Repaint when the language changes. Without this the strings are
  // resolved once and a switch needs a reload to be believed.
  useLang()
  const isGlobal = projectId === GLOBAL_NOTE
  const [content, setContent] = useState('')
  const [status, setStatus] = useState<
    'loading' | 'saved' | 'saving' | 'dirty' | 'error' | 'conflict'
  >('loading')
  const [error, setError] = useState<string | null>(null)
  // When the server last wrote this note, and one clock to read it against.
  // `updatedAt` arrives with every load and every save and was dropped on the
  // floor by both — so the status line could say "saved" and not say *when*,
  // which is the whole question when a note has been open in two windows.
  const [updatedAt, setUpdatedAt] = useState(0)
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  const timer = useRef(0)
  // The text a scheduled save is going to write, kept outside React state so
  // the flush below can reach it from an unmount or an unload, when there is
  // no render left to read it from.
  const queued = useRef<string | null>(null)
  // What the server last confirmed, so a save that changes nothing is skipped.
  const saved = useRef('')
  // The revision the current text is based on. Sent with every save so the
  // server can refuse a write that would land on top of someone else's.
  const base = useRef(0)
  const statusRef = useRef(status)
  useEffect(() => {
    statusRef.current = status
  })

  // Stateful save while the document is still alive (debounce expiry and
  // tab-backgrounding via `visibilitychange`). Using stateless `flush(true)` on
  // `visibilitychange` left `base.current` behind the server's new revision —
  // causing a self-inflicted 409 Conflict the moment the user switched back to
  // the tab and typed again — and hit the 64 KiB `keepalive` cap on long notes.
  const saveNow = useCallback(
    (next: string) => {
      window.clearTimeout(timer.current)
      queued.current = null
      if (next === saved.current) {
        setStatus('saved')
        return
      }
      setStatus('saving')
      void api
        .saveNote(projectId, next, base.current)
        .then((note) => {
          saved.current = next
          base.current = note.rev
          setUpdatedAt(note.updatedAt)
          setNow(Math.floor(Date.now() / 1000))
          setError(null)
          // Only clear the indicator if nothing was typed while the request
          // was in flight; otherwise it would claim saved while dirty.
          setStatus((s) => (s === 'saving' ? 'saved' : s))
        })
        .catch((e: unknown) => {
          if (e instanceof ConflictError) {
            // Somebody else wrote while this text was being typed. Keeping
            // the local text on screen is the only safe move — it is the
            // thing that has not been stored anywhere — so the note is left
            // alone and the status line says what happened.
            base.current = e.current.rev
            saved.current = e.current.content
            setError(null)
            setStatus('conflict')
            return
          }
          setError(e instanceof Error ? e.message : String(e))
          setStatus('error')
        })
    },
    [projectId],
  )

  // Stateless flush for component unmount (`unloading = false`) or document
  // teardown (`pagehide`, `unloading = true`). Only uses `keepalive` when
  // unloading and the payload fits comfortably inside the 64 KiB browser cap.
  const flush = useCallback(
    (unloading: boolean) => {
      const text = queued.current
      queued.current = null
      window.clearTimeout(timer.current)
      if (text === null || text === saved.current) return
      const keepalive = unloading && new Blob([text]).size < KEEPALIVE_MAX_BYTES
      void api.saveNote(projectId, text, base.current, keepalive).catch((e: unknown) => {
        console.warn('vibepanel: a note could not be saved on the way out',
          e instanceof Error ? e.message : e)
      })
    },
    [projectId],
  )

  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === 'hidden' && queued.current !== null) {
        saveNow(queued.current)
      }
    }
    const onPageHide = () => flush(true)
    window.addEventListener('pagehide', onPageHide)
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      document.removeEventListener('visibilitychange', onHidden)
    }
  }, [flush, saveNow])

  // No reset to 'loading' here: the caller keys this component by project, so
  // a different project is a fresh instance whose initial state already is
  // 'loading'. Resetting from an effect would also render one frame showing
  // the previous project's note.
  useEffect(() => {
    let ignore = false
    api
      .note(projectId)
      .then((note) => {
        if (ignore) return
        saved.current = note.content
        base.current = note.rev
        setUpdatedAt(note.updatedAt)
        setNow(Math.floor(Date.now() / 1000))
        setContent(note.content)
        setStatus('saved')
      })
      .catch((e: unknown) => {
        if (ignore) return
        setError(e instanceof Error ? e.message : String(e))
        setStatus('error')
      })
    return () => {
      ignore = true
      flush(false)
    }
  }, [projectId, flush])

  // Another viewer wrote. Adopt it when there is nothing local to lose;
  // otherwise leave the text alone — overwriting a half-typed paragraph with
  // somebody else's is exactly the failure this is meant to prevent.
  useEffect(() => {
    return socket.onPanelChange((pid, kind) => {
      if (pid !== projectId || kind !== 'note') return
      if (statusRef.current !== 'saved') return
      void api
        .note(projectId)
        .then((note) => {
          if (statusRef.current !== 'saved') return
          saved.current = note.content
          base.current = note.rev
          setUpdatedAt(note.updatedAt)
          setNow(Math.floor(Date.now() / 1000))
          setContent(note.content)
        })
        .catch(() => {
          /* the next edit or reload will pick it up */
        })
    })
  }, [projectId, socket])

  const scheduleSave = useCallback(
    (next: string) => {
      window.clearTimeout(timer.current)
      queued.current = next
      timer.current = window.setTimeout(() => {
        saveNow(next)
      }, SAVE_DEBOUNCE_MS)
    },
    [saveNow],
  )

  const label: Record<typeof status, string> = {
    loading: t('notes.loading'),
    saving: t('notes.saving'),
    saved: t('notes.saved'),
    dirty: t('notes.unsaved'),
    error: error ?? t('notes.error'),
    conflict: error ?? t('notes.conflict'),
  }

  const placeholder = isGlobal ? t('notes.globalPlaceholder') : t('notes.placeholder')
  const toggleScope =
    onToggleScope ??
    (() => {
      document.getElementById('panel-tab-notes')?.click()
    })

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="notes">
      <textarea
        value={content}
        disabled={status === 'loading'}
        onChange={(e) => {
          setContent(e.target.value)
          setStatus('dirty')
          scheduleSave(e.target.value)
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        spellCheck={false}
        className="min-h-0 flex-1 resize-none bg-transparent px-3 py-2 text-vp-base leading-relaxed text-ink outline-none placeholder:text-ink-2"
      />
      <div
        data-testid="notes-status"
        data-status={status}
        className="tabular flex shrink-0 items-center justify-between gap-2 px-3 py-1 text-vp-xs text-ink-2"
      >
        <span className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            data-testid="notes-scope"
            data-scope={isGlobal ? 'global' : 'project'}
            onClick={toggleScope}
            title={t('notes.scopeToggle')}
            aria-label={t('notes.scopeToggle')}
            className="vp-press vp-tap inline-flex items-center gap-1 rounded-md border border-hairline bg-surface-2 px-1.5 py-0.5 text-vp-xs text-ink-2 transition-colors duration-150 hover:text-ink"
          >
            {isGlobal ? <Globe size={10} aria-hidden="true" /> : <Folder size={10} aria-hidden="true" />}
            <span>{isGlobal ? t('notes.scopeGlobal') : t('notes.scopeProject')}</span>
          </button>
          {content.length > 0 && (
            <span>
              {t('notes.chars', { n: content.length.toLocaleString() })}
              {' · '}
              {t('notes.lines', { n: content.split('\n').length.toLocaleString() })}
            </span>
          )}
        </span>
        <span
          className="inline-flex min-w-0 items-center gap-1 truncate"
          title={label[status]}
          style={{
            color:
              status === 'conflict' || status === 'error'
                ? 'var(--vp-state-waiting)'
                : 'var(--vp-ink-2)',
          }}
        >
          {(status === 'conflict' || status === 'error') && (
            <TriangleAlert size={11} aria-hidden="true" className="shrink-0" />
          )}
          <span className="min-w-0 truncate">
            {label[status]}
            {status === 'saved' && updatedAt > 0 && (
              <span className="text-ink-2"> · {formatAgo(updatedAt, now)}</span>
            )}
          </span>
        </span>
      </div>
    </div>
  )
}
