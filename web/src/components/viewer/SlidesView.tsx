import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { EyeOff, NotebookText, Play } from 'lucide-react'

import { t } from '../../i18n'
import { formatBytes } from '../panels/preview'
import { findMatches } from './text'
import { zoomAbout, type Zoom } from './zoom'
import type { Deck } from './slides/model'
import { CanvasContext, type CanvasEnv } from './slides/env'
import { SlideCanvas } from './slides/SlideCanvas'
import { stepSlide } from './slides/step'

/**
 * A deck, one slide at a time: the slide fitted to the view, the slides as a
 * rail of thumbnails beside it (under it on a phone), the speaker's notes
 * under the slide when asked for, and presenting -- the slide alone on the
 * whole screen.
 *
 * Drawn from the file and nothing else (slides/pptx.ts reads it, SlideCanvas
 * draws it): no request leaves the panel for a typeface, a picture or a
 * link, so a deck opens the same with the network unplugged.
 */

interface Props {
  deck: Deck
  slide: number
  onSlide: (n: number) => void
  zoom: Zoom
  onZoom: (z: Zoom) => void
  scaleRef: React.RefObject<() => number>
  query: string
  current: number
  onCount: (n: number, capped: boolean) => void
  notes: boolean
  presenting: boolean
  onPresenting: (on: boolean) => void
}

/** Room round the slide on the stage. */
const PAD = 16
/** A thumbnail's width in the rail, and its height in the phone's strip. */
const THUMB_W = 152
const STRIP_H = 54
/** A thumbnail's width where the viewer is short and wide: a phone on its
 *  side, where the full rail took a quarter of the width from a slide 140px
 *  high. */
const SHORT_W = 84
/** Notes' line keys, kept clear of the slide's paragraph keys. */
const NOTE_KEY = 1_000_000

/** Object URLs for the deck's pictures, made once and revoked with the viewer. */
function useMediaUrls(deck: Deck): Map<string, string> {
  const [urls, setUrls] = useState<Map<string, string>>(() => new Map())
  useEffect(() => {
    let live = true
    const made = new Map<string, string>()
    for (const [part, blob] of deck.media) made.set(part, URL.createObjectURL(blob))
    // Set from a microtask, so the slide's first paint is not held for the
    // pictures and the effect does not render twice in a row.
    void Promise.resolve().then(() => live && setUrls(made))
    return () => {
      live = false
      for (const u of made.values()) URL.revokeObjectURL(u)
    }
  }, [deck])
  return urls
}

function useSize(ref: React.RefObject<HTMLElement | null>): { w: number; h: number } {
  const [size, setSize] = useState({ w: 0, h: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const read = () => setSize({ w: el.clientWidth, h: el.clientHeight })
    const ro = new ResizeObserver(read)
    ro.observe(el)
    read()
    return () => ro.disconnect()
  }, [ref])
  return size
}

/** A thumbnail, drawn only once it has come near the rail's view. */
function Thumb({ deck, i, active, onPick, horizontal, short }: { deck: Deck; i: number; active: boolean; onPick: (n: number) => void; horizontal: boolean; short: boolean }) {
  const ref = useRef<HTMLButtonElement | null>(null)
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el || seen) return
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setSeen(true), { rootMargin: '400px' })
    io.observe(el)
    return () => io.disconnect()
  }, [seen])
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active])
  const s = deck.slides[i]
  const scale = horizontal ? STRIP_H / deck.height : (short ? SHORT_W : THUMB_W) / deck.width
  const w = deck.width * scale
  const h = deck.height * scale
  return (
    <button
      ref={ref}
      type="button"
      onClick={() => onPick(i)}
      data-testid="slide-thumb"
      data-slide={i + 1}
      aria-current={active ? 'true' : undefined}
      aria-label={t('slides.slideN', { n: i + 1 }) + (s.title ? ` · ${s.title}` : '')}
      title={s.title || undefined}
      className="vp-slide-thumb group"
    >
      {!horizontal && !short && <span className="vp-slide-thumb-n tabular">{i + 1}</span>}
      <span className="vp-slide-thumb-frame" style={{ width: w, height: h }} data-hidden={s.hidden ? '' : undefined}>
        {seen ? <SlideCanvas slide={s} width={deck.width} height={deck.height} scale={scale} /> : null}
        {s.hidden && (
          <span className="vp-slide-thumb-hidden" aria-hidden="true">
            <EyeOff size={12} />
          </span>
        )}
      </span>
    </button>
  )
}

