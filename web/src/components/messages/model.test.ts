import { describe, expect, it } from 'vitest'

import type { Message, MessageGraph } from '../../protocol/wire'
import { answered, canNudge, groupSessions, introBlock, reachOf, stageOf, threadsFor, NUDGE_AFTER_S } from './model'

let seq = 0
function msg(over: Partial<Message>): Message {
  seq++
  return {
    seq,
    id: `m${seq}`,
    createdAt: 1000 + seq,
    fromKind: 'session',
    fromId: 'a',
    fromLabel: 'a',
    fromProject: 'p',
    toKind: 'session',
    toId: 'b',
    toLabel: 'b',
    toProject: 'p',
    replyTo: '',
    mode: 'inbox',
    text: 'hi',
    fileName: '',
    fileBytes: 0,
    status: 'delivered',
    why: '',
    statusAt: 0,
    toldAt: 0,
    toldHow: '',
    introOf: '',
    introNote: '',
    ...over,
  }
}

function session(id: string, projectId: string, over: Partial<MessageGraph['sessions'][number]> = {}) {
  return { id, title: id, projectId, state: 'done', stateSource: 'hook', accept: 'inbox' as const, unread: 0, hears: 'told' as const, agent: 'claude', ...over }
}

function graph(over: Partial<MessageGraph> = {}): MessageGraph {
  return {
    projects: [
      { id: 'p', name: 'web', reach: 'project' },
      { id: 'q', name: 'api', reach: 'project' },
      { id: 'r', name: 'docs', reach: 'project' },
    ],
    sessions: [session('a', 'p'), session('b', 'p'), session('c', 'q'), session('d', 'r', { title: 'writer' })],
    links: [],
    intros: [],
    blocks: [],
    edges: [],
    unread: 0,
    since: 0,
    ...over,
  }
}

describe('threadsFor', () => {
  it('files each message under the other side, newest conversation first', () => {
    const list = [
      msg({ fromId: 'a', toId: 'b' }),
      msg({ fromKind: 'owner', fromId: '', toId: 'a' }),
      msg({ fromId: 'b', toId: 'a', createdAt: 5000 }),
    ]
    const th = threadsFor('s:a', list)
    expect(th.map((t) => t.peer)).toEqual(['s:b', 'owner'])
    expect(th[0].messages).toHaveLength(2)
    // Only what was written *to* a and not yet read counts as unread for a.
    expect(th[0].unread).toBe(1)
    expect(th[1].unread).toBe(1)
  })
})

describe('stageOf', () => {
  // "Delivered" was the whole story for a message in an inbox nobody was
  // going to read. In the inbox and told are two stages, and a page that
  // merges them back is the bug coming back.
  it('tells an inbox nobody has been told of from one its agent heard of', () => {
    const none = new Set<string>()
    expect(stageOf(msg({}), none)).toBe('inbox')
    expect(stageOf(msg({ toldAt: 5, toldHow: 'notice' }), none)).toBe('told')
  })

  it('puts a refusal and a reply ahead of everything else', () => {
    const m = msg({ status: 'read' })
    expect(stageOf(m, new Set([m.id]))).toBe('answered')
    expect(stageOf(msg({ status: 'refused' }), new Set())).toBe('refused')
    expect(stageOf(msg({ status: 'rejected' }), new Set())).toBe('rejected')
    expect(stageOf(msg({ status: 'queued' }), new Set())).toBe('queued')
  })

  it('calls an unread message to you unread, not "in the inbox"', () => {
    expect(stageOf(msg({ toKind: 'owner', toId: '' }), new Set())).toBe('unread')
  })

  it('knows a reply by what it names', () => {
    const q = msg({})
    const a = msg({ fromId: 'b', toId: 'a', replyTo: q.id })
    expect(answered([q, a]).has(q.id)).toBe(true)
  })
})

describe('canNudge', () => {
  it('offers it for an agent left untold past the wait, whatever tells it', () => {
    const m = msg({ createdAt: 1000 })
    for (const h of ['told', 'shared', 'silent', 'idle'] as const) {
      expect(canNudge(m, h, 1001)).toBe(false)
      expect(canNudge(m, h, 1000 + NUDGE_AFTER_S + 1)).toBe(true)
    }
  })

  it('never into a shell, for a message told, read, refused, or to you', () => {
    const late = 1000 + NUDGE_AFTER_S + 1
    expect(canNudge(msg({ createdAt: 1000 }), 'never', late)).toBe(false)
    expect(canNudge(msg({ createdAt: 1000 }), undefined, late)).toBe(false)
    expect(canNudge(msg({ createdAt: 1000, toldAt: 1001, toldHow: 'wake' }), 'told', late)).toBe(false)
    expect(canNudge(msg({ status: 'read' }), 'told', 9999)).toBe(false)
    expect(canNudge(msg({ status: 'refused' }), 'told', 9999)).toBe(false)
    expect(canNudge(msg({ toKind: 'owner' }), 'told', 9999)).toBe(false)
  })
})

describe('groupSessions', () => {
  // One flat select of every session in the panel was the first picker.
  it('groups by project, the one being worked in first, the rest by name', () => {
    const g = groupSessions(graph(), '', 'r')
    expect(g.map((x) => x.project.id)).toEqual(['r', 'q', 'p'])
    expect(g[2].sessions.map((s) => s.id)).toEqual(['a', 'b'])
  })

  it('keeps a whole project when its name matches, else matches titles', () => {
    expect(groupSessions(graph(), 'web', undefined).map((x) => x.sessions.length)).toEqual([2])
    expect(groupSessions(graph(), 'writ', undefined).map((x) => x.sessions.map((s) => s.id))).toEqual([['d']])
    expect(groupSessions(graph(), 'nothing', undefined)).toEqual([])
  })
})

describe('introBlock', () => {
  const g = graph({ links: [{ a: 'q', b: 'r', createdAt: 0 }], intros: [{ a: 'a', b: 'd', createdAt: 0 }] })
  const s = (id: string) => g.sessions.find((x) => x.id === id)!

  it('says why an introduction would change nothing', () => {
    expect(introBlock(g, s('a'), s('a'))).toBe('self')
    expect(introBlock(g, s('a'), s('b'))).toBe('same-project')
    expect(introBlock(g, s('c'), s('d'))).toBe('linked')
    expect(introBlock(g, s('d'), s('a'))).toBe('introduced')
    expect(introBlock(g, s('a'), s('c'))).toBeNull()
  })

  it('refuses one into a closed session or project', () => {
    const closed = graph({ sessions: [session('a', 'p'), session('c', 'q', { accept: 'closed' })] })
    expect(introBlock(closed, closed.sessions[0], closed.sessions[1])).toBe('closed')
  })

  it('lists who a session reaches', () => {
    const r = reachOf(g, s('a'))
    expect(r.sameProject.map((x) => x.id)).toEqual(['b'])
    expect(r.introduced.map((x) => x.id)).toEqual(['d'])
    expect(reachOf(g, s('c')).linkedProjects.map((p) => p.id)).toEqual(['r'])
  })
})
