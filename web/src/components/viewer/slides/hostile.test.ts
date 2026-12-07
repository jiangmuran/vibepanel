import { describe, expect, it } from 'vitest'

import { niceScale } from './chartmath'
import { autoNumber, LIMITS, readPptx } from './pptx'
import { deck, shape } from './testdeck'
import { parseXml } from './xml'

// Decks a hostile upload could be: each was, before its guard, a frozen tab
// or one that ran out of memory. Each case here is small on purpose and
// asserts a time, so a guard removed fails as a slow test and never as a
// machine out of memory.

const count = (els: { kind: string; children?: unknown[] }[]): number =>
  els.reduce((n, e) => n + 1 + (e.kind === 'group' ? count(e.children as never) : 0), 0)

async function timed<T>(f: () => Promise<T> | T): Promise<[T, number]> {
  const t = performance.now()
  const v = await f()
  return [v, performance.now() - t]
}

describe('a hostile deck', () => {
  it('reads the small deck these tests build, so a guard that fails it fails on purpose', async () => {
    const d = await readPptx(deck({ masterArt: shape(0), slides: [shape(1)] }))
    expect(d.slides).toHaveLength(1)
    expect(count(d.slides[0].elements)).toBe(2)
  })

  it('reads a slide listed three thousand times once', async () => {
    const [d, ms] = await timed(() => readPptx(deck({ slides: [Array.from({ length: 50 }, (_, i) => shape(i)).join('')], listed: Array(3000).fill(0) })))
    expect(d.slides).toHaveLength(1)
    expect(ms).toBeLessThan(2000)
  })

  it('stops at the element budget across the deck, and says what it left out', async () => {
    const art = Array.from({ length: 300 }, (_, i) => shape(i)).join('')
    const own = Array.from({ length: 300 }, (_, i) => shape(i)).join('')
    const [d, ms] = await timed(() => readPptx(deck({ masterArt: art, slides: Array(200).fill(own) }), { ...LIMITS, elements: 20_000 }))
    const total = d.slides.reduce((n, s) => n + count(s.elements), 0)
    // The master's art is read once and shared, so it is counted once; the
    // slides' own shapes are what runs the budget out.
    expect(d.slides[0].elements[0]).toBe(d.slides[1].elements[0])
    expect(total).toBeLessThan(200 * 600)
    expect(d.skipped.limit).toBeGreaterThan(0)
    expect(ms).toBeLessThan(5000)
  })

  it('reads a table row of sixteen thousand cells in linear time', async () => {
    // Quadratic, this was 3.3 seconds.
    const row = '<a:tc><a:txBody><a:bodyPr/><a:p/></a:txBody><a:tcPr/></a:tc>'.repeat(16_000)
    const tbl = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="T"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="9525" cy="9525"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr lastCol="1"/><a:tblGrid><a:gridCol w="9525"/></a:tblGrid><a:tr h="9525">${row}</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
    const [, ms] = await timed(() => readPptx(deck({ slides: [tbl] })))
    expect(ms).toBeLessThan(1500)
  })

  it('stops at the total of XML it inflates, not only each part\'s', async () => {
    const big = Array.from({ length: 40 }, (_, i) => shape(i)).join('')
    await expect(readPptx(deck({ slides: Array(20).fill(big) }), { ...LIMITS, xmlTotal: 40_000 })).rejects.toThrow(/bytes of XML/)
    await expect(readPptx(deck({ slides: Array(20).fill(big) }))).resolves.toBeTruthy()
  })

  it('reads at most sixty-four series of a chart', async () => {
    const ser = (i: number) => `<c:ser><c:idx val="${i}"/><c:order val="${i}"/><c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>`
    const frameXml = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="Chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="9525" cy="9525"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rC"/></a:graphicData></a:graphic></p:graphicFrame>`
    const d = await readPptx(
      deck({
        slides: [frameXml],
        slideRels: [[['rC', 'chart', '../charts/chart1.xml']]],
        parts: { 'ppt/charts/chart1.xml': `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:plotArea><c:barChart>${Array.from({ length: 1000 }, (_, i) => ser(i)).join('')}</c:barChart></c:plotArea></c:chart></c:chartSpace>` },
      }),
    )
    const chart = d.slides[0].elements.find((e) => e.kind === 'chart') as { chart: { series: unknown[] } }
    expect(chart.chart.series).toHaveLength(64)
  })

  it('keeps a slide size of nothing, or of one EMU, drawable', async () => {
    for (const size of ['<p:sldSz cx="0" cy="-5"/>', '<p:sldSz cx="1" cy="1"/>', '<p:sldSz cx="9999999999999" cy="nan"/>']) {
      const d = await readPptx(deck({ size }))
      expect(d.width, size).toBeGreaterThanOrEqual(96)
      expect(d.height, size).toBeGreaterThanOrEqual(96)
      expect(d.width, size).toBeLessThanOrEqual(5376)
    }
  })

  it('numbers past where Roman numerals end without writing a string per unit', async () => {
    // Five million, not 2^53: with the guard gone this is five thousand m's
    // and an assertion, where 2^53 was a gigabyte of string first.
    const [s, ms] = await timed(() => autoNumber('romanLcPeriod', 5_000_000))
    expect(s).toBe('5000000.')
    expect(ms).toBeLessThan(50)
  })
})

describe('hostile XML', () => {
  it('reads an attribute of eighty thousand name characters in linear time', () => {
    const [, ms] = [null, (() => { const t = performance.now(); parseXml(`<a:x ${'a'.repeat(80_000)} b="1"/>`); return performance.now() - t })()]
    expect(ms).toBeLessThan(150)
  })

  it('reads a hundred and twenty thousand DOCTYPEs in linear time', () => {
    const t = performance.now()
    parseXml('<!DOCTYPE>'.repeat(120_000) + '<x/>')
    expect(performance.now() - t).toBeLessThan(150)
  })

  it('still reads attributes as written: quoted either way, spaced around =, odd text between', () => {
    const x = parseXml(`<a:x one = "1" two='2' junk three="a>b" four="&amp;"/>`)!
    expect(x.attrs).toEqual({ one: '1', two: '2', three: 'a>b', four: '&' })
  })
})

describe('a chart of hostile numbers', () => {
  it('scales the largest doubles to something a loop can count', () => {
    for (const [lo, hi] of [[0, 1.7e308], [-1.7e308, 1.7e308], [-1.7e308, 0], [1e308, 1.7e308]]) {
      const s = niceScale(lo, hi)
      expect(Number.isFinite(s.max) && Number.isFinite(s.min), `${lo}, ${hi}`).toBe(true)
      expect((s.max - s.min) / s.step, `${lo}, ${hi}`).toBeLessThan(100)
    }
  })
})
