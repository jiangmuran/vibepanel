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

/** The most a deck may weigh to be drawn here: it is held whole in memory. */
export const SLIDES_MAX_BYTES = 200 << 20
