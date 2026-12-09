import { afterEach, describe, expect, it, vi } from 'vitest'

import { PanelSocket } from './socket'
import { encodeData, FRAME_REPLAY } from './wire'
import type { ClientMessage, ServerMessage } from './wire'

/**
 * The frame the client used to drop on the floor.
 *
 * `handleControl`'s switch had no case for `error` and no default, so all six
 * senders were discarded: you type into a terminal, the write fails
 * server-side, the server says so, and nothing reaches the screen — which is
 * indistinguishable from a network problem. `TestMessageTypesMatchTheClient`
 * compares the server's sends against the *declared union*, which `error` was
 * in, so it passed the whole time. Nothing pinned the union against the switch.
 *
 * The switch is now exhaustive with a `never` default, so that half is the
 * compiler's job — adding a member to `ServerMessage['t']` without a case stops
 * the build, which was measured by adding one. What the compiler cannot say is
 * whether the case actually delivers anything, which is this.
 *
 * Two liberties, both deliberate. The stub is `window.addEventListener` and
 * nothing else: this file's vitest config keeps anything that needs a browser
 * in render-check, "because a jsdom approximation of those would pass while the
 * real thing was broken", and that is the right rule for the terminal and for
 * WebAuthn. Dispatching a decoded frame to a set of listeners is not a browser
 * behaviour. And `handleControl` is reached through a cast rather than through
 * a fake WebSocket, because faking the socket would mean faking `location`,
 * `sessionStorage` and the whole open/close lifecycle to test a switch.
 */
function newSocket(): PanelSocket {
  ;(globalThis as unknown as { window: { addEventListener: () => void } }).window = {
    addEventListener: () => {},
  }
  return new PanelSocket()
}

function deliver(sock: PanelSocket, msg: ServerMessage) {
  ;(sock as unknown as { handleControl(m: ServerMessage): void }).handleControl(msg)
}

describe('error frames', () => {
  it('reaches the listener with the message and the session it belongs to', () => {
    const sock = newSocket()
    const seen: Array<[string, string]> = []
    sock.onError((sessionId, message) => seen.push([sessionId, message]))

    deliver(sock, { t: 'error', sessionId: 's1', message: 'write failed: broken pipe' })

    expect(seen).toEqual([['s1', 'write failed: broken pipe']])
  })

  it('never delivers an empty message, because the banner would render blank', () => {
    const sock = newSocket()
    let message = 'unset'
    sock.onError((_sessionId, m) => {
      message = m
    })

    // Message is optional on the wire; a frame without one must still say
    // something rather than painting an empty red bar.
    deliver(sock, { t: 'error' })

    expect(message).not.toBe('')
    expect(message).not.toBe('unset')
  })

  it('stops delivering once unsubscribed', () => {
    const sock = newSocket()
    let calls = 0
    const off = sock.onError(() => {
      calls++
    })
    deliver(sock, { t: 'error', message: 'one' })
    off()
    deliver(sock, { t: 'error', message: 'two' })

    expect(calls).toBe(1)
  })
})

/**
 * A terminal kept mounted off-screen, as the server hears about it.
 *
 * The server decides who drives a session's grid from who is looking at it, so
 * a hidden terminal has to say so, and has to go on saying so across every
 * subscribe that follows: one that arrives without the flag is taken for a
 * viewer arriving, and claims the grid.
 */
