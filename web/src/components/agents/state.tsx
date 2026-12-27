import { Circle, CircleCheck, CornerDownRight, TriangleAlert } from 'lucide-react'

import { getLang, t, type Key } from '../../i18n'
import type { AgentItem, AgentItemState } from '../../protocol/wire'

/**
 * An integration's state as a shape and a word, never a colour alone (red
 * line 4): a check for on, a hollow circle for off, a triangle for every
 * state that wants a person to do something, an arrow for one that follows
 * another.
 */
const SHAPE: Record<AgentItemState, { icon: typeof Circle; tone: string; word: Key }> = {
  on: { icon: CircleCheck, tone: 'text-accent', word: 'agents.state.on' },
  off: { icon: Circle, tone: 'text-ink-3', word: 'agents.state.off' },
  stale: { icon: TriangleAlert, tone: 'text-warn-ink', word: 'agents.state.stale' },
  foreign: { icon: TriangleAlert, tone: 'text-warn-ink', word: 'agents.state.foreign' },
  blocked: { icon: TriangleAlert, tone: 'text-warn-ink', word: 'agents.state.blocked' },
  broken: { icon: TriangleAlert, tone: 'text-warn-ink', word: 'agents.state.broken' },
  follows: { icon: CornerDownRight, tone: 'text-ink-3', word: 'agents.state.follows' },
}

export function StateGlyph({ state, size = 14 }: { state: AgentItemState; size?: number }) {
  const s = SHAPE[state]
  const Icon = s.icon
  return <Icon size={size} className={`shrink-0 ${s.tone}`} aria-hidden="true" />
}

export function stateWord(state: AgentItemState): string {
  return t(SHAPE[state].word)
}

export function needsYou(state: AgentItemState): boolean {
  return state === 'stale' || state === 'foreign' || state === 'blocked' || state === 'broken'
}

/** The item's words in the page's language. */
export function words(i: AgentItem) {
  const zh = getLang() === 'zh'
  return {
    title: zh ? i.titleZh : i.title,
    what: zh ? i.whatZh : i.what,
    cost: zh ? i.costZh : i.cost,
    note: zh ? i.noteZh : i.note,
  }
}

/** The home directory written as ~, which is how a person reads a path. */
export function tilde(path: string, home: string): string {
  return home && path.startsWith(home + '/') ? '~' + path.slice(home.length) : path
}

