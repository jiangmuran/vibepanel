import { describe, expect, it } from 'vitest'

import type { MessageGraph } from '../../protocol/wire'
import { BOX_W, NODE_H, layoutGraph } from './layout'

function graph(over: Partial<MessageGraph> = {}): MessageGraph {
  return {
    projects: [
      { id: 'pa', name: 'alpha', reach: 'project' },
      { id: 'pb', name: 'beta', reach: 'closed' },
    ],
    sessions: [
      { id: 'a1', title: 'one', projectId: 'pa', state: 'done', stateSource: 'hook', accept: 'inbox', unread: 0 },
      { id: 'a2', title: 'two', projectId: 'pa', state: 'working', stateSource: 'hook', accept: 'context', unread: 2 },
      { id: 'a3', title: 'four', projectId: 'pa', state: 'done', stateSource: 'hook', accept: 'inbox', unread: 0 },
      { id: 'b1', title: 'three', projectId: 'pb', state: 'done', stateSource: 'heuristic', accept: 'closed', unread: 0 },
    ],
    links: [{ a: 'pa', b: 'pb', createdAt: 1 }],
    intros: [],
    blocks: [],
    edges: [
      { fromKind: 'session', fromId: 'a1', fromLabel: 'one', toKind: 'session', toId: 'a2', delivered: 3, refused: 0, rejected: 0, queued: 0, last: 1 },
      { fromKind: 'session', fromId: 'a2', fromLabel: 'two', toKind: 'session', toId: 'a1', delivered: 1, refused: 0, rejected: 0, queued: 0, last: 1 },
      { fromKind: 'session', fromId: 'a1', fromLabel: 'one', toKind: 'session', toId: 'b1', delivered: 0, refused: 2, rejected: 0, queued: 0, last: 1 },
      { fromKind: 'program', fromId: 't1', fromLabel: 'ci', toKind: 'session', toId: 'a1', delivered: 1, refused: 0, rejected: 0, queued: 0, last: 1 },
      { fromKind: 'session', fromId: 'b1', fromLabel: 'three', toKind: 'session', toId: 'a3', delivered: 1, refused: 0, rejected: 0, queued: 0, last: 1 },
      { fromKind: 'owner', fromId: '', fromLabel: '', toKind: 'session', toId: 'a3', delivered: 1, refused: 0, rejected: 0, queued: 0, last: 1 },
      { fromKind: 'session', fromId: 'gone', fromLabel: 'x', toKind: 'owner', toId: '', delivered: 1, refused: 0, rejected: 0, queued: 0, last: 1 },
    ],
    unread: 0,
    since: 0,
    ...over,
  }
}

describe('layoutGraph', () => {
  it('puts every session inside its project box and the person above them', () => {
    const lay = layoutGraph(graph(), 900)
    const owner = lay.nodes.find((n) => n.key === 'owner')!
    for (const n of lay.nodes.filter((x) => x.kind === 'session')) {
      const box = lay.boxes.find((b) => b.projectId === n.projectId)!
      expect(n.x).toBeGreaterThanOrEqual(box.x)
      expect(n.x + n.w).toBeLessThanOrEqual(box.x + box.w)
      expect(n.y).toBeGreaterThanOrEqual(box.y)
      expect(n.y).toBeLessThan(box.y + box.h)
      expect(owner.y).toBeLessThan(box.y)
    }
    expect(lay.boxes.find((b) => b.projectId === 'pb')!.closed).toBe(true)
  })

  it('draws a program beside the person, and counts what it cannot draw', () => {
    const lay = layoutGraph(graph(), 900)
    expect(lay.nodes.some((n) => n.key === 'program:t1')).toBe(true)
    expect(lay.edges).toHaveLength(6)
    expect(lay.hidden).toBe(1)
    expect(lay.links).toHaveLength(1)
  })

  it('bows the two directions of one conversation apart', () => {
    const lay = layoutGraph(graph(), 900)
    const there = lay.edges.find((e) => e.key === 's:a1>s:a2')!
    const back = lay.edges.find((e) => e.key === 's:a2>s:a1')!
    expect(there.d).not.toBe(back.d)
    expect(there.mid).not.toEqual(back.mid)
  })

  it('keeps every arrow out of every session it does not end at', () => {
    for (const w of [900, 200]) {
      const lay = layoutGraph(graph(), w)
      for (const e of lay.edges) {
        // Sample the path's corners and straight runs from its d string.
        const nums = e.d.match(/-?\d+(\.\d+)?/g)!.map(Number)
        const pts: { x: number; y: number }[] = []
        for (let i = 0; i + 1 < nums.length; i += 2) pts.push({ x: nums[i], y: nums[i + 1] })
        const dense: { x: number; y: number }[] = []
        for (let i = 1; i < pts.length; i++)
          for (let t = 0; t <= 1; t += 0.1) dense.push({ x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * t, y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * t })
        for (const n of lay.nodes) {
          if (n.key === e.from || n.key === e.to) continue
          const inside = dense.find((p) => p.x > n.x + 1 && p.x < n.x + n.w - 1 && p.y > n.y + 1 && p.y < n.y + NODE_H - 9)
          expect(inside, `${e.key} at ${w} crosses ${n.key}`).toBeUndefined()
        }
      }
    }
  })

  it('wraps boxes to the width it has, and never goes narrower than one box', () => {
    const wide = layoutGraph(graph(), 900)
    const narrow = layoutGraph(graph(), 200)
    expect(new Set(wide.boxes.map((b) => b.y)).size).toBe(1)
    expect(new Set(narrow.boxes.map((b) => b.y)).size).toBe(2)
    expect(narrow.width).toBeGreaterThanOrEqual(BOX_W)
    for (const b of narrow.boxes) expect(b.x + b.w).toBeLessThanOrEqual(narrow.width)
  })
})
