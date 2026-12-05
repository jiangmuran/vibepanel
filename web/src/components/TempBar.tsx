import { useEffect, useState } from 'react'
import { FlaskConical } from 'lucide-react'

import type { Project } from '../protocol/wire'
import { api } from '../protocol/api'
import { t, useLang } from '../i18n'

/**
 * The line above a temporary session's terminal: that it is temporary, where
 * its directory is, when that directory goes, and the one way to keep it.
 *
 * A bar rather than a toast at start, because the question "will this be
 * deleted?" comes up while working in it, not in the two seconds after the
 * click -- and the answer depends on a setting that can change in between.
 * Quiet on purpose: one line, surface colour, no warning tint. It describes
 * how the thing works; nothing is wrong.
 */
export function TempBar({
  project,
  narrow,
  onKeep,
}: {
  project: Project
  narrow: boolean
  onKeep: () => void
}) {
  useLang()
  const [idleHours, setIdleHours] = useState<number | null>(null)

  useEffect(() => {
    let live = true
    api
      .settings()
      .then((s) => live && setIdleHours(s.ephemeralIdleHours))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [project.id])

  return (
    <div
      data-testid="temp-bar"
      className="flex min-h-8 shrink-0 items-center gap-2 border-b border-hairline bg-surface-2 px-3 py-1 text-vp-sm text-ink-2"
    >
      <FlaskConical size={13} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium text-ink">{t('temp.group')}</span>
        {' · '}
        {t('temp.barEnd')}
        {idleHours !== null && idleHours > 0 && <>{' · '}{t('temp.barIdle', { n: idleHours })}</>}
        {!narrow && (
          <>
            {' · '}
            <span className="font-mono" title={project.path}>
              {project.path}
            </span>
          </>
        )}
      </span>
      <button
        type="button"
        data-testid="temp-keep"
        onClick={onKeep}
        title={t('temp.keepHint')}
        className="vp-outline vp-tap h-6 shrink-0 px-2 text-vp-xs"
      >
        {t('temp.keep')}
      </button>
    </div>
  )
}
