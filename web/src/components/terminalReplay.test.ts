import { afterEach, describe, expect, it, vi } from 'vitest'

import { TerminalReplay, asOneUpdate, type ReplayTerminal } from './terminalReplay'

class FakeTerminal implements ReplayTerminal {
  writes: Uint8Array[] = []
  callbacks: Array<() => void> = []
  resets = 0

  write(data: Uint8Array, callback: () => void): void {
    this.writes.push(data)
    this.callbacks.push(callback)
  }

  reset(): void {
    this.resets++
  }

  finish(): void {
    this.callbacks.shift()?.()
  }
}

/**
 * requestAnimationFrame, run by hand.
 *
 * Cancelling really removes the callback. The first version of this ignored
 * cancel, so a frame that should never have run ran anyway, and neither of the
 * two cancels in TerminalReplay could be seen to do anything: both could be
 * deleted with every test still green.
 */
function frames() {
  let next = 1
  const pending = new Map<number, () => void>()
  return {
    schedule: (callback: () => void) => {
      const id = next++
      pending.set(id, callback)
      return id
    },
    cancel: (id: number) => {
      pending.delete(id)
    },
    flush: () => {
      const first = pending.entries().next()
      if (first.done) return
      const [id, callback] = first.value
      pending.delete(id)
      callback()
    },
    pending: () => pending.size,
  }
}

function setup() {
  const term = new FakeTerminal()
  const clock = frames()
  const done: Array<() => void> = []
  const queue = new TerminalReplay(term, clock.schedule, clock.cancel, () => done.push(() => {}))
  return { term, clock, queue, done }
}

const bytes = (n: number) => new Uint8Array([n])

describe('TerminalReplay', () => {
  it('paints replay chunks one frame apart and keeps live bytes ordered', () => {
    const { term, clock, queue, done } = setup()

    queue.enqueue(bytes(1), true)
    queue.enqueue(bytes(2), true)
    queue.enqueue(bytes(3), false)
    expect([...term.writes[0]]).toEqual([1])
    expect(queue.replaying).toBe(true)

    term.finish()
    expect(term.writes).toHaveLength(1)
    // Between two chunks nothing is parsing, and the snapshot is not over.
    expect(queue.replaying).toBe(true)
    clock.flush()
    expect([...term.writes[1]]).toEqual([2])
    term.finish()
    expect([...term.writes[2]]).toEqual([3])
    term.finish()
    expect(queue.replaying).toBe(false)
    expect(done).toHaveLength(1)
  })

  it('resets once before the next replay and drops queued old bytes', () => {
    const { term, clock, queue } = setup()

    queue.enqueue(bytes(1), true)
    queue.enqueue(bytes(2), true)
    queue.restart()
    queue.enqueue(bytes(3), true)
    queue.enqueue(bytes(4), true)
    expect([...term.writes[0]]).toEqual([1])
    term.finish()
    clock.flush()
    expect(term.resets).toBe(1)
    expect([...term.writes[1]]).toEqual([3])

    // Once per snapshot, not once per chunk: a reset before the second chunk
    // would wipe the first one off the screen.
    term.finish()
    clock.flush()
    expect([...term.writes[2]]).toEqual([4])
    expect(term.resets).toBe(1)
  })

  it('starts a new snapshot at once when the restart lands between two frames', () => {
    const { term, clock, queue } = setup()

    queue.enqueue(bytes(1), true)
    queue.enqueue(bytes(2), true)
    term.finish()
    expect(clock.pending()).toBe(1)

    queue.restart()
    queue.enqueue(bytes(3), true)
    expect(term.writes.map((w) => [...w])).toEqual([[1], [3]])
    expect(term.resets).toBe(1)
    expect(clock.pending()).toBe(0)
  })

  it('leaves nothing scheduled when disposed between two frames', () => {
    const { term, clock, queue } = setup()

    queue.enqueue(bytes(1), true)
    queue.enqueue(bytes(2), true)
    term.finish()
    queue.dispose()
    expect(clock.pending()).toBe(0)
    expect(term.writes).toHaveLength(1)
  })

  it('schedules nothing from a parse that finishes after disposal', () => {
    const { term, clock, queue } = setup()

    queue.enqueue(bytes(1), true)
    queue.enqueue(bytes(2), true)
    queue.dispose()
    term.finish()
    expect(clock.pending()).toBe(0)
    expect(term.writes).toHaveLength(1)
  })

  it('writes nothing that arrives after disposal', () => {
    const { term, queue } = setup()

    queue.dispose()
    queue.enqueue(bytes(1), false)
    queue.enqueue(bytes(2), true)
    expect(term.writes).toHaveLength(0)
  })
})

