import type { Message, MessageMode, MessageStatus } from '../../protocol/wire'
import { t, tKey } from '../../i18n'
import { safeText } from '../text'

/**
 * What a message's status and its why are called. The server's words are
 * codes (internal/httpapi/messages.go); an unknown one is shown as itself
 * rather than as nothing, so a panel newer than its page still says
 * something true.
 */
export function statusWord(s: MessageStatus): string {
  return tKey(`msg.status.${s}`) ?? s
}

/** A glyph per status, so the list reads without colour (red line 4). */
export const STATUS_GLYPH: Record<MessageStatus, string> = {
  queued: '◷',
  delivered: '✓',
  read: '✓✓',
  refused: '⊘',
  rejected: '✕',
}

export function whyWord(why: string): string {
  if (!why) return ''
  return tKey(`msg.why.${why}`) ?? safeText(why)
}

export function modeWord(m: MessageMode): string {
  return tKey(`msg.mode.${m}`) ?? m
}

export function partyName(kind: string, label: string): string {
  if (kind === 'owner') return t('msg.you')
  return safeText(label) || t('msg.untitled')
}

/** The message's sender, as a block key: a session or the owner. */
export function senderKey(m: Message): string | null {
  if (m.fromKind === 'session') return `s:${m.fromId}`
  return null
}
