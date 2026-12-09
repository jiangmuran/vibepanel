import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PointerEvent as ReactPointerEvent } from 'react'

import { createDragController, type DragOptions } from '../hooks/useSidebarDrag'
import {
  edgeSpeed,
  LIFT,
  landingIndex,
  moveTo,
  planProjects,
  planProjectsAt,
  planSession,
  planSessionInto,
  regroup,
  sameOrder,
  step,
  withPending,
  type GroupBoxes,
} from './sidebarDrag'

// Three projects 40 tall with 10 between them: tops 0, 50, 100.
const three = [
  { key: 'a', top: 0, height: 40 },
  { key: 'b', top: 50, height: 40 },
  { key: 'c', top: 100, height: 40 },
]

describe('moveTo', () => {
  it('puts the id at the index it is given, counted in the result', () => {
    expect(moveTo(['a', 'b', 'c'], 'a', 2)).toEqual(['b', 'c', 'a'])
    expect(moveTo(['a', 'b', 'c'], 'c', 0)).toEqual(['c', 'a', 'b'])
    expect(moveTo(['a', 'b', 'c'], 'b', 1)).toEqual(['a', 'b', 'c'])
  })
  it('clamps, and leaves a list without the id alone', () => {
    expect(moveTo(['a', 'b'], 'a', 9)).toEqual(['b', 'a'])
    expect(moveTo(['a', 'b'], 'z', 0)).toEqual(['a', 'b'])
  })
})

describe('planProjects', () => {
  it('leaves everything where it is while the header has not moved', () => {
    const p = planProjects(three, 'b', 70)
    expect(p.index).toBe(1)
    expect([...p.shifts.values()]).toEqual([0, 0])
    expect(p.slotTop).toBe(50)
  })

  it('goes above a project once past its middle, and that project slides down', () => {
    // b's header middle at 19: above a's middle (20).
    const p = planProjects(three, 'b', 19)
    expect(p.index).toBe(0)
    expect(p.shifts.get('a')).toBe(50)
    expect(p.shifts.get('c')).toBe(0)
    expect(p.slotTop).toBe(0)
    expect(planProjects(three, 'b', 21).index).toBe(1)
  })

  it('goes below a project once past its middle, and that project slides up', () => {
    // Downward is the arm with the correction in it: c closes up by b's
    // height before its middle is compared.
    const p = planProjects(three, 'a', 71)
    expect(p.index).toBe(2)
    expect(p.shifts.get('b')).toBe(-50)
    expect(p.shifts.get('c')).toBe(-50)
    expect(p.slotTop).toBe(100)
    expect(planProjects(three, 'a', 69).index).toBe(1)
  })

  it('is a function of the finger alone, so it cannot flicker on a boundary', () => {
    // The same ref gives the same answer however it was arrived at; nothing
    // the previous answer opened is measured.
    for (const ref of [10, 19.9, 20.1, 44.9, 45.1, 70, 120]) {
      expect(planProjects(three, 'b', ref)).toEqual(planProjects(three, 'b', ref))
    }
    const order = [-50, 0, 19, 21, 44, 46, 69, 71, 200].map((r) => planProjects(three, 'b', r).index)
    expect(order).toEqual([...order].sort((x, y) => x - y))
  })

  it('drops past the end below the last', () => {
    const p = planProjects(three, 'a', 500)
    expect(p.index).toBe(2)
    expect(p.slotTop).toBe(100)
  })

  it('a project alone stays where it is', () => {
    expect(planProjects([three[0]], 'a', 300)).toMatchObject({ index: 0, slotTop: 0 })
  })
})

// Two groups: alpha (header 0-20, rows 22-42, 44-64) and bravo (header 90-110,
// row 112-132), 26px between alpha's last row and bravo's header.
const groups: GroupBoxes[] = [
  {
    id: 'alpha',
    header: { key: 'h:alpha', top: 0, height: 20 },
    rows: [
      { key: 's1', top: 22, height: 20 },
      { key: 's2', top: 44, height: 20 },
    ],
  },
  {
    id: 'bravo',
    header: { key: 'h:bravo', top: 90, height: 20 },
    rows: [{ key: 's3', top: 112, height: 20 }],
  },
]

