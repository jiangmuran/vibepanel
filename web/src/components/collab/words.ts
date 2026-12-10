import { CornerDownLeft, Eye, Keyboard, MessageSquareText } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

import { t } from '../../i18n'
import { safeText } from '../text'
import type { Level } from './store'

export const LEVEL_LABEL = {
  view: 'collab.role.view',
  keys: 'collab.role.keys',
  propose: 'collab.role.propose',
  drive: 'collab.role.drive',
} as const satisfies Record<Level, string>

export const LEVEL_HINT = {
  view: 'collab.hint.view',
  keys: 'collab.hint.keys',
  propose: 'collab.hint.propose',
  drive: 'collab.hint.drive',
} as const satisfies Record<Level, string>

/**
 * One shape per level, so a level reads without its colour or its word
 * (red line 4): an eye watches, a return key answers, a speech bubble
 * suggests, a keyboard types.
 */
export const LEVEL_ICON: Record<Level, LucideIcon> = {
  view: Eye,
  keys: CornerDownLeft,
  propose: MessageSquareText,
  drive: Keyboard,
}

/** The owner's label for a seat, or the word for one without. */
export function seatName(label: string): string {
  return label ? safeText(label) : t('collab.someone')
}

/** "5 min ago", "3 h ago", "2 days ago": when a guest was last here. */
export function sinceText(at: number, now: number): string {
  if (at <= 0) return ''
  const s = Math.max(0, now - at)
  if (s < 60) return t('collab.justNow')
  if (s < 3600) return t('collab.ago', { n: Math.floor(s / 60) })
  // Hours until two days: "1 days" is wrong in English, and "1 day ago"
  // for anything from 24 to 47 hours says less than the hours do.
  if (s < 2 * 86400) return t('collab.agoH', { n: Math.floor(s / 3600) })
  return t('collab.agoD', { n: Math.floor(s / 86400) })
}

/** "45 min left", "5 h left", "3 days left": until the seat ends. */
export function untilText(at: number, now: number): string {
  const s = at - now
  if (s <= 0) return ''
  if (s < 3600) return t('collab.leftM', { n: Math.max(1, Math.ceil(s / 60)) })
  if (s <= 2 * 86400) return t('collab.leftH', { n: Math.ceil(s / 3600) })
  return t('collab.leftD', { n: Math.ceil(s / 86400) })
}
