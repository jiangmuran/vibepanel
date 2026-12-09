import { safeBody, safeText } from '../../text'
import { colorChild, css, resolveColor, type Palette, type Rgba } from './color'
import { adjustments, customPaths, presetPath, type GeoPath } from './geometry'
import { sanitiseSvg } from './svg'
import type {
  Box,
  Bullet,
  Cell,
  Chart,
  Deck,
  El,
  Fill,
  Line,
  Link,
  Para,
  Run,
  Series,
  Shadow,
  Slide,
  TextBody,
  TextPiece,
} from './model'
import { bool, child, children, descendants, int, parseXml, path, type XNode } from './xml'
import { inflate, readZip, resolvePart, ZipError, type ZipEntry } from './zip'

/**
 * A .pptx, read into the model SlidesView draws (model.ts).
 *
 * What is followed, in the order PowerPoint follows it: a slide names its
 * layout, the layout its master, the master its theme. Colours resolve
 * through the master's colour map; a placeholder takes its position and its
 * text styles from the placeholder of the same index (or type) on the layout
 * and then the master; text styles cascade from the master's title, body
 * and other styles through each level's list styles to the run.
 *
 * What is refused or skipped, deliberately:
 * - anything outside the file. A relationship with `TargetMode="External"`
 *   -- a linked picture, a hyperlink -- is never fetched; a link is shown as
 *   a tooltip and a linked picture as a box saying it is linked.
 * - picture formats a browser does not draw (EMF, WMF, TIFF): a box with the
 *   format's name, never a broken image.
 * - animations and transitions: the slide as it ends up.
 */

export class DeckError extends Error {}

export interface Limits {
  /** The largest XML part inflated. */
  xml: number
  /** The largest picture inflated. */
  media: number
  /** All the pictures together. */
  mediaTotal: number
  /** All the XML parts together: one part's cap does not stop a deck of a
   *  thousand parts that each inflate to it. */
  xmlTotal: number
  slides: number
  /** Everything drawn, across the deck. Each part is capped on its own
   *  bytes; this caps what they add up to on screen, where a few kilobytes
   *  of zip listing one slide three thousand times, or a master of four
   *  thousand shapes under every slide, came to millions of elements. */
  elements: number
}

export const LIMITS: Limits = { xml: 24 << 20, media: 64 << 20, mediaTotal: 384 << 20, xmlTotal: 256 << 20, slides: 3000, elements: 60_000 }

const EMU_PX = 9525
const px = (emu: number) => emu / EMU_PX
/** Hundredths of a point to pixels. */
const ptPx = (centipoints: number) => (centipoints / 100) * (4 / 3)

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  ico: 'image/x-icon',
}

const REL = {
  slide: '/slide',
  layout: '/slideLayout',
  master: '/slideMaster',
  theme: '/theme',
  notes: '/notesSlide',
  image: '/image',
  chart: '/chart',
  diagramDrawing: '/diagramDrawing',
  tableStyles: '/tableStyles',
}

interface Rel {
  type: string
  target: string
  external: boolean
}

function ext(part: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(part)
  return m ? m[1].toLowerCase() : ''
}

class Pkg {
  readonly entries: Map<string, ZipEntry>
  private xmlCache = new Map<string, Promise<XNode | null>>()
  private relCache = new Map<string, Promise<Map<string, Rel>>>()
  private readonly buf: Uint8Array
  private readonly limits: Limits
  private xmlBytes = 0

  constructor(buf: Uint8Array, limits: Limits) {
    this.buf = buf
    this.limits = limits
    this.entries = readZip(buf)
  }

  has(part: string): boolean {
    return this.entries.has(part)
  }

  bytes(part: string, cap: number): Promise<Uint8Array> {
    const e = this.entries.get(part)
    if (!e) return Promise.reject(new ZipError(`${part} is not in the file`))
    return inflate(this.buf, e, cap)
  }

  xml(part: string): Promise<XNode | null> {
    let p = this.xmlCache.get(part)
    if (!p) {
      p = this.has(part)
        ? this.bytes(part, this.limits.xml).then((b) => {
            this.xmlBytes += b.length
            if (this.xmlBytes > this.limits.xmlTotal) throw new ZipError(`more than ${this.limits.xmlTotal} bytes of XML`)
            return parseXml(new TextDecoder().decode(b))
          })
        : Promise.resolve(null)
      this.xmlCache.set(part, p)
    }
    return p
  }

  rels(part: string): Promise<Map<string, Rel>> {
    let p = this.relCache.get(part)
    if (!p) {
      const i = part.lastIndexOf('/')
      const relPart = `${part.slice(0, i + 1)}_rels/${part.slice(i + 1)}.rels`
      p = this.xml(relPart).then((x) => {
        const out = new Map<string, Rel>()
        for (const r of children(x, 'Relationship')) {
          const id = r.attrs.Id
          const target = r.attrs.Target ?? ''
          if (!id) continue
          const external = r.attrs.TargetMode === 'External'
          out.set(id, { type: r.attrs.Type ?? '', target: external ? target : resolvePart(part, target), external })
        }
        return out
      })
      this.relCache.set(part, p)
    }
    return p
  }
}

function relOfType(rels: Map<string, Rel>, suffix: string): Rel | undefined {
  for (const r of rels.values()) if (r.type.endsWith(suffix) && !r.external) return r
  return undefined
}

// ── theme, master, layout ──────────────────────────────────────────────────

interface Theme {
  scheme: Record<string, string>
  major: { latin?: string; ea?: string }
  minor: { latin?: string; ea?: string }
  fills: XNode[]
  lines: XNode[]
  effects: XNode[]
  bgFills: XNode[]
}

const OFFICE_SCHEME: Record<string, string> = {
  dk1: '000000', lt1: 'FFFFFF', dk2: '44546A', lt2: 'E7E6E6',
  accent1: '4472C4', accent2: 'ED7D31', accent3: 'A5A5A5', accent4: 'FFC000', accent5: '5B9BD5', accent6: '70AD47',
  hlink: '0563C1', folHlink: '954F72',
}

function readTheme(x: XNode | null): Theme {
  const el = path(x, 'themeElements')
  const scheme: Record<string, string> = { ...OFFICE_SCHEME }
  for (const c of child(el, 'clrScheme')?.children ?? []) {
    const col = colorChild(c)
    const v = col?.name === 'sysClr' ? (col.attrs.lastClr ?? (col.attrs.val === 'window' ? 'FFFFFF' : '000000')) : col?.attrs.val
    if (v && /^[0-9a-fA-F]{6}$/.test(v)) scheme[c.name] = v
  }
  const fonts = child(el, 'fontScheme')
  const face = (n: XNode | undefined) => ({
    latin: path(n, 'latin')?.attrs.typeface || undefined,
    ea: path(n, 'ea')?.attrs.typeface || undefined,
  })
  const fmt = child(el, 'fmtScheme')
  return {
    scheme,
    major: face(child(fonts, 'majorFont')),
    minor: face(child(fonts, 'minorFont')),
    fills: child(fmt, 'fillStyleLst')?.children ?? [],
    lines: child(fmt, 'lnStyleLst')?.children ?? [],
    effects: child(fmt, 'effectStyleLst')?.children ?? [],
    bgFills: child(fmt, 'bgFillStyleLst')?.children ?? [],
  }
}

interface Ph {
  type: string
  idx: string | undefined
  sp: XNode
}

function phOf(sp: XNode): { type: string; idx: string | undefined } | null {
  const nv = sp.children.find((c) => c.name.startsWith('nv'))
  const ph = path(nv, 'nvPr', 'ph')
  if (!ph) return null
  return { type: ph.attrs.type ?? 'obj', idx: ph.attrs.idx }
}

function placeholders(tree: XNode | undefined): Ph[] {
  const out: Ph[] = []
  for (const sp of tree?.children ?? []) {
    const ph = phOf(sp)
    if (ph) out.push({ ...ph, sp })
  }
  return out
}

/** The type a placeholder is matched against a master by. */
function masterType(type: string): string {
  if (type === 'ctrTitle') return 'title'
  if (type === 'subTitle' || type === 'obj' || type === 'tbl' || type === 'chart' || type === 'pic' || type === 'media' || type === 'clipArt' || type === 'dgm')
    return 'body'
  return type
}

function findPh(list: Ph[], type: string, idx: string | undefined, byTypeOnly = false): Ph | undefined {
  if (!byTypeOnly && idx !== undefined) {
    const m = list.find((p) => p.idx === idx)
    if (m) return m
  }
  const exact = list.find((p) => p.type === type)
  if (exact) return exact
  const mt = masterType(type)
  return list.find((p) => masterType(p.type) === mt)
}

interface Master {
  part: string
  theme: Theme
  map: Record<string, string>
  tree: XNode | undefined
  bg: XNode | undefined
  phs: Ph[]
  title: XNode | undefined
  body: XNode | undefined
  other: XNode | undefined
  rels: Map<string, Rel>
}

interface Layout {
  part: string
  master: Master
  tree: XNode | undefined
  bg: XNode | undefined
  phs: Ph[]
  showMasterSp: boolean
  map: Record<string, string> | null
  rels: Map<string, Rel>
}

// ── the context a shape is read in ─────────────────────────────────────────

