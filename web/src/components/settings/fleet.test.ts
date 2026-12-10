import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { setLang } from '../../i18n'
import { FleetSection } from './FleetSection'

const draw = (fleet: Parameters<typeof FleetSection>[0]['fleet']) =>
  renderToStaticMarkup(createElement(FleetSection, { fleet }))

describe('what this machine gave the panel', () => {
  it('says the grants file could not be read, and why, in both languages', () => {
    const fleet = { instance: '', preset: '', lines: [], error: '/etc/vibepanel/instances/a.grants.json: unexpected end of JSON input' }
    setLang('en')
    const en = draw(fleet)
    expect(en).toContain('settings-fleet-error')
    expect(en).toContain('unexpected end of JSON input')
    expect(en).toContain('cannot be read')
    setLang('zh')
    expect(draw(fleet)).toContain('读不了')
  })

  it('draws two lines with the same kind and name', () => {
    setLang('en')
    const line = { kind: 'account', name: 'team', mode: 'use', en: 'one', zh: '一' }
    const out = draw({ instance: 'a', preset: 'team', lines: [line, { ...line, en: 'two' }] })
    expect(out).toContain('one')
    expect(out).toContain('two')
    expect(out).not.toContain('settings-fleet-error')
  })
})
