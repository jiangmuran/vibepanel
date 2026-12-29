import type { Message, MessageGraph, MessageHears } from '../../protocol/wire'

/**
 * What the messages page draws, worked out from what the server sends.
 *
 * Pure, so the rules that decide what a person reads -- who a conversation
 * is with, what a message's state is called, which sessions a picker offers
 * and why one is not offered -- are tested in node rather than looked at.
 */

/** A party as the page names it: you, a session, or a program's token. */
export type PartyKey = 'owner' | `s:${string}` | `program:${string}`

export type GraphSession = MessageGraph['sessions'][number]
export type GraphProject = MessageGraph['projects'][number]

export function fromKey(m: Message): PartyKey {
  return keyOf(m.fromKind, m.fromId)
}

export function toKey(m: Message): PartyKey {
  return keyOf(m.toKind, m.toId)
}

function keyOf(kind: string, id: string): PartyKey {
  if (kind === 'owner') return 'owner'
  if (kind === 'program') return `program:${id}`
  return `s:${id}`
}

/** The id the API takes for a party. */
export function apiParty(key: PartyKey): string {
  if (key === 'owner') return 'owner'
  if (key.startsWith('s:')) return key.slice(2)
  return key
}

/** One side of a party's messages: everything with one other party. */
export interface Thread {
  peer: PartyKey
  /** Oldest first. */
  messages: Message[]
  last: number
  /** Unread messages to `self` from this peer. */
  unread: number
}

/**
 * A party's messages, by who was on the other side, the most recent first.
 * A message the party wrote to itself is not a thing the server allows, and
 * would be filed under itself if it were.
 */
export function threadsFor(self: PartyKey, list: Message[]): Thread[] {
  const by = new Map<PartyKey, Thread>()
  for (const m of list) {
    const from = fromKey(m)
    const peer = from === self ? toKey(m) : from
    let th = by.get(peer)
    if (!th) {
      th = { peer, messages: [], last: 0, unread: 0 }
      by.set(peer, th)
    }
    th.messages.push(m)
    th.last = Math.max(th.last, m.createdAt)
    if (toKey(m) === self && m.status === 'delivered') th.unread++
  }
  const out = [...by.values()]
  for (const th of out) th.messages.sort((a, b) => a.seq - b.seq)
  return out.sort((a, b) => b.last - a.last)
}

/** Which messages somebody has answered: a reply names what it answers. */
export function answered(list: Message[]): Set<string> {
  const out = new Set<string>()
  for (const m of list) if (m.replyTo) out.add(m.replyTo)
  return out
}

/**
 * Where a message is, in the order it gets there. The point of the list:
 * "delivered" used to be the last word on a message that had reached an
 * inbox nobody was going to read, and the person who sent it believed it.
 */
export type Stage =
  | 'queued'
  | 'inbox' // in the recipient's inbox, and its agent has not been told
  | 'told' // its agent was told it is there
  | 'unread' // to you, not read yet
  | 'read'
  | 'typed' // a prompt message the panel typed in: typed, which is not read
  | 'answered'
  | 'refused'
  | 'rejected'

export function stageOf(m: Message, replied: Set<string>): Stage {
  if (m.status === 'refused') return 'refused'
  if (m.status === 'rejected') return 'rejected'
  if (m.status === 'queued') return 'queued'
  if (replied.has(m.id)) return 'answered'
  if (m.status === 'read') return m.toldHow === 'typed' ? 'typed' : 'read'
  if (m.toKind !== 'session') return 'unread'
  return m.toldAt > 0 ? 'told' : 'inbox'
}

/**
 * Whether a person may have a line typed into the recipient's prompt about
 * this message (the server's nudge): an unread message to a session, which
 * nothing else is going to tell, or which has waited.
 */
export function canNudge(m: Message, hears: MessageHears | undefined, now: number): boolean {
  if (m.toKind !== 'session' || m.status !== 'delivered' || m.toldAt !== 0) return false
  // Nothing is typed into a shell, by the server's rule (ownerTypeReady): a
  // button for it would only ever answer "busy".
  if (hears === undefined || hears === 'never') return false
  return now - m.createdAt > NUDGE_AFTER_S
}

