import { child, children, type XNode } from './xml'

/**
 * A shape's outline as SVG paths, in the shape's own pixels.
 *
 * Preset geometries are a table of about two hundred formulas in the spec;
 * this is the ones decks are made of -- rectangles, rounded and cut,
 * ellipses, the arrows, the callouts' bodies, the flowchart set, stars --
 * with the adjust values a shape carries, and a rectangle for the rest, which
 * is what the shape's box is anyway. Custom geometry is drawn as written.
 */

export interface GeoPath {
  d: string
  /** False for a path the spec draws with `fill="none"`: a line, an arc. */
  fill: boolean
  stroke: boolean
}

const f = (n: number) => +n.toFixed(2)

/** The shape's adjust values by name (`adj`, `adj1`...), as fractions of 100000. */
export function adjustments(prstGeom: XNode | undefined): Record<string, number> {
  const out: Record<string, number> = {}
  for (const gd of children(child(prstGeom, 'avLst'), 'gd')) {
    const m = /^val\s+(-?\d+)$/.exec(gd.attrs.fmla ?? '')
    if (gd.attrs.name && m) out[gd.attrs.name] = parseInt(m[1], 10)
  }
  return out
}

function poly(pts: [number, number][]): string {
  return pts.map(([x, y], i) => `${i ? 'L' : 'M'}${f(x)} ${f(y)}`).join(' ') + ' Z'
}

function roundRect(w: number, h: number, r: number): string {
  r = Math.max(0, Math.min(r, w / 2, h / 2))
  if (r === 0) return poly([[0, 0], [w, 0], [w, h], [0, h]])
  return (
    `M${f(r)} 0 H${f(w - r)} A${f(r)} ${f(r)} 0 0 1 ${f(w)} ${f(r)} V${f(h - r)} ` +
    `A${f(r)} ${f(r)} 0 0 1 ${f(w - r)} ${f(h)} H${f(r)} A${f(r)} ${f(r)} 0 0 1 0 ${f(h - r)} V${f(r)} ` +
    `A${f(r)} ${f(r)} 0 0 1 ${f(r)} 0 Z`
  )
}

function ellipse(cx: number, cy: number, rx: number, ry: number): string {
  return `M${f(cx - rx)} ${f(cy)} A${f(rx)} ${f(ry)} 0 1 0 ${f(cx + rx)} ${f(cy)} A${f(rx)} ${f(ry)} 0 1 0 ${f(cx - rx)} ${f(cy)} Z`
}

function star(w: number, h: number, points: number, inner: number): string {
  const pts: [number, number][] = []
  for (let i = 0; i < points * 2; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / points
    const r = i % 2 === 0 ? 1 : inner
    pts.push([w / 2 + (w / 2) * r * Math.cos(a), h / 2 + (h / 2) * r * Math.sin(a)])
  }
  return poly(pts)
}

function regular(w: number, h: number, n: number): string {
  const pts: [number, number][] = []
  for (let i = 0; i < n; i++) {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / n
    pts.push([w / 2 + (w / 2) * Math.cos(a), h / 2 + (h / 2) * Math.sin(a)])
  }
  return poly(pts)
}

const filled = (d: string): GeoPath[] => [{ d, fill: true, stroke: true }]

