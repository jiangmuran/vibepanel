// Switching back to a session whose terminal is still in the page, after it
// printed while you were elsewhere: what is on the screen must go from what
// you left to what is there now in one step, not scroll through everything in
// between. 「像是 agy 这种非全屏 agent 每次点开都要以极快的速度从最上面闪到最
// 下面，如果网络比较差的话会直接卡死」.
//
// The gap a cached terminal missed is replayed into it. It used to be parsed
// chunk by chunk as the chunks arrived, so the page drew every intermediate
// screen: measured with agy's own bytes, six different top lines in the
// first second on a local link and eleven through a slow one, against one
// now. terminalReplay.ts holds the gap and writes it as one synchronized
// update (DEC 2026) once the last byte is in.
//
// The program here is an inline one, like agy, pi or Codex without the
// alternate screen: lines scroll, and a status bar is redrawn under them. It
// prints a burst when a file appears, which this check writes after it has
// switched away, so the burst is exactly the gap. Through a proxy that holds
// the link to 1.5 Mbit/s and 150 ms, and without one.
import { chromium } from 'playwright'
import { spawn, execFileSync } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertFreshBuild } from './lib/fresh.mjs'
import { answerSignIns } from './lib/signins.mjs'
import { slowProxy } from './lib/slowproxy.mjs'

const BIN = process.argv[2] ?? new URL('../../vibepanel', import.meta.url).pathname
assertFreshBuild(BIN, new URL('../../', import.meta.url).pathname)
const DATA = mkdtempSync(join(tmpdir(), 'vpresume-'))
const HOME_DIR = join(DATA, 'home')
const SHOTS = join(DATA, 'shots')
mkdirSync(HOME_DIR, { recursive: true })
mkdirSync(SHOTS, { recursive: true })
const SOCKET = `vpcheck-${process.pid}`
const PORT = await new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})
const BASE = `http://localhost:${PORT}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const findings = []
const note = (sev, area, msg) => {
  findings.push(`[${sev}] ${area}: ${msg}`)
  console.log(`[${sev}] ${area}: ${msg}`)
}
const pass = (area, msg) => console.log(`[ok]   ${area}: ${msg}`)
let browser
let proxy
let cookie = ''
let serverLog = ''
const server = spawn(BIN, ['serve'], {
  env: {
    ...process.env,
    HOME: HOME_DIR,
    VIBEPANEL_DATA_DIR: join(DATA, 'data'),
    VIBEPANEL_TMUX_SOCKET: SOCKET,
    VIBEPANEL_ADDR: `127.0.0.1:${PORT}`,
    VIBEPANEL_DOMAIN: 'localhost',
    VIBEPANEL_ISOLATION: 'off',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
server.stdout.on('data', (d) => { serverLog += d })
server.stderr.on('data', (d) => { serverLog += d })

async function cleanup() {
  try { await browser?.close() } catch { /* closed */ }
  proxy?.close()
  server.kill('SIGTERM')
  await sleep(400)
  try { execFileSync('tmux', ['-L', SOCKET, 'kill-server'], { stdio: 'ignore' }) } catch { /* gone */ }
  for (const dir of [join(DATA, 'data'), HOME_DIR]) rmSync(dir, { recursive: true, force: true })
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => void cleanup().finally(() => process.exit(130)))

async function authed(path, init = {}) {
  const res = await fetch(BASE + path, { ...init, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...init.headers } })
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${path}: ${res.status} ${await res.text()}`)
  return res
}

// The inline program: a numbered line per step, a status bar redrawn under
// them, a burst of 3000 when GO appears.
const GO = join(DATA, 'go')
const inline = `stty cols 100 rows 30 2>/dev/null
draw() { printf '\\033[2K\\r\\033[7m status: line %s \\033[0m' "$1"; }
n=0
while [ $n -lt 40 ]; do n=$((n+1)); printf '\\033[2K\\rbefore %04d the quick brown fox jumps over the lazy dog\\n' $n; done; draw $n
while :; do
  if [ -e '${GO}' ]; then
    tag=$(cat '${GO}'); rm -f '${GO}'; i=0
    while [ $i -lt 3000 ]; do i=$((i+1)); printf '\\033[2K\\r\\033[38;5;%dm%s %04d\\033[0m 天地玄黄 the quick brown fox jumps over the lazy dog\\n' $((i % 200 + 20)) "$tag" $i; draw "$tag $i"; done
  fi
  sleep 0.2
done`

