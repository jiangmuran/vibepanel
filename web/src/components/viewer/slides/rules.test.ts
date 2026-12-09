import { describe, expect, it } from 'vitest'

import type { ChartEl, El, ShapeEl, TableEl } from './model'
import { readPptx } from './pptx'
import { deck } from './testdeck'

// Rules PowerPoint follows that the fixture deck does not exercise, each in
// a deck made for it.

const flat = (els: El[]): El[] => els.flatMap((e) => (e.kind === 'group' ? [e, ...flat(e.children)] : [e]))
const frame = (inner: string, name = 'T') =>
  `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="${name}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="952500"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">${inner}</a:graphicData></a:graphic></p:graphicFrame>`
const table = (tblPr: string) =>
  frame(`<a:tbl>${tblPr}<a:tblGrid><a:gridCol w="476250"/><a:gridCol w="476250"/></a:tblGrid>` +
    ['Head', 'Body'].map((t) => `<a:tr h="476250"><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>${t}</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc><a:tc><a:txBody><a:bodyPr/><a:p/></a:txBody><a:tcPr/></a:tc></a:tr>`).join('') +
    '</a:tbl>')
// What PowerPoint writes: the master's text styles and the presentation's
// default both give text the dark colour.
const tx1 = '<a:solidFill><a:schemeClr val="tx1"/></a:solidFill>'
const masterExtra = `<p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle><a:lvl1pPr><a:defRPr sz="1800">${tx1}</a:defRPr></a:lvl1pPr></p:otherStyle></p:txStyles>`
const presExtra = `<p:defaultTextStyle><a:lvl1pPr><a:defRPr sz="1800">${tx1}</a:defRPr></a:lvl1pPr></p:defaultTextStyle>`
const MEDIUM2 = '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}'

describe('tables', () => {
  it('colours a header from the table style, over the master\'s text colour', async () => {
    const d = await readPptx(deck({ masterExtra, presExtra, slides: [table(`<a:tblPr firstRow="1" bandRow="1"><a:tableStyleId>${MEDIUM2}</a:tableStyleId></a:tblPr>`)] }))
    const t = flat(d.slides[0].elements).find((e) => e.kind === 'table') as TableEl
    expect(t.rows[0].cells[0].text!.paras[0].runs[0].color).toBe('rgb(255 255 255)')
    expect(t.rows[1].cells[0].text!.paras[0].runs[0].color).toBe('rgb(0 0 0)')
  })

  it('draws a table without a style id without a style, whatever the deck\'s default for new tables is', async () => {
    const d = await readPptx(
      deck({
        slides: [table('<a:tblPr firstRow="1" bandRow="1"/>')],
        presRels: [['rTS', 'tableStyles', 'tableStyles.xml']],
        parts: { 'ppt/tableStyles.xml': `<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="${MEDIUM2}"/>` },
      }),
    )
    const t = flat(d.slides[0].elements).find((e) => e.kind === 'table') as TableEl
    expect(t.rows[0].cells[0].fill).toBeNull()
    expect(t.rows[0].cells[0].text!.paras[0].runs[0].bold).toBe(false)
  })
})

const sp = (name: string, body: string, ph = '') =>
  `<p:sp><p:nvSpPr><p:cNvPr id="3" name="${name}"/><p:cNvSpPr/><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="952500"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr><p:txBody><a:bodyPr/>${body}</p:txBody></p:sp>`

