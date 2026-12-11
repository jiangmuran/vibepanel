import type { Level } from '../store'

/**
 * Everything the guest page says to the panel, and the one interface the
 * page is written against. The real one is fetch and a WebSocket on the
 * seat routes (internal/httpapi/collab.go); the harness has a recorded one,
 * so the page that is screenshotted is the page that ships.
 */

export interface ProposalView {
  id: string
  text: string
  state: 'pending' | 'sent' | 'rejected'
  createdAt: number
}

export interface SeatStatus {
  seat: string
  level: Level
  session: string
  state: string
  exited: boolean
  ownerHere: boolean
  onlyOnline: boolean
  expiresAt: number
  proposals: ProposalView[]
  /** The agent in the pane, for drawing a drive seat's typing ahead;
   *  absent for any other seat or program. */
  echo?: string
  /** From hello only: one more screen would be refused. */
  full?: boolean
}

export interface InviteInfo {
  session: string
  level: Level
  hasCode: boolean
  expiresAt: number
}

/**
 * Why a seat is over, as the server says it, or as the page learns it.
 * `ended` is the session going (its seats go with it); `gone` is a link or a
 * seat this browser does not hold.
 */
export type Ended = 'revoked' | 'expired' | 'ended' | 'gone'

/** `full`: the seat has the screen open in as many tabs as it may. */
export type Link = 'connecting' | 'open' | 'closed' | 'full'

/**
 * Where a request for the grid stands. `asked` waits for the owner; `on`
 * means the session is sized to this window; the rest are how it ended or
 * why it did not start: the owner said no, took it back, or is not there.
 */
export type Takeover = 'none' | 'asked' | 'on' | 'denied' | 'taken' | 'away'

/** Why typing was dropped: the owner is away, too much too fast, or the
 *  seat no longer types. */
export type Refusal = 'away' | 'slow' | 'level'

export interface ScreenHandlers {
  onStatus: (s: SeatStatus) => void
  onReset: (cols: number, rows: number) => void
  /** controlling: the grid is this guest's, by the owner's leave. */
  onSize: (cols: number, rows: number, controlling: boolean) => void
  onData: (b: Uint8Array) => void
  onEnded: (why: Ended) => void
  onLink: (l: Link) => void
  onTakeover: (s: Takeover) => void
  onRefused: (why: Refusal) => void
}

/**
 * An open screen, and for a drive seat its keyboard. The server takes these
 * from a drive seat only and closes any other seat's socket on the first.
 */
export interface ScreenLink {
  close(): void
  /** Keys as the terminal produced them. False when they went nowhere:
   *  the socket is between connections. */
  type(data: string | Uint8Array): boolean
  /** This window in cells; the server applies it while the grid is ours. */
  size(cols: number, rows: number): void
  takeover(): void
  release(): void
  /** This page's light or dark, for the agent to draw for while the grid is
   *  ours. Drive seats only, like everything else sent here. */
  scheme(dark: boolean): void
}

/** A refusal with the server's machine-readable reason. */
const TAKEOVER = new Set(['none', 'asked', 'on', 'denied', 'taken', 'away'])

export class GuestError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    /** Seconds the server asked for before the next try (Retry-After). */
    readonly retryAfter = 0,
  ) {
    super(message)
  }
}

export interface GuestTransport {
  /** Where the page is: an invite to look at, a seat to open, or nothing. */
  boot(): { invite: string } | { seat: string } | null
  invite(token: string): Promise<InviteInfo>
  claim(token: string, code: string): Promise<string>
  hello(seat: string): Promise<SeatStatus>
  screen(seat: string, h: ScreenHandlers): ScreenLink
  key(seat: string, key: string): Promise<void>
  propose(seat: string, text: string): Promise<void>
  send(seat: string, text: string): Promise<void>
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
      cache: 'no-store',
    })
  } catch {
    throw new GuestError('network', 'network', 0)
  }
  if (!res.ok) {
    let code = ''
    let message = String(res.status)
    try {
      const b = (await res.json()) as { error?: string; code?: string }
      code = b.code ?? ''
      message = b.error ?? message
    } catch {
      /* not JSON: a proxy's page */
    }
    if (res.status === 401) code = 'gone'
    const wait = Number(res.headers.get('Retry-After') ?? 0)
    throw new GuestError(message, code || String(res.status), res.status, Number.isFinite(wait) ? wait : 0)
  }
  if (res.status === 204) {
    await res.arrayBuffer()
    return undefined as T
  }
  return (await res.json()) as T
}

const root = '/api/c/v1'
const seatPath = (seat: string) => `${root}/${encodeURIComponent(seat)}`

