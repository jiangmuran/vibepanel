import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { BUILT_IN_THEMES, LEGACY_THEMES, STORAGE_KEY, loadTheme } from './components/theme'

/**
 * The theme is written to the DOM in two places and they have to agree.
 *
 * `index.html` sets `data-theme` from localStorage before first paint, because
 * reading it in React instead shows a frame of the wrong palette on every load.
 * `theme.ts` owns the key and the values.
 *
 * If the key drifts, the visible result is not a flash — it is the theme choice
 * silently not working. The inline script finds nothing, and nothing else
 * applies a stored choice: `applyTheme` runs only from the toggle's handler. So
 * the session follows the system preference while the toggle shows whatever was
 * chosen.
 */
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')

describe('the pre-paint theme script', () => {
  it('reads the key theme.ts writes', () => {
    expect(
      html.includes(`'${STORAGE_KEY}'`) || html.includes(`"${STORAGE_KEY}"`),
      `index.html does not mention ${STORAGE_KEY}; the stored theme would be ignored on load`,
    ).toBe(true)
  })

  it('honours only the values theme.ts can store', () => {
    // 'system' deliberately sets no attribute — the CSS treats its absence as
    // "follow prefers-color-scheme" — so the script must not write it. A
    // plugin theme's `ext-<id>` is the third form, and the shape the script
    // tests is the one theme.ts's isPluginTheme accepts.
    // Every built-in, compared for by name. A theme theme.ts can store and
    // this script does not name is chosen, remembered, and gone on reload.
    const script = html.slice(html.indexOf('localStorage.getItem'), html.indexOf('</script>', html.indexOf('localStorage.getItem')))
    for (const name of BUILT_IN_THEMES) {
      expect(script, `the pre-paint script never applies '${name}'`).toContain(`t === '${name}'`)
    }
    expect(html).toMatch(/\^ext-\[a-z0-9-\]\+\$/)
    expect(html).not.toMatch(/dataset\.theme\s*=\s*['"]system['"]/)
  })

  it('links the plugin theme stylesheet before the app script', () => {
    // A chosen plugin theme has to be in the document before first paint for
    // the reason the pre-paint script is inline: otherwise the first frame is
    // the base palette and the second is the plugin's.
    const link = html.indexOf('href="/plugin-themes.css"')
    const module = html.indexOf('src/main.tsx')
    expect(link).toBeGreaterThan(-1)
    expect(link).toBeLessThan(module)
  })

  it('runs before the app script', () => {
    // Below the module tag it would paint once in the wrong palette first,
    // which is the entire reason it is inline rather than imported.
    const inline = html.indexOf('localStorage.getItem')
    const module = html.indexOf('src/main.tsx')
    expect(inline).toBeGreaterThan(-1)
    expect(module).toBeGreaterThan(-1)
    expect(inline).toBeLessThan(module)
  })

  it('cannot throw where storage is unavailable', () => {
    // Private mode makes localStorage.getItem throw in some browsers, and an
    // exception here happens before anything has rendered: the page would be
    // blank rather than merely the wrong colour.
    const script = html.slice(html.indexOf('<script>'), html.indexOf('</script>'))
    expect(script).toMatch(/try\s*\{/)
    expect(script).toMatch(/catch/)
  })
})

describe('a theme that was retired', () => {
  it('is mapped by the pre-paint script onto the one that replaced it', () => {
    const script = html.slice(html.indexOf('localStorage.getItem'), html.indexOf('</script>', html.indexOf('localStorage.getItem')))
    for (const [old, now] of Object.entries(LEGACY_THEMES)) {
      expect(script, `a stored '${old}' would fall back to the system theme on load`).toContain(`if (t === '${old}') t = '${now}'`)
    }
  })

  it('is read back as its replacement, and stored as that', () => {
    const store = new Map<string, string>()
    const ls = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    }
    const prev = globalThis.localStorage
    Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
    try {
      for (const [old, now] of Object.entries(LEGACY_THEMES)) {
        store.set(STORAGE_KEY, old)
        expect(loadTheme()).toBe(now)
        expect(store.get(STORAGE_KEY)).toBe(now)
      }
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { value: prev, configurable: true })
    }
  })
})
