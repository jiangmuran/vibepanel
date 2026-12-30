import { useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, Search } from 'lucide-react'

import { t } from '../../i18n'
import { isEnter } from '../enter'
import { errorText } from '../../protocol/api'
import type { MessageGraph, SessionState } from '../../protocol/wire'
import { Presence } from '../Presence'
import { StateDot } from '../StateDot'
import { INPUT } from '../pages/bits'
import { safeText } from '../text'
import { useDialogFocus } from '../useDialogFocus'
import { groupSessions, type GraphSession } from './model'
import { agentName } from './words'

/**
 * Pick a session: a search over every running one, grouped under its
 * project, the subject's own project first. A row that cannot be picked
 * stays in the list and says why, so nobody wonders where it went.
 *
 * Built like the share dialog: a title that says what is being done, the
 * choice, then what happens below, and the button that does it.
 */
export function SessionPicker({
  open,
  graph,
  title,
  lead,
  firstProject,
  blockedWhy,
  noteLabel,
  confirm,
  onPick,
  onClose,
}: {
  open: boolean
  graph: MessageGraph
  title: string
  lead?: string
  firstProject?: string
  /** Why a row cannot be picked, or null. */
  blockedWhy: (s: GraphSession) => string | null
  /** With a label, a line of text goes with the choice. */
  noteLabel?: string
  confirm: string
  onPick: (s: GraphSession, note: string) => Promise<void> | void
  onClose: () => void
}) {
  return createPortal(
    <Presence show={open}>
      {open && (
        <Panel
          graph={graph}
          title={title}
          lead={lead}
          firstProject={firstProject}
          blockedWhy={blockedWhy}
          noteLabel={noteLabel}
          confirm={confirm}
          onPick={onPick}
          onClose={onClose}
        />
      )}
    </Presence>,
    document.body,
  )
}

function Panel({
  graph,
  title,
  lead,
  firstProject,
  blockedWhy,
  noteLabel,
  confirm,
  onPick,
  onClose,
}: Omit<Parameters<typeof SessionPicker>[0], 'open'>) {
  const ref = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  useDialogFocus(ref, onClose)
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const groups = useMemo(() => groupSessions(graph, query, firstProject), [graph, query, firstProject])
  const open = groups.flatMap((g) => g.sessions).filter((s) => blockedWhy(s) === null)
  const chosen = graph.sessions.find((s) => s.id === picked) ?? null

  const go = () => {
    if (!chosen || busy) return
    setBusy(true)
    setError('')
    Promise.resolve(onPick(chosen, note.trim()))
      .then(onClose)
      .catch((e: unknown) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }

  // The arrows walk the rows that can be picked, from the search box too.
  const move = (step: number) => {
    if (open.length === 0) return
    const at = open.findIndex((s) => s.id === picked)
    const next = open[(at + step + open.length) % open.length]
    setPicked(next.id)
    list.current?.querySelector<HTMLElement>(`[data-session="${next.id}"]`)?.scrollIntoView({ block: 'nearest' })
  }
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      move(1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      move(-1)
    } else if (isEnter(e) && chosen && !(e.target instanceof HTMLTextAreaElement)) {
      e.preventDefault()
      go()
    }
  }

  return (
    <div className="vp-backdrop vp-scrim fixed inset-0 z-50 flex items-center justify-center p-4" onClick={busy ? undefined : onClose}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby="vp-msg-pick-title"
        data-vp-modal="msg-pick"
        data-testid="msg-picker"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onKey}
        className="vp-panel-in flex max-h-[min(42rem,100%)] w-full max-w-md flex-col overflow-hidden rounded-vp border border-hairline bg-surface shadow-xl"
      >
        <div className="flex flex-col gap-3 px-4 pt-4 pb-3">
          <h2 id="vp-msg-pick-title" className="text-vp-md font-medium text-ink">
            {title}
          </h2>
          {lead && <p className="text-vp-sm leading-relaxed text-ink-2">{lead}</p>}
          <label className="vp-compose-pill flex h-9 items-center gap-2 rounded-vp border border-hairline-strong bg-bg px-2.5">
            <Search size={14} aria-hidden="true" className="shrink-0 text-ink-3" />
            <input
              autoFocus
              data-testid="msg-picker-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('msg.search')}
              aria-label={t('msg.search')}
              className="vp-compose-field min-w-0 flex-1 bg-transparent text-vp-base text-ink outline-none placeholder:text-ink-3"
            />
          </label>
        </div>
        <div ref={list} role="listbox" aria-label={title} className="min-h-0 flex-1 overflow-y-auto border-y border-hairline px-2 py-2">
          {groups.length === 0 && <p className="px-2 py-6 text-center text-vp-sm text-ink-3">{t('msg.searchNone')}</p>}
          {groups.map(({ project, sessions }) => (
            <section key={project.id} data-testid="msg-picker-project" className="mb-2 last:mb-0">
              <h3 className="px-2 pt-1 pb-1 text-vp-xs font-semibold tracking-wide text-ink-3 uppercase">{safeText(project.name)}</h3>
              <ul>
                {sessions.map((s) => {
                  const why = blockedWhy(s)
                  const on = s.id === picked
                  return (
                    <li key={s.id}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={on}
                        aria-disabled={why !== null || undefined}
                        data-testid="msg-picker-row"
                        data-session={s.id}
                        data-blocked={why !== null || undefined}
                        disabled={why !== null}
                        onClick={() => setPicked(s.id)}
                        onDoubleClick={() => why === null && go()}
                        className={`flex min-h-11 w-full min-w-0 items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors duration-100 ease-vp ${
                          on ? 'bg-accent/10 ring-1 ring-accent' : why ? 'cursor-default opacity-60' : 'hover:bg-surface-2'
                        }`}
                      >
                        <span className="flex w-4 shrink-0 justify-center">
                          <StateDot state={s.state as SessionState} size={9} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-vp-base text-ink">{safeText(s.title) || t('msg.untitled')}</span>
                          <span className="block truncate text-vp-xs text-ink-3">{why ?? agentName(s.agent)}</span>
                        </span>
                        {on && <Check size={15} aria-hidden="true" className="shrink-0 text-accent" />}
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>
          ))}
        </div>
        <div className="flex flex-col gap-2 bg-bg/40 px-4 py-3">
          {noteLabel && (
            <textarea
              data-testid="msg-picker-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              rows={2}
              maxLength={500}
              placeholder={noteLabel}
              aria-label={noteLabel}
              className={`${INPUT} resize-none`}
            />
          )}
          {error && (
            <p role="alert" className="text-vp-sm text-danger-ink">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} disabled={busy} className="vp-outline h-8 px-3 text-vp-sm">
              {t('msg.cancel')}
            </button>
            <button
              type="button"
              data-testid="msg-picker-go"
              disabled={!chosen || busy}
              onClick={go}
              className="vp-primary h-8 px-3 text-vp-sm disabled:opacity-40"
            >
              {confirm}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
