import { safeText } from '../../text'
import { niceScale } from './chartmath'
import type { Chart } from './model'

/**
 * A chart from the numbers the file cached with it: PowerPoint saves every
 * chart's last values next to its definition, so a deck's charts can be
 * drawn without the workbook behind them. Bars, columns, lines, areas, pies,
 * doughnuts, scatters on their own x values and radars, clustered or
 * stacked, and a bar chart with a line over it; the styling is the deck's
 * series colours on plain axes, not the chart's own formatting.
 */

const FONT = 13

function label(v: number, percent: boolean): string {
  if (percent) return `${Math.round(v * 100)}%`
  const a = Math.abs(v)
  if (a >= 1e9) return `${+(v / 1e9).toFixed(1)}B`
  if (a >= 1e6) return `${+(v / 1e6).toFixed(1)}M`
  if (a >= 1e4) return `${+(v / 1e3).toFixed(1)}K`
  return String(+v.toFixed(2))
}

export function ChartView({ chart, w, h }: { chart: Chart; w: number; h: number }) {
  const { series, ink } = chart
  const categories = chart.categories.map(safeText)
  // Not Math.max(...series): past about 120,000 arguments that throws.
  const n = series.reduce((m, s) => Math.max(m, s.values.length), categories.length)
  const titleH = chart.title ? FONT * 2 : 0
  const legendItems = chart.type === 'pie' || chart.type === 'doughnut' ? categories.slice(0, 24) : series.map((s) => safeText(s.name))
  const legendSide = chart.legend === 'l' || chart.legend === 'r'
  const legendW = chart.legend && legendSide ? Math.min(w * 0.3, 160) : 0
  const legendH = chart.legend && !legendSide ? FONT * 2 : 0
  const area = {
    x: chart.legend === 'l' ? legendW : 0,
    y: titleH + (chart.legend === 't' ? legendH : 0),
    w: w - legendW,
    h: h - titleH - legendH,
  }
  const colorOf = (i: number) => (chart.type === 'pie' || chart.type === 'doughnut' ? (series[0]?.points[i] ?? '#888') : (series[i]?.color ?? '#888'))

  let plot: React.ReactNode
  if (n === 0 || series.length === 0) {
    plot = null
  } else if (chart.type === 'pie' || chart.type === 'doughnut') {
    const vals = (series[0]?.values ?? []).map((v) => Math.max(0, v ?? 0))
    const total = vals.reduce((a, b) => a + b, 0) || 1
    const cx = area.x + area.w / 2
    const cy = area.y + area.h / 2
    const r = Math.max(4, Math.min(area.w, area.h) / 2 - 8)
    const inner = chart.type === 'doughnut' ? r * 0.55 : 0
    let a0 = -Math.PI / 2
    plot = vals.map((v, i) => {
      const a1 = a0 + (v / total) * Math.PI * 2
      const large = a1 - a0 > Math.PI ? 1 : 0
      const p = (a: number, rr: number) => `${(cx + rr * Math.cos(a)).toFixed(2)} ${(cy + rr * Math.sin(a)).toFixed(2)}`
      const whole = v / total > 0.9999
      const d = whole
        ? `M${p(0, r)} A${r} ${r} 0 1 1 ${p(Math.PI, r)} A${r} ${r} 0 1 1 ${p(0, r)} Z` + (inner ? ` M${p(0, inner)} A${inner} ${inner} 0 1 0 ${p(Math.PI, inner)} A${inner} ${inner} 0 1 0 ${p(0, inner)} Z` : '')
        : inner
          ? `M${p(a0, r)} A${r} ${r} 0 ${large} 1 ${p(a1, r)} L${p(a1, inner)} A${inner} ${inner} 0 ${large} 0 ${p(a0, inner)} Z`
          : `M${cx} ${cy} L${p(a0, r)} A${r} ${r} 0 ${large} 1 ${p(a1, r)} Z`
      const mid = (a0 + a1) / 2
      const lr = inner ? (r + inner) / 2 : r * 0.65
      const out = (
        <g key={i}>
          <path d={d} fill={colorOf(i)} stroke="#fff" strokeWidth={1.5} fillRule="evenodd" />
          {v / total >= 0.04 && (
            <text x={cx + lr * Math.cos(mid)} y={cy + lr * Math.sin(mid)} fontSize={FONT} fill="#fff" textAnchor="middle" dominantBaseline="central">
              {`${Math.round((v / total) * 100)}%`}
            </text>
          )}
        </g>
      )
      a0 = a1
      return out
    })
  } else if (chart.type === 'radar') {
    let hi = 0
    for (const s of series) for (const v of s.values) if (v !== null && v > hi) hi = v
    const scale = niceScale(0, hi)
    const cx = area.x + area.w / 2
    const cy = area.y + area.h / 2
    const r = Math.max(4, Math.min(area.w, area.h) / 2 - FONT * 2)
    const at = (i: number, v: number): [number, number] => {
      const a = -Math.PI / 2 + (i / n) * Math.PI * 2
      const rr = (Math.max(0, v - scale.min) / (scale.max - scale.min || 1)) * r
      return [cx + rr * Math.cos(a), cy + rr * Math.sin(a)]
    }
    const rings: number[] = []
    for (let v = scale.step; v <= scale.max + scale.step / 2 && rings.length < 12; v += scale.step) rings.push(v)
    const poly = (v: (i: number) => number) => Array.from({ length: n }, (_, i) => at(i, v(i)).map((c) => c.toFixed(2)).join(' ')).join(' ')
    plot = (
      <>
        {rings.map((v) => (
          <polygon key={v} points={poly(() => v)} fill="none" stroke={ink} strokeOpacity={0.15} />
        ))}
        {Array.from({ length: n }, (_, i) => {
          const [x, y] = at(i, scale.max)
          const [lx, ly] = at(i, scale.max * 1.12)
          return (
            <g key={i}>
              <line x1={cx} y1={cy} x2={x} y2={y} stroke={ink} strokeOpacity={0.2} />
              <text x={lx} y={ly} fontSize={FONT} fill={ink} fillOpacity={0.8} textAnchor="middle" dominantBaseline="central">
                {(categories[i] ?? '').slice(0, 14)}
              </text>
            </g>
          )
        })}
        {series.map((s, si) => (
          <polygon key={`s${si}`} points={poly((i) => s.values[i] ?? 0)} fill={s.color} fillOpacity={0.15} stroke={s.color} strokeWidth={2.5} strokeLinejoin="round" />
        ))}
      </>
    )
  } else {
    const horizontal = chart.type === 'bar'
    // PowerPoint puts a bar chart's first category at the bottom, and a
    // column chart's at the left, unless the axis runs the other way.
    const slot = (i: number) => ((horizontal ? !chart.reverse : !!chart.reverse) ? n - 1 - i : i)
    // A scatter on its own x values, when the file has them as numbers.
    const xs = chart.type === 'scatter' ? series.flatMap((s) => (s.x ?? []).filter((v): v is number => v !== null)) : []
    const xScale = xs.length ? niceScale(xs.reduce((a, b) => Math.min(a, b)), xs.reduce((a, b) => Math.max(a, b))) : null
    const barKind = chart.type === 'bar' || chart.type === 'column' ? 'bar' : chart.type === 'area' ? 'area' : 'line'
    const kindOf = (si: number) => series[si].kind ?? barKind
    const stacked = chart.grouping === 'stacked' || chart.grouping === 'percentStacked'
    const percent = chart.grouping === 'percentStacked'
    const totals = Array.from({ length: n }, (_, i) => series.reduce((a, s) => a + Math.abs(s.values[i] ?? 0), 0) || 1)
    const value = (si: number, i: number) => {
      const v = series[si].values[i] ?? 0
      return percent ? v / totals[i] : v
    }
    let lo = 0
    let hi = 0
    for (let i = 0; i < n; i++) {
      if (stacked && chart.type !== 'line' && chart.type !== 'scatter') {
        let pos = 0
        let neg = 0
        series.forEach((_, si) => {
          const v = value(si, i)
          if (v >= 0) pos += v
          else neg += v
        })
        hi = Math.max(hi, pos)
        lo = Math.min(lo, neg)
      } else {
        series.forEach((_, si) => {
          const v = value(si, i)
          hi = Math.max(hi, v)
          lo = Math.min(lo, v)
        })
      }
    }
    const scale = niceScale(lo, hi)
    const axisW = FONT * 3.2
    const axisH = FONT * 2
    const inner = horizontal
      ? { x: area.x + Math.min(area.w * 0.3, FONT * 8), y: area.y + 6, w: 0, h: 0 }
      : { x: area.x + axisW, y: area.y + 6, w: 0, h: 0 }
    inner.w = area.x + area.w - inner.x - 8
    inner.h = area.y + area.h - inner.y - axisH
    if (inner.w < 10 || inner.h < 10) return null
    const span = scale.max - scale.min || 1
    const along = horizontal ? inner.h : inner.w
    const across = horizontal ? inner.w : inner.h
    const pos = (v: number) => ((v - scale.min) / span) * across
    const ticks: number[] = []
    // A dozen at most, whatever the scale says: the loop's end is the
    // file's numbers.
    for (let v = scale.min; v <= scale.max + scale.step / 2 && ticks.length < 12; v += scale.step) ticks.push(+v.toFixed(10))
    const grid = ticks.map((v) =>
      horizontal ? (
        <g key={v}>
          <line x1={inner.x + pos(v)} x2={inner.x + pos(v)} y1={inner.y} y2={inner.y + inner.h} stroke={ink} strokeOpacity={0.15} />
          <text x={inner.x + pos(v)} y={inner.y + inner.h + FONT * 1.3} fontSize={FONT} fill={ink} fillOpacity={0.7} textAnchor="middle">
            {label(v, percent)}
          </text>
        </g>
      ) : (
        <g key={v}>
          <line x1={inner.x} x2={inner.x + inner.w} y1={inner.y + inner.h - pos(v)} y2={inner.y + inner.h - pos(v)} stroke={ink} strokeOpacity={0.15} />
          <text x={inner.x - 6} y={inner.y + inner.h - pos(v)} fontSize={FONT} fill={ink} fillOpacity={0.7} textAnchor="end" dominantBaseline="central">
            {label(v, percent)}
          </text>
        </g>
      ),
    )
    const band = along / n
    const xAt = (si: number, i: number) => {
      const x = series[si].x?.[i]
      if (xScale && x !== null && x !== undefined) return inner.x + ((x - xScale.min) / (xScale.max - xScale.min || 1)) * inner.w
      return inner.x + band * (slot(i) + 0.5)
    }
    const every = Math.max(1, Math.ceil((n * FONT * (horizontal ? 1.6 : 4)) / along))
    const xTicks: number[] = []
    if (xScale) for (let v = xScale.min; v <= xScale.max + xScale.step / 2 && xTicks.length < 12; v += xScale.step) xTicks.push(+v.toFixed(10))
    const cats = xScale
      ? xTicks.map((v) => (
          <text key={v} x={inner.x + ((v - xScale.min) / (xScale.max - xScale.min || 1)) * inner.w} y={inner.y + inner.h + FONT * 1.3} fontSize={FONT} fill={ink} fillOpacity={0.8} textAnchor="middle">
            {label(v, false)}
          </text>
        ))
      : categories.slice(0, n).map((c, i) =>
      i % every !== 0 ? null : horizontal ? (
        <text key={i} x={inner.x - 6} y={inner.y + band * (slot(i) + 0.5)} fontSize={FONT} fill={ink} fillOpacity={0.8} textAnchor="end" dominantBaseline="central">
          {c.length > 18 ? c.slice(0, 17) + '…' : c}
        </text>
      ) : (
        <text key={i} x={inner.x + band * (slot(i) + 0.5)} y={inner.y + inner.h + FONT * 1.3} fontSize={FONT} fill={ink} fillOpacity={0.8} textAnchor="middle">
          {c.length > 14 ? c.slice(0, 13) + '…' : c}
        </text>
      ),
    )
    const zero = pos(Math.max(scale.min, Math.min(scale.max, 0)))
    const marks: React.ReactNode[] = []
    const bars = series.map((_, si) => si).filter((si) => kindOf(si) === 'bar')
    if (bars.length) {
      const groupW = band * 0.7
      const barW = stacked ? groupW : groupW / bars.length
      const offPos = Array(n).fill(0)
      const offNeg = Array(n).fill(0)
      bars.forEach((si, bi) => {
        const s = series[si]
        for (let i = 0; i < n; i++) {
          const v = value(si, i)
          if (s.values[i] === null || s.values[i] === undefined) continue
          let a: number
          let b: number
          if (stacked) {
            const base = v >= 0 ? offPos[i] : offNeg[i]
            a = pos(base)
            b = pos(base + v)
            if (v >= 0) offPos[i] += v
            else offNeg[i] += v
          } else {
            a = zero
            b = pos(v)
          }
          const lo2 = Math.min(a, b)
          const len = Math.abs(b - a)
          const start = band * slot(i) + (band - groupW) / 2 + (stacked ? 0 : barW * bi)
          marks.push(
            horizontal ? (
              <rect key={`${si}-${i}`} x={inner.x + lo2} y={inner.y + start} width={len} height={Math.max(1, barW - 1)} fill={s.color} />
            ) : (
              <rect key={`${si}-${i}`} x={inner.x + start} y={inner.y + inner.h - lo2 - len} width={Math.max(1, barW - 1)} height={len} fill={s.color} />
            ),
          )
        }
      })
    }
    {
      const acc = Array(n).fill(0)
      const layers = series.map((s, si) => {
        const pts: [number, number][] = []
        if (kindOf(si) === 'bar') return pts
        for (let i = 0; i < n; i++) {
          const raw = s.values[i]
          if (raw === null || raw === undefined) continue
          const v = value(si, i)
          const area = kindOf(si) === 'area'
          const top = stacked && area ? acc[i] + v : v
          if (stacked && area) acc[i] += v
          pts.push([xAt(si, i), inner.y + inner.h - pos(top)])
        }
        return pts
      })
      layers.forEach((pts, si) => {
        if (!pts.length) return
        const line = pts.map(([x, y], k) => `${k ? 'L' : 'M'}${x.toFixed(2)} ${y.toFixed(2)}`).join(' ')
        if (kindOf(si) === 'area') {
          const below = si > 0 && stacked ? layers[si - 1].slice().reverse() : [[pts[pts.length - 1][0], inner.y + inner.h - zero], [pts[0][0], inner.y + inner.h - zero]]
          const d = line + ' ' + below.map(([x, y]) => `L${x.toFixed(2)} ${y.toFixed(2)}`).join(' ') + ' Z'
          marks.push(<path key={`a${si}`} d={d} fill={series[si].color} fillOpacity={0.75} />)
        } else {
          marks.push(<path key={`l${si}`} d={line} fill="none" stroke={series[si].color} strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" />)
          if (pts.length <= 40) pts.forEach(([x, y], k) => marks.push(<circle key={`p${si}-${k}`} cx={x} cy={y} r={3.5} fill={series[si].color} />))
        }
      })
    }
    plot = (
      <>
        {grid}
        {cats}
        {marks}
        <line
          x1={horizontal ? inner.x + zero : inner.x}
          x2={horizontal ? inner.x + zero : inner.x + inner.w}
          y1={horizontal ? inner.y : inner.y + inner.h - zero}
          y2={horizontal ? inner.y + inner.h : inner.y + inner.h - zero}
          stroke={ink}
          strokeOpacity={0.45}
        />
      </>
    )
  }

  const legend = chart.legend ? (
    <g>
      {legendItems.map((name, i) => {
        const x = legendSide ? (chart.legend === 'l' ? 4 : w - legendW + 8) : 0
        const y = legendSide ? area.y + 10 + i * FONT * 1.6 : 0
        if (legendSide && y > h - FONT) return null
        return legendSide ? (
          <g key={i}>
            <rect x={x} y={y - FONT / 2} width={FONT * 0.8} height={FONT * 0.8} fill={colorOf(i)} rx={2} />
            <text x={x + FONT * 1.2} y={y - FONT / 2 + FONT * 0.4} fontSize={FONT} fill={ink} dominantBaseline="central">
              {name.length > 16 ? name.slice(0, 15) + '…' : name}
            </text>
          </g>
        ) : null
      })}
      {!legendSide && (
        <foreignObject x={0} y={chart.legend === 't' ? titleH : h - legendH} width={w} height={legendH}>
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: `0 ${FONT}px`, fontSize: FONT, color: ink, lineHeight: `${legendH}px` }}>
            {legendItems.map((name, i) => (
              <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <span style={{ width: FONT * 0.8, height: FONT * 0.8, background: colorOf(i), borderRadius: 2, display: 'inline-block' }} />
                {name}
              </span>
            ))}
          </div>
        </foreignObject>
      )}
    </g>
  ) : null

  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} data-testid="slide-chart" data-chart={chart.type} style={{ overflow: 'visible', display: 'block' }}>
      {chart.title && (
        <text x={w / 2} y={FONT * 1.2} fontSize={FONT * 1.25} fontWeight={600} fill={ink} textAnchor="middle">
          {safeText(chart.title)}
        </text>
      )}
      {plot}
      {legend}
    </svg>
  )
}