describe('parsed-byte reporting', () => {
  function counting() {
    const term = new FakeTerminal()
    const clock = frames()
    const parsed: number[] = []
    const queue = new TerminalReplay(term, clock.schedule, clock.cancel, undefined, (n) => parsed.push(n))
    return { term, clock, queue, parsed }
  }

  it('reports each snapshot chunk once xterm has parsed it, not when it arrives', () => {
    const { term, clock, queue, parsed } = counting()
    queue.enqueue(new Uint8Array(10), true)
    queue.enqueue(new Uint8Array(20), true)
    expect(parsed).toEqual([])
    term.finish()
    expect(parsed).toEqual([10])
    clock.flush()
    term.finish()
    expect(parsed).toEqual([10, 20])
  })

  it('does not count live output', () => {
    const { term, queue, parsed } = counting()
    queue.enqueue(new Uint8Array(5), false)
    term.finish()
    expect(parsed).toEqual([])
  })

  it('does not credit the next snapshot with a chunk from the one a restart discarded', () => {
    const { term, queue, parsed } = counting()
    queue.enqueue(new Uint8Array(64), true)
    queue.restart()
    term.finish()
    expect(parsed).toEqual([])
    queue.enqueue(new Uint8Array(7), true)
    term.finish()
    expect(parsed).toEqual([7])
  })
})

describe('background-tab frame backstop', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('keeps draining replay chunks when requestAnimationFrame is paused', () => {
    vi.useFakeTimers()
    // Simulate a backgrounded tab where rAF never calls back.
    vi.stubGlobal('requestAnimationFrame', () => 999)
    vi.stubGlobal('cancelAnimationFrame', () => {})

    const term = new FakeTerminal()
    const done: number[] = []
    const queue = new TerminalReplay(term, undefined, undefined, () => done.push(1))

    queue.enqueue(bytes(1), true)
    queue.enqueue(bytes(2), true)
    term.finish()
    expect(term.writes).toHaveLength(1)

    vi.advanceTimersByTime(100)
    expect(term.writes).toHaveLength(2)
    term.finish()
    expect(queue.replaying).toBe(false)
    expect(done).toEqual([1])
  })
})

const enc = (s: string) => new TextEncoder().encode(s)
const dec = (b: Uint8Array) => new TextDecoder().decode(b)

