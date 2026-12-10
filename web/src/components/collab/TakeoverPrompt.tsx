import { useEffect, useState } from 'react'
import { ScreenShare } from 'lucide-react'

import { safeText } from '../text'
import { t, useLang } from '../../i18n'
import { collab, refreshCollab, useCollab } from './store'
import { seatName } from './words'

/**
 * A guest asking to take a session over, put in front of the owner.
 *
 * Not a toast: a toast says something and goes, and this needs an answer --
 * the guest is looking at "waiting for the owner" until there is one. It
 * sits at the top, clear of the toast stack and the phone's compose box,
 * and stays until it is answered or the request lapses (a minute, on the
 * server). Answering is the only thing that lets a guest's window size the
 * session; nothing a guest sends can.
 */
export function TakeoverPrompt({ sessionName }: { sessionName: (id: string) => string }) {
  useLang()
  const { seats } = useCollab()
  const asking = seats.filter((s) => s.asking)
  const [busy, setBusy] = useState<string | null>(null)

  // The list says who is asking; it is refreshed on every event, and a
  // request that lapsed or whose page closed sends none. Look again while
  // one is on screen so it does not outstay the request.
  const any = asking.length > 0
  useEffect(() => {
    if (!any) return
    const timer = window.setInterval(() => void refreshCollab(), 5000)
    return () => clearInterval(timer)
  }, [any])

  if (!any) return null
  const answer = (seatId: string, action: 'allow' | 'deny') => {
    setBusy(seatId)
    collab
      .takeover(seatId, action)
      .catch(() => refreshCollab())
      .finally(() => setBusy(null))
  }
  return (
    <div className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top)+3.5rem)] z-50 flex flex-col items-center gap-2 px-3">
      {asking.map((s) => (
        <div
          key={s.id}
          role="alertdialog"
          aria-labelledby={`takeover-${s.id}`}
          data-testid={`takeover-ask-${s.id}`}
          className="vp-panel-in pointer-events-auto flex w-full max-w-md flex-col gap-3 rounded-vp-lg border border-hairline bg-elevated p-4 shadow-lg vp-blur"
        >
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="flex size-8 shrink-0 items-center justify-center rounded-full"
              style={{ background: 'var(--vp-accent)', color: 'var(--vp-accent-ink)' }}
            >
              <ScreenShare size={15} />
            </span>
            <div className="flex min-w-0 flex-col gap-0.5">
              <p id={`takeover-${s.id}`} className="text-vp-md font-medium break-words text-ink">
                {t('collab.ask.title', { name: seatName(s.label), session: safeText(sessionName(s.sessionId)) })}
              </p>
              <p className="text-vp-sm text-ink-2">{t('collab.ask.body')}</p>
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={busy === s.id}
              onClick={() => answer(s.id, 'deny')}
              data-testid={`takeover-deny-${s.id}`}
              className="vp-outline h-9 px-4 text-vp-sm [@media(pointer:coarse)]:h-11"
            >
              {t('collab.ask.deny')}
            </button>
            <button
              type="button"
              disabled={busy === s.id}
              onClick={() => answer(s.id, 'allow')}
              data-testid={`takeover-allow-${s.id}`}
              className="vp-primary h-9 px-4 text-vp-sm [@media(pointer:coarse)]:h-11"
            >
              {t('collab.ask.allow')}
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}
