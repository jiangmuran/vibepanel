import { useState } from 'react'

import { t } from '../../i18n'
import type { Key } from '../../i18n'
import {
  SCREEN_IDLE_MINUTES,
  currentScreenPreference,
  setScreenPreference,
  useScreenStatus,
} from '../../wakeLock'
import type { ScreenPreference, ScreenStatus } from '../../wakeLock'
import { Choices, Section } from './parts'

const STATUS_TEXT: Record<ScreenStatus, Key> = {
  off: 'screen.isOff',
  insecure: 'screen.isInsecure',
  unsupported: 'screen.isUnsupported',
  requesting: 'screen.isRequesting',
  held: 'screen.isHeld',
  hidden: 'screen.isHidden',
  idle: 'screen.isIdle',
  refused: 'screen.isRefused',
}

/** The statuses that mean the choice above cannot do what it says. */
const CANNOT: ScreenStatus[] = ['insecure', 'unsupported', 'refused']

/**
 * Whether this device's screen stays on while the panel is open.
 *
 * One list, in the words it was asked for in (「不息屏」「15 分钟后休眠」
 * 「跟随系统设置」), rather than a mode and then a number: there are five
 * answers and all of them fit on a line.
 *
 * The status line is what the keeper reports, not what was chosen: a phone
 * on plain http has no wake lock at all, and a choice that reads "always on"
 * over a screen that goes dark is the failure this line is for.
 */
export function ScreenSettings() {
  const status = useScreenStatus()
  const [pref, setPref] = useState<ScreenPreference>(currentScreenPreference)
  const options: { value: ScreenPreference; label: string }[] = [
    { value: 'always', label: t('screen.always') },
    ...SCREEN_IDLE_MINUTES.map((n) => ({ value: n, label: t('screen.after', { n }) })),
    { value: 'system', label: t('screen.system') },
  ]
  return (
    <Section id="screen" title={t('screen.title')}>
      <Choices
        name="screen"
        legend={t('screen.title')}
        testid="screen-mode"
        value={pref}
        options={options}
        onChange={(next) => {
          setScreenPreference(next)
          setPref(next)
        }}
      />
      {typeof pref === 'number' && <p className="mt-2 text-vp-sm text-ink-2">{t('screen.what')}</p>}
      <p
        data-testid="screen-status"
        data-status={status}
        className={`mt-2 text-vp-sm ${CANNOT.includes(status) ? 'text-warn-ink' : 'text-ink-2'}`}
      >
        {t(STATUS_TEXT[status])}
      </p>
    </Section>
  )
}
