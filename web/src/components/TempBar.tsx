import { FlaskConical } from 'lucide-react'

import type { Project } from '../protocol/wire'
import { t, useLang } from '../i18n'
import { keptSpan } from './tempTime'

/**
 * The line above a temporary session's terminal: that it is temporary, where
 * its directory is, how long it is kept after the session ends, and the one
 * way to keep it for good.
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
  keepHours,
  onKeep,
}: {
  project: Project
  narrow: boolean
  /** ephemeral.idle_hours: 0 keeps it until deleted, null not read yet. */
  keepHours: number | null
  onKeep: () => void
}) {
  useLang()

  return (
    <div
      data-testid="temp-bar"
      className="flex min-h-8 shrink-0 items-center gap-2 border-b border-hairline bg-surface-2 px-3 py-1 text-vp-sm text-ink-2"
    >
      <FlaskConical size={13} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium text-ink">{t('temp.group')}</span>
        {' · '}
        {keepHours !== null &&
          (keepHours > 0 ? t('temp.barEnd', { span: keptSpan(keepHours) }) : t('temp.barEndOff'))}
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
