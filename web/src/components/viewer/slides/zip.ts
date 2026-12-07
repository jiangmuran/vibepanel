/**
 * Reading entries out of a ZIP held in memory, for the parts of an Office
 * file. Inflated by the browser's own DecompressionStream, so there is no
 * library to fetch, and bounded, because a .pptx is a file an agent left in a
 * project and a zip is the easiest thing in the world to make lie about its
 * sizes.
 *
 * What is bounded: the number of entries, and every inflation -- each entry
 * stops at its own cap however small its compressed bytes, which is what a
 * zip bomb is. The sizes the directory claims are not trusted for anything
 * but a first refusal; the cap is counted on the bytes that come out.
 */

export interface ZipEntry {
  name: string
  method: number
  compressed: number
  size: number
  /** Offset of the local file header. */
  offset: number
}

export class ZipError extends Error {}

/** More entries than any deck has; a directory claiming more is not one. */
export const MAX_ENTRIES = 20_000

function u16(b: Uint8Array, i: number): number {
  return b[i] | (b[i + 1] << 8)
}
function u32(b: Uint8Array, i: number): number {
  return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) + b[i + 3] * 0x1000000
}
function u64(b: Uint8Array, i: number): number {
  return u32(b, i) + u32(b, i + 4) * 0x100000000
}

/**
 * The central directory, by name. A name is stored as written: Office writes
 * `ppt/slides/slide1.xml`, never with a leading slash or backslashes, and a
 * lookup normalises the reference rather than the directory.
 */
export function readZip(buf: Uint8Array): Map<string, ZipEntry> {
  // The end of central directory record is in the last 64 KiB + 22 bytes: a
  // comment can be up to 65535 bytes long.
  const min = Math.max(0, buf.length - 65_557)
  let eocd = -1
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new ZipError('no end of central directory')
  let count = u16(buf, eocd + 10)
  let dirSize = u32(buf, eocd + 12)
  let dirOff = u32(buf, eocd + 16)
  // ZIP64: the fields above are all ones and the real ones are in a record
  // the locator before this one points to.
  if (count === 0xffff || dirOff === 0xffffffff) {
    const loc = eocd - 20
    if (loc >= 0 && u32(buf, loc) === 0x07064b50) {
      const rec = u64(buf, loc + 8)
      if (rec + 56 <= buf.length && u32(buf, rec) === 0x06064b50) {
        count = u64(buf, rec + 32)
        dirSize = u64(buf, rec + 40)
        dirOff = u64(buf, rec + 48)
      }
    }
  }
  if (count > MAX_ENTRIES) throw new ZipError(`${count} entries`)
  if (dirOff + dirSize > buf.length) throw new ZipError('the directory is past the end of the file')
  const out = new Map<string, ZipEntry>()
  const dec = new TextDecoder()
  let p = dirOff
  for (let k = 0; k < count; k++) {
    if (p + 46 > buf.length || u32(buf, p) !== 0x02014b50) throw new ZipError('a damaged directory entry')
    const method = u16(buf, p + 10)
    let compressed = u32(buf, p + 20)
    let size = u32(buf, p + 24)
    const nameLen = u16(buf, p + 28)
    const extraLen = u16(buf, p + 30)
    const commentLen = u16(buf, p + 32)
    let offset = u32(buf, p + 42)
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nameLen))
    // ZIP64 extra field: the sizes and offset that did not fit, in order.
    let e = p + 46 + nameLen
    const eEnd = e + extraLen
    while (e + 4 <= eEnd) {
      const id = u16(buf, e)
      const len = u16(buf, e + 2)
      if (id === 0x0001) {
        let q = e + 4
        if (size === 0xffffffff) {
          size = u64(buf, q)
          q += 8
        }
        if (compressed === 0xffffffff) {
          compressed = u64(buf, q)
          q += 8
        }
        if (offset === 0xffffffff) offset = u64(buf, q)
      }
      e += 4 + len
    }
    out.set(name, { name, method, compressed, size, offset })
    p = eEnd + commentLen
  }
  return out
}

/** The entry's bytes as stored, after its local header. */
function stored(buf: Uint8Array, e: ZipEntry): Uint8Array {
  const h = e.offset
  if (h + 30 > buf.length || u32(buf, h) !== 0x04034b50) throw new ZipError(`no local header for ${e.name}`)
  const start = h + 30 + u16(buf, h + 26) + u16(buf, h + 28)
  const end = start + e.compressed
  if (end > buf.length) throw new ZipError(`${e.name} runs past the end of the file`)
  return buf.subarray(start, end)
}

/**
 * The entry inflated, refused past `cap` bytes out. Stored (0) and deflated
 * (8) are the two methods an Office file uses; anything else is refused.
 */
export async function inflate(buf: Uint8Array, e: ZipEntry, cap: number): Promise<Uint8Array> {
  if (e.size > cap) throw new ZipError(`${e.name} is ${e.size} bytes`)
  const raw = stored(buf, e)
  if (e.method === 0) {
    if (raw.length > cap) throw new ZipError(`${e.name} is ${raw.length} bytes`)
    return raw.slice()
  }
  if (e.method !== 8) throw new ZipError(`${e.name} uses compression method ${e.method}`)
  const ds = new DecompressionStream('deflate-raw')
  const writer = ds.writable.getWriter()
  // Written without awaiting: the reader below is what drains it, and a
  // write that waits for a reader nobody has started yet never returns.
  // The rejections are the reader's to report.
  writer.write(raw as Uint8Array<ArrayBuffer>).catch(() => {})
  writer.close().catch(() => {})
  const reader = ds.readable.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > cap) {
        await reader.cancel().catch(() => {})
        throw new ZipError(`${e.name} inflates past ${cap} bytes`)
      }
      parts.push(value)
    }
  } catch (err) {
    if (err instanceof ZipError) throw err
    throw new ZipError(`${e.name} does not inflate`)
  }
  if (parts.length === 1) return parts[0]
  const out = new Uint8Array(total)
  let o = 0
  for (const part of parts) {
    out.set(part, o)
    o += part.length
  }
  return out
}

/**
 * A part's name resolved against the part that refers to it, as a
 * relationship's Target is: relative to the source's folder, `..` allowed,
 * a leading `/` from the package root. Never escapes the root.
 */
export function resolvePart(from: string, target: string): string {
  const t = target.replace(/\\/g, '/')
  const parts = t.startsWith('/') ? [] : from.split('/').slice(0, -1)
  for (const seg of t.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  // A Target can be percent-encoded (`media/image%201.png`); the name in the
  // directory is not.
  try {
    return parts.map((s) => decodeURIComponent(s)).join('/')
  } catch {
    return parts.join('/')
  }
}
