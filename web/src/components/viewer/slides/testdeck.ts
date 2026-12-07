// A deck built in memory, for the tests that need one shaped a particular
// way: a hostile one, or one with exactly the part a rule is about.

const enc = new TextEncoder()

/** A stored zip of `files`. */
export function zip(files: Record<string, string>): Uint8Array {
  const parts: Uint8Array[] = []
  const dir: Uint8Array[] = []
  let off = 0
  for (const [name, text] of Object.entries(files)) {
    const nb = enc.encode(name)
    const body = enc.encode(text)
    const lh = new DataView(new ArrayBuffer(30))
    lh.setUint32(0, 0x04034b50, true)
    lh.setUint32(18, body.length, true)
    lh.setUint32(22, body.length, true)
    lh.setUint16(26, nb.length, true)
    parts.push(new Uint8Array(lh.buffer), nb, body)
    const ch = new DataView(new ArrayBuffer(46))
    ch.setUint32(0, 0x02014b50, true)
    ch.setUint32(20, body.length, true)
    ch.setUint32(24, body.length, true)
    ch.setUint16(28, nb.length, true)
    ch.setUint32(42, off, true)
    dir.push(new Uint8Array(ch.buffer), nb)
    off += 30 + nb.length + body.length
  }
  const size = dir.reduce((a, b) => a + b.length, 0)
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(8, dir.length / 2, true)
  end.setUint16(10, dir.length / 2, true)
  end.setUint32(12, size, true)
  end.setUint32(16, off, true)
  const all = [...parts, ...dir, new Uint8Array(end.buffer)]
  const out = new Uint8Array(all.reduce((a, b) => a + b.length, 0))
  let o = 0
  for (const p of all) {
    out.set(p, o)
    o += p.length
  }
  return out
}

export const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const rels = (list: [string, string, string][]) =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"${/^https?:/.test(target) ? ' TargetMode="External"' : ''}/>`).join('')}</Relationships>`
export const shape = (i: number) => `<p:sp><p:nvSpPr><p:cNvPr id="${i + 2}" name="s${i}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="9525" cy="9525"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></p:spPr></p:sp>`
export const tree = (inner: string) => `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${inner}</p:spTree></p:cSld>`

/** A deck: one master (with `masterArt` and `masterExtra` on it), `slides` slide parts, and the presentation listing `listed` of them. */
export function deck({ masterArt = '', masterExtra = '', presExtra = '', slides = ['' as string], listed, size = '<p:sldSz cx="9144000" cy="6858000"/>', parts = {}, presRels = [], slideRels = [] }: { masterArt?: string; masterExtra?: string; presExtra?: string; slides?: string[]; listed?: number[]; size?: string; parts?: Record<string, string>; presRels?: [string, string, string][]; slideRels?: [string, string, string][][] }) {
  const ids = (listed ?? slides.map((_, i) => i)).map((i, k) => `<p:sldId id="${256 + k}" r:id="rS${i}"/>`).join('')
  const files: Record<string, string> = {
    'ppt/presentation.xml': `<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rM"/></p:sldMasterIdLst><p:sldIdLst>${ids}</p:sldIdLst>${size}${presExtra}</p:presentation>`,
    'ppt/_rels/presentation.xml.rels': rels([['rM', 'slideMaster', 'slideMasters/slideMaster1.xml'], ...slides.map((_, i): [string, string, string] => [`rS${i}`, 'slide', `slides/slide${i + 1}.xml`]), ...presRels]),
    'ppt/slideMasters/slideMaster1.xml': `<p:sldMaster ${NS}>${tree(masterArt)}<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>${masterExtra}</p:sldMaster>`,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': rels([['rT', 'theme', '../theme/theme1.xml']]),
    'ppt/theme/theme1.xml': `<a:theme ${NS}><a:themeElements><a:clrScheme name="x"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="111111"/></a:dk2><a:lt2><a:srgbClr val="EEEEEE"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1></a:clrScheme><a:fontScheme name="x"><a:majorFont><a:latin typeface="Arial"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`,
  }
  slides.forEach((inner, i) => {
    files[`ppt/slides/slide${i + 1}.xml`] = `<p:sld ${NS}>${tree(inner)}</p:sld>`
    files[`ppt/slides/_rels/slide${i + 1}.xml.rels`] = rels(slideRels[i] ?? [])
  })
  Object.assign(files, parts)
  return zip(files)
}

