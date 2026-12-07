import { createContext } from 'react'

/** What draws a slide needs from the viewer, shared by every slide on screen. */
export interface CanvasEnv {
  media: Map<string, string>
  /** Find's ranges by piece key: start, end, and whether it is the current one. */
  marks: Map<number, { start: number; end: number; current: boolean }[]>
  onJump: (slide: number) => void
}

export const CanvasContext = createContext<CanvasEnv>({ media: new Map(), marks: new Map(), onJump: () => {} })

/** Every typeface stack ends here: the system's own, Latin then CJK. */
export const FALLBACK_FONTS =
  'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", sans-serif'

/** A CSS font-family value from a run's typefaces, each quoted. */
export function fontStack(fonts: string[] | undefined): string {
  if (!fonts?.length) return FALLBACK_FONTS
  const quoted = fonts.map((f) => `"${f.replace(/["\\]/g, '')}"`)
  return `${quoted.join(', ')}, ${FALLBACK_FONTS}`
}