describe('hidden terminals', () => {
  const handlers = { onData: () => {}, onSize: () => {} }

  /** A socket that is open and records what it sends. */
  function openSocket() {
    const sock = newSocket()
    ;(sock as unknown as { dark: () => boolean }).dark = () => false
    const sent: ClientMessage[] = []
    ;(sock as unknown as { ws: unknown }).ws = {
      readyState: WebSocket.OPEN,
      send: (s: string) => sent.push(JSON.parse(s) as ClientMessage),
    }
    return { sock, sent }
  }

  it('says once that a terminal went off-screen and once that it came back', () => {
    const { sock, sent } = openSocket()
    sock.subscribe('s1', 80, 24, handlers)
    sock.setHidden('s1', false)
    sock.setHidden('s1', true)
    sock.setHidden('s1', true)
    sock.setHidden('s1', false)

    expect(sent.filter((m) => m.t === 'visibility')).toEqual([
      { t: 'visibility', sessionId: 's1', hidden: true },
      { t: 'visibility', sessionId: 's1', hidden: false },
    ])
  })

  it('subscribes hidden when the terminal is mounted off-screen', () => {
    const { sock, sent } = openSocket()
    sock.subscribe('s1', 80, 24, handlers, true)

    expect(sent).toEqual([expect.objectContaining({ t: 'subscribe', sessionId: 's1', hidden: true })])

    // And it is remembered, not only sent: the next subscribe for this stream
    // comes from the socket, which knows nothing else about the terminal.
    sent.length = 0
    deliver(sock, { t: 'dropped', sessionId: 's1' })
    expect(sent).toEqual([expect.objectContaining({ t: 'subscribe', sessionId: 's1', hidden: true })])
  })

  it('resubscribes hidden after being cut off for falling behind', () => {
    const { sock, sent } = openSocket()
    sock.subscribe('s1', 80, 24, handlers)
    sock.setHidden('s1', true)
    sent.length = 0

    deliver(sock, { t: 'dropped', sessionId: 's1' })

    expect(sent).toEqual([expect.objectContaining({ t: 'subscribe', sessionId: 's1', hidden: true })])
  })

  it('resubscribes hidden after a reconnect', () => {
    const sock = newSocket()
    ;(sock as unknown as { dark: () => boolean }).dark = () => false
    const g = globalThis as unknown as Record<string, unknown>
    const realWebSocket = g.WebSocket
    const sent: ClientMessage[] = []
    class FakeWebSocket {
      static OPEN = 1
      readyState = 1
      onopen: (() => void) | null = null
      send(s: string) {
        sent.push(JSON.parse(s) as ClientMessage)
      }
      close() {}
    }
    g.WebSocket = FakeWebSocket
    g.location = { protocol: 'http:', host: 'panel.test' }
    Object.assign(g.window as object, { setInterval: () => 0, clearInterval: () => {} })
    try {
      // Before the socket opens: neither of these reaches the wire, and the
      // subscribe the open sends is the only thing that can carry the flag.
      sock.subscribe('s1', 80, 24, handlers)
      sock.setHidden('s1', true)
      sock.connect()
      ;(sock as unknown as { ws: FakeWebSocket }).ws.onopen?.()

      expect(sent.filter((m) => m.t === 'subscribe')).toEqual([
        expect.objectContaining({ sessionId: 's1', hidden: true }),
      ])
    } finally {
      g.WebSocket = realWebSocket
      delete g.location
    }
  })

  it('subscribes the visible terminal before hidden ones on reconnect', () => {
    const sock = newSocket()
    ;(sock as unknown as { dark: () => boolean }).dark = () => false
    const g = globalThis as unknown as Record<string, unknown>
    const realWebSocket = g.WebSocket
    const sent: ClientMessage[] = []
    class FakeWebSocket {
      static OPEN = 1
      readyState = 1
      onopen: (() => void) | null = null
      send(s: string) {
        sent.push(JSON.parse(s) as ClientMessage)
      }
      close() {}
    }
    g.WebSocket = FakeWebSocket
    g.location = { protocol: 'http:', host: 'panel.test' }
    Object.assign(g.window as object, { setInterval: () => 0, clearInterval: () => {} })
    try {
      sock.subscribe('older-hidden-1', 80, 24, handlers, true)
      sock.subscribe('older-hidden-2', 80, 24, handlers, true)
      sock.subscribe('active-visible', 80, 24, handlers, false)
      sent.length = 0
      sock.connect()
      ;(sock as unknown as { ws: FakeWebSocket }).ws.onopen?.()

      expect(sent.filter((m) => m.t === 'subscribe').map((m) => [m.sessionId, m.hidden])).toEqual([
        ['active-visible', false],
        ['older-hidden-1', true],
        ['older-hidden-2', true],
      ])
    } finally {
      g.WebSocket = realWebSocket
      delete g.location
    }
  })
})

describe('replay metadata', () => {
  it('delivers the exact replay size before binary frames are parsed', () => {
    const { sock } = (() => {
      const sock = newSocket()
      ;(sock as unknown as { dark: () => boolean }).dark = () => false
      ;(sock as unknown as { ws: unknown }).ws = {
        readyState: WebSocket.OPEN,
        send: () => {},
      }
      return { sock }
    })()
    const seen: Array<{ replayBytes: number; replayChunks: number }> = []
    sock.subscribe('s1', 80, 24, {
      onData: () => {},
      onSize: () => {},
      onSubscribed: (info) => seen.push(info),
    })

    deliver(sock, {
      t: 'subscribed',
      sessionId: 's1',
      ref: 7,
      replayBytes: 123456,
      replayChunks: 2,
    })

    expect(seen).toEqual([{ replayBytes: 123456, replayChunks: 2, resumed: false }])
  })
})