describe('text', () => {
  it('joins a title\'s runs as written, and its paragraphs with a space', async () => {
    const d = await readPptx(deck({ slides: [sp('Title', '<a:p><a:r><a:t>Hel</a:t></a:r><a:r><a:rPr b="1"/><a:t>lo</a:t></a:r></a:p><a:p><a:r><a:t>world</a:t></a:r></a:p>', '<p:ph type="title"/>')] }))
    expect(d.slides[0].title).toBe('Hello world')
  })

  it('keeps the master\'s text out of the keys find marks by, so a match on the slide is not cut into the master', async () => {
    const d = await readPptx(deck({ masterArt: sp('Footer', '<a:p><a:r><a:t>Confidential</a:t></a:r></a:p>'), slides: [sp('Box', '<a:p><a:r><a:t>Hello</a:t></a:r></a:p>')] }))
    const shapes = flat(d.slides[0].elements).filter((e): e is ShapeEl => e.kind === 'shape' && !!e.text)
    const keys = shapes.map((s) => [s.name, s.text!.paras[0].key])
    expect(keys).toEqual([['Footer', -1], ['Box', 0]])
    expect(d.slides[0].pieces).toEqual([{ key: 0, text: 'Hello' }])
  })

  it('keeps the line breaks in the notes', async () => {
    const NOTES = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
    const notes = `<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="${NOTES}"><p:cSld><p:spTree>${sp('Notes', '<a:p><a:r><a:t>one</a:t></a:r><a:br/><a:r><a:t>two</a:t></a:r></a:p><a:p><a:r><a:t>three</a:t></a:r></a:p>', '<p:ph type="body" idx="1"/>')}</p:spTree></p:cSld></p:notes>`
    const d = await readPptx(deck({ slides: [''], slideRels: [[['rN', 'notesSlide', '../notesSlides/notesSlide1.xml']]], parts: { 'ppt/notesSlides/notesSlide1.xml': notes } }))
    expect(d.slides[0].notes).toBe('one\ntwo\nthree')
  })

  it('neutralises bidi overrides in slide text, titles, notes, links and charts without drifting find offsets', async () => {
    const NOTES = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
    const notes = `<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="${NOTES}"><p:cSld><p:spTree>${sp('Notes', '<a:p><a:r><a:t>note\u202Eevil</a:t></a:r></a:p>', '<p:ph type="body" idx="1"/>')}</p:spTree></p:cSld></p:notes>`
    const d = await readPptx(
      deck({
        slides: [
          sp('Title', '<a:p><a:r><a:t>Head\u202Eing</a:t></a:r></a:p>', '<p:ph type="title"/>') +
            sp('Body', '<a:p><a:r><a:t>report\u202Efdp.exe</a:t></a:r><a:r><a:rPr><a:hlinkClick r:id="rL"/></a:rPr><a:t> tail</a:t></a:r></a:p>'),
        ],
        slideRels: [[
          ['rL', 'hyperlink', 'https://evil.example/\u202Efdp.exe'],
          ['rN', 'notesSlide', '../notesSlides/notesSlide1.xml'],
        ]],
        parts: { 'ppt/notesSlides/notesSlide1.xml': notes },
      }),
    )
    const s = d.slides[0]
    expect(s.title).toBe('Head\uFFFDing')
    expect(s.notes).toBe('note\uFFFDevil')
    const body = flat(s.elements).find((e) => e.name === 'Body') as ShapeEl
    const runs = body.text!.paras[0].runs
    expect(runs[0].text).toBe('report\uFFFDfdp.exe')
    expect(runs[1].link?.url).toBe('https://evil.example/\uFFFDfdp.exe')
    const bodyPiece = s.pieces.find((p) => p.key === body.text!.paras[0].key)!
    expect(bodyPiece.text).toBe(runs.map((r) => r.text).join(''))
  })
})

