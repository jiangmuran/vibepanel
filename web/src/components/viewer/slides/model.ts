import type { GeoPath } from './geometry'

/**
 * A deck as the viewer draws it: every position in pixels of the slide at
 * 96 dpi, every colour a CSS colour, every picture a part name whose bytes
 * are in `media`. Nothing here is a URL: a picture becomes an object URL
 * only while a slide that shows it is on screen (SlidesView), and nothing in
 * a deck can name anything outside the file.
 */

export interface Box {
  x: number
  y: number
  w: number
  h: number
  /** Degrees, clockwise. */
  rot: number
  flipH: boolean
  flipV: boolean
}

export type Fill =
  | { type: 'solid'; color: string }
  | { type: 'gradient'; css: string }
  | { type: 'image'; media: string; tile: boolean }

export interface Line {
  color: string
  width: number
  dash?: string
  head?: boolean
  tail?: boolean
  cap?: 'round' | 'square' | 'butt'
}

export interface Link {
  /** 0-based slide to go to, for a link inside the deck. */
  slide?: number
  /** Shown as a tooltip and never followed: the viewer loads nothing. */
  url?: string
}

export interface Run {
  text: string
  /** Pixels. */
  size: number
  bold: boolean
  italic: boolean
  underline: boolean
  strike: boolean
  color?: string
  highlight?: string
  /** Typefaces in order: the Latin one, then the East Asian one. */
  fonts?: string[]
  /** Percent: positive is superscript. */
  baseline: number
  /** Letter spacing in pixels. */
  spacing?: number
  caps?: 'all' | 'small'
  link?: Link
  /** A line break (`a:br`) rather than text. */
  br?: boolean
}

export interface Bullet {
  text: string
  color?: string
  font?: string
  /** Relative to the first run's size. */
  scale: number
  /** An image bullet's part, drawn at the text's size. */
  media?: string
}

export interface Para {
  runs: Run[]
  align: 'left' | 'center' | 'right' | 'justify'
  level: number
  /** Left margin and first-line indent, pixels. */
  marL: number
  indent: number
  bullet: Bullet | null
  /** A multiple of the font's line, or pixels. */
  lineHeight: { mult: number } | { px: number } | null
  spaceBefore: number
  spaceAfter: number
  /** The size an empty paragraph takes, from its end properties. */
  endSize: number
  /** For find: index among the slide's text pieces. */
  key: number
}

export interface TextBody {
  paras: Para[]
  anchor: 'top' | 'middle' | 'bottom'
  anchorCenter: boolean
  inset: [number, number, number, number]
  wrap: boolean
  vertical: 'horz' | 'vert' | 'vert270' | 'eaVert'
  /** normAutofit's font scale, 0..1, and line spacing reduction. */
  scale: number
  lineReduce: number
  /** Columns of text, from bodyPr numCol. */
  columns: number
  /** Text rotated with the box, or kept upright (`upright`). */
  upright: boolean
}

export interface Shadow {
  color: string
  x: number
  y: number
  blur: number
}

interface Base {
  box: Box
  id: string
  name: string
}

export interface ShapeEl extends Base {
  kind: 'shape'
  geo: GeoPath[]
  fill: Fill | null
  line: Line | null
  text: TextBody | null
  shadow: Shadow | null
  /** The box the text is laid out in, when it differs from the shape's (SmartArt's txXfrm). */
  textBox?: Box
  link?: Link
}

export interface PictureEl extends Base {
  kind: 'picture'
  /** The picture's part, or null when it is linked or in a format no browser draws. */
  media: string | null
  /** What the part was, for the placeholder drawn in its place. */
  format: string
  crop: { l: number; t: number; r: number; b: number }
  geo: GeoPath[] | null
  line: Line | null
  alt: string
  /** A video or audio on the slide: drawn as its poster frame with a mark. */
  movie: 'video' | 'audio' | null
  link?: Link
}

export interface Cell {
  text: TextBody | null
  fill: Fill | null
  borders: { l?: Line; r?: Line; t?: Line; b?: Line }
  colSpan: number
  rowSpan: number
  /** Covered by a merged neighbour: not drawn. */
  merged: boolean
}

export interface TableEl extends Base {
  kind: 'table'
  cols: number[]
  rows: { h: number; cells: Cell[] }[]
}

export interface Series {
  name: string
  values: (number | null)[]
  color: string
  /** Per-point colours, for a pie. */
  points: string[]
  /** How this series is drawn when it is not how the chart is: the line in
   *  a bar-and-line combination. */
  kind?: 'bar' | 'line' | 'area'
  /** A scatter's x values, when its xVal is numbers. */
  x?: (number | null)[]
}

export interface Chart {
  type: 'bar' | 'column' | 'line' | 'area' | 'pie' | 'doughnut' | 'scatter' | 'radar'
  grouping: 'clustered' | 'stacked' | 'percentStacked' | 'standard'
  title: string | null
  categories: string[]
  series: Series[]
  legend: 'r' | 'l' | 't' | 'b' | null
  /** The category axis runs max to min: for a bar chart, the first category
   *  at the top rather than PowerPoint's default bottom. */
  reverse?: boolean
  /** Ink for labels and axes, from the deck's text colour. */
  ink: string
}

export interface ChartEl extends Base {
  kind: 'chart'
  chart: Chart | null
}

export interface GroupEl extends Base {
  kind: 'group'
  /** Children in the group's own pixels, 0,0 at its top left. */
  children: El[]
}

/** Something on the slide this viewer does not draw: a box that says so. */
export interface OtherEl extends Base {
  kind: 'other'
  label: string
}

export type El = ShapeEl | PictureEl | TableEl | ChartEl | GroupEl | OtherEl

export interface TextPiece {
  key: number
  text: string
}

export interface Slide {
  /** The part, for the outline and for errors. */
  part: string
  hidden: boolean
  background: Fill
  elements: El[]
  title: string
  /** Every paragraph on the slide in reading order, for find and Source. */
  pieces: TextPiece[]
  notes: string
}

export interface Deck {
  width: number
  height: number
  slides: Slide[]
  media: Map<string, Blob | string>
  /** Things the file had that are not drawn, by kind, counted. */
  skipped: Record<string, number>
}
