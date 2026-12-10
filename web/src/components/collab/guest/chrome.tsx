import { useState } from 'react'
import { ArrowUpRight, Monitor, Moon, Sun } from 'lucide-react'

import { applyTheme, loadTheme } from '../../theme'
import type { ThemeChoice } from '../../theme'
import { t } from '../../../i18n'

/**
 * What every guest page stands on: the wallpaper, the panel's mark and where
 * it comes from, and the theme switch. Nothing here talks to the panel.
 */

const REPO_URL = 'https://github.com/jiangmuran/vibepanel'
const REPO_NAME = 'jiangmuran/vibepanel'

/** The theme's ground with a lift at the top and rings that breathe. styles.css. */
export function Wallpaper() {
  return (
    <div className="vp-guest-wall" aria-hidden="true" data-testid="guest-wall">
      <div className="vp-guest-rings">
        {[1, 2, 3, 4].map((n) => (
          <div key={n} className="vp-guest-ring" data-n={n} />
        ))}
      </div>
    </div>
  )
}

/** The panel's icon (public/icon.svg), inline so it needs no request. */
export function Logo({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" className="shrink-0">
      <rect width="64" height="64" rx="15" fill="#141413" />
      <rect x="0.5" y="0.5" width="63" height="63" rx="14.5" fill="none" stroke="#fff" strokeOpacity="0.1" />
      <g fill="#f2f0ec">
        <rect x="13" y="18.5" width="24" height="6" rx="3" />
        <rect x="13" y="29" width="31" height="6" rx="3" />
      </g>
      <rect x="13" y="39.5" width="18" height="6" rx="3" fill="#5fd08f" />
      <path d="M48 15.5 L54.5 26.5 L41.5 26.5 Z" fill="#ff8a5b" stroke="#ff8a5b" strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  )
}

/** The mark, and the name beside it where there is room for it. */
export function Wordmark({ name = true, size = 22 }: { name?: boolean; size?: number }) {
  return (
    <a
      href={REPO_URL}
      target="_blank"
      rel="noopener noreferrer"
      title={REPO_NAME}
      data-testid="guest-wordmark"
      className="vp-press flex shrink-0 items-center gap-2 rounded-vp py-1 text-vp-base font-semibold tracking-tight text-ink"
    >
      {/* The tile is the dark theme's ground; the ring keeps it a tile there. */}
      <span className="flex rounded-md ring-1 ring-hairline-strong">
        <Logo size={size} />
      </span>
      {name && <span>vibepanel</span>}
    </a>
  )
}

/** "Shared with vibepanel · jiangmuran/vibepanel ↗", at the foot of a page. */
export function Credit({ className = '' }: { className?: string }) {
  return (
    <a
      href={REPO_URL}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="guest-credit"
      className={`group inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-vp-xs text-ink-3 transition-colors duration-200 ease-vp hover:bg-surface/70 hover:text-ink-2 ${className}`}
    >
      <Logo size={14} />
      <span>{t('collab.g.sharedWith')}</span>
      <span aria-hidden="true">·</span>
      <span className="font-mono leading-none">{REPO_NAME}</span>
      <ArrowUpRight size={11} aria-hidden="true" className="transition-transform duration-200 ease-vp group-hover:translate-x-px group-hover:-translate-y-px" />
    </a>
  )
}

const CYCLE: ThemeChoice[] = ['system', 'light', 'dark']
const ICON = { system: Monitor, light: Sun, dark: Moon } as const

/**
 * System, light, dark. The panel's own toggle also walks plugin themes, which
 * it learns from the panel's API; a guest has none.
 */
export function ThemeButton() {
  const [choice, setChoice] = useState<ThemeChoice>(() => {
    const c = loadTheme()
    return CYCLE.includes(c) ? c : 'system'
  })
  const Icon = ICON[choice as keyof typeof ICON] ?? Monitor
  return (
    <button
      type="button"
      data-testid="guest-theme"
      onClick={() => {
        const next = CYCLE[(CYCLE.indexOf(choice) + 1) % CYCLE.length]
        applyTheme(next)
        setChoice(next)
      }}
      title={t('app.themeIs', { mode: t(`theme.${choice as 'system' | 'light' | 'dark'}`) })}
      aria-label={t('app.themeIs', { mode: t(`theme.${choice as 'system' | 'light' | 'dark'}`) })}
      className="vp-control shrink-0 [@media(pointer:coarse)]:size-10"
    >
      <Icon size={15} />
    </button>
  )
}
