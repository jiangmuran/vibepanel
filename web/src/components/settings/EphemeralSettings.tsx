import { useEffect, useState } from 'react'

import { api } from '../../protocol/api'
import { t } from '../../i18n'
import { Section } from './parts'

/** The values the server accepts; see ephemeralIdleChoices in ephemeral.go. */
const CHOICES = [0, 6, 12, 24, 48, 72] as const

/**
 * When a throwaway workspace throws itself away.
 *
 * Off by default, for a stronger reason than the archive rule's: this one
 * deletes the directory. Radios for the reason ArchiveSettings gives -- six
 * values, the whole set fits, and a select is a click more.
 */
export function EphemeralSettings() {
  const [hours, setHours] = useState<number | null>(null)
  const [saved, setSaved] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => {
    api
      .settings()
      .then((s) => setHours(s.ephemeralIdleHours))
      .catch((e: unknown) => setErr(String(e)))
  }, [])

  const save = (next: number) => {
    setHours(next)
    setSaved(false)
    setErr('')
    api
      .saveEphemeralIdle(next)
      .then(() => setSaved(true))
      .catch((e: unknown) => setErr(String(e)))
  }

  return (
    <Section id="ephemeral" title={t('ephemeral.idleTitle')}>
      <p className="mb-2 text-vp-base leading-relaxed text-ink-2">{t('ephemeral.idleHint')}</p>
      <fieldset>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {CHOICES.map((n) => (
            <label key={n} className="flex items-center gap-1.5 text-vp-base text-ink">
              <input
                type="radio"
                name="ephemeral-idle"
                checked={hours === n}
                disabled={hours === null}
                onChange={() => save(n)}
                data-testid={`ephemeral-idle-${n}`}
              />
              <span>{n === 0 ? t('archive.idleOff') : t('ephemeral.idleHours', { n })}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {saved && <p className="mt-2 text-vp-sm text-done-ink">{t('paste.saved')}</p>}
      {err && <p className="mt-2 text-vp-sm text-danger-ink">{err}</p>}
    </Section>
  )
}
