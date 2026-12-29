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
export function asOneUpdate(chunks: Uint8Array[]): Uint8Array {
  let total = 0
  for (const c of chunks) total += c.byteLength
  const all = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    all.set(c, at)
    at += c.byteLength
  }
  const out = new Uint8Array(total + SYNC_ON.length + SYNC_OFF.length)
  out.set(SYNC_ON, 0)
  let w = SYNC_ON.length
  const n = SYNC_ON.length // both sequences are eight bytes long
  for (let i = 0; i < all.length; ) {
    if (all[i] === ESC && i + n <= all.length && isSync(all, i)) {
      i += n
      continue
    }
    out[w++] = all[i++]
  }
  out.set(SYNC_OFF, w)
  return out.subarray(0, w + SYNC_OFF.length)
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
      this.queue.push({ data: asOneUpdate(held.gap), replay: true, generation: this.generation, counts })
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
