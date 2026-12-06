import { useEffect, useState, useSyncExternalStore } from 'react'
import { AlertTriangle, CheckCircle2, Info, X } from 'lucide-react'

import { t, useLang } from '../i18n'
import { prefersReducedMotion } from './flip'
import { safeText } from './text'
import { dismissToast, subscribeToasts, toastsSnapshot, type Toast, type ToastKind } from './toasts'

/**
 * Shape first, colour second.
 *
 * Red line 4: colour is never the only carrier of meaning. A round tick, a
 * triangle and a circled i are three different silhouettes at a glance and in a
 * greyscale screenshot, and they are the same three shapes the state dot uses
 * for the same reason.
 */
const ICON: Record<ToastKind, typeof Info> = {
  info: Info,
  success: CheckCircle2,
  error: AlertTriangle,
}

const TINT: Record<ToastKind, string> = {
  info: 'var(--vp-accent)',
  success: 'var(--vp-state-done)',
  error: 'var(--vp-state-crashed)',
}

/**
 * Where the panel says what just happened.
 *
 * Two placements, and the phone one is not the desktop one moved.
 *
 * On a wide screen: the bottom-right corner, floating, stacked with the newest
 * nearest the corner because that is where the eye already is.
 *
 * On a phone: a zero-height anchor sitting in the layout immediately above the
 * compose box, with the stack growing upward out of it. The bottom of a phone
 * screen is the compose box, the key bar and -- whenever anybody is typing --
 * the software keyboard, so a fixed offset from the bottom of the window is
 * either on top of the controls or underneath the keyboard, and which one it is
 * depends on hardware the page is not reliably told about. Anchoring to the top
 * edge of that chrome is the same answer without measuring anything: the
 * keyboard pushes the chrome, the chrome carries the anchor, and the toast
 * cannot cover either.
 *
 * Nothing here holds the pointer. The stack is `pointer-events-none` and only
 * the dismiss buttons take it back, so a toast over the terminal never eats the
 * click aimed at what is underneath it.
 */
export function ToastStack({ narrow }: { narrow: boolean }) {
  useLang()
  const toasts = useSyncExternalStore(subscribeToasts, toastsSnapshot, toastsSnapshot)
  const shown = useDeparting(toasts)
  if (shown.length === 0) return null

  const stack = (
    <div
      data-testid="toasts"
      className={`pointer-events-none flex flex-col gap-2 ${
        narrow ? 'absolute right-2 bottom-1 left-2' : 'fixed right-4 bottom-4 z-[60] w-80 max-w-[calc(100vw-2rem)]'
      }`}
    >
      {shown.map(({ toast, leaving }) => {
        const Icon = ICON[toast.kind]
        return (
          <div
            key={toast.id}
            // A toast on its way out is no longer one of the toasts: it is
            // inert, and it does not answer to the name the checks count by.
            data-testid={leaving ? 'toast-leaving' : 'toast'}
            data-vp-leaving={leaving ? '' : undefined}
            inert={leaving}
            data-toast-kind={toast.kind}
            // role=status is announced when the reader gets to it; an error is
            // the one worth interrupting for.
            role={toast.kind === 'error' ? 'alert' : 'status'}
            className="vp-toast-in pointer-events-auto flex items-start gap-2 rounded-vp border border-hairline vp-solid px-3 py-2 shadow-lg"
          >
            <Icon size={14} className="mt-px shrink-0" style={{ color: TINT[toast.kind] }} />
            <span className="min-w-0 flex-1 text-vp-base leading-relaxed text-ink">
              {/* safeText, not because the dictionary needs it but because the
                  parameters do: a toast about an upload carries a filename, and
                  one about a failure carries whatever the server said. Both are
                  channels a directional override travels down. */}
              {safeText(t(toast.key, toast.params))}
              {toast.detail && (
                <span className="block text-ink-2">{safeText(toast.detail)}</span>
              )}
              {toast.progress !== undefined && (
                <span
                  data-testid="toast-progress"
                  role="progressbar"
                  // Named, or a screen reader says "progress bar, 50 percent"
                  // about nothing in particular. An upload is the only thing
                  // that puts a bar on a toast; when something else does, this
                  // becomes a field on the spec.
                  aria-label={t('upload.progress')}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(toast.progress * 100)}
                  className="mt-1 block h-1 overflow-hidden rounded-full bg-surface-2"
                >
                  <span
                    className="block h-full rounded-full transition-[width] duration-150 ease-vp"
                    style={{
                      width: `${Math.round(toast.progress * 100)}%`,
                      background: TINT[toast.kind],
                    }}
                  />
                </span>
              )}
            </span>
            {toast.count > 1 && (
              <span
                data-testid="toast-count"
                className="tabular shrink-0 rounded-full bg-surface-2 px-1.5 text-vp-xs text-ink-2"
              >
                ×{toast.count}
              </span>
            )}
            <button
              type="button"
              data-testid="toast-dismiss"
              onClick={() => dismissToast(toast.id)}
              aria-label={t('toast.dismiss')}
              title={t('toast.dismiss')}
              className="vp-control -mr-1"
            >
              <X size={12} />
            </button>
          </div>
        )
      })}
    </div>
  )

  if (!narrow) return stack
  // h-0, so the stack costs the layout nothing. A toast that took space in the
  // column would resize the terminal under it -- and resizing the terminal
  // means reflowing the grid for every viewer of that session, twice, for a
  // sentence about an upload.
  return (
    <div className="pointer-events-none relative z-[60] h-0 shrink-0">{stack}</div>
  )
}

/**
 * The toasts on screen: the current ones, and for a moment the ones that have
 * just been dismissed, in the places they were, so they can leave rather than
 * vanish (Presence.tsx says why; this is the same thing for a list, where an
 * item that is gone from the store is gone from the parent too).
 */
function useDeparting(toasts: readonly Toast[]): { toast: Toast; leaving: boolean }[] {
  const [shown, setShown] = useState<{ toast: Toast; leaving: boolean }[]>(() =>
    toasts.map((toast) => ({ toast, leaving: false })),
  )
  const [seen, setSeen] = useState(toasts)
  if (seen !== toasts) {
    setSeen(toasts)
    const now = new Map(toasts.map((x) => [x.id, x]))
    const next = shown.map((e) => {
      const live = now.get(e.toast.id)
      return live ? { toast: live, leaving: false } : { toast: e.toast, leaving: true }
    })
    const had = new Set(shown.map((e) => e.toast.id))
    for (const x of toasts) if (!had.has(x.id)) next.push({ toast: x, leaving: false })
    setShown(next)
  }

  const leavingIds = shown.filter((e) => e.leaving).map((e) => e.toast.id).join(',')
  useEffect(() => {
    if (!leavingIds) return
    const ids = new Set(leavingIds.split(',').map(Number))
    // The exit is 160ms; the cap covers it with room. Reduced motion collapses
    // the animation but not this, which only costs an invisible element
    // staying a little longer.
    const timer = window.setTimeout(() => {
      setShown((list) => list.filter((e) => !(e.leaving && ids.has(e.toast.id))))
    }, prefersReducedMotion() ? 0 : 200)
    return () => window.clearTimeout(timer)
  }, [leavingIds])
  return shown
}
