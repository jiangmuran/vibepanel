import { createContext, memo, useContext, useId, useMemo } from 'react'
import { Film, ImageOff, Link2, Music } from 'lucide-react'

import { t } from '../../../i18n'
import { safeBody, safeText } from '../../text'
import { ChartView } from './ChartView'
import { CanvasContext, FALLBACK_FONTS, fontStack } from './env'
import type { Box, Cell, El, Fill, Line, Para, Run, Slide, TextBody } from './model'

/**
 * One slide, drawn in its own pixels and scaled as a whole: every element is
 * a positioned box, text is HTML laid out by the browser in the slide's
 * typefaces where this machine has them, outlines are SVG.
 *
 * Nothing here loads anything. Pictures are object URLs made from the file's
 * own bytes; a typeface the machine lacks falls to the stack below, never to
 * a web font; a link is a tooltip.
 */

function fillCss(fill: Fill | null, media: Map<string, string>): React.CSSProperties {
  if (!fill) return {}
  if (fill.type === 'solid') return { background: fill.color }
  if (fill.type === 'gradient') return { backgroundImage: fill.css }
  const url = media.get(fill.media)
  if (!url) return {}
  return fill.tile
    ? { backgroundImage: `url("${url}")`, backgroundRepeat: 'repeat' }
    : { backgroundImage: `url("${url}")`, backgroundSize: '100% 100%' }
}

function place(box: Box): React.CSSProperties {
  return {
    position: 'absolute',
    left: box.x,
    top: box.y,
    width: Math.max(0, box.w),
    height: Math.max(0, box.h),
    transform: box.rot ? `rotate(${box.rot}deg)` : undefined,
  }
}

/**
 * Whether the groups around an element mirror it. A group's flip moves its
 * children and mirrors their outlines and pictures, as PowerPoint does, by
 * mirroring the group's box; its text PowerPoint leaves readable, so text
 * inside undoes what the groups around it did.
 */
const Mirror = createContext({ h: false, v: false })

function flip(box: Box): string | undefined {
  if (!box.flipH && !box.flipV) return undefined
  return `scale(${box.flipH ? -1 : 1}, ${box.flipV ? -1 : 1})`
}

function GroupMirror({ box, children }: { box: Box; children: React.ReactNode }) {
  const outer = useContext(Mirror)
  const value = useMemo(() => ({ h: outer.h !== !!box.flipH, v: outer.v !== !!box.flipV }), [outer, box.flipH, box.flipV])
  return <Mirror.Provider value={value}>{children}</Mirror.Provider>
}

// ── text ───────────────────────────────────────────────────────────────────

function runStyle(r: Run, scale: number): React.CSSProperties {
  const deco = [r.underline && 'underline', r.strike && 'line-through'].filter(Boolean).join(' ')
  const size = r.size * scale * (r.baseline ? 0.7 : 1)
  return {
    fontSize: size,
    fontWeight: r.bold ? 700 : undefined,
    fontStyle: r.italic ? 'italic' : undefined,
    textDecoration: deco || undefined,
    color: r.color,
    background: r.highlight,
    fontFamily: r.fonts?.length ? fontStack(r.fonts) : undefined,
    verticalAlign: r.baseline > 0 ? 'super' : r.baseline < 0 ? 'sub' : undefined,
    letterSpacing: r.spacing ? r.spacing * scale : undefined,
    textTransform: r.caps === 'all' ? 'uppercase' : undefined,
    fontVariant: r.caps === 'small' ? 'small-caps' : undefined,
  }
}

/** A run's text with find's ranges cut out of it as marks. */
function marked(text: string, from: number, ranges: { start: number; end: number; current: boolean }[] | undefined): React.ReactNode {
  if (!ranges?.length) return text
  const to = from + text.length
  const out: React.ReactNode[] = []
  let at = from
  for (const m of ranges) {
    if (m.end <= at || m.start >= to) continue
    const s = Math.max(m.start, at)
    const e = Math.min(m.end, to)
    if (s > at) out.push(text.slice(at - from, s - from))
    out.push(
      <mark key={s} className="vp-slide-hit" data-current={m.current ? '' : undefined}>
        {text.slice(s - from, e - from)}
      </mark>,
    )
    at = e
  }
  if (at < to) out.push(text.slice(at - from))
  return out
}

