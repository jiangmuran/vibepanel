import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * WCAG contrast of the text tokens, computed from the values in styles.css.
 *
 * The tertiary ink was 2.85-3.0:1 on the light surfaces while carrying about
 * 180 pieces of information text, and the comment beside it said 3.0 as though
 * that were a pass. A number in a comment is not a guard; this reads the real
 * declarations, in every block that declares them, so a token cannot slide
 * without a red test.
 */
const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

type RGB = [number, number, number]

function parse(value: string): { rgb: RGB; a: number } {
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim())
  if (hex) {
    const n = parseInt(hex[1], 16)
    return { rgb: [(n >> 16) & 255, (n >> 8) & 255, n & 255], a: 1 }
  }
  const fn = /^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)(?:\s*\/\s*([\d.]+))?\s*\)$/.exec(value.trim())
  if (!fn) throw new Error(`cannot read colour ${value}`)
  return { rgb: [+fn[1], +fn[2], +fn[3]], a: fn[4] === undefined ? 1 : +fn[4] }
}

function lum([r, g, b]: RGB): number {
  const ch = (c: number) => {
    const v = c / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b)
}

function over(fg: { rgb: RGB; a: number }, bg: RGB): RGB {
  return [0, 1, 2].map((i) => fg.rgb[i] * fg.a + bg[i] * (1 - fg.a)) as RGB
}

function ratio(a: RGB, b: RGB): number {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

/** Body of the block opened by the first `{` at or after `from`. */
function body(from: number): string {
  const open = css.indexOf('{', from)
  let depth = 0
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++
    else if (css[i] === '}' && --depth === 0) return css.slice(open + 1, i)
  }
  return ''
}

