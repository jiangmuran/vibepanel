import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowRight, Eye, Hand, Keyboard } from 'lucide-react'

import { safeText } from '../text'
import { t, useLang } from '../../i18n'
import { forSession, useCollab } from './store'
import { presenceOf, useCardLine, useKeys, useTabLine, type KeysBurst, type Presence } from './activity'
import { seatName } from './words'
import { useNow } from '../pages/usePages'

/**
 * The marks a session shared with somebody wears on the owner's screen
 * (docs/collab.md §5): which sessions other people are on, found at a
 * glance, and what they are doing in them.
 *
 * One colour, --vp-live, and never only the colour (red line 4): each mark
 * is an icon and words, the hand of somebody in control, a keyboard, an eye.
 */

const ACTION_WORDS = {
  interrupt: 'collab.live.interrupt',
  escape: 'collab.live.escape',
  stop: 'collab.live.stop',
} as const

const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

/**
 * Keycaps rising from where this is placed, one per key a guest pressed.
 * Imperative on purpose: a guest typing at speed is a dozen bursts a second,
 * and each keycap lives half a second; through React state that is a render
 * of the row per key for something nobody reads twice.
 */
export function LiveKeys({ sessionId, onBurst }: { sessionId: string; onBurst?: (b: KeysBurst) => void }) {
  const box = useRef<HTMLSpanElement>(null)
  const fn = useCallback(
    (b: KeysBurst) => {
      onBurst?.(b)
      const el = box.current
      if (!el || reduced() || document.hidden) return
      // At most four in the air: a paste or a held key is not forty caps.
      const glyphs = b.glyphs.slice(-4)
      glyphs.forEach((g, i) => {
        if (el.childElementCount >= 6) return
        const k = document.createElement('span')
        k.className = 'vp-live-key'
        k.dataset.testid = 'live-key'
        k.textContent = g
        k.style.left = `${Math.round(Math.random() * 20 - 10)}px`
        el.appendChild(k)
        const a = k.animate(
          [
            { transform: 'translate(-50%, 2px) scale(.7)', opacity: 0 },
            { transform: 'translate(-50%, -2px) scale(1)', opacity: 1, offset: 0.25 },
            { transform: 'translate(-50%, -14px) scale(1)', opacity: 0 },
          ],
          { duration: 450, delay: i * 60, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'both' },
        )
        a.onfinish = () => k.remove()
        a.oncancel = () => k.remove()
      })
    },
    [onBurst],
  )
  useKeys(sessionId, fn)
  return <span ref={box} aria-hidden="true" className="vp-live-keys" />
}

/** A pill bounces when a guest stops something. */
function useBounce(): [React.RefObject<HTMLSpanElement | null>, (b: KeysBurst) => void] {
  const ref = useRef<HTMLSpanElement>(null)
  const onBurst = useCallback((b: KeysBurst) => {
    const el = ref.current
    if (!el || !b.action || reduced()) return
    el.classList.remove('vp-live-bounce')
    void el.offsetWidth
    el.classList.add('vp-live-bounce')
  }, [])
  return [ref, onBurst]
}

function presenceTitle(p: NonNullable<Presence>): string {
  switch (p.mode) {
    case 'control':
      return t('collab.live.control', { name: seatName(p.name) })
    case 'type':
      return t('collab.live.type', { n: p.n })
    case 'watch':
      return t('collab.live.watch', { n: p.n })
    case 'invited':
      return t('collab.invitedOnly')
  }
}

/** The sidebar row's mark. */
export function LivePill({ sessionId }: { sessionId: string }) {
  useLang()
  const all = useCollab()
  const now = useNow(30_000)
  const p = presenceOf(forSession(all, sessionId).seats, now)
  const [ref, onBurst] = useBounce()
  if (!p) return null
  if (p.mode === 'invited') {
    return (
      <span data-testid="session-live" data-mode="invited" title={presenceTitle(p)} className="flex shrink-0 text-ink-3">
        <Eye size={13} aria-hidden="true" />
        <span className="sr-only">{presenceTitle(p)}</span>
      </span>
    )
  }
  const Icon = p.mode === 'control' ? Hand : p.mode === 'type' ? Keyboard : Eye
  return (
    <span
      ref={ref}
      data-testid="session-live"
      data-mode={p.mode}
      title={presenceTitle(p)}
      className={`vp-live-pill relative max-w-[45%] ${p.mode === 'control' ? 'vp-live-breathe' : ''}`}
    >
      <LiveKeys sessionId={sessionId} onBurst={onBurst} />
      <Icon size={12} aria-hidden="true" className="shrink-0" />
      <span className="truncate">{p.mode === 'control' ? seatName(p.name) : p.n}</span>
      <span className="sr-only">{presenceTitle(p)}</span>
    </span>
  )
}

/**
 * The ring around the terminal a guest is on, which flashes with their keys,
 * and their name at the cursor while they type: the session in front of the
 * owner, being used by somebody else, looks it.
 */