describe('planSession', () => {
  it('stays in its own group until it is half way to the next one', () => {
    // Closed up around s1: alpha ends at 42, bravo starts at 68; boundary 55.
    expect(planSession(groups, 's1', 54, () => 0)?.group).toBe('alpha')
    expect(planSession(groups, 's1', 56, () => 0)?.group).toBe('bravo')
  })

  it('opens the slot where the session will sort, not under the finger', () => {
    // Into bravo, landing after s3 (index 1).
    const p = planSession(groups, 's1', 120, () => 1)!
    expect(p.group).toBe('bravo')
    // s2 closes up, bravo's header and s3 close up and stay there.
    expect(p.shifts.get('s2')).toBe(-22)
    expect(p.shifts.get('h:bravo')).toBe(-22)
    expect(p.shifts.get('s3')).toBe(-22)
    expect(p.shifts.get('h:alpha')).toBe(0)
    // After s3 as drawn (112 - 22 = 90, to 110) plus the gap.
    expect(p.slotTop).toBe(110 + 2)
    // Landing first instead: s3 makes room.
    const first = planSession(groups, 's1', 120, () => 0)!
    expect(first.shifts.get('s3')).toBe(0)
    expect(first.slotTop).toBe(68 + 20 + 2)
    expect(first.zoneTop).toBe(68)
    expect(first.zoneBottom).toBe(132)
  })

  it('moving up into an earlier group pushes what is between down', () => {
    const p = planSession(groups, 's3', 10, () => 2)!
    expect(p.group).toBe('alpha')
    expect(p.shifts.get('s1')).toBe(0)
    expect(p.shifts.get('s2')).toBe(0)
    expect(p.shifts.get('h:bravo')).toBe(22)
    expect(p.slotTop).toBe(66)
  })

  it('back over its own group, nothing is moved', () => {
    const p = planSession(groups, 's2', 50, () => 1)!
    expect(p.group).toBe('alpha')
    expect([...p.shifts.values()].every((v) => v === 0)).toBe(true)
    expect(p.slotTop).toBe(44)
  })

  it('a session that is not among the groups plans nothing', () => {
    expect(planSession(groups, 'nope', 0, () => 0)).toBeNull()
  })
})

const S = (id: string, projectId: string, state: 'waiting' | 'working' | 'done', pinned = false) => ({ id, projectId, state, pinned })

describe('landingIndex', () => {
  const others = [S('p', 'x', 'done', true), S('w', 'x', 'waiting'), S('k', 'x', 'working'), S('d', 'x', 'done')]
  it('follows the order the server sorts by: pinned, then waiting, working, done', () => {
    expect(landingIndex(others, S('m', 'y', 'waiting'))).toBe(2)
    expect(landingIndex(others, S('m', 'y', 'working'))).toBe(3)
    expect(landingIndex(others, S('m', 'y', 'done'))).toBe(4)
    expect(landingIndex(others, S('m', 'y', 'working', true))).toBe(0)
    expect(landingIndex([], S('m', 'y', 'done'))).toBe(0)
  })
})

describe('regroup', () => {
  const sessions = [S('a1', 'a', 'working'), S('a2', 'a', 'done'), S('b1', 'b', 'waiting')]
  it('draws a dropped session in the group it was dropped in, where it sorts', () => {
    const g = regroup(sessions, new Map([['a2', 'b']]))
    expect(g.get('a')!.map((s) => s.id)).toEqual(['a1'])
    expect(g.get('b')!.map((s) => s.id)).toEqual(['b1', 'a2'])
  })
  it('into a group with nothing in it', () => {
    expect(regroup(sessions, new Map([['b1', 'c']])).get('c')!.map((s) => s.id)).toEqual(['b1'])
  })
  it('a move the server already shows changes nothing', () => {
    const g = regroup(sessions, new Map([['a1', 'a']]))
    expect(g.get('a')!.map((s) => s.id)).toEqual(['a1', 'a2'])
  })
})

describe('withPending', () => {
  it('draws the pending order, then anything it did not know about', () => {
    expect(withPending(['a', 'b', 'c', 'd'], ['c', 'a', 'b'])).toEqual(['c', 'a', 'b', 'd'])
    expect(withPending(['a', 'c'], ['c', 'b', 'a'])).toEqual(['c', 'a'])
    expect(withPending(['a', 'b'], null)).toEqual(['a', 'b'])
  })
  it('sameOrder', () => {
    expect(sameOrder(['a', 'b'], ['a', 'b'])).toBe(true)
    expect(sameOrder(['a', 'b'], ['b', 'a'])).toBe(false)
    expect(sameOrder(['a'], ['a', 'b'])).toBe(false)
  })
})

describe('edgeSpeed', () => {
  it('is zero in the middle and grows toward each edge', () => {
    expect(edgeSpeed(300, 0, 600)).toBe(0)
    expect(edgeSpeed(50, 0, 600)).toBeLessThan(0)
    expect(edgeSpeed(0, 0, 600)).toBe(-16)
    expect(edgeSpeed(-40, 0, 600)).toBe(-16)
    expect(edgeSpeed(600, 0, 600)).toBe(16)
    expect(Math.abs(edgeSpeed(40, 0, 600))).toBeLessThan(Math.abs(edgeSpeed(10, 0, 600)))
  })
  it('a short list keeps a middle that does not scroll', () => {
    expect(edgeSpeed(45, 0, 90)).toBe(0)
  })
})