/**
 * Resuming instead of replaying.
 *
 * A reconnect used to resubscribe every mounted terminal from nothing: the
 * server sent its whole ring, and the terminal cleared itself and parsed it
 * again, for the sake of the few seconds of output it had missed.
 */
describe('resuming a stream', () => {
  function openSocket() {
    const sock = newSocket()
    ;(sock as unknown as { dark: () => boolean }).dark = () => false
    const sent: ClientMessage[] = []
    ;(sock as unknown as { ws: unknown }).ws = {
      readyState: WebSocket.OPEN,
      send: (s: string) => sent.push(JSON.parse(s) as ClientMessage),
    }
    return { sock, sent }
  }

  function frame(ref: number, bytes: number, replay: boolean): ArrayBuffer {
    const f = encodeData(ref, new Uint8Array(bytes))
    if (replay) f[0] = FRAME_REPLAY
    return f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer
  }

  function receive(sock: PanelSocket, buf: ArrayBuffer) {
    ;(sock as unknown as { handleFrame(b: ArrayBuffer): void }).handleFrame(buf)
  }

  it('asks to resume from the offset after every byte it received, replay and live', () => {
    const { sock, sent } = openSocket()
    const resets: number[] = []
    sock.subscribe('s1', 80, 24, { onData: () => {}, onSize: () => {}, onReset: () => resets.push(1) })
    deliver(sock, { t: 'subscribed', sessionId: 's1', ref: 1, replayBytes: 300, replayStream: 'abc', replayOffset: 1000 })
    receive(sock, frame(1, 200, true))
    receive(sock, frame(1, 100, true))
    receive(sock, frame(1, 42, false))
    sent.length = 0

    deliver(sock, { t: 'dropped', sessionId: 's1' })

    expect(sent).toEqual([expect.objectContaining({ t: 'subscribe', sessionId: 's1', stream: 'abc', since: 1342 })])
  })

  it('keeps the terminal when the server resumes, and clears it when it does not', () => {
    const { sock } = openSocket()
    let resets = 0
    const seen: boolean[] = []
    sock.subscribe('s1', 80, 24, {
      onData: () => {},
      onSize: () => {},
      onReset: () => resets++,
      onSubscribed: (info) => seen.push(info.resumed),
    })
    deliver(sock, { t: 'subscribed', sessionId: 's1', ref: 1, replayStream: 'abc', replayOffset: 0 })
    deliver(sock, { t: 'subscribed', sessionId: 's1', ref: 2, replayStream: 'abc', replayOffset: 0, resumed: true })
    expect(resets).toBe(0)

    deliver(sock, { t: 'subscribed', sessionId: 's1', ref: 3, replayStream: 'abc', replayOffset: 0 })
    expect(resets).toBe(1)
    expect(seen).toEqual([false, true, false])
  })

  it('does not believe a resume for a stream it was not counting', () => {
    const { sock } = openSocket()
    let resets = 0
    sock.subscribe('s1', 80, 24, { onData: () => {}, onSize: () => {}, onReset: () => resets++ })
    deliver(sock, { t: 'subscribed', sessionId: 's1', ref: 1, replayStream: 'abc', replayOffset: 0 })
    deliver(sock, { t: 'subscribed', sessionId: 's1', ref: 2, replayStream: 'xyz', replayOffset: 0, resumed: true })
    expect(resets).toBe(1)
  })

  it('sends no resume point before it has one', () => {
    const { sock, sent } = openSocket()
    sock.subscribe('s1', 80, 24, { onData: () => {}, onSize: () => {} })
    expect(sent[0]).not.toHaveProperty('since')
    expect(sent[0]).not.toHaveProperty('stream')
  })
})

/**
 * A session killed under a watching browser and then restored from its row.
 *
 * The server ends the old stream with `exit`; the restore creates a new tmux
 * session under the same id and pushes a state in which the row is running
 * again. The terminal is still mounted and nothing else will ask for the
 * session, so the client has to. Measured before this existed: the terminal
 * kept the old stream's last frame, "[exited]", typing reached nothing, and a
 * reload was the only way out.
 */