export default function SlidesView({ deck, slide, onSlide, zoom, onZoom, scaleRef, query, current, onCount, notes, presenting, onPresenting }: Props) {
  const media = useMediaUrls(deck)
  const rootRef = useRef<HTMLDivElement | null>(null)
  // The rail stands beside the slide from the width @3xl names, as its
  // classes say; under it the rail is a strip and its thumbnails are sized
  // for one.
  const root = useSize(rootRef)
  const horizontal = root.w < 768
  const short = !horizontal && root.h > 0 && root.h < 420
  const stageRef = useRef<HTMLDivElement | null>(null)
  const size = useSize(stageRef)
  const s = deck.slides[Math.min(slide, deck.slides.length - 1)]

  // ── find ─────────────────────────────────────────────────────────────────
  // Every paragraph of every slide, then each slide's notes, as lines: the
  // same search the line body does, so the same query finds the same things.
  const { lines, where } = useMemo(() => {
    const lines: string[] = []
    const where: { slide: number; key: number }[] = []
    deck.slides.forEach((sl, i) => {
      for (const p of sl.pieces) {
        lines.push(p.text)
        where.push({ slide: i, key: p.key })
      }
      sl.notes.split('\n').forEach((l, k) => {
        if (!l) return
        lines.push(l)
        where.push({ slide: i, key: NOTE_KEY + k })
      })
    })
    return { lines, where }
  }, [deck])
  const found = useMemo(() => findMatches(lines, query), [lines, query])
  const countRef = useRef(onCount)
  useLayoutEffect(() => {
    countRef.current = onCount
  })
  // Before paint, not after: an Enter typed straight after the query
  // otherwise reaches the viewer while it still counts none, and goes nowhere.
  useLayoutEffect(() => {
    countRef.current(found.matches.length, found.capped)
  }, [found])
  const hit = current >= 0 ? found.matches[current] : undefined
  const hitSlide = hit ? where[hit.line].slide : -1
  const slideRef = useRef(onSlide)
  useLayoutEffect(() => {
    slideRef.current = onSlide
  })
  useEffect(() => {
    if (hitSlide >= 0) slideRef.current(hitSlide)
  }, [hitSlide, current])
  const marks = useMemo(() => {
    const m: CanvasEnv['marks'] = new Map()
    found.matches.forEach((x, i) => {
      const w = where[x.line]
      if (w.slide !== slide) return
      const list = m.get(w.key) ?? []
      list.push({ start: x.start, end: x.end, current: i === current })
      m.set(w.key, list)
    })
    return m
  }, [found, where, slide, current])
  // The link that was clicked is on the slide being left, and goes with it:
  // the focus would fall to the page, outside the viewer, and the next arrow
  // key would do nothing. It moves to the stage first, which is in the viewer.
  const jump = useCallback((n: number) => {
    stageRef.current?.focus({ preventScroll: true })
    slideRef.current(n)
  }, [])
  const env = useMemo<CanvasEnv>(() => ({ media, marks, onJump: jump }), [media, marks, jump])
  const plainEnv = useMemo<CanvasEnv>(() => ({ media, marks: new Map(), onJump: jump }), [media, jump])

  // ── the stage ────────────────────────────────────────────────────────────
  // Less room round it where there is little room at all.
  const pad = short ? 4 : PAD
  const fit = size.w > 0 && size.h > 0 ? Math.max(0.02, Math.min((size.w - 2 * pad) / deck.width, (size.h - 2 * pad) / deck.height)) : 0
  const scale = zoom === 'fit' ? fit : zoom
  useLayoutEffect(() => {
    scaleRef.current = () => scale || 1
  })
  // Which way the last change went, for which side the new slide comes
  // from: the previous slide kept in state, React's own pattern for it.
  const [shown, setShown] = useState({ slide, dir: 'next' as 'next' | 'prev' })
  if (shown.slide !== slide) setShown({ slide, dir: slide > shown.slide ? 'next' : 'prev' })
  const dir = shown.dir

  // Ctrl with the wheel zooms, as on a picture and a PDF.
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      onZoom(zoomAbout(scaleRef.current(), e.deltaY < 0 ? 1 : -1))
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [onZoom, scaleRef])

  // A swipe turns the slide on a touch screen, while it is fitted: zoomed
  // in, a drag is the pan the scroll gives it.
  const browseSwipe = useSwipe(zoom === 'fit', (d) => onSlide(stepSlide(deck, slide, d, false)))

  const label = t('slides.slideN', { n: slide + 1 }) + (s?.title ? ` · ${s.title}` : '')
  const noteLines = s?.notes ? s.notes.split('\n') : []

  return (
    <div ref={rootRef} className="@container flex min-h-0 flex-1 flex-col" data-testid="viewer-slides" data-slides={deck.slides.length} data-slide={slide + 1} data-zoom={zoom === 'fit' ? 'fit' : String(zoom)}>
      <span className="sr-only">{t('slides.help')}</span>
      <div className="flex min-h-0 flex-1 flex-col-reverse @3xl:flex-row">
        <nav
          aria-label={t('slides.rail')}
          data-testid="slide-rail"
          style={short ? { width: SHORT_W + 22 } : undefined}
          className="vp-slide-rail flex shrink-0 gap-2 overflow-x-auto border-t border-hairline p-2 @3xl:w-[11.5rem] @3xl:flex-col @3xl:overflow-x-hidden @3xl:overflow-y-auto @3xl:border-t-0 @3xl:border-r"
        >
          <CanvasContext.Provider value={plainEnv}>
            {deck.slides.map((_, i) => (
              <Thumb key={i} deck={deck} i={i} active={i === slide} onPick={onSlide} horizontal={horizontal} short={short} />
            ))}
          </CanvasContext.Provider>
        </nav>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div
            ref={stageRef}
            tabIndex={-1}
            className="vp-slide-stage relative min-h-0 flex-1 overflow-auto outline-none"
            data-testid="slide-stage"
            style={{ touchAction: zoom === 'fit' ? 'pan-y pinch-zoom' : 'auto' }}
            {...browseSwipe}
          >
            {s && scale > 0 && (
              <div className="flex min-h-full min-w-full items-center justify-center" style={{ padding: pad, width: 'max-content', height: 'max-content' }}>
                <div key={slide} className="vp-slide-frame" data-dir={dir} data-hidden={s.hidden ? '' : undefined}>
                  <CanvasContext.Provider value={env}>
                    <SlideCanvas slide={s} width={deck.width} height={deck.height} scale={scale} label={label} />
                  </CanvasContext.Provider>
                  {s.hidden && (
                    <span className="vp-slide-badge" data-testid="slide-hidden">
                      <EyeOff size={11} />
                      {t('slides.hidden')}
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>
          {/* Open while find is on a match in them: a count that takes you
              to a slide with nothing marked on it is a count that is wrong. */}
          {(notes || (hit !== undefined && where[hit.line].key >= NOTE_KEY)) && (
            <section aria-label={t('slides.notes')} data-testid="slide-notes" className="vp-slide-notes max-h-[32%] shrink-0 overflow-y-auto border-t border-hairline px-4 py-3 text-vp-base text-ink">
              {noteLines.length ? (
                noteLines.map((l, k) => (
                  <p key={k} className="min-h-[1.4em] whitespace-pre-wrap break-words">
                    <NoteLine text={l} ranges={marks.get(NOTE_KEY + k)} />
                  </p>
                ))
              ) : (
                <p className="text-ink-2">{t('slides.noNotes')}</p>
              )}
            </section>
          )}
        </div>
      </div>

      {presenting && (
        <SlideShow deck={deck} slide={slide} dir={dir} label={label} env={plainEnv} onSlide={onSlide} onStop={() => onPresenting(false)} />
      )}
    </div>
  )
}

/**
 * Presenting: the slide alone, as large as the screen allows, on black. The
 * whole screen where the browser gives it; where it does not (an iPhone
 * gives it to video only), the window, which the viewer already is.
 *
 * A component of its own so its size is measured from when it exists: the
 * viewer measured it once, before there was anything to measure, and
 * presented a black screen.
 */
function SlideShow({
  deck,
  slide,
  dir,
  label,
  env,
  onSlide,
  onStop,
}: {
  deck: Deck
  slide: number
  dir: 'next' | 'prev'
  label: string
  env: CanvasEnv
  onSlide: (n: number) => void
  onStop: () => void
}) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const boxRef = useRef<HTMLDivElement | null>(null)
  const box = useSize(boxRef)
  const stopRef = useRef(onStop)
  useLayoutEffect(() => {
    stopRef.current = onStop
  })
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    if (el.requestFullscreen && document.fullscreenElement !== el) el.requestFullscreen().catch(() => {})
    // Leaving the full screen by the browser's own key ends the show.
    const left = () => {
      if (!document.fullscreenElement) stopRef.current()
    }
    document.addEventListener('fullscreenchange', left)
    // Back where it was when the show ends: the show goes, and the focus
    // with it would fall to the page, where the viewer's keys do not reach.
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null
    el.focus({ preventScroll: true })
    return () => {
      document.removeEventListener('fullscreenchange', left)
      if (document.fullscreenElement === el) document.exitFullscreen().catch(() => {})
      if (before?.isConnected) before.focus({ preventScroll: true })
    }
  }, [])
  // The cursor and the bar go after two seconds of stillness, and come
  // back with the pointer.
  const [idle, setIdle] = useState(false)
  useEffect(() => {
    let timer = window.setTimeout(() => setIdle(true), 2000)
    const move = () => {
      setIdle(false)
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setIdle(true), 2000)
    }
    window.addEventListener('pointermove', move)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pointermove', move)
    }
  }, [])
  // Past the last slide shown, the show says it has ended, as PowerPoint's
  // black screen does; one more step forward leaves it, one back returns.
  // Without it the last key did nothing and nothing said why.
  const [endedAt, setEndedAt] = useState(-1)
  const ended = endedAt === slide
  const step = (d: 1 | -1) => {
    if (ended) {
      if (d === 1) onStop()
      else setEndedAt(-1)
      return
    }
    const to = stepSlide(deck, slide, d, true)
    if (d === 1 && to === slide) setEndedAt(slide)
    else onSlide(to)
  }
  const swipe = useSwipe(true, step)
  const scale = box.w > 0 && box.h > 0 ? Math.min(box.w / deck.width, box.h / deck.height) : 0
  const s = deck.slides[slide]
  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className="vp-slide-show"
      data-testid="slide-show"
      data-idle={idle ? '' : undefined}
      data-ended={ended ? '' : undefined}
      onKeyDown={(e) => {
        // Forward and back are the viewer's keys; here only where they would
        // reach or leave the end, which the viewer does not know about.
        const fwd = ['ArrowRight', 'ArrowDown', 'PageDown', 'Enter'].includes(e.key) || (e.key === ' ' && !e.shiftKey)
        const back = ['ArrowLeft', 'ArrowUp', 'PageUp'].includes(e.key) || (e.key === ' ' && e.shiftKey)
        if ((fwd && (ended || stepSlide(deck, slide, 1, true) === slide)) || (back && ended)) {
          e.preventDefault()
          e.stopPropagation()
          step(fwd ? 1 : -1)
        }
      }}
      onClick={(e) => {
        // The left third goes back; anywhere else forward.
        const r = e.currentTarget.getBoundingClientRect()
        step(e.clientX - r.left < r.width / 3 ? -1 : 1)
      }}
      onContextMenu={(e) => {
        e.preventDefault()
        step(-1)
      }}
      {...swipe}
    >
      <div ref={boxRef} className="absolute inset-0 flex items-center justify-center">
        {ended ? (
          <p className="vp-slide-show-end" data-testid="slide-show-end">
            {t('slides.ended')}
          </p>
        ) : s && scale > 0 && (
          <div key={slide} className="vp-slide-frame vp-slide-show-frame" data-dir={dir}>
            <CanvasContext.Provider value={env}>
              <SlideCanvas slide={s} width={deck.width} height={deck.height} scale={scale} label={label} />
            </CanvasContext.Provider>
          </div>
        )}
      </div>
      <div className="vp-slide-show-bar" onClick={(e) => e.stopPropagation()}>
        <span className="tabular" data-testid="slide-show-at">
          {t('slides.of', { i: slide + 1, n: deck.slides.length })}
        </span>
        <button type="button" className="vp-slide-show-exit" data-testid="slide-show-exit" onClick={onStop}>
          {t('slides.stop')}
        </button>
      </div>
    </div>
  )
}

