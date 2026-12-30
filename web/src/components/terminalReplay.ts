/** What TerminalReplay needs from xterm, so the ordering can be tested in node. */
export interface ReplayTerminal {
  write(data: Uint8Array, callback: () => void): void
  reset(): void
}

interface Job {
  data: Uint8Array
  replay: boolean
  /** Which snapshot this belongs to. See restart. */
  generation: number
  /** Bytes it stands for on the load bar, when that is not its length. */
  counts?: number
}

const ESC = 0x1b
const SYNC_ON = new TextEncoder().encode('\x1b[?2026h')
const SYNC_OFF = new TextEncoder().encode('\x1b[?2026l')

/**
 * The gap as one synchronized update: every `ESC[?2026h` and `ESC[?2026l`
 * inside it taken out, one pair put round the whole.
 *
 * tmux wraps each of its redraws in that pair, so a gap of a minute of agy is
 * hundreds of them, and the first `l` inside would let xterm paint the rest
 * one redraw at a time -- the flash this exists to stop. Taking them out
 * changes nothing but when xterm paints: the mode decides rendering, never
 * what lands in the buffer.
 */
export function asOneUpdate(chunks: Uint8Array[], before: Uint8Array = new Uint8Array(0)): Uint8Array {
  let total = 0
  for (const c of chunks) total += c.byteLength
  const all = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    all.set(c, at)
    at += c.byteLength
  }
  // The gap starts and ends wherever a read of the pane did, which can be
  // inside an escape sequence or a UTF-8 character: `ESC[3` at the end of
  // one and `8;5;1m` at the start of the next. A sequence of ours put
  // between the halves aborts the one it lands in, and the rest prints as
  // text. So ours go at the nearest boundary on each side: after the bytes
  // that finish what was cut off before the gap, and before the bytes the
  // gap leaves unfinished for what comes after it.
  const head = finishes(before, all)
  const tail = lastBoundary(all, head)
  const out = new Uint8Array(total + SYNC_ON.length + SYNC_OFF.length)
  out.set(all.subarray(0, head), 0)
  out.set(SYNC_ON, head)
  let w = head + SYNC_ON.length
  const n = SYNC_ON.length // both sequences are eight bytes long
  for (let i = head; i < tail; ) {
    if (all[i] === ESC && i + n <= tail && isSync(all, i)) {
      i += n
      continue
    }
    out[w++] = all[i++]
  }
  out.set(SYNC_OFF, w)
  w += SYNC_OFF.length
  out.set(all.subarray(tail), w)
  return out.subarray(0, w + (all.length - tail))
}

/**
 * Where a parser is between bytes: in plain text, or inside something that
 * a byte of ours would cut. Enough of a VT parser to know that, and no more.
 */
type Scan = { state: 'ground' | 'esc' | 'csi' | 'str' | 'strEsc'; utf8: number }

function step(sc: Scan, b: number): void {
  if (sc.utf8 > 0) {
    if ((b & 0xc0) === 0x80) {
      sc.utf8--
      return
    }
    sc.utf8 = 0 // a broken character: whatever this byte is starts afresh
  }
  switch (sc.state) {
    case 'ground':
      if (b === ESC) sc.state = 'esc'
      else if (b >= 0xc2 && b <= 0xdf) sc.utf8 = 1
      else if (b >= 0xe0 && b <= 0xef) sc.utf8 = 2
      else if (b >= 0xf0 && b <= 0xf4) sc.utf8 = 3
      return
    case 'esc':
      // CSI; OSC, DCS, APC, PM and SOS run to a terminator; an intermediate
      // byte waits for the final one; anything else ends it.
      if (b === 0x5b) sc.state = 'csi'
      else if (b === 0x5d || b === 0x50 || b === 0x5f || b === 0x5e || b === 0x58) sc.state = 'str'
      else if (b >= 0x20 && b <= 0x2f) sc.state = 'esc'
      else sc.state = 'ground'
      return
    case 'csi':
      if (b >= 0x40 && b <= 0x7e) sc.state = 'ground'
      else if (b === ESC) sc.state = 'esc'
      return
    case 'str':
      if (b === 0x07) sc.state = 'ground'
      else if (b === ESC) sc.state = 'strEsc'
      return
    case 'strEsc':
      sc.state = b === 0x5c ? 'ground' : 'str'
      return
  }
}

