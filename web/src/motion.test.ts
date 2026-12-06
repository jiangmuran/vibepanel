import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * The spring curves in styles.css are numbers nobody can check by eye, and
 * an edited one still parses: a typo in the twentieth stop is a dialog that
 * jerks, found by somebody watching it. So each is derived here from the two
 * parameters its comment names, the way SwiftUI's spring(response,
 * dampingFraction) moves, and compared stop for stop.
 */
function spring(response: number, damping: number, stops = 36): string {
  const w0 = (2 * Math.PI) / response
  const x = (t: number) => {
    if (damping >= 1) return 1 - (1 + w0 * t) * Math.exp(-w0 * t)
    const wd = w0 * Math.sqrt(1 - damping * damping)
    return 1 - Math.exp(-damping * w0 * t) * (Math.cos(wd * t) + ((damping * w0) / wd) * Math.sin(wd * t))
  }
  // The time it takes to stay within 0.1% of rest, rounded up to 10ms.
  let settle = 0
  for (let t = 0; t < 3; t += 0.001) if (Math.abs(x(t) - 1) > 0.001) settle = t
  settle = Math.ceil(settle * 100) / 100
  const pts: number[] = []
  for (let i = 0; i <= stops; i++) pts.push(i === stops ? 1 : Number(x((settle * i) / stops).toFixed(4)))
  return `linear(${pts.join(', ')})`
}

const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')
const token = (name: string) => {
  const m = new RegExp(`${name}:\\s*([^;]+);`).exec(css)
  if (!m) throw new Error(`${name} is not declared`)
  return m[1].trim()
}

describe('the spring curves', () => {
  for (const [name, response, damping] of [
    ['--motion-snappy', 0.3, 1],
    ['--motion-smooth', 0.42, 1],
    ['--motion-bouncy', 0.42, 0.8],
  ] as const) {
    it(`${name} is spring(${response}, ${damping})`, () => {
      expect(token(name)).toBe(spring(response, damping))
    })
  }

  it('lets only the bouncy one pass its end', () => {
    const over = (name: string) => Math.max(...token(name).slice(7, -1).split(',').map(Number))
    expect(over('--motion-snappy')).toBe(1)
    expect(over('--motion-smooth')).toBe(1)
    expect(over('--motion-bouncy')).toBeGreaterThan(1.01)
    expect(over('--motion-bouncy')).toBeLessThan(1.02)
  })
})

describe('leaving', () => {
  // Presence waits for animations whose names end in -out. One that does not
  // is an exit Presence never sees: the subtree is removed mid-animation.
  it('names every exit animation -out', () => {
    const rules = [...css.matchAll(/\[data-vp-leaving\][^{;}]*\{([^}]*)\}/g)].map((m) => m[1])
    expect(rules.length).toBeGreaterThan(3)
    for (const body of rules) {
      const names = [...body.matchAll(/animation:\s*([\w-]+)/g)].map((m) => m[1])
      expect(names.length).toBeGreaterThan(0)
      for (const n of names) expect(n).toMatch(/-out$/)
    }
  })

  it('takes less time than Presence waits for it', async () => {
    const { EXIT_CAP_MS } = await import('./components/Presence')
    const rules = [...css.matchAll(/\[data-vp-leaving\][^{;}]*\{([^}]*)\}/g)].map((m) => m[1])
    for (const body of rules) {
      for (const m of body.matchAll(/(\d+)ms/g)) expect(Number(m[1])).toBeLessThan(EXIT_CAP_MS)
    }
  })
})
