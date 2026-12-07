import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

import { inflate, MAX_ENTRIES, readZip, resolvePart, ZipError } from './zip'

/** A zip of `files`, deflated or stored, with whatever sizes it is told to claim. */
function zip(files: { name: string; body: Uint8Array; store?: boolean; claim?: number }[]): Uint8Array {
  const enc = new TextEncoder()
  const locals: Uint8Array[] = []
  const dir: Uint8Array[] = []
  let offset = 0
  for (const f of files) {
    const name = enc.encode(f.name)
    const data = f.store ? f.body : new Uint8Array(deflateRawSync(f.body))
    const size = f.claim ?? f.body.length
    const lh = new DataView(new ArrayBuffer(30))
    lh.setUint32(0, 0x04034b50, true)
    lh.setUint16(8, f.store ? 0 : 8, true)
    lh.setUint32(18, data.length, true)
    lh.setUint32(22, size, true)
    lh.setUint16(26, name.length, true)
    locals.push(new Uint8Array(lh.buffer), name, data)
    const ch = new DataView(new ArrayBuffer(46))
    ch.setUint32(0, 0x02014b50, true)
    ch.setUint16(10, f.store ? 0 : 8, true)
    ch.setUint32(20, data.length, true)
    ch.setUint32(24, size, true)
    ch.setUint16(28, name.length, true)
    ch.setUint32(42, offset, true)
    dir.push(new Uint8Array(ch.buffer), name)
    offset += 30 + name.length + data.length
  }
  const dirSize = dir.reduce((a, b) => a + b.length, 0)
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(8, files.length, true)
  end.setUint16(10, files.length, true)
  end.setUint32(12, dirSize, true)
  end.setUint32(16, offset, true)
  const parts = [...locals, ...dir, new Uint8Array(end.buffer)]
  const out = new Uint8Array(parts.reduce((a, b) => a + b.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

const text = (s: string) => new TextEncoder().encode(s)

describe('readZip and inflate', () => {
  it('reads stored and deflated entries', async () => {
    const z = zip([
      { name: 'a.xml', body: text('<a/>'), store: true },
      { name: 'ppt/b.xml', body: text('<b>' + 'x'.repeat(1000) + '</b>') },
    ])
    const dir = readZip(z)
    expect([...dir.keys()]).toEqual(['a.xml', 'ppt/b.xml'])
    expect(new TextDecoder().decode(await inflate(z, dir.get('a.xml')!, 100))).toBe('<a/>')
    expect((await inflate(z, dir.get('ppt/b.xml')!, 10_000)).length).toBe(1007)
  })

  it('stops a zip bomb at the cap on what comes out, whatever the directory claims', async () => {
    // Four megabytes of zeros in a few kilobytes, claiming to be a hundred bytes.
    const z = zip([{ name: 'bomb.xml', body: new Uint8Array(4 << 20), claim: 100 }])
    const e = readZip(z).get('bomb.xml')!
    await expect(inflate(z, e, 1 << 20)).rejects.toBeInstanceOf(ZipError)
  })

  it('refuses an entry whose claimed size is past the cap before inflating it', async () => {
    const z = zip([{ name: 'big.xml', body: text('<x/>'), claim: 1 << 30 }])
    await expect(inflate(z, readZip(z).get('big.xml')!, 1 << 20)).rejects.toThrow(/bytes/)
  })

  it('refuses a damaged deflate stream rather than hanging or returning half', async () => {
    const z = zip([{ name: 'x.xml', body: text('<x>' + 'y'.repeat(5000) + '</x>') }])
    const e = readZip(z).get('x.xml')!
    // Cut the compressed bytes short by moving the end of the directory's
    // claim: the stream stops mid-block.
    const cut = { ...e, compressed: Math.max(1, e.compressed - 20) }
    await expect(inflate(z, cut, 1 << 20)).rejects.toBeInstanceOf(ZipError)
  })

  it('refuses what is not a zip', () => {
    expect(() => readZip(text('not a zip at all, not even close to one'))).toThrow(ZipError)
  })

  it('refuses a real directory of more entries than any deck has', () => {
    // Real entries, each one readable, so nothing but the count refuses it.
    const files = Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => ({ name: `e${i}`, body: new Uint8Array(0), store: true }))
    expect(() => readZip(zip(files))).toThrow(/entries/)
    expect(readZip(zip(files.slice(0, 100))).size).toBe(100)
  })
})

describe('resolvePart', () => {
  it('resolves a target against the part that names it, and never above the root', () => {
    expect(resolvePart('ppt/slides/slide1.xml', '../media/image1.png')).toBe('ppt/media/image1.png')
    expect(resolvePart('ppt/slides/slide1.xml', 'slide2.xml')).toBe('ppt/slides/slide2.xml')
    expect(resolvePart('ppt/presentation.xml', '/ppt/theme/theme1.xml')).toBe('ppt/theme/theme1.xml')
    expect(resolvePart('ppt/slides/slide1.xml', '../../../../etc/passwd')).toBe('etc/passwd')
    expect(resolvePart('ppt/slides/slide1.xml', '../media/image%201.png')).toBe('ppt/media/image 1.png')
  })
})
