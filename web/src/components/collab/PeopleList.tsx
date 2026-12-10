import { useEffect, useState } from 'react'
import { UserX, Users } from 'lucide-react'

import { t, useLang } from '../../i18n'
import { api } from '../../protocol/api'
import type { Session } from '../../protocol/wire'
import { confirmThen } from '../ask'
import { BlockTitle } from '../pages/bits'
import { useNow } from '../pages/usePages'
import { sessionLabel } from '../label'
import { safeText } from '../text'
import { showToast } from '../toasts'
import { collab, refreshCollab, useCollab } from './store'
import type { Seat } from './store'
import { LEVEL_ICON, LEVEL_LABEL, seatName, sinceText, untilText } from './words'

/**
 * Everyone any session is shared with, in one place (docs/collab.md).
 *
 * The header card answers "who can see this session"; this answers "who can
 * see anything of mine", which is the question after a laptop is lost or a
 * collaboration ends. So it is on the Sharing page, beside the links, and it
 * has the one action that question wants: take it all back. Changing a
 * level is the card's, where the session is on screen.
 *
 * Draws nothing while nothing is shared: an empty section on a page about
 * share pages would be a second subject with nothing in it.
 */
export function PeopleList() {
  useLang()
  const { seats, proposals } = useCollab()
  const [names, setNames] = useState<Record<string, string>>({})
  const now = useNow(30_000)

  // This page has no socket: the list is read on arrival and every half
  // minute while the page is in front.
  useEffect(() => {
    const tick = () => {
      if (!document.hidden) void refreshCollab()
    }
    const first = window.setTimeout(tick, 0)
    const timer = window.setInterval(tick, 30_000)
    api.state().then(
      (s) => setNames(Object.fromEntries(s.sessions.map((x: Session) => [x.id, sessionLabel(x)]))),
      () => {},
    )
    return () => {
      clearTimeout(first)
      clearInterval(timer)
    }
  }, [])

  if (seats.length === 0) return null

  const bySession = new Map<string, Seat[]>()
  for (const s of seats) bySession.set(s.sessionId, [...(bySession.get(s.sessionId) ?? []), s])
  const fail = (err: unknown) =>
    showToast({ kind: 'error', key: 'collab.failed', detail: err instanceof Error ? err.message : String(err) })

  return (
    <section data-testid="collab-people" className="@container mb-8 flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <BlockTitle count={seats.length}>
          <Users size={12} aria-hidden="true" />
          {t('collab.people')}
        </BlockTitle>
        <button
          type="button"
          data-testid="collab-revoke-all"
          onClick={() =>
            void confirmThen(
              {
                title: t('collab.revokeAllAsk', { n: seats.length }),
                body: t('collab.revokeAllBody'),
                confirm: t('collab.revokeAll'),
                cancel: t('collab.cancel'),
                destructive: true,
              },
              () => collab.revokeAll(),
            ).catch(fail)
          }
          className="vp-outline ml-auto h-8 gap-1.5 px-3 text-vp-sm text-danger-ink [@media(pointer:coarse)]:h-10"
        >
          <UserX size={14} aria-hidden="true" />
          {t('collab.revokeAll')}
        </button>
      </div>
      <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-2">
        {[...bySession.entries()].map(([sessionId, list]) => {
          const waiting = proposals.filter((p) => p.sessionId === sessionId).length
          return (
            <div key={sessionId} className="rounded-vp border border-hairline bg-surface px-3 py-2">
              <div className="flex items-center gap-2 pb-1">
                {/* Never the id: until the names arrive the row says nothing
                    rather than something nobody chose. */}
                <span className="min-w-0 flex-1 truncate text-vp-sm font-medium text-ink">{safeText(names[sessionId] ?? '')}</span>
                {waiting > 0 && (
                  <span className="shrink-0 text-vp-xs" style={{ color: 'var(--ui-warn-ink)' }}>
                    {t('collab.pendingN', { n: waiting })}
                  </span>
                )}
              </div>
              <ul className="flex flex-col">
                {list.map((s) => {
                  const Icon = LEVEL_ICON[s.level]
                  const when = s.claimedAt === 0 ? t('collab.notOpened') : s.here ? t('collab.online') : sinceText(s.lastSeenAt, now)
                  return (
                    <li key={s.id} className="flex min-h-9 items-center gap-2 border-t border-hairline py-1 first:border-t-0 [@media(pointer:coarse)]:min-h-11" data-testid={`people-${s.id}`}>
                      <Icon size={13} aria-hidden="true" className="shrink-0 text-ink-3" />
                      <span className="min-w-0 truncate text-vp-sm text-ink">{seatName(s.label)}</span>
                      <span className="shrink-0 text-vp-xs text-ink-3">{t(LEVEL_LABEL[s.level])}</span>
                      <span className="ml-auto min-w-0 truncate text-right text-vp-xs text-ink-3">
                        {[when, untilText(s.expiresAt, now)].filter(Boolean).join(' · ')}
                      </span>
                      <button
                        type="button"
                        title={t('collab.remove')}
                        aria-label={`${t('collab.remove')}: ${seatName(s.label)}`}
                        // Asked first, as the card's row asks: on this page the
                        // session is not on screen to say what you are ending.
                        onClick={() =>
                          void confirmThen(
                            {
                              title: t('collab.removeAsk', { name: seatName(s.label) }),
                              confirm: t('collab.remove'),
                              cancel: t('collab.cancel'),
                              destructive: true,
                            },
                            () => collab.revoke(s.id),
                          ).catch(fail)
                        }
                        className="vp-control shrink-0 [@media(pointer:coarse)]:size-10"
                      >
                        <UserX size={13} />
                      </button>
                    </li>
                  )
                })}
              </ul>
            </div>
          )
        })}
      </div>
    </section>
  )
}