describe('a session that comes back', () => {
  const handlers = { onData: () => {}, onSize: () => {} }

  function openSocket() {
    const sock = newSocket()
    ;(sock as unknown as { dark: () => boolean }).dark = () => false
    const sent: ClientMessage[] = []
    ;(sock as unknown as { ws: unknown }).ws = {
      readyState: WebSocket.OPEN,
      send: (s: string) => sent.push(JSON.parse(s) as ClientMessage),
    }
    return { sock, sent }
  }

  const state = (exited: boolean) =>
    ({ t: 'state', projects: [], sessions: [{ id: 's1', exited }], live: [] }) as unknown as ServerMessage

  it('subscribes again, from the start, once the state shows it running', () => {
    const { sock, sent } = openSocket()
    sock.subscribe('s1', 80, 24, handlers)
    deliver(sock, { t: 'subscribed', sessionId: 's1', ref: 1, replayStream: 'a', replayOffset: 10 })
    deliver(sock, { t: 'exit', sessionId: 's1', ref: 1 })
    sent.length = 0

    // Still gone: the restore dialog has not been pressed yet.
    deliver(sock, state(true))
    expect(sent).toEqual([])

    deliver(sock, state(false))
    expect(sent).toEqual([expect.objectContaining({ t: 'subscribe', sessionId: 's1' })])
    // From the start: the new attachment is a new stream, and a resume point
    // from the old one would be believed by nothing.
    expect(sent[0]).not.toHaveProperty('stream')
    expect(sent[0]).not.toHaveProperty('since')

    // Once. The next state push describes the same running session, and the
    // stream is no longer one that ended.
    deliver(sock, state(false))
    expect(sent).toHaveLength(1)
  })

  it('leaves a stream that never ended alone', () => {
    const { sock, sent } = openSocket()
    sock.subscribe('s1', 80, 24, handlers)
    deliver(sock, { t: 'subscribed', sessionId: 's1', ref: 1 })
    sent.length = 0
    deliver(sock, state(false))
    expect(sent).toEqual([])
  })

  it('resets the terminal on the confirmation that follows', () => {
    const { sock } = openSocket()
    let resets = 0
    sock.subscribe('s1', 80, 24, { ...handlers, onReset: () => resets++ })
    deliver(sock, { t: 'subscribed', sessionId: 's1', ref: 1 })
    deliver(sock, { t: 'exit', sessionId: 's1', ref: 1 })
    deliver(sock, state(false))
    deliver(sock, { t: 'subscribed', sessionId: 's1', ref: 2 })
    expect(resets).toBe(1)
  })
})

/**
 * Whether a write left.
 *
 * The compose box cleared itself after every send whether or not anything was
 * sent, and `write` returned nothing it could have looked at: typed offline,
 * sent, gone, and no pane had it after the reconnect. The box now keeps the
 * text on false, so false has to mean "nothing went" and true "it went".
 */
describe('writes say whether they were sent', () => {
  const handlers = { onData: () => {}, onSize: () => {} }

  function subscribed(readyState: number) {
    const sock = newSocket()
    ;(sock as unknown as { dark: () => boolean }).dark = () => false
    const frames: unknown[] = []
    ;(sock as unknown as { ws: unknown }).ws = { readyState, send: (f: unknown) => frames.push(f) }
    sock.subscribe('s1', 80, 24, handlers)
    deliver(sock, { t: 'subscribed', sessionId: 's1', ref: 7 })
    frames.length = 0
    return { sock, frames }
  }

  it('reports true and sends when the socket is open', () => {
    const { sock, frames } = subscribed(WebSocket.OPEN)
    expect(sock.pasteText('s1', 'echo hi', true)).toBe(true)
    expect(sock.writeText('s1', 'x')).toBe(true)
    expect(frames).toHaveLength(2)
  })

  it('reports false and sends nothing while the socket is not open', () => {
    for (const state of [WebSocket.CONNECTING, WebSocket.CLOSING, WebSocket.CLOSED]) {
      const { sock, frames } = subscribed(state)
      expect(sock.pasteText('s1', 'echo hi', true)).toBe(false)
      expect(sock.writeText('s1', 'x')).toBe(false)
      expect(frames).toHaveLength(0)
    }
  })

  it('reports false for a session it holds no stream for', () => {
    const { sock } = subscribed(WebSocket.OPEN)
    expect(sock.pasteText('nobody', 'echo hi')).toBe(false)
  })
})

