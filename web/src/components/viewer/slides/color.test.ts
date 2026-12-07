import { describe, expect, it } from 'vitest'

import { css, resolveColor, type Palette } from './color'
import type { XNode } from './xml'

const node = (name: string, attrs: Record<string, string> = {}, children: XNode[] = []): XNode => ({ name, attrs, children, text: '' })
const pal: Palette = {
  scheme: { dk1: '000000', lt1: 'FFFFFF', dk2: '12694B', lt2: 'EEEEEE', accent1: '4472C4', accent2: 'ED7D31' },
  map: { bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2' },
}

describe('resolveColor', () => {
  it('reads the colour kinds', () => {
    expect(css(resolveColor(node('srgbClr', { val: '12694B' }), pal))).toBe('rgb(18 105 75)')
    expect(css(resolveColor(node('schemeClr', { val: 'accent1' }), pal))).toBe('rgb(68 114 196)')
    expect(css(resolveColor(node('sysClr', { val: 'windowText', lastClr: '111111' }), pal))).toBe('rgb(17 17 17)')
    expect(css(resolveColor(node('prstClr', { val: 'red' }), pal))).toBe('rgb(255 0 0)')
    expect(resolveColor(node('srgbClr', { val: 'nothex' }), pal)).toBeNull()
  })

  it('maps the four aliases through the master', () => {
    expect(css(resolveColor(node('schemeClr', { val: 'tx2' }), pal))).toBe('rgb(18 105 75)')
    // A slide that maps text to the light colour, as a dark layout does.
    const dark = { ...pal, map: { ...pal.map, tx1: 'lt1', bg1: 'dk1' } }
    expect(css(resolveColor(node('schemeClr', { val: 'tx1' }), dark))).toBe('rgb(255 255 255)')
  })

  it('applies the modifiers a theme-coloured deck is made of', () => {
    const mod = (name: string, val: string) => node(name, { val })
    // lumMod 50%: half the lightness.
    expect(css(resolveColor(node('srgbClr', { val: 'FFFFFF' }, [mod('lumMod', '50000')]), pal))).toBe('rgb(128 128 128)')
    // lumMod + lumOff: PowerPoint's "lighter 40%".
    expect(css(resolveColor(node('srgbClr', { val: '000000' }, [mod('lumMod', '60000'), mod('lumOff', '40000')]), pal))).toBe('rgb(102 102 102)')
    expect(css(resolveColor(node('srgbClr', { val: 'FF0000' }, [mod('alpha', '50000')]), pal))).toBe('rgb(255 0 0 / 0.5)')
    // tint toward white, shade toward black.
    const tinted = resolveColor(node('srgbClr', { val: '000000' }, [mod('tint', '50000')]), pal)!
    expect(tinted.r).toBeGreaterThan(100)
    const shaded = resolveColor(node('srgbClr', { val: 'FFFFFF' }, [mod('shade', '50000')]), pal)!
    expect(shaded.r).toBeLessThan(255)
    expect(shaded.r).toBeGreaterThan(100)
  })

  it('fills phClr from the style reference, and reads a colour inside a fill', () => {
    expect(css(resolveColor(node('schemeClr', { val: 'phClr' }), pal, { r: 1, g: 2, b: 3, a: 1 }))).toBe('rgb(1 2 3)')
    expect(css(resolveColor(node('solidFill', {}, [node('srgbClr', { val: '00FF00' })]), pal))).toBe('rgb(0 255 0)')
  })
})