describe('step', () => {
  it('stops at the ends', () => {
    expect(step(3, 0, -1)).toBe(0)
    expect(step(3, 2, 1)).toBe(2)
    expect(step(3, 1, 1)).toBe(2)
  })
})

describe('planProjectsAt', () => {
  it('the keyboard moving the first project to the end: the rest close up', () => {
    const p = planProjectsAt(three, 'a', 2)
    expect(p.index).toBe(2)
    expect(p.shifts.get('b')).toBe(-50)
    expect(p.shifts.get('c')).toBe(-50)
    expect(p.slotTop).toBe(100)
  })

  it('the last to the top: the rest make room, and a step past either end is clamped', () => {
    const p = planProjectsAt(three, 'c', 0)
    expect(p.shifts.get('a')).toBe(50)
    expect(p.shifts.get('b')).toBe(50)
    expect(p.slotTop).toBe(0)
    expect(planProjectsAt(three, 'c', -3).index).toBe(0)
    const end = planProjectsAt(three, 'c', 9)
    expect(end.index).toBe(2)
    expect(end.shifts.get('a')).toBe(0)
    expect(end.slotTop).toBe(100)
  })

  it('agrees with the pointer for the same place', () => {
    expect(planProjectsAt(three, 'b', 0)).toEqual(planProjects(three, 'b', 10))
    expect(planProjectsAt(three, 'a', 2)).toEqual(planProjects(three, 'a', 500))
  })
})

describe('planSessionInto', () => {
  it('is the pointer plan with the group named rather than found', () => {
    expect(planSessionInto(groups, 's1', 'bravo', 1)).toEqual(planSession(groups, 's1', 120, () => 1))
    expect(planSessionInto(groups, 's3', 'alpha', 2)).toEqual(planSession(groups, 's3', 10, () => 2))
  })

  it('a group that is not there, or a session that is not, plans nothing', () => {
    expect(planSessionInto(groups, 's1', 'charlie', 0)).toBeNull()
    expect(planSessionInto(groups, 'nope', 'bravo', 0)).toBeNull()
  })
})

