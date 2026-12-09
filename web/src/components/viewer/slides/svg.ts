import { unescapeXml } from './xml'

/**
 * Turns an SVG from inside a .pptx into a self-contained `data:image/svg+xml;base64,...`
 * URI that can be drawn safely in `<img>` and CSS `background-image`.
 *
 * Two properties have to hold at once:
 *
 * 1. Animations keep playing. Both SMIL (`<animate>`, `<animateTransform>`,
 *    `<animateMotion>`, `<set>`) and CSS `@keyframes` run natively inside
 *    `<img src="data:image/svg+xml;base64,...">`.
 *
 * 2. Opening the image in a new tab never reaches the panel's origin or the
 *    network. A `blob:https://<panel-origin>/...` URL inherits the panel's
 *    origin when navigated to directly, so a `<script>` inside an unsanitised
 *    SVG blob becomes the signed-in owner. A `data:` URI runs in an opaque
 *    `null` origin instead, and sanitising the XML and CSS here removes
 *    scripts, event handlers, entity expansion, `<foreignObject>` and every
 *    external URL before the bytes ever reach the DOM.
 */

interface SvgEl {
  qname: string
  prefix: string
  localLower: string
  attrs: Map<string, string>
  children: (SvgEl | string)[]
}

const VALID_QNAME = /^[A-Za-z_][A-Za-z0-9._-]*(:[A-Za-z_][A-Za-z0-9._-]*)?$/
const SPACE = /\s/
const MAX_DEPTH = 256

const FORBIDDEN_TAGS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'meta',
  'base',
  'link',
  'audio',
  'video',
  'portal',
  'handler',
  'listener',
  'noscript',
  'template',
])

const SMIL_TAGS = new Set(['set', 'animate', 'animatetransform', 'animatemotion', 'animatecolor'])

const SMIL_FORBIDDEN_TARGETS = new Set([
  'href',
  'xlink:href',
  'src',
  'action',
  'formaction',
  'data',
  'codebase',
  'xml:base',
  'base',
  'sandbox',
  'srcdoc',
])

const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction'])

const FORBIDDEN_NS = new Set([
  'http://www.w3.org/1999/xhtml',
  'http://www.w3.org/1999/xsl/transform',
])

// eslint-disable-next-line no-control-regex
const FRAGMENT_RE = /^#[^\s"'()<>\\\u0000-\u001f\u007f]+$/
const RASTER_DATA_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp)(?:;[A-Za-z0-9=+._-\s]+)*,[A-Za-z0-9+/=%._~-\s]*$/i

function splitQName(q: string): { prefix: string; localLower: string } {
  const i = q.indexOf(':')
  return i < 0
    ? { prefix: '', localLower: q.toLowerCase() }
    : { prefix: q.slice(0, i).toLowerCase(), localLower: q.slice(i + 1).toLowerCase() }
}

function isSafeFragment(v: string): boolean {
  return FRAGMENT_RE.test(v)
}

function isSafeRasterData(v: string): boolean {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) return false
  return RASTER_DATA_RE.test(v)
}

function isSafeSvgUrl(raw: string): boolean {
  const v = raw.trim()
  if (!v) return false
  return isSafeFragment(v) || isSafeRasterData(v)
}

function decodeSvgBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes)
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes)
  }
  return new TextDecoder('utf-8').decode(bytes)
}

function readAttrs(s: string, into: Map<string, string>): void {
  const n = s.length
  let i = 0
  while (i < n) {
    while (i < n && SPACE.test(s[i])) i++
    const start = i
    while (i < n && s[i] !== '=' && !SPACE.test(s[i])) i++
    const name = s.slice(start, i)
    while (i < n && SPACE.test(s[i])) i++
    if (s[i] !== '=' || !name) {
      if (i === start) i++
      continue
    }
    i++
    while (i < n && SPACE.test(s[i])) i++
    const q = s[i]
    if (q !== '"' && q !== "'") continue
    const close = s.indexOf(q, i + 1)
    if (close < 0) return
    if (VALID_QNAME.test(name) && !into.has(name)) {
      into.set(name, unescapeXml(s.slice(i + 1, close)))
    }
    i = close + 1
  }
}

/**
 * Skips `<!DOCTYPE ... [ ... ]>` and `<!ENTITY ...>` in linear time, respecting
 * quotes and internal DTD subset brackets so `>` inside `<!ENTITY x "<a>">`
 * never ends the declaration early.
 */
