import type { Session, SessionState } from '../protocol/wire'
import { STATE_ORDER } from '../protocol/wire'

/**
 * The arithmetic of dragging in the sidebar, apart from the DOM.
 *
 * Two things are dragged: a project, to a position among the projects, and a
 * session, into another project's group. Both are drawn the same way -- the
 * lifted thing follows the finger, everything between where it was and where
 * it would land slides by its height, and a slot shows where it goes -- and
 * every number that drawing needs comes from here, from layout boxes the
 * caller measured. Nothing here reads the page, so every case is a test.
 *
 * Positions are in the list's content coordinates (the scroll offset added),
 * measured from layout rather than from what is painted, so a box half way
 * through a slide reports where it is going.
 */
export interface Box {
  key: string
  top: number
  height: number
}

/** How a press becomes a drag. */
export const LIFT = {
  /** A finger held this long on a row lifts it. Shorter than the 500ms rename
   *  press it replaced, so the two never race: a press that lifts and is let
   *  go where it was becomes that rename (Sidebar). */
  holdMs: 380,
  /** How far a held finger may drift before it is a scroll instead. */
  touchSlop: 8,
  /** How far a mouse moves with the button down before it is a drag, not a
   *  click. Small: a mouse that moved four pixels meant to. */
  mouseSlop: 4,
} as const

/** The list scrolls itself when the finger is this close to an edge. */
export const EDGE = 56
/** At the edge itself, this many pixels a frame. */
export const EDGE_MAX = 16

/**
 * How fast to scroll when dragging at `y`, given the scroller's visible top and
 * bottom. Negative is up. Zero outside the edge bands, and rising with the
 * square of how deep into the band the finger is, so the list creeps when the
 * finger only touches the band and runs when it is pressed into the edge.
 */
export function edgeSpeed(y: number, top: number, bottom: number, edge = EDGE, max = EDGE_MAX): number {
  // A list shorter than two bands has nowhere to scroll from the middle.
  const band = Math.min(edge, (bottom - top) / 3)
  if (band <= 0) return 0
  if (y < top + band) {
    const depth = Math.min(1, (top + band - y) / band)
    return -Math.ceil(max * depth * depth)
  }
  if (y > bottom - band) {
    const depth = Math.min(1, (y - (bottom - band)) / band)
    return Math.ceil(max * depth * depth)
  }
  return 0
}

/** `ids` with `id` taken out and put back at `to`, an index into the result. */
export function moveTo(ids: string[], id: string, to: number): string[] {
  const rest = ids.filter((x) => x !== id)
  if (rest.length === ids.length) return ids.slice()
  const at = Math.max(0, Math.min(to, rest.length))
  rest.splice(at, 0, id)
  return rest
}

/** Whether two orders are the same order. */
export function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i])
}

export interface Plan {
  /** Where the lifted thing goes: an index among the others. */
  index: number
  /** How far each other box is drawn from where it is laid out. */
  shifts: Map<string, number>
  /** Where the slot is drawn: top, in content coordinates. */
  slotTop: number
}

/**
 * A project being dragged among projects.
 *
 * `boxes` are every project's box in the order drawn, the lifted one among
 * them; `ref` is where the lifted header's middle is now. The others are
 * first closed up as if the lifted one were gone, and the lifted one goes
 * before the first of them whose middle is below `ref`.
 *
 * Against the closed-up positions rather than the drawn ones: the drawn ones
 * already have a gap open, which moves when the answer changes, and an answer
 * that moves what it is measured against flickers between two slots on the
 * boundary. Closed up, the answer depends on where the finger is and on
 * nothing this function decided last time.
 */
export function planProjects(boxes: Box[], lifted: string, ref: number): Plan {
  const a = boxes.findIndex((b) => b.key === lifted)
  if (a < 0) return { index: 0, shifts: new Map(), slotTop: 0 }
  const d = boxes[a].height + gapAround(boxes, a)
  const others = boxes.filter((_, i) => i !== a).map((b, j) => ({ ...b, top: j >= a ? b.top - d : b.top }))
  let index = 0
  while (index < others.length && others[index].top + others[index].height / 2 < ref) index++
  return planProjectsAt(boxes, lifted, index)
}

