import type { Device } from '../../protocol/wire'
import { t } from '../../i18n'
import { safeText } from '../text'

/**
 * What a device is called. A browser by what it says it is; a token by the
 * name its owner gave it, with its prefix, because two tokens called "ci" are
 * the reason the prefix exists.
 *
 * safeText throughout: a user agent and a token's name are both whatever
 * somebody typed.
 */
export function deviceName(d: Device): string {
  if (d.kind === 'cli') return t('dev.cli')
  if (d.kind === 'api') return `${safeText(d.label)} · ${safeText(d.prefix ?? '')}…`
  return safeText(d.label) || t('dev.unknown')
}

export function deviceMethod(d: Device): string {
  switch (d.method) {
    case 'password':
      return t('dev.m.password')
    case 'passkey':
      return t('dev.m.passkey')
    case 'setup':
      return t('dev.m.setup')
    case 'token':
      return d.kind === 'cli' ? t('dev.m.cli') : t('dev.m.token')
  }
  return t('dev.m.unknown')
}

/** Seconds since it was last seen within which a device counts as in use.
 *  The server stamps a session at most once a minute, so two of those. */
export const ACTIVE_WITHIN = 130

export function isPhone(d: Device): boolean {
  return /iPhone|Android|Mobile/.test(d.client)
}
