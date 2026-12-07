import { describe, expect, it } from 'vitest'

import { stepSlide } from './step'

const deck = { slides: [false, true, true, false, true].map((hidden) => ({ hidden })) } as unknown as Parameters<typeof stepSlide>[0]

describe('stepSlide', () => {
  it('walks every slide while browsing', () => {
    expect(stepSlide(deck, 0, 1, false)).toBe(1)
    expect(stepSlide(deck, 1, -1, false)).toBe(0)
  })

  it('skips the hidden ones while presenting, and stays at either end', () => {
    expect(stepSlide(deck, 0, 1, true)).toBe(3)
    expect(stepSlide(deck, 3, -1, true)).toBe(0)
    // Only hidden slides after the last shown one: nowhere to go.
    expect(stepSlide(deck, 3, 1, true)).toBe(3)
    expect(stepSlide(deck, 0, -1, true)).toBe(0)
  })
})
