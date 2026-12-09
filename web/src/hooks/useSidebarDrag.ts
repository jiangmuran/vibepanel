import { useCallback, useEffect, useLayoutEffect, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, RefObject } from 'react'

import { isEnter } from '../components/enter'
import { layoutBox } from '../components/flip'
import {
  LIFT,
  edgeSpeed,
  moveTo,
  planProjects,
  planProjectsAt,
  planSession,
  planSessionInto,
  sameOrder,
  step,
  type Box,
  type GroupBoxes,
  type Plan,
  type SessionPlan,
} from '../components/sidebarDrag'

export type DragKind = 'project' | 'session'

export interface Lifted {
  kind: DragKind
  id: string
  /** The project a session was lifted from; empty for a project. */
  from: string
  via: 'pointer' | 'keyboard'
}

/** What the sidebar is drawing, read fresh on every frame of a drag. */
export interface DragModel {
  /** Every project that takes part, in the order drawn. */
  projects: string[]
  /** The index a session would take among a project's other sessions. */
  landing: (project: string, session: string) => number
  /** What to call a project or a session, for the screen reader. */
  name: (kind: DragKind, id: string) => string
}

export interface DragWords {
  lifted: (name: string) => string
  at: (name: string, n: number, total: number) => string
  into: (name: string, project: string) => string
  dropped: (name: string) => string
  cancelled: (name: string) => string
}

export interface DragOptions {
  nav: RefObject<HTMLElement | null>
  /** The selection pill (flip.ts usePill), which follows its row aside. */
  pill: RefObject<HTMLElement | null>
  slot: RefObject<HTMLElement | null>
  zone: RefObject<HTMLElement | null>
  model: DragModel
  words: DragWords
  /** Hands the rows' on-screen positions to the FLIP pass (flip.ts). */
  capture: () => void
  onProjects: (ids: string[]) => void
  onMove: (session: string, project: string) => void
  /** Lifted by holding and let go without moving: what a hold did before
   *  there was a drag, which is open the name for editing. */
  onHeld: (kind: DragKind, id: string) => void
}

export interface DragUi {
  setLifted: (v: Lifted | null) => void
  setOver: (v: string | null) => void
  setLanded: (v: { kind: DragKind; id: string } | null) => void
  setSaid: (v: string) => void
}

interface Press {
  kind: DragKind
  id: string
  from: string
  pointerId: number
  touch: boolean
  handle: boolean
  x0: number
  y0: number
  y: number
  timer: number
  lifted: boolean
  via: 'pointer' | 'keyboard'
  /** Lifted by holding still, not by moving. */
  held: boolean
  /** Moved since it lifted, past what a held finger drifts. */
  moved: boolean
  /** Where in the lifted box the finger took hold, in px from its top. */
  grab: number
  /** The keyboard's chosen place: an index among projects, or a project. */
  index: number
  group: string
  plan: Plan | SessionPlan | null
  /** What was last announced and buzzed for, so each is said once. */
  target: string
}

