import { useEffect, useState } from 'react'

import { api } from '../../protocol/api'
import { t } from '../../i18n'
import { keptSpan } from '../tempTime'
import { Section } from './parts'

/**
 * The values offered. The server accepts a few more (ephemeralIdleChoices in
 * ephemeral.go), the choices before this list; one of those stays on screen
 * while it is the setting, so the page never shows nothing selected.
 */
const CHOICES = [1, 24, 168, 0] as const

/**
 * How long an ended temporary session is kept before its directory goes.
 *
 * A day by default. Radios for the reason ArchiveSettings gives -- four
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
    const prev = hours
    setHours(next)
    setSaved(false)
    setErr('')
    api
      .saveEphemeralIdle(next)
      .then(() => setSaved(true))
      .catch((e: unknown) => {
        setHours(prev)
        setErr(String(e))
      })
  }

  return (
    <Section id="ephemeral" title={t('ephemeral.idleTitle')}>
      <p className="mb-2 text-vp-base leading-relaxed text-ink-2">{t('ephemeral.idleHint')}</p>
      <fieldset>
        <legend className="sr-only">{t('ephemeral.idleTitle')}</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {(hours !== null && !(CHOICES as readonly number[]).includes(hours) ? [hours, ...CHOICES] : CHOICES).map((n) => (
            <label key={n} className="vp-choice flex items-center gap-1.5 text-vp-base text-ink">
              <input
                type="radio"
                name="ephemeral-idle"
                checked={hours === n}
                disabled={hours === null}
                onChange={() => save(n)}
                data-testid={`ephemeral-idle-${n}`}
              />
              <span>{n === 0 ? t('temp.stays') : keptSpan(n)}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {saved && <p className="mt-2 text-vp-sm text-done-ink">{t('paste.saved')}</p>}
      {err && <p className="mt-2 text-vp-sm text-danger-ink">{err}</p>}
    </Section>
  )
}
