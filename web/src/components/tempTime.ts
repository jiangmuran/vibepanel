import { t } from '../i18n'

/**
 * How long an ended temporary session is kept, in words: "a day", "7 days",
 * "an hour". The setting is in hours (ephemeral.idle_hours); whole days are
 * said as days because "168 hours" is a number nobody reads as a week.
 */
export function keptSpan(hours: number): string {
  if (hours % 24 === 0) {
    const d = hours / 24
    return d === 1 ? t('temp.spanDay') : t('temp.spanDays', { n: d })
  }
  return hours === 1 ? t('temp.spanHour') : t('temp.spanHours', { n: hours })
}

/**
 * When an ended workspace goes, relative to now: "23 hours", "40 min".
 *
 * The sweep counts from the workspace's last activity, which ending its last
 * session sets (markEnded in ephemeral.go), so lastActiveAt plus the kept
 * hours is the time. Null when the setting keeps them until deleted. Minutes
 * under an hour and no finer: the sweep runs hourly, so that is already more
 * precise than the deletion is.
 */
export function goesIn(lastActiveAt: number, hours: number, nowMs: number): string | null {
  if (hours <= 0) return null
  const left = lastActiveAt + hours * 3600 - Math.floor(nowMs / 1000)
  if (left <= 60) return t('temp.goesSoon')
  if (left < 3570) return t('temp.goesIn', { when: t('temp.spanMinutes', { n: Math.round(left / 60) }) })
  // Rounded, not floored: a session ended a second ago at a day reads
  // "24 hours", which is the number the person was told.
  const h = Math.round(left / 3600)
  if (h < 48) return t('temp.goesIn', { when: h === 1 ? t('temp.spanHour') : t('temp.spanHours', { n: h }) })
  return t('temp.goesIn', { when: t('temp.spanDays', { n: Math.floor(h / 24) }) })
}