/**
 * How long a message waits untold before the page offers to point it out.
 * An agent at rest is woken by itself in seconds (wakeUntold); one still
 * untold after this was busy throughout, or past the hour's budget.
 */
export const NUDGE_AFTER_S = 120

/** The sessions of one project, as the picker and the list show them. */
export interface ProjectGroup {
  project: GraphProject
  sessions: GraphSession[]
}

/**
 * The running sessions by project, filtered by what was typed.
 *
 * A match on the project's name keeps the whole project; otherwise a
 * session matches on its title. The project being worked in comes first,
 * then the rest by name: one flat list of every session in the panel was
 * the first version's picker, and nobody could find anyone in it.
 */
export function groupSessions(graph: MessageGraph, query: string, first?: string): ProjectGroup[] {
  const q = query.trim().toLowerCase()
  const groups: ProjectGroup[] = []
  for (const project of graph.projects) {
    const all = graph.sessions.filter((s) => s.projectId === project.id)
    const nameHit = q !== '' && project.name.toLowerCase().includes(q)
    const sessions = q === '' || nameHit ? all : all.filter((s) => (s.title || '').toLowerCase().includes(q))
    if (sessions.length === 0) continue
    groups.push({ project, sessions })
  }
  return groups.sort((a, b) => {
    if (first) {
      if (a.project.id === first) return -1
      if (b.project.id === first) return 1
    }
    return a.project.name.localeCompare(b.project.name)
  })
}

/**
 * Why a session cannot be introduced to another, or null when it can.
 * Introducing two that can already write to each other would make an
 * introduction that changes nothing and says it did something.
 */
export type IntroBlock = 'self' | 'same-project' | 'linked' | 'introduced' | 'closed' | 'closed-project' | 'blocked'

export function introBlock(graph: MessageGraph, a: GraphSession, b: GraphSession): IntroBlock | null {
  if (a.id === b.id) return 'self'
  const projectClosed = (s: GraphSession) => graph.projects.find((p) => p.id === s.projectId)?.reach === 'closed'
  if (projectClosed(a) || projectClosed(b)) return 'closed-project'
  if (a.accept === 'closed' || b.accept === 'closed') return 'closed'
  if (graph.blocks.some((x) => (x.holder === a.id && x.blocked === b.id) || (x.holder === b.id && x.blocked === a.id))) return 'blocked'
  if (graph.intros.some((i) => (i.a === a.id && i.b === b.id) || (i.a === b.id && i.b === a.id))) return 'introduced'
  if (a.projectId === b.projectId) return 'same-project'
  if (graph.links.some((l) => (l.a === a.projectId && l.b === b.projectId) || (l.a === b.projectId && l.b === a.projectId)))
    return 'linked'
  return null
}

/** Who a session can write to and hear from, said as the details panel says it. */
export interface Reach {
  sameProject: GraphSession[]
  linkedProjects: GraphProject[]
  introduced: GraphSession[]
}

export function reachOf(graph: MessageGraph, s: GraphSession): Reach {
  const linkedIds = new Set(
    graph.links.flatMap((l) => (l.a === s.projectId ? [l.b] : l.b === s.projectId ? [l.a] : [])),
  )
  const introIds = new Set(graph.intros.flatMap((i) => (i.a === s.id ? [i.b] : i.b === s.id ? [i.a] : [])))
  return {
    sameProject: graph.sessions.filter((o) => o.projectId === s.projectId && o.id !== s.id),
    // A link to a project that has closed opens nothing while it is closed.
    linkedProjects: graph.projects.filter((p) => linkedIds.has(p.id) && p.reach !== 'closed'),
    introduced: graph.sessions.filter((o) => introIds.has(o.id)),
  }
}

/** What the page has open: a party's messages, or a project's settings. */
export type Selection = { kind: 'party'; key: PartyKey } | { kind: 'project'; id: string }

export function sameSelection(a: Selection | null, b: Selection): boolean {
  if (!a) return false
  if (a.kind === 'party' && b.kind === 'party') return a.key === b.key
  if (a.kind === 'project' && b.kind === 'project') return a.id === b.id
  return false
}