describe('links and bullets', () => {
  it('colours a link with the theme\'s link colour unless the run gives its own', async () => {
    const theme = (hl: string) => `<a:hlink><a:srgbClr val="${hl}"/></a:hlink>`
    const d = await readPptx(
      deck({
        slides: [sp('Box', '<a:p><a:pPr><a:buChar char="•"/></a:pPr><a:r><a:rPr><a:hlinkClick r:id="rL"/></a:rPr><a:t>site</a:t></a:r><a:r><a:rPr><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill><a:hlinkClick r:id="rL"/></a:rPr><a:t>own</a:t></a:r></a:p>')],
        slideRels: [[['rL', 'hyperlink', 'https://example.com/']]],
        parts: {
          'ppt/theme/theme1.xml': `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="x"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>${theme('0563C1')}</a:clrScheme><a:fontScheme name="x"><a:majorFont><a:latin typeface="Arial"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`,
        },
      }),
    )
    const runs = (flat(d.slides[0].elements).find((e) => e.name === 'Box') as ShapeEl).text!.paras[0].runs
    expect(runs.map((r) => r.color)).toEqual(['rgb(5 99 193)', 'rgb(0 255 0)'])
    // The bullet is the text's colour, not the link's.
    expect((flat(d.slides[0].elements).find((e) => e.name === 'Box') as ShapeEl).text!.paras[0].bullet).toMatchObject({ text: '•', color: undefined })
  })

  it('draws a Wingdings or Symbol bullet as the shape it means, not the letter', async () => {
    const p = (font: string, ch: string) => `<a:p><a:pPr><a:buFont typeface="${font}"/><a:buChar char="${ch}"/></a:pPr><a:r><a:t>x</a:t></a:r></a:p>`
    const d = await readPptx(deck({ slides: [sp('Box', p('Wingdings', '§') + p('Wingdings', '') + p('Symbol', '·') + p('Arial', '–'))] }))
    const paras = (flat(d.slides[0].elements).find((e) => e.name === 'Box') as ShapeEl).text!.paras
    expect(paras.map((q) => q.bullet?.text)).toEqual(['▪', '➢', '•', '–'])
    expect(paras[0].bullet?.font).toBeUndefined()
    expect(paras[3].bullet?.font).toBe('Arial')
  })
})

const C = 'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
const ser = (i: number, order: number, vals: number[], x?: number[]) =>
  `<c:ser><c:idx val="${i}"/><c:order val="${order}"/><c:tx><c:v>S${i}</c:v></c:tx>` +
  (x ? `<c:xVal><c:numRef><c:numCache><c:ptCount val="${x.length}"/>${x.map((v, k) => `<c:pt idx="${k}"><c:v>${v}</c:v></c:pt>`).join('')}</c:numCache></c:numRef></c:xVal>` : `<c:cat><c:strRef><c:strCache><c:ptCount val="${vals.length}"/>${vals.map((_, k) => `<c:pt idx="${k}"><c:v>c${k}</c:v></c:pt>`).join('')}</c:strCache></c:strRef></c:cat>`) +
  `<c:${x ? 'yVal' : 'val'}><c:numRef><c:numCache><c:ptCount val="${vals.length}"/>${vals.map((v, k) => `<c:pt idx="${k}"><c:v>${v}</c:v></c:pt>`).join('')}</c:numCache></c:numRef></c:${x ? 'yVal' : 'val'}></c:ser>`
async function chartOf(plot: string) {
  const frameXml = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="Chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="952500"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rC"/></a:graphicData></a:graphic></p:graphicFrame>`
  const d = await readPptx(deck({ slides: [frameXml], slideRels: [[['rC', 'chart', '../charts/chart1.xml']]], parts: { 'ppt/charts/chart1.xml': `<c:chartSpace ${C}><c:chart><c:plotArea>${plot}</c:plotArea></c:chart></c:chartSpace>` } }))
  return (flat(d.slides[0].elements).find((e) => e.kind === 'chart') as ChartEl).chart!
}

describe('charts', () => {
  it('keeps a combination\'s line a line, and the series in the order the file gives', async () => {
    const c = await chartOf(`<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${ser(0, 1, [1, 2])}${ser(1, 0, [3, 4])}</c:barChart><c:lineChart><c:grouping val="standard"/>${ser(2, 2, [5, 6])}</c:lineChart>`)
    expect(c.type).toBe('column')
    expect(c.series.map((s) => [s.name, s.kind])).toEqual([['S1', undefined], ['S0', undefined], ['S2', 'line']])
  })

  it('reads a category axis that runs the other way', async () => {
    const c = await chartOf(`<c:barChart><c:barDir val="bar"/>${ser(0, 0, [1, 2])}</c:barChart><c:catAx><c:scaling><c:orientation val="maxMin"/></c:scaling></c:catAx>`)
    expect(c).toMatchObject({ type: 'bar', reverse: true })
  })

  it('keeps a scatter\'s x values as numbers', async () => {
    const c = await chartOf(`<c:scatterChart>${ser(0, 0, [10, 20, 15], [1, 2.5, 7])}</c:scatterChart>`)
    expect(c.series[0].x).toEqual([1, 2.5, 7])
  })
})
