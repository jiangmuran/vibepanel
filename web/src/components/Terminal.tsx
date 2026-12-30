import { useEffect, useRef, useState } from 'react'
import { AlertCircle, Maximize2, RotateCw } from 'lucide-react'
import { panelShortcut } from './shortcuts'
import { shortcutOptions } from './keyprefs'
import { alternateScrollKeys, attachTouchSelection, cellAt, mouseEncoding, wheelReport } from './mobile/touchSelect'
import { wheelReports } from './wheel'
import { sgrMouseReport, wantsReport } from './mouseReport'
import { iosInputText, isIOSWebKit, shouldBypassXtermKeydown } from './iosInput'
import { liveTerminals } from './terminals'
import { copyText, copyTextInGesture } from '../clipboard'
import { isBrowserCopy, isBrowserPaste } from './clipboardKeys'
import { attachImeCommitFix, resetStuckComposition } from './imeInput'
import { safeText } from './text'
import type { EchoAgent } from './localEcho'
import { attachLocalEcho } from './localEchoLayer'
import { rendererPreference } from './renderer'
import { TerminalReplay } from './terminalReplay'
import { LoadTimer, formatLoadBytes, loadPercents } from './terminalLoad'
import { classifyOscUri, linkActionAtCell, linkClickAllowed, provideTerminalFileLinks } from './terminalLinks'
import { Terminal as Xterm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebglAddon } from '@xterm/addon-webgl'
// xterm.css is imported from styles.css so our overrides come after it.

import type { PanelSocket } from '../protocol/socket'
import { terminalMinContrast, terminalTheme } from './theme'
import { t, useLang } from '../i18n'

/**
 * The smallest a passive viewer is allowed to shrink the text to.
 *
 * Nine pixels is not comfortable, but it is still letters. Below that the
 * question stops being "can I read this" and becomes "is there anything
 * there", and a phone looking at a desktop-sized grid was answering the
 * second one.
 */
const MIN_LEGIBLE_FONT_PX = 9

interface Props {
  socket: PanelSocket
  sessionId: string
  /** Redrawn when the palette changes, so the terminal follows the theme. */
  themeKey: string
  onTitle?: (title: string) => void
  onExit?: () => void
  /**
   * The pane copied something over OSC 52. `ok` says whether it reached the
   * system clipboard; when it did not, the text needs offering to the user
   * behind a click.
   */
  onClipboard?: (text: string, ok: boolean) => void
  /**
   * Enables press-and-hold selection with a finger. Off by default: the
   * gesture only makes sense where there is no pointer to drag with, and
   * attaching it on a desktop would fight xterm's own mouse selection.
   */
  touchSelect?: boolean
  /**
   * A full-screen program is drawing in this pane -- tmux's `#{alternate_on}`.
   *
   * It opens the view at the live screen and nothing more. It used to *pin* it
   * there, which is what stopped anybody reading Claude Code's own history:
   * Claude sets alternate_on and Codex does not, so one agent could be
   * scrolled back and the other could not, on the same panel, with the same
   * gesture. The history was never missing -- 2011 lines of it, measured, in
   * tmux's normal buffer behind the alternate screen.
   */
  fullscreen?: boolean
  /** Fires with the selected text, or '' when the selection is dropped. */
  onSelectionChange?: (text: string) => void
  /** Opens a file or workspace directory clicked in the terminal output. */
  onOpenPath?: (target: string, fallback?: string) => void
  className?: string
  /**
   * Stops xterm capturing keystrokes.
   *
   * Set on a phone, where tapping the terminal would otherwise raise the
   * software keyboard over the thing you were trying to read — and where
   * typing goes through the compose box instead, because an input method
   * cannot work against a raw terminal.
   */
  readOnly?: boolean
  /**
   * The agent in this session, to draw typed characters before the server
   * echoes them; null for anything else. localEcho.ts says why only agents
   * it knows.
   */
  predictEcho?: EchoAgent | null
  /** Keep this terminal mounted off-screen so switching back is instant. */
  hidden?: boolean
}

type LoadPhase = 'connecting' | 'replay' | 'ready' | 'error'

/**
 * A resumed gap smaller than this is parsed without a bar. About a tenth of a
 * second of parse on the desktop this was measured on; above it the wait is
 * long enough to be worth saying so.
 */
const RESUME_BAR_BYTES = 256 << 10

/**
 * How long a resumed gap may take to arrive before the bar says so. The
 * screen from before stays up until it has all arrived, so on a slow link a
 * terminal that was switched back to would look stuck without one.
 */
const RESUME_BAR_AFTER_MS = 300

const loadCopyKey = {
  connecting: 'term.loadingConnecting',
  replay: 'term.loadingReplay',
} as const

/**
 * One xterm instance bound to one session.
 *
 * Two sizing modes, decided by the server:
 *
 *   controlling — this viewer owns the grid. Fit to the container and tell the
 *                 server the new size.
 *   passive     — someone else owns it. Render at *their* grid and scale the
 *                 whole thing with a CSS transform to fit our container.
 *
 * The passive case is why this component does not simply call fit() on every
 * resize. Reflowing a shared session to whatever the smallest viewer happens to
 * be would rewrap the agent's TUI under the person actually using it — a phone
 * glancing at a session must not be able to do that to a desktop mid-edit.
 *
 * Passive viewers can still type. Only the explicit button below takes the
 * grid, because keystrokes are not a reliable signal of intent: xterm answers
 * device-attribute queries and focus reports through the same channel, so
 * "sent bytes" would mean "claimed the grid on page load".
 */
