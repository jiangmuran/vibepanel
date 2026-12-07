import { useState } from 'react'

import { t } from '../../i18n'
import { localEchoOn, setLocalEcho } from '../localEchoLayer'
import { Choices, Section } from './parts'

/**
 * Local echo, for when the characters it draws ahead of the server are wrong.
 *
 * No reload, unlike the renderer next to it: the terminal reads the switch on
 * every keystroke, so the next key typed is drawn the new way.
 */
export function LocalEchoSettings() {
  const [on, setOn] = useState(localEchoOn)
  return (
    <Section id="localEcho" title={t('echo.title')}>
      <p className="mb-2 text-vp-sm text-ink-2">{t('echo.what')}</p>
      <div data-testid="local-echo-choice">
        <Choices
          name="local-echo"
          legend={t('echo.title')}
          testid="local-echo"
          value={on ? 'on' : 'off'}
          options={[
            { value: 'on', label: t('echo.on') },
            { value: 'off', label: t('echo.off') },
          ]}
          onChange={(v) => {
            setLocalEcho(v === 'on')
            setOn(v === 'on')
          }}
        />
      </div>
      <p className="mt-2 text-vp-sm text-ink-2">{t('echo.when')}</p>
    </Section>
  )
}