/** A preset's outline, or null when this table does not have it. */
export function presetPath(prst: string, w: number, h: number, adj: Record<string, number>): GeoPath[] | null {
  const ss = Math.min(w, h)
  const a = (name: string, dflt: number) => (adj[name] ?? dflt) / 100_000
  switch (prst) {
    case 'rect':
    case 'flowChartProcess':
    case 'flowChartPredefinedProcess':
    case 'flowChartInternalStorage':
    case 'wedgeRectCallout':
    case 'borderCallout1':
    case 'accentCallout1':
    case 'callout1':
    case 'textBox':
      return filled(poly([[0, 0], [w, 0], [w, h], [0, h]]))
    case 'roundRect':
    case 'wedgeRoundRectCallout':
      return filled(roundRect(w, h, ss * a('adj', 16667)))
    case 'flowChartAlternateProcess':
      return filled(roundRect(w, h, ss * 0.1667))
    case 'flowChartTerminator':
      return filled(roundRect(w, h, Math.min(w, h) / 2))
    case 'round2SameRect': {
      const r = Math.min(ss * a('adj1', 16667), w / 2, h / 2)
      return filled(
        `M${f(r)} 0 H${f(w - r)} A${f(r)} ${f(r)} 0 0 1 ${f(w)} ${f(r)} V${f(h)} H0 V${f(r)} A${f(r)} ${f(r)} 0 0 1 ${f(r)} 0 Z`,
      )
    }
    case 'round1Rect': {
      const r = Math.min(ss * a('adj', 16667), w / 2, h / 2)
      return filled(`M0 0 H${f(w - r)} A${f(r)} ${f(r)} 0 0 1 ${f(w)} ${f(r)} V${f(h)} H0 Z`)
    }
    case 'snip1Rect': {
      const s = ss * a('adj', 16667)
      return filled(poly([[0, 0], [w - s, 0], [w, s], [w, h], [0, h]]))
    }
    case 'snip2SameRect': {
      const s = ss * a('adj1', 16667)
      return filled(poly([[s, 0], [w - s, 0], [w, s], [w, h], [0, h], [0, s]]))
    }
    case 'ellipse':
    case 'flowChartConnector':
    case 'wedgeEllipseCallout':
    case 'cloud':
    case 'cloudCallout':
      return filled(ellipse(w / 2, h / 2, w / 2, h / 2))
    case 'triangle': {
      const x = w * a('adj', 50000)
      return filled(poly([[x, 0], [w, h], [0, h]]))
    }
    case 'rtTriangle':
      return filled(poly([[0, 0], [w, h], [0, h]]))
    case 'diamond':
    case 'flowChartDecision':
      return filled(poly([[w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]]))
    case 'parallelogram':
    case 'flowChartInputOutput': {
      const x = prst === 'parallelogram' ? ss * a('adj', 25000) : w / 5
      return filled(poly([[x, 0], [w, 0], [w - x, h], [0, h]]))
    }
    case 'trapezoid': {
      const x = ss * a('adj', 25000)
      return filled(poly([[x, 0], [w - x, 0], [w, h], [0, h]]))
    }
    case 'pentagon':
      return filled(regular(w, h, 5))
    case 'hexagon': {
      const x = ss * a('adj', 25000)
      return filled(poly([[x, 0], [w - x, 0], [w, h / 2], [w - x, h], [x, h], [0, h / 2]]))
    }
    case 'heptagon':
      return filled(regular(w, h, 7))
    case 'octagon': {
      const x = ss * a('adj', 29289)
      return filled(poly([[x, 0], [w - x, 0], [w, x], [w, h - x], [w - x, h], [x, h], [0, h - x], [0, x]]))
    }
    case 'decagon':
      return filled(regular(w, h, 10))
    case 'dodecagon':
      return filled(regular(w, h, 12))
    case 'homePlate': {
      const x = ss * a('adj', 50000)
      return filled(poly([[0, 0], [w - x, 0], [w, h / 2], [w - x, h], [0, h]]))
    }
    case 'chevron': {
      const x = ss * a('adj', 50000)
      return filled(poly([[0, 0], [w - x, 0], [w, h / 2], [w - x, h], [0, h], [x, h / 2]]))
    }
    case 'rightArrow':
    case 'leftArrow': {
      const t = h * a('adj1', 50000)
      const head = ss * a('adj2', 50000)
      const y1 = (h - t) / 2
      const y2 = y1 + t
      const pts: [number, number][] = [[0, y1], [w - head, y1], [w - head, 0], [w, h / 2], [w - head, h], [w - head, y2], [0, y2]]
      return filled(poly(prst === 'rightArrow' ? pts : pts.map(([x, y]) => [w - x, y])))
    }
    case 'upArrow':
    case 'downArrow': {
      const t = w * a('adj1', 50000)
      const head = ss * a('adj2', 50000)
      const x1 = (w - t) / 2
      const x2 = x1 + t
      const pts: [number, number][] = [[x1, h], [x1, head], [0, head], [w / 2, 0], [w, head], [x2, head], [x2, h]]
      return filled(poly(prst === 'upArrow' ? pts : pts.map(([x, y]) => [x, h - y])))
    }
    case 'leftRightArrow': {
      const t = h * a('adj1', 50000)
      const head = ss * a('adj2', 50000)
      const y1 = (h - t) / 2
      const y2 = y1 + t
      return filled(poly([[0, h / 2], [head, 0], [head, y1], [w - head, y1], [w - head, 0], [w, h / 2], [w - head, h], [w - head, y2], [head, y2], [head, h]]))
    }
    case 'notchedRightArrow': {
      const t = h * a('adj1', 50000)
      const head = ss * a('adj2', 50000)
      const y1 = (h - t) / 2
      const y2 = y1 + t
      return filled(poly([[0, y1], [w - head, y1], [w - head, 0], [w, h / 2], [w - head, h], [w - head, y2], [0, y2], [head / 2, h / 2]]))
    }
    case 'star4':
      return filled(star(w, h, 4, 0.25))
    case 'star5':
      return filled(star(w, h, 5, 0.382))
    case 'star6':
      return filled(star(w, h, 6, 0.5))
    case 'star8':
      return filled(star(w, h, 8, 0.6))
    case 'star10':
    case 'star12':
      return filled(star(w, h, prst === 'star10' ? 10 : 12, 0.65))
    case 'plus':
    case 'mathPlus': {
      const x = ss * a('adj', 25000)
      return filled(poly([[x, 0], [w - x, 0], [w - x, x], [w, x], [w, h - x], [w - x, h - x], [w - x, h], [x, h], [x, h - x], [0, h - x], [0, x], [x, x]]))
    }
    case 'donut': {
      const t = ss * a('adj', 25000)
      return [{ d: ellipse(w / 2, h / 2, w / 2, h / 2) + ' ' + ellipse(w / 2, h / 2, Math.max(0, w / 2 - t), Math.max(0, h / 2 - t)), fill: true, stroke: true }]
    }
    case 'frame': {
      const t = ss * a('adj1', 12500)
      return [{ d: poly([[0, 0], [w, 0], [w, h], [0, h]]) + ' ' + poly([[t, t], [t, h - t], [w - t, h - t], [w - t, t]]), fill: true, stroke: true }]
    }
    case 'heart':
      return filled(
        `M${f(w / 2)} ${f(h / 4)} C${f(w / 2)} 0 0 0 0 ${f(h / 3)} C0 ${f(h * 0.6)} ${f(w / 2)} ${f(h * 0.8)} ${f(w / 2)} ${f(h)} ` +
          `C${f(w / 2)} ${f(h * 0.8)} ${f(w)} ${f(h * 0.6)} ${f(w)} ${f(h / 3)} C${f(w)} 0 ${f(w / 2)} 0 ${f(w / 2)} ${f(h / 4)} Z`,
      )
    case 'can':
    case 'flowChartMagneticDisk': {
      const ry = Math.min(h * 0.5, ss * a('adj', 25000)) / 2
      return [
        { d: `M0 ${f(ry)} A${f(w / 2)} ${f(ry)} 0 0 1 ${f(w)} ${f(ry)} V${f(h - ry)} A${f(w / 2)} ${f(ry)} 0 0 1 0 ${f(h - ry)} Z`, fill: true, stroke: true },
        { d: `M0 ${f(ry)} A${f(w / 2)} ${f(ry)} 0 0 0 ${f(w)} ${f(ry)}`, fill: false, stroke: true },
      ]
    }
    case 'flowChartDocument':
      return filled(`M0 0 H${f(w)} V${f(h * 0.83)} C${f(w * 0.75)} ${f(h * 0.7)} ${f(w * 0.25)} ${f(h * 1.05)} 0 ${f(h * 0.9)} Z`)
    case 'flowChartManualInput':
      return filled(poly([[0, h * 0.2], [w, 0], [w, h], [0, h]]))
    case 'flowChartPreparation':
      return filled(poly([[w * 0.2, 0], [w * 0.8, 0], [w, h / 2], [w * 0.8, h], [w * 0.2, h], [0, h / 2]]))
    case 'flowChartOffpageConnector':
      return filled(poly([[0, 0], [w, 0], [w, h * 0.8], [w / 2, h], [0, h * 0.8]]))
    case 'line':
    case 'straightConnector1':
    case 'curvedConnector2':
    case 'curvedConnector3':
    case 'curvedConnector4':
    case 'curvedConnector5':
      return [{ d: `M0 0 L${f(w)} ${f(h)}`, fill: false, stroke: true }]
    case 'bentConnector2':
      return [{ d: `M0 0 H${f(w)} V${f(h)}`, fill: false, stroke: true }]
    case 'bentConnector3': {
      const x = w * a('adj1', 50000)
      return [{ d: `M0 0 H${f(x)} V${f(h)} H${f(w)}`, fill: false, stroke: true }]
    }
    case 'bentConnector4':
    case 'bentConnector5': {
      const x = w * a('adj1', 50000)
      return [{ d: `M0 0 H${f(x)} V${f(h)} H${f(w)}`, fill: false, stroke: true }]
    }
    case 'arc': {
      // adj1, adj2: start and end angles in 60000ths of a degree.
      const s = ((adj.adj1 ?? 16_200_000) / 60_000) * (Math.PI / 180)
      const e = ((adj.adj2 ?? 0) / 60_000) * (Math.PI / 180)
      const p = (t: number) => [w / 2 + (w / 2) * Math.cos(t), h / 2 + (h / 2) * Math.sin(t)]
      const [x1, y1] = p(s)
      const [x2, y2] = p(e)
      let sweep = e - s
      if (sweep <= 0) sweep += 2 * Math.PI
      return [{ d: `M${f(x1)} ${f(y1)} A${f(w / 2)} ${f(h / 2)} 0 ${sweep > Math.PI ? 1 : 0} 1 ${f(x2)} ${f(y2)}`, fill: false, stroke: true }]
    }
    case 'pie':
    case 'chord': {
      const s = ((adj.adj1 ?? 0) / 60_000) * (Math.PI / 180)
      const e = ((adj.adj2 ?? 16_200_000) / 60_000) * (Math.PI / 180)
      const p = (t: number) => [w / 2 + (w / 2) * Math.cos(t), h / 2 + (h / 2) * Math.sin(t)]
      const [x1, y1] = p(s)
      const [x2, y2] = p(e)
      let sweep = e - s
      if (sweep <= 0) sweep += 2 * Math.PI
      const arc = `A${f(w / 2)} ${f(h / 2)} 0 ${sweep > Math.PI ? 1 : 0} 1 ${f(x2)} ${f(y2)}`
      return filled(prst === 'pie' ? `M${f(w / 2)} ${f(h / 2)} L${f(x1)} ${f(y1)} ${arc} Z` : `M${f(x1)} ${f(y1)} ${arc} Z`)
    }
    case 'leftBracket':
      return [{ d: `M${f(w)} 0 Q0 0 0 ${f(h * 0.1)} V${f(h * 0.9)} Q0 ${f(h)} ${f(w)} ${f(h)}`, fill: false, stroke: true }]
    case 'rightBracket':
      return [{ d: `M0 0 Q${f(w)} 0 ${f(w)} ${f(h * 0.1)} V${f(h * 0.9)} Q${f(w)} ${f(h)} 0 ${f(h)}`, fill: false, stroke: true }]
    case 'leftBrace':
      return [{ d: `M${f(w)} 0 Q${f(w / 2)} 0 ${f(w / 2)} ${f(h * 0.15)} V${f(h * 0.4)} Q${f(w / 2)} ${f(h / 2)} 0 ${f(h / 2)} Q${f(w / 2)} ${f(h / 2)} ${f(w / 2)} ${f(h * 0.6)} V${f(h * 0.85)} Q${f(w / 2)} ${f(h)} ${f(w)} ${f(h)}`, fill: false, stroke: true }]
    case 'rightBrace':
      return [{ d: `M0 0 Q${f(w / 2)} 0 ${f(w / 2)} ${f(h * 0.15)} V${f(h * 0.4)} Q${f(w / 2)} ${f(h / 2)} ${f(w)} ${f(h / 2)} Q${f(w / 2)} ${f(h / 2)} ${f(w / 2)} ${f(h * 0.6)} V${f(h * 0.85)} Q${f(w / 2)} ${f(h)} 0 ${f(h)}`, fill: false, stroke: true }]
  }
  return null
}