/**
 * Closed, then opened again.
 *
 * StrictMode runs an effect, its cleanup and the effect again in development,
 * and App keeps one socket in a useMemo: connect, close, connect. `closed` was
 * never reset, so the second connect returned at once and under `npm run dev`
 * the panel never connected at all.
 */
describe('a socket opened again after close', () => {
  class FakeWS {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    static made: FakeWS[] = []
    readyState = 0
    binaryType = ''
    onopen: (() => void) | null = null
    onclose: (() => void) | null = null
    onmessage: ((ev: { data: unknown }) => void) | null = null
    onerror: (() => void) | null = null
    constructor(public url: string) {
      FakeWS.made.push(this)
    }
    send() {}
    close() {
      this.readyState = 3
    }
  }

  function fresh() {
    FakeWS.made = []
    vi.stubGlobal('WebSocket', FakeWS)
    vi.stubGlobal('location', { protocol: 'http:', host: 'panel.test' })
    vi.stubGlobal('sessionStorage', { getItem: () => 'c1', setItem: () => {} })
    const listeners: string[] = []
    vi.stubGlobal('window', {
      addEventListener: (t: string) => listeners.push(`+${t}`),
      removeEventListener: (t: string) => listeners.push(`-${t}`),
      setInterval: () => 0,
      clearInterval: () => {},
    })
    return { sock: new PanelSocket(), listeners }
  }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('connects again', () => {
    const { sock } = fresh()
    sock.connect()
    sock.close()
    sock.connect()
    expect(FakeWS.made).toHaveLength(2)
    expect(sock.status).toBe('connecting')
  })

  it('listens for the network again', () => {
    const { sock, listeners } = fresh()
    sock.connect()
    sock.close()
    sock.connect()
    expect(listeners.filter((l) => l === '+online')).toHaveLength(2)
  })

  it('does not let the socket it closed take over the new one', () => {
    const { sock } = fresh()
    sock.connect()
    const first = FakeWS.made[0]
    sock.close()
    sock.connect()
    const second = FakeWS.made[1]
    second.readyState = 1
    second.onopen?.()
    expect(sock.status).toBe('open')
    // The first one's close arrives late.
    first.onclose?.()
    expect(sock.status).toBe('open')
  })
})

/**
 * An `exit` for a subscription this viewer already replaced does not end the
 * new one. The server can send the old stream's exit after an unsubscribe,
 * and a remount resubscribes the same session at once; matched by session id
 * alone, that exit marked a live session ended.
 */
describe('a stale end of stream', () => {
  function openSocket() {
    const sock = newSocket()
    ;(sock as unknown as { dark: () => boolean }).dark = () => false
    const sent: ClientMessage[] = []
    ;(sock as unknown as { ws: unknown }).ws = {
      readyState: WebSocket.OPEN,
      send: (s: string) => sent.push(JSON.parse(s) as ClientMessage),
    }
    return { sock, sent }
  }

  it('is ignored when its ref is not the stream that is open now', () => {
    const { sock } = openSocket()
    let exits = 0
    const handlers = { onData: () => {}, onSize: () => {}, onExit: () => exits++ }
    sock.subscribe('s1', 80, 24, handlers)
    deliver(sock, { t: 'subscribed', sessionId: 's1', ref: 1, replayStream: 'a', replayOffset: 0 })
    sock.unsubscribe('s1')
    sock.subscribe('s1', 80, 24, handlers)

    deliver(sock, { t: 'exit', sessionId: 's1', ref: 1 }) // before the new one is confirmed
    deliver(sock, { t: 'subscribed', sessionId: 's1', ref: 2, replayStream: 'a', replayOffset: 0 })
    deliver(sock, { t: 'exit', sessionId: 's1', ref: 1 }) // and after
    expect(exits).toBe(0)

    deliver(sock, { t: 'exit', sessionId: 's1', ref: 2 })
    expect(exits).toBe(1)
  })

  it('does not resubscribe on a drop of a stream already replaced', () => {
    const { sock, sent } = openSocket()
    const handlers = { onData: () => {}, onSize: () => {} }
    sock.subscribe('s1', 80, 24, handlers)
    deliver(sock, { t: 'subscribed', sessionId: 's1', ref: 2, replayStream: 'a', replayOffset: 0 })
    sent.length = 0
    deliver(sock, { t: 'dropped', sessionId: 's1', ref: 1 })
    expect(sent).toEqual([])
  })
})