describe('createDragController global listener cleanup', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function setupDom() {
    vi.useFakeTimers()
    const winListeners = new Map<string, Set<(e: unknown) => void>>()
    const attrs = new Map<string, string>()
    const docEl = {
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
      hasAttribute: (k: string) => attrs.has(k),
    }
    const mkEl = (top: number, height: number): HTMLElement => {
      const elAttrs = new Map<string, string>()
      const el = {
        offsetTop: top,
        offsetLeft: 0,
        offsetHeight: height,
        offsetWidth: 200,
        offsetParent: null as HTMLElement | null,
        style: { translate: '', transition: '', height: '', width: '' },
        dataset: {} as Record<string, string>,
        firstElementChild: null,
        setAttribute: (k: string, v: string) => elAttrs.set(k, v),
        removeAttribute: (k: string) => elAttrs.delete(k),
        hasAttribute: (k: string) => elAttrs.has(k),
        getAttribute: (k: string) => elAttrs.get(k) ?? null,
        querySelector: () => null,
        querySelectorAll: () => [],
        closest: () => null,
        contains: (n: unknown) => n === el,
        getBoundingClientRect: () => ({ top: 0, bottom: 400, left: 0, right: 200, width: 200, height: 400 }),
      } as unknown as HTMLElement
      return el
    }
    const nav = mkEl(0, 400)
    ;(nav as unknown as { scrollTop: number }).scrollTop = 0
    const unitA = mkEl(0, 40)
    ;(unitA as unknown as { offsetParent: HTMLElement }).offsetParent = nav
    const unitB = mkEl(50, 40)
    ;(unitB as unknown as { offsetParent: HTMLElement }).offsetParent = nav
    ;(nav as unknown as { contains: (n: unknown) => boolean }).contains = (n: unknown) =>
      n === nav || n === unitA || n === unitB
    ;(nav as unknown as { querySelector: (s: string) => HTMLElement | null }).querySelector = (s: string) => {
      if (s.includes('"a"')) return unitA
      if (s.includes('"b"')) return unitB
      return null
    }

    vi.stubGlobal('document', { documentElement: docEl })
    vi.stubGlobal('navigator', {})
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 16) as unknown as number)
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
    vi.stubGlobal('window', {
      setTimeout,
      clearTimeout,
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        let set = winListeners.get(type)
        if (!set) {
          set = new Set()
          winListeners.set(type, set)
        }
        set.add(fn)
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        winListeners.get(type)?.delete(fn)
      },
    })

    const ctl = createDragController({
      setLifted: () => {},
      setOver: () => {},
      setLanded: () => {},
      setSaid: () => {},
    })
    const opts: DragOptions = {
      nav: { current: nav },
      pill: { current: null },
      slot: { current: mkEl(0, 0) },
      zone: { current: mkEl(0, 0) },
      model: {
        projects: ['a', 'b'],
        landing: () => 0,
        name: (_k, id) => id,
      },
      words: {
        lifted: (n) => n,
        at: (n) => n,
        into: (n) => n,
        dropped: (n) => n,
        cancelled: (n) => n,
      },
      capture: () => {},
      onProjects: () => {},
      onMove: () => {},
      onHeld: () => {},
    }
    ctl.use(opts)

    const dispatch = (type: string, ev: Record<string, unknown> = {}) => {
      let prevented = false
      const event = {
        ...ev,
        preventDefault: () => {
          prevented = true
        },
        stopPropagation: () => {},
      }
      for (const fn of [...(winListeners.get(type) ?? [])]) fn(event)
      return prevented
    }

    return { ctl, docEl, winListeners, dispatch }
  }

  function ptrEvent(pointerType: 'mouse' | 'touch', x: number, y: number): ReactPointerEvent {
    return {
      isPrimary: true,
      pointerId: 1,
      pointerType,
      button: 0,
      clientX: x,
      clientY: y,
      target: { closest: () => null } as unknown as Element,
      stopPropagation: () => {},
    } as unknown as ReactPointerEvent
  }

  it('never leaves mousedown or click locked out after Alt+Tab (window blur) or Escape mid-drag', () => {
    const { ctl, docEl, dispatch } = setupDom()
    ctl.pointerDown('project', 'a', '', false, ptrEvent('mouse', 20, 20))
    // Move past mouseSlop so the project lifts.
    dispatch('pointermove', { pointerId: 1, clientX: 20, clientY: 50 })
    expect(docEl.hasAttribute('data-vp-dragging')).toBe(true)

    // Alt+Tab fires blur with no pointerup ever reaching the window.
    dispatch('blur')
    expect(docEl.hasAttribute('data-vp-dragging')).toBe(false)
    expect(dispatch('mousedown')).toBe(false)
    expect(dispatch('click')).toBe(false)
  })

  it('does not block mousedown or a fast second click within 400ms after a mouse drop', () => {
    const { ctl, dispatch } = setupDom()
    ctl.pointerDown('project', 'a', '', false, ptrEvent('mouse', 20, 20))
    dispatch('pointermove', { pointerId: 1, clientX: 20, clientY: 80 })
    dispatch('pointerup', { pointerId: 1, clientX: 20, clientY: 80 })
    dispatch('mouseup')
    // Synchronous synthesis click from the drop itself is swallowed.
    expect(dispatch('click')).toBe(true)
    // Mousedown focus is never prevented on mouse drops, and a fast second click 50ms later goes through.
    expect(dispatch('mousedown')).toBe(false)
    vi.advanceTimersByTime(50)
    expect(dispatch('click')).toBe(false)
  })

  it('guards touch drops for 400ms and cleans up timers and attributes on cancel/dispose', () => {
    const { ctl, docEl, winListeners, dispatch } = setupDom()
    ctl.pointerDown('project', 'a', '', false, ptrEvent('touch', 20, 20))
    vi.advanceTimersByTime(LIFT.holdMs)
    expect(docEl.hasAttribute('data-vp-dragging')).toBe(true)

    // Touch drop attaches the 400ms synthetic tap guard.
    dispatch('pointerup', { pointerId: 1, clientX: 20, clientY: 20 })
    expect(dispatch('mousedown')).toBe(true)
    expect(dispatch('click')).toBe(true)

    // Disposing during another touch hold clears the hold timer, drop guard, and dragging attribute.
    ctl.pointerDown('project', 'a', '', true, ptrEvent('touch', 20, 20))
    expect(docEl.hasAttribute('data-vp-dragging')).toBe(true)
    ctl.dispose()
    expect(docEl.hasAttribute('data-vp-dragging')).toBe(false)
    expect(winListeners.get('mousedown')?.size ?? 0).toBe(0)
    expect(winListeners.get('click')?.size ?? 0).toBe(0)
    expect(dispatch('mousedown')).toBe(false)
  })
})