function skipBangDeclaration(src: string, lt: number): number {
  const n = src.length
  let j = lt + 2
  let quote = ''
  let brackets = 0
  while (j < n) {
    const c = src[j]
    if (quote) {
      if (c === quote) quote = ''
    } else if (c === '"' || c === "'") {
      quote = c
    } else if (c === '[') {
      brackets++
    } else if (c === ']') {
      if (brackets > 0) brackets--
    } else if (c === '>' && brackets === 0) {
      return j + 1
    }
    j++
  }
  return n
}

function parseSvgXml(src: string): SvgEl | null {
  const root: SvgEl = { qname: '#root', prefix: '', localLower: '#root', attrs: new Map(), children: [] }
  const stack: SvgEl[] = [root]
  let dropped = 0
  let i = 0
  const n = src.length

  while (i < n) {
    const lt = src.indexOf('<', i)
    const textEnd = lt < 0 ? n : lt
    if (textEnd > i && dropped === 0) {
      const top = stack[stack.length - 1]
      if (top !== root) top.children.push(unescapeXml(src.slice(i, textEnd)))
    }
    if (lt < 0) break
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4)
      i = end < 0 ? n : end + 3
      continue
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9)
      const body = src.slice(lt + 9, end < 0 ? n : end)
      const top = stack[stack.length - 1]
      if (top !== root && dropped === 0) top.children.push(body)
      i = end < 0 ? n : end + 3
      continue
    }
    if (src[lt + 1] === '?') {
      const end = src.indexOf('?>', lt + 2)
      i = end < 0 ? n : end + 2
      continue
    }
    if (src[lt + 1] === '!') {
      i = skipBangDeclaration(src, lt)
      continue
    }

    let j = lt + 1
    let quote = ''
    while (j < n) {
      const c = src[j]
      if (quote) {
        if (c === quote) quote = ''
      } else if (c === '"' || c === "'") {
        quote = c
      } else if (c === '>') {
        break
      }
      j++
    }
    const inner = src.slice(lt + 1, j)
    i = j + 1
    if (!inner) continue

    if (inner[0] === '/') {
      const closeName = inner.slice(1).trim()
      if (dropped > 0) {
        dropped--
        continue
      }
      const { localLower } = splitQName(closeName)
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].localLower === localLower) {
          stack.length = k
          break
        }
      }
      continue
    }

    const selfClosing = inner.endsWith('/')
    const body = selfClosing ? inner.slice(0, -1) : inner
    const sp = body.search(SPACE)
    const qname = (sp < 0 ? body : body.slice(0, sp)).trim()
    if (!VALID_QNAME.test(qname)) {
      if (!selfClosing) dropped++
      continue
    }
    if (dropped > 0 || stack.length > MAX_DEPTH) {
      if (!selfClosing) dropped++
      continue
    }
    const attrs = new Map<string, string>()
    if (sp >= 0) readAttrs(body.slice(sp), attrs)
    const { prefix, localLower } = splitQName(qname)
    const el: SvgEl = { qname, prefix, localLower, attrs, children: [] }
    stack[stack.length - 1].children.push(el)
    if (!selfClosing) stack.push(el)
  }

  for (const c of root.children) {
    if (typeof c !== 'string') {
      return c.localLower === 'svg' ? c : null
    }
  }
  return null
}

/**
 * Normalises CSS backslash escapes for ASCII letters and hyphens (`\69 ` -> `i`,
 * `\m` -> `m`) so obfuscated `@\69 mport`, `\75 rl(`, or `ex\pression(` are
 * seen as plain identifiers without altering `\a` or non-ASCII codepoints.
 */
function normaliseCssEscapes(css: string): string {
  return css
    .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (whole, hex: string) => {
      const code = parseInt(hex, 16)
      if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x2d) {
        return String.fromCharCode(code)
      }
      return whole
    })
    .replace(/\\([G-Zg-z-])/g, '$1')
}

/** Strips `@import`, `@charset`, and `@namespace` rules while respecting quotes and parentheses. */
function stripForbiddenAtRules(css: string): string {
  const re = /@(?:import|charset|namespace)\b/gi
  let out = ''
  let last = 0
  for (let m = re.exec(css); m !== null; m = re.exec(css)) {
    out += css.slice(last, m.index)
    let j = m.index + m[0].length
    let quote = ''
    let parens = 0
    while (j < css.length) {
      const c = css[j]
      if (quote) {
        if (c === '\\') j++
        else if (c === quote) quote = ''
      } else if (c === '"' || c === "'") {
        quote = c
      } else if (c === '(') {
        parens++
      } else if (c === ')') {
        if (parens > 0) parens--
      } else if (parens === 0 && c === ';') {
        j++
        break
      } else if (parens === 0 && c === '{') {
        let braces = 1
        j++
        while (j < css.length && braces > 0) {
          if (css[j] === '{') braces++
          else if (css[j] === '}') braces--
          j++
        }
        break
      }
      j++
    }
    last = j
    re.lastIndex = j
  }
  return out + css.slice(last)
}