const esc = (s: string) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(s) : s.replace(/["\\]/g, '\\$&'))
const sel = (attr: string, id: string) => `[${attr}="${esc(id)}"]`

function buzz(ms: number) {
  try {
    navigator.vibrate?.(ms)
  } catch {
    // Not allowed before the page has been touched, and absent on iOS.
  }
}

/**
 * The machinery, made once per sidebar and kept outside React's render: a
 * drag is sixty writes a second to the DOM and a handful of state changes in
 * its whole life, and only the second belong in a render.
 */
export function createDragController(ui: DragUi) {
  let current: DragOptions | null = null
  const opts = () => current!
  let press: Press | null = null
  let raf = 0
  let landTimer = 0
  let listeners: (() => void) | null = null
  let swallow: ((e: MouseEvent) => void) | null = null
  let still: ((e: MouseEvent) => void) | null = null
  let clear: (() => void) | null = null
  let clearTimer = 0
  const touched = new Set<HTMLElement>()

  const clearDropGuard = () => {
    if (clearTimer) {
      window.clearTimeout(clearTimer)
      clearTimer = 0
    }
    if (swallow) {
      window.removeEventListener('click', swallow, true)
      swallow = null
    }
    if (still) {
      window.removeEventListener('mousedown', still, true)
      still = null
    }
    if (clear) {
      window.removeEventListener('pointerup', clear, true)
      window.removeEventListener('pointercancel', clear, true)
      window.removeEventListener('mouseup', clear, true)
      clear = null
    }
  }

  const unitOf = (kind: DragKind, id: string) =>
    opts().nav.current?.querySelector<HTMLElement>(
      kind === 'project' ? sel('data-drag-project', id) : sel('data-drag-session', id),
    ) ?? null

  const shift = (el: HTMLElement | null, px: number) => {
    if (!el) return
    const v = Math.abs(px) < 0.5 ? '' : `0 ${px}px`
    if (el.style.translate !== v) el.style.translate = v
    touched.add(el)
  }

  // An overlay appearing is put where it goes; after that it slides.
  const place = (el: HTMLElement | null, x: number, y: number, height: number, width?: number) => {
    if (!el) return
    const first = el.dataset.on !== 'true'
    if (first) el.setAttribute('data-instant', '')
    el.style.translate = `${x}px ${y}px`
    el.style.height = `${Math.max(0, height)}px`
    if (width !== undefined) el.style.width = `${width}px`
    if (first) {
      void el.offsetWidth
      el.removeAttribute('data-instant')
      el.dataset.on = 'true'
    }
  }
  const hide = (el: HTMLElement | null) => {
    if (el) el.dataset.on = 'false'
  }

  /** Measures, decides and draws one frame of a drag. */
  const frame = () => {
    const st = press
    const o = opts()
    const nav = o.nav.current
    if (!st?.lifted || !nav) return
    const { model, words } = o
    const rect = nav.getBoundingClientRect()
    if (st.via === 'pointer') {
      // The list scrolls under a finger held near its edge, so a project
      // can be taken past the ones on screen.
      const v = edgeSpeed(st.y, rect.top, rect.bottom)
      if (v !== 0) nav.scrollTop += v
    }
    const unit = unitOf(st.kind, st.id)
    if (!unit) {
      // It went while lifted: the session ended, the project was removed.
      end(false)
      return
    }
    const finger = st.y - rect.top + nav.scrollTop
    const home = layoutBox(unit, nav)
    let target: string
    let say: string
    if (st.kind === 'project') {
      const boxes: Box[] = []
      for (const id of model.projects) {
        const el = unitOf('project', id)
        if (el) boxes.push({ key: id, top: layoutBox(el, nav).top, height: el.offsetHeight })
      }
      const header = nav.querySelector<HTMLElement>(sel('data-drag-header', st.id))
      const half = Math.min(unit.offsetHeight, header?.offsetHeight ?? unit.offsetHeight) / 2
      const plan =
        st.via === 'pointer'
          ? planProjects(boxes, st.id, finger - st.grab + half)
          : planProjectsAt(boxes, st.id, st.index)
      st.plan = plan
      st.index = plan.index
      for (const b of boxes) if (b.key !== st.id) shift(unitOf('project', b.key), plan.shifts.get(b.key) ?? 0)
      shift(unit, (st.via === 'pointer' ? finger - st.grab : plan.slotTop) - home.top)
      place(o.slot.current, home.left, plan.slotTop, unit.offsetHeight, unit.offsetWidth)
      target = String(plan.index)
      say = words.at(model.name('project', st.id), plan.index + 1, boxes.length)
    } else {
      const groups: GroupBoxes[] = []
      for (const pid of model.projects) {
        const h = nav.querySelector<HTMLElement>(sel('data-drag-header', pid))
        if (!h) continue
        const rows: Box[] = []
        for (const r of nav.querySelectorAll<HTMLElement>(sel('data-drag-in', pid))) {
          const sid = r.getAttribute('data-drag-session')
          if (sid) rows.push({ key: sid, top: layoutBox(r, nav).top, height: r.offsetHeight })
        }
        groups.push({ id: pid, header: { key: `h:${pid}`, top: layoutBox(h, nav).top, height: h.offsetHeight }, rows })
      }
      const plan =
        st.via === 'pointer'
          ? planSession(groups, st.id, finger - st.grab + unit.offsetHeight / 2, (g) => model.landing(g, st.id))
          : planSessionInto(groups, st.id, st.group, model.landing(st.group, st.id))
      if (!plan) {
        end(false)
        return
      }
      st.plan = plan
      st.group = plan.group
      for (const g of groups) {
        shift(nav.querySelector<HTMLElement>(sel('data-drag-header', g.id)), plan.shifts.get(`h:${g.id}`) ?? 0)
        for (const r of g.rows) if (r.key !== st.id) shift(unitOf('session', r.key), plan.shifts.get(r.key) ?? 0)
      }
      shift(unit, (st.via === 'pointer' ? finger - st.grab : plan.slotTop) - home.top)
      // The slot is the row's size and not the row's with its summary line
      // under it: that line is part of what moves, not of what is aimed.
      const card = unit.firstElementChild as HTMLElement | null
      const at = card ? layoutBox(card, nav) : home
      place(o.slot.current, at.left, plan.slotTop, card?.offsetHeight ?? unit.offsetHeight, card?.offsetWidth ?? unit.offsetWidth)
      if (plan.group !== st.from) place(o.zone.current, 0, plan.zoneTop - 4, plan.zoneBottom - plan.zoneTop + 8)
      else hide(o.zone.current)
      target = plan.group
      say = words.into(model.name('session', st.id), model.name('project', plan.group))
    }
    // A selected row in a box that moved aside: the pill goes with it.
    const pill = o.pill.current
    const cur = nav.querySelector<HTMLElement>('[data-testid="session-row"][aria-current="true"]')
    const carrier = cur?.closest<HTMLElement>(st.kind === 'project' ? '[data-drag-project]' : '[data-drag-session]')
    if (pill && carrier && carrier !== unit) pill.style.translate = carrier.style.translate
    if (target !== st.target) {
      // The first frame is the lift, which has said and buzzed already.
      if (st.target !== '') {
        if (st.via === 'pointer') buzz(4)
        ui.setSaid(say)
      }
      st.target = target
      if (st.kind === 'session') ui.setOver(target)
    }
    if (st.via === 'pointer') raf = requestAnimationFrame(frame)
  }

  const end = (commit: boolean) => {
    const st = press
    press = null
    cancelAnimationFrame(raf)
    raf = 0
    listeners?.()
    listeners = null
    if (!commit) clearDropGuard()
    if (typeof document !== 'undefined') document.documentElement.removeAttribute('data-vp-dragging')
    if (!st) {
      current?.nav.current?.removeAttribute('data-dragging')
      return
    }
    window.clearTimeout(st.timer)
    if (!st.lifted) {
      current?.nav.current?.removeAttribute('data-dragging')
      return
    }
    const o = opts()
    const { model, words } = o
    const nav = o.nav.current
    const name = model.name(st.kind, st.id)

    if (commit && st.via === 'pointer') {
      clearDropGuard()
      if (st.touch) {
        // The touch press can synthesise a delayed tap (mousedown + click) a
        // task after touchend: swallow the click so dropping on a row does not
        // select it or close the phone's drawer, and prevent the synthetic
        // mousedown from blurring a rename opened by holding in place.
        const onSwallow = (e: MouseEvent) => {
          e.stopPropagation()
          e.preventDefault()
          if (swallow === onSwallow) {
            window.removeEventListener('click', onSwallow, true)
            swallow = null
          }
        }
        const onStill = (e: MouseEvent) => e.preventDefault()
        swallow = onSwallow
        still = onStill
        window.addEventListener('click', onSwallow, true)
        window.addEventListener('mousedown', onStill, true)
        clearTimer = window.setTimeout(clearDropGuard, 400)
      } else {
        // Mouse drop: swallow at most the synchronous synthesis click from
        // this release, and clear immediately after so neither mousedown focus
        // nor a fast second click within 400ms is ever blocked.
        const onSwallow = (e: MouseEvent) => {
          e.stopPropagation()
          e.preventDefault()
          clearDropGuard()
        }
        const onMouseUp = () => {
          if (clear === onMouseUp) {
            window.removeEventListener('mouseup', onMouseUp, true)
            clear = null
          }
          if (clearTimer) window.clearTimeout(clearTimer)
          clearTimer = window.setTimeout(clearDropGuard, 0)
        }
        swallow = onSwallow
        clear = onMouseUp
        window.addEventListener('click', onSwallow, true)
        window.addEventListener('mouseup', onMouseUp, true)
        clearTimer = window.setTimeout(clearDropGuard, 0)
      }
    }

    let projects: string[] | null = null
    let into: string | null = null
    if (commit && st.plan) {
      if (st.kind === 'project') {
        const next = moveTo(model.projects, st.id, (st.plan as Plan).index)
        if (!sameOrder(next, model.projects)) projects = next
      } else {
        const g = (st.plan as SessionPlan).group
        if (g !== st.from) into = g
      }
    }

    // Where everything is on screen, before the offsets go, so the render
    // below slides each row from there.
    o.capture()
    const offsets = [...touched]
    touched.clear()
    for (const el of offsets) {
      el.style.transition = 'none'
      el.style.translate = ''
      el.removeAttribute('data-lifted-unit')
    }
    // The pill keeps its transition: its slide back from the offset runs
    // beside its slide to the row's new place, on the same spring, and the
    // two cancel out for a row that did not move on screen.
    if (o.pill.current) o.pill.current.style.translate = ''
    hide(o.slot.current)
    hide(o.zone.current)
    nav?.removeAttribute('data-dragging')
    document.documentElement.removeAttribute('data-vp-dragging')

    if (projects) o.onProjects(projects)
    if (into) o.onMove(st.id, into)
    const changed = projects !== null || into !== null
    if (changed && st.via === 'pointer') buzz(8)
    ui.setSaid(changed ? words.dropped(name) : commit ? '' : words.cancelled(name))
    ui.setLifted(null)
    ui.setOver(null)
    ui.setLanded({ kind: st.kind, id: st.id })
    window.clearTimeout(landTimer)
    landTimer = window.setTimeout(() => {
      ui.setLanded(null)
      opts().nav.current?.removeAttribute('data-pill-hold')
    }, 460)
    // The offsets were cleared with their transition off; it comes back once
    // that has been drawn, or the next drag's first move would not slide.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        for (const el of offsets) el.style.transition = ''
      }),
    )
    if (st.via === 'keyboard') {
      // The row may have been remounted in another group, which takes the
      // focus with it; the person is still on it.
      requestAnimationFrame(() => {
        const q =
          st.kind === 'project'
            ? sel('data-drag-grip', st.id)
            : `[data-testid="session-row"]${sel('data-session-id', st.id)}`
        opts().nav.current?.querySelector<HTMLElement>(q)?.focus()
      })
    }
    if (st.held && !st.moved && commit) o.onHeld(st.kind, st.id)
  }

  const lift = (st: Press) => {
    const o = opts()
    const nav = o.nav.current
    const unit = unitOf(st.kind, st.id)
    if (!nav || !unit) {
      end(false)
      return
    }
    const rect = nav.getBoundingClientRect()
    // From where it was pressed, not where the pointer is now: a mouse lifts
    // on its first move past the slop, and a quick one is already tens of
    // pixels on. Measured from there, the row trailed the pointer by that
    // much for the whole drag and a flick to the top landed one place short.
    st.grab = st.y0 - rect.top + nav.scrollTop - layoutBox(unit, nav).top
    st.lifted = true
    st.target = ''
    st.index = Math.max(0, o.model.projects.indexOf(st.kind === 'project' ? st.id : st.from))
    st.group = st.from
    nav.setAttribute('data-dragging', st.kind)
    if (st.via === 'pointer') {
      buzz(10)
      document.documentElement.setAttribute('data-vp-dragging', '')
    }
    unit.setAttribute('data-lifted-unit', st.via)
    touched.add(unit)
    // The selection pill slides, so it cannot keep up with a box under a
    // finger; the lifted row draws its own selection until it has landed
    // (styles.css).
    if (unit.querySelector('[aria-current="true"]')) nav.setAttribute('data-pill-hold', '')
    ui.setLifted({ kind: st.kind, id: st.id, from: st.from, via: st.via })
    ui.setSaid(o.words.lifted(o.model.name(st.kind, st.id)))
    if (st.via === 'pointer') raf = requestAnimationFrame(frame)
  }

  const listen = (st: Press) => {
    const move = (e: PointerEvent) => {
      if (e.pointerId !== st.pointerId || press !== st) return
      st.y = e.clientY
      const dist = Math.hypot(e.clientX - st.x0, e.clientY - st.y0)
      if (!st.lifted) {
        if (st.touch) {
          // Moving before the hold is up is a scroll, and the browser has it.
          if (dist > LIFT.touchSlop) end(false)
        } else if (dist > LIFT.mouseSlop) {
          lift(st)
        }
        return
      }
      if (dist > LIFT.touchSlop) st.moved = true
    }
    const up = (e: PointerEvent) => {
      if (e.pointerId !== st.pointerId || press !== st) return
      // Decide from where it was let go, not from the last frame drawn: a
      // quick flick lifts and lands between two frames, and the plan the
      // drop commits was the lift's, or none -- the project went nowhere.
      if (st.lifted) {
        cancelAnimationFrame(raf)
        frame()
        if (press !== st) return
      }
      end(true)
    }
    const cancel = (e: PointerEvent) => {
      if (e.pointerId !== st.pointerId || press !== st) return
      // The browser took the gesture (a scroll, a system gesture): nothing
      // the person chose, so nothing is committed.
      end(false)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || press !== st) return
      e.preventDefault()
      e.stopPropagation()
      end(false)
    }
    const blur = () => end(false)
    // Capture phase: the rows stop a lifted pointer's moves from bubbling, so
    // the drawer does not take them for a push (source() below), and a
    // listener in the bubble phase heard none of them either -- the lifted
    // row stayed where it was lifted while the pointer went on without it.
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerup', up, true)
    window.addEventListener('pointercancel', cancel, true)
    window.addEventListener('keydown', key, true)
    window.addEventListener('blur', blur)
    listeners = () => {
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerup', up, true)
      window.removeEventListener('pointercancel', cancel, true)
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('blur', blur)
    }
  }

  const fresh = (kind: DragKind, id: string, from: string, handle: boolean, via: 'pointer' | 'keyboard'): Press => ({
    kind,
    id,
    from,
    pointerId: -1,
    touch: false,
    handle,
    x0: 0,
    y0: 0,
    y: 0,
    timer: 0,
    lifted: false,
    via,
    held: false,
    moved: false,
    grab: 0,
    index: 0,
    group: from,
    plan: null,
    target: '',
  })

  const stepIn = (st: Press, dir: -1 | 1) => {
    const ids = opts().model.projects
    if (st.kind === 'project') st.index = step(ids.length, st.index, dir)
    else st.group = ids[step(ids.length, Math.max(0, ids.indexOf(st.group)), dir)] ?? st.group
  }

  return {
    use: (o: DragOptions) => {
      current = o
    },
    frame,
    end,
    /** Whether a lifted finger's moves should be kept from the page. */
    holding: () => press?.lifted === true,
    dispose: () => {
      end(false)
      clearDropGuard()
      cancelAnimationFrame(raf)
      raf = 0
      window.clearTimeout(landTimer)
      landTimer = 0
      listeners?.()
      listeners = null
    },

    pointerDown(kind: DragKind, id: string, from: string, handle: boolean, e: ReactPointerEvent) {
      if (press || !e.isPrimary) return
      if (e.pointerType === 'mouse' && e.button !== 0) return
      // A press on a control in the row is that control's.
      const t = e.target as Element
      if (!handle && t.closest('button, input, a, [role="menuitem"]')) return
      // The grip is inside the header: the header's own handler must not
      // start a second press for the same pointer.
      if (handle) e.stopPropagation()
      clearDropGuard()
      const st = fresh(kind, id, from, handle, 'pointer')
      st.pointerId = e.pointerId
      st.touch = e.pointerType !== 'mouse'
      st.x0 = e.clientX
      st.y0 = e.clientY
      st.y = e.clientY
      press = st
      listen(st)
      if (st.touch && handle) {
        lift(st)
      } else if (st.touch) {
        st.timer = window.setTimeout(() => {
          if (press !== st) return
          st.held = true
          lift(st)
        }, LIFT.holdMs)
      }
    },

    keyDown(kind: DragKind, id: string, from: string, handle: boolean, e: ReactKeyboardEvent): boolean {
      const st = press
      const arrow = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0
      if (st?.lifted && st.via === 'keyboard' && st.kind === kind && st.id === id) {
        if (arrow !== 0) {
          e.preventDefault()
          e.stopPropagation()
          stepIn(st, arrow as -1 | 1)
          frame()
          return true
        }
        if (isEnter(e) || e.key === ' ' || e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          end(e.key !== 'Escape')
          return true
        }
        // Leaving puts it back; anything else is swallowed while lifted.
        if (e.key === 'Tab') {
          end(false)
          return false
        }
        return true
      }
      if (st) return false
      const start = (handle && (isEnter(e) || e.key === ' ')) || (e.altKey && e.shiftKey && arrow !== 0)
      if (!start) return false
      e.preventDefault()
      e.stopPropagation()
      const next = fresh(kind, id, from, handle, 'keyboard')
      press = next
      // A click anywhere puts it back: the keyboard's lift has no finger to
      // let go, and one left lifted after the person moved on is a trap.
      const away = () => end(false)
      window.addEventListener('pointerdown', away, true)
      listeners = () => window.removeEventListener('pointerdown', away, true)
      lift(next)
      if (arrow !== 0) stepIn(next, arrow as -1 | 1)
      return true
    },
  }
}