/** The same, with the place chosen rather than found: the keyboard's. */
export function planProjectsAt(boxes: Box[], lifted: string, at: number): Plan {
  const a = boxes.findIndex((b) => b.key === lifted)
  if (a < 0) return { index: 0, shifts: new Map(), slotTop: 0 }
  const me = boxes[a]
  const gap = gapAround(boxes, a)
  const d = me.height + gap
  const others = boxes.filter((_, i) => i !== a).map((b, j) => ({ ...b, top: j >= a ? b.top - d : b.top }))
  const index = Math.max(0, Math.min(at, others.length))
  const shifts = new Map<string, number>()
  others.forEach((b, j) => {
    const closed = j >= a ? -d : 0
    shifts.set(b.key, closed + (j >= index ? d : 0))
  })
  let slotTop: number
  if (others.length === 0) slotTop = me.top
  else if (index < others.length) slotTop = others[index].top
  else slotTop = others[others.length - 1].top + others[others.length - 1].height + gap
  return { index, shifts, slotTop }
}

/** The space between box `i` and its neighbour, as laid out. */
function gapAround(boxes: Box[], i: number): number {
  const next = boxes[i + 1]
  if (next) return Math.max(0, next.top - (boxes[i].top + boxes[i].height))
  const prev = boxes[i - 1]
  if (prev) return Math.max(0, boxes[i].top - (prev.top + prev.height))
  return 0
}

/** One project's group, for a session being dragged across groups. */
export interface GroupBoxes {
  id: string
  header: Box
  /** Its session rows in the order drawn, the lifted one among them if it is
   *  in this group. */
  rows: Box[]
}

/** The space between two rows of a group, when there is no pair to measure. */
const ROW_GAP = 2

export interface SessionPlan {
  /** The project it lands in. */
  group: string
  /** How far each other header and row is drawn from where it is laid out. */
  shifts: Map<string, number>
  slotTop: number
  /** The target group's extent as drawn with the slot in it, for its outline. */
  zoneTop: number
  zoneBottom: number
}

/**
 * A session being dragged into a group.
 *
 * Which group comes from where the lifted row's middle is, against the groups
 * closed up around its absence -- the same reason as `planProjects`. Where in
 * that group is *not* the finger's to choose: a project's sessions are in the
 * order their states put them (pinned, then waiting, working, done), which is
 * the point of the sidebar, so `landing` says which index the session takes
 * among the target group's others and the slot is drawn there. A drop line
 * under the finger would show a place the row is then not put.
 *
 * `landing(group)` is that index for each group; see `landingIndex`.
 */
export function planSession(
  groups: GroupBoxes[],
  lifted: string,
  ref: number,
  landing: (group: string) => number,
): SessionPlan | null {
  const c = closeUp(groups, lifted)
  if (!c) return null
  // The group under `ref`: the boundaries are half way between one group's
  // last box and the next one's header.
  let target = c.spans[c.spans.length - 1]
  for (let i = 0; i < c.spans.length; i++) {
    const below = c.spans[i + 1]
    const boundary = below ? (c.spans[i].bottom + below.top) / 2 : Infinity
    if (ref < boundary) {
      target = c.spans[i]
      break
    }
  }
  return place(c, target, landing(target.id))
}

/** The same, with the group chosen rather than found: the keyboard's. */
export function planSessionInto(groups: GroupBoxes[], lifted: string, group: string, landing: number): SessionPlan | null {
  const c = closeUp(groups, lifted)
  const target = c?.spans.find((g) => g.id === group)
  if (!c || !target) return null
  return place(c, target, landing)
}

interface Unit {
  key: string
  group: string
  box: Box
  header: boolean
  /** Where it is with the lifted row taken out. */
  top: number
}

interface Closed {
  closed: Unit[]
  spans: { id: string; top: number; bottom: number }[]
  /** The lifted row's index in the full list. */
  a: number
  /** How far everything below it closes up: its height and one gap. */
  d: number
  gap: number
  height: number
}

/** Every header and row in drawing order, so "everything between here and
 *  there" is a range of one list, with the lifted row taken out and what was
 *  below it moved up into its place. */
