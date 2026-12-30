import { useState } from 'react'
import { ChevronRight, Lock, Search, User } from 'lucide-react'

import { t } from '../../i18n'
import type { MessageGraph, SessionState } from '../../protocol/wire'
import { StateDot } from '../StateDot'
import { safeText } from '../text'
import { groupSessions, sameSelection, type PartyKey, type Selection } from './model'
import { HEARS_ICON, HEARS_TONE, agentName } from './words'

/**
 * Everyone a message can be between, grouped by project: you at the top,
 * then each project's running sessions under its name, a search over both.
 *
 * Projects because that is the boundary messages respect, and the one the
 * person thinks in: "the api session in agidev", never "the ninth row".
 */
export function Directory({
  graph,
  selected,
  ownerUnread,
  onSelect,
}: {
  graph: MessageGraph
  selected: Selection | null
  ownerUnread: number
  onSelect: (s: Selection) => void
}) {
  const [query, setQuery] = useState('')
  const groups = groupSessions(graph, query)
  const rowBase =
    'vp-press flex w-full min-w-0 items-center gap-2.5 rounded-md px-2.5 text-left transition-colors duration-100 ease-vp'
  const rowState = (on: boolean) => (on ? 'bg-surface-2 text-ink' : 'text-ink-2 hover:bg-surface-2/60 hover:text-ink')
  return (
    <nav data-testid="msg-directory" aria-label={t('grp.messages')} className="flex min-h-0 flex-1 flex-col">
      <div className="px-3 pt-3 pb-2">
        <label className="vp-compose-pill flex h-9 items-center gap-2 rounded-vp border border-hairline bg-bg px-2.5">
          <Search size={14} aria-hidden="true" className="shrink-0 text-ink-3" />
          <input
            data-testid="msg-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('msg.search')}
            aria-label={t('msg.search')}
            className="vp-compose-field min-w-0 flex-1 bg-transparent text-vp-base text-ink outline-none placeholder:text-ink-3"
          />
        </label>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <button
          type="button"
          data-testid="msg-party-owner"
          aria-current={sameSelection(selected, { kind: 'party', key: 'owner' }) || undefined}
          onClick={() => onSelect({ kind: 'party', key: 'owner' })}
          className={`${rowBase} h-11 ${rowState(sameSelection(selected, { kind: 'party', key: 'owner' }))}`}
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent text-accent-ink">
            <User size={13} aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-vp-base font-medium text-ink">{t('msg.you')}</span>
            <span className="block truncate text-vp-xs text-ink-3">{t('msg.yourInbox')}</span>
          </span>
          <Count n={ownerUnread} />
        </button>

        {groups.length === 0 && (
          <p data-testid="msg-search-none" className="px-2.5 py-6 text-center text-vp-sm text-ink-3">
            {graph.sessions.length === 0 ? t('msg.noSessions') : t('msg.searchNone')}
          </p>
        )}
        {groups.map(({ project, sessions }) => {
          const on = sameSelection(selected, { kind: 'project', id: project.id })
          return (
            <section key={project.id} data-testid="msg-project" data-project={project.id} className="mt-3">
              <button
                type="button"
                data-testid="msg-project-head"
                aria-current={on || undefined}
                onClick={() => onSelect({ kind: 'project', id: project.id })}
                className={`${rowBase} h-8 ${on ? 'bg-surface-2 text-ink' : 'text-ink-3 hover:text-ink'}`}
              >
                <span className="min-w-0 flex-1 truncate text-vp-xs font-semibold tracking-wide uppercase">{safeText(project.name)}</span>
                {project.reach === 'closed' && <Lock size={12} aria-label={t('msg.reach.closed')} className="shrink-0" />}
                <ChevronRight size={13} aria-hidden="true" className="shrink-0 opacity-60" />
              </button>
              <ul>
                {sessions.map((s) => {
                  const key: PartyKey = `s:${s.id}`
                  const here = sameSelection(selected, { kind: 'party', key })
                  const HearsIcon = HEARS_ICON[s.hears]
                  // Said in the list only where something is wrong that can
                  // be fixed: an agent that should hear and does not. A shell
                  // was never going to.
                  const trouble = s.hears === 'shared' || s.hears === 'silent'
                  return (
                    <li key={s.id}>
                      <button
                        type="button"
                        data-testid="msg-party"
                        data-session={s.id}
                        aria-current={here || undefined}
                        onClick={() => onSelect({ kind: 'party', key })}
                        className={`${rowBase} min-h-10 py-1.5 ${rowState(here)}`}
                      >
                        <span className="flex w-6 shrink-0 justify-center">
                          <StateDot state={s.state as SessionState} size={9} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-vp-base text-ink">{safeText(s.title) || t('msg.untitled')}</span>
                          {(s.agent || trouble) && (
                            <span className="flex min-w-0 items-center gap-1 text-vp-xs text-ink-3">
                              {s.agent && <span className="truncate">{agentName(s.agent)}</span>}
                              {trouble && (
                                <span className={`inline-flex min-w-0 items-center gap-0.5 ${HEARS_TONE[s.hears]}`}>
                                  <HearsIcon size={11} aria-hidden="true" className="shrink-0" />
                                  <span className="truncate">{t('msg.sessionCardDeaf')}</span>
                                </span>
                              )}
                            </span>
                          )}
                        </span>
                        <Count n={s.unread} quiet title={t('msg.sessionCardUnread', { n: s.unread })} />
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>
          )
        })}
      </div>
    </nav>
  )
}

/** A number beside a name, in a pill, only when it is not zero. */
export function Count({ n, quiet, title }: { n: number; quiet?: boolean; title?: string }) {
  if (n <= 0) return null
  // Yours in the accent, like any unread count; a session's, waiting in its
  // inbox for its agent, quietly: it is not something for you to read.
  return (
    <span
      data-testid="msg-count"
      title={title}
      className={`tabular shrink-0 rounded-full px-1.5 py-px text-vp-xs font-medium ${
        quiet ? 'border border-hairline-strong text-ink-2' : 'bg-accent text-accent-ink'
      }`}
    >
      {n > 99 ? '99+' : n}
    </span>
  )
}
