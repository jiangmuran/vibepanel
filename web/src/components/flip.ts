import { useLayoutEffect, useRef, type RefObject } from 'react'

/**
 * Where an element sits inside `root`, in root's content coordinates, from the
 * layout and not from what is painted: offsetTop ignores transforms, so a row
 * half way through a slide still reports where it is going. A rect would
 * report where it is, and every measurement taken mid-slide would start the
 * next slide from the wrong place.
 */
export function layoutBox(el: HTMLElement, root: HTMLElement): { top: number; left: number } {
  let top = 0
  let left = 0
  let at: HTMLElement | null = el
  while (at && at !== root) {
    top += at.offsetTop
    left += at.offsetLeft
    const parent = at.offsetParent as HTMLElement | null
    // An offsetParent outside root means root is not positioned; the sum so
    // far is then against the wrong origin, so subtract root's own offset.
    if (parent && !root.contains(parent)) {
      top -= root.offsetTop
      left -= root.offsetLeft
      break
    }
    at = parent
  }
  return { top, left }
}

export function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** The snappy spring as the stylesheet defines it, for the Web Animations API. */
function snappy(root: Element): string {
  const v = getComputedStyle(root).getPropertyValue('--motion-snappy').trim()
  return v || 'ease-out'
}

const FLIP_MS = 450

/** How far a running slide currently has the element from where it is laid out. */
function inFlight(el: HTMLElement): number {
  let y = 0
  for (const a of el.getAnimations?.() ?? []) {
    if (a.id !== 'vp-flip') continue
    const m = getComputedStyle(el).transform
    if (m && m !== 'none') y = new DOMMatrixReadOnly(m).m42
    a.cancel()
  }
  return y
}

/** How long after the list first mounts a move is not animated. */
const SETTLE_MS = 1500

/**
 * Rows that change places slide to the new place instead of jumping there.
 *
 * The sidebar re-sorts itself: a session that starts waiting climbs above the
 * ones that are working. Jumping, a row you were about to click is suddenly a
 * different row, and the only trace of what happened is that you clicked the
 * wrong thing. Sliding, the eye follows the one that moved.
 *
 * After every render each row's laid-out top is compared with the one it had
 * last time, and a row that moved is drawn back where it was and released to
 * its new place on the snappy spring. A slide that is interrupted starts the
 * next from where the row is on screen, not from where it was laid out. A row
 * that has just appeared, or a move under reduced motion, is not animated.
 */
export function useFlip(root: RefObject<HTMLElement | null>, selector: string, keyAttr: string) {
  const last = useRef(new Map<string, number>())
  const lastWidth = useRef(0)
  const born = useRef(0)
  // Set by capture(): `last` then holds where rows are on screen, not where
  // they were laid out, and the next pass starts each slide from there.
  const seen = useRef(false)
  useLayoutEffect(() => {
    const box = root.current
    if (!box) {
      // Unmounted (the rail): what was measured belongs to a list that is gone.
      last.current = new Map()
      lastWidth.current = 0
      return
    }
    const fromScreen = seen.current
    seen.current = false
    const before = last.current
    const now = new Map<string, number>()
    // A list that changed width since it was last measured (a window resize,
    // the sidebar dragged wider) has rows that moved because they rewrapped,
    // not because the order changed. Measured then, they would all slide on
    // the next poll for no reason anybody can see; so that pass only takes
    // the new places down.
    const width = box.clientWidth
    const resized = width !== lastWidth.current
    lastWidth.current = width
    // Nor while the page is still arriving: the first second after sign-in is
    // states landing one after another (a bell, a hook's report), and rows
    // sliding over each other then are the list settling, not a change
    // anybody saw happen.
    const now0 = performance.now()
    if (!born.current) born.current = now0
    const settling = now0 - born.current < SETTLE_MS
    const still = resized || settling || prefersReducedMotion() || typeof Element.prototype.animate !== 'function'
    let easing: string | null = null
    for (const el of box.querySelectorAll<HTMLElement>(selector)) {
      const key = el.getAttribute(keyAttr)
      if (!key) continue
      const top = layoutBox(el, box).top
      now.set(key, top)
      const was = before.get(key)
      if (was === undefined || still) continue
      // A captured position already includes whatever slide was running, so
      // the slide is only stopped, not added.
      const flight = inFlight(el)
      const dy = was - top + (fromScreen ? 0 : flight)
      if (Math.abs(dy) < 1) continue
      easing ??= snappy(box)
      el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], {
        duration: FLIP_MS,
        easing,
        id: 'vp-flip',
      })
    }
    last.current = now
  })

  /**
   * Takes down where every row is *on screen* -- with whatever translate a
   * drag gave it and whatever slide is running -- so that the render that
   * follows starts each row's slide from there.
   *
   * For the end of a drag. During one, rows are drawn away from where they
   * are laid out (the lifted one under the finger, the others moved aside),
   * and on the drop the order changes and those offsets are cleared in the
   * same frame. Measured from layout, the lifted row would jump back to where
   * it started and slide from there to where it was dropped -- away from the
   * finger and back again.
   */
  return () => {
    const box = root.current
    if (!box) return
    const origin = box.getBoundingClientRect().top - box.scrollTop
    const now = new Map<string, number>()
    for (const el of box.querySelectorAll<HTMLElement>(selector)) {
      const key = el.getAttribute(keyAttr)
      if (key) now.set(key, el.getBoundingClientRect().top - origin)
    }
    last.current = now
    seen.current = true
  }
}

