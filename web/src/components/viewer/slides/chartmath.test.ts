import { describe, expect, it } from 'vitest'

import { niceScale } from './chartmath'

describe('niceScale', () => {
  it('covers the range in steps of one, two, two and a half or five', () => {
    expect(niceScale(0, 170)).toEqual({ min: 0, max: 200, step: 50 })
    expect(niceScale(-12, 38)).toEqual({ min: -20, max: 40, step: 10 })
    const s = niceScale(0, 0.83)
    expect(s.min).toBe(0)
    expect(s.max).toBeGreaterThanOrEqual(0.83)
  })

  it('answers something drawable for nothing, a flat line and nonsense', () => {
    expect(niceScale(0, 0)).toEqual({ min: 0, max: 1, step: 0.2 })
    expect(niceScale(5, 5).max).toBeGreaterThanOrEqual(5)
    expect(niceScale(NaN, 3)).toEqual({ min: 0, max: 1, step: 0.2 })
  })
})
