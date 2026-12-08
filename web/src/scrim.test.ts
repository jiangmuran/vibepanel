import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The dimmer behind dialogs is the theme's, never a component's.
 *
 * It was bg-black/30..50 in eighteen components, which no theme block could
 * reach, and in the light theme that put a grey-black wash over the whole
 * panel every time a dialog opened. A new dialog copied from an old one would
 * bring the literal straight back, so the literal is what this refuses.
 */
const root = new URL('.', import.meta.url).pathname

function sources(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...sources(p))
    else if (/\.(tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p)
  }
  return out
}

describe('scrims', () => {
  it('no component paints a black wash of its own', () => {
    const hits: string[] = []
    for (const file of sources(root)) {
      if (file.endsWith('styles.css')) continue
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          // bg-black/40, bg-black, bg-[rgb(0_0_0/0.4)], bg-neutral-950/50:
          // every way Tailwind spells a black fill.
          if (/\bbg-(black|neutral-9\d\d|zinc-9\d\d|gray-9\d\d|stone-9\d\d)\b|bg-\[rgba?\(0[_,\s]+0[_,\s]+0\b/.test(line)) {
            hits.push(`${relative(root, file)}:${i + 1}: ${line.trim()}`)
          }
        })
    }
    expect(hits, 'use vp-scrim (or vp-scrim-media for a media viewer); styles.css says why').toEqual([])
  })

  it('every theme block says what its scrim is', () => {
    const css = readFileSync(join(root, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const block = (from: number) => {
      const open = css.indexOf('{', from)
      let depth = 0
      for (let i = open; i < css.length; i++) {
        if (css[i] === '{') depth++
        else if (css[i] === '}' && --depth === 0) return css.slice(open + 1, i)
      }
      return ''
    }
    for (const at of [
      css.search(/(^|\n):root\s*\{/),
      css.indexOf('@media (prefers-color-scheme: dark)'),
      css.indexOf(":root[data-theme='dark']"),
    ]) {
      expect(at).toBeGreaterThanOrEqual(0)
      expect(block(at)).toMatch(/--vp-scrim:\s*rgb\(/)
    }
  })

  it('blurs on a layer of its own, never on the scrim element', () => {
    // backdrop-filter makes an element the containing block of all it holds,
    // and the file viewer inside it lost its long-file rows and its sideways
    // scroll. styles.css, at .vp-scrim::before, says the rest.
    const css = readFileSync(join(root, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const rules = [...css.matchAll(/([^{}]*)\{([^{}]*)\}/g)]
    const onTheElement = rules.filter(([, sel, body]) =>
      /backdrop-filter\s*:\s*(?!none)/.test(body) &&
      sel.split(',').some((x) => /\.vp-scrim(?![\w-])(?!::)/.test(x.trim())))
    expect(onTheElement.map(([, sel]) => sel.trim())).toEqual([])
    expect(css).toMatch(/\.vp-scrim::before\s*\{[^}]*backdrop-filter/)
  })
})
