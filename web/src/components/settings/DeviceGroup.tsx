import { t } from '../../i18n'
import type { ThemeChoice } from '../theme'
import { KeyboardSettings } from './KeyboardSettings'
import { LocalEchoSettings } from './LocalEchoSettings'
import { Fold } from './parts'
import { RendererSettings } from './RendererSettings'
import { ScreenSettings } from './ScreenSettings'
import { ThemeSettings } from './ThemeSettings'
import { TourAgain } from './TourAgain'

/**
 * What this browser on this device does: how it looks, whether its screen
 * stays on, what its keys mean, how its terminal draws.
 *
 * Every one of these is kept in localStorage or decided per browser, and they
 * were the bottom half of "This panel", under the tmux socket and the restart
 * button — so somebody looking for the theme read past the server's listening
 * address to find it.
 *
 * The renderer and local echo are folded: each is a way out of a terminal
 * that draws wrong, touched once if ever.
 */
export function DeviceGroup({
  theme,
  onThemeChange,
}: {
  theme?: ThemeChoice
  onThemeChange?: (next: ThemeChoice) => void
}) {
  return (
    <>
      {theme !== undefined && onThemeChange && <ThemeSettings theme={theme} onThemeChange={onThemeChange} />}
      <ScreenSettings />
      <KeyboardSettings />
      <Fold id="terminal" title={t('set.foldTerminal')} sections={['renderer', 'localEcho']}>
        <RendererSettings />
        <LocalEchoSettings />
      </Fold>
      <TourAgain />
    </>
  )
}
