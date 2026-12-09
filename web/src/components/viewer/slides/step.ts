import type { Deck } from './model'

/**
 * The slide after `from` in `dir`, or `from` at either end. Presenting skips
 * the slides the deck hides, as a slide show does; browsing does not, since
 * a hidden slide is still in the file and still worth reading.
 */
export function stepSlide(deck: Pick<Deck, 'slides'>, from: number, dir: 1 | -1, skipHidden: boolean): number {
  let i = from
  for (;;) {
    i += dir
    if (i < 0 || i >= deck.slides.length) return from
    if (!skipHidden || !deck.slides[i].hidden) return i
  }
}

/**
 * The slide a show opens on when started at `from`: `from` itself unless it is
 * hidden, in which case the next shown slide (or the first shown slide in the
 * deck if only hidden slides remain after `from`).
 */
export function presentSlide(deck: Pick<Deck, 'slides'>, from: number): number {
  if (!deck.slides[from]?.hidden) return from
  for (let i = from + 1; i < deck.slides.length; i++) {
    if (!deck.slides[i].hidden) return i
  }
  const first = deck.slides.findIndex((s) => !s.hidden)
  return first >= 0 ? first : from
}

/**
 * One step forward or back in `SlideShow`, keeping `endedAt` tied to the slide
 * where the end screen was entered so jumping elsewhere (Home) resets it.
 */
export function stepShow(
  deck: Pick<Deck, 'slides'>,
  slide: number,
  endedAt: number,
  dir: 1 | -1,
): { slide: number; endedAt: number; stop: boolean } {
  const activeEndedAt = endedAt !== -1 && endedAt !== slide ? -1 : endedAt
  if (activeEndedAt === slide) {
    return dir === 1 ? { slide, endedAt: -1, stop: true } : { slide, endedAt: -1, stop: false }
  }
  const to = stepSlide(deck, slide, dir, true)
  if (dir === 1 && to === slide) return { slide, endedAt: slide, stop: false }
  return { slide: to, endedAt: -1, stop: false }
}

export interface SwipeTracker {
  down(enabled: boolean, pointerType: string, isPrimary: boolean, id: number, x: number, y: number): void
  up(id: number, x: number, y: number, now?: number): 1 | -1 | 0
  cancel(): void
  /** Consumes the synthetic click a touch browser fires right after a swipe. */
  consumeClick(now?: number): boolean
}

export function createSwipe(): SwipeTracker {
  let start: { x: number; y: number; id: number } | null = null
  let swipedAt: number | null = null
  return {
    down(enabled, pointerType, isPrimary, id, x, y) {
      swipedAt = null
      if (!enabled || pointerType === 'mouse' || !isPrimary) return
      start = { x, y, id }
    },
    up(id, x, y, now = performance.now()) {
      const st = start
      start = null
      if (!st || st.id !== id) return 0
      const dx = x - st.x
      const dy = y - st.y
      if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.5) return 0
      swipedAt = now
      return dx < 0 ? 1 : -1
    },
    cancel() {
      start = null
    },
    consumeClick(now = performance.now()) {
      if (swipedAt !== null && now - swipedAt < 400) {
        swipedAt = null
        return true
      }
      swipedAt = null
      return false
    },
  }
}

/** The most a deck may weigh to be drawn here: it is held whole in memory. */
export const SLIDES_MAX_BYTES = 200 << 20