function Paragraph({ p, scale, lineReduce, first }: { p: Para; scale: number; lineReduce: number; first: boolean }) {
  const env = useContext(CanvasContext)
  const ranges = env.marks.get(p.key)
  const size = (p.runs.find((r) => !r.br && r.text)?.size ?? p.endSize) * scale
  const lh = p.lineHeight
  const lineHeight = !lh ? 1.2 * (1 - lineReduce) : 'px' in lh ? `${lh.px * scale}px` : 1.2 * lh.mult * (1 - lineReduce)
  // Where each run starts in the paragraph's text, for find's ranges.
  const texts = p.runs.map((r) => (r.br ? '\n' : safeBody(r.text)))
  const starts: number[] = []
  texts.reduce((at, text) => {
    starts.push(at)
    return at + text.length
  }, 0)
  const empty = !p.runs.some((r, i) => texts[i] && !r.br)
  return (
    <p
      style={{
        margin: 0,
        paddingLeft: p.marL,
        textIndent: p.indent,
        textAlign: p.align,
        lineHeight,
        marginTop: first ? 0 : p.spaceBefore * scale,
        marginBottom: p.spaceAfter * scale,
        fontSize: size,
        minHeight: empty ? p.endSize * scale * 1.2 : undefined,
      }}
    >
      {p.bullet && (
        <span
          aria-hidden="true"
          style={{
            display: 'inline-block',
            minWidth: p.indent < 0 ? -p.indent : undefined,
            paddingRight: p.indent < 0 ? 0 : '0.4em',
            textIndent: 0,
            color: p.bullet.color,
            fontFamily: p.bullet.font ? fontStack([p.bullet.font]) : undefined,
            fontSize: size * p.bullet.scale,
          }}
        >
          {p.bullet.media && env.media.get(p.bullet.media) ? (
            <img src={env.media.get(p.bullet.media)} alt="" style={{ height: '0.8em', verticalAlign: 'middle' }} draggable={false} />
          ) : (
            safeText(p.bullet.text)
          )}
        </span>
      )}
      {p.runs.map((r, i) => {
        if (r.br) return <br key={i} />
        const node = marked(texts[i], starts[i], ranges)
        const style = runStyle(r, scale)
        if (r.link?.slide !== undefined) {
          const to = r.link.slide
          return (
            <span
              key={i}
              role="link"
              tabIndex={-1}
              style={{ ...style, cursor: 'pointer', textDecoration: 'underline' }}
              onClick={(e) => {
                e.stopPropagation()
                env.onJump(to)
              }}
              title={t('slides.jump', { n: to + 1 })}
            >
              {node}
            </span>
          )
        }
        if (r.link?.url) {
          return (
            <span key={i} style={{ ...style, textDecoration: 'underline' }} title={t('slides.link', { url: safeText(r.link.url) })} data-testid="slide-link">
              {node}
            </span>
          )
        }
        return (
          <span key={i} style={style}>
            {node}
          </span>
        )
      })}
    </p>
  )
}

function Text({ body, box, inTable = false }: { body: TextBody; box: { w: number; h: number }; inTable?: boolean }) {
  const mirror = useContext(Mirror)
  const [l, top, r, b] = body.inset
  const vertical = body.vertical !== 'horz'
  return (
    <div
      className="vp-slide-text"
      style={{
        position: inTable ? 'relative' : 'absolute',
        inset: inTable ? undefined : 0,
        height: inTable ? '100%' : undefined,
        padding: `${top}px ${r}px ${b}px ${l}px`,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: body.anchor === 'middle' ? 'center' : body.anchor === 'bottom' ? 'flex-end' : 'flex-start',
        alignItems: body.anchorCenter ? 'center' : 'stretch',
        whiteSpace: body.wrap ? 'pre-wrap' : 'pre',
        overflowWrap: body.wrap ? 'break-word' : undefined,
        writingMode: vertical ? 'vertical-rl' : undefined,
        transform:
          [mirror.h || mirror.v ? `scale(${mirror.h ? -1 : 1}, ${mirror.v ? -1 : 1})` : '', body.vertical === 'vert270' ? 'rotate(180deg)' : ''].join(' ').trim() ||
          undefined,
        columnCount: body.columns > 1 ? body.columns : undefined,
        width: inTable ? undefined : box.w,
        boxSizing: 'border-box',
      }}
    >
      {body.paras.map((p, i) => (
        <Paragraph key={i} p={p} scale={body.scale} lineReduce={body.lineReduce} first={i === 0} />
      ))}
    </div>
  )
}

// ── outlines ───────────────────────────────────────────────────────────────