const clean = (sc: Scan) => sc.state === 'ground' && sc.utf8 === 0

/** The bytes of a gap that finish what `before` left cut off; 0 if nothing was. */
function finishes(before: Uint8Array, gap: Uint8Array): number {
  const sc: Scan = { state: 'ground', utf8: 0 }
  for (const b of before) step(sc, b)
  if (clean(sc)) return 0
  // A string sequence (a title, a hyperlink) can be long; past this, it is
  // not worth holding the update open for, and the pair goes at the start.
  const limit = Math.min(gap.length, 4096)
  for (let i = 0; i < limit; i++) {
    step(sc, gap[i])
    if (clean(sc)) return i + 1
  }
  return 0
}

/** The end of the last complete piece of the gap after `from`. */
function lastBoundary(gap: Uint8Array, from: number): number {
  const sc: Scan = { state: 'ground', utf8: 0 }
  let last = from
  for (let i = from; i < gap.length; i++) {
    step(sc, gap[i])
    if (clean(sc)) last = i + 1
  }
  return last
}

function isSync(b: Uint8Array, i: number): boolean {
  for (let k = 0; k < SYNC_ON.length - 1; k++) if (b[i + k] !== SYNC_ON[k]) return false
  const last = b[i + SYNC_ON.length - 1]
  return last === SYNC_ON[SYNC_ON.length - 1] || last === SYNC_OFF[SYNC_OFF.length - 1]
}

type Schedule = (callback: () => void) => number
type Cancel = (handle: number) => void

/**
 * Fallback bound when requestAnimationFrame is paused (backgrounded browser
 * tab or off-screen display:none cached terminal). Without this, multi-chunk
 * replays stall for minutes with `replaying === true`, eating keystrokes once
 * the user switches back.
 */
const FRAME_BACKSTOP_MS = 100

let nextFrameHandle = 1
const pendingFrames = new Map<number, () => void>()