const base = body(css.search(/(^|\n):root\s*\{/))
const mediaAt = css.indexOf('@media (prefers-color-scheme: dark)')
const media = body(mediaAt)
const forced = body(css.indexOf(":root[data-theme='dark']"))

// The dark theme exists twice: the media query (system) and the explicit
// attribute. The light theme is the bare :root.
const themes: Record<string, string> = {
  light: base,
  'dark (prefers-color-scheme)': media,
  "dark ([data-theme='dark'])": forced,
}

function token(block: string, name: string): { rgb: RGB; a: number } {
  const m = new RegExp(`${name}:\\s*([^;]+);`).exec(block)
  if (!m) throw new Error(`${name} is not declared`)
  return parse(m[1])
}

describe('text contrast', () => {
  for (const [label, block] of Object.entries(themes)) {
    describe(label, () => {
      const surfaces = ['--vp-bg', '--vp-surface', '--vp-surface-2'].map((n) => [n, token(block, n).rgb] as const)

      it('declares the tokens', () => {
        expect(block.length, `no block found for ${label}`).toBeGreaterThan(100)
      })

      it('--vp-live-ink on --vp-live, the name at a guest\'s cursor, is at least 4.5:1', () => {
        expect(ratio(token(block, '--vp-live-ink').rgb, token(block, '--vp-live').rgb)).toBeGreaterThanOrEqual(4.5)
      })

      for (const ink of ['--vp-ink', '--vp-ink-2', '--vp-ink-3']) {
        for (const [name, bg] of surfaces) {
          it(`${ink} on ${name} is at least 4.5:1`, () => {
            const fg = over(token(block, ink), bg)
            expect(ratio(fg, bg)).toBeGreaterThanOrEqual(4.5)
          })
        }
      }

      it('keeps the ink steps in order', () => {
        const bg = surfaces[1][1]
        const r = (n: string) => ratio(over(token(block, n), bg), bg)
        expect(r('--vp-ink-2')).toBeGreaterThan(r('--vp-ink-3'))
        expect(r('--vp-ink')).toBeGreaterThan(r('--vp-ink-2'))
      })

      // The phone's keys carry their labels on a cap of their own, and ^C is
      // the danger ink on it; pressed, for the moment the finger is down.
      for (const cap of ['--ui-key-bg', '--ui-key-press']) {
        for (const ink of ['--vp-ink', '--vp-danger-ink']) {
          it(`${ink} on ${cap} is at least 4.5:1`, () => {
            const bg = token(block, cap).rgb
            expect(ratio(over(token(block, ink), bg), bg)).toBeGreaterThanOrEqual(4.5)
          })
        }
      }

      // The selected session row is the pill's tint over the window's ground,
      // and its name is ink.
      it('--vp-ink on the selection pill is at least 4.5:1', () => {
        const ground = token(block, '--vp-bg').rgb
        const pill = over(token(block, '--depth-selected'), ground)
        for (const ink of ['--vp-ink', '--vp-ink-2', '--vp-ink-3']) {
          expect(ratio(over(token(block, ink), pill), pill), ink).toBeGreaterThanOrEqual(4.5)
        }
      })

      it('the danger button\'s label on its fill is at least 4.5:1', () => {
        const bg = token(block, '--ui-danger-fill').rgb
        expect(ratio(over(token(block, '--ui-danger-fill-ink'), bg), bg)).toBeGreaterThanOrEqual(4.5)
      })

      for (const [name, bg] of surfaces) {
        it(`--vp-accent as text on ${name} is at least 4.5:1`, () => {
          expect(ratio(token(block, '--vp-accent').rgb, bg)).toBeGreaterThanOrEqual(4.5)
        })
      }

      // Code in the file viewer, one colour per kind of token. Read where the
      // viewer's text sits (--vp-surface) and on the other two, because a
      // fenced block in a document sits on --vp-surface-2.
      const toks = [...block.matchAll(/(--vp-tok-[a-z]+):/g)].map((m) => m[1])
      it('declares the code tokens', () => {
        expect(toks.length).toBeGreaterThanOrEqual(13)
      })
      for (const tok of toks) {
        for (const [name, bg] of surfaces) {
          it(`${tok} on ${name} is at least 4.5:1`, () => {
            expect(ratio(over(token(block, tok), bg), bg)).toBeGreaterThanOrEqual(4.5)
          })
        }
      }

      // The current find match is the ink on a tint over the surface.
      it('--vp-ink on the current find match is at least 4.5:1', () => {
        const bg = over(token(block, '--vp-find-current'), token(block, '--vp-surface').rgb)
        expect(ratio(over(token(block, '--vp-ink'), bg), bg)).toBeGreaterThanOrEqual(4.5)
      })

      it('--vp-accent-ink on --vp-accent is at least 4.5:1', () => {
        expect(ratio(token(block, '--vp-accent-ink').rgb, token(block, '--vp-accent').rgb)).toBeGreaterThanOrEqual(4.5)
      })

      it('--ui-accent-fill-ink on --ui-accent-fill is at least 4.5:1', () => {
        expect(ratio(token(block, '--ui-accent-fill-ink').rgb, token(block, '--ui-accent-fill').rgb)).toBeGreaterThanOrEqual(4.5)
      })

      it('checkbox, radio and switch marks contrast in every state', () => {
        // Checked checkbox and radio marks sit on --ui-switch-on.
        expect(ratio(token(block, '--ui-accent-fill-ink').rgb, token(block, '--ui-switch-on').rgb)).toBeGreaterThanOrEqual(6.5)
        // Checked switch checkmark (--ui-switch-on) sits on --ui-switch-thumb.
        expect(ratio(token(block, '--ui-switch-on').rgb, token(block, '--ui-switch-thumb').rgb)).toBeGreaterThanOrEqual(6.5)
        // Unchecked switch thumb (--vp-ink-2) sits on --vp-surface-2.
        expect(ratio(token(block, '--vp-ink-2').rgb, token(block, '--vp-surface-2').rgb)).toBeGreaterThanOrEqual(3.0)
      })

      for (const [name, bg] of surfaces) {
        it(`--ui-warn-ink on ${name} is at least 4.5:1`, () => {
          expect(ratio(token(block, '--ui-warn-ink').rgb, bg)).toBeGreaterThanOrEqual(4.5)
        })
        it(`--ui-done-ink on ${name} is at least 4.5:1`, () => {
          expect(ratio(token(block, '--ui-done-ink').rgb, bg)).toBeGreaterThanOrEqual(4.5)
        })
        // The live pill is --vp-live text on 13% of itself over the ground
        // (styles.css .vp-live-pill), at 11px: body-text contrast.
        it(`--vp-live on ${name}, plain and on its pill, is at least 4.5:1`, () => {
          const live = token(block, '--vp-live').rgb
          const tint = live.map((c, i) => c * 0.13 + bg[i] * 0.87) as typeof live
          expect(ratio(live, bg)).toBeGreaterThanOrEqual(4.5)
          expect(ratio(live, tint)).toBeGreaterThanOrEqual(4.5)
        })
        it(`--vp-danger-ink on ${name} is at least 4.5:1`, () => {
          expect(ratio(token(block, '--vp-danger-ink').rgb, bg)).toBeGreaterThanOrEqual(4.5)
        })
        it(`--vp-state-waiting on ${name} is at least 4.5:1`, () => {
          expect(ratio(token(block, '--vp-state-waiting').rgb, bg)).toBeGreaterThanOrEqual(4.5)
        })
        it(`--vp-state-crashed on ${name} is at least 4.5:1`, () => {
          expect(ratio(token(block, '--vp-state-crashed').rgb, bg)).toBeGreaterThanOrEqual(4.5)
        })
        it(`--vp-state-dead on ${name} is at least 3.0:1`, () => {
          const fg = over(token(block, '--vp-state-dead'), bg)
          expect(ratio(fg, bg)).toBeGreaterThanOrEqual(3.0)
        })
      }

      it('armed ConfirmPress countdown text clears 4.5:1 over its 12% wash', () => {
        const crashed = token(block, '--vp-state-crashed').rgb
        const wash = over({ rgb: crashed, a: 0.12 }, token(block, '--vp-surface').rgb)
        expect(ratio(crashed, wash)).toBeGreaterThanOrEqual(4.5)
      })

      for (const [name, bg] of surfaces) {
        it(`sharing Chip accent and warn tones clear 4.5:1 over ${name}`, () => {
          const accent = token(block, '--vp-accent').rgb
          expect(ratio(accent, over({ rgb: accent, a: 0.14 }, bg))).toBeGreaterThanOrEqual(4.5)
          const waiting = token(block, '--vp-state-waiting').rgb
          expect(ratio(waiting, over({ rgb: waiting, a: 0.12 }, bg))).toBeGreaterThanOrEqual(4.5)
        })
      }

      it('--ui-badge-ink on --vp-state-waiting is at least 4.5:1', () => {
        expect(ratio(token(block, '--ui-badge-ink').rgb, token(block, '--vp-state-waiting').rgb)).toBeGreaterThanOrEqual(4.5)
      })

      for (const mon of ['--mon-ok', '--mon-warn', '--mon-crit', '--mon-s1', '--mon-s2', '--mon-s3', '--mon-cache']) {
        it(`${mon} graphical mark on --vp-surface is at least 3:1`, () => {
          expect(ratio(token(block, mon).rgb, token(block, '--vp-surface').rgb)).toBeGreaterThanOrEqual(3.0)
        })
      }
    })
  }
})

// A program's own RGB is not in any palette above, so the terminal's floor is
// what keeps it legible: an agent left on its dark theme prints secondary text
// in #999-ish greys, 2.8:1 on the light terminal. The floor is a number, not a
// colour, so it is read here rather than through token().
describe('terminal contrast floor', () => {
  const floor = (block: string) => {
    const m = /--vp-term-min-contrast:\s*([\d.]+);/.exec(block)
    if (!m) throw new Error('--vp-term-min-contrast is not declared')
    return +m[1]
  }
  it('light lifts a program’s pale text to at least 4.5:1', () => {
    expect(floor(base)).toBeGreaterThanOrEqual(4.5)
  })
  for (const [label, block] of Object.entries(themes)) {
    it(`${label}: a #999 grey on the terminal reads once lifted, or already does`, () => {
      const bg = token(block, '--vp-terminal-bg').rgb
      const grey: RGB = [153, 153, 153]
      expect(Math.max(ratio(grey, bg), floor(block))).toBeGreaterThanOrEqual(4.5)
    })
  }
})