describe('liveness recovery without CLOSING deadlock or background false kills', () => {
  class HangingCloseWS {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    static made: HangingCloseWS[] = []
    readyState = 0
    binaryType = ''
    sent: ClientMessage[] = []
    onopen: (() => void) | null = null
    onclose: (() => void) | null = null
    onmessage: ((ev: { data: unknown }) => void) | null = null
    onerror: (() => void) | null = null
    constructor(public url: string) {
      HangingCloseWS.made.push(this)
    }
    send(s: string) {
      this.sent.push(JSON.parse(s) as ClientMessage)
    }
    close() {
      // Simulates a half-open TCP socket sitting in CLOSING for ~60 s without firing onclose.
      this.readyState = HangingCloseWS.CLOSING
    }
  }

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function setupClock() {
    vi.useFakeTimers()
    HangingCloseWS.made = []
    const winHandlers = new Map<string, (ev?: unknown) => void>()
    const docHandlers = new Map<string, () => void>()
    const doc = {
      hidden: false,
      addEventListener: (t: string, fn: () => void) => docHandlers.set(t, fn),
      removeEventListener: (t: string) => docHandlers.delete(t),
    }
    vi.stubGlobal('WebSocket', HangingCloseWS)
    vi.stubGlobal('location', { protocol: 'http:', host: 'panel.test' })
    vi.stubGlobal('sessionStorage', { getItem: () => 'c1', setItem: () => {} })
    vi.stubGlobal('document', doc)
    vi.stubGlobal('window', {
      addEventListener: (t: string, fn: (ev?: unknown) => void) => winHandlers.set(t, fn),
      removeEventListener: (t: string) => winHandlers.delete(t),
      setInterval: (fn: () => void, ms: number) => setInterval(fn, ms) as unknown as number,
      clearInterval: (id: number) => clearInterval(id),
    })
    const sock = new PanelSocket()
    ;(sock as unknown as { dark: () => boolean }).dark = () => false
    return {
      sock,
      doc,
      fireWindow: (name: string) => winHandlers.get(name)?.(),
      fireVisibility: (hidden: boolean) => {
        doc.hidden = hidden
        docHandlers.get('visibilitychange')?.()
      },
    }
  }

  it('reconnects immediately on online even if the old socket hangs in CLOSING', () => {
    const { sock, fireWindow } = setupClock()
    sock.connect()
    const first = HangingCloseWS.made[0]
    first.readyState = HangingCloseWS.OPEN
    first.onopen?.()
    expect(sock.status).toBe('open')

    fireWindow('offline')
    expect(first.readyState).toBe(HangingCloseWS.CLOSING)
    expect(sock.status).toBe('closed')

    // Old socket never fires onclose; online must still open a fresh socket at once.
    fireWindow('online')
    expect(HangingCloseWS.made).toHaveLength(2)
    expect(sock.status).toBe('connecting')
    sock.close()
  })

  it('does not kill a healthy socket after a 60s background timer throttle when pong arrives', () => {
    const { sock } = setupClock()
    sock.connect()
    const first = HangingCloseWS.made[0]
    first.readyState = HangingCloseWS.OPEN
    first.onopen?.()

    // Simulate Chrome throttling: clock jumps 65 s, then the interval ticks.
    vi.setSystemTime(Date.now() + 65_000)
    ;(sock as unknown as { probe(ms: number): void }).probe(10_000)
    expect(first.sent).toContainEqual({ t: 'ping' })
    expect(HangingCloseWS.made).toHaveLength(1)

    // Pong arrives within the deadline -> socket stays open.
    first.onmessage?.({ data: JSON.stringify({ t: 'pong' }) })
    vi.advanceTimersByTime(15_000)
    expect(HangingCloseWS.made).toHaveLength(1)
    expect(sock.status).toBe('open')
    sock.close()
  })

  it('replaces a half-open socket when ping gets no answer within timeout', () => {
    const { sock } = setupClock()
    sock.connect()
    const first = HangingCloseWS.made[0]
    first.readyState = HangingCloseWS.OPEN
    first.onopen?.()

    // 25 s interval sends ping; 10 s later with no response it detaches and reconnects immediately.
    vi.advanceTimersByTime(25_000)
    expect(first.sent).toContainEqual({ t: 'ping' })
    expect(HangingCloseWS.made).toHaveLength(1)

    // The deadline, then the one yield it takes before judging. See probe.
    vi.advanceTimersByTime(10_000)
    vi.advanceTimersByTime(1)
    expect(first.readyState).toBe(HangingCloseWS.CLOSING)
    expect(HangingCloseWS.made).toHaveLength(2)
    expect(sock.status).toBe('connecting')
    sock.close()
  })

  it('reads a pong already waiting behind a busy thread before judging the socket', () => {
    const { sock } = setupClock()
    sock.connect()
    const first = HangingCloseWS.made[0]
    first.readyState = HangingCloseWS.OPEN
    first.onopen?.()

    // A millisecond after the open, so the open is not mistaken for an answer.
    vi.advanceTimersByTime(1)
    ;(sock as unknown as { probe(ms: number): void }).probe(10_000)
    // The deadline runs; the pong is queued behind it, as a busy thread
    // delivers them, and is read in the yield.
    vi.advanceTimersByTime(10_000)
    expect(HangingCloseWS.made).toHaveLength(1)
    first.onmessage?.({ data: JSON.stringify({ t: 'pong' }) })
    vi.advanceTimersByTime(20_000)
    expect(HangingCloseWS.made).toHaveLength(1)
    expect(sock.status).toBe('open')
    sock.close()
  })

  it('probes on subscribe ACK timeout and delivers stream errors to onError', () => {
    const { sock } = setupClock()
    sock.connect()
    const first = HangingCloseWS.made[0]
    first.readyState = HangingCloseWS.OPEN
    first.onopen?.()

    const errors: string[] = []
    sock.subscribe('s1', 80, 24, {
      onData: () => {},
      onSize: () => {},
      onError: (m) => errors.push(m),
    })

    // No subscribed confirmation for 5 s -> probes with a 5 s timeout -> replaces dead socket.
    vi.advanceTimersByTime(5_000)
    expect(first.sent).toContainEqual({ t: 'ping' })
    vi.advanceTimersByTime(5_000)
    vi.advanceTimersByTime(1)
    expect(HangingCloseWS.made).toHaveLength(2)

    // On the new socket, a stream error reaches onError and cancels the ACK timer.
    const second = HangingCloseWS.made[1]
    second.readyState = HangingCloseWS.OPEN
    second.onopen?.()
    second.onmessage?.({
      data: JSON.stringify({ t: 'error', sessionId: 's1', message: 'subscribe: gone' }),
    })
    expect(errors).toEqual(['subscribe: gone'])
    sock.close()
  })

  it('probes immediately on foreground wake after an idle gap', () => {
    const { sock, fireVisibility } = setupClock()
    sock.connect()
    const first = HangingCloseWS.made[0]
    first.readyState = HangingCloseWS.OPEN
    first.onopen?.()

    fireVisibility(true)
    vi.setSystemTime(Date.now() + 40_000)
    first.sent.length = 0
    fireVisibility(false)
    expect(first.sent).toContainEqual({ t: 'ping' })
    sock.close()
  })
})