export const realTransport: GuestTransport = {
  boot() {
    // The invite rides in the fragment, which no request carries. Taken out
    // of the address bar at once: it is a credential until claimed, and an
    // address bar is what screenshots, history and "copy link" read.
    const token = location.hash.replace(/^#/, '')
    if (token) {
      history.replaceState(null, '', '/c/')
      return { invite: token }
    }
    const m = /^\/c\/([A-Za-z0-9_-]+)\/?$/.exec(location.pathname)
    return m ? { seat: m[1] } : null
  },
  invite: (token) => call<InviteInfo>('POST', `${root}/invite`, { invite: token }),
  claim: (token, code) =>
    call<{ seat: string }>('POST', `${root}/claim`, { invite: token, code }).then((r) => {
      history.replaceState(null, '', `/c/${r.seat}`)
      return r.seat
    }),
  hello: (seat) => call<SeatStatus>('GET', `${seatPath(seat)}/`),
  key: (seat, key) => call<void>('POST', `${seatPath(seat)}/keys`, { key }),
  propose: (seat, text) => call<void>('POST', `${seatPath(seat)}/proposals`, { text }),
  send: (seat, text) => call<void>('POST', `${seatPath(seat)}/send`, { text }),
  screen(seat, h) {
    let ws: WebSocket | null = null
    let stopped = false
    let ended = false
    let wait = 500
    let timer = 0
    // Said again on every connection: a new socket is a new viewer, and
    // the server knows nothing of the last one's window.
    let lastSize: { cols: number; rows: number } | null = null
    const encoder = new TextEncoder()
    const sendText = (v: object) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(v))
    }
    const open = () => {
      if (stopped) return
      h.onLink('connecting')
      const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${seatPath(seat)}/screen`
      const sock = new WebSocket(url)
      sock.binaryType = 'arraybuffer'
      ws = sock
      sock.onopen = () => {
        wait = 500
        h.onLink('open')
        if (lastSize) sendText({ t: 'size', ...lastSize })
      }
      sock.onmessage = (ev) => {
        if (typeof ev.data !== 'string') {
          h.onData(new Uint8Array(ev.data as ArrayBuffer))
          return
        }
        let m: { t?: string; cols?: number; rows?: number; why?: string; state?: string; controlling?: boolean }
        try {
          m = JSON.parse(ev.data) as typeof m
        } catch {
          return
        }
        if (m.t === 'status') h.onStatus(m as unknown as SeatStatus)
        else if (m.t === 'reset') h.onReset(m.cols ?? 80, m.rows ?? 24)
        else if (m.t === 'size') h.onSize(m.cols ?? 80, m.rows ?? 24, m.controlling === true)
        else if (m.t === 'takeover') h.onTakeover(TAKEOVER.has(m.state ?? '') ? (m.state as Takeover) : 'none')
        else if (m.t === 'refused') h.onRefused(m.why === 'away' || m.why === 'slow' ? m.why : 'level')
        else if (m.t === 'ended') {
          ended = true
          h.onEnded(m.why === 'revoked' || m.why === 'expired' || m.why === 'ended' ? m.why : 'gone')
        }
      }
      sock.onclose = () => {
        if (ws !== sock) return
        ws = null
        if (stopped || ended) return
        h.onLink('closed')
        // Whatever this socket had asked for or held went with it.
        h.onTakeover('none')
        // The socket can close without saying why: a network change, a
        // panel restart, the seat open in too many tabs, or the seat ending
        // while nothing was open to tell. Asking hello is how those are told
        // apart; a refused handshake says nothing a browser can read.
        const again = () => {
          if (stopped || ended) return
          timer = window.setTimeout(open, wait)
          wait = Math.min(wait * 2, 10_000)
        }
        call<SeatStatus>('GET', `${seatPath(seat)}/`)
          .then((st) => {
            if (stopped || ended) return
            if (st.full) {
              h.onLink('full')
              wait = 10_000
            }
            again()
          })
          .catch((err: unknown) => {
            if (stopped || ended) return
            if (err instanceof GuestError && err.code === 'gone') {
              ended = true
              h.onEnded('gone')
              return
            }
            again()
          })
      }
    }
    // Back on the network: try now rather than at the end of a backoff that
    // was sized for a network that was not there.
    const online = () => {
      if (ws || stopped || ended) return
      clearTimeout(timer)
      wait = 500
      open()
    }
    window.addEventListener('online', online)
    open()
    return {
      close() {
        stopped = true
        clearTimeout(timer)
        window.removeEventListener('online', online)
        ws?.close()
      },
      type(data) {
        if (ws?.readyState !== WebSocket.OPEN) return false
        ws.send(typeof data === 'string' ? encoder.encode(data) : data)
        return true
      },
      size(cols, rows) {
        lastSize = { cols, rows }
        sendText({ t: 'size', cols, rows })
      },
      takeover: () => sendText({ t: 'takeover' }),
      release: () => sendText({ t: 'release' }),
      scheme: (dark) => sendText({ t: 'scheme', dark }),
    }
  },
}
