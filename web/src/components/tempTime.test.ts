import { afterEach, describe, expect, it } from 'vitest'

import { goesIn, keptSpan } from './tempTime'
import { setLang } from '../i18n'

afterEach(() => setLang('en'))

describe('how long an ended temporary session is kept', () => {
  it('says whole days as days', () => {
    expect(keptSpan(24)).toBe('a day')
    expect(keptSpan(168)).toBe('7 days')
    expect(keptSpan(1)).toBe('an hour')
    expect(keptSpan(6)).toBe('6 hours')
  })
})

describe('when an ended one goes', () => {
  const ended = 1_000_000
  const at = (secondsLater: number) => (ended + secondsLater) * 1000

  it('counts from when it ended', () => {
    expect(goesIn(ended, 24, at(0))).toBe('deleted in 24 hours')
    expect(goesIn(ended, 24, at(3600 + 1))).toBe('deleted in 23 hours')
    expect(goesIn(ended, 24, at(23 * 3600 + 20 * 60))).toBe('deleted in 40 min')
    expect(goesIn(ended, 24, at(24 * 3600 + 5))).toBe('deleted soon')
    expect(goesIn(ended, 168, at(0))).toBe('deleted in 7 days')
  })

  it('says nothing when they are kept until deleted', () => {
    expect(goesIn(ended, 0, at(0))).toBeNull()
  })

  it('reads in Chinese', () => {
    setLang('zh')
    expect(goesIn(ended, 24, at(0))).toBe('24 小时后删除')
  })
})