describe('background browser tabs', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function setup(initialHidden = false) {
    const winHandlers = new Map<string, (ev?: unknown) => void>()
    const docHandlers = new Map<string, () => void>()
    const doc = {
      hidden: initialHidden,
      addEventListener: (t: string, fn: () => void) => docHandlers.set(t, fn),
      removeEventListener: (t: string) => docHandlers.delete(t),
    }
    vi.stubGlobal('document', doc)
    vi.stubGlobal('window', {
      addEventListener: (t: string, fn: (ev?: unknown) => void) => winHandlers.set(t, fn),
      removeEventListener: (t: string) => winHandlers.delete(t),
      setInterval: () => 0,
      clearInterval: () => {},
    })
    const sock = new PanelSocket()
    ;(sock as unknown as { dark: () => boolean }).dark = () => false
    const sent: ClientMessage[] = []
    let closedWith: number | undefined
    ;(sock as unknown as { ws: unknown }).ws = {
      readyState: WebSocket.OPEN,
      send: (s: string) => sent.push(JSON.parse(s) as ClientMessage),
      close: (code?: number) => {
        closedWith = code
      },
    }
    return {
      sock,
      sent,
      doc,
      fireVisibility: (hidden: boolean) => {
        doc.hidden = hidden
        docHandlers.get('visibilitychange')?.()
      },
      firePageHide: (persisted: boolean) => {
        winHandlers.get('pagehide')?.({ persisted })
      },
      closedWith: () => closedWith,
    }
  }

  it('marks subscribes as background when the tab is already hidden', () => {
    const { sock, sent } = setup(true)
    sock.subscribe('s1', 107, 32, { onData: () => {}, onSize: () => {} }, false)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ t: 'subscribe', sessionId: 's1', hidden: false, background: true })
  })

  it('sends visibility updates for visible streams when tab visibility flips', () => {
    const { sock, sent, fireVisibility } = setup(false)
    const handlers = { onData: () => {}, onSize: () => {} }
    sock.subscribe('visible', 107, 32, handlers, false)
    sock.subscribe('offscreen', 107, 32, handlers, true)
    sent.length = 0

    fireVisibility(true)
    expect(sent).toEqual([{ t: 'visibility', sessionId: 'visible', hidden: false, background: true }])

    sent.length = 0
    fireVisibility(false)
    expect(sent).toEqual([{ t: 'visibility', sessionId: 'visible', hidden: false }])
  })

  it('closes cleanly on non-persisted pagehide and stays open for BFCache', () => {
    const a = setup(false)
    a.sock.subscribe('s1', 80, 24, { onData: () => {}, onSize: () => {} }, false)
    a.sent.length = 0
    a.firePageHide(false)
    expect(a.sent).toEqual([{ t: 'visibility', sessionId: 's1', hidden: false, background: true }])
    expect(a.closedWith()).toBe(1000)

    const b = setup(false)
    b.sock.subscribe('s1', 80, 24, { onData: () => {}, onSize: () => {} }, false)
    b.sent.length = 0
    b.firePageHide(true)
    expect(b.sent).toEqual([{ t: 'visibility', sessionId: 's1', hidden: false, background: true }])
    expect(b.closedWith()).toBeUndefined()
  })
})