/**
 * Custom geometry: each `a:path` in its own coordinate space (`w`, `h`),
 * scaled to the shape's box. Guides (`gdLst`) are not evaluated: a point that
 * names one rather than a number is read as 0, which bends the rare shape
 * that uses them rather than dropping it.
 */
export function customPaths(custGeom: XNode, w: number, h: number): GeoPath[] {
  const out: GeoPath[] = []
  for (const p of children(child(custGeom, 'pathLst'), 'path')) {
    const pw = parseInt(p.attrs.w ?? '0', 10) || w
    const ph = parseInt(p.attrs.h ?? '0', 10) || h
    const sx = p.attrs.w ? w / pw : 1
    const sy = p.attrs.h ? h / ph : 1
    const num = (v: string | undefined) => {
      const n = parseInt(v ?? '0', 10)
      return Number.isFinite(n) ? n : 0
    }
    const pt = (n: XNode | undefined): [number, number] => [num(n?.attrs.x) * sx, num(n?.attrs.y) * sy]
    let d = ''
    let cx = 0
    let cy = 0
    for (const c of p.children) {
      switch (c.name) {
        case 'moveTo': {
          ;[cx, cy] = pt(child(c, 'pt'))
          d += `M${f(cx)} ${f(cy)} `
          break
        }
        case 'lnTo': {
          ;[cx, cy] = pt(child(c, 'pt'))
          d += `L${f(cx)} ${f(cy)} `
          break
        }
        case 'cubicBezTo': {
          const ps = children(c, 'pt').map(pt)
          if (ps.length === 3) {
            d += `C${ps.map(([x, y]) => `${f(x)} ${f(y)}`).join(' ')} `
            ;[cx, cy] = ps[2]
          }
          break
        }
        case 'quadBezTo': {
          const ps = children(c, 'pt').map(pt)
          if (ps.length === 2) {
            d += `Q${ps.map(([x, y]) => `${f(x)} ${f(y)}`).join(' ')} `
            ;[cx, cy] = ps[1]
          }
          break
        }
        case 'arcTo': {
          // An arc of the ellipse (wR, hR) from the current point, starting
          // at stAng and sweeping swAng (60000ths of a degree).
          const wr = num(c.attrs.wR) * sx
          const hr = num(c.attrs.hR) * sy
          const st = (num(c.attrs.stAng) / 60_000) * (Math.PI / 180)
          const sw = (num(c.attrs.swAng) / 60_000) * (Math.PI / 180)
          if (wr === 0 || hr === 0) break
          const ocx = cx - wr * Math.cos(st)
          const ocy = cy - hr * Math.sin(st)
          const ex = ocx + wr * Math.cos(st + sw)
          const ey = ocy + hr * Math.sin(st + sw)
          if (Math.abs(sw) >= 2 * Math.PI - 1e-6) {
            // A whole ellipse: two halves, since one arc from a point to itself draws nothing.
            const mx = ocx + wr * Math.cos(st + Math.PI)
            const my = ocy + hr * Math.sin(st + Math.PI)
            d += `A${f(wr)} ${f(hr)} 0 0 ${sw > 0 ? 1 : 0} ${f(mx)} ${f(my)} A${f(wr)} ${f(hr)} 0 0 ${sw > 0 ? 1 : 0} ${f(cx)} ${f(cy)} `
          } else {
            d += `A${f(wr)} ${f(hr)} 0 ${Math.abs(sw) > Math.PI ? 1 : 0} ${sw > 0 ? 1 : 0} ${f(ex)} ${f(ey)} `
            cx = ex
            cy = ey
          }
          break
        }
        case 'close':
          d += 'Z '
          break
      }
    }
    if (d) out.push({ d: d.trim(), fill: p.attrs.fill !== 'none', stroke: p.attrs.stroke !== 'false' && p.attrs.stroke !== '0' })
  }
  return out
}