interface Ctx {
  pkg: Pkg
  part: string
  rels: Map<string, Rel>
  theme: Theme
  pal: Palette
  master: Master
  layout: Layout | null
  /** The presentation's default text style, under everything. */
  defaults: XNode | undefined
  /** Where the slide's parts are by part name, for links that jump. */
  slideIndex: Map<string, number>
  slideNo: number
  slideCount: number
  /** Parts the deck's pictures need, filled while reading. */
  media: Set<string>
  skipped: Record<string, number>
  /** What is left of LIMITS.elements, shared by every tree in the deck. */
  budget: { left: number }
  /** Master and layout art: its text is not the slide's, and its pieces'
   *  keys are kept apart from the slide's so a find mark never lands in it. */
  decor?: boolean
  pieces: TextPiece[]
  tableStyles: Map<string, XNode>
  /** Placeholders on the layout and master are read for their geometry and
   *  styles, but drawn only from the slide. */
  drawPlaceholders: boolean
}

function skip(ctx: Ctx, what: string) {
  ctx.skipped[what] = (ctx.skipped[what] ?? 0) + 1
}

// ── fills, lines, colours ──────────────────────────────────────────────────

function colorIn(n: XNode | undefined, ctx: Ctx, ph?: Rgba | null): Rgba | null {
  return resolveColor(colorChild(n), ctx.pal, ph)
}

function gradientCss(g: XNode, ctx: Ctx, ph?: Rgba | null): string | null {
  const stops = children(child(g, 'gsLst'), 'gs')
    .map((gs) => ({ pos: int(gs, 'pos', 0) / 1000, c: colorIn(gs, ctx, ph) }))
    .filter((s): s is { pos: number; c: Rgba } => s.c !== null)
    .sort((a, b) => a.pos - b.pos)
  if (stops.length === 0) return null
  const list = stops.map((s) => `${css(s.c)} ${+s.pos.toFixed(2)}%`).join(', ')
  const lin = child(g, 'lin')
  const pth = child(g, 'path')
  if (pth && !lin) {
    const shape = pth.attrs.path === 'rect' ? 'closest-side' : 'farthest-corner'
    const r = child(pth, 'fillToRect')
    const cx = r ? 50 + (int(r, 'l', 50000) - int(r, 'r', 50000)) / 2000 : 50
    const cy = r ? 50 + (int(r, 't', 50000) - int(r, 'b', 50000)) / 2000 : 50
    return `radial-gradient(${shape} at ${+cx.toFixed(1)}% ${+cy.toFixed(1)}%, ${list})`
  }
  // DrawingML's 0° is left to right, clockwise; CSS's 0deg is bottom to top.
  const ang = (int(lin, 'ang', 0) / 60_000 + 90) % 360
  return `linear-gradient(${+ang.toFixed(2)}deg, ${list})`
}

/** The fill a fill-bearing element holds, `undefined` when it names none. */
function fillOf(parent: XNode | undefined, ctx: Ctx, ph?: Rgba | null): Fill | null | undefined {
  if (!parent) return undefined
  for (const c of parent.children) {
    switch (c.name) {
      case 'noFill':
        return null
      case 'solidFill': {
        const col = colorIn(c, ctx, ph)
        return col ? { type: 'solid', color: css(col)! } : null
      }
      case 'gradFill': {
        const g = gradientCss(c, ctx, ph)
        return g ? { type: 'gradient', css: g } : null
      }
      case 'pattFill': {
        // The foreground over the background at half: a pattern's two colours
        // read from a distance as their mix, and drawing the hatching is not
        // what anybody opened the slide for.
        const fg = colorIn(child(c, 'fgClr'), ctx, ph)
        const bg = colorIn(child(c, 'bgClr'), ctx, ph)
        const col = fg && bg ? { r: (fg.r + bg.r) >> 1, g: (fg.g + bg.g) >> 1, b: (fg.b + bg.b) >> 1, a: fg.a } : (fg ?? bg)
        return col ? { type: 'solid', color: css(col)! } : null
      }
      case 'blipFill': {
        const media = blipMedia(c, ctx)
        return media ? { type: 'image', media, tile: !!child(c, 'tile') } : null
      }
      case 'grpFill':
        return undefined
    }
  }
  return undefined
}

/** A theme style-matrix entry (`fillRef`, `lnRef`, `bgRef`) with its colour. */
function styleRef(ref: XNode | undefined, list: XNode[], ctx: Ctx): { node: XNode; ph: Rgba | null } | null {
  if (!ref) return null
  const idx = int(ref, 'idx', 0)
  if (idx <= 0) return null
  const node = list[(idx >= 1000 ? idx - 1000 : idx) - 1]
  if (!node) return null
  return { node, ph: colorIn(ref, ctx) }
}

const DASH: Record<string, number[]> = {
  dash: [4, 3],
  sysDash: [3, 1],
  dot: [1, 3],
  sysDot: [1, 1],
  lgDash: [8, 3],
  dashDot: [4, 3, 1, 3],
  sysDashDot: [3, 1, 1, 1],
  lgDashDot: [8, 3, 1, 3],
  lgDashDotDot: [8, 3, 1, 3, 1, 3],
  sysDashDotDot: [3, 1, 1, 1, 1, 1],
}

function lineOf(ln: XNode | undefined, ctx: Ctx, ph?: Rgba | null, base?: Line | null): Line | null | undefined {
  if (!ln) return base
  const fill = fillOf(ln, ctx, ph)
  if (fill === null) return null
  let color = base?.color
  if (fill?.type === 'solid') color = fill.color
  else if (fill?.type === 'gradient') {
    const c = colorIn(path(ln, 'gradFill', 'gsLst', 'gs'), ctx, ph)
    if (c) color = css(c)
  }
  if (!color) return base ?? undefined
  const width = ln.attrs.w !== undefined ? Math.max(0.5, px(int(ln, 'w', 9525))) : (base?.width ?? 1)
  const dashName = child(ln, 'prstDash')?.attrs.val
  const dash = dashName && DASH[dashName] ? DASH[dashName].map((d) => +(d * width).toFixed(2)).join(' ') : base?.dash
  const head = child(ln, 'headEnd')
  const tail = child(ln, 'tailEnd')
  const capAttr = ln.attrs.cap
  return {
    color,
    width,
    dash,
    head: head ? (head.attrs.type ?? 'none') !== 'none' : base?.head,
    tail: tail ? (tail.attrs.type ?? 'none') !== 'none' : base?.tail,
    cap: capAttr === 'rnd' ? 'round' : capAttr === 'sq' ? 'square' : capAttr === 'flat' ? 'butt' : base?.cap,
  }
}

function shadowOf(effects: XNode | undefined, ctx: Ctx, ph?: Rgba | null): Shadow | null {
  const s = child(effects, 'outerShdw')
  if (!s) return null
  const c = colorIn(s, ctx, ph)
  if (!c) return null
  const dist = px(int(s, 'dist', 0))
  const dir = (int(s, 'dir', 0) / 60_000) * (Math.PI / 180)
  return { color: css(c)!, x: +(dist * Math.cos(dir)).toFixed(2), y: +(dist * Math.sin(dir)).toFixed(2), blur: +px(int(s, 'blurRad', 0)).toFixed(2) }
}

function blipMedia(blipFill: XNode, ctx: Ctx): string | null {
  const blip = child(blipFill, 'blip')
  const id = blip?.attrs['r:embed']
  if (!id) {
    if (blip?.attrs['r:link']) skip(ctx, 'linked')
    return null
  }
  const rel = ctx.rels.get(id)
  if (!rel || rel.external || !ctx.pkg.has(rel.target)) return null
  if (!MIME[ext(rel.target)]) return null
  ctx.media.add(rel.target)
  return rel.target
}

// ── geometry ───────────────────────────────────────────────────────────────

interface Xform {
  /** Maps the tree's EMU to pixels in the parent's frame. */
  ox: number
  oy: number
  sx: number
  sy: number
}

const ROOT: Xform = { ox: 0, oy: 0, sx: 1 / EMU_PX, sy: 1 / EMU_PX }

function boxOf(xfrm: XNode | undefined, t: Xform): Box | null {
  const off = child(xfrm, 'off')
  const extN = child(xfrm, 'ext')
  if (!off || !extN) return null
  return {
    x: (int(off, 'x', 0) - t.ox) * t.sx,
    y: (int(off, 'y', 0) - t.oy) * t.sy,
    w: int(extN, 'cx', 0) * t.sx,
    h: int(extN, 'cy', 0) * t.sy,
    rot: int(xfrm, 'rot', 0) / 60_000,
    flipH: bool(xfrm, 'flipH') ?? false,
    flipV: bool(xfrm, 'flipV') ?? false,
  }
}

function geometry(spPr: XNode | undefined, w: number, h: number): GeoPath[] {
  const cust = child(spPr, 'custGeom')
  if (cust) {
    const paths = customPaths(cust, w, h)
    if (paths.length) return paths
  }
  const prst = child(spPr, 'prstGeom')
  const name = prst?.attrs.prst ?? 'rect'
  return presetPath(name, w, h, adjustments(prst)) ?? presetPath('rect', w, h, {})!
}

// ── text ───────────────────────────────────────────────────────────────────

/** The lists a placeholder's text cascades through, lowest priority first. */
function styleChain(ctx: Ctx, ph: { type: string; idx: string | undefined } | null, own: XNode | undefined): (XNode | undefined)[] {
  const chain: (XNode | undefined)[] = [ctx.defaults]
  if (!ph) {
    chain.push(ctx.master.other)
  } else {
    const t = masterType(ph.type)
    chain.push(t === 'title' ? ctx.master.title : t === 'body' ? ctx.master.body : ctx.master.other)
    const m = findPh(ctx.master.phs, ph.type, ph.idx, true)
    chain.push(path(m?.sp, 'txBody', 'lstStyle'))
    const l = ctx.layout ? findPh(ctx.layout.phs, ph.type, ph.idx) : undefined
    chain.push(path(l?.sp, 'txBody', 'lstStyle'))
  }
  chain.push(own)
  return chain
}