/**
 * A horizontal swipe by a finger or a pen, as a direction: left is the next
 * slide. A mouse drag is a selection and never a swipe.
 */
function useSwipe(enabled: boolean, onSwipe: (dir: 1 | -1) => void) {
  const start = useRef<{ x: number; y: number; id: number } | null>(null)
  const swiped = useRef(onSwipe)
  useLayoutEffect(() => {
    swiped.current = onSwipe
  })
  return useMemo(
    () => ({
      onPointerDown: (e: React.PointerEvent) => {
        if (!enabled || e.pointerType === 'mouse' || !e.isPrimary) return
        start.current = { x: e.clientX, y: e.clientY, id: e.pointerId }
      },
      onPointerUp: (e: React.PointerEvent) => {
        const st = start.current
        start.current = null
        if (!st || st.id !== e.pointerId) return
        const dx = e.clientX - st.x
        const dy = e.clientY - st.y
        if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.5) return
        swiped.current(dx < 0 ? 1 : -1)
      },
      onPointerCancel: () => {
        start.current = null
      },
    }),
    [enabled],
  )
}

function NoteLine({ text, ranges }: { text: string; ranges: { start: number; end: number; current: boolean }[] | undefined }) {
  if (!ranges?.length) return <>{text}</>
  const out: React.ReactNode[] = []
  let at = 0
  for (const m of ranges) {
    if (m.start > at) out.push(text.slice(at, m.start))
    out.push(
      <mark key={m.start} className="vp-slide-hit" data-current={m.current ? '' : undefined}>
        {text.slice(m.start, m.end)}
      </mark>,
    )
    at = m.end
  }
  if (at < text.length) out.push(text.slice(at))
  return <>{out}</>
}