export function TerminalView({
  socket,
  sessionId,
  themeKey,
  onTitle,
  onExit,
  className,
  readOnly = false,
  predictEcho = null,
  hidden = false,
  touchSelect = false,
  fullscreen = false,
  onSelectionChange,
  onOpenPath,
  onClipboard,
}: Props) {
  useLang()
  const outerRef = useRef<HTMLDivElement | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Xterm | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const controllingRef = useRef(false)
  const [controlling, setControlling] = useState(false)
  const [grid, setGrid] = useState({ cols: 0, rows: 0 })
  // Invisible while a replay snapshot is being parsed. See onData below for
  // why the cover exists and when it goes up.
  const [covering, setCovering] = useState(false)
  // What this window would render if it owned the grid. Only meaningful while
  // passive, and only so the offer to take over can be withheld when there is
  // nothing to gain by it.
  const [ownFit, setOwnFit] = useState({ cols: 0, rows: 0 })
  // When an unscaled smaller grid sits inside a much larger monitor, anchor the
  // take-control pill directly outside that grid's boundary instead of stranding
  // it in the far bottom-right corner of empty space. Null falls back to
  // bottom-right (mobile / scaled passive viewers).
  const [pillAnchor, setPillAnchor] = useState<{ top: number; left: number } | null>(null)
  const [loadPhase, setLoadPhase] = useState<LoadPhase>('connecting')
  const [loadError, setLoadError] = useState('')
  const [loadCounts, setLoadCounts] = useState({ total: 0, received: 0, parsed: 0 })
  const replayTotalRef = useRef(0)
  const replayReceivedRef = useRef(0)
  const replayParsedRef = useRef(0)
  const replayDoneRef = useRef(false)
  const sizedRef = useRef(false)
  const finishedRef = useRef(false)
  // Held in a ref for the same reason onTitle/onExit are not in the effect's
  // deps: a new callback identity must not rebuild the terminal.
  const onSelectionRef = useRef(onSelectionChange)
  const onOpenPathRef = useRef(onOpenPath)
  const onClipboardRef = useRef(onClipboard)
  // Read at subscribe rather than being a dependency of the terminal: flipping
  // it must not rebuild anything, which is the reason the terminal stays
  // mounted. It still matters there, because changing readOnly or touchSelect
  // resubscribes every mounted terminal, and a hidden one must not arrive as a
  // viewer claiming the grid.
  const hiddenRef = useRef(hidden)
  // Same shape as hiddenRef: a TUI starting or ending inside the pane flips
  // this every couple of seconds, and the wheel handler below reads it live --
  // the terminal itself must never rebuild under a running program.
  const fullscreenRef = useRef(fullscreen)
  // A ref for the same reason: the session's command is re-read every couple
  // of seconds, and a program starting in the pane must not rebuild the
  // terminal under it.
  const predictEchoRef = useRef(predictEcho)
  useEffect(() => {
    onSelectionRef.current = onSelectionChange
    onOpenPathRef.current = onOpenPath
    onClipboardRef.current = onClipboard
    hiddenRef.current = hidden
    predictEchoRef.current = predictEcho
    fullscreenRef.current = fullscreen
  })

  // Terminal lifetime is tied to the session, never to the theme or to
  // callbacks: recreating it would clear the screen and lose the scrollback the
  // replay just restored.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    let gestureSeq = 0
    let lastLinkSeq = -1
    const openExternal = (url: string) => {
      const w = window.open()
      if (w) {
        try {
          w.opener = null
        } catch {
          /* cross-origin window handle */
        }
        w.location.href = url
      }
    }

    const term = new Xterm({
      allowProposedApi: true,
      disableStdin: readOnly,
      convertEol: false,
      cursorBlink: true,
      cursorStyle: 'bar',
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim(),
      fontSize: 13,
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (ev, uri) => {
          if (ev.button !== 0 || term.hasSelection() || !linkClickAllowed(term, ev) || lastLinkSeq === gestureSeq) return
          const hit = classifyOscUri(uri)
          if (!hit) return
          lastLinkSeq = gestureSeq
          if (hit.kind === 'path') onOpenPathRef.current?.(hit.target)
          else openExternal(hit.url)
        },
      },
      // 1.0, not 1.2.
      //
      // xterm paints the background per cell, so any leading shows up as a
      // horizontal gap through coloured output -- and the box-drawing an agent
      // uses for its panels stops joining up, which reads as the terminal being
      // chopped into strips. A terminal is a grid; the leading belongs inside
      // the glyph, not between the rows.
      lineHeight: 1.0,
      // Draw box-drawing and block characters geometrically instead of taking
      // them from the font.
      //
      // This is the other half of the cracks. A font's ─ and │ are glyphs sized
      // for their own metrics, and at a fractional cell width two of them side
      // by side do not meet: the join shows a hairline of background through
      // it, and an agent's panel border reads as dashed. Drawn as geometry they
      // are computed from the cell box and always meet. Only the canvas and
      // WebGL renderers honour this, which is the other reason one has to be
      // loaded.
      customGlyphs: true,
      // A glyph wider than its cell is squeezed to fit rather than allowed to
      // spill over its neighbour. CJK and emoji in a Latin-metric font do this
      // constantly, and the spill is what makes a column of them look ragged.
      rescaleOverlappingGlyphs: true,
      scrollback: 10_000,
      theme: terminalTheme(),
      minimumContrastRatio: terminalMinContrast(),
      // The panel owns the scroll position on mobile, where the browser would
      // otherwise fight the touch-selection layer for the same gesture.
      smoothScrollDuration: 0,
    })

    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(
      new WebLinksAddon((ev, uri) => {
        if (ev.button !== 0 || term.hasSelection() || !linkClickAllowed(term, ev) || lastLinkSeq === gestureSeq) return
        lastLinkSeq = gestureSeq
        openExternal(uri)
      }),
    )
    const fileLinksSub = term.registerLinkProvider({
      provideLinks: (bufferLineNumber, callback) => {
        callback(
          provideTerminalFileLinks(term, bufferLineNumber, (target, fallback) => {
            if (lastLinkSeq === gestureSeq) return
            lastLinkSeq = gestureSeq
            onOpenPathRef.current?.(target, fallback)
          }),
        )
      },
    })

    const unicode = new Unicode11Addon()
    term.loadAddon(unicode)
    // Agent output is full of box drawing and emoji. Without the v11 provider
    // xterm measures those at the wrong width and every table drifts.
    term.unicode.activeVersion = '11'

    term.open(host)
    liveTerminals.set(sessionId, term)

    // Full-width punctuation from the macOS Chinese IME, which xterm's input
    // event drops when it arrives before the punctuation's own keydown. The
    // listener has to sit on the host, not the textarea; imeInput.ts explains
    // the event order and why a fix there was not enough.
    const detachIme = attachImeCommitFix(host, term)

    // Characters on screen at the speed of the keyboard rather than of the
    // round trip. See localEcho.ts.
    const echo = attachLocalEcho(term, () => predictEchoRef.current)

    // The renderer, which was never loaded.
    //
    // @xterm/addon-webgl has been a dependency since the beginning and nothing
    // called loadAddon, so every session has been drawing on xterm's DOM
    // renderer: one span per cell, each with its own background, positioned in
    // CSS pixels. At any cell size that is not a whole number those spans do
    // not quite touch, and the gaps are visible as fine cracks through
    // anything solid -- block-character art, a filled progress bar, an agent's
    // panel border. It is the defect that reads as "the terminal looks broken"
    // without pointing at anything in particular, and the fix was one line of
    // an addon already in package.json.
    //
    // Loaded after open(), which is required: the addon needs the element.
    //
    // A GPU context can be refused or lost -- a laptop switching graphics, a
    // driver reset, too many contexts across tabs -- and a WebGL renderer that
    // loses its context draws nothing at all. Disposing on loss puts xterm back
    // on the DOM renderer, which is worse-looking and still works, and that is
    // the right trade for a terminal somebody is reading.
    if (rendererPreference() !== 'dom') {
      try {
        const webgl = new WebglAddon()
        webgl.onContextLoss(() => {
          webgl.dispose()
        })
        term.loadAddon(webgl)
      } catch {
        // No WebGL here at all: a headless browser without a GPU, or a policy
        // that blocks it. The DOM renderer is already in place.
      }
    }
    /**
     * The selection onto the clipboard, from inside whatever gesture is asking.
     *
     * Shared by the two things that copy -- finishing a drag, and ctrl+C --
     * because they need the same three steps and one of them had already been
     * got wrong once: `navigator.clipboard?.writeText(text).catch(...)`
     * short-circuits the whole chain on a plain-http origin, so nothing
     * reached the clipboard and nothing was offered either.
     *
     * Answers whether there was anything to copy. ctrl+C needs that: an empty
     * selection must fall through to the interrupt rather than swallow it.
     */
    const copySelection = (): boolean => {
      const text = term.getSelection()
      if (!text) return false
      copyTextInGesture(text, (ok) => {
        if (!ok) onClipboardRef.current?.(text, false)
      })
      return true
    }

    // The two chords the browser owns. `clipboardKeys.ts` has the reasoning;
    // what is here is the half that needs the terminal.
    term.attachCustomKeyEventHandler((e) => {
      // ctrl+V, unconditionally: returning false leaves the event uncancelled,
      // so the browser's own paste lands in xterm's hidden textarea. Sending
      // `\x16` instead is what made an agent go looking for an X11 clipboard
      // on the panel host.
      if (isBrowserPaste(e)) return false
      // The panel's own keys go past the terminal to the window, where App
      // acts on them; see shortcuts.ts for why these and not others.
      if (panelShortcut(e, shortcutOptions())) return false
      // ctrl+C, only with something selected. Anything else is the interrupt,
      // and the interrupt is not negotiable: it is how a runaway agent gets
      // stopped, and the person pressing it is usually in a hurry.
      if (isBrowserCopy(e) && term.hasSelection()) {
        if (!copySelection()) return true
        // Cleared in the same gesture, so the *next* ctrl+C interrupts. Left
        // in place, a selection sitting on screen would swallow every
        // subsequent press: copy the same text again, and again, while the
        // agent it was copied from keeps running.
        term.clearSelection()
        // Ours, so the browser's own copy does not also run over a selection
        // that no longer exists.
        e.preventDefault()
        return false
      }
      return true
    })

    termRef.current = term
    fitRef.current = fit

    const encoder = new TextEncoder()

    let disposed = false
    // Every load's state belongs to this run of the effect, not to the
    // component. The refs outlive a re-run -- readOnly or touchSelect
    // changing rebuilds the terminal and subscribes a new stream, whose first
    // confirmation is not a reset -- so a finishedRef left true by the last
    // terminal made finishLoad return at once for this one. With the cover
    // that meant a terminal invisible and unclickable for good: narrowing a
    // window to phone width and back was enough, and render-check found it by
    // timing out on a click.
    finishedRef.current = false
    replayDoneRef.current = false
    sizedRef.current = false
    replayTotalRef.current = 0
    replayReceivedRef.current = 0
    replayParsedRef.current = 0
    // A resumed gap is appended below a screen that is already right, so it
    // is the one replay the cover stays down for.
    let resuming = false
    let resumeBarTimer: ReturnType<typeof setTimeout> | null = null
    const timer = new LoadTimer()
    timer.begin(false)
    const showCounts = () =>
      setLoadCounts({
        total: replayTotalRef.current,
        received: replayReceivedRef.current,
        parsed: replayParsedRef.current,
      })
    // Ready needs both halves: the whole snapshot parsed, and the grid size,
    // without which scrolling to the bottom scrolls a terminal of the wrong
    // height. Either can arrive last.
    //
    // There used to be a third phase here, eight animation frames of "2/2
    // scrolling" at 72-94%, which was there to be seen rather than because
    // anything took that long: scrollToBottom is synchronous. It is gone, and
    // the bar ends when the work does.
    const finishLoad = () => {
      if (disposed || !replayDoneRef.current || !sizedRef.current || finishedRef.current) return
      finishedRef.current = true
      // Scrolled before the reveal, so the first thing anyone sees is the live
      // screen rather than wherever the last parsed row left the viewport.
      term.scrollToBottom()
      setCovering(false)
      setLoadPhase('ready')
      const timing = timer.finish(replayTotalRef.current, hiddenRef.current)
      socket.reportLoadTiming(sessionId, timing)
      if (!timing.hidden) {
        console.info(
          `[vibepanel] terminal ${sessionId} ready in ${timing.readyMs} ms ` +
            `(${timing.bytes} bytes; confirmed ${timing.subscribedMs}, first byte ${timing.firstByteMs}, ` +
            `all received ${timing.receivedMs}${timing.reconnect ? ', after a reconnect' : ''})`,
        )
      }
    }

    // While scrollback is being parsed, anything the terminal wants to send
    // back is an answer to a question that was asked minutes ago and has
    // already been answered. Letting it through types the reply at whatever
    // prompt the session is sitting at.
    const replayQueue = new TerminalReplay(
      term,
      undefined,
      undefined,
      () => {
        // The queue drains between frames whenever the link is slower than the
        // paint, which on a phone is most of the time, so an empty queue is not
        // the end of the snapshot. Only the byte count the server announced is.
        if (replayReceivedRef.current < replayTotalRef.current) return
        replayDoneRef.current = true
        finishLoad()
      },
      (bytes) => {
        replayParsedRef.current += bytes
        showCounts()
      },
    )

    // The pointer, for an application that asked for the mouse, while this
    // viewer is scaled.
    //
    // mouseReport.ts has the measurement: at 0.69 scale xterm reported a click
    // on column 40 as column 28, because it divides by the cell size it
    // rendered at and the transform is applied after. Only while scaled, and
    // only for the SGR encoding; everywhere else xterm's own reports are
    // right and this stays out of the way. Capture on the host runs before
    // xterm's listener on its element, and stopping the event there is what
    // keeps xterm from sending a second, wrong report. xterm would have
    // focused the terminal on that mousedown, so this does too.
    // Whether the application is tracking the mouse AND encoding reports as
    // SGR (1006). Both the wheel path and the scaled-pointer path only act for
    // SGR: `sgrMouseReport`/`wheelReport` emit the SGR form, and sending that
    // to an app that asked for the legacy X10 encoding is garbage it reads as
    // stray keystrokes. For anything but SGR, xterm's own reports are correct
    // and both paths return the event to it untouched.
    //
    // The encoding is not in the public modes. Read from the core, every field
    // optional: an upgrade that moves it leaves this quiet and hands the event
    // back to xterm, and mouseReport.test.ts reads the installed bundle for the
    // names so that is noticed.
    const sgrMouse = () => {
      if (term.modes.mouseTrackingMode === 'none') return false
      return mouseEncoding(term) === 'SGR'
    }
    // The CSS scale a passive viewer is rendered at, parsed from the transform
    // the scaling effect sets (`scale(x)`), or 1 when it owns the grid.
    const hostScale = () => {
      const m = /scale\(([0-9.]+)\)/.exec(host.style.transform)
      return m ? parseFloat(m[1]) || 1 : 1
    }
    const scaledMouse = () => {
      const t = host.style.transform
      if (t === '' || t === 'none') return false
      return sgrMouse()
    }
    const mouseCell = (ev: MouseEvent) => {
      const box = host.querySelector('.xterm-screen')?.getBoundingClientRect()
      if (!box || box.width === 0 || box.height === 0) return null
      return cellAt({ x: ev.clientX, y: ev.clientY }, box, term.cols, term.rows)
    }
    const mods = (ev: MouseEvent) => ({ shift: ev.shiftKey, alt: ev.altKey, ctrl: ev.ctrlKey })
    let heldButton = -1
    const sendMouse = (kind: 'down' | 'up' | 'move', ev: MouseEvent) => {
      if (replayQueue.replaying) return
      const cell = mouseCell(ev)
      if (!cell) return
      const button = kind === 'move' ? heldButton : ev.button
      socket.writeText(sessionId, sgrMouseReport(kind, button, cell.col, cell.row, mods(ev)))
    }
    const scaledMouseMove = (ev: MouseEvent) => {
      if (!wantsReport(term.modes.mouseTrackingMode, 'move', heldButton >= 0)) return
      sendMouse('move', ev)
    }
    const scaledMouseUp = (ev: MouseEvent) => {
      document.removeEventListener('mousemove', scaledMouseMove, true)
      document.removeEventListener('mouseup', scaledMouseUp, true)
      if (wantsReport(term.modes.mouseTrackingMode, 'up', true)) sendMouse('up', ev)
      heldButton = -1
      ev.stopPropagation()
    }
    const scaledMouseDown = (ev: MouseEvent) => {
      // The right button keeps xterm's own handling: it is the paste menu,
      // not a report.
      if (!scaledMouse() || ev.button === 2) return
      ev.preventDefault()
      ev.stopPropagation()
      term.focus()
      heldButton = ev.button
      if (wantsReport(term.modes.mouseTrackingMode, 'down', true)) sendMouse('down', ev)
      document.addEventListener('mousemove', scaledMouseMove, true)
      document.addEventListener('mouseup', scaledMouseUp, true)
    }
    host.addEventListener('mousedown', scaledMouseDown, true)

    // The wheel, and who owns it.
    //
    // An application that asked for the mouse owns the scroll: xterm's own
    // report is one per event; wheel.ts says why that is a third to a
    // twentieth of what a terminal emulator sends and what that did to pi
    // 1.0's full-screen transcript. Measured in the same pixels the event is
    // in, from the element both renderers draw into, because the DOM
    // renderer's rows element is empty under WebGL.
    //
    // A full-screen application that did NOT ask for the mouse owns it too --
    // tmux's #{alternate_on}, pushed as `fullscreen`, says one is drawing --
    // but there the gesture is arrow keys (`alternateScrollKeys`), the way
    // every terminal answers a wheel on an alternate screen. Falling through
    // to xterm scrolls this viewer's own buffer instead, and under a
    // full-screen program that buffer is not a transcript but the redraw
    // fragments the stream piled up, so scrolling it is the torn
    // half-one-frame half-another picture of issue #19 and nothing reaches the
    // pane. Only when the tracking mode is 'none': an application that asked
    // for the mouse in the legacy encoding keeps xterm's own reports, which
    // are correctly encoded, rather than being handed keystrokes it never
    // asked for.
    //
    // A shell keeps xterm's own handling: that scrollback is real and it is
    // the one place the panel may scroll on its own.
    //
    // The two forwarded paths are attached in different places, and that is
    // the measured part. While no mouse protocol is on, xterm 6's viewport
    // listens for the wheel on its own element, inside this host, and takes
    // the event before the custom handler below is asked; it stands down only
    // for an event already cancelled. So the arrows, which are exactly the
    // no-protocol case, are decided in the capture phase on the host, ahead of
    // the viewport: there the wheel sent the arrows *and* scrolled the buffer
    // under the program, the torn picture again (stress-check `altscroll`,
    // with history above the program, read HISTORY_125 where the program's
    // first row should have been). With a protocol on, xterm takes its
    // viewport off the wheel itself, and the custom handler is where the
    // reports were already decided.
    let wheelCarry = 0
    const wheelPlan = (ev: WheelEvent) => {
      const screen = host.querySelector('.xterm-screen')
      const box = screen?.getBoundingClientRect()
      if (!box || box.height === 0 || box.width === 0) return null
      // The row height is unscaled: deltaY is in page pixels the CSS transform
      // does not touch, while the box is the scaled-down size, so dividing by
      // the scaled cell height made a shrunk passive viewer scroll 1/scale too
      // far. A wheel notch is a fixed number of rows at any zoom.
      const rowHeight = box.height / hostScale() / term.rows
      const plan = wheelReports(ev.deltaY, ev.deltaMode, rowHeight, term.rows, wheelCarry)
      wheelCarry = plan.carry
      return { plan, box }
    }
    const arrowsWheel = (ev: WheelEvent) => {
      // Who gets the wheel is decided before anything is measured. A shell is
      // the commonest thing under the pointer and its scroll must not cost a
      // layout read per event: the cheapness of that read was measured for the
      // mouse path (2026-10-06), not for every wheel event everywhere.
      if (sgrMouse() || term.modes.mouseTrackingMode !== 'none' || !fullscreenRef.current) return
      ev.preventDefault()
      ev.stopPropagation()
      const p = wheelPlan(ev)
      if (!p || p.plan.count === 0 || replayQueue.replaying) return
      socket.writeText(
        sessionId,
        alternateScrollKeys(p.plan.up, p.plan.count, term.modes.applicationCursorKeysMode),
      )
    }
    host.addEventListener('wheel', arrowsWheel, { capture: true, passive: false })
    term.attachCustomWheelEventHandler((ev) => {
      if (!sgrMouse()) {
        // The terminal's own scrollback. The carry belongs to the forwarded
        // paths; a spell of local scrolling must not hand one of them a stale
        // head start when the pane changes hands.
        wheelCarry = 0
        return true
      }
      const p = wheelPlan(ev)
      if (!p) return true
      ev.preventDefault()
      if (p.plan.count === 0 || replayQueue.replaying) return false
      const cell = cellAt({ x: ev.clientX, y: ev.clientY }, p.box, term.cols, term.rows)
      // One frame rather than one per report: they arrive together either way,
      // and pi treats reports closer than five milliseconds as one notch, a
      // line each, which is the rate this was sized for.
      socket.writeText(sessionId, wheelReport(p.plan.up, cell.col, cell.row).repeat(p.plan.count))
      // Returning false keeps xterm from adding its own report on top.
      return false
    })

    // iOS Chrome/Safari emits direct punctuation and space input as a keydown
    // with keyCode 229 but no active composition. xterm marks that keydown as
    // composition, then rejects the following composed input event, so digits
    // and punctuation disappear from the PTY. Stop the keydown on the parent
    // before xterm's target listener sees it, but leave the default action alone:
    // the textarea must still update for the input event below.
    //
    // Scoped strictly to iOS/iPadOS WebKit: desktop Windows/macOS Chrome CJK
    // IMEs also fire keydown(229, isComposing=false) on composition start and on
    // non-text keys (Enter, Backspace, Escape, arrows) that never produce an
    // iosInputText input event, so running this on desktop swallowed keys and
    // left desktop IME input feeling frozen.
    const iosWebKit = isIOSWebKit()
    let forwardingIOSInput = false
    const bypassIOSKeydown = (event: KeyboardEvent) => {
      if (!iosWebKit || !shouldBypassXtermKeydown(event)) {
        // Any other key closes the window this opened, as well as the keyup
        // below. The keyup is what iOS sends after a space-to-punctuation
        // pair, so it is the one that ends the pair -- but a keyup that never
        // arrives (iOS drops them around autocorrect) would leave this armed,
        // and then an ordinary keystroke is sent twice: once by xterm, which
        // sees its own keydown, and once here off the `input` event that
        // follows it. Bounded to the keystroke it belongs to.
        forwardingIOSInput = false
        return
      }
      forwardingIOSInput = true
      event.stopPropagation()
    }
    const forwardIOSInput = (event: Event) => {
      if (!forwardingIOSInput) return
      const text = iosInputText(event as InputEvent)
      if (text === null) return
      if (replayQueue.replaying) return
      if (socket.writeText(sessionId, text)) {
        echo.input(text)
      } else {
        echo.reset()
      }
      // Prevent xterm's own input listener from seeing the same character. The
      // keyup clears the flag after iOS finishes a space-to-punctuation pair.
      event.stopPropagation()
    }
    const finishIOSInput = () => {
      forwardingIOSInput = false
    }
    host.addEventListener('keydown', bypassIOSKeydown, true)
    host.addEventListener('input', forwardIOSInput, true)
    host.addEventListener('keyup', finishIOSInput, true)
    host.addEventListener('compositionstart', finishIOSInput, true)
    host.addEventListener('blur', finishIOSInput, true)

    const dataSub = term.onData((data) => {
      if (replayQueue.replaying) return
      if (socket.write(sessionId, encoder.encode(data))) {
        echo.input(data)
      } else {
        echo.reset()
      }
    })
    // Binary input is what arrives for pasted bytes that are not valid UTF-16
    // text; without this branch those keystrokes vanish.
    const binarySub = term.onBinary((data) => {
      if (replayQueue.replaying) return
      const bytes = new Uint8Array(data.length)
      for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i) & 0xff
      socket.write(sessionId, bytes)
    })

    const unsubscribe = socket.subscribe(sessionId, term.cols, term.rows, {
      // The subscription restarted, so the snapshot that follows is the whole
      // buffer again rather than a continuation. Appending it leaves the
      // session's history in the browser two copies deep — after every
      // reconnect, and after the server cuts a viewer off for falling behind.
      //
      // Armed rather than acted on: if no snapshot follows (an empty ring
      // buffer on a server that has just started), clearing here would blank a
      // terminal that still had something worth reading in it.
      onReset: () => {
        replayQueue.restart()
        echo.reset()
        resuming = false
        replayDoneRef.current = false
        finishedRef.current = false
        sizedRef.current = false
        replayReceivedRef.current = 0
        replayParsedRef.current = 0
        // Shown on a reconnect as well. The snapshot that follows replaces the
        // screen from the top, so there is real waiting to account for; hiding
        // the bar there only made the blank terminal look broken.
        timer.begin(true)
        setLoadError('')
        setLoadPhase('replay')
      },
      onError: (message) => {
        // Only take over the loading indicator when the terminal has not yet
        // finished connecting/replaying. Runtime write/paste errors on a live
        // terminal are already surfaced by App's error banner.
        if (disposed || finishedRef.current) return
        setCovering(false)
        setLoadError(message)
        setLoadPhase('error')
      },
      onSubscribed: ({ replayBytes, resumed }) => {
        setLoadError('')
        if (resumed) {
          // Only what was missed while the connection was down, appended to
          // what is on screen. onReset was not called, so the size and the
          // screen are still good.
          if (finishedRef.current) {
            // A terminal that had finished loading counts the gap on its own.
            // No bar for a small one: a reconnect is usually seconds of
            // output, and a bar flashing over a terminal that is already
            // right would be the old full-replay behaviour's shadow.
            finishedRef.current = false
            resuming = true
            replayReceivedRef.current = 0
            replayParsedRef.current = 0
            replayTotalRef.current = replayBytes
            timer.begin(true, true)
            if (replayBytes > 0) {
              replayQueue.hold()
              // The old screen stays up while the gap arrives, which on a
              // slow link is long enough to look frozen: past this, say so.
              if (resumeBarTimer) clearTimeout(resumeBarTimer)
              resumeBarTimer = setTimeout(() => {
                resumeBarTimer = null
                if (!disposed && resuming && !finishedRef.current) setLoadPhase('replay')
              }, RESUME_BAR_AFTER_MS)
            }
            if (replayBytes > RESUME_BAR_BYTES) setLoadPhase('replay')
          } else {
            // Cut off during its first load: the gap continues that load.
            replayTotalRef.current = replayReceivedRef.current + replayBytes
            // Or during a catch-up that had been released and was still
            // being parsed: this gap is held like the first one, or it
            // plays back chunk by chunk behind it.
            if (resuming && replayBytes > 0) replayQueue.hold()
          }
          timer.markSubscribed()
          replayDoneRef.current =
            replayReceivedRef.current >= replayTotalRef.current && !replayQueue.replaying
          showCounts()
          finishLoad()
          return
        }
        timer.markSubscribed()
        resuming = false
        replayTotalRef.current = replayBytes
        replayReceivedRef.current = 0
        replayParsedRef.current = 0
        replayDoneRef.current = replayBytes === 0
        setLoadPhase('replay')
        showCounts()
        finishLoad()
      },
      onData: (bytes, replay) => {
        // The cover goes up on a snapshot's first chunk, never on onReset.
        // onReset is armed before anybody knows whether a snapshot follows --
        // an empty ring buffer sends no frames at all -- and hiding there
        // would leave the terminal blank over nothing to show. Not for a
        // resumed gap either: that is appended below a screen that is already
        // right, and hiding it would blank the terminal somebody is reading.
        //
        // The reason it exists at all: replay is parsed chunk by chunk with a
        // paint boundary between them, which is what stops a phone freezing on
        // a large scrollback, and is also what let a person watch history
        // scroll past from the top on every open. finishLoad releases it once
        // the last chunk is parsed and the viewport is on the live screen.
        if (replay && !resuming) setCovering(true)
        if (replay) {
          replayReceivedRef.current += bytes.byteLength
          timer.markByte(replayReceivedRef.current >= replayTotalRef.current)
          showCounts()
        }
        // After the count, never before: the chunk's parse callback is what
        // decides the snapshot is finished, and it compares against it.
        replayQueue.enqueue(bytes, replay)
        // The whole gap is here: put it on screen in one go.
        if (replay && resuming && replayReceivedRef.current >= replayTotalRef.current) replayQueue.release()
      },
      onSize: (cols, rows, isControlling) => {
        controllingRef.current = isControlling
        setControlling(isControlling)
        setGrid({ cols, rows })
        sizedRef.current = cols > 0 && rows > 0
        if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows)
        finishLoad()
      },
      onTitle: (t) => onTitle?.(t),
      onClipboard: (text) => {
        // OSC 52 arrived: the pane copied something. Push it to the real
        // clipboard so a copy inside tmux lands where the user expects.
        //
        // This write is not inside a user gesture, and browsers say no to
        // that: Chromium rejects it with NotAllowedError unless the page
        // holds clipboard-write, Firefox and Safari require an activation,
        // and over plain http `navigator.clipboard` does not exist at all.
        // Swallowing the failure meant copying inside tmux did nothing and
        // said nothing, so the outcome is reported and the shell offers the
        // click that makes it legal.
        // No gesture here, so no legacy fallback: execCommand outside one is
        // refused too. What this can do is say whether it worked, and the
        // shell offers the click that makes it legal.
        void copyText(text).then((ok) => onClipboardRef.current?.(text, ok))
      },
      onExit: () => onExit?.(),
    }, hiddenRef.current)

    // Selection is reported from xterm's own event rather than the DOM's,
    // because the gesture drives xterm's selection model and never touches
    // window.getSelection().
    const selSub = term.onSelectionChange(() => {
      onSelectionRef.current?.(term.getSelection())
    })
    // Copy on select, the way a terminal does.
    //
    // Selecting text and then having to press something for it to be on the
    // clipboard is the step nobody expects: every terminal emulator worth using
    // copies on selection, and a web one that does not feels broken rather than
    // careful. The browser allows the write because finishing a drag *is* the
    // user gesture it asks for -- which is exactly what the OSC 52 path does not
    // have, and why that one still has to offer a button.
    //
    // On pointerup rather than on xterm's selection event: that fires
    // continuously while the pointer moves, so copying there would write to the
    // clipboard dozens of times per drag and leave whatever the last frame
    // happened to cover.
    //
    // Inside the pointerup that ended the selection, so the deprecated path in
    // `copySelection` is allowed and a panel served over plain http can still
    // copy.
    const copyOnSelect = () => {
      if (!term.hasSelection()) return
      copySelection()
    }

    // Direct cell-resolved activation for every single click or tap.
    //
    // xterm's built-in Linkifier cannot carry this alone for three reasons:
    //   1. It clears `_currentLink` on every `onRenderedViewportChange`, so an
    //      agent redrawing a spinner or status line between mousedown and
    //      mouseup silently drops the click.
    //   2. On a mouse click whose pointer jitters 1px across a half-cell
    //      boundary, xterm's SelectionService snaps `selectionEnd` to the next
    //      column (`term.getSelection().length === 1`), which makes
    //      `term.hasSelection()` true, aborts link activation and overwrites
    //      the clipboard with one stray character.
    //   3. Passive scaled viewers (`scale(x)`) and touch/trackpad taps either
    //      divide pointer coordinates by the unscaled cell width or never ran a
    //      hover pass before mousedown.
    //
    // Registered ahead of `copyOnSelect` on `pointerup` (which precedes
    // `mouseup`), so an accidental 1-cell click jitter on a link is cleared
    // before `copyOnSelect` sees it and `lastLinkSeq` deduplicates xterm's own
    // `mouseup` callback.
    let linkTapStart: { x: number; y: number; t: number; pointerType: string; seq: number } | null = null
    const onLinkPointerDown = (ev: PointerEvent) => {
      gestureSeq += 1
      if ((ev.button !== 0 && ev.pointerType !== 'touch') || ev.detail > 1) {
        linkTapStart = null
        return
      }
      linkTapStart = {
        x: ev.clientX,
        y: ev.clientY,
        t: performance.now(),
        pointerType: ev.pointerType,
        seq: gestureSeq,
      }
    }
    const onLinkPointerUp = (ev: PointerEvent) => {
      const start = linkTapStart
      linkTapStart = null
      if (!start || lastLinkSeq === start.seq) return
      const slop = start.pointerType === 'touch' ? 10 : 6
      if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > slop) return
      // Hold-to-select on touch arms at 450ms (HOLD_MS); never treat a hold as a tap.
      if (performance.now() - start.t >= 450) return
      if (term.hasSelection() && term.getSelection().length > 2) return
      const cell = mouseCell(ev)
      if (!cell) return
      const act = linkActionAtCell(
        term,
        cell.col,
        cell.row,
        (target, fallback) => onOpenPathRef.current?.(target, fallback),
        openExternal,
        ev,
      )
      if (!act) return
      if (term.hasSelection()) term.clearSelection()
      lastLinkSeq = start.seq
      act()
    }
    const onLinkPointerMove = (ev: PointerEvent) => {
      if (ev.pointerType === 'touch' || ev.buttons !== 0 || hostScale() === 1) {
        if (host.dataset.linkHover) delete host.dataset.linkHover
        return
      }
      const cell = mouseCell(ev)
      const act = cell
        ? linkActionAtCell(term, cell.col, cell.row, () => {}, () => {}, ev)
        : null
      if (act) host.dataset.linkHover = 'true'
      else if (host.dataset.linkHover) delete host.dataset.linkHover
    }
    const onLinkPointerLeave = () => {
      if (host.dataset.linkHover) delete host.dataset.linkHover
    }
    host.addEventListener('pointerdown', onLinkPointerDown, true)
    host.addEventListener('pointerup', onLinkPointerUp)
    host.addEventListener('pointerup', copyOnSelect)
    host.addEventListener('pointermove', onLinkPointerMove)
    host.addEventListener('pointerleave', onLinkPointerLeave)

    // The send callback, and it cannot go through xterm.
    //
    // On a phone the terminal is `disableStdin`, so `term.input()` emits
    // nothing -- typing goes through the compose box instead. A wheel report
    // is not typing, though: it is the application asking to be told about the
    // pointer, and it has to reach the pty the same way keystrokes from a
    // desktop do.
    const detachTouch = touchSelect
      ? attachTouchSelection(
          host,
          term,
          (data) => {
            if (replayQueue.replaying) return
            socket.write(sessionId, encoder.encode(data))
          },
          () => fullscreenRef.current,
        )
      : undefined

    return () => {
      disposed = true
      if (resumeBarTimer) clearTimeout(resumeBarTimer)
      // The next terminal starts uncovered and connecting, not in whatever
      // state this one was left. See the reset at the top.
      setCovering(false)
      setLoadError('')
      setLoadPhase('connecting')
      if (liveTerminals.get(sessionId) === term) liveTerminals.delete(sessionId)
      host.removeEventListener('keydown', bypassIOSKeydown, true)
      host.removeEventListener('input', forwardIOSInput, true)
      host.removeEventListener('keyup', finishIOSInput, true)
      host.removeEventListener('compositionstart', finishIOSInput, true)
      host.removeEventListener('blur', finishIOSInput, true)
      detachIme()
      echo.dispose()
      detachTouch?.()
      host.removeEventListener('pointerdown', onLinkPointerDown, true)
      host.removeEventListener('pointerup', onLinkPointerUp)
      host.removeEventListener('pointerup', copyOnSelect)
      host.removeEventListener('pointermove', onLinkPointerMove)
      host.removeEventListener('pointerleave', onLinkPointerLeave)
      host.removeEventListener('mousedown', scaledMouseDown, true)
      host.removeEventListener('wheel', arrowsWheel, true)
      document.removeEventListener('mousemove', scaledMouseMove, true)
      document.removeEventListener('mouseup', scaledMouseUp, true)
      fileLinksSub.dispose()
      selSub.dispose()
      dataSub.dispose()
      binarySub.dispose()
      replayQueue.dispose()
      unsubscribe()
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
    // onTitle/onExit are intentionally excluded: a new callback identity must
    // not tear down and rebuild the terminal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [socket, sessionId, readOnly, touchSelect])

  // While a full-screen program is drawing, the scrollback is still yours.
  //
  // This used to snap every scroll straight back to the bottom, and the
  // original reason was real: scrolling up inside a running agent landed the
  // reader in whatever was on screen *before* it started -- 「滚动条一滑就滑到
  // 在执行 claude 之前的记录了」.
  //
  // The cure was worse. `fullscreen` is tmux's `#{alternate_on}`, and Claude
  // Code sets it while Codex does not, so the panel forcibly pinned one agent
  // to its last screen and left the other alone. Measured on a live panel,
  // which is how this was finally settled:
  //
  //   claude  alt=1  history_size=2011
  //   codex   alt=0  history_size=1984
  //
  // The history is there. It is in tmux's normal buffer, behind the alternate
  // screen, and the manager primes the ring with it at attach -- so the only
  // thing between a reader and 2011 lines of their own conversation was this
  // effect. 「tui理论上Claude有历史啊 可以看Claude的历史」, and there was.
  //
  // What stays is the part that was actually needed: come back to the live
  // screen when the reader does something that means they are back. Typing is
  // that signal, and xterm already scrolls to the bottom on input. Arriving
  // output is not: a repaint pulling the view out from under somebody reading
  // is the same rudeness in the other direction.
  useEffect(() => {
    const term = termRef.current
    if (!term || !fullscreen) return
    // Start at the live screen. Opening a session and finding it scrolled into
    // history is its own kind of wrong.
    term.scrollToBottom()
  }, [fullscreen])

  // Repaint the palette in place when the theme changes.
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = terminalTheme()
      termRef.current.options.minimumContrastRatio = terminalMinContrast()
    }
  }, [themeKey])

  // The server decides who drives the grid from who is looking, and a terminal
  // kept mounted off-screen is not looking. See PanelSocket.setHidden.
  useEffect(() => {
    socket.setHidden(sessionId, hidden)
  }, [socket, sessionId, hidden])

  // A display:none canvas keeps stale pixels. Repaint after it becomes visible,
  // but leave fitting to the sizing effect below. A passive viewer must keep
  // the server's grid: fitting its max-content host can round a fractional
  // height down by a row and discard a full-screen application's status line.
  useEffect(() => {
    if (hidden) return
    const term = termRef.current
    if (!term) return
    // Hiding a cached terminal via display:none can drop compositionend in
    // Chromium; clear any orphaned IME flag before the user types again.
    resetStuckComposition(term)
    const frame = requestAnimationFrame(() => {
      term.refresh(0, term.rows - 1)
    })
    return () => cancelAnimationFrame(frame)
  }, [hidden])

  // Resize handling for both modes.
  useEffect(() => {
    const wrap = wrapRef.current
    const host = hostRef.current
    const term = termRef.current
    if (!wrap || !host || !term) return

    let cancelled = false
    let retryFrame = 0
    let retries = 0

    const updateAnchor = (next: { top: number; left: number } | null) => {
      setPillAnchor((prev) => {
        if (!prev && !next) return prev
        if (prev && next && prev.top === next.top && prev.left === next.left) return prev
        return next
      })
    }

    const apply = () => {
      if (cancelled) return
      const t = termRef.current
      const f = fitRef.current
      if (!t || !f) return
      // Hidden terminals measure zero; publishing that size would reflow the
      // tmux pane for the viewer who is actually looking at it.
      //
      // From the window that hid this terminal the server would ignore it now:
      // the visibility effect above runs first and gives the grid up. Not from
      // a duplicated tab, which carries the same client id and so still holds
      // the grid through its visible copy. render-check drives that case.
      if (hidden) return

      if (controllingRef.current) {
        // We own the grid: fit to the container and publish the result.
        updateAnchor(null)
        wrap.style.overflow = ''
        host.style.transform = ''
        host.style.boxShadow = ''
        host.style.width = '100%'
        host.style.height = '100%'
        const dims = f.proposeDimensions()
        if (dims && dims.cols > 0 && dims.rows > 0) {
          retries = 0
          f.fit()
          socket.resize(sessionId, t.cols, t.rows)
        } else if (retries < 10 && retryFrame === 0) {
          // Right after mount or a display:none reveal, xterm's cell metrics can
          // still read 0 until the next paint. Retry briefly so a controlling
          // viewer never stays stuck at the previous owner's grid with no
          // take-control affordance.
          retries += 1
          retryFrame = requestAnimationFrame(() => {
            retryFrame = 0
            apply()
          })
        }
        return
      }

      // Passive. Clear any previous pan scrollbar before measuring what this
      // window would render if it owned the grid — with the host still filling
      // the box, because the fit addon reads the element it is given. Measured
      // after the transform is applied it would only ever report the grid
      // already on screen, which is the question nobody is asking.
      wrap.style.overflow = ''
      host.style.transform = ''
      host.style.boxShadow = ''
      host.style.width = '100%'
      host.style.height = '100%'
      const mine = f.proposeDimensions()
      if (mine && mine.cols > 0 && mine.rows > 0) {
        retries = 0
        setOwnFit((prev) =>
          prev.cols !== mine.cols || prev.rows !== mine.rows
            ? { cols: mine.cols, rows: mine.rows }
            : prev,
        )
      } else if (retries < 10 && retryFrame === 0) {
        // Right after mount or a display:none reveal, xterm's cell metrics can
        // still read 0 until the next paint. Retry briefly so ownFit never
        // stays {0, 0} and withholds the take-control affordance.
        retries += 1
        retryFrame = requestAnimationFrame(() => {
          retryFrame = 0
          apply()
        })
      }

      // Now the display: keep the authoritative grid and scale it into our box.
      // Scaling never exceeds 1 — blowing a small grid up to fill a large
      // monitor looks broken, and leaving it small is honest about what is
      // really there.
      host.style.transform = 'none'
      host.style.width = 'max-content'
      host.style.height = 'max-content'
      const natural = host.getBoundingClientRect()
      if (natural.width === 0 || natural.height === 0) return
      const fit = Math.min(wrap.clientWidth / natural.width, wrap.clientHeight / natural.height, 1)

      // Scaling to fit is right until the text stops being text.
      //
      // Measured on a phone (390 wide) watching a session a 1920 desktop
      // owned: scale 0.29, a 13px font rendered at under four pixels — a grey
      // smear with no glyphs in it — while more than a thousand vertical
      // pixels underneath sat empty, because width was the only binding
      // constraint. The whole grid was in the top one per cent of the screen
      // and unreadable, which is not "displayed smaller", it is gone.
      //
      // So the floor buys legibility with the space that was being wasted
      // anyway, and the width that no longer fits is panned to.
      const legible = Math.min(1, MIN_LEGIBLE_FONT_PX / (t.options.fontSize ?? 13))
      const scale = Math.max(fit, legible)
      // Only when the floor actually bit. Leaving the box scrollable when
      // everything fits invents a scrollbar and a way to push the terminal off
      // the side of its own container.
      wrap.style.overflow = scale > fit ? 'auto' : ''
      host.style.transformOrigin = 'top left'
      host.style.transform = `scale(${scale})`
      // When an unscaled smaller grid sits inside a much larger monitor, draw
      // a subtle boundary on its right and bottom edges so the passive grid
      // reads as another viewer's viewport rather than a clipped terminal, and
      // anchor the take-control pill directly outside that boundary instead of
      // stranding it in the opposite far corner of an empty canvas.
      const smaller =
        scale === 1 && mine && grid.cols > 0 && (mine.cols > grid.cols || mine.rows > grid.rows)
      host.style.boxShadow = smaller
        ? '1px 0 0 var(--vp-hairline-strong), 0 1px 0 var(--vp-hairline-strong)'
        : ''
      const outer = outerRef.current
      let nextAnchor: { top: number; left: number } | null = null
      if (smaller && outer) {
        const outerRect = outer.getBoundingClientRect()
        const hostRect = host.getBoundingClientRect()
        const belowTop = Math.round(hostRect.bottom - outerRect.top) + 10
        const belowLeft = Math.max(12, Math.round(hostRect.left - outerRect.left))
        const besideLeft = Math.round(hostRect.right - outerRect.left) + 12
        const besideTop = Math.max(12, Math.round(hostRect.top - outerRect.top))
        if (belowTop + 44 <= outerRect.height && belowLeft + 210 <= outerRect.width) {
          nextAnchor = { top: belowTop, left: belowLeft }
        } else if (besideLeft + 210 <= outerRect.width && besideTop + 44 <= outerRect.height) {
          nextAnchor = { top: besideTop, left: besideLeft }
        }
      }
      updateAnchor(nextAnchor)
    }

    apply()
    const ro = new ResizeObserver(apply)
    ro.observe(wrap)
    void document.fonts?.ready.then(() => {
      if (!cancelled) apply()
    })
    return () => {
      cancelled = true
      if (retryFrame) cancelAnimationFrame(retryFrame)
      ro.disconnect()
    }
  }, [socket, sessionId, controlling, grid.cols, grid.rows, hidden])

  // Offer to take the grid only when this window would actually render a
  // different one. Two windows the same size see an identical picture, so a
  // permanent call-to-action over the terminal would be inviting them to
  // trade ownership back and forth for no visible change.
  const offerControl =
    !controlling &&
    grid.cols > 0 &&
    ownFit.cols > 0 &&
    (ownFit.cols !== grid.cols || ownFit.rows !== grid.rows)

  const takeControl = () => {
    const t = termRef.current
    const f = fitRef.current
    const wrap = wrapRef.current
    if (!t || !f || !wrap) return
    wrap.style.overflow = ''
    const host = hostRef.current
    if (host) {
      host.style.transform = ''
      host.style.boxShadow = ''
      host.style.width = '100%'
      host.style.height = '100%'
    }
    const dims = f.proposeDimensions()
    const cols = dims && dims.cols > 0 ? dims.cols : ownFit.cols
    const rows = dims && dims.rows > 0 ? dims.rows : ownFit.rows
    if (cols > 0 && rows > 0) {
      socket.resize(sessionId, cols, rows, true)
    }
  }

  return (
    <div
      ref={outerRef}
      // Which session's terminal this is, the same way a bottom tab says so.
      // The panel has several terminals on screen at once and this was the
      // only one nothing named, so anything outside the page asking "what does
      // that terminal say" had to ask for the focused one -- and got a
      // different terminal's screen in any frame where focus was on neither.
      data-session-id={sessionId}
      data-fullscreen={fullscreen ? 'true' : undefined}
      className={`relative overflow-hidden ${className ?? ''}`}
      onMouseDown={(e) => {
        // Clicking the empty backdrop beside a smaller passive grid still
        // expects the keyboard to land in this terminal.
        if (e.target === wrapRef.current && !readOnly) {
          termRef.current?.focus()
        }
      }}
    >
      {!hidden && loadPhase === 'error' && (
        <div
          className="absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 border-b border-hairline bg-elevated/95 px-3 py-2 text-vp-xs text-warn-ink shadow-sm backdrop-blur"
          data-testid="terminal-load-error"
          role="alert"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertCircle size={14} aria-hidden="true" className="shrink-0" />
            <span className="truncate">
              {t('term.loadingError')}
              {loadError ? `: ${safeText(loadError)}` : ''}
            </span>
          </span>
          <button
            type="button"
            data-testid="terminal-load-retry"
            onClick={() => {
              setLoadError('')
              setLoadPhase('connecting')
              socket.resubscribe(sessionId)
            }}
            className="vp-press inline-flex shrink-0 items-center gap-1 rounded-vp border border-hairline bg-surface px-2 py-1 text-vp-xs font-medium text-ink hover:bg-surface-2"
          >
            <RotateCw size={12} aria-hidden="true" />
            {t('term.retry')}
          </button>
        </div>
      )}
      {!hidden && (loadPhase === 'connecting' || loadPhase === 'replay') && (() => {
        const pct = loadPercents(loadCounts)
        const shown = loadPhase === 'connecting' ? 0 : pct.parsed
        const label = t(loadCopyKey[loadPhase])
        return (
          <div
            // A column, so the label is inside this box rather than hanging
            // below a one-pixel one: scale-check measures that nothing is
            // painted outside its container, and an absolutely placed label
            // under an h-1 bar was 19px of exactly that.
            className="pointer-events-none absolute inset-x-0 top-0 z-20 flex flex-col items-end"
            data-testid="terminal-load-progress"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={shown}
            aria-label={label}
          >
            {/* Theme tokens, not `dark:` and a palette colour: Tailwind's dark
                variant follows the system, and the panel's own toggle wins
                over the system (red line 5). A panel forced light on a dark
                machine drew a white track on a white page. */}
            <div className="relative h-1 w-full bg-surface-2">
              {/* What has arrived, behind what has been drawn. On a slow link
                  the gap between the two is the network; on a fast one it is
                  the parse. */}
              <div
                className="absolute inset-y-0 left-0 transition-[width] duration-150 ease-out"
                style={{
                  width: `${loadPhase === 'connecting' ? 0 : pct.received}%`,
                  background: 'var(--vp-selection)',
                }}
              />
              <div
                className="absolute inset-y-0 left-0 transition-[width] duration-150 ease-out"
                style={{ width: `${shown}%`, background: 'var(--vp-accent)' }}
              />
            </div>
            <span className="mt-1 mr-2 rounded-vp bg-elevated/90 px-1.5 py-0.5 text-vp-xs text-ink-2 shadow-sm tabular-nums">
              {label} {shown}%
              {loadPhase === 'replay' && loadCounts.total > 0 && (
                <> · {formatLoadBytes(loadCounts.received, loadCounts.total)}</>
              )}
            </span>
          </div>
        )
      })()}
      {/* Inner scroll container separated from the outer positioning shell so
          overlays (load bar and take-control pill) stay pinned and above xterm
          even when a scaled passive viewer pans with overflow:auto. */}
      <div ref={wrapRef} className="h-full w-full overflow-hidden">
        {/* touch-action: none wherever the drag-to-scroll handler is attached,
            and without it that handler does nothing on a real phone.
         *
         * attachTouchSelection waits for the finger to move past a slop
         * threshold before deciding the gesture is a scroll and calling
         * preventDefault. By then the browser has already handed the gesture to
         * the compositor: every touchmove after that is `cancelable: false` and
         * preventDefault is ignored, so the terminal never scrolls and the page
         * sometimes moves instead.
         *
         * This is invisible to the render check, and that is not the check's
         * fault. Synthesised touch events go straight to the main thread and are
         * cancelable for as long as anybody wants, so the drag passes there and
         * fails in a hand. 「手机端无法滚动终端」 is how it was found.
         *
         * `none` rather than `pan-x`: nothing here is a native horizontal
         * scroller. The key bar is a separate strip and keeps its own pan-x, and
         * touch-action does not stop events reaching a JS handler on an
         * ancestor -- it only says what the browser may pan by itself. */}
        <div
          ref={hostRef}
          className="h-full w-full"
          // Opacity, not visibility or display. Both of those remove the
          // element from hit-testing and blur focus, so a reconnect during a
          // replay would drop the keyboard out of a terminal somebody is typing
          // into and force a click to get it back. This keeps the layout and the
          // focus; pointer events are off so a click on an invisible terminal
          // does not land either.
          style={{
            touchAction: touchSelect ? 'none' : undefined,
            opacity: covering ? 0 : undefined,
            pointerEvents: covering ? 'none' : undefined,
          }}
        />
      </div>
      {offerControl && (
        <button
          type="button"
          data-testid="take-control"
          onClick={takeControl}
          style={pillAnchor ? { top: pillAnchor.top, left: pillAnchor.left } : undefined}
          className={`vp-press vp-take-control absolute z-20 inline-flex items-center gap-1.5 rounded-full border bg-elevated px-3.5 text-vp-xs font-medium text-ink shadow-md backdrop-blur transition-colors duration-200 ease-vp hover:bg-surface-2 ${
            pillAnchor ? '' : 'right-3 bottom-3'
          } ${touchSelect ? 'min-h-10 py-2' : 'py-1.5'}`}
          title={t('term.takeControlWhy', {
            cols: grid.cols,
            rows: grid.rows,
            mine: `${ownFit.cols}×${ownFit.rows}`,
          })}
        >
          <Maximize2
            size={12}
            aria-hidden="true"
            className="shrink-0"
            style={{ color: 'var(--vp-accent)' }}
          />
          <span className="tabular text-ink-2">
            {grid.cols}×{grid.rows}
          </span>
          <span aria-hidden="true" className="text-ink-3">
            ·
          </span>
          <span>{t('term.takeControl')}</span>
        </button>
      )}
    </div>
  )
}
