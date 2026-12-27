import { useCallback, useEffect, useState } from 'react'
import { ArrowLeft, LogOut } from 'lucide-react'

import { t, useLang } from '../i18n'
import type { AuthState } from '../protocol/wire'
import { PANEL_PATH } from '../routes'
import { Mark } from './AuthGate'
import { ConfirmDialog } from './ConfirmDialog'
import { LanguageSwitch } from './LanguageSwitch'
import { ThemeToggle } from './ThemeToggle'
import { Agents } from './agents/Agents'
import { safeText } from './text'
import { applyTheme, loadTheme } from './theme'
import type { ThemeChoice } from './theme'

/**
 * The page that lists what the panel writes into each agent.
 *
 * The frame is the sharing page's: the way back, the language, the theme
 * and the way out, sticky over what scrolls. It left the settings dialog
 * for the same reason sharing did -- a card per agent with a row per
 * integration, each naming a file, wants the window and not a third of it.
 * `ConfirmDialog` is here because turning an integration off asks first.
 */
export function AgentsPage({ auth, onSignOut }: { auth: AuthState; onSignOut: () => void }) {
  useLang()
  const [theme, setThemeState] = useState<ThemeChoice>(loadTheme)
  const setTheme = useCallback((next: ThemeChoice) => {
    applyTheme(next)
    setThemeState(next)
  }, [])
  useEffect(() => {
    document.title = `${t('agents.title')} · vibepanel`
  })

  return (
    <div data-testid="agents-page" className="h-full w-full overflow-y-auto bg-bg text-ink">
      <header className="vp-blur vp-safe-pad-top sticky top-0 z-10 border-b border-hairline">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-2 px-4 py-2 sm:px-6">
          <a href={PANEL_PATH} data-testid="agents-back" title={t('sharing.back')} className="vp-control vp-press gap-1.5 pr-2">
            <ArrowLeft size={15} />
            <Mark small />
          </a>
          <span className="flex min-w-0 items-center gap-1.5 text-vp-md">
            <span className="font-semibold tracking-tight text-ink">vibepanel</span>
            <span className="text-ink-3" aria-hidden="true">
              /
            </span>
            <span className="truncate text-ink-2">{t('agents.title')}</span>
          </span>
          <div className="ml-auto flex items-center gap-1.5">
            <LanguageSwitch testid="agents" />
            <ThemeToggle theme={theme} onChange={setTheme} />
            <button
              type="button"
              data-testid="sign-out"
              onClick={onSignOut}
              title={t('app.signedInAs', { user: safeText(auth.username ?? '?') })}
              className="vp-control"
            >
              <LogOut size={15} />
            </button>
          </div>
        </div>
      </header>
      <main className="vp-safe-bottom mx-auto max-w-6xl px-4 pt-6 [--vp-safe-pad:2.5rem] sm:px-6 sm:pt-8">
        <Agents />
      </main>
      <ConfirmDialog />
    </div>
  )
}
