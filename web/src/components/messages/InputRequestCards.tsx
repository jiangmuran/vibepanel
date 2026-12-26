import { useEffect, useRef, useState } from 'react'
import { CornerDownLeft, Keyboard, Loader2 } from 'lucide-react'

import { api, errorText } from '../../protocol/api'
import type { InputRequest } from '../../protocol/wire'
import { t, useLang } from '../../i18n'
import { safeBody, safeText } from '../text'

/**
 * A session asking to type into another one's terminal (docs/messages.md,
 * "Typing into another session"), as cards in the column the new-device
 * cards use: over the corner of the terminal, taking neither the focus nor
 * the keyboard, there until answered.
 *
 * The card shows exactly what would be typed, and Enter as a key of its
 * own, because that is what is being agreed to: the panel types this text,
 * and nothing the agent sends later changes it. A phone shows one at a
 * time, for the reason the device cards do.
 */
export function InputRequestCards({
  requests,
  gone,
  narrow,
  onDone,
}: {
  requests: InputRequest[]
  /** Ids no longer waiting: answered on another page, or run out. */
  gone: ReadonlySet<string>
  narrow: boolean
  onDone: (id: string) => void
}) {
  useLang()
  const shown = narrow ? requests.slice(0, 1) : requests
  return (
    <>
      {shown.map((q) => (
        <div key={q.id} className="vp-device-slot">
          <div>
            <InputRequestCard
              q={q}
              gone={gone.has(q.id)}
              waiting={narrow ? requests.length - 1 : 0}
              onDone={() => onDone(q.id)}
            />
          </div>
        </div>
      ))}
    </>
  )
}

const DONE_MS = 1400

function keepFocus(e: React.MouseEvent) {
  e.preventDefault()
}

function InputRequestCard({ q, gone, waiting, onDone }: { q: InputRequest; gone: boolean; waiting: number; onDone: () => void }) {
  const [phase, setPhase] = useState<'ask' | 'busy' | 'done'>('ask')
  const [said, setSaid] = useState('')
  const [error, setError] = useState('')
  const shownPhase = gone && phase === 'ask' ? 'done' : phase
  const done = useRef(onDone)
  useEffect(() => {
    done.current = onDone
  })
  useEffect(() => {
    if (shownPhase !== 'done') return
    const timer = window.setTimeout(() => done.current(), DONE_MS)
    return () => window.clearTimeout(timer)
  }, [shownPhase])

  const answer = async (a: 'allow' | 'allow-pair' | 'deny') => {
    setPhase('busy')
    setError('')
    try {
      const v = await api.answerInputRequest(q.id, a)
      setSaid(v.status === 'failed' ? t('inp.failed', { why: v.why ?? '' }) : t(`inp.${v.status}` as 'inp.done'))
      setPhase('done')
    } catch (e) {
      setError(errorText(e))
      setPhase('ask')
    }
  }
  const from = safeText(q.fromTitle) || q.from
  const to = safeText(q.toTitle) || q.to
  const until = new Date(q.expiresAt * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return (
    <section
      data-testid="input-request"
      data-id={q.id}
      aria-label={t('inp.title', { from, to })}
      className="vp-device-card pointer-events-auto vp-solid rounded-vp-lg p-3 text-vp-base"
    >
      <header role="alert" className="flex min-w-0 items-center gap-1.5 text-vp-sm font-semibold text-state-waiting">
        <Keyboard size={14} aria-hidden="true" className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">{t('inp.title', { from, to })}</span>
        {waiting > 0 && (
          <span className="tabular shrink-0 rounded-full bg-surface-2 px-1.5 text-vp-xs font-medium text-ink-2">{t('dev.more', { n: waiting })}</span>
        )}
      </header>
      {q.fromProject !== q.toProject && (
        <p className="mt-1 truncate text-vp-sm text-ink-2">{t('inp.cross', { a: safeText(q.fromProject), b: safeText(q.toProject) })}</p>
      )}
      {q.text !== '' && (
        <pre data-testid="input-request-text" className="mt-2 max-h-40 overflow-auto rounded-vp bg-surface-2 px-2 py-1.5 font-mono text-vp-sm break-words whitespace-pre-wrap text-ink">
          {safeBody(q.text)}
        </pre>
      )}
      {q.enter && (
        <p className="mt-1.5 flex items-center gap-1 text-vp-sm text-ink-2">
          <CornerDownLeft size={13} aria-hidden="true" />
          {t(q.text === '' ? 'inp.enterOnly' : 'inp.enter')}
        </p>
      )}
      {shownPhase === 'done' ? (
        <p data-testid="input-request-said" role="status" className="mt-2.5 text-vp-sm font-medium text-ink">
          {said || t('inp.gone')}
        </p>
      ) : (
        <>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            <button
              type="button"
              data-testid="input-allow"
              className="vp-primary inline-flex h-8 items-center gap-1 px-3 text-vp-sm"
              disabled={shownPhase === 'busy'}
              onMouseDown={keepFocus}
              onClick={() => void answer('allow')}
            >
              {shownPhase === 'busy' && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
              {t('inp.allow')}
            </button>
            <button
              type="button"
              data-testid="input-allow-pair"
              className="vp-outline h-8 px-2.5 text-vp-sm"
              disabled={shownPhase === 'busy'}
              onMouseDown={keepFocus}
              onClick={() => void answer('allow-pair')}
            >
              {t('inp.allowPair')}
            </button>
            <button
              type="button"
              data-testid="input-deny"
              className="vp-outline h-8 px-2.5 text-vp-sm"
              disabled={shownPhase === 'busy'}
              onMouseDown={keepFocus}
              onClick={() => void answer('deny')}
            >
              {t('inp.deny')}
            </button>
          </div>
          <p className="mt-1.5 text-vp-xs text-ink-3">{t('inp.until', { time: until })}</p>
        </>
      )}
      {error && (
        <p role="status" className="mt-1.5 text-vp-sm text-state-crashed">
          {safeText(error)}
        </p>
      )}
    </section>
  )
}