describe('overlapping subscribers and stale refs', () => {
  function openSocket() {
    const sock = newSocket()
    ;(sock as unknown as { dark: () => boolean }).dark = () => false
    const sent: ClientMessage[] = []
    ;(sock as unknown as { ws: unknown }).ws = {
      readyState: WebSocket.OPEN,
      send: (s: string) => sent.push(JSON.parse(s) as ClientMessage),
    }
    return { sock, sent }
  }

  function receive(sock: PanelSocket, ref: number, text: string) {
    const f = encodeData(ref, new TextEncoder().encode(text))
    const buf = f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer
    ;(sock as unknown as { handleFrame(b: ArrayBuffer): void }).handleFrame(buf)
  }

  it('keeps Component 2 subscribed when Component 1 unmounts late and invokes its unsubscribe closure', () => {
    const { sock, sent } = openSocket()
    const seen1: string[] = []
    const seen2: string[] = []
    const dec = new TextDecoder()

    const unsub1 = sock.subscribe('S', 80, 24, {
      onData: (b) => seen1.push(dec.decode(b)),
      onSize: () => {},
    })
    deliver(sock, { t: 'subscribed', sessionId: 'S', ref: 10 })
    receive(sock, 10, 'one')
    expect(seen1).toEqual(['one'])

    // Component 2 mounts and subscribes to S before Component 1 unmounts.
    const unsub2 = sock.subscribe('S', 100, 30, {
      onData: (b) => seen2.push(dec.decode(b)),
      onSize: () => {},
    })
    deliver(sock, { t: 'subscribed', sessionId: 'S', ref: 11 })
    sent.length = 0

    // Component 1's delayed cleanup runs; it must not tear down Component 2.
    unsub1()
    expect(sent.filter((m) => m.t === 'unsubscribe')).toEqual([])

    // Old ref 10 was deleted when Component 2 replaced Component 1; ref 11 still delivers.
    receive(sock, 10, 'stale')
    receive(sock, 11, 'two')
    expect(seen1).toEqual(['one'])
    expect(seen2).toEqual(['two'])

    // Component 2's own cleanup still unsubscribes cleanly.
    unsub2()
    expect(sent.filter((m) => m.t === 'unsubscribe')).toEqual([{ t: 'unsubscribe', sessionId: 'S' }])
  })

  it('evicts old refs from byRef when a stream is re-confirmed under a new ref', () => {
    const { sock } = openSocket()
    const seen: string[] = []
    const dec = new TextDecoder()
    sock.subscribe('s1', 80, 24, {
      onData: (b) => seen.push(dec.decode(b)),
      onSize: () => {},
    })
    deliver(sock, { t: 'subscribed', sessionId: 's1', ref: 1 })
    deliver(sock, { t: 'subscribed', sessionId: 's1', ref: 2 })

    receive(sock, 1, 'old-ref')
    receive(sock, 2, 'new-ref')
    expect(seen).toEqual(['new-ref'])
  })
})
