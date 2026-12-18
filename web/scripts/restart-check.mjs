// Does the panel actually survive its own backend restarting?
//
// This is the central promise of the architecture — tmux owns the processes,
// the panel is a thin client that attaches to them — and until now nothing
// verified it end to end. stress-check.mjs drops the WebSocket, which is a
// much weaker test: the ring buffer is still in memory on the other side, so
// replay comes from the hot path and the cold path is never exercised.
//
// Here the server is killed outright. That deletes every ring buffer, so the
// only way content can come back is `capture-pane -S - -E -1`, and the only
// way login can survive is the database-backed session. Both are load-bearing
// and both are invisible until the day they break.
//
//   npm run build && (cd .. && go build -o vibepanel ./cmd/vibepanel)
//   npm run check:restart
import { chromium } from 'playwright'
import { rows as screenRows } from './lib/screen.mjs'
import { spawn, execSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assertFreshBuild } from './lib/fresh.mjs'
import { answerSignIns } from './lib/signins.mjs'
const BIN = process.argv[2] ?? new URL('../../vibepanel', import.meta.url).pathname
// Measuring a build that does not contain the change is the one failure that
// looks exactly like a pass. See lib/fresh.mjs.
assertFreshBuild(BIN, new URL('../../', import.meta.url).pathname)
const SHOTS = process.argv[3] ?? join(tmpdir(), 'vprestart-shots')
mkdirSync(SHOTS, { recursive: true })

// The port has to be reused across both runs, so it cannot be kernel-chosen
// per launch the way the other harnesses do it. Probe once and hold it.
const PORT = await new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})
const SOCKET = `vprestart-${process.pid}`
const DATA = mkdtempSync(join(tmpdir(), 'vprestart-'))
const FAKE_HOME = mkdtempSync(join(tmpdir(), 'vprestart-home-'))