function levelNodes(chain: (XNode | undefined)[], level: number): XNode[] {
  const out: XNode[] = []
  for (const list of chain) {
    if (!list) continue
    const d = child(list, 'defPPr')
    if (d) out.push(d)
    const l = child(list, `lvl${level + 1}pPr`)
    if (l) out.push(l)
  }
  return out
}

/** The highest-priority value `get` finds, scanning from the end. */
function pick<T>(nodes: (XNode | undefined)[], get: (n: XNode) => T | undefined): T | undefined {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]
    if (!n) continue
    const v = get(n)
    if (v !== undefined) return v
  }
  return undefined
}

function fontFace(face: string | undefined, theme: Theme): string | undefined {
  if (!face) return undefined
  switch (face) {
    case '+mj-lt':
      return theme.major.latin
    case '+mn-lt':
      return theme.minor.latin
    case '+mj-ea':
      return theme.major.ea
    case '+mn-ea':
      return theme.minor.ea
  }
  return face
}

// What the bullets decks use mean in the symbol fonts. A character may be
// written as itself or in the private-use block the fonts map it to (F0xx).
const WINGDINGS: Record<number, string> = {
  0x6c: '●', 0x6e: '■', 0x6f: '□', 0x70: '◻', 0x71: '❑', 0x72: '❒', 0x73: '⬧', 0x74: '⧫', 0x75: '◆', 0x76: '❖', 0x77: '⬥', 0x9f: '•', 0xa1: '○', 0xa7: '▪', 0xa8: '◻',
  0xd8: '➢', 0xe0: '➔', 0xe8: '➔', 0xf0: '⇨', 0xfb: '✗', 0xfc: '✓', 0xfe: '☑', 0x46: '☞', 0x4a: '☺', 0x7c: '✱',
}
const SYMBOL: Record<number, string> = { 0xb7: '•', 0xa8: '♦', 0xa9: '♥', 0xaa: '♠', 0xab: '↔', 0xae: '→', 0xde: '⇒', 0x2d: '−', 0xd7: '·', 0xb0: '°' }
function symbolGlyph(font: string, ch: string): string | undefined {
  const table = /^wingdings/i.test(font) ? WINGDINGS : /^symbol$/i.test(font) ? SYMBOL : undefined
  if (!table || !ch) return undefined
  let c = ch.codePointAt(0)!
  if (c >= 0xf000 && c <= 0xf0ff) c -= 0xf000
  return table[c] ?? (table === SYMBOL ? undefined : '•')
}

