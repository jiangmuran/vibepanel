import type { MessageGraph } from '../../protocol/wire'

/**
 * Where everything sits in the messages graph: a pure function of the graph
 * and the width it has, so the drawing has nothing to decide and the test
 * has something to measure.
 *
 * The shape follows the rule it draws. A project is a box, because a project
 * is the unit of isolation: an arrow that leaves a box crosses a link, and
 * there is no other way out. The person is above them all, because the owner
 * is outside the rule. Programs (API tokens) sit beside the person, for the
 * same reason.
 */

export const NODE_H = 40
export const BOX_W = 216
export const BOX_HEAD = 34
export const GAP = 48
export const TOP = 104

export interface LaidNode {
  /** 'owner', 's:<session>' or 'program:<token>'. */
  key: string
  kind: 'owner' | 'session' | 'program'
  id: string
  label: string
  projectId: string
  x: number
  y: number
  w: number
}

export interface LaidBox {
  projectId: string
  name: string
  closed: boolean
  x: number
  y: number
  w: number
  h: number
}

export interface LaidEdge {
  key: string
  from: string
  to: string
  d: string
  /** Where a mark goes on the curve: the refused glyph, the count. */
  mid: { x: number; y: number }
  delivered: number
  refused: number
  rejected: number
  queued: number
  last: number
}

export interface LaidLink {
  a: string
  b: string
  d: string
  mid: { x: number; y: number }
}

export interface Layout {
  width: number
  height: number
  nodes: LaidNode[]
  boxes: LaidBox[]
  edges: LaidEdge[]
  links: LaidLink[]
  /** Edges whose session has ended: counted, not drawn. */
  hidden: number
}

function partyKey(kind: string, id: string): string {
  if (kind === 'owner') return 'owner'
  if (kind === 'program') return `program:${id}`
  return `s:${id}`
}

export function layoutGraph(g: MessageGraph, width: number): Layout {
  const usable = Math.max(width, BOX_W + 2 * GAP)
  const cols = Math.max(1, Math.floor((usable - GAP) / (BOX_W + GAP)))
  const nodes: LaidNode[] = []
  const boxes: LaidBox[] = []
  const byKey = new Map<string, LaidNode>()
  const add = (n: LaidNode) => {
    nodes.push(n)
    byKey.set(n.key, n)
  }

  // The person, centred over the boxes; programs to its right.
  const rowW = Math.min(g.projects.length || 1, cols) * (BOX_W + GAP) - GAP
  const left = Math.max(GAP, (usable - rowW) / 2)
  const ownerW = 132
  add({ key: 'owner', kind: 'owner', id: '', label: '', projectId: '', x: left + rowW / 2 - ownerW / 2, y: 24, w: ownerW })
  const programs = new Map<string, string>()
  for (const e of g.edges) if (e.fromKind === 'program') programs.set(e.fromId, e.fromLabel)
  let px = left + rowW / 2 + ownerW / 2 + 24
  for (const [id, label] of programs) {
    add({ key: `program:${id}`, kind: 'program', id, label, projectId: '', x: px, y: 24, w: 116 })
    px += 116 + 12
  }

  // Boxes in rows; each row as tall as its tallest box.
  const sessionsOf = new Map<string, MessageGraph['sessions']>()
  for (const s of g.sessions) {
    const list = sessionsOf.get(s.projectId) ?? []
    list.push(s)
    sessionsOf.set(s.projectId, list)
  }
  let y = TOP
  for (let r = 0; r * cols < g.projects.length; r++) {
    const row = g.projects.slice(r * cols, r * cols + cols)
    let rowH = 0
    row.forEach((p, i) => {
      const list = sessionsOf.get(p.id) ?? []
      const h = BOX_HEAD + Math.max(1, list.length) * NODE_H + 10
      const x = left + i * (BOX_W + GAP)
      boxes.push({ projectId: p.id, name: p.name, closed: p.reach === 'closed', x, y, w: BOX_W, h })
      list.forEach((s, j) => {
        add({ key: `s:${s.id}`, kind: 'session', id: s.id, label: s.title, projectId: p.id,
          x: x + PAD, y: y + BOX_HEAD + j * NODE_H, w: BOX_W - PAD - LOOP_ROOM })
      })
      rowH = Math.max(rowH, h)
    })
    y += rowH + ROW_GAP
  }

  const boxOf = new Map(boxes.map((b) => [b.projectId, b]))
  const links: LaidLink[] = []
  for (const l of g.links) {
    const a = boxOf.get(l.a)
    const b = boxOf.get(l.b)
    if (!a || !b) continue
    const [p, q] = a.y < b.y || (a.y === b.y && a.x <= b.x) ? [a, b] : [b, a]
    if (p.y === q.y) {
      // Side by side: a bridge across the gap at the height of the names.
      const yy = p.y + BOX_HEAD / 2
      const x1 = p.x + p.w
      const x2 = q.x
      links.push({ a: l.a, b: l.b, d: `M ${x1} ${yy} L ${x2} ${yy}`, mid: { x: (x1 + x2) / 2, y: yy } })
    } else {
      const x1 = p.x + p.w * 0.7
      const x2 = q.x + q.w * 0.7
      const y1 = p.y + p.h
      const y2 = q.y
      const my = (y1 + y2) / 2
      links.push({ a: l.a, b: l.b, d: `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`, mid: { x: (x1 + x2) / 2, y: my } })
    }
  }

  const edges: LaidEdge[] = []
  let hidden = 0
  let lane = 0
  const seen = new Set<string>()
  for (const e of g.edges) {
    const from = byKey.get(partyKey(e.fromKind, e.fromId))
    const to = byKey.get(partyKey(e.toKind, e.toId))
    if (!from || !to) {
      hidden++
      continue
    }
    const key = `${from.key}>${to.key}`
    const back = seen.has(`${to.key}>${from.key}`)
    seen.add(key)
    const { d, mid } =
      from.kind === 'session' && to.kind === 'session' && from.projectId === to.projectId
        ? loop(from, to, back)
        : route(from, to, boxOf, lane++ % LANES)
    edges.push({ key, from: from.key, to: to.key, d, mid, delivered: e.delivered, refused: e.refused,
      rejected: e.rejected, queued: e.queued, last: e.last })
  }

  const height = Math.max(y - ROW_GAP + 16, TOP + 80)
  return { width: usable, height, nodes, boxes, edges, links, hidden }
}

