import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FlaskConical, Trash2, X } from 'lucide-react'

import type { Project } from '../protocol/wire'
import { t, useLang } from '../i18n'
import { Presence } from './Presence'
import { safeText } from './text'
import { keptSpan } from './tempTime'

/**
 * Seen once: the card has opened by itself on some temporary session, so it
 * does not again. Per browser rather than per account, like the other things
 * this panel remembers about how a screen was last left.
 */
const SEEN_KEY = 'vibepanel.tempCardSeen'

function seen(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === '1'
  } catch {
    // Storage refused (a private window with it off): say seen, so the card
    // does not open on every session it cannot remember having opened on.
    return true
  }
}

function markSeen() {
  try {
    localStorage.setItem(SEEN_KEY, '1')
  } catch {
    /* nothing to remember it in */
  }
}

/** Where the card sits: under the chip, its left edge kept on screen. */
interface At {
  top: number
  left: number
  width: number
}

/**
 * A temporary session's marker in the header, and the card behind it.
 *
 * This was a full-width bar above the terminal (TempBar, 2026-12-05) saying
 * the same three things on every temporary session for as long as it ran, and
 * it took a terminal row to do it: 「有点丑，有点挡地方」. What the bar answered
 * -- will this be deleted, where is it, how do I keep it -- is a question
 * asked once in a while, so it lives behind the chip now, and the chip costs
 * the header a few characters instead of the terminal a row.
 *
 * The card opens by itself the first time a temporary session is on screen,
 * so the answer is seen once where it lives, and never again after it is
 * closed. It does not take focus when it does that: the person may already be
 * typing into the terminal, and their next keys belong to the agent, not to a
 * card they did not open.
 */