const ROMAN: [number, string][] = [
  [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
]
function roman(n: number): string {
  // Past 3999 there is no Roman numeral, and a startAt of 2^53 was a string
  // of a quadrillion m's.
  if (n > 3999 || n < 1) return String(n)
  let s = ''
  for (const [v, r] of ROMAN) while (n >= v) {
    s += r
    n -= v
  }
  return s
}
function alpha(n: number): string {
  let s = ''
  while (n > 0) {
    n--
    s = String.fromCharCode(97 + (n % 26)) + s
    n = Math.floor(n / 26)
  }
  return s
}
const CJK_DIGITS = '〇一二三四五六七八九'
function cjk(n: number): string {
  if (n < 10) return CJK_DIGITS[n]
  if (n < 20) return '十' + (n % 10 ? CJK_DIGITS[n % 10] : '')
  if (n < 100) return CJK_DIGITS[Math.floor(n / 10)] + '十' + (n % 10 ? CJK_DIGITS[n % 10] : '')
  return String(n)
}

/** `arabicPeriod` and its family, numbered. */
export function autoNumber(scheme: string, n: number): string {
  const m = /^(arabic|romanUc|romanLc|alphaUc|alphaLc|circleNumDbPlain|ea1ChsPeriod|ea1JpnChsDbPeriod|ea1ChtPeriod)(.*)$/.exec(scheme)
  const kind = m?.[1] ?? 'arabic'
  const punct = m?.[2] ?? 'Period'
  let core: string
  switch (kind) {
    case 'romanUc':
      core = roman(n).toUpperCase()
      break
    case 'romanLc':
      core = roman(n)
      break
    case 'alphaUc':
      core = alpha(n).toUpperCase()
      break
    case 'alphaLc':
      core = alpha(n)
      break
    case 'circleNumDbPlain':
      return n >= 1 && n <= 20 ? String.fromCodePoint(0x2460 + n - 1) : `(${n})`
    case 'ea1ChsPeriod':
    case 'ea1ChtPeriod':
    case 'ea1JpnChsDbPeriod':
      return cjk(n) + '、'
    default:
      core = String(n)
  }
  switch (punct) {
    case 'ParenR':
      return `${core})`
    case 'ParenBoth':
      return `(${core})`
    case 'Plain':
      return core
    case 'Minus':
      return `- ${core}`
    default:
      return `${core}.`
  }
}

/** A link run's colour before the link colour: what its bullet is drawn in. */
const textColor = new WeakMap<Run, string | undefined>()

function linkOf(h: XNode | undefined, ctx: Ctx): Link | undefined {
  if (!h) return undefined
  const action = h.attrs.action ?? ''
  const id = h.attrs['r:id']
  if (action.startsWith('ppaction://hlinkshowjump')) {
    const jump = /jump=(\w+)/.exec(action)?.[1]
    const to =
      jump === 'nextslide' ? ctx.slideNo + 1 : jump === 'previousslide' ? ctx.slideNo - 1 : jump === 'firstslide' ? 0 : jump === 'lastslide' ? ctx.slideCount - 1 : null
    return to !== null && to >= 0 && to < ctx.slideCount ? { slide: to } : undefined
  }
  if (!id) return undefined
  const rel = ctx.rels.get(id)
  if (!rel) return undefined
  if (action.startsWith('ppaction://hlinksldjump') || rel.type.endsWith(REL.slide)) {
    const n = ctx.slideIndex.get(rel.target)
    return n === undefined ? undefined : { slide: n }
  }
  return rel.external ? { url: safeText(rel.target) } : undefined
}

interface TextDefaults {
  /** The shape's style colour (p:style fontRef), between the masters and the shape's own lists. */
  fontRef?: XNode
  /** A table cell's style: bold, colour. */
  cell?: { bold?: boolean }
}

function readRun(r: XNode | undefined, rPrs: XNode[], ctx: Ctx, extra: TextDefaults, text: string, br = false): Run {
  const nodes = r ? [...rPrs, r] : rPrs
  const sz = pick(nodes, (n) => (n.attrs.sz !== undefined ? int(n, 'sz', 1800) : undefined)) ?? 1800
  const b = pick(nodes, (n) => bool(n, 'b')) ?? extra.cell?.bold ?? false
  const i = pick(nodes, (n) => bool(n, 'i')) ?? false
  const u = pick(nodes, (n) => n.attrs.u)
  const strike = pick(nodes, (n) => n.attrs.strike)
  const baseline = pick(nodes, (n) => (n.attrs.baseline !== undefined ? int(n, 'baseline', 0) / 1000 : undefined)) ?? 0
  const spc = pick(nodes, (n) => (n.attrs.spc !== undefined ? int(n, 'spc', 0) : undefined))
  const cap = pick(nodes, (n) => n.attrs.cap)
  let color = pick(nodes, (n) => {
    const f = child(n, 'solidFill') ?? path(n, 'gradFill', 'gsLst', 'gs')
    const c = f ? colorIn(f, ctx) : null
    return c ? css(c) : undefined
  })
  if (!color && extra.fontRef) color = css(colorIn(extra.fontRef, ctx))
  const hl = pick(nodes, (n) => {
    const h = child(n, 'highlight')
    return h ? css(colorIn(h, ctx)) : undefined
  })
  const latin = fontFace(pick(nodes, (n) => child(n, 'latin')?.attrs.typeface || undefined), ctx.theme)
  const ea = fontFace(pick(nodes, (n) => child(n, 'ea')?.attrs.typeface || undefined), ctx.theme)
  const sym = pick(nodes, (n) => child(n, 'sym')?.attrs.typeface || undefined)
  const faces = [latin, ea].filter((f): f is string => !!f)
  const run: Run = {
    text: br ? '\n' : safeBody(text),
    size: ptPx(sz),
    bold: b,
    italic: i,
    underline: !!u && u !== 'none',
    strike: !!strike && strike !== 'noStrike',
    baseline,
    color,
    highlight: hl,
    fonts: faces.length ? faces : sym ? [sym] : undefined,
    link: r ? linkOf(child(r, 'hlinkClick'), ctx) : undefined,
  }
  // A link is the theme's link colour, as PowerPoint draws it, unless the
  // run itself says otherwise.
  if (run.link && !child(r, 'solidFill')) {
    textColor.set(run, run.color)
    run.color = css(resolveColor({ name: 'schemeClr', attrs: { val: 'hlink' }, text: '', children: [] }, ctx.pal)) ?? run.color
  }
  if (spc !== undefined && spc !== 0) run.spacing = ptPx(spc)
  if (cap === 'all' || cap === 'small') run.caps = cap
  if (br) run.br = true
  return run
}

function readBody(
  txBody: XNode | undefined,
  ctx: Ctx,
  ph: { type: string; idx: string | undefined } | null,
  extra: TextDefaults = {},
  bodyChain: (XNode | undefined)[] = [],
): TextBody | null {
  if (!txBody) return null
  const chain = styleChain(ctx, ph, child(txBody, 'lstStyle'))
  if (extra.fontRef) {
    // Placed above the masters and below the shape's own lists.
    const synthetic: XNode = { name: 'lst', attrs: {}, text: '', children: [{ name: 'defPPr', attrs: {}, text: '', children: [{ name: 'defRPr', attrs: {}, text: '', children: [{ name: 'solidFill', attrs: {}, text: '', children: extra.fontRef.children }] }] }] }
    chain.splice(chain.length - 1, 0, synthetic)
  }
  const bodies = [...bodyChain, child(txBody, 'bodyPr')]
  const paras: Para[] = []
  const counters: (number | undefined)[] = []
  let lastScheme: string[] = []
  for (const p of children(txBody, 'p')) {
    const pPr = child(p, 'pPr')
    const level = Math.min(8, Math.max(0, int(pPr, 'lvl', 0)))
    const lv = [...levelNodes(chain, level), ...(pPr ? [pPr] : [])]
    const rPrs = lv.map((n) => child(n, 'defRPr')).filter((n): n is XNode => !!n)
    const runs: Run[] = []
    for (const c of p.children) {
      if (c.name === 'r') runs.push(readRun(child(c, 'rPr'), rPrs, ctx, extra, child(c, 't')?.text ?? ''))
      else if (c.name === 'br') runs.push(readRun(child(c, 'rPr'), rPrs, ctx, extra, '\n', true))
      else if (c.name === 'fld') {
        let t = child(c, 't')?.text ?? ''
        if (c.attrs.type === 'slidenum') t = String(ctx.slideNo + 1)
        runs.push(readRun(child(c, 'rPr'), rPrs, ctx, extra, t))
      } else if (c.name === 'AlternateContent') {
        // Equations (a14:m) carry a fallback picture or text; the text is what is readable here.
        const fb = child(c, 'Fallback') ?? child(c, 'Choice')
        for (const r of descendants(fb, 'r')) runs.push(readRun(child(r, 'rPr'), rPrs, ctx, extra, child(r, 't')?.text ?? ''))
      }
    }
    const end = readRun(child(p, 'endParaRPr'), rPrs, ctx, extra, '')
    const algn = pick(lv, (n) => n.attrs.algn)
    const align = algn === 'ctr' ? 'center' : algn === 'r' ? 'right' : algn === 'just' || algn === 'dist' ? 'justify' : 'left'
    const marL = px(pick(lv, (n) => (n.attrs.marL !== undefined ? int(n, 'marL', 0) : undefined)) ?? 0)
    const indent = px(pick(lv, (n) => (n.attrs.indent !== undefined ? int(n, 'indent', 0) : undefined)) ?? 0)
    const spacing = (name: string) =>
      pick(lv, (n) => {
        const s = child(n, name)
        if (!s) return undefined
        const pctN = child(s, 'spcPct')
        const ptsN = child(s, 'spcPts')
        if (pctN) return { mult: int(pctN, 'val', 100_000) / 100_000 }
        if (ptsN) return { px: ptPx(int(ptsN, 'val', 0)) }
        return undefined
      })
    const ln = spacing('lnSpc')
    const before = spacing('spcBef')
    const after = spacing('spcAft')
    const firstSize = runs.find((r) => !r.br && r.text)?.size ?? end.size
    const asPx = (s: { mult: number } | { px: number } | undefined) => (!s ? 0 : 'px' in s ? s.px : s.mult * firstSize * 1.2)

    // Bullets: none on an empty paragraph, as PowerPoint draws it.
    let bullet: Bullet | null = null
    const hasText = runs.some((r) => !r.br && r.text.trim())
    const bu = pick(lv, (n) => n.children.find((c) => c.name === 'buNone' || c.name === 'buChar' || c.name === 'buAutoNum' || c.name === 'buBlip'))
    // Numbering restarts when a shallower paragraph comes between, and when
    // the scheme at this level changes.
    counters.length = Math.min(counters.length, level + 1)
    if (bu && bu.name === 'buAutoNum' && hasText) {
      const scheme = bu.attrs.type ?? 'arabicPeriod'
      const startAt = Math.min(Math.max(int(bu, 'startAt', 1), 1), 32767)
      if (counters[level] === undefined || lastScheme[level] !== scheme) counters[level] = startAt
      else counters[level] = counters[level]! + 1
      lastScheme[level] = scheme
      lastScheme = lastScheme.slice(0, level + 1)
      bullet = { text: autoNumber(scheme, counters[level]!), scale: 1 }
    } else if (hasText) {
      counters[level] = undefined
      if (bu && bu.name === 'buChar') bullet = { text: bu.attrs.char ?? '•', scale: 1 }
      else if (bu && bu.name === 'buBlip') {
        const media = blipMedia(bu, ctx)
        bullet = { text: '•', scale: 1, media: media ?? undefined }
      }
    }
    if (bullet) {
      const buClr = pick(lv, (n) => {
        const c = child(n, 'buClr')
        return c ? css(colorIn(c, ctx)) : undefined
      })
      const first = runs.find((r) => r.text)
      bullet.color = buClr ?? (first && textColor.has(first) ? textColor.get(first) : first?.color)
      const szPct = pick(lv, (n) => {
        const s = child(n, 'buSzPct')
        return s ? int(s, 'val', 100_000) / 100_000 : undefined
      })
      bullet.scale = szPct ?? 1
      const buFont = pick(lv, (n) => child(n, 'buFont')?.attrs.typeface)
      const symbol = buFont ? symbolGlyph(buFont, bullet.text) : undefined
      // A Wingdings or Symbol bullet is a letter that means a shape in that
      // font; drawn in another, which is every machine without Office, it is
      // a § or an Ø. The shape it means, in the slide's own font, instead.
      if (symbol) bullet.text = symbol
      else if (buFont) bullet.font = fontFace(buFont, ctx.theme)
      bullet.text = safeText(bullet.text)
    }

    const key = ctx.decor ? -1 - ctx.pieces.length : ctx.pieces.length
    const text = runs.map((r) => r.text).join('')
    ctx.pieces.push({ key, text })
    paras.push({
      runs,
      align,
      level,
      marL,
      indent,
      bullet,
      lineHeight: ln ?? null,
      spaceBefore: asPx(before),
      spaceAfter: asPx(after),
      endSize: end.size,
      key,
    })
  }
  const bp = (name: string) => pick(bodies, (n) => n.attrs[name])
  const ins = (name: string, d: number) => {
    const v = bp(name)
    return px(v !== undefined ? parseInt(v, 10) || 0 : d)
  }
  const anchor = bp('anchor')
  const autofit = pick(bodies, (n) => n.children.find((c) => c.name === 'normAutofit' || c.name === 'noAutofit' || c.name === 'spAutoFit'))
  const vert = bp('vert')
  return {
    paras,
    anchor: anchor === 'ctr' ? 'middle' : anchor === 'b' ? 'bottom' : 'top',
    anchorCenter: bp('anchorCtr') === '1',
    inset: [ins('lIns', 91440), ins('tIns', 45720), ins('rIns', 91440), ins('bIns', 45720)],
    wrap: bp('wrap') !== 'none',
    vertical: vert === 'vert' || vert === 'wordArtVert' ? 'vert' : vert === 'vert270' ? 'vert270' : vert === 'eaVert' || vert === 'mongolianVert' ? 'eaVert' : 'horz',
    scale: autofit?.name === 'normAutofit' ? int(autofit, 'fontScale', 100_000) / 100_000 : 1,
    lineReduce: autofit?.name === 'normAutofit' ? int(autofit, 'lnSpcReduction', 0) / 100_000 : 0,
    columns: Math.max(1, Math.min(16, parseInt(bp('numCol') ?? '1', 10) || 1)),
    upright: bp('upright') === '1',
  }
}

// ── shapes ─────────────────────────────────────────────────────────────────

function nvProps(sp: XNode): XNode | undefined {
  const nv = sp.children.find((c) => c.name.startsWith('nv'))
  return child(nv, 'cNvPr')
}

function inheritedXfrm(ctx: Ctx, ph: { type: string; idx: string | undefined } | null): XNode | undefined {
  if (!ph) return undefined
  const l = ctx.layout ? findPh(ctx.layout.phs, ph.type, ph.idx) : undefined
  const lx = path(l?.sp, 'spPr', 'xfrm')
  if (lx) return lx
  const m = findPh(ctx.master.phs, ph.type, ph.idx, true)
  return path(m?.sp, 'spPr', 'xfrm')
}

function inheritedBodyPr(ctx: Ctx, ph: { type: string; idx: string | undefined } | null): (XNode | undefined)[] {
  if (!ph) return []
  const m = findPh(ctx.master.phs, ph.type, ph.idx, true)
  const l = ctx.layout ? findPh(ctx.layout.phs, ph.type, ph.idx) : undefined
  return [path(m?.sp, 'txBody', 'bodyPr'), path(l?.sp, 'txBody', 'bodyPr')]
}

function readShape(sp: XNode, ctx: Ctx, t: Xform, groupFill: Fill | null | undefined): El | null {
  const ph = phOf(sp)
  if (ph && !ctx.drawPlaceholders) return null
  const spPr = child(sp, 'spPr')
  const box = boxOf(child(spPr, 'xfrm'), t) ?? boxOf(inheritedXfrm(ctx, ph), t)
  if (!box) return null
  const style = child(sp, 'style')
  const ref = styleRef(child(style, 'fillRef'), ctx.theme.fills, ctx)
  let fill = fillOf(spPr, ctx)
  if (fill === undefined && child(spPr, 'grpFill')) fill = groupFill
  if (fill === undefined && ref) fill = fillOf({ name: 'x', attrs: {}, text: '', children: [ref.node] }, ctx, ref.ph)
  // A placeholder with no fill of its own takes its layout's, as PowerPoint does.
  if (fill === undefined && ph) {
    const l = ctx.layout ? findPh(ctx.layout.phs, ph.type, ph.idx) : undefined
    fill = fillOf(child(l?.sp, 'spPr'), ctx)
  }
  const lref = styleRef(child(style, 'lnRef'), ctx.theme.lines, ctx)
  const baseLine = lref ? lineOf(lref.node, ctx, lref.ph) : undefined
  const line = lineOf(child(spPr, 'ln'), ctx, undefined, baseLine ?? undefined)
  const eref = styleRef(child(style, 'effectRef'), ctx.theme.effects, ctx)
  const shadow = shadowOf(child(spPr, 'effectLst'), ctx) ?? (child(spPr, 'effectLst') ? null : eref ? shadowOf(child(eref.node, 'effectLst'), ctx, eref.ph) : null)
  const nv = nvProps(sp)
  const text = readBody(child(sp, 'txBody'), ctx, ph, { fontRef: child(style, 'fontRef') }, inheritedBodyPr(ctx, ph))
  const txXfrm = child(sp, 'txXfrm')
  // A placeholder with nothing typed into it is the layout's prompt, which a
  // slide show does not draw.
  if (ph && !fill && !line && (!text || text.paras.every((p) => !p.runs.some((r) => r.text.trim())))) return null
  return {
    kind: 'shape',
    id: nv?.attrs.id ?? '',
    name: safeText(nv?.attrs.name ?? ''),
    box,
    geo: geometry(spPr, box.w, box.h),
    fill: fill ?? null,
    line: line ?? null,
    text,
    shadow,
    textBox: txXfrm ? (boxOf(txXfrm, t) ?? undefined) : undefined,
    link: linkOf(child(nv, 'hlinkClick'), ctx),
  }
}

function readPicture(pic: XNode, ctx: Ctx, t: Xform): El | null {
  const ph = phOf(pic)
  const spPr = child(pic, 'spPr')
  const box = boxOf(child(spPr, 'xfrm'), t) ?? boxOf(inheritedXfrm(ctx, ph), t)
  if (!box) return null
  const blipFill = child(pic, 'blipFill')
  const blip = child(blipFill, 'blip')
  const id = blip?.attrs['r:embed']
  const rel = id ? ctx.rels.get(id) : undefined
  let media: string | null = null
  let format = ''
  if (!id && blip?.attrs['r:link']) {
    format = 'linked'
    skip(ctx, 'linked')
  } else if (rel && !rel.external && ctx.pkg.has(rel.target)) {
    format = ext(rel.target)
    if (MIME[format]) {
      media = rel.target
      ctx.media.add(media)
    } else skip(ctx, format || 'picture')
  }
  const src = child(blipFill, 'srcRect')
  const nvPr = path(pic.children.find((c) => c.name.startsWith('nv')), 'nvPr')
  const movie = child(nvPr, 'videoFile') || child(nvPr, 'quickTimeFile') ? 'video' : child(nvPr, 'audioFile') || child(nvPr, 'wavAudioFile') ? 'audio' : null
  const nv = nvProps(pic)
  const prst = child(spPr, 'prstGeom')?.attrs.prst
  return {
    kind: 'picture',
    id: nv?.attrs.id ?? '',
    name: safeText(nv?.attrs.name ?? ''),
    box,
    media,
    format,
    crop: { l: int(src, 'l', 0) / 100_000, t: int(src, 't', 0) / 100_000, r: int(src, 'r', 0) / 100_000, b: int(src, 'b', 0) / 100_000 },
    geo: child(spPr, 'custGeom') || (prst && prst !== 'rect') ? geometry(spPr, box.w, box.h) : null,
    line: lineOf(child(spPr, 'ln'), ctx) ?? null,
    alt: safeText(nv?.attrs.descr ?? nv?.attrs.title ?? ''),
    movie,
    link: linkOf(child(nv, 'hlinkClick'), ctx),
  }
}

// ── tables ─────────────────────────────────────────────────────────────────

interface CellStyle {
  fill?: Fill | null
  bold?: boolean
  color?: string
  borders: { l?: Line; r?: Line; t?: Line; b?: Line; h?: Line; v?: Line }
}

/** A resolved colour as the XML it came from: `rgb(r g b / a)` back to an srgbClr in a holder. */
function cssColorNode(c: string): XNode | undefined {
  const m = /^rgb\((\d+) (\d+) (\d+)(?: \/ ([\d.]+))?\)$/.exec(c)
  if (!m) return undefined
  const hex = [m[1], m[2], m[3]].map((v) => (+v).toString(16).padStart(2, '0')).join('')
  const alpha: XNode[] = m[4] !== undefined ? [{ name: 'alpha', attrs: { val: String(Math.round(+m[4] * 100_000)) }, text: '', children: [] }] : []
  return { name: 'fontRef', attrs: {}, text: '', children: [{ name: 'srgbClr', attrs: { val: hex }, text: '', children: alpha }] }
}

function readCellStyle(part: XNode | undefined, ctx: Ctx): CellStyle | null {
  if (!part) return null
  const tx = child(part, 'tcTxStyle')
  const tc = child(part, 'tcStyle')
  const out: CellStyle = { borders: {} }
  if (tx) {
    const b = tx.attrs.b
    if (b === 'on') out.bold = true
    if (b === 'off') out.bold = false
    const c = colorIn(tx, ctx) ?? colorIn(child(tx, 'fontRef'), ctx)
    if (c) out.color = css(c)
  }
  if (tc) {
    const f = fillOf(child(tc, 'fill'), ctx)
    if (f !== undefined) out.fill = f
    else {
      const ref = styleRef(child(tc, 'fillRef'), ctx.theme.fills, ctx)
      if (ref) out.fill = fillOf({ name: 'x', attrs: {}, text: '', children: [ref.node] }, ctx, ref.ph) ?? null
    }
    const bdr = child(tc, 'tcBdr')
    const side = (name: string) => {
      const s = child(bdr, name)
      const ln = child(s, 'ln')
      if (ln) return lineOf(ln, ctx) ?? undefined
      const ref = styleRef(child(s, 'lnRef'), ctx.theme.lines, ctx)
      return ref ? (lineOf(ref.node, ctx, ref.ph) ?? undefined) : undefined
    }
    out.borders = { l: side('left'), r: side('right'), t: side('top'), b: side('bottom'), h: side('insideH'), v: side('insideV') }
  }
  return out
}

/**
 * Medium Style 2 - Accent 1, PowerPoint's default, which a file names by id
 * and does not define when it is the default: the header row in the accent
 * with white bold text, banded rows in two tints of it, white rules.
 */
function builtinTableStyle(ctx: Ctx): Record<string, CellStyle> {
  const accent = resolveColor({ name: 'schemeClr', attrs: { val: 'accent1' }, text: '', children: [] }, ctx.pal)!
  const tint = (v: number) =>
    css(resolveColor({ name: 'schemeClr', attrs: { val: 'accent1' }, text: '', children: [{ name: 'tint', attrs: { val: String(v) }, text: '', children: [] }] }, ctx.pal))!
  const white: Line = { color: css(resolveColor({ name: 'schemeClr', attrs: { val: 'lt1' }, text: '', children: [] }, ctx.pal))!, width: 1.33 }
  const dark = css(resolveColor({ name: 'schemeClr', attrs: { val: 'dk1' }, text: '', children: [] }, ctx.pal))!
  return {
    wholeTbl: { fill: { type: 'solid', color: tint(20000) }, color: dark, borders: { l: white, r: white, t: white, b: white, h: white, v: white } },
    band1H: { fill: { type: 'solid', color: tint(40000) }, borders: {} },
    band1V: { fill: { type: 'solid', color: tint(40000) }, borders: {} },
    firstRow: { fill: { type: 'solid', color: css(accent)! }, bold: true, color: white.color, borders: { b: { ...white, width: 4 } } },
    lastRow: { fill: { type: 'solid', color: css(accent)! }, bold: true, color: white.color, borders: { t: { ...white, width: 4 } } },
    firstCol: { fill: { type: 'solid', color: css(accent)! }, bold: true, color: white.color, borders: {} },
    lastCol: { fill: { type: 'solid', color: css(accent)! }, bold: true, color: white.color, borders: {} },
  }
}

/** The two built-in styles that are an absence of one. */
const NO_STYLE = '{2D5ABB26-0587-4C30-8999-92F81FD0307C}'
const NO_STYLE_GRID = '{5940675A-B579-460E-94D1-54222C63F5DA}'

function readTable(tbl: XNode, box: Box, ctx: Ctx, id: string, name: string): El {
  const tblPr = child(tbl, 'tblPr')
  const cols = children(child(tbl, 'tblGrid'), 'gridCol').map((c) => px(int(c, 'w', 0)))
  // The table's style, or PowerPoint's own default when the file names a
  // style it does not define -- which is what a file does for the built-in
  // styles. A table with no style id has no style. The list's `def` is the style a
  // table inserted next is given, not one a table without an id has: drawn
  // with it, a table from Google Slides or a script got PowerPoint's blue.
  const styleId = child(tblPr, 'tableStyleId')?.text.trim() || NO_STYLE
  const node = styleId ? ctx.tableStyles.get(styleId) : undefined
  const parts: Record<string, CellStyle | null> = {}
  if (node) {
    for (const k of ['wholeTbl', 'band1H', 'band2H', 'band1V', 'band2V', 'firstRow', 'lastRow', 'firstCol', 'lastCol']) parts[k] = readCellStyle(child(node, k), ctx)
  } else if (styleId === NO_STYLE_GRID) {
    const grid: Line = { color: css(resolveColor({ name: 'schemeClr', attrs: { val: 'tx1' }, text: '', children: [] }, ctx.pal))!, width: 1.33 }
    parts.wholeTbl = { borders: { l: grid, r: grid, t: grid, b: grid, h: grid, v: grid } }
  } else if (styleId !== NO_STYLE) {
    Object.assign(parts, builtinTableStyle(ctx))
  }
  const flag = (k: string) => bool(tblPr, k) ?? false
  const trs = children(tbl, 'tr')
  const rows: { h: number; cells: Cell[] }[] = []
  trs.forEach((tr, ri) => {
    const cells: Cell[] = []
    const tcs = children(tr, 'tc')
    const nCols = tcs.length
    tcs.forEach((tc, ci) => {
      const layers: CellStyle[] = []
      const add = (k: string) => parts[k] && layers.push(parts[k]!)
      add('wholeTbl')
      const bodyRow = ri - (flag('firstRow') ? 1 : 0)
      if (flag('bandRow') && bodyRow >= 0) add(bodyRow % 2 === 0 ? 'band1H' : 'band2H')
      const bodyCol = ci - (flag('firstCol') ? 1 : 0)
      if (flag('bandCol') && bodyCol >= 0) add(bodyCol % 2 === 0 ? 'band1V' : 'band2V')
      if (flag('firstCol') && ci === 0) add('firstCol')
      if (flag('lastCol') && ci === nCols - 1) add('lastCol')
      if (flag('firstRow') && ri === 0) add('firstRow')
      if (flag('lastRow') && ri === trs.length - 1) add('lastRow')
      const st: CellStyle = { borders: {} }
      for (const l of layers) {
        if (l.fill !== undefined) st.fill = l.fill
        if (l.bold !== undefined) st.bold = l.bold
        if (l.color !== undefined) st.color = l.color
        st.borders = { ...st.borders, ...Object.fromEntries(Object.entries(l.borders).filter(([, v]) => v)) }
      }
      const tcPr = child(tc, 'tcPr')
      const own = fillOf(tcPr, ctx)
      const side = (name: string, inner: Line | undefined, edge: boolean, fallback: Line | undefined) => {
        const ln = child(tcPr, name)
        if (ln) return lineOf(ln, ctx) ?? undefined
        return edge ? fallback : (inner ?? fallback)
      }
      const txBody = child(tc, 'txBody')
      const bodyPr: XNode = {
        name: 'bodyPr',
        attrs: {
          lIns: tcPr?.attrs.marL ?? '91440',
          rIns: tcPr?.attrs.marR ?? '91440',
          tIns: tcPr?.attrs.marT ?? '45720',
          bIns: tcPr?.attrs.marB ?? '45720',
          ...(tcPr?.attrs.anchor ? { anchor: tcPr.attrs.anchor } : {}),
          ...(tcPr?.attrs.vert ? { vert: tcPr.attrs.vert } : {}),
        },
        text: '',
        children: [],
      }
      cells.push({
        // The table style's text colour sits where a shape's fontRef does,
        // above the masters and under the cell's own lists: the master's
        // otherStyle says tx1 in every file PowerPoint writes, and a last
        // resort below it was black on the accent header.
        text: readBody(txBody, ctx, null, { cell: { bold: st.bold }, fontRef: st.color ? cssColorNode(st.color) : undefined }, [bodyPr]),
        fill: own !== undefined ? own : (st.fill ?? null),
        borders: {
          l: side('lnL', st.borders.v, ci === 0, st.borders.l),
          r: side('lnR', st.borders.v, ci === nCols - 1, st.borders.r),
          t: side('lnT', st.borders.h, ri === 0, st.borders.t),
          b: side('lnB', st.borders.h, ri === trs.length - 1, st.borders.b),
        },
        colSpan: Math.max(1, int(tc, 'gridSpan', 1)),
        rowSpan: Math.max(1, int(tc, 'rowSpan', 1)),
        merged: bool(tc, 'hMerge') === true || bool(tc, 'vMerge') === true,
      })
    })
    rows.push({ h: px(int(tr, 'h', 0)), cells })
  })
  return { kind: 'table', id, name, box, cols, rows }
}

// ── charts ─────────────────────────────────────────────────────────────────

function cachePoints(ref: XNode | undefined): { idx: number; v: string }[] {
  if (!ref) return []
  const cache = child(ref, 'strRef') ?? child(ref, 'numRef') ?? child(ref, 'multiLvlStrRef')
  const holder = cache
    ? (child(cache, 'strCache') ?? child(cache, 'numCache') ?? path(cache, 'multiLvlStrCache', 'lvl'))
    : (child(ref, 'strLit') ?? child(ref, 'numLit'))
  return children(holder, 'pt').map((p) => ({ idx: int(p, 'idx', 0), v: child(p, 'v')?.text ?? '' }))
}

function richText(n: XNode | undefined): string {
  return descendants(n, 't')
    .map((t) => t.text)
    .join('')
}

async function readChart(part: string, ctx: Ctx): Promise<Chart | null> {
  const x = await ctx.pkg.xml(part)
  const chartN = child(x, 'chart')
  const plot = child(chartN, 'plotArea')
  if (!plot) return null
  const kinds: Record<string, Chart['type']> = {
    barChart: 'bar', bar3DChart: 'bar', lineChart: 'line', line3DChart: 'line', areaChart: 'area', area3DChart: 'area',
    pieChart: 'pie', pie3DChart: 'pie', ofPieChart: 'pie', doughnutChart: 'doughnut', scatterChart: 'scatter', radarChart: 'radar', bubbleChart: 'scatter',
  }
  const first = plot.children.find((c) => kinds[c.name])
  if (!first) {
    skip(ctx, 'chart')
    return null
  }
  let type = kinds[first.name]
  if (type === 'bar' && child(first, 'barDir')?.attrs.val !== 'bar') type = 'column'
  const g = child(first, 'grouping')?.attrs.val
  const grouping: Chart['grouping'] = g === 'stacked' ? 'stacked' : g === 'percentStacked' ? 'percentStacked' : g === 'clustered' ? 'clustered' : 'standard'
  const accents = ['accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6']
  const accent = (i: number) => {
    const base = resolveColor({ name: 'schemeClr', attrs: { val: accents[i % 6] }, text: '', children: [] }, ctx.pal)!
    // Past six, the accents again, darker, as Office does.
    const round = Math.floor(i / 6)
    return css(round ? { ...base, r: Math.round(base.r * 0.7 ** round), g: Math.round(base.g * 0.7 ** round), b: Math.round(base.b * 0.7 ** round) } : base)!
  }
  const series: (Series & { order: number })[] = []
  let categories: string[] = []
  // Every chart group in the plot area, so a bar-and-line combo keeps both.
  for (const group of plot.children.filter((c) => kinds[c.name])) {
    const gk = kinds[group.name]
    const kind = gk === type || (gk === 'bar' && type === 'column') ? undefined : gk === 'bar' ? 'bar' : gk === 'line' || gk === 'area' ? gk : undefined
    for (const ser of children(group, 'ser')) {
      // Each series is capped at 10,000 points; this caps how many there
      // are. A legend of more than a few dozen is not read by anybody.
      if (series.length >= 64) {
        ctx.skipped.limit = (ctx.skipped.limit ?? 0) + 1
        break
      }
      const i = series.length
      const sp = child(ser, 'spPr')
      const solid = fillOf(sp, ctx)
      const lnColor = lineOf(child(sp, 'ln'), ctx)?.color
      const color = (type === 'line' || type === 'scatter' || type === 'radar' ? lnColor : undefined) ?? (solid?.type === 'solid' ? solid.color : undefined) ?? lnColor ?? accent(i)
      const vals = cachePoints(child(ser, 'val') ?? child(ser, 'yVal'))
      const cats = cachePoints(child(ser, 'cat') ?? child(ser, 'xVal'))
      const xNode = gk === 'scatter' ? child(ser, 'xVal') : undefined
      const n = Math.max(vals.reduce((m, p) => Math.max(m, p.idx + 1), 0), cats.reduce((m, p) => Math.max(m, p.idx + 1), 0))
      const values: (number | null)[] = Array.from({ length: Math.min(n, 10_000) }, () => null)
      for (const p of vals) if (p.idx < values.length) values[p.idx] = Number.isFinite(parseFloat(p.v)) ? parseFloat(p.v) : null
      if (categories.length === 0 && cats.length) {
        categories = Array.from({ length: values.length }, () => '')
        for (const p of cats) if (p.idx < categories.length) categories[p.idx] = safeText(p.v)
      }
      const points: string[] = []
      if (type === 'pie' || type === 'doughnut') {
        const vary = child(group, 'varyColors')?.attrs.val !== '0'
        for (let k = 0; k < values.length; k++) points.push(vary ? accent(k) : color)
        for (const dpt of children(ser, 'dPt')) {
          const k = int(child(dpt, 'idx'), 'val', -1)
          const f = fillOf(child(dpt, 'spPr'), ctx)
          if (k >= 0 && k < points.length && f?.type === 'solid') points[k] = f.color
        }
      }
      const serName = safeText(richText(child(ser, 'tx')) || cachePoints(child(ser, 'tx'))[0]?.v || child(child(ser, 'tx'), 'v')?.text || `Series ${i + 1}`)
      const one: Series & { order: number } = { name: serName, values, color, points, order: int(child(ser, 'order'), 'val', i) }
      if (kind) one.kind = kind
      if (xNode && cats.length && cats.every((p) => Number.isFinite(parseFloat(p.v)))) {
        one.x = values.map(() => null)
        for (const p of cats) if (p.idx < one.x.length) one.x[p.idx] = parseFloat(p.v)
      }
      series.push(one)
    }
  }
  // In the order the file gives them, which is not always the order written.
  series.sort((a, b) => a.order - b.order)
  const catAx = child(plot, 'catAx') ?? child(plot, 'dateAx')
  const reverse = path(catAx, 'scaling', 'orientation')?.attrs.val === 'maxMin'
  const titleN = child(chartN, 'title')
  const deleted = child(chartN, 'autoTitleDeleted')?.attrs.val === '1'
  const rawTitle = titleN ? richText(titleN) || (series.length === 1 ? series[0].name : null) : deleted ? null : null
  const title = rawTitle !== null ? safeText(rawTitle) : null
  const legend = child(chartN, 'legend')
  const pos = child(legend, 'legendPos')?.attrs.val
  const ink = resolveColor({ name: 'schemeClr', attrs: { val: 'tx1' }, text: '', children: [] }, ctx.pal)!
  return {
    type,
    grouping,
    title,
    categories,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    series: series.map(({ order, ...rest }) => rest),
    ...(reverse ? { reverse } : {}),
    legend: legend ? ((pos === 'l' || pos === 't' || pos === 'b' || pos === 'r' ? pos : 'r') as Chart['legend']) : null,
    ink: css(ink)!,
  }
}

// ── the tree ───────────────────────────────────────────────────────────────

/** The child of an mc:AlternateContent to read: the Fallback, which is in the
 *  base vocabulary, when it has anything in it. */
function alternate(ac: XNode): XNode[] {
  const fb = child(ac, 'Fallback')
  if (fb && fb.children.length) return fb.children
  return child(ac, 'Choice')?.children ?? []
}

async function readTree(tree: XNode | undefined, ctx: Ctx, t: Xform, groupFill: Fill | null | undefined, out: El[], depth = 0): Promise<void> {
  if (!tree || depth > 32) return
  const items = tree.children.flatMap((c) => (c.name === 'AlternateContent' ? alternate(c) : [c]))
  for (let k = 0; k < items.length; k++) {
    const n = items[k]
    if (out.length > 4000 || ctx.budget.left <= 0) {
      ctx.skipped.limit = (ctx.skipped.limit ?? 0) + items.length - k
      return
    }
    ctx.budget.left -= 1
    switch (n.name) {
      case 'sp':
      case 'cxnSp': {
        const el = readShape(n, ctx, t, groupFill)
        if (el) out.push(el)
        break
      }
      case 'pic': {
        const el = readPicture(n, ctx, t)
        if (el) out.push(el)
        break
      }
      case 'grpSp': {
        const gPr = child(n, 'grpSpPr')
        const xfrm = child(gPr, 'xfrm')
        const box = boxOf(xfrm, t)
        if (!box) {
          // A group with no transform is a group of shapes in its parent's frame.
          await readTree(n, ctx, t, groupFill, out, depth + 1)
          break
        }
        const chOff = child(xfrm, 'chOff')
        const chExt = child(xfrm, 'chExt')
        const ecx = int(child(xfrm, 'ext'), 'cx', 0)
        const ecy = int(child(xfrm, 'ext'), 'cy', 0)
        const ccx = int(chExt, 'cx', ecx) || 1
        const ccy = int(chExt, 'cy', ecy) || 1
        const inner: Xform = {
          ox: int(chOff, 'x', int(child(xfrm, 'off'), 'x', 0)),
          oy: int(chOff, 'y', int(child(xfrm, 'off'), 'y', 0)),
          sx: (ecx / ccx) * (1 / EMU_PX),
          sy: (ecy / ccy) * (1 / EMU_PX),
        }
        const kids: El[] = []
        const gf = fillOf(gPr, ctx)
        await readTree(n, ctx, inner, gf === undefined ? groupFill : gf, kids, depth + 1)
        const nv = nvProps(n)
        if (kids.length) out.push({ kind: 'group', id: nv?.attrs.id ?? '', name: safeText(nv?.attrs.name ?? ''), box, children: kids })
        break
      }
      case 'graphicFrame': {
        const box = boxOf(child(n, 'xfrm'), t)
        if (!box) break
        const nv = nvProps(n)
        const id = nv?.attrs.id ?? ''
        const name = safeText(nv?.attrs.name ?? '')
        const data = path(n, 'graphic', 'graphicData')
        const uri = data?.attrs.uri ?? ''
        if (uri.endsWith('/table')) {
          const tbl = child(data, 'tbl')
          if (tbl) out.push(readTable(tbl, box, ctx, id, name))
        } else if (uri.endsWith('/chart')) {
          const rid = child(data, 'chart')?.attrs['r:id']
          const rel = rid ? ctx.rels.get(rid) : undefined
          const chart = rel && !rel.external ? await readChart(rel.target, ctx).catch(() => null) : null
          out.push({ kind: 'chart', id, name, box, chart })
        } else if (uri.endsWith('/diagram')) {
          // SmartArt: the drawing PowerPoint saved of it, in the frame's space.
          const dm = child(data, 'relIds')?.attrs['r:dm']
          const dmRel = dm ? ctx.rels.get(dm) : undefined
          let drawing: string | undefined
          if (dmRel && !dmRel.external) {
            const dmX = await ctx.pkg.xml(dmRel.target)
            const relId = descendants(dmX, 'dataModelExt')[0]?.attrs.relId
            const r = relId ? ctx.rels.get(relId) : undefined
            if (r && !r.external) drawing = r.target
          }
          drawing ??= relOfType(ctx.rels, REL.diagramDrawing)?.target
          const dx = drawing ? await ctx.pkg.xml(drawing) : null
          const tree = child(dx, 'spTree')
          if (tree) {
            const kids: El[] = []
            const dctx: Ctx = { ...ctx, part: drawing!, rels: await ctx.pkg.rels(drawing!) }
            await readTree(tree, dctx, { ox: 0, oy: 0, sx: 1 / EMU_PX, sy: 1 / EMU_PX }, undefined, kids, depth + 1)
            out.push({ kind: 'group', id, name, box, children: kids })
          } else {
            skip(ctx, 'diagram')
            out.push({ kind: 'other', id, name, box, label: 'SmartArt' })
          }
        } else if (uri.endsWith('/ole') || child(data, 'oleObj')) {
          // An embedded object carries a picture of itself.
          const ole = child(data, 'oleObj') ?? descendants(data, 'oleObj')[0]
          const pic = descendants(ole, 'pic')[0]
          if (pic) {
            const el = readPicture({ ...pic, children: [...pic.children.filter((c) => c.name !== 'spPr'), { name: 'spPr', attrs: {}, text: '', children: [child(n, 'xfrm') ?? { name: 'xfrm', attrs: {}, text: '', children: [] }] }] }, ctx, t)
            if (el) out.push(el)
          } else {
            skip(ctx, 'object')
            out.push({ kind: 'other', id, name, box, label: safeText(ole?.attrs.progId ?? 'OLE') })
          }
        } else {
          skip(ctx, 'object')
          out.push({ kind: 'other', id, name, box, label: safeText(name || 'object') })
        }
        break
      }
      case 'contentPart':
        skip(ctx, 'ink')
        break
    }
  }
}

function background(cSld: XNode | undefined, ctx: Ctx): Fill | null | undefined {
  const bg = child(cSld, 'bg')
  if (!bg) return undefined
  const bgPr = child(bg, 'bgPr')
  if (bgPr) return fillOf(bgPr, ctx)
  const ref = child(bg, 'bgRef')
  if (ref) {
    const r = styleRef(ref, ctx.theme.bgFills, ctx)
    if (r) return fillOf({ name: 'x', attrs: {}, text: '', children: [r.node] }, ctx, r.ph)
    const c = colorIn(ref, ctx)
    return c ? { type: 'solid', color: css(c)! } : undefined
  }
  return undefined
}

function clrMap(n: XNode | undefined): Record<string, string> {
  return n ? { ...n.attrs } : { bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2' }
}

// ── the deck ───────────────────────────────────────────────────────────────

export async function readPptx(buf: Uint8Array, limits: Limits = LIMITS): Promise<Deck> {
  let pkg: Pkg
  try {
    pkg = new Pkg(buf, limits)
  } catch (e) {
    throw new DeckError(e instanceof Error ? e.message : String(e))
  }
  const presPart = 'ppt/presentation.xml'
  const pres = await pkg.xml(presPart).catch((e: unknown) => {
    throw new DeckError(e instanceof Error ? e.message : String(e))
  })
  if (!pres) throw new DeckError('there is no ppt/presentation.xml')
  const presRels = await pkg.rels(presPart)
  const sz = child(pres, 'sldSz')
  // PowerPoint's own range, one inch to 56: a slide of nothing, or of one
  // EMU, made every scale infinite.
  const side = (v: number, d: number) => (Number.isFinite(v) && v > 0 ? Math.min(Math.max(v, 914_400), 51_206_400) : d)
  const width = px(side(int(sz, 'cx', 12_192_000), 12_192_000))
  const height = px(side(int(sz, 'cy', 6_858_000), 6_858_000))
  const slideParts: { part: string }[] = []
  const listed = new Set<string>()
  for (const s of children(child(pres, 'sldIdLst'), 'sldId')) {
    const rel = presRels.get(s.attrs['r:id'] ?? '')
    // Once each: one slide listed three thousand times is one slide.
    if (rel && !rel.external && pkg.has(rel.target) && !listed.has(rel.target)) {
      listed.add(rel.target)
      slideParts.push({ part: rel.target })
    }
    if (slideParts.length >= limits.slides) break
  }
  const slideIndex = new Map(slideParts.map((s, i) => [s.part, i]))
  const defaults = child(pres, 'defaultTextStyle')

  const tableStyles = new Map<string, XNode>()
  const tsRel = relOfType(presRels, REL.tableStyles)
  const ts = tsRel ? await pkg.xml(tsRel.target).catch(() => null) : null
  for (const s of children(ts, 'tblStyle')) if (s.attrs.styleId) tableStyles.set(s.attrs.styleId, s)
  // The list itself under the empty id, for its `def`.
  if (ts) tableStyles.set('', ts)

  const masters = new Map<string, Promise<Master>>()
  const layouts = new Map<string, Promise<Layout>>()
  const loadMaster = (part: string) => {
    let p = masters.get(part)
    if (!p) {
      p = (async () => {
        const x = await pkg.xml(part)
        const rels = await pkg.rels(part)
        const themeRel = relOfType(rels, REL.theme)
        const theme = readTheme(themeRel ? await pkg.xml(themeRel.target) : null)
        const cSld = child(x, 'cSld')
        const tx = child(x, 'txStyles')
        return {
          part,
          theme,
          map: clrMap(child(x, 'clrMap')),
          tree: child(cSld, 'spTree'),
          bg: cSld,
          phs: placeholders(child(cSld, 'spTree')),
          title: child(tx, 'titleStyle'),
          body: child(tx, 'bodyStyle'),
          other: child(tx, 'otherStyle'),
          rels,
        }
      })()
      masters.set(part, p)
    }
    return p
  }
  const loadLayout = (part: string) => {
    let p = layouts.get(part)
    if (!p) {
      p = (async () => {
        const x = await pkg.xml(part)
        const rels = await pkg.rels(part)
        const mRel = relOfType(rels, REL.master)
        if (!mRel) throw new DeckError(`${part} names no master`)
        const master = await loadMaster(mRel.target)
        const cSld = child(x, 'cSld')
        const ovr = path(x, 'clrMapOvr', 'overrideClrMapping')
        return {
          part,
          master,
          tree: child(cSld, 'spTree'),
          bg: cSld,
          phs: placeholders(child(cSld, 'spTree')),
          showMasterSp: x?.attrs.showMasterSp !== '0',
          map: ovr ? clrMap(ovr) : null,
          rels,
        }
      })()
      layouts.set(part, p)
    }
    return p
  }

  const media = new Set<string>()
  const skipped: Record<string, number> = {}
  const budget = { left: limits.elements }
  const slides: Slide[] = []
  // A master's and a layout's art is the same under every slide that shows
  // it in the same colours: read once, and shared.
  const decor = new Map<string, El[]>()
  const decorOf = async (tree: XNode | undefined, ctx: Ctx): Promise<El[]> => {
    const k = `${ctx.part}\n${JSON.stringify(ctx.pal.map)}`
    let els = decor.get(k)
    if (!els) {
      els = []
      await readTree(tree, ctx, ROOT, undefined, els)
      decor.set(k, els)
    }
    return els
  }
  for (let i = 0; i < slideParts.length; i++) {
    const part = slideParts[i].part
    const x = await pkg.xml(part)
    if (!x) continue
    const rels = await pkg.rels(part)
    const lRel = relOfType(rels, REL.layout)
    const layout = lRel ? await loadLayout(lRel.target) : null
    let master: Master
    if (layout) master = layout.master
    else {
      // A slide with no layout: the presentation's first master.
      const mRel = relOfType(presRels, REL.master)
      if (!mRel) throw new DeckError('the deck has no slide master')
      master = await loadMaster(mRel.target)
    }
    const ovr = path(x, 'clrMapOvr', 'overrideClrMapping')
    const pal: Palette = { scheme: master.theme.scheme, map: ovr ? clrMap(ovr) : (layout?.map ?? master.map) }
    const pieces: TextPiece[] = []
    const base: Omit<Ctx, 'part' | 'rels' | 'drawPlaceholders'> = {
      pkg,
      theme: master.theme,
      pal,
      master,
      layout,
      defaults,
      slideIndex,
      slideNo: i,
      slideCount: slideParts.length,
      media,
      skipped,
      budget,
      pieces,
      tableStyles,
    }
    const cSld = child(x, 'cSld')
    const elements: El[] = []
    const showLayoutSp = x.attrs.showMasterSp !== '0'
    // Master, then layout, then the slide: each drawn under the next, and
    // the first two without their placeholders. Their text is not the
    // slide's, so it does not count for find.
    const decorPieces: TextPiece[] = []
    if (showLayoutSp && (layout?.showMasterSp ?? true)) {
      elements.push(...(await decorOf(master.tree, { ...base, pieces: decorPieces, decor: true, part: master.part, rels: master.rels, drawPlaceholders: false })))
    }
    if (showLayoutSp && layout) {
      elements.push(...(await decorOf(layout.tree, { ...base, pieces: decorPieces, decor: true, part: layout.part, rels: layout.rels, drawPlaceholders: false })))
    }
    const ctx: Ctx = { ...base, part, rels, drawPlaceholders: true }
    // Titles first in the pieces, so the outline reads title, then body.
    await readTree(child(cSld, 'spTree'), ctx, ROOT, undefined, elements)
    const bg =
      background(cSld, ctx) ??
      (layout ? background(layout.bg, { ...ctx, rels: layout.rels }) : undefined) ??
      background(master.bg, { ...ctx, rels: master.rels }) ?? { type: 'solid' as const, color: css(resolveColor({ name: 'schemeClr', attrs: { val: 'bg1' }, text: '', children: [] }, pal))! }
    let title = ''
    for (const sp of children(child(cSld, 'spTree'), 'sp')) {
      const ph = phOf(sp)
      if (ph && (ph.type === 'title' || ph.type === 'ctrTitle')) {
        // Runs joined as they are, paragraphs with a space: a word split
        // into two runs by a spelling mark is still one word.
        title = safeText(
          children(child(sp, 'txBody'), 'p')
            .map((p) => descendants(p, 't').map((t) => t.text).join(''))
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim(),
        )
        break
      }
    }
    let notes = ''
    const nRel = relOfType(rels, REL.notes)
    if (nRel) {
      const nx = await pkg.xml(nRel.target).catch(() => null)
      for (const sp of descendants(nx, 'sp')) {
        const ph = phOf(sp)
        if (ph?.type === 'body') {
          notes = safeBody(
            children(child(sp, 'txBody'), 'p')
              .map((p) => p.children.map((r) => (r.name === 'br' ? '\n' : descendants(r, 't').map((t) => t.text).join(''))).join(''))
              .join('\n')
              .trim(),
          )
          break
        }
      }
    }
    slides.push({
      part,
      hidden: x.attrs.show === '0',
      background: bg ?? { type: 'solid', color: '#ffffff' },
      elements,
      title,
      pieces,
      notes,
    })
  }

  // The pictures, each inflated once, under one budget for them all.
  const blobs = new Map<string, Blob | string>()
  let total = 0
  for (const part of media) {
    const entry = pkg.entries.get(part)
    if (!entry) continue
    if (total + entry.size > limits.mediaTotal) {
      skipped.budget = (skipped.budget ?? 0) + 1
      continue
    }
    try {
      const bytes = await pkg.bytes(part, limits.media)
      total += bytes.length
      const mime = MIME[ext(part)]
      if (mime === 'image/svg+xml') {
        const uri = sanitiseSvg(bytes)
        if (uri) blobs.set(part, uri)
        else skipped.svg = (skipped.svg ?? 0) + 1
      } else {
        blobs.set(part, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime }))
      }
    } catch {
      skipped.picture = (skipped.picture ?? 0) + 1
    }
  }
  return { width, height, slides, media: blobs, skipped }
}

/**
 * The deck as text, slide by slide: what Source shows, and what find and go
 * to line work on there.
 */
export function outline(deck: Deck, words: { slide: (n: number) => string; hidden: string; notes: string }): string {
  const out: string[] = []
  deck.slides.forEach((s, i) => {
    out.push(`# ${words.slide(i + 1)}${s.hidden ? ` (${words.hidden})` : ''}`)
    for (const p of s.pieces) if (p.text.trim()) out.push(p.text.replace(/\n/g, ' '))
    if (s.notes) {
      out.push('')
      out.push(`> ${words.notes}`)
      for (const l of s.notes.split('\n')) out.push(`> ${l}`)
    }
    out.push('')
  })
  return out.join('\n')
}
