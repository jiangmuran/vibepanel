/**
 * A small XML reader for the parts of an Office file, and nothing more.
 *
 * Not DOMParser, for three reasons. The unit tests run in Node, where there
 * is none, and the drawing is the part of this that most needs tests. A
 * DOMParser document resolves entities a file declares in its DTD, which is
 * the billion-laughs door; this reader knows the five predefined entities and
 * numeric references, and a DOCTYPE is skipped unread. And the parts are
 * walked by local name -- `a:t`, `p:sp`, `dsp:sp` -- where a namespace-aware
 * API is a URI per lookup for no gain: what a prefix means is fixed by the
 * format, and the files that bend it are not ones anybody will open here.
 */

export interface XNode {
  /** The local name: `sp` for `p:sp`. */
  name: string
  /** Attributes by their qualified name, as written: `r:embed`, `val`. */
  attrs: Record<string, string>
  children: XNode[]
  /** The text directly inside this element, joined. */
  text: string
}

const PREDEFINED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

/** `&amp;` and friends, and `&#x41;`; anything else is left as it was written. */
export function unescapeXml(s: string): string {
  if (s.indexOf('&') < 0) return s
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, ref: string) => {
    if (ref[0] === '#') {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10)
      // A reference to a surrogate or past the last code point is not a
      // character; fromCodePoint would throw on the second.
      if (!Number.isFinite(code) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '�'
      return String.fromCodePoint(code)
    }
    return PREDEFINED[ref] ?? whole
  })
}

function localName(q: string): string {
  const i = q.indexOf(':')
  return i < 0 ? q : q.slice(i + 1)
}

const SPACE = /\s/

/**
 * The attributes in `s`, read once left to right. A regex here was quadratic:
 * on a run of name characters with no `=` it tried every start position to
 * the end, and an 80,000-character attribute took a second and a half.
 */
function readAttrs(s: string, into: Record<string, string>): void {
  const n = s.length
  let i = 0
  while (i < n) {
    while (i < n && SPACE.test(s[i])) i++
    const start = i
    while (i < n && s[i] !== '=' && !SPACE.test(s[i])) i++
    const name = s.slice(start, i)
    while (i < n && SPACE.test(s[i])) i++
    if (s[i] !== '=' || !name) {
      // Not an attribute: step past it and go on.
      if (i === start) i++
      continue
    }
    i++
    while (i < n && SPACE.test(s[i])) i++
    const q = s[i]
    if (q !== '"' && q !== "'") continue
    const close = s.indexOf(q, i + 1)
    if (close < 0) return
    into[name] = unescapeXml(s.slice(i + 1, close))
    i = close + 1
  }
}

/**
 * The document element of `src`, or null when there is none. Forgiving the
 * way a viewer should be: an unclosed element is closed at the end, a stray
 * close tag is ignored. Elements nested past `maxDepth` are dropped rather
 * than recursed into by whoever walks the tree.
 */
export function parseXml(src: string, maxDepth = 256): XNode | null {
  const root: XNode = { name: '#root', attrs: {}, children: [], text: '' }
  const stack: XNode[] = [root]
  let dropped = 0
  let i = 0
  const n = src.length
  while (i < n) {
    const lt = src.indexOf('<', i)
    const textEnd = lt < 0 ? n : lt
    if (textEnd > i && dropped === 0) {
      const raw = src.slice(i, textEnd)
      const top = stack[stack.length - 1]
      if (top !== root) top.text += unescapeXml(raw)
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
      if (top !== root && dropped === 0) top.text += body
      i = end < 0 ? n : end + 3
      continue
    }
    if (src[lt + 1] === '?' || src[lt + 1] === '!') {
      // A declaration, a processing instruction or a DOCTYPE: none of them
      // say anything a slide needs, and a DOCTYPE is where entities live.
      let end = src.indexOf('>', lt)
      if (src.startsWith('<!DOCTYPE', lt)) {
        // Only up to the first `>`: a search to the end of the file for
        // every DOCTYPE made ten thousand of them quadratic.
        const bracket = src.slice(lt, end < 0 ? n : end).indexOf('[')
        if (bracket >= 0) {
          const at = lt + bracket
          const close = src.indexOf(']>', at)
          end = close < 0 ? n : close + 1
        }
      }
      i = end < 0 ? n : end + 1
      continue
    }
    // A tag. The attribute values may hold `>`, so the end is found outside
    // quotes.
    let j = lt + 1
    let quote = ''
    while (j < n) {
      const c = src[j]
      if (quote) {
        if (c === quote) quote = ''
      } else if (c === '"' || c === "'") quote = c
      else if (c === '>') break
      j++
    }
    const inner = src.slice(lt + 1, j)
    i = j + 1
    if (inner[0] === '/') {
      const name = localName(inner.slice(1).trim())
      if (dropped > 0) {
        dropped--
        continue
      }
      // Close back to the matching element, if it is open at all.
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          stack.length = k
          break
        }
      }
      continue
    }
    const selfClosing = inner.endsWith('/')
    const body = selfClosing ? inner.slice(0, -1) : inner
    const sp = body.search(/[\s]/)
    const qname = sp < 0 ? body : body.slice(0, sp)
    if (dropped > 0 || stack.length > maxDepth) {
      if (!selfClosing) dropped++
      continue
    }
    const attrs: Record<string, string> = {}
    if (sp >= 0) {
      readAttrs(body.slice(sp), attrs)
    }
    const node: XNode = { name: localName(qname), attrs, children: [], text: '' }
    stack[stack.length - 1].children.push(node)
    if (!selfClosing) stack.push(node)
  }
  return root.children.find((c) => c.name !== '#text') ?? null
}

/** The first child called `name`, or undefined. */
export function child(n: XNode | null | undefined, name: string): XNode | undefined {
  if (!n) return undefined
  for (const c of n.children) if (c.name === name) return c
  return undefined
}

/** Every child called `name`. */
export function children(n: XNode | null | undefined, name: string): XNode[] {
  if (!n) return []
  return n.children.filter((c) => c.name === name)
}

/** Down a path of first children: `path(sp, 'spPr', 'xfrm', 'off')`. */
export function path(n: XNode | null | undefined, ...names: string[]): XNode | undefined {
  let cur: XNode | undefined = n ?? undefined
  for (const name of names) {
    cur = child(cur, name)
    if (!cur) return undefined
  }
  return cur
}

/** Every descendant called `name`, in document order, at any depth. */
export function descendants(n: XNode | null | undefined, name: string, out: XNode[] = []): XNode[] {
  if (!n) return out
  for (const c of n.children) {
    if (c.name === name) out.push(c)
    descendants(c, name, out)
  }
  return out
}

/** An attribute as an integer, or `fallback` when absent or not a number. */
export function int(n: XNode | null | undefined, attr: string, fallback: number): number {
  const v = n?.attrs[attr]
  if (v === undefined) return fallback
  const x = parseInt(v, 10)
  return Number.isFinite(x) ? x : fallback
}

/** An OOXML boolean: `1`, `true`, `on`. */
export function bool(n: XNode | null | undefined, attr: string): boolean | undefined {
  const v = n?.attrs[attr]
  if (v === undefined) return undefined
  return v === '1' || v === 'true' || v === 'on'
}
