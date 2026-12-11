import type { ITheme } from '@xterm/xterm'

/**
 * Builds the xterm palette from the CSS tokens.
 *
 * Reading the computed values rather than hard-coding a second palette is what
 * keeps the terminal and the interface the same colour system. A duplicated
 * palette drifts, and the terminal is the largest surface on screen — it is the
 * first place the drift shows.
 */
export function terminalTheme(): ITheme {
  const s = getComputedStyle(document.documentElement)
  const v = (name: string) => s.getPropertyValue(name).trim()
  return {
    background: v('--vp-terminal-bg'),
    foreground: v('--vp-term-fg'),
    cursor: v('--vp-term-cursor'),
    cursorAccent: v('--vp-terminal-bg'),
    selectionBackground: v('--vp-selection'),
    black: v('--vp-term-black'),
    red: v('--vp-term-red'),
    green: v('--vp-term-green'),
    yellow: v('--vp-term-yellow'),
    blue: v('--vp-term-blue'),
    magenta: v('--vp-term-magenta'),
    cyan: v('--vp-term-cyan'),
    white: v('--vp-term-white'),
    brightBlack: v('--vp-term-bright-black'),
    brightRed: v('--vp-term-bright-red'),
    brightGreen: v('--vp-term-bright-green'),
    brightYellow: v('--vp-term-bright-yellow'),
    brightBlue: v('--vp-term-bright-blue'),
    brightMagenta: v('--vp-term-bright-magenta'),
    brightCyan: v('--vp-term-bright-cyan'),
    brightWhite: v('--vp-term-bright-white'),
  }
}

/**
 * Which way round the page's palette is, read at the moment it is asked.
 *
 * From the computed token rather than from the stored choice, because
 * "system" is not a value -- it is a deferral to the device, and the answer
 * is whatever `prefers-color-scheme` resolved to. Reading the colour the page
 * is actually painted in gets all three cases with one expression.
 *
 * The owner's socket and a guest's both say this to the server, which tells
 * the agent in the pane; one reading, so the two cannot disagree about the
 * same page.
 */
export function pageIsDark(): boolean {
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--vp-bg').trim()
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(bg)
  if (!m) return true
  const [r, g, b] = [m[1], m[2], m[3]].map((h) => parseInt(h, 16))
  // Rec. 601 luma, which is enough to answer "is this a dark background".
  return 0.299 * r + 0.587 * g + 0.114 * b < 128
}

/**
 * xterm's `minimumContrastRatio` for the current theme, from the same tokens.
 *
 * A theme that does not say (a plugin's) gets 1, xterm's own default: no
 * lifting, which is what every theme had before light needed it.
 */
export function terminalMinContrast(): number {
  const n = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--vp-term-min-contrast'))
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 21) : 1
}

/**
 * The themes styles.css carries a block for, in the order the toggle walks
 * them: the pair `system` chooses between.
 *
 * index.html's pre-paint script repeats this list, because it runs before any
 * module does. theme.test.ts fails when the two disagree: a theme missing
 * there is a theme that is stored, shown as chosen by the toggle, and never
 * applied after a reload.
 */
export const BUILT_IN_THEMES = ['light', 'dark'] as const
export type BuiltInTheme = (typeof BUILT_IN_THEMES)[number]

/**
 * Themes the panel used to ship, and the one that replaced each.
 *
 * Somebody who picked Cotton Paper has it in localStorage, and without this the
 * value matches nothing and they are silently moved to whatever the system
 * prefers -- a dark panel at noon for somebody who chose a light one. The
 * pre-paint script in index.html maps the same two names.
 */
export const LEGACY_THEMES: Readonly<Record<string, BuiltInTheme>> = {
  porcelain: 'light',
  wujin: 'dark',
}

function isBuiltInTheme(v: string): v is BuiltInTheme {
  return (BUILT_IN_THEMES as readonly string[]).includes(v)
}

/**
 * `system`, one of the panel's own, or a theme a plugin installed: `ext-<id>`,
 * the `data-theme` value its stylesheet redefines the tokens under
 * (docs/plugins.md §5). The shape is pinned here and read by index.html's
 * pre-paint script, which honours the same three forms.
 */
export type ThemeChoice = 'system' | BuiltInTheme | `ext-${string}`

/** Whether a string is a plugin theme's data-theme value. */
export function isPluginTheme(v: string): v is `ext-${string}` {
  return /^ext-[a-z0-9-]+$/.test(v)
}

/**
 * Where the theme choice is remembered.
 *
 * Exported because index.html has to read the same key from an inline script
 * before first paint, and there is otherwise nothing tying the two spellings
 * together. Drifting apart does not merely bring back the flash of the wrong
 * palette: the pre-paint script would find nothing, and nothing else applies
 * the stored choice — `applyTheme` runs only when somebody uses the toggle —
 * so the whole session would follow the system preference while the toggle
 * showed the choice it was ignoring.
 */
export const STORAGE_KEY = 'vibepanel.theme'

export function loadTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem(STORAGE_KEY)
    if (v === 'system' || (v && isBuiltInTheme(v))) return v
    if (v && Object.hasOwn(LEGACY_THEMES, v)) {
      const now = LEGACY_THEMES[v]
      localStorage.setItem(STORAGE_KEY, now)
      return now
    }
    if (v && isPluginTheme(v)) return v
  } catch {
    /* private mode */
  }
  return 'system'
}

/**
 * Keep `<meta name="theme-color">` on the theme the panel is actually showing.
 *
 * index.html ships one fixed dark value, which is right until somebody picks
 * the other theme. iOS paints the chrome around a home-screen PWA with it, so a
 * light panel sat under a near-black bar and a dark one under a pale bar --
 * the mirror of the white edge along the bottom that `color-scheme` fixes in
 * styles.css, and the same cause: something outside this stylesheet deciding
 * for itself which theme the page is in.
 *
 * Read from the computed token rather than repeating the hex here. Two
 * spellings of a colour are two colours the first time one of them is edited.
 */
function paintChrome() {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (!meta) return
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--vp-bg').trim()
  if (bg) meta.content = bg
}

export function applyTheme(choice: ThemeChoice) {
  const root = document.documentElement
  if (choice === 'system') {
    delete root.dataset.theme
  } else {
    root.dataset.theme = choice
  }
  paintChrome()
  try {
    localStorage.setItem(STORAGE_KEY, choice)
  } catch {
    /* private mode: the choice simply does not persist */
  }
}

/**
 * Follow the system while the choice is "system".
 *
 * Without this the bar keeps whichever colour it had when the page loaded, and
 * a device that switches to dark at sunset gets a pale bar over a dark panel
 * until the next reload. Registered once, at startup; the listener is cheap and
 * lives as long as the page.
 */
export function watchSystemTheme() {
  const mq = window.matchMedia('(prefers-color-scheme: dark)')
  mq.addEventListener('change', () => {
    if (loadTheme() === 'system') paintChrome()
  })
  paintChrome()
}
