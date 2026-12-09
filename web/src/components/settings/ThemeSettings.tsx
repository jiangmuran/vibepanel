import { useRef } from 'react'
import { Palette } from 'lucide-react'

import { t, useLang } from '../../i18n'
import { usePluginThemes } from '../pluginThemes'
import { safeText } from '../text'
import { useSlidingMarker } from '../useSlidingMarker'
import type { ThemeChoice } from '../theme'
import { BUILT_IN_THEMES } from '../theme'
import { Section } from './parts'

// Each theme's ground and its accent, split on the diagonal: the accent is
// what tells the two apart at a glance (green light, coral dark), more than
// the ground does. Literals because the swatch has to show a theme that is
// not the one applied; styles.css holds the same values as tokens.
function swatchBg(c: 'system' | (typeof BUILT_IN_THEMES)[number]): string {
  if (c === 'light') return 'linear-gradient(135deg, #f5f5f1 50%, #12694b 50%)'
  if (c === 'dark') return 'linear-gradient(135deg, #131315 50%, #ff8a5b 50%)'
  return 'linear-gradient(135deg, #f5f5f1 50%, #131315 50%)'
}

/**
 * The theme, as a segmented control with a swatch for each.
 *
 * A section of its own, and in the same group as the screen and the keys:
 * it is kept in this browser, and it used to sit above the update button and
 * the tmux socket, among facts about the server it has nothing to do with.
 */
export function ThemeSettings({
  theme,
  onThemeChange,
}: {
  theme: ThemeChoice
  onThemeChange: (next: ThemeChoice) => void
}) {
  const lang = useLang()
  const pluginThemes = usePluginThemes()
  const builtIn = ['system', ...BUILT_IN_THEMES] as const
  const allChoices: ThemeChoice[] = [
    ...builtIn,
    ...pluginThemes.map((pt) => pt.attr as ThemeChoice),
  ]
  const themeRef = useRef<HTMLDivElement>(null)
  const marker = useSlidingMarker(themeRef, `${theme}:${lang}:${pluginThemes.length}`)
  return (
    <Section id="theme" title={t('set.theme')}>
      <div
        ref={themeRef}
        className="vp-segmented vp-scroll-x w-fit max-w-full"
        role="radiogroup"
        aria-label={t('app.theme')}
        data-testid="settings-theme-picker"
        data-marker={marker ? 'on' : 'off'}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
          const at = allChoices.indexOf(theme)
          if (at < 0) return
          e.preventDefault()
          const to = (at + (e.key === 'ArrowRight' ? 1 : -1) + allChoices.length) % allChoices.length
          const next = allChoices[to]
          onThemeChange(next)
          e.currentTarget.querySelector<HTMLElement>(`[data-testid="settings-theme-${next}"]`)?.focus()
        }}
      >
        {marker && (
          <span
            aria-hidden="true"
            className="vp-marker-2d"
            style={{
              width: marker.width,
              height: marker.height,
              transform: `translate3d(${marker.left}px, ${marker.top}px, 0)`,
            }}
          />
        )}
        {builtIn.map((c) => (
          <button
            key={c}
            type="button"
            role="radio"
            tabIndex={theme === c ? 0 : -1}
            aria-checked={theme === c}
            data-active={theme === c ? 'true' : 'false'}
            data-testid={`settings-theme-${c}`}
            onClick={() => onThemeChange(c)}
            className="vp-tab shrink-0 gap-1.5 px-2.5 text-vp-sm whitespace-nowrap"
          >
            <span
              aria-hidden="true"
              className="h-2.5 w-2.5 shrink-0 rounded-full border border-hairline-strong"
              style={{ background: swatchBg(c) }}
            />
            {t(`theme.${c}`)}
          </button>
        ))}
        {pluginThemes.map((pt) => {
          const choice = pt.attr as ThemeChoice
          const label = lang === 'zh' ? (pt.name['zh-CN'] ?? pt.name.en) : pt.name.en
          return (
            <button
              key={pt.attr}
              type="button"
              role="radio"
              tabIndex={theme === choice ? 0 : -1}
              aria-checked={theme === choice}
              data-active={theme === choice ? 'true' : 'false'}
              data-testid={`settings-theme-${pt.attr}`}
              onClick={() => onThemeChange(choice)}
              className="vp-tab shrink-0 gap-1.5 px-2.5 text-vp-sm whitespace-nowrap"
            >
              <Palette size={12} aria-hidden="true" className="shrink-0 text-ink-2" />
              {safeText(label)}
            </button>
          )
        })}
      </div>
    </Section>
  )
}