function defaultSchedule(callback: () => void): number {
  const id = nextFrameHandle++
  let done = false
  let rafId: number | null = null
  let timerId: ReturnType<typeof setTimeout> | null = null

  const fire = () => {
    if (done) return
    done = true
    pendingFrames.delete(id)
    if (rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
    if (timerId !== null) clearTimeout(timerId)
    callback()
  }

  pendingFrames.set(id, () => {
    if (done) return
    done = true
    if (rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
    if (timerId !== null) clearTimeout(timerId)
  })

  if (typeof document !== 'undefined' && document.hidden) {
    timerId = setTimeout(fire, 0)
    return id
  }
  if (typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(fire)
  }
  timerId = setTimeout(fire, FRAME_BACKSTOP_MS)
  return id
}

function defaultCancel(handle: number): void {
  const stop = pendingFrames.get(handle)
  if (!stop) return
  pendingFrames.delete(handle)
  stop()
}

/**
 * Keeps replay parsing ordered while yielding between chunks.
 *
 * xterm's write callback means that parsing finished, not that the browser had
 * a chance to paint. A mobile browser can therefore receive every 64 KiB
 * frame and process them in one long task, leaving the terminal blank until
 * the tail arrives. A frame boundary between replay writes lets the first
 * rows paint without changing the byte order or interleaving live output.
 */
export class TerminalReplay {
  private queue: Job[] = []
  private active = false
  private activeReplay = false
  private yieldHandle: number | null = null
  private resetBeforeReplay = false
  private disposed = false
  private generation = 0
  /**
   * A resumed gap being collected, and what arrived live behind it, while
   * the screen from before stays up. Null when not holding.
   */
  private held: { gap: Uint8Array[]; after: Job[] } | null = null
  /** The last bytes handed to xterm: what a held gap continues from. */
  private written: Uint8Array = new Uint8Array(0)

  constructor(
    private readonly term: ReplayTerminal,
    private readonly schedule: Schedule = defaultSchedule,
    private readonly cancel: Cancel = defaultCancel,
    private readonly onReplayDone?: () => void,
    /**
     * Bytes of snapshot xterm has finished parsing, reported per chunk.
     *
     * This is what the load bar measures. Counting bytes as they *arrived*
     * put 68% on the bar the moment the network was done, and then held it
     * there for the part that actually took the time: on a fast link the
     * parse is most of the wait, and it had four percent of the bar.
     */
    private readonly onReplayParsed?: (bytes: number) => void,
  ) {}

  /**
   * Whether the snapshot is still being put on screen.
   *
   * Queued chunks count as well as the one being parsed. In the frame between
   * two of them nothing is parsing, but the terminal is still showing a screen
   * from minutes ago, and input sent then answers something that is not there.
   */
  get replaying(): boolean {
    return this.held !== null || this.activeReplay || this.queue.some((job) => job.replay)
  }

  enqueue(data: Uint8Array, replay: boolean): void {
    if (this.held) {
      if (replay) this.held.gap.push(data)
      else this.held.after.push({ data, replay, generation: this.generation })
      return
    }
    this.queue.push({ data, replay, generation: this.generation })
    this.drain()
  }

  /**
   * Collect the resumed gap instead of parsing it as it comes.
   *
   * A terminal switched back to after a minute away is handed the minute it
   * missed, and parsed chunk by chunk that minute is played back on the
   * screen somebody is looking at: an agent like agy, which redraws its
   * whole prompt area on every tick, scrolls from wherever it was to the
   * bottom in a blur, and on a slow link the blur is seconds long. Held,
   * the old screen stays still until the gap is all here and then changes
   * once (release).
   */
  hold(): void {
    if (!this.held) this.held = { gap: [], after: [] }
  }

  /** Parse what hold collected as one update, then what came after it. */
  release(): void {
    const held = this.held
    if (!held) return
    this.held = null
    if (held.gap.length > 0) {
      let counts = 0
      for (const c of held.gap) counts += c.byteLength
      const last = this.queue.length > 0 ? this.queue[this.queue.length - 1].data : this.written
      // One write, not slices a frame apart: xterm holds its paint inside
      // the update, but a frame between two writes lets the viewport's
      // scroll handler redraw the rows, and resume-check read three top
      // lines on the way back instead of one. The parse is one task; see
      // build-log for what it costs.
      this.queue.push({ data: asOneUpdate(held.gap, last.subarray(Math.max(0, last.length - 64))), replay: true, generation: this.generation, counts })
    }
    this.queue.push(...held.after)
    this.drain()
  }

  /** Drop queued output after a reconnect and reset before the next snapshot. */
  restart(): void {
    // The chunk xterm is parsing right now still finishes, and still calls
    // back. It belongs to the snapshot being thrown away, so its bytes must
    // not be counted toward the one that replaces it.
    this.generation++
    this.queue = []
    this.held = null
    this.written = new Uint8Array(0)
    this.resetBeforeReplay = true
    // A yield still pending would hold the new snapshot back a frame, behind
    // bytes that were just thrown away.
    if (this.yieldHandle !== null) {
      this.cancel(this.yieldHandle)
      this.yieldHandle = null
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.yieldHandle !== null) this.cancel(this.yieldHandle)
  }

  private drain(): void {
    if (this.disposed || this.active || this.yieldHandle !== null) return
    const job = this.queue.shift()
    if (!job) return

    this.active = true
    this.activeReplay = job.replay
    if (job.replay && this.resetBeforeReplay) {
      this.resetBeforeReplay = false
      this.term.reset()
    }
    this.written = job.data.subarray(Math.max(0, job.data.length - 64))
    this.term.write(job.data, () => {
      // The callback can arrive after dispose(), and nothing may be scheduled
      // against a terminal that no longer exists.
      if (this.disposed) return
      this.active = false
      this.activeReplay = false
      if (job.replay && job.generation === this.generation) this.onReplayParsed?.(job.counts ?? job.data.byteLength)
      if (job.replay && !this.queue.some((queued) => queued.replay)) {
        this.onReplayDone?.()
      }
      if (this.queue.length === 0) return

      // Only replay chunks need a paint boundary. Live output should stay
      // responsive once the snapshot has been consumed.
      if (job.replay && this.queue[0].replay) {
        this.yieldHandle = this.schedule(() => {
          this.yieldHandle = null
          this.drain()
        })
      } else {
        this.drain()
      }
    })
  }
}