/**
 * The selection as one thing that moves, rather than a background that blinks
 * off one row and on at another.
 *
 * `pill` is an absolutely placed element inside `root`; after every render it
 * is moved onto whichever element under `root` matches `selector`, in root's
 * content coordinates, and hidden when nothing does (the selected row is in a
 * collapsed project, or nothing is selected). Every render, since what moves
 * the selected row -- a re-sort, a project folding above it, a rename wrapping
 * -- is always one. Written to the element directly rather than through state:
 * a measurement that comes back as state is a second render of the whole
 * sidebar for every one it already did.
 *
 * root carries data-pill="on" while the pill is drawn, which is what lets the
 * selected row stop drawing a background of its own (styles.css).
 */
export function usePill(root: RefObject<HTMLElement | null>, pill: RefObject<HTMLElement | null>, selector: string) {
  const shown = useRef(false)
  const was = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    // A new pill element (the list was unmounted -- the sidebar folded to its
    // rail and back) starts hidden, whatever the old one was.
    if (pill.current !== was.current) shown.current = false
    was.current = pill.current
    shown.current = syncPill(root.current, pill.current, selector, shown.current)
  })
  // A fold opening above the selected row (`.vp-fold`, the ended temporary
  // sessions) moves it for 180ms *after* the render that opened it, so the
  // measurement above lands on the old layout and the pill stayed on whatever
  // row slid under it. Followed every frame while a fold is moving, and once
  // more where it stops.
  useLayoutEffect(() => {
    const box = root.current
    if (!box) return
    let raf = 0
    let moving = 0
    const tick = () => {
      shown.current = syncPill(box, pill.current, selector, shown.current)
      if (moving > 0) raf = requestAnimationFrame(tick)
    }
    const run = (e: TransitionEvent) => {
      if (e.propertyName !== 'grid-template-rows') return
      if (moving++ === 0) raf = requestAnimationFrame(tick)
    }
    const end = (e: TransitionEvent) => {
      if (e.propertyName !== 'grid-template-rows' || moving === 0) return
      if (--moving === 0) {
        cancelAnimationFrame(raf)
        tick()
      }
    }
    box.addEventListener('transitionrun', run)
    box.addEventListener('transitionend', end)
    box.addEventListener('transitioncancel', end)
    return () => {
      cancelAnimationFrame(raf)
      box.removeEventListener('transitionrun', run)
      box.removeEventListener('transitionend', end)
      box.removeEventListener('transitioncancel', end)
    }
  }, [root, pill, selector])
}

/** Moves the pill; returns whether it is now shown. */
function syncPill(box: HTMLElement | null, p: HTMLElement | null, selector: string, shown: boolean): boolean {
  if (!box || !p) return shown
  const el = box.querySelector<HTMLElement>(selector)
  if (!el) {
    if (shown) {
      p.style.setProperty('opacity', '0')
      box.removeAttribute('data-pill')
    }
    return false
  }
  const { top, left } = layoutBox(el, box)
  // Only what changed: this runs on every render of the sidebar, and a write
  // that changes nothing still dirties the layout for the next read.
  const set = (prop: string, value: string) => {
    if (p.style.getPropertyValue(prop) !== value) p.style.setProperty(prop, value)
  }
  const place = () => {
    set('left', `${left}px`)
    set('width', `${el.offsetWidth}px`)
    set('height', `${el.offsetHeight}px`)
    set('transform', `translateY(${top}px)`)
  }
  if (shown) {
    place()
    return true
  }
  // Appearing: put it there, then let it show. Sliding in from wherever it
  // was last hidden would be a movement that means nothing.
  p.setAttribute('data-instant', '')
  place()
  void p.offsetWidth
  p.removeAttribute('data-instant')
  p.style.setProperty('opacity', '1')
  box.setAttribute('data-pill', 'on')
  return true
}
