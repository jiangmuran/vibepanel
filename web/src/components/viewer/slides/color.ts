import { child, type XNode } from './xml'

/**
 * DrawingML colour: an element naming a colour (`srgbClr`, `schemeClr`, ...)
 * with modifiers as its children (`lumMod`, `alpha`, ...), resolved to a CSS
 * colour against the deck's theme.
 *
 * The modifiers are the reason this is a module of its own: a theme-coloured
 * deck is almost entirely `schemeClr accent1` with `lumMod`/`lumOff`, and a
 * renderer that ignores them draws every tint of a palette as the one colour.
 */

export interface Rgba {
  r: number
  g: number
  b: number
  /** 0..1 */
  a: number
}

/** The theme's twelve slots and what the master maps the four aliases to. */
export interface Palette {
  scheme: Record<string, string>
  map: Record<string, string>
}

const ALIASES = ['bg1', 'tx1', 'bg2', 'tx2']

const PRESET: Record<string, string> = {
  black: '000000', white: 'FFFFFF', red: 'FF0000', green: '008000', blue: '0000FF', yellow: 'FFFF00',
  cyan: '00FFFF', magenta: 'FF00FF', gray: '808080', grey: '808080', darkGray: 'A9A9A9', lightGray: 'D3D3D3',
  orange: 'FFA500', purple: '800080', navy: '000080', teal: '008080', maroon: '800000', olive: '808000',
  silver: 'C0C0C0', lime: '00FF00', aqua: '00FFFF', fuchsia: 'FF00FF', brown: 'A52A2A', pink: 'FFC0CB',
  gold: 'FFD700', darkBlue: '00008B', darkRed: '8B0000', darkGreen: '006400', lightBlue: 'ADD8E6',
  ltGray: 'D3D3D3', dkGray: 'A9A9A9', indigo: '4B0082', violet: 'EE82EE', coral: 'FF7F50', tan: 'D2B48C',
}

const SYS: Record<string, string> = { windowText: '000000', window: 'FFFFFF', btnFace: 'F0F0F0', highlight: '0078D7' }

function hex(h: string | undefined): Rgba | null {
  if (!h || !/^[0-9a-fA-F]{6}$/.test(h)) return null
  return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: 1 }
}

function rgbToHsl({ r, g, b }: Rgba): [number, number, number] {
  const R = r / 255
  const G = g / 255
  const B = b / 255
  const max = Math.max(R, G, B)
  const min = Math.min(R, G, B)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = max === R ? (G - B) / d + (G < B ? 6 : 0) : max === G ? (B - R) / d + 2 : (R - G) / d + 4
  h /= 6
  return [h, s, l]
}

function hslToRgb(h: number, s: number, l: number, a: number): Rgba {
  if (s === 0) {
    const v = Math.round(l * 255)
    return { r: v, g: v, b: v, a }
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  const f = (t: number) => {
    if (t < 0) t += 1
    if (t > 1) t -= 1
    if (t < 1 / 6) return p + (q - p) * 6 * t
    if (t < 1 / 2) return q
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
    return p
  }
  return { r: Math.round(f(h + 1 / 3) * 255), g: Math.round(f(h) * 255), b: Math.round(f(h - 1 / 3) * 255), a }
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x))
const pct = (n: XNode) => parseInt(n.attrs.val ?? '0', 10) / 100_000

// sRGB <-> linear, for tint and shade, which Office applies in linear light.
const lin = (c: number) => {
  const x = c / 255
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
}
const gam = (x: number) => Math.round(255 * clamp01(x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055))

