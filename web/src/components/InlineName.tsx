import { useEffect, useRef, useState } from 'react'
import { isEnter } from './enter'
import { t, useLang } from '../i18n'

interface Base {
  value: string
  onCommit: (next: string) => void
  className?: string
  title?: string
  /**
   * Whether holding opens the editor. Off where the row around it is lifted
   * by holding (the sidebar's drag): two timers on one press would race, and
   * a row that lifted at 380ms would open an input under the finger at 500.
   * The row hands a hold that never moved back as a rename instead.
   */
  longPress?: boolean
}

/**
 * Controlled editing, for the rename button on the row: double click and long
 * press are gestures you have to know about, and a feature nobody finds is a
 * feature nobody has.
 *
 * The two arrive together or not at all. Separately optional, `editing`
 * without `onEditingChange` type-checks and produces an input that can never
 * close -- the gestures write the inner state that the prop is overriding, so
 * Escape, Enter and blur all become no-ops.
 */
type Controlled =
  | { editing: boolean; onEditingChange: (editing: boolean) => void }
  | { editing?: undefined; onEditingChange?: undefined }

type Props = Base & Controlled

/** How long a finger has to stay put before it means "rename". */
const LONG_PRESS_MS = 500

/** How far it may drift first, in css pixels, before it means "scroll". */
const LONG_PRESS_SLOP = 10

/**
 * A label that becomes an input on double click, or on a long press.
 *
 * Renaming is the single most requested thing this panel does — the whole
 * reason it exists is that tabs called "bash" are useless — so it has to be
 * two clicks away, not behind a dialog.
 *
 * The long press is not a nicety. On a narrow screen the list is an overlay,
 * and choosing a session closes it, so the *first* tap of a double tap
 * dismisses the thing being tapped: a second tap never arrives, and renaming
 * from a phone was impossible rather than merely awkward. Nothing else in a
 * session row uses a press-and-hold, so the gesture was free.
 */
export function InlineName({ value, onCommit, className, title, longPress = true, ...controlled }: Props) {
  useLang()
  const [innerEditing, setInnerEditing] = useState(false)
  const editing = controlled.editing ?? innerEditing
  const setEditing = (next: boolean) => {
    setInnerEditing(next)
    controlled.onEditingChange?.(next)
  }
  const [draft, setDraft] = useState(value)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const pressRef = useRef<{ timer: number; x: number; y: number } | null>(null)

  // The draft is seeded when editing starts rather than synced from the prop.
  // Syncing would also mean that a rename arriving from another viewer, or the
  // automatic namer picking a new title, overwrites whatever this person is
  // halfway through typing.
  const startEditing = () => {
    setDraft(value)
    setEditing(true)
  }

  const cancelPress = () => {
    if (pressRef.current) {
      clearTimeout(pressRef.current.timer)
      pressRef.current = null
    }
  }

  /**
   * Swallow the click that the press is about to produce.
   *
   * Releasing after a long press still fires a click, and it lands on the row
   * rather than on this label because the element under the finger changed
   * between down and up. The row's handler selects the session, which on a
   * phone closes the drawer and takes the input with it — so the rename would
   * open and vanish in the same gesture. Capture phase, so it runs before the
   * row's own listener, and a timeout in case no click ever arrives.
   */
  const swallowNextClick = () => {
    const handler = (e: MouseEvent) => {
      e.stopPropagation()
      e.preventDefault()
      window.removeEventListener('click', handler, true)
    }
    window.addEventListener('click', handler, true)
    window.setTimeout(() => window.removeEventListener('click', handler, true), 700)
  }

  useEffect(() => cancelPress, [])

  // Seeding for an edit the pencil opened: the gestures seed through
  // startEditing, but a controlled open skips it, and an input that opens
  // with a stale draft renames the session to whatever the last row edited
  // was. The ref keeps a title change mid-edit from clobbering the draft.
  const wasEditing = useRef(false)
  useEffect(() => {
    if (editing && !wasEditing.current) setDraft(value)
    wasEditing.current = editing
  }, [editing, value])

  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus()
      inputRef.current.select()
    }
  }, [editing])

  const commit = () => {
    setEditing(false)
    const next = draft.trim()
    // An empty name is a mistake, not an instruction to clear it: committing it
    // would leave a row the user cannot identify or click back into.
    if (next && next !== value) onCommit(next)
  }

  if (editing) {
    return (
      <input
        ref={inputRef}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (isEnter(e)) commit()
          if (e.key === 'Escape') setEditing(false)
        }}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        className={`min-w-0 rounded-md border border-accent bg-surface px-1 outline-none ${className ?? ''}`}
      />
    )
  }

  return (
    <span
      data-testid="inline-name"
      className={`min-w-0 truncate ${className ?? ''}`}
      title={title ?? t('name.rename')}
      onDoubleClick={(e) => {
        e.stopPropagation()
        startEditing()
      }}
      onPointerDown={(e) => {
        // Only a primary press. A right click has its own meaning and a
        // secondary touch point is part of some other gesture.
        if (e.button !== 0 || !longPress) return
        cancelPress()
        const timer = window.setTimeout(() => {
          pressRef.current = null
          swallowNextClick()
          startEditing()
        }, LONG_PRESS_MS)
        pressRef.current = { timer, x: e.clientX, y: e.clientY }
      }}
      onPointerMove={(e) => {
        const p = pressRef.current
        if (!p) return
        // A finger that travels is scrolling the list, not holding still.
        if (Math.abs(e.clientX - p.x) > LONG_PRESS_SLOP ||
            Math.abs(e.clientY - p.y) > LONG_PRESS_SLOP) {
          cancelPress()
        }
      }}
      onPointerUp={cancelPress}
      onPointerCancel={cancelPress}
      onPointerLeave={cancelPress}
    >
      {value}
    </span>
  )
}