describe('a resumed gap held until it has all arrived', () => {
  // Switching back to a terminal that missed a minute of agy played that
  // minute back on screen, chunk by chunk: the screen scrolled from where it
  // was to the bottom in a blur, and for seconds on a slow link.
  it('writes nothing while holding, then the whole gap as one write', () => {
    const { term, queue } = setup()
    queue.hold()
    queue.enqueue(enc('one'), true)
    queue.enqueue(enc('two'), true)
    expect(term.writes).toHaveLength(0)
    expect(queue.replaying).toBe(true)
    queue.release()
    expect(term.writes).toHaveLength(1)
    expect(dec(term.writes[0])).toBe('\x1b[?2026honetwo\x1b[?2026l')
  })

  it('keeps live output behind the gap it arrived after', () => {
    const { term, queue } = setup()
    queue.hold()
    queue.enqueue(enc('gap'), true)
    queue.enqueue(enc('live'), false)
    expect(term.writes).toHaveLength(0)
    queue.release()
    term.finish()
    expect(term.writes.map(dec)).toEqual(['\x1b[?2026hgap\x1b[?2026l', 'live'])
  })

  it('counts the gap by the bytes that arrived, not the bytes written', () => {
    const term = new FakeTerminal()
    const clock = frames()
    const parsed: number[] = []
    const queue = new TerminalReplay(term, clock.schedule, clock.cancel, undefined, (n) => parsed.push(n))
    queue.hold()
    queue.enqueue(enc('abc'), true)
    queue.enqueue(enc('de'), true)
    queue.release()
    term.finish()
    expect(parsed).toEqual([5])
  })

  it('starts the update where what it wrote before was cut off', () => {
    const { term, queue } = setup()
    queue.enqueue(enc('x\x1b[3'), false)
    term.finish()
    queue.hold()
    queue.enqueue(enc('8;5;1mB'), true)
    queue.release()
    expect(dec(term.writes[1])).toBe('8;5;1m\x1b[?2026hB\x1b[?2026l')
  })

  it('drops what it held on a reconnect', () => {
    const { term, queue } = setup()
    queue.hold()
    queue.enqueue(enc('stale'), true)
    queue.restart()
    expect(queue.replaying).toBe(false)
    queue.enqueue(enc('fresh'), true)
    expect(term.writes.map(dec)).toEqual(['fresh'])
  })
})

describe('asOneUpdate', () => {
  // tmux wraps each redraw in its own pair; the first `l` inside the gap
  // would let xterm paint the rest one redraw at a time.
  it('takes out the synchronized-update pairs inside and puts one round the whole', () => {
    const got = dec(asOneUpdate([enc('\x1b[?2026hA\x1b[?2026l'), enc('\x1b[?2026hB\x1b[?2026l')]))
    expect(got).toBe('\x1b[?2026hAB\x1b[?2026l')
  })

  it('finds a pair split across two chunks', () => {
    const got = dec(asOneUpdate([enc('A\x1b[?20'), enc('26lB')]))
    expect(got).toBe('\x1b[?2026hAB\x1b[?2026l')
  })

  it('leaves every other sequence alone', () => {
    const body = '\x1b[?2004h\x1b[?25l\x1b[2J\x1b[?2026x'
    expect(dec(asOneUpdate([enc(body)]))).toBe('\x1b[?2026h' + body + '\x1b[?2026l')
  })

  // The gap begins and ends where a read of the pane did. A pair of ours
  // inside a sequence aborts it, and its other half prints as text.
  it('ends the update before a sequence the gap leaves unfinished', () => {
    const got = dec(asOneUpdate([enc('A\x1b[3')]))
    expect(got).toBe('\x1b[?2026hA\x1b[?2026l\x1b[3')
  })

  it('starts it after the bytes that finish what came before the gap', () => {
    const got = dec(asOneUpdate([enc('8;5;1mB')], enc('x\x1b[3')))
    expect(got).toBe('8;5;1m\x1b[?2026hB\x1b[?2026l')
  })

  it('does not split a character in two', () => {
    const bytes = new TextEncoder().encode('天地')
    const got = asOneUpdate([bytes.subarray(0, 4)], bytes.subarray(0, 0))
    // 天 whole, then the first byte of 地 outside the update, for the next
    // chunk to finish.
    expect(Array.from(got.subarray(got.length - 9))).toEqual([...new TextEncoder().encode('\x1b[?2026l'), bytes[3]])
    const head = asOneUpdate([bytes.subarray(2)], bytes.subarray(0, 2))
    expect(Array.from(head.subarray(0, 1))).toEqual([bytes[2]])
  })

  it('waits for a title to end, not for ever', () => {
    expect(dec(asOneUpdate([enc('name\x07C')], enc('\x1b]0;my ')))).toBe('name\x07\x1b[?2026hC\x1b[?2026l')
    const long = 'x'.repeat(5000)
    expect(dec(asOneUpdate([enc(long)], enc('\x1b]0;')))).toBe('\x1b[?2026h' + long + '\x1b[?2026l')
  })
})