/** Strips calls to named CSS functions (`expression(...)`, `image-set(...)`) with balanced parens. */
function stripCssFunction(css: string, re: RegExp, replacement: string): string {
  let out = ''
  let last = 0
  for (let m = re.exec(css); m !== null; m = re.exec(css)) {
    out += css.slice(last, m.index) + replacement
    let j = m.index + m[0].length
    let quote = ''
    let parens = 1
    while (j < css.length && parens > 0) {
      const c = css[j]
      if (quote) {
        if (c === '\\') j++
        else if (c === quote) quote = ''
      } else if (c === '"' || c === "'") {
        quote = c
      } else if (c === '(') {
        parens++
      } else if (c === ')') {
        parens--
      }
      j++
    }
    last = j
    re.lastIndex = j
  }
  return out + css.slice(last)
}

/** Keeps `url(#id)` and safe inline raster `url("data:image/png;...")`; replaces everything else with `none`. */
function sanitiseCssUrls(css: string): string {
  const re = /\burl\s*\(/gi
  let out = ''
  let last = 0
  for (let m = re.exec(css); m !== null; m = re.exec(css)) {
    out += css.slice(last, m.index)
    const start = m.index + m[0].length
    let j = start
    let quote = ''
    let parens = 1
    while (j < css.length && parens > 0) {
      const c = css[j]
      if (quote) {
        if (c === '\\') j++
        else if (c === quote) quote = ''
      } else if (c === '"' || c === "'") {
        quote = c
      } else if (c === '(') {
        parens++
      } else if (c === ')') {
        parens--
      }
      j++
    }
    const rawInner = css.slice(start, parens === 0 ? j - 1 : j).trim()
    const unquoted =
      (rawInner.startsWith('"') && rawInner.endsWith('"')) || (rawInner.startsWith("'") && rawInner.endsWith("'"))
        ? rawInner.slice(1, -1).trim()
        : rawInner
    if (isSafeFragment(unquoted)) {
      out += `url(${unquoted})`
    } else if (isSafeRasterData(unquoted)) {
      out += `url("${unquoted.replace(/\s+/g, '')}")`
    } else {
      out += 'none'
    }
    last = j
    re.lastIndex = j
  }
  return out + css.slice(last)
}

function sanitiseCss(raw: string): string {
  let css = raw.replace(/\/\*[\s\S]*?\*\//g, '')
  css = normaliseCssEscapes(css)
  css = stripForbiddenAtRules(css)
  css = stripCssFunction(css, /\bexpression\s*\(/gi, '')
  css = stripCssFunction(css, /(?:-[A-Za-z]+-)?image-set\s*\(/gi, 'none')
  css = css.replace(/(?:^|[;{])\s*(?:-moz-binding|behavior)\s*:[^;{}]*/gi, (m) => (m[0] === '{' || m[0] === ';' ? m[0] : ''))
  css = css.replace(/\b(?:javascript|vbscript)\s*:/gi, '')
  css = sanitiseCssUrls(css)
  return css
}

function hasDangerousScheme(v: string): boolean {
  // eslint-disable-next-line no-control-regex
  const compact = v.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase()
  return (
    compact.includes('javascript:') ||
    compact.includes('vbscript:') ||
    compact.includes('data:text/') ||
    compact.includes('data:image/svg') ||
    compact.includes('http:') ||
    compact.includes('https:') ||
    compact.startsWith('//')
  )
}

function cleanElement(
  el: SvgEl,
  badPrefixes: ReadonlySet<string>,
  state: { usesXlink: boolean },
): SvgEl | null {
  if (FORBIDDEN_TAGS.has(el.localLower)) return null
  if (el.prefix && badPrefixes.has(el.prefix)) return null

  let nextBad = badPrefixes
  for (const [k, v] of el.attrs) {
    const kl = k.toLowerCase()
    const uri = v.trim().toLowerCase()
    if (kl === 'xmlns') {
      if (FORBIDDEN_NS.has(uri) || uri.startsWith('javascript:')) return null
    } else if (kl.startsWith('xmlns:')) {
      const p = kl.slice(6)
      if (FORBIDDEN_NS.has(uri) || uri.startsWith('javascript:')) {
        const s = new Set(nextBad)
        s.add(p)
        nextBad = s
      }
    }
  }
  if (el.prefix && nextBad.has(el.prefix)) return null

  let smilTargetLocal = ''
  if (SMIL_TAGS.has(el.localLower)) {
    for (const [k, v] of el.attrs) {
      if (k.toLowerCase() === 'attributename') {
        const target = v.trim().toLowerCase()
        const { localLower } = splitQName(target)
        if (target.startsWith('on') || localLower.startsWith('on')) return null
        if (SMIL_FORBIDDEN_TARGETS.has(target) || SMIL_FORBIDDEN_TARGETS.has(localLower)) return null
        smilTargetLocal = localLower
      }
    }
  }

  const cleanAttrs = new Map<string, string>()
  for (const [k, v] of el.attrs) {
    const kl = k.toLowerCase()
    const { prefix, localLower } = splitQName(k)
    if (prefix && nextBad.has(prefix)) continue
    if (kl.startsWith('xmlns:') && nextBad.has(kl.slice(6))) continue
    if (kl.startsWith('on') || localLower.startsWith('on')) continue
    if (kl === 'xml:base' || localLower === 'srcdoc' || localLower === 'ping') continue

    if (URL_ATTRS.has(localLower) || URL_ATTRS.has(kl)) {
      if (!isSafeSvgUrl(v)) continue
      if (prefix === 'xlink') state.usesXlink = true
      cleanAttrs.set(k, v.trim())
      continue
    }

    if (localLower === 'style') {
      const css = sanitiseCss(v).trim()
      if (css) cleanAttrs.set(k, css)
      continue
    }

    if (SMIL_TAGS.has(el.localLower) && (localLower === 'from' || localLower === 'to' || localLower === 'by' || localLower === 'values')) {
      if (hasDangerousScheme(v)) return null
      const nextVal = smilTargetLocal === 'style' || /\b(?:url|expression|image-set)\s*\(|@import\b/i.test(v) ? sanitiseCss(v) : v
      cleanAttrs.set(k, nextVal)
      continue
    }

    let nextVal = v
    if (nextVal.includes('(') && /\b(?:url|expression|image-set)\s*\(/i.test(normaliseCssEscapes(nextVal.replace(/\/\*[\s\S]*?\*\//g, '')))) {
      nextVal = sanitiseCss(nextVal)
    }
    if (prefix === 'xlink') state.usesXlink = true
    cleanAttrs.set(k, nextVal)
  }

  if (el.localLower === 'style') {
    const rawCss = el.children.filter((c): c is string => typeof c === 'string').join('')
    const css = sanitiseCss(rawCss)
    return { ...el, attrs: cleanAttrs, children: css ? [css] : [] }
  }

  const cleanChildren: (SvgEl | string)[] = []
  for (const c of el.children) {
    if (typeof c === 'string') {
      cleanChildren.push(c)
    } else {
      const child = cleanElement(c, nextBad, state)
      if (child) cleanChildren.push(child)
    }
  }

  return { ...el, attrs: cleanAttrs, children: cleanChildren }
}

function escapeXmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeXmlAttr(s: string): string {
  return escapeXmlText(s).replace(/"/g, '&quot;')
}

function serialiseSvg(el: SvgEl): string {
  let attrs = ''
  for (const [k, v] of el.attrs) {
    attrs += ` ${k}="${escapeXmlAttr(v)}"`
  }
  if (el.children.length === 0) {
    return `<${el.qname}${attrs}/>`
  }
  let body = ''
  for (const c of el.children) {
    body += typeof c === 'string' ? escapeXmlText(c) : serialiseSvg(c)
  }
  return `<${el.qname}${attrs}>${body}</${el.qname}>`
}

function toBase64(bytes: Uint8Array): string {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(bin)
}

export function sanitiseSvg(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return null
  let raw: string
  try {
    raw = decodeSvgBytes(bytes)
  } catch {
    return null
  }
  if (!/<(?:[A-Za-z_][\w.-]*:)?svg[\s>/]/i.test(raw)) return null
  const parsed = parseSvgXml(raw)
  if (!parsed) return null

  const state = { usesXlink: false }
  const clean = cleanElement(parsed, new Set(), state)
  if (!clean) return null

  const hasXmlns = [...clean.attrs.keys()].some((k) => k.toLowerCase() === 'xmlns')
  if (!hasXmlns && !clean.prefix) {
    clean.attrs.set('xmlns', 'http://www.w3.org/2000/svg')
  }
  if (state.usesXlink && ![...clean.attrs.keys()].some((k) => k.toLowerCase() === 'xmlns:xlink')) {
    clean.attrs.set('xmlns:xlink', 'http://www.w3.org/1999/xlink')
  }

  const xml = serialiseSvg(clean)
  return `data:image/svg+xml;base64,${toBase64(new TextEncoder().encode(xml))}`
}