export function LiveRing({ sessionId }: { sessionId: string }) {
  useLang()
  const all = useCollab()
  const now = useNow(30_000)
  const p = presenceOf(forSession(all, sessionId).seats, now)
  const ring = useRef<HTMLDivElement>(null)
  const [flag, setFlag] = useState<{ name: string; x: number; y: number } | null>(null)
  const hide = useRef(0)
  const onBurst = useCallback(
    (b: KeysBurst) => {
      const el = ring.current
      if (el && !reduced()) {
        el.classList.add('vp-live-hit')
        requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove('vp-live-hit')))
      }
      // xterm keeps its input box at the cursor for the IME; that is where
      // the cursor is, whichever renderer draws it.
      const host = el?.parentElement?.querySelector<HTMLElement>(`[data-main-session="${CSS.escape(sessionId)}"]`)
      const ta = host?.querySelector<HTMLElement>('.xterm-helper-textarea')
      const box = el?.getBoundingClientRect()
      if (ta && box) {
        const r = ta.getBoundingClientRect()
        setFlag({ name: b.label, x: r.left - box.left, y: r.top - box.top })
      }
      window.clearTimeout(hide.current)
      hide.current = window.setTimeout(() => setFlag(null), 1500)
    },
    [sessionId],
  )
  useKeys(sessionId, onBurst)
  useEffect(() => () => window.clearTimeout(hide.current), [])
  const on = p !== null && p.mode !== 'invited'
  return (
    <div ref={ring} aria-hidden="true" data-testid="live-ring" data-on={on} className="vp-live-ring">
      {on && flag && (
        <span className="vp-live-flag" data-testid="live-flag" style={{ left: flag.x, top: flag.y }}>
          {seatName(flag.name)}
        </span>
      )}
    </div>
  )
}

/**
 * A guest's keys in a session the owner is not looking at: a card in the
 * corner with what they are typing and a way there. One card, updated in
 * place, gone a few seconds after the keys stop -- never a toast per key.
 */
export function LiveCard({
  current,
  sessionName,
  onOpen,
  narrow,
}: {
  current: string | null
  sessionName: (id: string) => string
  onOpen: (id: string) => void
  narrow: boolean
}) {
  useLang()
  const line = useCardLine()
  // Nothing to open for a session deleted since the keys came.
  if (!line || line.sessionId === current || !sessionName(line.sessionId)) return null
  return (
    <div
      role="status"
      data-testid="live-card"
      data-session={line.sessionId}
      // A Stop lands with a bounce: a new element, so the animation runs
      // again however recently the last one did.
      key={line.action ? line.at : 'line'}
      className={`vp-live-card ${narrow ? 'vp-live-card-top' : ''} ${line.action ? 'vp-live-bounce' : ''}`}
    >
      <div className="flex items-center gap-1.5 text-vp-sm text-ink-2">
        <Hand size={13} aria-hidden="true" className="shrink-0 text-live" />
        <span className="truncate font-semibold text-live">{seatName(line.label)}</span>
        <span className="min-w-0 truncate">· {safeText(sessionName(line.sessionId))}</span>
        <button
          type="button"
          data-testid="live-card-open"
          onClick={() => onOpen(line.sessionId)}
          className="vp-press ml-auto inline-flex shrink-0 items-center gap-1 rounded-md bg-surface-2 px-2 py-0.5 text-vp-sm text-ink"
        >
          {t('collab.live.open')}
          <ArrowRight size={12} aria-hidden="true" />
        </button>
      </div>
      {line.action ? (
        <p className="mt-1.5 text-vp-md font-medium text-ink">{t(ACTION_WORDS[line.action])}</p>
      ) : (
        <p className="mt-1.5 truncate font-mono text-vp-sm text-ink" data-testid="live-card-line">
          {'> '}
          {safeText(line.text)}
          {line.sent ? <span className="text-ink-3">{'  ⏎ ' + t('collab.live.sent')}</span> : <span className="vp-live-caret" />}
        </p>
      )}
    </div>
  )
}

/**
 * The tab, while the panel is behind another one: its title says who is in
 * which session, and its icon carries a dot, for as long as the keys keep
 * coming and a little after.
 */
export function useTabSignal(sessionName: (id: string) => string): string | null {
  const line = useTabLine()
  const [hidden, setHidden] = useState(() => document.hidden)
  useEffect(() => {
    const on = () => setHidden(document.hidden)
    document.addEventListener('visibilitychange', on)
    return () => document.removeEventListener('visibilitychange', on)
  }, [])
  const active = hidden && line !== null
  useEffect(() => {
    if (!active) return
    return badgeFavicon()
  }, [active])
  if (!active || !line) return null
  // A session deleted since the keys came has no name to put in the title.
  const name = sessionName(line.sessionId)
  if (!name) return null
  return t('collab.live.tab', { name: seatName(line.label), session: safeText(name) })
}

/** Puts a dot on the tab's icon; the returned function takes it off. */
function badgeFavicon(): () => void {
  const link = document.querySelector<HTMLLinkElement>('link[rel~="icon"]')
  if (!link) return () => {}
  const original = link.href
  let gone = false
  const img = new Image()
  img.onload = () => {
    if (gone) return
    const c = document.createElement('canvas')
    c.width = c.height = 64
    const g = c.getContext('2d')
    if (!g) return
    g.drawImage(img, 0, 0, 64, 64)
    const live = getComputedStyle(document.documentElement).getPropertyValue('--vp-live').trim() || '#c8336b'
    g.beginPath()
    g.arc(50, 14, 13, 0, Math.PI * 2)
    g.fillStyle = live
    g.fill()
    link.href = c.toDataURL('image/png')
  }
  img.src = original
  return () => {
    gone = true
    link.href = original
  }
}
