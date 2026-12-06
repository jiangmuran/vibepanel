import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ReactNode } from 'react'

/**
 * Keeps something on screen for as long as it takes to leave.
 *
 * Every dialog, drawer, sheet and menu in the panel was mounted with
 * `{open && <X/>}`, so closing one removed it between two frames. It arrived
 * with an animation and left with none, and the asymmetry is most of why the
 * panel felt cheap next to a native app: a thing that vanishes has no weight.
 *
 * While leaving, the subtree is rendered with the children it last had while
 * shown (the parent's `{x && <Dialog x={x}/>}` has already gone to null), it
 * carries `data-vp-leaving` for styles.css to play the exit, and it is `inert`
 * so that nothing in it can be clicked, focused or typed into a second time.
 * It unmounts when the exit animations have finished: those whose names end in
 * `-out`, since a shimmer or a spinner inside never finishes. With no exit
 * animation (reduced motion, or a layout that has none) it unmounts at once,
 * and a timer stands behind the animations in case one never reports.
 *
 * Opening it again while it is leaving keeps the same subtree: state inside
 * survives, and the entrance plays from where the exit was.
 */
export function Presence({ show, children }: { show: boolean; children: ReactNode }) {
  // What to draw while leaving: the children as they were on the last render
  // that showed them. State rather than a ref, because it is read in render.
  const [kept, setKept] = useState<ReactNode>(show ? children : null)
  if (show && kept !== children) setKept(children)

  const [leaving, setLeaving] = useState(false)
  const [was, setWas] = useState(show)
  if (was !== show) {
    setWas(show)
    setLeaving(!show)
  }

  const box = useRef<HTMLDivElement>(null)
  // Roots of portals opened inside (LeavingPortal): outside box in the DOM,
  // so neither the leaving attribute nor getAnimations would reach them.
  const [portals] = useState(() => new Set<Element>())
  useEffect(() => {
    if (!leaving) return
    let gone = false
    const done = () => {
      if (gone) return
      gone = true
      setLeaving(false)
    }
    const exits = [box.current, ...portals].flatMap((el) => exitAnimations(el))
    if (exits.length === 0) {
      done()
      return
    }
    void Promise.all(exits.map((a) => a.finished.catch(() => undefined))).then(done)
    // Longer than any exit in styles.css; only reached if an animation is
    // cancelled without settling its promise.
    const timer = window.setTimeout(done, EXIT_CAP_MS)
    return () => {
      gone = true
      window.clearTimeout(timer)
    }
  }, [leaving, portals])

  if (!show && !leaving) return null
  return (
    <div ref={box} className="contents" data-vp-leaving={leaving ? '' : undefined} inert={leaving}>
      <Leaving.Provider value={{ leaving, portals }}>{show ? children : kept}</Leaving.Provider>
    </div>
  )
}

const Leaving = createContext<{ leaving: boolean; portals: Set<Element> | null }>({ leaving: false, portals: null })

/**
 * Whether the dialog this is called in has been closed and is only playing its
 * exit. useDialogFocus lets go of the keyboard at that moment rather than when
 * the subtree finally unmounts: the subtree is inert, so the focus has already
 * fallen to <body>, and for the length of the exit Escape and Tab would still
 * be answered by a dialog that is not there.
 */
export function useLeaving(): boolean {
  return useContext(Leaving).leaving
}

/**
 * createPortal to <body> for something that may be inside a Presence: the
 * portal's root carries the leaving mark and inert itself, and is registered
 * with the Presence above so its exit is waited for. A plain portal under a
 * Presence escapes both -- the file viewer did, and closed with no exit.
 */
export function LeavingPortal({ children }: { children: ReactNode }) {
  const { leaving, portals } = useContext(Leaving)
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = root.current
    if (!el || !portals) return
    portals.add(el)
    return () => {
      portals.delete(el)
    }
  }, [portals])
  return createPortal(
    <div ref={root} className="contents" data-vp-leaving={leaving ? '' : undefined} inert={leaving}>
      {children}
    </div>,
    document.body,
  )
}

export const EXIT_CAP_MS = 600

/** The running exit animations under an element, by the `-out` naming rule. */
function exitAnimations(el: Element | null): Animation[] {
  if (!el || typeof el.getAnimations !== 'function') return []
  return el.getAnimations({ subtree: true }).filter((a) => {
    const name = (a as CSSAnimation).animationName
    return typeof name === 'string' && name.endsWith('-out')
  })
}

/**
 * The open modal matching `which` (any, by default), skipping one that is
 * only playing its exit: a closed dialog is in the page for another 240ms,
 * and every "is a dialog up?" guard that asks the DOM would otherwise still
 * get yes. One place, because the guard that forgets is the one written next.
 */
export function openModal(which?: string): Element | null {
  if (typeof document === 'undefined') return null
  const kind = which ? `[data-vp-modal="${which}"]` : '[data-vp-modal]'
  return document.querySelector(`${kind}:not([data-vp-leaving]):not([data-vp-leaving] *)`)
}