/**
 * The footer under a deck: where it is, how big, what was not drawn, and the
 * notes, presenting and the zoom. In this chunk rather than the viewer's, as
 * the archive's and the database's footers are in theirs.
 */
export function SlidesFooter({
  deck,
  slide,
  source,
  lines,
  size,
  notes,
  onNotes,
  onPresent,
  zoomControls,
  copied,
}: {
  deck: Deck
  slide: number
  source: boolean
  lines: number
  size: number
  notes: boolean
  onNotes: () => void
  onPresent: () => void
  zoomControls: React.ReactNode
  copied: boolean
}) {
  const skipped = Object.values(deck.skipped).reduce((a, b) => a + b, 0)
  return (
    <footer
      data-testid="viewer-footer"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-hairline px-3 py-1.5 text-vp-xs text-ink-2"
    >
      {source ? (
        <span className="tabular" data-testid="viewer-lines">
          {t('preview.lines', { n: lines.toLocaleString() })}
        </span>
      ) : (
        <span className="tabular" data-testid="viewer-page" data-page={slide + 1} aria-live="polite">
          {t('slides.of', { i: (slide + 1).toLocaleString(), n: deck.slides.length.toLocaleString() })}
          {deck.slides[slide]?.hidden && ` · ${t('slides.hidden')}, ${t('slides.hiddenNote')}`}
        </span>
      )}
      <span aria-hidden="true">·</span>
      <span className="tabular">{formatBytes(size)}</span>
      {skipped > 0 && (
        <>
          <span aria-hidden="true">·</span>
          <span
            data-testid="slides-skipped"
            title={Object.entries(deck.skipped)
              .map(([k, n]) => `${k} × ${n}`)
              .join(', ')}
          >
            {t('slides.notDrawn', { n: skipped.toLocaleString() })}
          </span>
        </>
      )}
      {!source && (
        <span className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={onNotes}
            aria-pressed={notes}
            data-testid="slides-notes-toggle"
            className="vp-control text-vp-xs"
            title={t('slides.notes')}
          >
            <NotebookText size={12} />
            <span>{t('slides.notes')}</span>
          </button>
          <button type="button" onClick={onPresent} data-testid="slides-present" className="vp-control text-vp-xs" title={`${t('slides.present')} (p)`}>
            <Play size={12} />
            <span>{t('slides.present')}</span>
          </button>
          <span aria-hidden="true" className="mx-0.5 h-3 w-px bg-hairline" />
          {zoomControls}
        </span>
      )}
      {copied && <span className="text-ink">{t('viewer.pathCopied')}</span>}
    </footer>
  )
}