export function TempChip({
  project,
  narrow,
  keepHours,
  onKeep,
  onDelete,
}: {
  project: Project
  narrow: boolean
  /** ephemeral.idle_hours: 0 keeps it until deleted, null not read yet. */
  keepHours: number | null
  onKeep: () => void
  onDelete: () => void
}) {
  useLang()
  const [at, setAt] = useState<At | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const open = at !== null

  const place = useCallback((): At | null => {
    const box = trigger.current?.getBoundingClientRect()
    if (!box) return null
    const width = Math.min(320, window.innerWidth - 16)
    const left = Math.max(8, Math.min(box.left, window.innerWidth - width - 8))
    return { top: box.bottom + 6, left, width }
  }, [])

  const close = useCallback((refocus: boolean) => {
    setAt(null)
    if (refocus) trigger.current?.focus()
  }, [])

  // Once, on the first temporary session this browser shows. Marked when it
  // opens rather than when it closes, so a reload with it still open is not a
  // second first time.
  //
  // Marked inside the frame, not before it: StrictMode runs this effect twice
  // in development, and marking first meant the cleanup cancelled the frame
  // and the second run found it already seen, so the dev server never showed
  // it and used up the once.
  useEffect(() => {
    if (seen()) return
    const frame = requestAnimationFrame(() => {
      markSeen()
      setAt(place())
    })
    return () => cancelAnimationFrame(frame)
  }, [place])

  // Follows the chip while open without a continuous 60fps animation loop:
  // ResizeObserver + window resize/scroll catch header reflows and side-panel
  // toggles while letting the main thread sleep when nothing moves.
  useLayoutEffect(() => {
    if (!open) return
    const sync = () => {
      const next = place()
      if (!next) return
      setAt((now) =>
        now && now.top === next.top && now.left === next.left && now.width === next.width ? now : next,
      )
    }
    sync()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null
    if (ro) {
      if (trigger.current) ro.observe(trigger.current)
      if (trigger.current?.parentElement) ro.observe(trigger.current.parentElement)
      ro.observe(document.documentElement)
    }
    window.addEventListener('resize', sync)
    window.addEventListener('scroll', sync, true)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', sync)
      window.removeEventListener('scroll', sync, true)
    }
  }, [open, place])

  useEffect(() => {
    if (!open) return
    // Escape only from inside the card: the terminal is where Escape usually
    // goes, and a card that opened by itself must not take it from an agent.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !card.current?.contains(document.activeElement)) return
      e.stopPropagation()
      close(true)
    }
    // Not prevented: the tap that closes it also lands where it was aimed,
    // so closing the card and clicking into the terminal is one tap.
    const onDown = (e: PointerEvent) => {
      const el = e.target as Node
      if (card.current?.contains(el) || trigger.current?.contains(el)) return
      close(false)
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointerdown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointerdown', onDown, true)
    }
  }, [open, close])

  const act = (fn: () => void) => () => {
    close(false)
    fn()
  }

  // Tall enough to hit with a thumb on a phone, as the drawer's buttons are.
  const btn = narrow ? 'h-10 px-3' : 'h-7 px-2.5'

  return (
    <>
      <button
        ref={trigger}
        type="button"
        data-testid="temp-chip"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={t('temp.new')}
        onClick={() => {
          if (open) {
            close(false)
            return
          }
          markSeen()
          setAt(place())
          requestAnimationFrame(() => card.current?.focus())
        }}
        // The pill is the span, the button only its hit area: on a phone every
        // button grows to 44px (styles.css, pointer: coarse), and a grey
        // ground that grew with it read as a second, taller header control
        // rather than a label on the title.
        className="vp-press group inline-flex shrink-0 items-center rounded-md"
      >
        <span
          className={`inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-vp-xs font-medium transition-colors duration-200 ease-vp ${
            open ? 'bg-surface-2 text-ink ring-1 ring-hairline ring-inset' : 'bg-surface-2 text-ink-2 group-hover:text-ink'
          }`}
        >
          <FlaskConical size={12} aria-hidden="true" className="shrink-0" />
          {t('temp.chip')}
        </span>
      </button>
      {createPortal(
        <Presence show={open}>
          {at !== null && (
            <div
              ref={card}
              role="dialog"
              aria-label={t('temp.group')}
              tabIndex={-1}
              data-testid="temp-card"
              style={{ top: at.top, left: at.left, width: at.width }}
              className="vp-panel-in fixed z-40 rounded-vp border border-hairline bg-surface p-3 text-vp-sm text-ink-2 shadow-xl focus:outline-none"
            >
              <div className="flex items-center gap-2">
                <FlaskConical size={14} aria-hidden="true" className="shrink-0 text-ink" />
                <span className="min-w-0 flex-1 truncate font-semibold text-ink">{t('temp.group')}</span>
                <button
                  type="button"
                  data-testid="temp-card-close"
                  onClick={() => close(true)}
                  title={t('temp.close')}
                  aria-label={t('temp.close')}
                  className={`vp-control vp-tap -my-1 -mr-1.5 ${narrow ? 'size-10' : ''}`}
                >
                  <X size={14} />
                </button>
              </div>
              {keepHours !== null && (
                <p data-testid="temp-card-rule" className="mt-2 leading-snug">
                  {keepHours > 0 ? t('temp.pickGone', { span: keptSpan(keepHours) }) : t('temp.pickGoneOff')}
                </p>
              )}
              <p
                data-testid="temp-path"
                title={safeText(project.path)}
                className="mt-2 rounded-md bg-surface-2 px-2 py-1 font-mono text-vp-xs break-all text-ink-2 select-text"
              >
                {safeText(project.path)}
              </p>
              <div className="mt-3 flex items-center gap-2">
                <button
                  type="button"
                  data-testid="temp-keep"
                  onClick={act(onKeep)}
                  title={t('temp.keepHint')}
                  className={`vp-outline vp-tap shrink-0 text-vp-sm ${btn}`}
                >
                  {t('temp.keep')}
                </button>
                <button
                  type="button"
                  data-testid="temp-delete-now"
                  onClick={act(onDelete)}
                  className={`vp-press ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-vp text-vp-sm transition-colors duration-200 ease-vp hover:bg-surface-2 ${btn}`}
                  style={{ color: 'var(--vp-state-crashed)' }}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  {t('temp.deleteNow')}
                </button>
              </div>
            </div>
          )}
        </Presence>,
        document.body,
      )}
    </>
  )
}
