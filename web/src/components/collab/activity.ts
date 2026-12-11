import { useEffect, useSyncExternalStore } from 'react'

import type { CollabEvent } from '../../protocol/wire'
import type { Seat } from './store'

/**
 * What guests are doing right now, on the owner's side: the keys a guest
 * pressed, as the server gathers them (`keys` events, internal/httpapi
 * collabkeys.go), and who is on which session. docs/collab.md §5 is the
 * design: a keycap rising from the session's row and title, a ring around
 * the terminal it is happening in, a card when it is happening in another
 * session, the tab's title when it is happening while the panel is behind
 * another tab.
 */

export interface KeysBurst {
  sessionId: string
  label: string
  glyphs: string[]
  /** The burst ends with a key that stops or leaves something. */
  action: Action | null
}

export type Action = 'interrupt' | 'escape' | 'stop'

/** The keys that stop something, said in words as well as drawn. */
const ACTIONS: Record<string, Action> = { '^C': 'interrupt', Esc: 'escape', Stop: 'stop' }

/** Keys that move or complete rather than type: no character on the line. */
const MOVES = new Set(['↑', '↓', '←', '→', '⇥', '⇧⇥', 'Home', 'End', 'PgUp', 'PgDn', 'Del'])

/** What a guest has typed on the line, as the keys say it, per session. */
export interface Line {
  sessionId: string
  label: string
  text: string
  /** Enter was pressed after `text`. */
  sent: boolean
  action: Action | null
  at: number
}

const LINE_MAX = 80
/** How long the corner card stays after the last key; less after a Stop,
 *  which says all it has to at once. */
const CARD_MS = 4000
const CARD_ACTION_MS = 3000
/** How long the tab's title keeps saying who is in a session. */
const TAB_MS = 8000
const listeners = new Set<(b: KeysBurst) => void>()
let lines = new Map<string, Line>()
/** The last line, while the corner card should show it, and while the tab
 *  should. Cleared by timers here, so nothing on screen needs a clock. */
let card: Line | null = null
let tab: Line | null = null
let cardTimer: ReturnType<typeof setTimeout> | undefined
let tabTimer: ReturnType<typeof setTimeout> | undefined
const lineListeners = new Set<() => void>()

function emitLines() {
  for (const l of lineListeners) l()
}

/** Takes a `keys` event apart; anything else is ignored. */
export function takeKeys(e: CollabEvent, now = Date.now()) {
  if (e.kind !== 'keys' || !e.sessionId) return
  // The server sends at most sixteen, each a key's label; a page is not
  // the place to trust that.
  const glyphs = e.text
    .split('\n')
    .filter((g) => g.length > 0 && g.length <= 6)
    .slice(-16)
  if (glyphs.length === 0) return
  let action: Action | null = null
  const prev = lines.get(e.sessionId)
  let text = prev && !prev.sent ? prev.text : ''
  let sent = false
  for (const g of glyphs) {
    if (sent) {
      text = ''
      sent = false
    }
    const a = ACTIONS[g]
    if (a) {
      action = a
      text = ''
      continue
    }
    action = null
    if (g === '⏎') sent = text.length > 0
    else if (g === '⌫') text = [...text].slice(0, -1).join('')
    else if (g === '␣') text += ' '
    else if (MOVES.has(g) || g.startsWith('^') || g.startsWith('⌥')) continue
    else if ([...g].length === 1) text += g
  }
  if ([...text].length > LINE_MAX) text = [...text].slice(-LINE_MAX).join('')
  const line: Line = { sessionId: e.sessionId, label: e.label, text, sent, action, at: now }
  lines = new Map(lines).set(e.sessionId, line)
  card = line
  tab = line
  clearTimeout(cardTimer)
  clearTimeout(tabTimer)
  cardTimer = setTimeout(
    () => {
      card = null
      emitLines()
    },
    action ? CARD_ACTION_MS : CARD_MS,
  )
  tabTimer = setTimeout(() => {
    tab = null
    emitLines()
  }, TAB_MS)
  emitLines()
  const burst: KeysBurst = { sessionId: e.sessionId, label: e.label, glyphs, action }
  for (const l of listeners) l(burst)
}

/** Every burst, for the keycaps. Returns the stop function. */
function onKeys(fn: (b: KeysBurst) => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** Calls fn with each burst for one session. */
export function useKeys(sessionId: string | undefined, fn: (b: KeysBurst) => void) {
  useEffect(() => {
    if (!sessionId) return
    return onKeys((b) => {
      if (b.sessionId === sessionId) fn(b)
    })
  }, [sessionId, fn])
}

function subscribeLines(l: () => void) {
  lineListeners.add(l)
  return () => {
    lineListeners.delete(l)
  }
}

/** The latest guest line anywhere, while the corner card should show it. */
export function cardLine(): Line | null {
  return card
}

export function useCardLine(): Line | null {
  return useSyncExternalStore(subscribeLines, cardLine, cardLine)
}

/** The latest guest line anywhere, for as long as the tab's title says it. */
export function useTabLine(): Line | null {
  return useSyncExternalStore(subscribeLines, () => tab, () => tab)
}

/** For tests. */
export function resetActivity() {
  clearTimeout(cardTimer)
  clearTimeout(tabTimer)
  lines = new Map()
  card = null
  tab = null
}

export type Presence =
  | { mode: 'control'; name: string; n: number }
  | { mode: 'type'; n: number }
  | { mode: 'watch'; n: number }
  | { mode: 'invited'; n: 0 }
  | null

/**
 * Who is on a session now, the strongest first: a guest holding the grid,
 * guests with their screen open who can press keys, guests watching, and
 * an invitation nobody has open. A seat past its time is nobody.
 */
export function presenceOf(seats: Seat[], now: number): Presence {
  const live = seats.filter((s) => s.expiresAt > now)
  if (live.length === 0) return null
  const here = live.filter((s) => s.here)
  const driving = here.find((s) => s.driving)
  if (driving) return { mode: 'control', name: driving.label, n: here.length }
  if (here.length === 0) return { mode: 'invited', n: 0 }
  if (here.some((s) => s.level !== 'view' && s.level !== 'propose')) return { mode: 'type', n: here.length }
  return { mode: 'watch', n: here.length }
}