function applyMods(c: Rgba, mods: XNode[]): Rgba {
  let out = { ...c }
  for (const m of mods) {
    const v = pct(m)
    switch (m.name) {
      case 'alpha':
        out.a = clamp01(v)
        break
      case 'alphaMod':
        out.a = clamp01(out.a * v)
        break
      case 'alphaOff':
        out.a = clamp01(out.a + v)
        break
      case 'lumMod':
      case 'lumOff':
      case 'satMod':
      case 'satOff':
      case 'hueMod':
      case 'hueOff': {
        let [h, s, l] = rgbToHsl(out)
        if (m.name === 'lumMod') l = clamp01(l * v)
        else if (m.name === 'lumOff') l = clamp01(l + v)
        else if (m.name === 'satMod') s = clamp01(s * v)
        else if (m.name === 'satOff') s = clamp01(s + v)
        // hue is in 60000ths of a degree
        else if (m.name === 'hueMod') h = (((h * v) % 1) + 1) % 1
        else h = (((h + parseInt(m.attrs.val ?? '0', 10) / 21_600_000) % 1) + 1) % 1
        out = hslToRgb(h, s, l, out.a)
        break
      }
      case 'tint': {
        // Toward white by (1 - v).
        const f = (x: number) => gam(lin(x) * v + (1 - v))
        out = { r: f(out.r), g: f(out.g), b: f(out.b), a: out.a }
        break
      }
      case 'shade': {
        const f = (x: number) => gam(lin(x) * v)
        out = { r: f(out.r), g: f(out.g), b: f(out.b), a: out.a }
        break
      }
      case 'gray': {
        const y = Math.round(0.299 * out.r + 0.587 * out.g + 0.114 * out.b)
        out = { r: y, g: y, b: y, a: out.a }
        break
      }
      case 'inv':
        out = { r: 255 - out.r, g: 255 - out.g, b: 255 - out.b, a: out.a }
        break
      case 'comp': {
        const [h, s, l] = rgbToHsl(out)
        out = hslToRgb((h + 0.5) % 1, s, l, out.a)
        break
      }
    }
  }
  return out
}

/**
 * The colour a colour element names, or null. `el` is the colour element
 * itself (`srgbClr`, ...), or a fill-like parent holding one.
 * `phClr` is the placeholder colour a theme's style matrix uses, filled in by
 * the shape's style reference.
 */
export function resolveColor(el: XNode | undefined, pal: Palette, phClr?: Rgba | null): Rgba | null {
  if (!el) return null
  let base: Rgba | null
  switch (el.name) {
    case 'srgbClr':
      base = hex(el.attrs.val)
      break
    case 'schemeClr': {
      let slot = el.attrs.val ?? ''
      if (slot === 'phClr') {
        base = phClr ? { ...phClr } : null
        break
      }
      if (ALIASES.includes(slot)) slot = pal.map[slot] ?? { bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2' }[slot]!
      base = hex(pal.scheme[slot])
      break
    }
    case 'sysClr':
      base = hex(el.attrs.lastClr) ?? hex(SYS[el.attrs.val ?? ''])
      break
    case 'prstClr':
      base = hex(PRESET[el.attrs.val ?? ''])
      break
    case 'scrgbClr': {
      const c = (k: string) => gam(parseInt(el.attrs[k] ?? '0', 10) / 100_000)
      base = { r: c('r'), g: c('g'), b: c('b'), a: 1 }
      break
    }
    case 'hslClr': {
      const h = parseInt(el.attrs.hue ?? '0', 10) / 21_600_000
      base = hslToRgb(h, pct({ ...el, attrs: { val: el.attrs.sat ?? '0' } }), pct({ ...el, attrs: { val: el.attrs.lum ?? '0' } }), 1)
      break
    }
    default: {
      // A fill holding a colour: solidFill, a gradient stop, a style ref.
      for (const c of el.children) {
        const r = resolveColor(c, pal, phClr)
        if (r) return r
      }
      return null
    }
  }
  if (!base) return null
  return applyMods(base, el.children)
}

/** The colour element directly inside `parent`, if any. */
export function colorChild(parent: XNode | undefined): XNode | undefined {
  if (!parent) return undefined
  for (const name of ['srgbClr', 'schemeClr', 'sysClr', 'prstClr', 'scrgbClr', 'hslClr']) {
    const c = child(parent, name)
    if (c) return c
  }
  return undefined
}

export function css(c: Rgba | null | undefined): string | undefined {
  if (!c) return undefined
  return c.a >= 1 ? `rgb(${c.r} ${c.g} ${c.b})` : `rgb(${c.r} ${c.g} ${c.b} / ${+c.a.toFixed(3)})`
}