const findings = []
const note = (sev, area, msg) => findings.push({ sev, area, msg })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let server = null
let serverLog = ''
// fileBlocks, when set, is an RLIMIT_FSIZE in 512-byte blocks, applied by a
// shell that then execs the binary.
//
// This is the only fault injection that reaches the path the stale banner
// exists for. chmod proves nothing -- permissions are checked at open and the
// database file is already open -- and user namespaces are not available here,
// so no tmpfs. A write that would extend a file past the limit fails, reads do
// not, and Go turns the resulting SIGXFSZ into a write error: close enough to a
// full disk to answer the question, applied to a restart so the database
// already exists.
// `bin` so the upgrade check can boot a different build against the same data
// directory and tmux socket, which is exactly what an upgrade is.
function boot(fileBlocks = 0, bin = BIN) {
  const p = fileBlocks
    ? spawn('/bin/sh', ['-c', `ulimit -f ${fileBlocks}; exec "$0" serve`, bin], {
      env: {
        ...process.env,
        HOME: FAKE_HOME,
        VIBEPANEL_DATA_DIR: DATA,
        VIBEPANEL_TMUX_SOCKET: SOCKET,
        VIBEPANEL_ADDR: `127.0.0.1:${PORT}`,
        VIBEPANEL_DOMAIN: 'localhost',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    : spawn(bin, ['serve'], {
      env: {
        ...process.env,
        HOME: FAKE_HOME,
        VIBEPANEL_DATA_DIR: DATA,
        VIBEPANEL_TMUX_SOCKET: SOCKET,
        VIBEPANEL_ADDR: `127.0.0.1:${PORT}`,
        VIBEPANEL_DOMAIN: 'localhost',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  p.stdout.on('data', (d) => (serverLog += d))
  p.stderr.on('data', (d) => (serverLog += d))
  server = p
  return p
}
async function stop() {
  if (!server) return
  const dead = new Promise((r) => server.once('exit', r))
  server.kill('SIGTERM')
  const exited = await Promise.race([dead.then(() => true), sleep(8000).then(() => false)])
  if (!exited) {
    note('FAIL', 'shutdown', 'the server ignored SIGTERM for 8s; a systemd restart would be a SIGKILL')
    server.kill('SIGKILL')
    await sleep(500)
  }
  server = null
}
async function health(timeoutMs = 20000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    try { if ((await fetch(BASE + '/api/health')).ok) return true } catch { /* not up */ }
    await sleep(150)
  }
  return false
}

let browser
let cleanedUp = false
async function cleanup() {
  if (cleanedUp) return
  cleanedUp = true
  try { await browser?.close() } catch { /* already gone */ }
  await stop()
  try { execSync(`tmux -L ${SOCKET} kill-server`, { stdio: 'ignore' }) } catch { /* none */ }
  try { rmSync(join('/tmp', `tmux-${process.getuid()}`, SOCKET), { force: true }) } catch { /* best effort */ }
  for (const dir of [DATA, FAKE_HOME]) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => void cleanup().finally(() => process.exit(130)))
}

const BASE = `http://localhost:${PORT}`
let cookie = ''
// Fetch carrying the session cookie, for seeding through the API.
//
// 404 and 405 throw rather than being returned, because a check that asks for
// a route the server does not have gets a perfectly ordinary Response and goes
// on to draw conclusions from its body. That happened: a probe polled
// `GET /api/sessions`, which exists only for POST, with `.catch(() => [])` on
// the parse — so every refusal became an empty list, an empty list contained
// no session, and "no session" was the success condition. It reported a
// healthy result in three milliseconds and would have done so against a server
// that was switched off.
//
// 405 as well as 404, and that is not a detail: chi answers a known path with
// an unregistered method with 405, so the first version of this guard checked
// only for 404 and did not catch the exact bug it was written for. Injecting
// the bogus call and watching the run stay green is the only reason that was
// noticed.
//
// Nothing here expects either. If something ever does, it can call fetch.
const authed = async (path, init = {}) => {
  const res = await fetch(BASE + path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(init.headers ?? {}),
    },
  })
  if (res.status === 404 || res.status === 405) {
    throw new Error(
      `${init.method ?? 'GET'} ${path} -> ${res.status}; this server has no such ` +
      'route and method, so whatever this check concluded from the answer was meaningless',
    )
  }
  // 400 is the same failure wearing a different number, and it took longer to
  // find. `decode` calls DisallowUnknownFields, so a request naming a field the
  // server has renamed is refused outright -- and these scripts read the
  // response only when they want a value out of it, so the refusal went
  // nowhere. `parentSessionId` became `scratch` and three scripts kept sending
  // the old name for weeks: the sessions were never created, the fixtures were
  // not the state being checked, and everything downstream of them passed
  // against nothing. Only scale-check noticed, and only because it counted the
  // tabs it had asked for. Nothing here sends a bad body on purpose.
  if (res.status === 400) {
    throw new Error(
      `${init.method ?? 'GET'} ${path} -> 400 ${await res.text()}; the server refused ` +
      'this request, so the state this was building does not exist and nothing ' +
      'measured after it means anything',
    )
  }
  return res
}

const screen = async (page, opts) => (await screenRows(page, opts)).join('\n')
/** Every pane the panel's tmux server is running, as "session:pid". */
const panes = () => {
  try {
    return execSync(`tmux -L ${SOCKET} list-panes -a -F '#{session_name}:#{pane_pid}'`,
      { encoding: 'utf8' }).trim().split('\n').filter(Boolean).sort()
  } catch {
    return []
  }
}
const waitFor = async (page, needle, timeoutMs = 25000) => {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if ((await screen(page)).includes(needle)) return true
    await sleep(300)
  }
  return false
}

try {
  boot()
  if (!await health()) throw new Error(`server never came up:\n${serverLog}`)

  const token = /one-time setup token:\s*\n\s*\n\s*(\S+)/.exec(serverLog)?.[1]
  if (!token) throw new Error(`no setup token:\n${serverLog}`)
  const PASSWORD = 'a sufficiently long password'
  const setupRes = await authed('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify({ token, username: 'restart', password: PASSWORD }),
  })
  cookie = (setupRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ')
  // The first-run tour would sit over everything this check clicks. See the
  // note in render-check.mjs; dismissed through the API for the same reason.
  await authed('/api/settings/tour', { method: 'POST' })


  const proj = await (await authed('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ path: DATA, name: 'restart' }),
  })).json()
  await authed('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ projectId: proj.id, command: ['bash', '--norc', '--noprofile', '-i'],
      title: 'survivor', cols: 100, rows: 30 }),
  })

  // An agent that rang and is waiting for an answer.
  //
  // The evidence for "waiting" is a bell, which the detector keeps in memory.
  // A restart threw that away and the poller re-derived the session from what
  // is running — which for anything that is not a shell is "working". Measured
  // against the real binary before this was fixed: waiting before the restart,
  // working after it, with the question still on the pane's screen. Every
  // waiting session at once, on the operation this architecture exists to make
  // safe.
  const asking = await (await authed('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({
      projectId: proj.id, title: 'asking', cols: 100, rows: 30,
      command: ['python3', '-u', '-c',
        "import sys,time; sys.stdout.write('Do you want to proceed? (y/n)\\a'); sys.stdout.flush(); time.sleep(600)"],
    }),
  })).json()

  browser = await chromium.launch({ headless: true })

  answerSignIns(browser)
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } })
  const page = await ctx.newPage()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e)))

  await page.goto(BASE, { waitUntil: 'networkidle' })
  await page.locator('[data-testid="auth-username"]').fill('restart')
  await page.locator('[data-testid="auth-password"]').fill(PASSWORD)
  await page.locator('[data-testid="auth-submit"]').click()
  await page.waitForSelector('[data-testid="sidebar"]', { timeout: 15000 })
  await page.locator('[data-testid="session-row"]', { hasText: 'survivor' }).first().click()
  await sleep(2500)

  // Something to look for afterwards, and a background process whose pid has
  // to be the same one on the other side. Split so the echoed command line
  // cannot be mistaken for the output — a mistake this harness made once.
  const MARK = 'BEFORE' + '_THE_RESTART'
  const DEEP = 'DEEP' + '_HISTORY'
  await page.locator('[data-testid="main-terminal"]:visible .xterm-helper-textarea').fill('')

  // A hundred numbered lines first, so that after the restart there is
  // something *above* the visible screen to reach. The marker alone proves the
  // screen came back and can say nothing about scrollback, because it is on the
  // screen either way.
  //
  // Order matters, and getting it wrong looked like a product failure: with the
  // burst printed after the marker, the marker scrolled off the visible screen
  // and two checks that look for it reported that a restarted panel shows an
  // empty terminal.
  await page.keyboard.type(`i=1; while [ $i -le 100 ]; do echo ${DEEP.slice(0, 4)}"${DEEP.slice(4)}"_$i; i=$((i+1)); done\n`)
  if (!await waitFor(page, `${DEEP}_100`)) {
    throw new Error(`the history burst never finished before the restart:\n${await screen(page)}`)
  }
  await page.keyboard.type(`echo ${MARK.slice(0, 6)}"${MARK.slice(6)}"\n`)
  if (!await waitFor(page, MARK)) {
    throw new Error(`the marker never appeared before the restart:\n${await screen(page)}`)
  }

  const before = panes()
  if (before.length === 0) throw new Error('no panes running before the restart')

  // ── the restart ──────────────────────────────────────────────────────────
  await stop()
  await sleep(1000)

  const survived = panes()
  if (survived.length !== before.length || survived.join() !== before.join()) {
    note('FAIL', 'persistence',
      `killing the backend disturbed the processes it was only supposed to be watching: ` +
      `before=${JSON.stringify(before)} after=${JSON.stringify(survived)}`)
  }

  boot()
  if (!await health()) throw new Error(`server did not come back:\n${serverLog}`)
  {
    const stateOf = async () => {
      const rows = (await (await authed('/api/state')).json()).sessions ?? []
      return rows.find((x) => x.id === asking.id) ?? {}
    }

    // Waited for, not sampled once at a fixed six seconds.
    //
    // The panel re-attaches on its own timer, and re-attaching *is output*:
    // capture-pane replays the pane, the detector sees bytes, and 800 ms of
    // "something is printing" reads as `working` until it goes quiet. On an
    // idle machine that whole sequence is over before the first read -- traced
    // at 500 ms intervals for twenty seconds, it was `waiting/heuristic` from
    // 0.0s and never moved. Put this check beside seven others and the
    // re-attach lands later, so the one sample at six seconds fell inside the
    // window: it failed at -j4 and again at -j2, passed both times it ran
    // alone, and each of those is ten minutes to find out.
    //
    // So: wait for the answer to arrive, then check it stayed. Both halves
    // matter. Only waiting would pass on a state that flickered through
    // `waiting` on its way somewhere else, which is a real thing the detector
    // could do and is not what a person reading the sidebar would call
    // working.
    let now = {}
    for (let i = 0; i < 30; i++) {
      now = await stateOf()
      if (now.state === 'waiting') break
      await sleep(500)
    }
    const settled = now.state === 'waiting' ? await (async () => {
      await sleep(1500)
      return stateOf()
    })() : now
    if (settled.state !== 'waiting') {
      note('FAIL', 'persistence',
        `the session that rang the bell reads as ${JSON.stringify(settled.state)} after the restart, ` +
        `not waiting (it reached ${JSON.stringify(now.state)} first). Its question is still on ` +
        'screen and the panel has stopped saying so.')
    } else {
      note('PASS', 'persistence', `a waiting session is still waiting after the restart (from ${settled.stateSource})`)
    }
  }

  const afterBoot = panes()
  if (afterBoot.length !== before.length) {
    note('FAIL', 'persistence',
      `restarting changed the pane count — the server is spawning new sessions rather than ` +
      `re-attaching: before=${JSON.stringify(before)} after=${JSON.stringify(afterBoot)}`)
  }
  if (afterBoot.join() !== before.join()) {
    note('FAIL', 'persistence',
      `the pane pids changed across a restart, so the agents were restarted with them: ` +
      `before=${JSON.stringify(before)} after=${JSON.stringify(afterBoot)}`)
  }

  // ── the page that was left open ──────────────────────────────────────────
  // Nobody reloads before looking. A page open on a second monitor has to
  // heal by itself or the panel looks dead every time it is deployed.
  const healed = await waitFor(page, MARK, 30000)
  await page.screenshot({ path: join(SHOTS, 'after-restart-no-reload.png') })
  if (!healed) {
    note('FAIL', 'reconnect',
      `a page left open across a backend restart never recovered in 30s; ` +
      `screen is:\n${(await screen(page)).slice(0, 400)}`)
  } else {
    // Healing the display is not enough — it has to accept input again.
    const AFTER = 'AFTER' + '_THE_RESTART'
    await page.locator('[data-testid="main-terminal"]:visible .xterm-helper-textarea').click()
    await page.keyboard.type(`echo ${AFTER.slice(0, 5)}"${AFTER.slice(5)}"\n`)
    if (!await waitFor(page, AFTER)) {
      note('FAIL', 'reconnect',
        `a healed page renders but swallows input — the write path did not re-attach:\n` +
        `${(await screen(page)).slice(0, 400)}`)
    }
  }

  // ── a page opened after the restart ──────────────────────────────────────
  // The ring buffers died with the old process, so a fresh page is filled by
  // tmux repainting the screen when the panel re-attaches.
  //
  // This said "can only be filled by capture-pane" and called itself the path
  // that had never been covered. It was not covering it either: deleting the
  // capture-pane priming entirely left this check green, the rendered screen
  // byte-identical, and the probe measuring scrollback unchanged. The priming
  // was inert because tmux's attach opens with ESC[?1049h and everything after
  // it is drawn on the alternate screen, which has no scrollback — so the
  // history it fetched was covered a millisecond after it was written.
  //
  // What this check is worth is unchanged and real: a page opened after a
  // restart must show the session's screen without waiting for the session to
  // print something.
  //
  // And now the scrollback too. That paragraph used to end "what it does not
  // show, and cannot, is scrollback; that lives in tmux and is reached with
  // copy-mode" -- true when it was written, because tmux's attach began with
  // ESC[?1049h and everything after it drew on a buffer that has no scrollback.
  // `terminal-overrides ',*:smcup@:rmcup@'` removed that, and Attach primes the
  // ring from `capture-pane -S - -E -1`. Without the priming a person opening a
  // panel on an agent that has been working for an hour gets one screenful and
  // nothing above it, on every device.
  const fresh = await ctx.newPage()
  await fresh.goto(BASE, { waitUntil: 'networkidle' })
  if (await fresh.locator('[data-testid="auth-submit"]').isVisible().catch(() => false)) {
    note('FAIL', 'auth',
      'the login session did not survive a backend restart, so every restart logs everyone out')
    await fresh.locator('[data-testid="auth-username"]').fill('restart')
    await fresh.locator('[data-testid="auth-password"]').fill(PASSWORD)
    await fresh.locator('[data-testid="auth-submit"]').click()
  }
  await fresh.waitForSelector('[data-testid="sidebar"]', { timeout: 15000 })
  await fresh.locator('[data-testid="session-row"]', { hasText: 'survivor' }).first().click()
  const replayed = await waitFor(fresh, MARK, 25000)
  await fresh.screenshot({ path: join(SHOTS, 'after-restart-cold-replay.png') })
  if (!replayed) {
    note('FAIL', 'replay',
      `a page opened after the backend restarted shows an empty terminal — the cold ` +
      `capture-pane path did not restore the scrollback:\n${(await screen(fresh)).slice(0, 400)}`)
  }

  // The first line of the burst is a hundred lines above a thirty-row screen,
  // so reaching it means the history came back and not merely the screen.
  const deepBack = (await screen(fresh, { all: true })).includes(`${DEEP}_1`)
  if (!deepBack) {
    note('FAIL', 'replay',
      'the scrollback did not survive the restart: the top of the history is unreachable, ' +
      'so a session that has been running for an hour opens with one screenful and nothing above it')
  }

  // And once, not twice.
  //
  // Priming the ring from the pane's history leaves the cursor at the bottom,
  // and tmux's repaint then homes it and draws the visible screen over the same
  // cells. In the byte stream the boundary appears twice; in a terminal it must
  // appear once, and only a real one can answer that. If this ever reads two,
  // scrolling up walks through a copy of what is already on screen.
  const marks = (await screen(fresh, { all: true })).split(MARK).length - 1
  if (marks !== 1) {
    note('FAIL', 'replay',
      `the marker is on screen ${marks} times after the restart; the repaint and the ` +
      `primed history are both being rendered instead of one covering the other`)
  }

  // The session must still be the one it was, not a stranger with the same name.
  const list = await (await authed('/api/state')).json()
  const still = (list.sessions ?? []).filter((s) => s.title === 'survivor')
  if (still.length !== 1) {
    note('FAIL', 'persistence',
      `expected exactly one "survivor" session after the restart, found ${still.length}`)
  }

  // ── a tab that outlived the binary it was talking to ─────────────────────
  //
  // Restarting the panel is safe by design and install.sh restarts on upgrade,
  // so this is the ordinary path rather than an edge: the browser reconnects,
  // the terminals come back, and the page is still running the frontend it
  // downloaded from the *previous* build. A wire change then shows up as
  // something subtle and hard to place instead of as an upgrade.
  //
  // Driven with a second binary built to report a different version, because
  // that is the only thing the running one can tell apart.
  await stop()
  const UPGRADED = join(DATA, 'vibepanel-upgraded')
  let built = false
  try {
    execSync(
      `CGO_ENABLED=0 go build -ldflags "-X github.com/jiangmuran/vibepanel/internal/version.Version=v0.0.0-upgrade-check" -o ${UPGRADED} ./cmd/vibepanel`,
      { cwd: new URL('../../', import.meta.url).pathname, stdio: 'pipe' },
    )
    built = true
  } catch (e) {
    note('WARN', 'upgrade', `could not build a second binary to upgrade to: ${String(e).slice(0, 160)}`)
  }
  if (built) {
    boot(0, UPGRADED)
    if (!await health(25000)) {
      note('FAIL', 'upgrade', `the upgraded binary never came up:\n${serverLog.slice(-400)}`)
    } else {
      let noticed = false
      for (let i = 0; i < 40; i++) {
        if (await page.locator('[data-testid="upgrade-notice"]').count()) { noticed = true; break }
        await sleep(500)
      }
      if (!noticed) {
        note('FAIL', 'upgrade',
          'the panel was replaced under an open tab and the tab said nothing. It is still ' +
          'running the frontend from the previous build, and a wire change between them ' +
          'would present as a subtle malfunction rather than as an upgrade.')
      } else {
        note('PASS', 'upgrade', 'an open tab noticed that the panel underneath it was replaced')
      }
      // And the sessions have to have survived it, which is the premise the
      // whole upgrade story rests on.
      const stillThere = panes()
      if (stillThere.join() !== before.join()) {
        note('FAIL', 'upgrade',
          `the upgrade took the sessions with it: before=${JSON.stringify(before)} ` +
          `after=${JSON.stringify(stillThere)}`)
      }
    }
    await stop()
  }

  // ── the fault the stale banner exists for ────────────────────────────────
  //
  // A full disk is what that whole path is built around: CheckWritable, the
  // poller's noteStale, the three-tick grace before it is believed,
  // /api/health answering "ok": false, and the banner itself. Nothing ran it.
  // The harness injects an unwritable data directory, a killed backend, a dead
  // session, a wrong password, an offline/online cycle, floods and a
  // certificate swap -- and never the one fault the banner is for. It was
  // driven by hand once, and a thing driven by hand once is a thing that
  // works on the day it was written.
  //
  // Here rather than in render-check because the injection is a restart, and
  // restarting the backend under a browser is what this file already does.
  //
  // The two halves matter separately. The banner must appear, or a panel that
  // has stopped recording anything looks exactly like one that is idle. And
  // the socket must stay open, because the storage banner travels *in* the
  // state snapshot -- a panel that disconnects cannot deliver the message
  // saying why. That is the difference from a database that cannot be read,
  // where the socket closes one revalidation tick later and every viewer is
  // told nothing.
  // Restarted normally, then squeezed while running. The first attempt applied
  // the limit at exec and answered a different question: the panel does not
  // start at all, it exits during store.Open with
  //
  //     vibepanel: store: ping .../vibepanel.db: disk I/O error (4874)
  //
  // which is a real thing to know and is not what the banner is for. The banner
  // is for a disk that fills under a panel that is already up.
  await stop()
  boot()
  if (!await health(25000)) {
    note('FAIL', 'stale', `the panel did not come back up at all:\n${serverLog.slice(-400)}`)
  } else {
    // Soft limit only. Setting `--fsize=1024` sets both, and raising a hard
    // limit back needs CAP_SYS_RESOURCE -- measured, as a teardown that failed
    // with "Command failed: prlimit --fsize=unlimited" on a run whose actual
    // assertions had all passed.
    execSync(`prlimit --pid ${server.pid} --fsize=1024:unlimited`)

    const full = await ctx.newPage()
    await full.goto(BASE, { waitUntil: 'networkidle' })
    if (await full.locator('[data-testid="auth-submit"]').isVisible().catch(() => false)) {
      note('FAIL', 'stale',
        'a panel whose disk is full showed the sign-in screen; the sign-in it offers needs a write')
    }
    await full.waitForSelector('[data-testid="sidebar"]', { timeout: 15000 }).catch(() => {})

    // Nothing probes writability on a timer, and that is defensible: a panel
    // with nothing to record has lost nothing. You find out when a write
    // actually fails. So this does the most ordinary write there is rather
    // than waiting for one -- measured first, with an idle panel sitting at
    // "ok": true for twenty-four seconds under the same limit, which is
    // correct and would have made a check that only waits pass on a panel
    // that never noticed.
    const wrote = await authed('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ path: DATA, name: 'after-the-disk-filled' }),
    })
    if (wrote.ok) {
      note('FAIL', 'stale',
        'a write succeeded with the file-size limit at 1 KiB, so the injection did not take ' +
        'and nothing below this line means anything')
    }

    let banner = ''
    for (let i = 0; i < 40; i++) {
      banner = await full.locator('[data-testid="stale-notice"]').innerText().catch(() => '')
      if (banner) break
      await sleep(500)
    }
    const conn = await full.locator('[data-testid="connection"]').getAttribute('data-status').catch(() => null)
    const healthBody = await (await fetch(BASE + '/api/health')).json().catch(() => ({}))
    await full.screenshot({ path: join(SHOTS, 'storage-full.png') })

    if (!banner) {
      note('FAIL', 'stale',
        'a write failed and twenty seconds later the panel still says nothing. The states on ' +
        'screen are frozen at whatever was last recorded, and nothing distinguishes that from ' +
        `a quiet afternoon. /api/health said ${JSON.stringify(healthBody)}`)
    } else {
      note('PASS', 'stale', `the banner appeared: ${JSON.stringify(banner.slice(0, 90))}`)
    }
    if (healthBody.ok !== false) {
      note('FAIL', 'stale',
        `/api/health answered ${JSON.stringify(healthBody)} with writes failing; this is the ` +
        'endpoint a monitor watches and it is the one that has to be honest')
    }
    if (conn !== 'open') {
      note('FAIL', 'stale',
        `the connection went to ${JSON.stringify(conn)} on a full disk. The banner travels in ` +
        'the state snapshot, so a socket that closes cannot deliver the explanation.')
    }
    await full.close()
    // Give it back, or the SIGTERM below has to be a SIGKILL.
    execSync(`prlimit --pid ${server.pid} --fsize=unlimited`)
  }

  if (pageErrors.length) {
    note('FAIL', 'console', `the page threw across the restart: ${pageErrors.slice(0, 3).join(' | ')}`)
  }
} catch (err) {
  note('FAIL', 'harness', String(err?.stack ?? err))
} finally {
  await cleanup()
}

for (const f of findings) console.log(`[${f.sev}] ${f.area}: ${f.msg}`)
// Counting WARN rather than everything-that-is-not-FAIL. The
// subtraction was right only while FAIL and WARN were the only
// severities this file used: the first PASS recorded here was
// reported as a warning, and a summary that invents warnings is one
// people stop reading.
const fails = findings.filter((f) => f.sev === 'FAIL').length
console.log(`=== restart check: ${fails} FAIL, ${findings.filter((f) => f.sev === 'WARN').length} WARN ===`)
console.log(`screenshots: ${SHOTS}`)
process.exit(fails ? 1 : 0)