/**
 * Dragging in the sidebar: a project among projects, a session into another
 * project. One model for a mouse, a finger and the keyboard.
 *
 * - A mouse lifts once it moves a few pixels with the button down, from a
 *   project's header or a session's row. A click stays a click.
 * - A finger lifts after holding still (LIFT.holdMs), so the list still
 *   scrolls under a finger that moves at once; or at once on a project's grip,
 *   which is a handle and nothing else. A hold let go without moving is a
 *   rename, as a hold was before.
 * - The keyboard lifts from a project's grip with Enter or Space, or with
 *   Alt+Shift+Up/Down from a grip or a session row; the arrows move it, Enter
 *   or Space put it down, Escape puts it back.
 *
 * While lifted nothing in the DOM moves: the lifted box and the boxes it
 * passes are drawn elsewhere with the CSS `translate` property, and a slot
 * shows where it lands. Not reordering the DOM is what keeps the gesture
 * alive -- a node React moves or remounts loses the pointer that was on it,
 * and on a phone that is a touch the page stops hearing. `translate` rather
 * than `transform` because the FLIP slides are on `transform` and the two
 * compose. On the drop the order changes in one render and the FLIP pass
 * (flip.ts) slides every row from where it was drawn to where it now is.
 */
export function useSidebarDrag(opts: DragOptions) {
  const [lifted, setLifted] = useState<Lifted | null>(null)
  // The project a session is over, for its header to say so.
  const [over, setOver] = useState<string | null>(null)
  // Briefly after a drop: what just landed, for its shadow to settle and for
  // a lifted project's sessions to stay folded until it has arrived.
  const [landed, setLanded] = useState<{ kind: DragKind; id: string } | null>(null)
  const [said, setSaid] = useState('')
  const [ctl] = useState(() => createDragController({ setLifted, setOver, setLanded, setSaid }))
  // Before any handler can run, and after every render: a drag reads the
  // model of the render it is drawn over, not of the one it started in.
  useLayoutEffect(() => {
    ctl.use(opts)
  })

  // The keyboard draws once the lifted project has folded, not before: the
  // slot is the folded height.
  useLayoutEffect(() => {
    if (lifted?.via === 'keyboard') ctl.frame()
  }, [lifted, ctl])

  // Once lifted, a finger moving is the drag and not the page scrolling.
  // Registered for the life of the list and not per drag: Chrome decides at
  // touchstart whether a touch's moves can be cancelled at all, from whether
  // anything non-passive was listening then -- and at touchstart nothing is
  // lifted yet.
  const nav = opts.nav
  useEffect(() => {
    const el = nav.current
    if (!el) return
    const onMove = (e: TouchEvent) => {
      if (ctl.holding() && e.cancelable) e.preventDefault()
    }
    el.addEventListener('touchmove', onMove, { passive: false })
    return () => el.removeEventListener('touchmove', onMove)
  })

  useEffect(() => () => ctl.dispose(), [ctl])

  /**
   * The press handlers for something that can be dragged. `handle` is the
   * project's grip: a finger on it lifts at once, since a handle has nothing
   * else to mean.
   */
  const source = (kind: DragKind, id: string, from: string, handle = false) => ({
    onPointerDown: (e: ReactPointerEvent) => ctl.pointerDown(kind, id, from, handle, e),
    onPointerMove: (e: ReactPointerEvent) => {
      // The phone's drawer follows a sideways push (swipe.ts) from anywhere
      // in it; a lifted row is not pushing the drawer.
      if (ctl.holding()) e.stopPropagation()
    },
    onContextMenu: (e: ReactMouseEvent) => {
      // A held finger is a long press to the browser as well, which offers
      // a menu for it on Android. A right click keeps its menu.
      if (ctl.holding() || (e.nativeEvent as PointerEvent).pointerType === 'touch') e.preventDefault()
    },
  })

  /** The keyboard's way. Returns whether the key was the drag's, so the
   *  row's own handler leaves it alone. */
  const key = (kind: DragKind, id: string, from: string, e: ReactKeyboardEvent, handle = false) =>
    ctl.keyDown(kind, id, from, handle, e)

  const cancel = useCallback(() => ctl.end(false), [ctl])

  return { lifted, over, landed, said, source, key, cancel }
}