function Outline({ el, id }: { el: Extract<El, { kind: 'shape' }>; id: string }) {
  const env = useContext(CanvasContext)
  const { box, geo, fill, line } = el
  const svgFill = fill?.type === 'solid' ? fill.color : 'none'
  const complex = fill && fill.type !== 'solid'
  const plainRect = geo.length === 1 && /^M0 0 L[\d.]+ 0 L[\d.]+ [\d.]+ L0 [\d.]+ Z$/.test(geo[0].d)
  const marker = line && (line.head || line.tail)
  const w = Math.max(box.w, 0.01)
  const h = Math.max(box.h, 0.01)
  return (
    <>
      {complex && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            ...fillCss(fill, env.media),
            clipPath: plainRect ? undefined : `path(evenodd, "${geo.filter((g) => g.fill).map((g) => g.d).join(' ')}")`,
            transform: flip(box),
          }}
        />
      )}
      {(line || (!complex && fill)) && (
        <svg
          width={w}
          height={h}
          viewBox={`0 0 ${w} ${h}`}
          style={{ position: 'absolute', inset: 0, overflow: 'visible', transform: flip(box) }}
          aria-hidden="true"
        >
          {marker && (
            <defs>
              <marker id={`${id}-a`} viewBox="0 0 10 10" refX="5" refY="5" markerWidth="4" markerHeight="4" orient="auto-start-reverse">
                <path d="M0 0 L10 5 L0 10 Z" fill={line.color} />
              </marker>
            </defs>
          )}
          {geo.map((g, i) => (
            <path
              key={i}
              d={g.d}
              fill={g.fill && !complex ? svgFill : 'none'}
              fillRule="evenodd"
              stroke={g.stroke && line ? line.color : 'none'}
              strokeWidth={line?.width}
              strokeDasharray={line?.dash}
              strokeLinecap={line?.cap}
              strokeLinejoin="round"
              markerStart={marker && line.head ? `url(#${id}-a)` : undefined}
              markerEnd={marker && line.tail ? `url(#${id}-a)` : undefined}
            />
          ))}
        </svg>
      )}
    </>
  )
}

function lineCss(l: Line | undefined): string | undefined {
  if (!l) return undefined
  return `${Math.max(0.5, l.width)}px ${l.dash ? 'dashed' : 'solid'} ${l.color}`
}

function TableView({ el }: { el: Extract<El, { kind: 'table' }> }) {
  const env = useContext(CanvasContext)
  const cells: React.ReactNode[] = []
  // A cell a merge covers takes no place in the grid of its own; the cell
  // that spans is placed explicitly, so the rest flow round it.
  el.rows.forEach((row, ri) =>
    row.cells.forEach((c: Cell, ci) => {
      if (c.merged) return
      cells.push(
        <div
          key={`${ri}-${ci}`}
          style={{
            gridRow: `${ri + 1} / span ${c.rowSpan}`,
            gridColumn: `${ci + 1} / span ${c.colSpan}`,
            ...fillCss(c.fill, env.media),
            borderLeft: lineCss(c.borders.l),
            borderRight: lineCss(c.borders.r),
            borderTop: lineCss(c.borders.t),
            borderBottom: lineCss(c.borders.b),
            minWidth: 0,
            position: 'relative',
          }}
        >
          {c.text && <Text body={c.text} box={{ w: 0, h: 0 }} inTable />}
        </div>,
      )
    }),
  )
  return (
    <div
      data-testid="slide-table"
      style={{
        ...place(el.box),
        height: 'auto',
        minHeight: el.box.h,
        display: 'grid',
        gridTemplateColumns: el.cols.map((c) => `${c}px`).join(' '),
        gridTemplateRows: el.rows.map((r) => `minmax(${r.h}px, auto)`).join(' '),
      }}
    >
      {cells}
    </div>
  )
}

