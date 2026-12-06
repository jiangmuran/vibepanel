import { describe, expect, it } from 'vitest'

import { rubber, shouldDismiss } from './swipe'

describe('shouldDismiss', () => {
  const size = 700

  it('keeps a sheet that was barely moved and let go still', () => {
    expect(shouldDismiss(40, 0, size)).toBe(false)
  })

  it('closes one dragged slowly past half way', () => {
    expect(shouldDismiss(360, 0, size)).toBe(true)
  })

  it('closes on a short, fast flick', () => {
    // 30px moved, let go at 0.8px/ms: it would have come to rest ~430px down.
    expect(shouldDismiss(30, 0.8, size)).toBe(true)
  })

  it('keeps one dragged far and let go moving back up', () => {
    expect(shouldDismiss(380, -0.5, size)).toBe(false)
  })

  it('never closes from the wrong side', () => {
    expect(shouldDismiss(-20, 3, size)).toBe(false)
    expect(shouldDismiss(0, 3, size)).toBe(false)
  })
})

describe('rubber', () => {
  it('gives less with every pixel and never reaches its limit', () => {
    const xs = [0, 10, 40, 100, 300, 2000]
    let slope = Infinity
    for (let i = 1; i < xs.length; i++) {
      const r = rubber(xs[i])
      expect(r).toBeGreaterThan(rubber(xs[i - 1]))
      expect(r).toBeLessThan(xs[i])
      const s = (r - rubber(xs[i - 1])) / (xs[i] - xs[i - 1])
      expect(s).toBeLessThan(slope)
      slope = s
    }
    expect(rubber(1e6)).toBeLessThan(80)
  })
})
