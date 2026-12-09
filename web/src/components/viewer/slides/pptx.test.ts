import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import type { El, PictureEl, ShapeEl, TableEl, ChartEl } from './model'
import { autoNumber, DeckError, LIMITS, outline, readPptx } from './pptx'

// The fixture is written part by part by scripts/fixtures/preview/make.py,
// which says what each slide is for; preview-check draws the same file.
const FIXTURES = new URL('../../../../scripts/fixtures/preview/files/slides/', import.meta.url).pathname
const load = (name: string) => new Uint8Array(readFileSync(FIXTURES + name))

const flat = (els: El[]): El[] => els.flatMap((e) => (e.kind === 'group' ? [e, ...flat(e.children)] : [e]))
const named = <T extends El>(els: El[], name: string) => flat(els).find((e) => e.name === name) as T

describe('readPptx on the fixture deck', async () => {
  const deck = await readPptx(load('deck.pptx'))

  it('reads the slides in the order the presentation lists them, at the deck\'s size', () => {
    expect(deck.width).toBe(960)
    expect(deck.height).toBe(720)
    expect(deck.slides.map((s) => s.title)).toEqual([
      'Quarterly fixture deck',
      'Levels and numbering',
      'Shapes on a slide',
      'Pictures from the file',
      'A table of regions',
      'Revenue by quarter',
      'A hidden slide',
      '中文幻灯片',
    ])
    expect(deck.slides.map((s) => s.hidden)).toEqual([false, false, false, false, false, false, true, false])
  })

  it('places a placeholder where its layout puts it, and draws the master\'s own art under it', () => {
    const s = deck.slides[0]
    const title = named<ShapeEl>(s.elements, 'Title')
    // The title layout's centred title: 60pt, 170pt.
    expect(title.box.x).toBeCloseTo(80)
    expect(title.box.y).toBeCloseTo(226.67, 1)
    // The master's band, first so it is under everything.
    expect(s.elements[0].name).toBe('Band')
    // The layouts' and master's placeholders are not drawn.
    expect(flat(s.elements).filter((e) => e.name === 'Body')).toHaveLength(0)
  })

  it('cascades text through the master\'s levels: size, bullet and colour per level', () => {
    const body = named<ShapeEl>(deck.slides[1].elements, 'Content').text!
    const [first, second, one, two, links] = body.paras
    expect(first.runs[0].size).toBeCloseTo(32)
    expect(first.bullet?.text).toBe('•')
    expect(second.level).toBe(1)
    expect(second.runs[0].size).toBeCloseTo(26.67, 1)
    expect(second.bullet?.text).toBe('–')
    expect(second.runs[1].bold).toBe(true)
    expect(second.runs[3].italic).toBe(true)
    // accent2 at lumMod 75%: darker than accent2 itself.
    expect(second.runs[3].color).not.toBe('rgb(255 138 91)')
    expect([one.bullet?.text, two.bullet?.text]).toEqual(['1.', '2.'])
    // The title's colour is the master's tx2, through the colour map.
    expect(named<ShapeEl>(deck.slides[1].elements, 'Title').text!.paras[0].runs[0].color).toBe('rgb(18 105 75)')
    // A link outside is a tooltip; a link to a slide is that slide's index.
    expect(links.runs[0].link).toEqual({ url: 'https://example.com/never-fetched' })
    expect(links.runs[2].link).toEqual({ slide: 4 })
  })

  it('reads shapes: preset geometry, a gradient, a shadow, an arrowhead, rotation and a group\'s frame', () => {
    const els = deck.slides[2].elements
    expect(named<ShapeEl>(els, 'Rounded').fill?.type).toBe('gradient')
    expect(named<ShapeEl>(els, 'Ellipse').shadow).not.toBeNull()
    const conn = named<ShapeEl>(els, 'Connector')
    expect(conn.line).toMatchObject({ tail: true })
    expect(conn.line?.dash).toBeTruthy()
    expect(named<ShapeEl>(els, 'Tilted').box.rot).toBeCloseTo(-10)
    // A group's children are in its frame, scaled by its child extent: a
    // 180pt ellipse in a group drawn at half size is 120px.
    const left = named<ShapeEl>(els, 'Group left')
    expect(left.box.x).toBeCloseTo(0)
    expect(left.box.w).toBeCloseTo(120)
  })

  it('takes pictures from the file only: a crop, a shape, and a box for what it cannot or will not draw', () => {
    const els = deck.slides[3].elements
    const cropped = named<PictureEl>(els, 'Cropped photo')
    expect(cropped.media).toBe('ppt/media/image1.png')
    expect(cropped.crop).toEqual({ l: 0.1, t: 0.1, r: 0.1, b: 0.1 })
    expect(named<PictureEl>(els, 'Round photo').geo).not.toBeNull()
    expect(named<PictureEl>(els, 'Vector drawing')).toMatchObject({ media: null, format: 'emf' })
    // Linked: nothing is fetched, and the box says so.
    expect(named<PictureEl>(els, 'Linked picture')).toMatchObject({ media: null, format: 'linked' })
    expect([...deck.media.keys()]).toEqual(['ppt/media/image1.png'])
    expect((deck.media.get('ppt/media/image1.png') as Blob).type).toBe('image/png')
    expect(deck.skipped).toEqual({ emf: 1, linked: 1 })
  })

  it('reads a table in the default style, with a merged header', () => {
    const t = named<TableEl>(deck.slides[4].elements, 'Table')
    expect(t.cols).toHaveLength(3)
    expect(t.rows).toHaveLength(4)
    expect(t.rows[0].cells[1].colSpan).toBe(2)
    expect(t.rows[0].cells[2].merged).toBe(true)
    // The header row: the accent, bold white.
    expect(t.rows[0].cells[0].fill).toEqual({ type: 'solid', color: 'rgb(18 105 75)' })
    expect(t.rows[0].cells[0].text!.paras[0].runs[0]).toMatchObject({ bold: true, color: 'rgb(255 255 255)' })
    // Banded rows differ.
    expect(t.rows[1].cells[0].fill).not.toEqual(t.rows[2].cells[0].fill)
  })

  it('reads a chart from the numbers cached with it', () => {
    const c = named<ChartEl>(deck.slides[5].elements, 'Chart').chart!
    expect(c.type).toBe('column')
    expect(c.categories).toEqual(['Q1', 'Q2', 'Q3', 'Q4'])
    expect(c.series.map((s) => [s.name, s.values])).toEqual([
      ['Product', [120, 135, 150, 170]],
      ['Services', [80, 95, 90, 110]],
    ])
    expect(c.legend).toBe('b')
  })

  it('reads vertical East Asian text and the notes', () => {
    expect(named<ShapeEl>(deck.slides[7].elements, 'Vertical').text!.vertical).toBe('eaVert')
    expect(deck.slides[0].notes).toBe('Speaker notes say welcome to the fixture.')
    expect(deck.slides[2].notes).toBe('')
  })

  it('gives every paragraph a piece for find, in reading order, and an outline for Source', () => {
    expect(deck.slides[1].pieces.map((p) => p.text)).toContain('Numbered two')
    const o = outline(deck, { slide: (n) => `Slide ${n}`, hidden: 'hidden', notes: 'Notes' })
    expect(o).toContain('# Slide 1\nQuarterly fixture deck\nDrawn from the file, nothing fetched')
    expect(o).toContain('# Slide 7 (hidden)')
    expect(o).toContain('> Speaker notes say welcome to the fixture.')
  })

  it('stops at the slide limit it is given', async () => {
    const few = await readPptx(load('deck.pptx'), { ...LIMITS, slides: 3 })
    expect(few.slides).toHaveLength(3)
  })
})

describe('readPptx on what is not a deck', () => {
  it('reads a presentation that names a slide it does not have as one with none', async () => {
    expect((await readPptx(load('broken.pptx'))).slides).toHaveLength(0)
  })

  it('refuses what is not a zip with the reason', async () => {
    await expect(readPptx(new TextEncoder().encode('not a zip'))).rejects.toBeInstanceOf(DeckError)
  })
})

describe('autoNumber', () => {
  it('numbers the schemes', () => {
    expect(autoNumber('arabicPeriod', 3)).toBe('3.')
    expect(autoNumber('arabicParenR', 2)).toBe('2)')
    expect(autoNumber('romanUcPeriod', 4)).toBe('IV.')
    expect(autoNumber('alphaLcParenBoth', 28)).toBe('(ab)')
    expect(autoNumber('circleNumDbPlain', 3)).toBe('③')
    expect(autoNumber('ea1ChsPeriod', 12)).toBe('十二、')
  })
})
