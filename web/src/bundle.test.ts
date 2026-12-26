import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * What the panel's first paint carries, and what it does not.
 *
 * The file viewer is its own chunk, fetched the first time a file is opened
 * (viewer/lazy.tsx), so that it -- and the tokenisers later batches bring with
 * it -- costs nothing to somebody who never opens a file. One static import of
 * it anywhere in the main graph puts all of it back into the first paint, and
 * nothing else would notice: every check still passes, just slower.
 *
 * Read from the committed bundle, which `head-check` keeps equal to the
 * source. A number raised here is a decision about the first paint; raise it
 * in the same commit as the thing that grew it, and say why.
 */
const DIST = new URL('../../internal/webui/dist/assets/', import.meta.url).pathname

function chunk(prefix: string): { name: string; bytes: number; text: string } | null {
  const name = readdirSync(DIST).find((f) => f.startsWith(prefix) && f.endsWith('.js'))
  if (!name) return null
  const path = join(DIST, name)
  return { name, bytes: statSync(path).size, text: readFileSync(path, 'utf8') }
}

describe('the bundle', () => {
  const main = chunk('index-')
  const viewer = chunk('FileViewer-')

  it('has the viewer as a chunk of its own', () => {
    expect(main, 'no main chunk in the committed bundle').not.toBeNull()
    expect(viewer, 'the viewer is not a separate chunk; something imports it statically').not.toBeNull()
  })

  it('keeps the viewer out of the first paint', () => {
    // A string only the viewer's find bar draws.
    expect(main!.text).not.toContain('viewer-findbar')
    expect(viewer!.text).toContain('viewer-findbar')
  })

  it('stays inside its sizes', () => {
    // 1.40 MB until the screen keeper and the settings' two new groups, folds
    // and both languages of their strings took it 590 bytes over; all of it
    // is drawn on the settings page or runs from the first paint, so none of
    // it can wait in a chunk. The sidebar's drag, rebuilt, added about 15 KB
    // (useSidebarDrag, its planner and its words) and is in the main chunk
    // on purpose, because it answers the first press in the sidebar and a
    // fetch there is a drag that starts late. The December audit added about
    // 16 KB across the bilingual dictionary, ARIA keyboard wiring, confirm
    // gates, socket backpressure and single-flight plugin prompts, all on
    // primary routes that mount synchronously.
    // Sharing a session with a person (docs/collab.md) added about 23 KB:
    // the header card, the invite dialog, the Sharing page's list, their
    // store, and both languages of the guest page's strings, which share
    // the one dictionary. The card is what a click on the session's title
    // opens, so a fetch there would be a card that opens late. The guest
    // page itself is a build of its own and adds nothing here. Each raised
    // the limit from the same base on its own branch, so the two met in a
    // merge at 1.468 MB. Who else is on a session (collab/LiveMarks.tsx,
    // activity.ts) added about 8.5 KB: the row's and the title's pill, the
    // ring, the corner card, the keycaps and their strings, all drawn by
    // the sidebar and the terminal from the first paint. Signed-in devices
    // added about 10.7 KB: the list in Settings, the card a new sign-in
    // raises and both languages of their strings. The card is not fetched
    // when it is needed: it is the warning that somebody else is in, and a
    // warning that waits on a request is one a bad network withholds.
    // Messages between sessions added about 4 KB here: both languages of
    // their strings, the socket's event and the toast. The page itself is
    // its own chunk, about 24 KB, fetched only on /messages. Folders from
    // the browser's machine add both languages of their strings and the
    // driver that polls for this browser's folders; the section, its
    // dialogs and the code that serves a folder are chunks of their own,
    // after the first build put 16 KB of them here.
    expect(main!.bytes, `${main!.name}`).toBeLessThanOrEqual(1_496_000)
    // 48 KB in batch 1; Prism's core joined it in batch 2, about 22 KB; 7a's
    // page keys, footer and the PDF view's wiring, about 2 KB; 7b's notebook
    // parser -- needed here, to know a notebook is one before drawing it --
    // and the wiring for notebooks, fonts and encodings, about 4 KB. The
    // font's name parser is in the specimen's chunk, not this one. The zoom
    // buttons and select-all, about 2 KB; editing's header, keys and the
    // question before edits are dropped, about 3 KB -- the editor itself is
    // its own chunk, below. The archive tree's and the database strip's
    // wiring (7c) landed on main while the editor was being written, and
    // the two met in a merge at 76.8 KB; slides' presentation stepping, the
    // data-directory read-only refusal notice and accessible toolbar labels
    // took it to 80.9 KB.
    expect(viewer!.bytes, `${viewer!.name}`).toBeLessThanOrEqual(83_000)
  })

  it('keeps the Markdown parser in a chunk of its own', () => {
    // Batch 3: mdast and GitHub's extensions, most of a hundred kilobytes that
    // only a document needs, fetched the first time one is opened.
    const md = chunk('Markdown-')
    expect(md, 'the document renderer is not a separate chunk').not.toBeNull()
    expect(md!.bytes, md!.name).toBeLessThanOrEqual(110_000)
    // A node type only the parser and the renderer name.
    expect(md!.text).toContain('footnoteDefinition')
    expect(viewer!.text).not.toContain('footnoteDefinition')
    expect(main!.text).not.toContain('footnoteDefinition')
  })

  it('keeps Prism out of the first paint, and each grammar in a chunk of its own', () => {
    // A string Prism's core carries and nothing of the panel's does.
    expect(main!.text).not.toContain('disableWorkerMessageHandler')
    expect(viewer!.text).toContain('disableWorkerMessageHandler')
    // One chunk per grammar, fetched when a file in it is opened. A loader
    // written as a template string would have pulled them into one, or all
    // of Prism's three hundred.
    const grammars = readdirSync(DIST).filter((f) => /^prism-[a-z0-9-]+-[A-Za-z0-9_-]+\.js$/.test(f))
    expect(grammars.length).toBeGreaterThanOrEqual(38)
    expect(grammars.length).toBeLessThanOrEqual(60)
  })

  it('keeps pdf.js in a chunk of its own, and its worker in a file of its own', () => {
    // 7a: pdf.js is most of half a megabyte, fetched the first time a PDF is
    // opened; its worker is loaded by the browser as a worker, from a file,
    // and would be dead weight inlined into any chunk.
    const pdf = chunk('PdfView-')
    expect(pdf, 'the PDF view is not a separate chunk').not.toBeNull()
    expect(pdf!.bytes, pdf!.name).toBeLessThanOrEqual(460_000)
    // A class name only pdf.js's display layer carries.
    expect(pdf!.text).toContain('RenderingCancelledException')
    expect(viewer!.text).not.toContain('RenderingCancelledException')
    expect(main!.text).not.toContain('RenderingCancelledException')
    const worker = readdirSync(DIST).filter((f) => /^pdf\.worker\.min-[A-Za-z0-9_-]+\.mjs$/.test(f))
    expect(worker, 'the pdf.js worker is not a file of its own').toHaveLength(1)
    // The parser, which is the worker's: in its file and in no chunk.
    expect(readFileSync(join(DIST, worker[0]), 'utf8')).toContain('XRefParseException')
    const js = readdirSync(DIST).filter((f) => f.endsWith('.js'))
    for (const f of js) expect(readFileSync(join(DIST, f), 'utf8'), f).not.toContain('XRefParseException')
  })

  it('carries none of the native canvas pdf.js uses under Node', () => {
    // pdfjs-dist depends, optionally, on @napi-rs/canvas, which it loads
    // only when it runs under Node. It is in node_modules and must never be
    // in what a browser loads. Its name does appear once, as a string in
    // pdf.js's Node-only branch (`createRequire(...)('@napi-rs/canvas')`),
    // which a browser never takes; what must not appear is the package's
    // own code, whose loader names its native binaries `skia.<platform>.node`.
    for (const f of readdirSync(DIST)) {
      if (!/\.(m?js)$/.test(f)) continue
      expect(readFileSync(join(DIST, f), 'utf8'), f).not.toMatch(/skia\.[a-z0-9-]+\.node/)
    }
  })

  it('keeps a deck\'s drawing and its reader in chunks of their own, and out of the viewer', () => {
    // The slides view and the .pptx reader: fetched the first time a deck is
    // opened, and never by anything else. The reader is the larger and is
    // only needed while a deck is read, so it is its own chunk beside the view.
    const view = chunk('SlidesView-')
    const reader = chunk('load-')
    expect(view, 'the slides view is not a separate chunk').not.toBeNull()
    expect(reader, 'the deck reader is not a separate chunk').not.toBeNull()
    expect(view!.bytes, view!.name).toBeLessThanOrEqual(36_000)
    expect(reader!.bytes, reader!.name).toBeLessThanOrEqual(56_000)
    // Strings only the reader carries: the inflation it asks the browser
    // for, and the slide-show actions a link can name.
    expect(reader!.text).toContain('deflate-raw')
    expect(reader!.text).toContain('ppaction://hlinkshowjump')
    for (const c of [main!, viewer!, view!]) expect(c.text, c.name).not.toContain('deflate-raw')
    // No font is fetched for a slide: the chunk names no web font and no URL
    // scheme the network would answer.
    expect(view!.text).not.toMatch(/@font-face|https?:\/\/fonts\./)
  })

  it('keeps the notebook and the font specimen in chunks of their own', () => {
    // 7b: each is small, and only a notebook or a font ever needs it.
    const nb = chunk('NotebookView-')
    const font = chunk('FontSpecimen-')
    expect(nb, 'the notebook view is not a separate chunk').not.toBeNull()
    expect(font, 'the font specimen is not a separate chunk').not.toBeNull()
    expect(nb!.bytes, nb!.name).toBeLessThanOrEqual(6_000)
    expect(font!.bytes, font!.name).toBeLessThanOrEqual(6_000)
    // The specimen's pangram is in its chunk and not the viewer's.
    expect(font!.text).toContain('quick brown fox')
    expect(viewer!.text).not.toContain('quick brown fox')
  })

  it('keeps the editor and its grammars in chunks of their own', () => {
    // CodeMirror is a third of a megabyte, and only somebody who edits a
    // file ever needs it. A string only its view draws.
    const editor = chunk('FileEditor-')
    expect(editor, 'the editor is not a separate chunk').not.toBeNull()
    expect(editor!.text).toContain('cm-scroller')
    expect(main!.text).not.toContain('cm-scroller')
    expect(viewer!.text).not.toContain('cm-scroller')
    expect(editor!.bytes, editor!.name).toBeLessThanOrEqual(340_000)
    // A grammar per language, fetched with the first file in it. C++ is the
    // largest, its parse tables about 100 KB. HTML, CSS and JavaScript are
    // stubs: Markdown brings all three, so they are chunks they share.
    for (const lang of ['javascript', 'python', 'go', 'rust', 'json', 'markdown', 'yaml', 'html', 'css', 'cpp']) {
      const c = chunk(`lang-${lang}-`)
      expect(c, `no chunk for ${lang}`).not.toBeNull()
      expect(c!.bytes, c!.name).toBeLessThanOrEqual(110_000)
    }
    // What the grammars share -- the HTML, CSS and JavaScript parsers, the LR
    // runtime -- is in chunks named for the packages' dist/index.js. Nothing
    // else in the bundle is named that today; something that is, is
    // something to look at.
    for (const f of readdirSync(DIST).filter((n) => n.startsWith('dist-') && n.endsWith('.js'))) {
      expect(statSync(join(DIST, f)).size, f).toBeLessThanOrEqual(110_000)
    }
  })

  it('keeps the archive and the database views in chunks of their own', () => {
    // 7c: only an archive or a database needs either. The listings are read
    // and checked in the main chunk (protocol/listings.ts), with the rest of
    // the API; what draws them, footers included, is not. The viewer's chunk
    // took the wiring and stayed under its 72 KB line (71.8 KB).
    const arc = chunk('ArchiveView-')
    const db = chunk('SqliteView-')
    expect(arc, 'the archive view is not a separate chunk').not.toBeNull()
    expect(db, 'the database view is not a separate chunk').not.toBeNull()
    expect(arc!.bytes, arc!.name).toBeLessThanOrEqual(8_000)
    expect(db!.bytes, db!.name).toBeLessThanOrEqual(5_000)
    // The tree's builder is in its chunk and not the viewer's.
    expect(arc!.text).toContain('archive-toggle')
    expect(viewer!.text).not.toContain('archive-toggle')
    expect(db!.text).toContain('sqlite-tables')
    expect(viewer!.text).not.toContain('sqlite-tables')
  })
})
