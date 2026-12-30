import { CircleCheck, CircleDashed, Clock, TriangleAlert } from 'lucide-react'

import type { MessageHears } from '../../protocol/wire'
import { tKey } from '../../i18n'
import { safeText } from '../text'

export function whyWord(why: string): string {
  if (!why) return ''
  return tKey(`msg.why.${why}`) ?? safeText(why)
}

/** What an agent is called on the page. */
export function agentName(agent: string): string {
  switch (agent) {
    case 'claude':
      return 'Claude Code'
    case 'codex':
      return 'Codex'
    case '':
      return ''
    default:
      return agent
  }
}

/** A glyph per answer, so it reads without its colour (red line 4). */
export const HEARS_ICON: Record<MessageHears, typeof CircleCheck> = {
  told: CircleCheck,
  shared: TriangleAlert,
  silent: TriangleAlert,
  idle: Clock,
  never: CircleDashed,
}

export const HEARS_TONE: Record<MessageHears, string> = {
  told: 'text-done-ink',
  shared: 'text-warn-ink',
  silent: 'text-warn-ink',
  idle: 'text-ink-2',
  never: 'text-ink-3',
}

