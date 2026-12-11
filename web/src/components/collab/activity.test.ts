import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cardLine, presenceOf, resetActivity, takeKeys } from './activity'
import type { Seat } from './store'

const keys = (text: string, sessionId = 's1') => takeKeys({ kind: 'keys', sessionId, label: 'Ana', text })

describe('a guest line from keys', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetActivity()
  })
  afterEach(() => vi.useRealTimers())

  it('builds the line across bursts, as the keys edit it', () => {
    keys('f\ni\nx')
    keys('␣\nt\nh\ne\n⌫\n⌫\no')
    expect(cardLine()?.text).toBe('fix to')
    expect(cardLine()?.sent).toBe(false)
  })

  it('says a line was sent on Enter, and starts the next one after it', () => {
    keys('l\ns\n⏎')
    expect(cardLine()).toMatchObject({ text: 'ls', sent: true })
    keys('p')
    expect(cardLine()).toMatchObject({ text: 'p', sent: false })
  })

  it('names a Stop, a Ctrl-C and an Escape, and moves draw nothing', () => {
    keys('a\n↑\n←\n⇥')
    expect(cardLine()?.text).toBe('a')
    keys('^C')
    expect(cardLine()?.action).toBe('interrupt')
    keys('Stop')
    expect(cardLine()?.action).toBe('stop')
    keys('Esc')
    expect(cardLine()?.action).toBe('escape')
    keys('b')
    expect(cardLine()?.action).toBeNull()
  })

  it('ignores what is not a key: other kinds, empty and long tokens', () => {
    takeKeys({ kind: 'typing', sessionId: 's1', label: 'Ana', text: 'x' })
    keys('')
    keys('notakeylabel')
    expect(cardLine()).toBeNull()
  })

  it('takes the card down after the keys stop, sooner after a Stop', () => {
    keys('a')
    vi.advanceTimersByTime(3500)
    expect(cardLine()).not.toBeNull()
    vi.advanceTimersByTime(600)
    expect(cardLine()).toBeNull()
    keys('Stop')
    vi.advanceTimersByTime(3100)
    expect(cardLine()).toBeNull()
  })
})

describe('presenceOf', () => {
  const now = 1000
  const seat = (over: Partial<Seat>): Seat => ({
    id: 'x', sessionId: 's1', level: 'view', label: '', hasCode: false, device: '', onlyOnline: false,
    claimBy: 0, expiresAt: now + 60, createdAt: 0, claimedAt: 0, lastSeenAt: 0, here: false, asking: false, driving: false,
    ...over,
  })

  it('is nobody without a live seat', () => {
    expect(presenceOf([], now)).toBeNull()
    expect(presenceOf([seat({ expiresAt: now - 1, here: true })], now)).toBeNull()
  })

  it('ranks control, then keys, then watching, then an invite nobody has open', () => {
    expect(presenceOf([seat({})], now)).toEqual({ mode: 'invited', n: 0 })
    expect(presenceOf([seat({ here: true })], now)).toEqual({ mode: 'watch', n: 1 })
    expect(presenceOf([seat({ here: true }), seat({ level: 'propose', here: true })], now)).toEqual({ mode: 'watch', n: 2 })
    expect(presenceOf([seat({ here: true }), seat({ level: 'keys', here: true })], now)).toEqual({ mode: 'type', n: 2 })
    expect(presenceOf([seat({ level: 'drive', here: true, driving: true, label: 'Ana' }), seat({ here: true })], now)).toEqual({ mode: 'control', name: 'Ana', n: 2 })
  })

  it('does not count a drive seat that is not here as typing', () => {
    expect(presenceOf([seat({ level: 'drive' }), seat({ here: true })], now)).toEqual({ mode: 'watch', n: 1 })
  })
})