function closeUp(groups: GroupBoxes[], lifted: string): Closed | null {
  const flat: Omit<Unit, 'top'>[] = []
  for (const g of groups) {
    flat.push({ key: g.header.key, group: g.id, box: g.header, header: true })
    for (const r of g.rows) flat.push({ key: r.key, group: g.id, box: r, header: false })
  }
  const a = flat.findIndex((u) => !u.header && u.key === lifted)
  if (a < 0) return null
  const me = flat[a]
  const next = flat[a + 1]
  const gap = next && !next.header && next.group === me.group ? Math.max(0, next.box.top - (me.box.top + me.box.height)) : ROW_GAP
  const d = me.box.height + gap
  const closed = flat.filter((_, i) => i !== a).map((u, j) => ({ ...u, top: j >= a ? u.box.top - d : u.box.top }))
  const spans = groups.map((g) => {
    const mine = closed.filter((u) => u.group === g.id)
    const last = mine[mine.length - 1]
    return { id: g.id, top: mine[0].top, bottom: last.top + last.box.height }
  })
  return { closed, spans, a, d, gap, height: me.box.height }
}

function place(c: Closed, target: { id: string; top: number }, landing: number): SessionPlan {
  const { closed, a, d, gap } = c
  const inTarget = closed.filter((u) => u.group === target.id)
  const rows = inTarget.filter((u) => !u.header)
  const at = Math.max(0, Math.min(landing, rows.length))
  // The slot goes after this box: the header for the first place, otherwise
  // the row it follows.
  const after = at === 0 ? inTarget[0] : rows[at - 1]
  const afterIndex = closed.indexOf(after)
  const shifts = new Map<string, number>()
  closed.forEach((u, j) => {
    const close = j >= a ? -d : 0
    shifts.set(u.key, close + (j > afterIndex ? d : 0))
  })
  const slotTop = after.top + after.box.height + gap
  const last = inTarget[inTarget.length - 1]
  const lastBottom = last.top + last.box.height + (closed.indexOf(last) > afterIndex ? d : 0)
  return {
    group: target.id,
    shifts,
    slotTop,
    zoneTop: target.top,
    zoneBottom: Math.max(lastBottom, slotTop + c.height),
  }
}

/** Where a session sorts: pinned first, then by how urgent its state is. */
function rank(s: Pick<Session, 'pinned' | 'state'>): number {
  const w = STATE_ORDER.indexOf(s.state as SessionState)
  return (s.pinned ? 0 : 10) + (w < 0 ? STATE_ORDER.length : w)
}

/**
 * The index `moved` takes among `others` (a project's sessions in the order
 * the server sent them, without `moved`).
 *
 * The server orders by pinned, then state, then a manual position, then
 * recent output; a moved session has no manual position, so among sessions
 * of its own rank it goes after the ones that have one and, as near as the
 * client can say, last. The server's answer replaces this one on the next
 * snapshot, and a row that was put one place off slides there.
 */
export function landingIndex(others: Pick<Session, 'pinned' | 'state'>[], moved: Pick<Session, 'pinned' | 'state'>): number {
  const r = rank(moved)
  let i = 0
  while (i < others.length && rank(others[i]) <= r) i++
  return i
}

/**
 * The sessions grouped by project, with moves the server has not confirmed
 * yet already applied: a dropped row is drawn where it was dropped, not back
 * where it came from for the length of a round trip and then again where it
 * went.
 */
export function regroup<S extends Pick<Session, 'id' | 'projectId' | 'pinned' | 'state'>>(
  sessions: S[],
  moves: ReadonlyMap<string, string>,
): Map<string, S[]> {
  const out = new Map<string, S[]>()
  const moved: S[] = []
  for (const s of sessions) {
    const to = moves.get(s.id)
    if (to !== undefined && to !== s.projectId) {
      moved.push(s)
      continue
    }
    const list = out.get(s.projectId)
    if (list) list.push(s)
    else out.set(s.projectId, [s])
  }
  for (const s of moved) {
    const to = moves.get(s.id)!
    const list = out.get(to) ?? []
    list.splice(landingIndex(list, s), 0, s)
    out.set(to, list)
  }
  return out
}

/**
 * The order to draw projects in while a reorder is on its way to the server:
 * `pending` for the ones it names, then any it does not (a project added
 * meanwhile) in the order they arrived. A project removed meanwhile is gone.
 */
export function withPending(ids: string[], pending: readonly string[] | null): string[] {
  if (!pending) return ids
  const have = new Set(ids)
  const first = pending.filter((id) => have.has(id))
  const seen = new Set(first)
  return [...first, ...ids.filter((id) => !seen.has(id))]
}

/** A step through a list from the keyboard, stopping at the ends. */
export function step(length: number, at: number, dir: -1 | 1): number {
  return Math.max(0, Math.min(length - 1, at + dir))
}