/** Inside a box, left of its sessions; and the room on their right for loops. */
const PAD = 8
const LOOP_ROOM = 34
/** Space between rows of boxes: the street arrows run along. */
const ROW_GAP = 64
/** Parallel arrows each get a lane, LANE_W apart, so none is drawn over another. */
const LANES = 5
const LANE_W = 4

function midY(n: LaidNode) {
  return n.y + NODE_H / 2 - 4
}

/**
 * Within one box: a loop out of the right edges of the two sessions, inside
 * the box's own right margin. Two directions between the same pair take two
 * widths, so a conversation reads as two arrows, not one line with two heads.
 */
function loop(a: LaidNode, b: LaidNode, back: boolean): { d: string; mid: { x: number; y: number } } {
  const x = a.x + a.w
  const p = midY(a) + (back ? 5 : -5)
  const q = midY(b) + (back ? -5 : 5)
  const out = back ? 24 : 12
  return {
    d: `M ${x} ${p} C ${x + out} ${p}, ${x + out} ${q}, ${x + 2} ${q}`,
    mid: { x: x + out * 0.75, y: (p + q) / 2 },
  }
}

/**
 * Out of a box, by the roads and never across a node: from the session's
 * left side into the lane just outside its box, along the street above the
 * row the other end is in, and in the same way at the other end. The
 * person and programs are reached from below, from the top street.
 */
function route(
  a: LaidNode,
  b: LaidNode,
  boxOf: Map<string, LaidBox>,
  lane: number,
): { d: string; mid: { x: number; y: number } } {
  const off = lane * LANE_W
  const gutter = (n: LaidNode) => boxOf.get(n.projectId)!.x - 8 - off
  const street = (n: LaidNode) => (n.kind === 'session' ? boxOf.get(n.projectId)!.y : TOP) - 14 - off
  // The street the arrow travels: above the higher of the two ends.
  const sy = Math.min(street(a), street(b))
  const pts: { x: number; y: number }[] = []
  if (a.kind === 'session') {
    pts.push({ x: a.x, y: midY(a) }, { x: gutter(a), y: midY(a) }, { x: gutter(a), y: sy })
  } else {
    const x = a.x + a.w / 2 - 6 + off
    pts.push({ x, y: a.y + NODE_H - 8 }, { x, y: sy })
  }
  if (b.kind === 'session') {
    pts.push({ x: gutter(b), y: sy }, { x: gutter(b), y: midY(b) }, { x: b.x - 2, y: midY(b) })
  } else {
    const x = b.x + b.w / 2 + 6 - off
    pts.push({ x, y: sy }, { x, y: b.y + NODE_H - 6 })
  }
  return { d: ortho(pts, 6), mid: longestMid(pts) }
}

/** A path through the points with every corner rounded. */
function ortho(pts: { x: number; y: number }[], r: number): string {
  const clean = pts.filter((p, i) => i === 0 || p.x !== pts[i - 1].x || p.y !== pts[i - 1].y)
  let d = `M ${clean[0].x} ${clean[0].y}`
  for (let i = 1; i < clean.length - 1; i++) {
    const p = clean[i - 1]
    const c = clean[i]
    const n = clean[i + 1]
    const r1 = Math.min(r, Math.hypot(c.x - p.x, c.y - p.y) / 2)
    const r2 = Math.min(r, Math.hypot(n.x - c.x, n.y - c.y) / 2)
    const into = toward(c, p, r1)
    const out = toward(c, n, r2)
    d += ` L ${into.x} ${into.y} Q ${c.x} ${c.y}, ${out.x} ${out.y}`
  }
  const last = clean[clean.length - 1]
  return `${d} L ${last.x} ${last.y}`
}

function toward(from: { x: number; y: number }, to: { x: number; y: number }, dist: number) {
  const len = Math.hypot(to.x - from.x, to.y - from.y) || 1
  return { x: from.x + ((to.x - from.x) / len) * dist, y: from.y + ((to.y - from.y) / len) * dist }
}

/** Where marks go: the middle of the longest straight run. */
function longestMid(pts: { x: number; y: number }[]) {
  let best = { x: pts[0].x, y: pts[0].y }
  let len = -1
  for (let i = 1; i < pts.length; i++) {
    const l = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y)
    if (l > len) {
      len = l
      best = { x: (pts[i].x + pts[i - 1].x) / 2, y: (pts[i].y + pts[i - 1].y) / 2 }
    }
  }
  return best
}