try {
  let healthy = false
  for (let i = 0; i < 100 && !healthy; i++) {
    try { healthy = (await fetch(BASE + '/api/health')).ok } catch { /* starting */ }
    if (!healthy) await sleep(200)
  }
  if (!healthy) throw new Error(`server did not become healthy: ${serverLog}`)
  const token = serverLog.match(/one-time setup token:\s*\n\s*\n\s*(\S+)/)?.[1]
  if (!token) throw new Error(`no setup token: ${serverLog}`)
  const setup = await authed('/api/auth/setup', { method: 'POST', body: JSON.stringify({ token, username: 'resume-check', password: 'a sufficiently long test password' }) })
  cookie = setup.headers.getSetCookie().map((v) => v.split(';')[0]).join('; ')
  await authed('/api/settings/tour', { method: 'POST' })
  const project = await (await authed('/api/projects', { method: 'POST', body: JSON.stringify({ path: DATA, name: 'resume-check' }) })).json()
  const mk = async (command, title) => (await authed('/api/sessions', { method: 'POST', body: JSON.stringify({ projectId: project.id, command, title }) })).json()
  const agent = await mk(['sh', '-c', inline], 'inline agent')
  const other = await mk(['sh', '-c', 'echo elsewhere; exec sleep 600'], 'elsewhere')
  await sleep(1500)

  proxy = await slowProxy(PORT, { rate: 1.5e6 / 8, delay: 150 })
  browser = await chromium.launch({ headless: true })
  answerSignIns(browser)
  for (const [link, origin] of [['local', BASE], ['slow', `http://localhost:${proxy.port}`]]) {
    const where = `resume ${link}`
    const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 820 } })
    // Signed in through the link being measured, as a person on it would be.
    const login = await ctx.request.post(`${origin}/api/auth/login`, { data: { username: 'resume-check', password: 'a sufficiently long test password' }, headers: { Origin: origin } })
    if (!login.ok()) throw new Error(`login through ${link}: ${login.status()} ${await login.text()}`)
    const page = await ctx.newPage()
    page.on('pageerror', (e) => note('FAIL', where, String(e)))
    // The DOM renderer, so the rows can be read; what is measured is the
    // order of what was written into the terminal, which both renderers draw.
    await page.addInitScript(() => localStorage.setItem('vibepanel.renderer', 'dom'))
    await page.goto(origin, { waitUntil: 'networkidle' })
    const row = (s) => page.locator(`[data-testid="session-row"][data-session-id="${s.id}"]`)
    const rows = () =>
      page.evaluate((sid) => {
        const root = document.querySelector(`[data-main-session="${sid}"]`)
        if (!root) return null
        const all = [...root.querySelectorAll('.xterm-rows > div')].map((d) => d.textContent ?? '')
        return { first: all.find((r) => r.trim()) ?? '', last: [...all].reverse().find((r) => r.trim()) ?? '' }
      }, agent.id)
    await row(agent).click()
    await page.waitForFunction((sid) => !!document.querySelector(`[data-main-session="${sid}"] .xterm-rows`), agent.id, { timeout: 20000 })
    await sleep(link === 'slow' ? 3000 : 1200)
    const before = await rows()
    if (!before?.last.includes('status: line')) {
      note('FAIL', where, `the program had not drawn before switching away: ${JSON.stringify(before)}`)
      await ctx.close()
      continue
    }
    await row(other).click()
    await sleep(500)
    writeFileSync(GO, link)
    // The whole burst printed while away.
    let printed = false
    for (let i = 0; i < 120 && !printed; i++) {
      await sleep(250)
      const cap = execFileSync('tmux', ['-L', SOCKET, 'capture-pane', '-p', '-t', `=${agent.tmuxName ?? 'vp_' + agent.id}:`]).toString()
      printed = cap.includes(`status: line ${link} 3000`)
    }
    if (!printed) {
      note('FAIL', where, 'the program did not finish its burst in 30s; nothing was measured')
      await ctx.close()
      continue
    }
    const firsts = []
    const t0 = Date.now()
    await row(agent).click()
    let settled = null
    while (Date.now() - t0 < (link === 'slow' ? 12000 : 5000)) {
      const r = await rows()
      if (r && (firsts.length === 0 || firsts.at(-1) !== r.first)) firsts.push(r.first)
      if (r?.last.includes(`status: line ${link} 3000`) && settled === null) settled = Date.now() - t0
      await sleep(16)
    }
    await page.screenshot({ path: join(SHOTS, `${link}.png`) })
    const after = await rows()
    // From the screen that was left to the one that is there: two top lines
    // at most. More is the scroll this check exists for.
    const distinct = [...new Set(firsts)]
    if (distinct.length > 2) note('FAIL', where, `${distinct.length} different top lines on the way back: ${distinct.slice(0, 6).map((s) => JSON.stringify(s.trim().slice(0, 24))).join(' → ')}`)
    else pass(where, `${distinct.length} top line(s) on the way back`)
    if (!after?.last.includes(`status: line ${link} 3000`)) note('FAIL', where, `did not arrive at the program's screen: ${JSON.stringify(after)}`)
    else pass(where, `arrived at the program's screen in ${settled} ms`)
    // A sequence cut where the gap began or ended, with a byte of ours put
    // between its halves, prints its tail as text: "8;5;123m".
    const garbage = await page.evaluate((sid) => {
      const root = document.querySelector(`[data-main-session="${sid}"]`)
      const text = [...(root?.querySelectorAll('.xterm-rows > div') ?? [])].map((d) => d.textContent ?? '').join('\n')
      return /\d+;\d+;\d+m|\[\?2026|\uFFFD/.exec(text)?.[0] ?? ''
    }, agent.id)
    if (garbage) note('FAIL', where, `an escape sequence or a character came out as text: ${JSON.stringify(garbage)}`)
    if (!after?.first.includes(`${link} 29`)) note('FAIL', where, `the top of the screen is not what tmux has: ${JSON.stringify(after?.first)}`)
    await ctx.close()
  }
} catch (e) {
  note('FAIL', 'resume', e.stack ?? String(e))
} finally {
  await cleanup()
}
console.log(`screenshots: ${SHOTS}`)
const failed = findings.some((f) => f.startsWith('[FAIL]'))
console.log(`=== resume check: ${findings.filter((f) => f.startsWith('[FAIL]')).length} FAIL ===`)
process.exit(failed ? 1 : 0)