function Picture({ el }: { el: Extract<El, { kind: 'picture' }> }) {
  const env = useContext(CanvasContext)
  const url = el.media ? env.media.get(el.media) : undefined
  const { box, crop } = el
  const clip = el.geo ? `path(evenodd, "${el.geo.map((g) => g.d).join(' ')}")` : undefined
  const fw = 1 - crop.l - crop.r
  const fh = 1 - crop.t - crop.b
  return (
    <div style={place(box)} data-testid="slide-picture" data-media={url ? 'drawn' : el.format || 'none'}>
      {url ? (
        <div style={{ position: 'absolute', inset: 0, overflow: 'hidden', clipPath: clip, transform: flip(box) }}>
          <img
            src={url}
            alt={safeText(el.alt)}
            draggable={false}
            style={{
              position: 'absolute',
              maxWidth: 'none',
              width: fw > 0 ? box.w / fw : box.w,
              height: fh > 0 ? box.h / fh : box.h,
              left: fw > 0 ? (-crop.l * box.w) / fw : 0,
              top: fh > 0 ? (-crop.t * box.h) / fh : 0,
            }}
          />
        </div>
      ) : (
        <div className="vp-slide-missing" title={safeText(el.alt) || undefined}>
          {el.format === 'linked' ? <Link2 size={14} /> : <ImageOff size={14} />}
          <span>{el.format === 'linked' ? t('slides.linked') : t('slides.unsupported', { format: safeText(el.format || '?').toUpperCase() })}</span>
        </div>
      )}
      {el.line && (
        <div style={{ position: 'absolute', inset: 0, border: lineCss(el.line), pointerEvents: 'none', clipPath: clip }} />
      )}
      {el.movie && (
        <span className="vp-slide-movie" title={el.movie === 'video' ? t('slides.video') : t('slides.audio')}>
          {el.movie === 'video' ? <Film size={14} /> : <Music size={14} />}
        </span>
      )}
    </div>
  )
}

function Element({ el }: { el: El }) {
  const env = useContext(CanvasContext)
  const id = useId().replace(/:/g, '')
  switch (el.kind) {
    case 'shape': {
      const jump = el.link?.slide
      const tb = el.textBox
      return (
        <div
          style={{
            ...place(el.box),
            filter: el.shadow ? `drop-shadow(${el.shadow.x}px ${el.shadow.y}px ${el.shadow.blur / 2}px ${el.shadow.color})` : undefined,
            cursor: jump !== undefined ? 'pointer' : undefined,
          }}
          title={el.link?.url ? t('slides.link', { url: safeText(el.link.url) }) : undefined}
          onClick={
            jump !== undefined
              ? (e) => {
                  e.stopPropagation()
                  env.onJump(jump)
                }
              : undefined
          }
        >
          <Outline el={el} id={id} />
          {el.text &&
            (tb ? (
              <div style={{ position: 'absolute', left: tb.x - el.box.x, top: tb.y - el.box.y, width: tb.w, height: tb.h, transform: tb.rot !== el.box.rot ? `rotate(${tb.rot - el.box.rot}deg)` : undefined }}>
                <Text body={el.text} box={tb} />
              </div>
            ) : (
              <Text body={el.text} box={el.box} />
            ))}
        </div>
      )
    }
    case 'picture':
      return <Picture el={el} />
    case 'table':
      return <TableView el={el} />
    case 'chart':
      return (
        <div style={place(el.box)}>
          {el.chart ? (
            <ChartView chart={el.chart} w={el.box.w} h={el.box.h} />
          ) : (
            <div className="vp-slide-missing">
              <span>{t('slides.chart')}</span>
            </div>
          )}
        </div>
      )
    case 'group':
      return (
        <div style={{ ...place(el.box), transform: [el.box.rot ? `rotate(${el.box.rot}deg)` : '', flip(el.box) ?? ''].join(' ').trim() || undefined }}>
          <GroupMirror box={el.box}>
            {el.children.map((c, i) => (
              <Element key={i} el={c} />
            ))}
          </GroupMirror>
        </div>
      )
    case 'other':
      return (
        <div style={place(el.box)}>
          <div className="vp-slide-missing">
            <span>{t('slides.object', { name: safeText(el.label) })}</span>
          </div>
        </div>
      )
  }
}

/**
 * A slide at `scale`: a box of the scaled size holding the slide at its own
 * size, transformed. One transform rather than every length multiplied, so
 * text wraps exactly as it would at full size.
 */
export const SlideCanvas = memo(function SlideCanvas({
  slide,
  width,
  height,
  scale,
  label,
}: {
  slide: Slide
  width: number
  height: number
  scale: number
  label?: string
}) {
  const env = useContext(CanvasContext)
  return (
    <div
      className="vp-slide"
      role="img"
      aria-label={label}
      style={{ width: width * scale, height: height * scale, position: 'relative', overflow: 'hidden', contain: 'strict' }}
    >
      <div
        className="vp-slide-surface"
        style={{
          width,
          height,
          position: 'absolute',
          left: 0,
          top: 0,
          transform: `scale(${scale})`,
          transformOrigin: '0 0',
          fontFamily: FALLBACK_FONTS,
          ...fillCss(slide.background, env.media),
          backgroundColor: slide.background.type === 'solid' ? slide.background.color : '#ffffff',
        }}
      >
        {slide.elements.map((el, i) => (
          <Element key={i} el={el} />
        ))}
      </div>
    </div>
  )
})
