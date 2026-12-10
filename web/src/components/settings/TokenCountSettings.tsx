import { useEffect, useState } from 'react'

import { api } from '../../protocol/api'
import { t } from '../../i18n'
import { showToast } from '../toasts'
import { Section } from './parts'

/**
 * Whether the token total counts cache reads.
 *
 * A cache read is the conversation's context read again on every turn, so on
 * a machine that runs long sessions it is almost all of the total: 96% on the
 * one this was written on. Some people want the total to mean only what was
 * not served from the cache. On by default, which is what the total meant
 * before this existed.
 *
 * A switch that applies when pressed, not a draft with a save button: nothing
 * is re-read, the server adds the columns up differently on the next request,
 * so the change is immediate and pressing it again undoes it.
 */
export function TokenCountSettings() {
  const [on, setOn] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    api
      .tokenUsageSettings()
      .then((r) => {
        if (!cancelled) setOn(r.countCacheReads)
      })
      .catch(() => {
        if (!cancelled) setOn(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // The box moves when it is pressed, and moves back if the server refuses.
  // Waiting for the answer left it unticked-looking-ticked for a round trip,
  // which reads as a press that did not take.
  const set = (next: boolean) => {
    const before = on
    setOn(next)
    setBusy(true)
    api
      .setTokenUsageSettings(next)
      .then((r) => setOn(r.countCacheReads))
      .catch((e: unknown) => {
        setOn(before)
        showToast({ kind: 'error', key: 'tcount.failed', detail: String(e) })
      })
      .finally(() => setBusy(false))
  }

  return (
    <Section id="tokenCount" title={t('tcount.title')}>
      <label className="flex items-start gap-2 text-vp-base text-ink">
        <input
          type="checkbox"
          className="mt-1"
          checked={on ?? true}
          disabled={on === null || busy}
          onChange={(e) => set(e.target.checked)}
          data-testid="token-count-cache-reads"
        />
        <span>
          {t('tcount.cacheReads')}
          <span className="block text-vp-sm leading-relaxed text-ink-2">{t('tcount.cacheReadsHint')}</span>
        </span>
      </label>
    </Section>
  )
}
