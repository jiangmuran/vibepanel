import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { FlaskConical, Terminal as TerminalIcon, X } from 'lucide-react'

import type { LaunchProfile } from '../protocol/wire'
import { envCount, profileLabel } from './profiles'
import { joinArgv } from '../shell'
import { safeText } from './text'
import { api } from '../protocol/api'
import { keptSpan } from './tempTime'
import { t, useLang } from '../i18n'
import { useDialogFocus } from './useDialogFocus'

/**
 * Which profile to start a session with.
 *
 * The button this replaces created a login shell in one click, which was the
 * right default for exactly one kind of user; everybody else clicked it and
 * then typed the name of an agent into the pane. So a two-click list is not
 * slower than what it replaces, and the shell is first in it — the old action
 * is still the top item and nothing is hidden behind a submenu.
 *
 * A dialog rather than a menu anchored to the row, because the sidebar's list
 * scrolls inside `overflow-y-auto` and an anchored popover is clipped by it.
 * The centred panel is also the one shape that works unchanged on a phone,
 * which is where this panel is read.
 *
 * Nothing here is editable. Making a profile is a settings action; the most
 * common control in the panel is not the place to grow a form.
 *
 * `temp` is the same list opened from the sidebar's temporary-session button,
 * with what that means said above it: where it starts, when it goes, and the
 * way to keep it. Nothing to tick -- the button already said "temporary", and
 * a picker opened from a project starts in that project, always. (A switch
 * in every picker that diverted a launch away from the project it was opened
 * on was the first design; the question it drew was "what is the difference
 * between ticked and not".)
 */
export function LaunchPicker({
  profiles,
  temp = false,
  onPick,
  onClose,
}: {
  profiles: LaunchProfile[]
  /** Opened for a temporary session rather than from a project. */
  temp?: boolean
  onPick: (profileId: string) => void
  onClose: () => void
}) {
  useLang()
  const dialogRef = useRef<HTMLDivElement>(null)
  const first = useRef<HTMLButtonElement>(null)
  // The idle rule, read rather than assumed, so the sentence about when the
  // directory goes is the setting and not the default.
  const [idleHours, setIdleHours] = useState<number | null>(null)

  useEffect(() => {
    if (!temp) return
    let live = true
    api
      .settings()
      .then((s) => live && setIdleHours(s.ephemeralIdleHours))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [temp])

  // Layout effect so the first profile already has focus before useDialogFocus
  // inspects the dialog on open (otherwise the header close button would win).
  useLayoutEffect(() => {
    first.current?.focus()
  }, [])

  useDialogFocus(dialogRef, onClose)

  return (
    <div
      className="vp-backdrop fixed inset-0 z-50 flex items-center justify-center vp-scrim p-4"
      onClick={onClose}
      data-testid="launch-backdrop"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="vp-launch-title"
        className="vp-panel-in flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-vp border border-hairline bg-surface shadow-xl"
        onClick={(e) => e.stopPropagation()}
        // Up and down walk the options, as in every list of choices: the
        // focus starts on the first, and reaching the third took Tab twice.
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
          const options = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-testid="launch-option"]')]
          if (options.length === 0) return
          e.preventDefault()
          const at = options.indexOf(document.activeElement as HTMLElement)
          const next = e.key === 'ArrowDown' ? (at + 1) % options.length : (at - 1 + options.length) % options.length
          options[at < 0 ? 0 : next].focus()
        }}
        data-testid="launch-picker"
        data-vp-modal="launch"
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-hairline px-4 py-2.5">
          {temp ? (
            <FlaskConical size={14} className="shrink-0 text-ink-2" aria-hidden="true" />
          ) : (
            <TerminalIcon size={14} className="shrink-0 text-ink-2" aria-hidden="true" />
          )}
          <span id="vp-launch-title" className="min-w-0 flex-1 text-vp-md font-semibold">
            {temp ? t('temp.pickTitle') : t('profile.pick')}
          </span>
          <button
            type="button"
            onClick={onClose}
            data-testid="launch-close"
            title={t('settings.close')}
            aria-label={t('settings.close')}
            className="vp-control vp-tap"
          >
            <X size={14} />
          </button>
        </div>
        {temp && (
          <div data-testid="temp-explain" className="shrink-0 border-b border-hairline px-4 py-2.5 text-vp-sm leading-relaxed text-ink-2">
            <p>{t('temp.pickWhere')}</p>
            <p>
              {idleHours !== null &&
                (idleHours > 0 ? t('temp.pickGone', { span: keptSpan(idleHours) }) : t('temp.pickGoneOff'))}
            </p>
            <p>{t('temp.pickKeep')}</p>
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {profiles.map((p, i) => {
            const n = envCount(p)
            return (
              <button
                key={p.id}
                ref={i === 0 ? first : undefined}
                type="button"
                data-testid="launch-option"
                data-profile={p.id}
                onClick={() => onPick(p.id)}
                className="vp-press vp-tap flex w-full items-center gap-2 rounded-vp px-3 py-2 text-left transition-colors duration-150 ease-vp hover:bg-surface-2 focus:bg-surface-2 focus:outline-none"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-vp-md text-ink">
                    {safeText(profileLabel(p))}
                  </span>
                  {p.command.length > 0 && (
                    <span className="block truncate font-mono text-vp-sm text-ink-2">
                      {safeText(joinArgv(p.command))}
                    </span>
                  )}
                </span>
                {n > 0 && (
                  <span className="tabular shrink-0 text-vp-sm text-ink-3">
                    {n === 1 ? t('profile.envSetOne') : t('profile.envSet', { n })}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
