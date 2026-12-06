import { useCallback, useEffect, useRef } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'

import { prefersReducedMotion } from './flip'

/**
 * A sheet or a drawer that follows the finger, and goes or comes back
 * depending on where the finger was heading when it let go.
 *
 * On a phone the way to close a sheet is to pull it down. A sheet that only
 * closes from its scrim or a button is a web page imitating a sheet, and the
 * thumb finds out on the first pull.
 *
 * The offset is written to the CSS `translate` property, not `transform`:
 * the entrance and the exit are keyframes on `transform`, and the two compose.
 * A sheet let go half way down leaves from where it is, because the exit
 * (Presence) runs its transform on top of the translate that is still there.
 *
 * Decided by projection, the way UIKit decides: where the sheet would come to
 * rest if it kept decelerating from the speed it was let go at. A slow drag
 * past half way goes; a short flick goes; a long slow drag that is let go
 * moving back up stays.
 *
 * `sign` is the direction that dismisses along `axis`: +1 for a sheet pulled
 * down, -1 for a drawer pushed left. Movement the other way is resisted, not
 * refused, so the sheet still answers the finger.
 */
export function useSwipeDismiss<T extends HTMLElement = HTMLDivElement>(
  axis: 'x' | 'y',
  sign: 1 | -1,
  onDismiss: () => void,
) {
  const target = useRef<T | null>(null)
  const drag = useRef<{
    id: number
    x0: number
    y0: number
    last: number
    lastT: number
    v: number
    live: boolean
  } | null>(null)
  const dismiss = useRef(onDismiss)
  useEffect(() => {
    dismiss.current = onDismiss
  })

  const along = useCallback((e: { clientX: number; clientY: number }) => (axis === 'y' ? e.clientY : e.clientX), [axis])

  const onPointerDown = useCallback(
    (e: ReactPointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      // One finger owns the gesture. A second one landing mid-drag used to
      // replace it, and the first lifting then left the sheet stranded half
      // way with its transition off.
      if (drag.current || !e.isPrimary) return
      // A drag that starts in a text field is selecting text, not moving the
      // drawer.
      if ((e.target as Element).closest?.('input, textarea, [contenteditable="true"]')) return
      drag.current = { id: e.pointerId, x0: e.clientX, y0: e.clientY, last: along(e), lastT: e.timeStamp, v: 0, live: false }
    },
    [along],
  )

  const onPointerMove = useCallback(
    (e: ReactPointerEvent) => {
      const d = drag.current
      const el = target.current
      if (!d || d.id !== e.pointerId || !el) return
      const dx = e.clientX - d.x0
      const dy = e.clientY - d.y0
      if (!d.live) {
        // Not a drag until it has moved, and moved mostly along the axis: a
        // tap on a tab in the sheet's header is not a pull, and a vertical
        // scroll in the drawer is not a push.
        const main = Math.abs(axis === 'y' ? dy : dx)
        const cross = Math.abs(axis === 'y' ? dx : dy)
        if (main < 8) return
        if (cross > main) {
          drag.current = null
          return
        }
        d.live = true
        ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
        el.style.setProperty('transition', 'none')
      }
      const p = along(e)
      const dt = Math.max(1, e.timeStamp - d.lastT)
      // Smoothed: a single late event otherwise decides the whole gesture.
      d.v = 0.7 * (((p - d.last) * sign) / dt) + 0.3 * d.v
      d.last = p
      d.lastT = e.timeStamp
      const raw = (axis === 'y' ? dy : dx) * sign
      const offset = raw >= 0 ? raw : -rubber(-raw)
      el.style.setProperty('translate', axis === 'y' ? `0 ${offset * sign}px` : `${offset * sign}px 0`)
    },
    [along, axis, sign],
  )

  const end = useCallback(
    (e: ReactPointerEvent, cancelled: boolean) => {
      const d = drag.current
      if (!d || d.id !== e.pointerId) return
      drag.current = null
      const el = target.current
      if (!d.live || !el) return
      const raw = ((axis === 'y' ? e.clientY - d.y0 : e.clientX - d.x0) * sign)
      const size = axis === 'y' ? el.offsetHeight : el.offsetWidth
      // A finger still for a moment before lifting has no speed left.
      const v = e.timeStamp - d.lastT > 80 ? 0 : d.v
      if (!cancelled && shouldDismiss(raw, v, size)) {
        dismiss.current()
        return
      }
      el.style.setProperty(
        'transition',
        prefersReducedMotion() ? 'none' : 'translate 450ms var(--motion-snappy)',
      )
      el.style.setProperty('translate', '0 0')
      // Gone once it is home: an inline transition left behind would
      // override the element's own for good, and a translate left behind
      // would offset it the next time it opens.
      const settle = () => {
        el.style.removeProperty('transition')
        el.style.removeProperty('translate')
      }
      if (prefersReducedMotion()) settle()
      else el.addEventListener('transitionend', settle, { once: true })
    },
    [axis, sign],
  )

  return {
    ref: target,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: (e: ReactPointerEvent) => end(e, false),
      onPointerCancel: (e: ReactPointerEvent) => end(e, true),
    },
  }
}

/** How far a thing pulled the wrong way actually moves: less and less. */
export function rubber(x: number): number {
  // UIKit's: d * (1 - 1 / (x * c / d + 1)), with d the room it may give.
  const d = 80
  return d * (1 - 1 / ((x * 0.55) / d + 1))
}

/**
 * Whether a release at `offset` px along the dismissing direction, moving at
 * `v` px/ms that way, should finish the dismissal. The rest position is
 * projected with UIKit's normal deceleration rate (0.998 per ms):
 * offset + v * 0.998 / (1 - 0.998).
 */
export function shouldDismiss(offset: number, v: number, size: number): boolean {
  if (offset <= 0) return false
  const projected = offset + (v * 0.998) / (1 - 0.998)
  return projected > size / 2
}
