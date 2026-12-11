import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import './styles.css'
import { GuestApp } from './components/collab/guest/GuestApp'
import type { GuestTransport, ProposalView, ScreenHandlers, ScreenLink, SeatStatus } from './components/collab/guest/transport'
import { GuestError } from './components/collab/guest/transport'
import type { Level } from './components/collab/store'

/**
 * The guest page with a recorded panel behind it: the same GuestApp that
 * /c/ serves, fed by a transport that answers from memory. What the
 * screenshots show is the page that ships, without a tmux to draw it.
 *
 * Rendered through `collab-harness.html`, which `vite build` does not take:
 *   ?role=view|keys|propose|drive  ?theme=light|dark  ?revoked=1  ?idle=1
 *   ?away=1  ?invite=1  ?code=1  ?exited=1  ?offline=1
 *   ?takeover=on|asked  (drive: already holding the grid, or waiting)
 *   ?deny=1             (drive: the owner says no to a takeover)
 */

const params = new URLSearchParams(location.search)
const LEVEL = (params.get('role') ?? 'keys') as Level
if (params.get('theme')) document.documentElement.dataset.theme = params.get('theme')!

// The owner's grid. The guest never resizes it.
const COLS = 96
const ROWS = 26

const e = String.fromCharCode(27)
const B = `${e}[1m`, D = `${e}[2m`, R = `${e}[0m`
const G = `${e}[32m`, Y = `${e}[33m`, C = `${e}[36m`, RED = `${e}[31m`
const SCREEN = [
  `${B}❯ isolate session memory in its own systemd scope and verify live reload${R}`,
  ``,
  `  ${G}●${R} Read ${C}internal/cgroup/scope.go${R} ${D}(318 lines)${R}`,
  `  ${G}●${R} Read ${C}internal/resources/budget.go${R} ${D}(246 lines)${R}`,
  `  ${G}●${R} Bash ${C}go test -race ./internal/cgroup/... ./internal/resources/...${R}`,
  `    ${D}ok  github.com/jiangmuran/vibepanel/internal/cgroup      0.084s${R}`,
  `    ${D}ok  github.com/jiangmuran/vibepanel/internal/resources   0.412s${R}`,
  ``,
  `  Sessions now spawn inside ${C}vibepanel-sessions.scope${R} rather than the panel's`,
  `  own unit cgroup, so a runaway build or test OOM never evicts the console.`,
  ``,
  `  ${D}── internal/resources/budget.go ───────────────────────────────────${R}`,
  `  ${RED}-  target := unitCgroupPath(selfPID)${R}`,
  `  ${G}+  target, err := cgroup.EnsureSessionsScope(ctx, cfg.ScopeName, cfg.MemoryMax)${R}`,
  `  ${G}+  if err != nil { return fmt.Errorf("sessions scope: %w", err) }${R}`,
  ``,
  `  ${Y}Apply MemoryHigh=20G and MemoryMax=24G to vibepanel-sessions.scope?${R}`,
  `  ${Y}❯ 1. Yes${R}`,
  `    2. Yes, and don't ask again this session`,
  `    3. No, tell Claude what to do differently`,
].join('\r\n')

let proposals: ProposalView[] = [
  { id: 'p1', text: '先别动 api 层，只改 cookie', state: 'sent', createdAt: 1 },
  { id: 'p2', text: '这个 None 是 nginx 改的吗？', state: 'rejected', createdAt: 2 },
]
let state = params.get('idle') ? 'working' : 'waiting'
let push: (s: SeatStatus) => void = () => {}

function status(): SeatStatus {
  return {
    seat: 'harness',
    level: LEVEL,
    session: 'fix-cookie-path',
    state,
    exited: !!params.get('exited'),
    ownerHere: !params.get('away'),
    onlyOnline: true,
    expiresAt: Math.floor(Date.now() / 1000) + 20 * 3600,
    proposals,
  }
}

const later = (ms: number) => new Promise((r) => setTimeout(r, ms))

const fake: GuestTransport = {
  boot: () => (params.get('revoked') ? { seat: 'revoked' } : params.get('invite') ? { invite: 'harness' } : { seat: 'harness' }),
  invite: async () => ({ session: 'fix-cookie-path', level: LEVEL, hasCode: !!params.get('code'), expiresAt: Math.floor(Date.now() / 1000) + 86400 }),
  claim: async (_token, code) => {
    await later(300)
    if (params.get('code') && code !== '123456') throw new GuestError('wrong code', 'code', 403)
    return 'harness'
  },
  hello: async (seat) => {
    if (seat === 'revoked') throw new GuestError('gone', 'gone', 401)
    return status()
  },
  screen(seat, h: ScreenHandlers): ScreenLink {
    const idle: ScreenLink = { close() {}, type: () => false, size() {}, takeover() {}, release() {}, scheme() {} }
    if (seat === 'revoked') return idle
    push = h.onStatus
    if (params.get('offline')) {
      h.onLink('closed')
      return idle
    }
    h.onLink('open')
    h.onReset(COLS, ROWS)
    h.onData(new TextEncoder().encode(SCREEN))
    h.onStatus(status())
    // The owner's side, played from here: a takeover is allowed a moment
    // after it is asked for, unless ?deny says no; the grid then follows
    // whatever this window says it is.
    let holding = false
    let mine = { cols: COLS, rows: ROWS }
    const grant = () => {
      holding = true
      h.onTakeover('on')
      h.onSize(mine.cols, mine.rows, true)
    }
    const initial = params.get('takeover')
    if (initial === 'on') setTimeout(grant, 50)
    if (initial === 'asked') setTimeout(() => h.onTakeover('asked'), 50)
    return {
      close() {},
      type(data) {
        // Echoed, as a shell at a prompt would.
        h.onData(typeof data === 'string' ? new TextEncoder().encode(data.replace(/\r/g, '\r\n')) : data)
        return true
      },
      size(cols, rows) {
        mine = { cols, rows }
        if (holding) h.onSize(cols, rows, true)
      },
      takeover() {
        h.onTakeover('asked')
        setTimeout(() => (params.get('deny') ? h.onTakeover('denied') : grant()), 1500)
      },
      release() {
        holding = false
        h.onTakeover('none')
        h.onSize(COLS, ROWS, false)
      },
      scheme() {},
    }
  },
  key: async (_seat, key) => {
    await later(120)
    if (key !== 'stop' && state !== 'waiting') throw new GuestError('busy', 'busy', 409)
    state = 'working'
    push(status())
  },
  propose: async (_seat, text) => {
    await later(200)
    const p: ProposalView = { id: `p${proposals.length + 1}`, text, state: 'pending', createdAt: Date.now() }
    proposals = [...proposals, p]
    push(status())
    // The owner answers after a while, so the row is seen to change.
    setTimeout(() => {
      proposals = proposals.map((x) => (x.id === p.id ? { ...x, state: 'sent' } : x))
      push(status())
    }, 2500)
  },
  send: async () => {
    await later(150)
    if (params.get('away')) throw new GuestError('away', 'away', 409)
  },
}

const root = document.getElementById('root')
if (!root) throw new Error('missing #root')
createRoot(root).render(
  <StrictMode>
    <GuestApp transport={fake} />
  </StrictMode>,
)
