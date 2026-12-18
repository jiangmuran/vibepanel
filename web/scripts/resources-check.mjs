// The Resources tab and the memory question, driven in a real browser against
// the real binary, with a session that really runs out of memory.
//
// What it covers: the panel runs as a transient user service, so it moves its
// sessions into a scope of their own the way an installed one does; the tab
// says so; choosing a mode and saving custom numbers stick; a session that
// fills its budget and stalls raises the bar across the top of the console,
// naming the process; pressing End on the bar ends that process and the bar
// goes away; with auto allowed, a countdown shows and the panel ends the
// process itself; the panel answers quickly the whole time; and the tab and the
// bar fit at phone, tablet and desktop widths in both themes and languages.
//
// The pool is made small on purpose (VIBEPANEL_DEBUG_SCOPE_MEMORY_MAX), so the
// session fills two gigabytes rather than the machine.
//
// Without a user manager (most CI runners) the panel cannot be a service, the
// sessions are not isolated, and everything that needs a pool is a WARN; the
// layout half still runs.

import { chromium } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertFreshBuild } from './lib/fresh.mjs'
import { sweepStaleSockets } from './lib/stale.mjs'
import { findUnreachable } from './lib/overflow.mjs'
import { findUnnamedControls } from './lib/names.mjs'
import { findFadedControls } from './lib/faded.mjs'
import { answerSignIns } from './lib/signins.mjs'

const ROOT = new URL('../../', import.meta.url).pathname
const BIN = join(ROOT, 'vibepanel')
assertFreshBuild(BIN, ROOT)
sweepStaleSockets((msg) => console.log(`==> ${msg}`))

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createNetServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })

const PORT = await freePort()
const SOCKET = `vpres-${process.pid}`
const UNIT = `vp-resources-check-${process.pid}`
const SCOPE = `vibepanel-sessions-${SOCKET}.scope` // a user manager's name: no uid
const BASE = `http://127.0.0.1:${PORT}`
const USERNAME = 'res'
const PASSWORD = 'resources-check-password-1'

const findings = []
const note = (sev, where, msg) => {
  findings.push({ sev, where, msg })
  console.log(`[${sev}] ${where}: ${msg}`)
}
const pass = (where, msg) => console.log(`[ok]   ${where}: ${msg}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(pred, ms = 8000, step = 200) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await pred()) return true
    await sleep(step)
  }
  return false
}

const work = mkdtempSync(join(tmpdir(), 'vpres-'))
const SHOTS = join(work, 'shots')
mkdirSync(SHOTS, { recursive: true })

const uid = process.getuid()
const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`
const env = { ...process.env, XDG_RUNTIME_DIR: runtime }
const quiet = (cmd, args) => {
  try {
    return execFileSync(cmd, args, { env, stdio: ['ignore', 'pipe', 'ignore'] }).toString()
  } catch {
    return null
  }
}
const asService = existsSync(runtime) && quiet('systemctl', ['--user', 'show', '-p', 'Version']) !== null

let server
let browser
function cleanup() {
  if (asService) {
    quiet('systemctl', ['--user', 'stop', UNIT])
    quiet('systemctl', ['--user', 'stop', SCOPE])
  } else {
    server?.kill('SIGTERM')
  }
  quiet('tmux', ['-L', SOCKET, 'kill-server'])
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    cleanup()
    process.exit(130)
  })
}

// A session that fills its budget with memory it holds, and then keeps six
// workers reading files at random that no longer fit beside it.
const hog = join(work, 'hog.sh')
writeFileSync(join(work, 'hold.py'), 'import sys,time\na=[]\nwhile len(a)*64<int(sys.argv[1]): a.append(bytearray(b"x"*(64<<20)))\ntime.sleep(900)\n')
writeFileSync(join(work, 'touch.py'), 'import mmap,random,sys,time\nf=open(sys.argv[1],"rb");m=mmap.mmap(f.fileno(),0,prot=mmap.PROT_READ);n=len(m)\nwhile True:\n  for _ in range(200): m[random.randrange(n)]\n  time.sleep(0.02)\n')
writeFileSync(hog, `#!/bin/bash
cd "$(dirname "$0")"
for i in 1 2 3 4 5 6; do [ -f w$i.bin ] || head -c 300M /dev/urandom > w$i.bin; done
# Dirty pages cannot be reclaimed in time, and the holder was OOM-killed for them
# before there was anything to ask about.
sync w?.bin
exec -a vp-hold python3 hold.py 1400 &
sleep 3
for i in 1 2 3 4 5 6; do python3 touch.py w$i.bin & done
wait
`)
chmodSync(hog, 0o755)

try {
  const busy = await fetch(`${BASE}/api/health`).then(() => true).catch(() => false)
  if (busy) throw new Error(`something is already answering on ${BASE}`)
  const panelEnv = {
    HOME: work,
    VIBEPANEL_DATA_DIR: join(work, 'data'),
    VIBEPANEL_TMUX_SOCKET: SOCKET,
    VIBEPANEL_ADDR: `127.0.0.1:${PORT}`,
    VIBEPANEL_DEBUG_SCOPE_MEMORY_MAX: String(2 * 1024 ** 3),
  }
  let readLog
  if (asService) {
    execFileSync('systemd-run', ['--user', '--unit', UNIT, '--collect', '-p', 'KillMode=process',
      ...Object.entries(panelEnv).map(([k, v]) => `--setenv=${k}=${v}`), BIN, 'serve'], { env, stdio: 'ignore' })
    readLog = () => quiet('journalctl', ['--user', '-u', UNIT, '--no-pager', '-o', 'cat']) ?? ''
  } else {
    note('WARN', 'service', 'no user manager: the panel is not a service here, so nothing is isolated')
    let log = ''
    server = spawn(BIN, ['serve'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...panelEnv } })
    server.stdout.on('data', (d) => { log += d })
    server.stderr.on('data', (d) => { log += d })
    readLog = () => log
  }
  let setupToken = ''
  for (let i = 0; i < 60 && !setupToken; i++) {
    await sleep(300)
    setupToken = (/^ {6}([A-Za-z0-9_-]{30,})$/m.exec(readLog()) ?? [])[1] ?? ''
  }
  if (!setupToken) throw new Error(`no setup token in:\n${readLog()}`)

  browser = await chromium.launch({ headless: true })

  answerSignIns(browser)
  const owner = await browser.newContext({ viewport: { width: 1400, height: 950 } })
  const setup = await owner.request.post(`${BASE}/api/auth/setup`, {
    data: { token: setupToken, username: USERNAME, password: PASSWORD },
  })
  if (setup.status() !== 201) throw new Error(`setup: ${setup.status()} ${await setup.text()}`)
  await owner.request.post(`${BASE}/api/settings/tour`, { headers: { Origin: BASE } })
  const api = async (method, path, data) => {
    const res = await owner.request.fetch(`${BASE}${path}`, {
      method, data, headers: { Origin: BASE, 'Content-Type': 'application/json' },
    })
    const text = await res.text()
    let body = null
    try { body = text ? JSON.parse(text) : null } catch { body = text }
    return { status: res.status(), body }
  }
  const must = async (method, path, data) => {
    const r = await api(method, path, data)
    if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`)
    return r.body
  }

  const project = await must('POST', '/api/projects', { path: work, name: 'resproj' })
  await must('POST', '/api/sessions', { projectId: project.id, command: ['sleep', '3600'], title: 'quiet' })

  const page = await owner.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' })
  await page.evaluate(() => localStorage.setItem('vibepanel.lang', 'en'))
  await page.reload({ waitUntil: 'networkidle' })

  const openResources = async (tab) => {
    await tab.locator('[data-testid="settings-open"]').click()
    await tab.getByTestId('settings-group-resources').click()
    return until(() => tab.getByTestId('resources').count().then((n) => n > 0), 6000)
  }

  // ── the tab, and whether the sessions are apart from the panel ──────────
  if (!(await openResources(page))) throw new Error('the resources tab did not render')
  const isolated = await until(
    () => page.getByTestId('resources-isolation').getAttribute('data-state').then((s) => s === 'isolated'),
    asService ? 10000 : 3000,
  )
  if (asService && !isolated) {
    const reason = await page.getByTestId('resources-isolation').getAttribute('data-reason')
    note('FAIL', 'isolation', `a user service's sessions were not isolated: ${reason}`)
  } else if (asService) {
    pass('isolation', 'the tab says the sessions run apart from the panel')
  }

  // ── choosing a mode, and custom numbers ─────────────────────────────────
  await page.getByTestId('resources-mode-conservative').click()
  const conservative = await until(async () => (await api('GET', '/api/resources')).body.policy.mode === 'conservative')
  const isPressed = () => page.getByTestId('resources-mode-conservative').getAttribute('aria-pressed').then((v) => v === 'true')
  const shown = await until(isPressed, 5000, 100)
  // And still chosen a poll later: a poll that was in flight when the mode was
  // saved used to answer with the old mode and put it back.
  await sleep(2500)
  const kept = await isPressed()
  if (!conservative || !shown || !kept) note('FAIL', 'mode', `conservative did not stick (stored ${conservative}, shown ${shown}, still shown ${kept})`)
  else pass('mode', 'a preset is stored, shown as chosen, and still chosen after the next poll')

  await page.getByTestId('resources-mode-custom').click()
  if (!(await until(() => page.getByTestId('resources-custom').count().then((n) => n > 0)))) {
    note('FAIL', 'custom', 'choosing Custom did not open its fields')
  } else {
    await page.getByTestId('resources-custom-ask').fill('80')
    const auto = page.getByTestId('resources-custom-auto')
    if (await auto.isChecked()) await auto.uncheck()
    await page.getByTestId('resources-custom-save').click()
    const stored = await until(async () => {
      const p = (await api('GET', '/api/resources')).body.policy
      return p.mode === 'custom' && p.askPercent === 80 && p.autoAct === false
    })
    if (!stored) note('FAIL', 'custom', `custom numbers were not stored: ${JSON.stringify((await api('GET', '/api/resources')).body.policy)}`)
    else pass('custom', 'custom numbers are stored')
  }
  const bad = await api('PUT', '/api/resources/policy', { mode: 'custom', poolPercent: 20, askPercent: 80, autoAct: false, graceSeconds: 30 })
  if (bad.status !== 400) note('FAIL', 'custom', `an out-of-range pool was answered ${bad.status}`)
  else pass('custom', 'an out-of-range number is refused rather than clamped')
  await page.locator('[data-testid="settings-close"]').click()

  // ── the tab's structure: projects, the machine, ending by pressing twice ─
  // None of this needs a pool, so it runs wherever the check does.
  const dir = (name) => {
    const d = join(work, name)
    mkdirSync(d, { recursive: true })
    return d
  }
  const oldProject = await must('POST', '/api/projects', { path: dir('old'), name: 'oldproj' })
  const oldSessions = []
  for (const title of ['old-one', 'old-two']) {
    oldSessions.push(await must('POST', '/api/sessions', { projectId: oldProject.id, command: ['sleep', '3600'], title }))
  }
  await must('POST', `/api/projects/${oldProject.id}/archive`)
  const doomed = await must('POST', '/api/sessions', { projectId: project.id, command: ['sleep', '3600'], title: 'doomed' })
  const keyed = await must('POST', '/api/sessions', { projectId: project.id, command: ['sleep', '3600'], title: 'keyed' })
  const stateIds = async () => new Set(((await api('GET', '/api/state')).body?.sessions ?? []).map((s) => s.id))
  const tmuxHas = (name) => quiet('tmux', ['-L', SOCKET, 'has-session', '-t', `=${name}:`]) !== null
  const sessionRow = (tab, id) => tab.locator(`[data-testid="resources-session"][data-session="${id}"]`)

  if (!(await openResources(page))) throw new Error('the resources tab did not render')
  const listed = await until(async () => {
    const v = (await api('GET', '/api/resources')).body
    return [doomed.id, keyed.id, ...oldSessions.map((s) => s.id)].every((id) => v.sessions.some((r) => r.id === id))
  }, 15000, 300)
  if (!listed) note('FAIL', 'sessions', 'the new sessions were not in the resources view')
  const view = (await api('GET', '/api/resources')).body

  // Fields: where a session belongs, when it was made and last used.
  const row = view.sessions.find((r) => r.id === oldSessions[0].id)
  if (!row || row.projectName !== 'oldproj' || row.archived !== true || !(row.createdAt > 0) || row.projectId !== oldProject.id) {
    note('FAIL', 'sessions/fields', `an archived project's session reads ${JSON.stringify(row)}`)
  } else pass('sessions/fields', 'a session carries its project, whether it is archived, and when it was made')
  if (view.sessions.find((r) => r.id === doomed.id)?.archived !== false) note('FAIL', 'sessions/fields', 'a live project\'s session reads as archived')

  // Grouped by project, the archived one marked in words.
  await until(() => page.getByTestId('resources-session').count().then((n) => n >= 5), 8000, 200)
  const groups = await page.getByTestId('resources-project').evaluateAll((els) =>
    els.map((el) => ({ name: el.querySelector('h4')?.textContent ?? '', archived: !!el.querySelector('[data-testid="resources-project-archived"]'),
      text: el.querySelector('[data-testid="resources-project-archived"]')?.textContent?.trim() ?? '', rows: el.querySelectorAll('[data-testid="resources-session"]').length })))
  const mine = groups.find((g) => g.name === 'resproj')
  const old = groups.find((g) => g.name === 'oldproj')
  if (!mine || !old || mine.archived || !old.archived || old.rows !== 2 || !old.text) {
    note('FAIL', 'sessions/groups', `projects on the tab: ${JSON.stringify(groups)}`)
  } else pass('sessions/groups', 'sessions are grouped by project and the archived one says so in words')
  const timed = await page.getByTestId('resources-session-times').evaluateAll((els) => els.filter((el) => el.textContent.trim() && [...el.children].every((c) => c.getAttribute('title'))).length)
  if (timed < 3) note('FAIL', 'sessions/times', `only ${timed} rows show created and used times, each with the exact time as a tooltip`)
  else pass('sessions/times', 'rows show how long ago, with the exact time in the tooltip')

  // The machine: the largest processes, read-only, each with where it is from.
  const machine = (await api('GET', '/api/resources')).body.machine
  if (!Array.isArray(machine) || machine.length < 1 || machine.length > 12) {
    note('FAIL', 'machine', `the machine list has ${machine?.length} entries`)
  } else {
    const sorted = machine.every((m, i) => i === 0 || machine[i - 1].rss + machine[i - 1].swap >= m.rss + m.swap)
    const kinds = new Set(['session', 'panel', 'tmux', 'plugin', 'container', 'unit', 'user', 'kernel', 'other'])
    if (!sorted) note('FAIL', 'machine', 'the list is not largest first')
    else if (machine.some((m) => !kinds.has(m.where.kind) || !m.user || !(m.rss > 0 || m.swap > 0))) note('FAIL', 'machine', `a row is missing its owner, kind or size: ${JSON.stringify(machine.find((m) => !kinds.has(m.where.kind) || !m.user))}`)
    else pass('machine', `${machine.length} processes, largest first, each with where it is from`)
  }
  const drawn = await page.getByTestId('resources-machine-proc').count()
  if (drawn < 1 || drawn > 12) note('FAIL', 'machine', `the tab draws ${drawn} processes`)
  // Nothing on the list can be ended: it is for looking at.
  const endOnMachine = await page.getByTestId('resources-machine').locator('[data-testid^="resources-end"]').count()
  if (endOnMachine) note('FAIL', 'machine', 'the machine list has a button that ends things')

  // Pressing twice, with no dialog.
  const dialogs = () => page.locator('[data-testid="confirm-dialog"]').count()
  const endButton = (id) => page.locator(`[data-testid="resources-session"][data-session="${id}"]`).getByTestId('resources-end-session')
  const doomedBtn = endButton(doomed.id)
  await doomedBtn.scrollIntoViewIfNeeded()
  await doomedBtn.click()
  const armed = await until(() => doomedBtn.getAttribute('data-phase').then((v) => v === 'armed'), 1500, 50)
  const armedText = (await doomedBtn.innerText()).trim()
  const stayedFocused = await doomedBtn.evaluate((el) => el === document.activeElement)
  if (!armed || !/again|再按/i.test(armedText)) note('FAIL', 'end/arm', `the first press did not arm with words (armed ${armed}, text "${armedText}")`)
  else pass('end/arm', `the first press arms: "${armedText}"`)
  if (!stayedFocused) note('FAIL', 'end/arm', 'focus left the button when it armed')
  if (await dialogs()) note('FAIL', 'end/dialog', 'a dialog appeared when arming')
  if (!(await stateIds()).has(doomed.id)) note('FAIL', 'end/arm', 'the first press ended the session')
  const fill = await doomedBtn.evaluate((el) => getComputedStyle(el, '::before').animationName)
  if (fill !== 'vp-confirm-drain') note('FAIL', 'end/animation', `the armed button's fill animation is "${fill}"`)
  await page.screenshot({ path: join(SHOTS, 'armed-1400.png') })
  // Time takes it back, and a press after that arms again rather than ends.
  const disarmed = await until(() => doomedBtn.getAttribute('data-phase').then((v) => v === 'idle'), 4500, 100)
  if (!disarmed) note('FAIL', 'end/timeout', 'the button stayed armed past its window')
  await doomedBtn.click()
  if (!(await until(() => doomedBtn.getAttribute('data-phase').then((v) => v === 'armed'), 1500, 50)) || !(await stateIds()).has(doomed.id)) {
    note('FAIL', 'end/timeout', 'a press after the window did not simply arm again')
  } else pass('end/timeout', 'an armed button goes back by itself, and the next press arms rather than ends')
  // Escape takes the arming back and leaves the dialog alone.
  await page.keyboard.press('Escape')
  const escaped = await until(() => doomedBtn.getAttribute('data-phase').then((v) => v === 'idle'), 1000, 50)
  const stillOpen = await page.getByTestId('settings-body').count()
  if (!escaped || !stillOpen) note('FAIL', 'end/escape', `Escape: disarmed ${escaped}, dialog still open ${!!stillOpen}`)
  else pass('end/escape', 'Escape disarms and does not close the dialog')
  // A double-click is the confirmation.
  await doomedBtn.dblclick()
  const ended = await until(async () => !(await stateIds()).has(doomed.id) && !tmuxHas(doomed.tmuxName), 8000, 200)
  if (!ended) note('FAIL', 'end/session', 'a double-click did not end the session and its tmux session')
  else pass('end/session', 'a double-click ended the session, its row and its tmux session')
  const gone = await until(() => sessionRow(page, doomed.id).count().then((n) => n === 0), 9000, 100)
  if (!gone) note('FAIL', 'end/row', 'the ended session is still listed')
  if (await dialogs()) note('FAIL', 'end/dialog', 'a dialog appeared when ending')

  // The keyboard: Enter twice on a focused button.
  const keyedBtn = endButton(keyed.id)
  await keyedBtn.focus()
  await page.keyboard.press('Enter')
  const keyArmed = await until(() => keyedBtn.getAttribute('data-phase').then((v) => v === 'armed'), 1500, 50)
  await page.keyboard.press('Enter')
  const keyEnded = await until(async () => !(await stateIds()).has(keyed.id), 8000, 200)
  if (!keyArmed || !keyEnded) note('FAIL', 'end/keyboard', `Enter twice: armed ${keyArmed}, ended ${keyEnded}`)
  else pass('end/keyboard', 'Enter twice ends a session')

  // Without motion the armed state has no drain, and is still armed.
  {
    const calm = await browser.newContext({ viewport: { width: 1400, height: 950 }, reducedMotion: 'reduce' })
    await calm.request.post(`${BASE}/api/auth/login`, { data: { username: USERNAME, password: PASSWORD }, headers: { Origin: BASE } })
    const tab = await calm.newPage()
    await tab.goto(`${BASE}/`, { waitUntil: 'networkidle' })
    if (await openResources(tab)) {
      const b = tab.getByTestId('resources-end-session').first()
      await b.click()
      const phase = await b.getAttribute('data-phase')
      const anim = await b.evaluate((el) => getComputedStyle(el, '::before').animationName)
      if (phase !== 'armed' || anim !== 'none') note('FAIL', 'end/motion', `reduced motion: phase ${phase}, fill animation ${anim}`)
      else pass('end/motion', 'with reduced motion the armed button is still armed and does not animate')
    } else note('FAIL', 'end/motion', 'the tab did not render')
    await calm.close()
  }

  // A project's sessions at once, the project left as it was.
  const oldBlock = () => page.locator('[data-testid="resources-project"]').filter({ hasText: 'oldproj' })
  const endAll = oldBlock().getByTestId('resources-end-project')
  await endAll.scrollIntoViewIfNeeded()
  await endAll.click()
  const allArmed = await until(() => endAll.getAttribute('data-phase').then((v) => v === 'armed'), 1500, 50)
  if (!allArmed || (await dialogs())) note('FAIL', 'end/project', 'End all did not arm, or a dialog appeared')
  await endAll.click()
  const projectGone = await until(async () => {
    const ids = await stateIds()
    return oldSessions.every((s) => !tmuxHas(s.tmuxName)) && oldSessions.every((s) => !ids.has(s.id))
  }, 8000, 200)
  if (!projectGone) note('FAIL', 'end/project', 'End all left sessions of the project running')
  else if (!(await until(() => oldBlock().count().then((n) => n === 0), 9000, 100))) {
    note('FAIL', 'end/project', 'the ended project is still listed')
  } else pass('end/project', 'End all ended every session of an archived project')
  const stillThere = await api('POST', '/api/sessions', { projectId: oldProject.id, command: ['sleep', '1'] })
  if (stillThere.status !== 409) note('FAIL', 'end/project', `the project is not still archived: starting a session answered ${stillThere.status}`)
  if (!(await stateIds()).size) note('FAIL', 'end/project', 'ending one project ended another project\'s sessions')
  // The doors: a missing project, and no credentials.
  if ((await api('POST', '/api/resources/projects/nope/end')).status !== 404) note('FAIL', 'end/project', 'an unknown project was not a 404')
  const anon = await fetch(`${BASE}/api/resources/projects/${project.id}/end`, { method: 'POST', headers: { Origin: BASE } })
  if (anon.status !== 401) note('FAIL', 'end/project', `without a credential: ${anon.status}`)
  else pass('end/project', 'an unknown project is 404 and no credential is 401')
  await page.locator('[data-testid="settings-close"]').click()

  // ── a session that runs out ─────────────────────────────────────────────
  const latencies = []
  // How old the panel's last look at the sessions is. It looks every two
  // seconds, and the one thing it may not do while a session fills its memory
  // is stop.
  let blind = 0
  const measure = async () => {
    const v = (await api('GET', '/api/resources')).body
    blind = Math.max(blind, Date.now() / 1000 - v.at)
    if (process.env.VP_DUMP_BLIND && Date.now() / 1000 - v.at > 8) {
      quiet('systemctl', ['--user', 'kill', '--signal=QUIT', '--kill-whom=main', UNIT])
      await sleep(1500)
      writeFileSync(process.env.VP_DUMP_BLIND, readLog())
      throw new Error(`blind for ${Date.now() / 1000 - v.at}s`)
    }
    const t0 = Date.now()
    const r = await owner.request.get(`${BASE}/api/state`)
    latencies.push(Date.now() - t0)
    return r.status()
  }
  const endProc = async (sessionId) => {
    const v = (await api('GET', '/api/resources')).body
    return v.sessions.find((s) => s.id === sessionId)?.top?.find((p) => p.name === 'python3' && p.rss > 1024 ** 3)
  }

  if (!isolated) {
    note('WARN', 'pressure', 'skipped: without a pool there is nothing to fill safely')
  } else {
    const hogSession = await must('POST', '/api/sessions', { projectId: project.id, command: [hog], title: 'hog' })
    // Asked, not acted on: the policy above has auto off.
    const asked = await until(async () => {
      await measure()
      return page.getByTestId('resource-alert').count().then((n) => n > 0)
    }, 90000, 1000)
    if (!asked) {
      note('FAIL', 'ask', `no question after 90s: ${JSON.stringify((await api('GET', '/api/resources')).body.pool)}`)
    } else {
      const text = await page.getByTestId('resource-alert').innerText()
      pass('ask', `the bar is up: ${text.replace(/\s+/g, ' ').slice(0, 120)}`)
      await page.screenshot({ path: join(SHOTS, 'alert-1400.png') })
      if (await page.getByTestId('resource-alert-countdown').count()) {
        note('FAIL', 'ask', 'a countdown with auto turned off')
      }
      // The phone, while the bar is up.
      const phone = await browser.newContext({ viewport: { width: 400, height: 800 } })
      await phone.request.post(`${BASE}/api/auth/login`, { data: { username: USERNAME, password: PASSWORD }, headers: { Origin: BASE } })
      const small = await phone.newPage()
      await small.goto(`${BASE}/`, { waitUntil: 'networkidle' })
      if (await until(() => small.getByTestId('resource-alert').count().then((n) => n > 0), 8000)) {
        await small.screenshot({ path: join(SHOTS, 'alert-400.png') })
        const overflowX = await small.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)
        // Every answer on screen, not only the bar's box: the first version
        // of this passed with Details past the right edge.
        const outside = await small.getByTestId('resource-alert').locator('button').evaluateAll((els) =>
          els.filter((el) => { const r = el.getBoundingClientRect(); return r.right > innerWidth || r.left < 0 }).map((el) => el.textContent))
        if (overflowX || outside.length) note('FAIL', 'ask/400', `the bar does not fit a phone: ${outside.join(', ')}`)
        else pass('ask/400', 'every answer on the bar is on a phone screen')
      } else {
        note('FAIL', 'ask/400', 'a page opened while the question stands does not show it')
      }
      await phone.close()

      // Answered from the bar.
      const hold = await until(() => endProc(hogSession.id).then(Boolean), 20000, 1000)
      if (!hold) note('WARN', 'end', 'the 1.4 GiB process was not listed yet')
      const alertBefore = (await api('GET', '/api/resources')).body.alert
      const named = alertBefore?.proc?.name
      await page.getByTestId('resource-alert-end').click()
      const gone = await until(async () => {
        await measure()
        return (await page.getByTestId('resource-alert').count()) === 0
      }, 20000, 500)
      if (!gone) note('FAIL', 'end', 'the bar stayed after End')
      const acts = (await api('GET', '/api/resources')).body.actions
      if (!acts.some((a) => a.kind === 'kill' && !a.auto && a.name === named)) {
        note('FAIL', 'end', `no manual kill of ${named} recorded: ${JSON.stringify(acts)}`)
      } else {
        pass('end', `End on the bar ended ${named}, and it is in the recent list`)
      }
    }

    // Allowed to act: a countdown, then the panel does it.
    await must('PUT', '/api/resources/policy', { mode: 'custom', poolPercent: 88, askPercent: 80, autoAct: true, graceSeconds: 10 })
    await must('POST', '/api/sessions', { projectId: project.id, command: [hog], title: 'hog2' })
    const panes = () => quiet('tmux', ['-L', SOCKET, 'list-panes', '-a', '-F',
      '#{session_name} pid=#{pane_pid} dead=#{pane_dead} status=#{pane_dead_status} signal=#{pane_dead_signal} #{pane_current_command}'])?.trim().replace(/\n/g, '; ')
    const countdown = await until(async () => {
      await measure()
      return page.getByTestId('resource-alert-countdown').count().then((n) => n > 0)
    }, 120000, 1000)
    if (!countdown) {
      const v = (await api('GET', '/api/resources')).body
      note('FAIL', 'auto', `no countdown after 120s: level ${v.level}, pool ${JSON.stringify(v.pool)}, alert ${JSON.stringify(v.alert)}, panes ${panes()}`)
    } else {
      pass('auto', 'a stall with auto allowed shows a countdown')
      const acted = await until(async () => {
        await measure()
        return (await api('GET', '/api/resources')).body.actions.some((a) => a.kind === 'kill' && a.auto)
      }, 60000, 1000)
      if (!acted) note('FAIL', 'auto', 'the countdown ran out and nothing was ended')
      else pass('auto', 'the panel ended the process itself')
    }

    // ── one session grows without end beside one that is doing nothing ──────
    // The neighbour holds 1000 MB of a pool of about 1800, so it is always the
    // larger of the two: with only the pool's limit, the kernel ends it.
    for (const s of ((await api('GET', '/api/state')).body?.sessions ?? [])) {
      if (s.title === 'hog' || s.title === 'hog2') await api('DELETE', `/api/sessions/${s.id}`)
    }
    await must('PUT', '/api/resources/policy', { mode: 'performance' })
    const heldBy = async (id) => (await api('GET', '/api/resources')).body.sessions.find((s) => s.id === id)?.held ?? 0
    await until(async () => (await api('GET', '/api/resources')).body.pool.held < 200 * 1024 ** 2, 30000, 1000)
    const neighbour = await must('POST', '/api/sessions', { projectId: project.id, command: ['python3', join(work, 'hold.py'), '1000'], title: 'neighbour' })
    if (!(await until(async () => (await heldBy(neighbour.id)) > 950 * 1024 ** 2, 30000, 500))) {
      throw new Error(`the neighbour holds ${await heldBy(neighbour.id)}; panes ${panes()}; ${quiet('tmux', ['-L', SOCKET, 'capture-pane', '-p', '-t', `=${neighbour.tmuxName}:`])?.trim()}`)
    }
    await sleep(4500) // two ticks: the limits follow what it holds
    const pane = (s) => quiet('tmux', ['-L', SOCKET, 'display-message', '-p', '-t', `=${s.tmuxName}:`, '#{pane_pid}'])?.trim()
    const neighbourPid = pane(neighbour)
    const serverPid = quiet('tmux', ['-L', SOCKET, 'display-message', '-p', '#{pid}'])?.trim()
    const cgroupOf = (pid) => readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('0::')[1].trim()
    const serverCgroup = cgroupOf(serverPid)
    if (!serverCgroup.endsWith(`${SCOPE}/tmux`)) note('FAIL', 'neighbour/tmux', `the tmux server is in ${serverCgroup}`)
    const stalled = () => Number(/^full .*total=(\d+)/m.exec(readFileSync(`/sys/fs/cgroup${serverCgroup}/memory.pressure`, 'utf8'))?.[1])
    const before = stalled()
    const runaway = await must('POST', '/api/sessions', {
      projectId: project.id, title: 'runaway',
      command: ['sh', '-c', `for i in 1 2 3 4; do python3 ${join(work, 'hold.py')} 4000; done; sleep 600`],
    })
    const t0 = Date.now()
    let slowest = 0
    const oomed = await until(async () => {
      await measure()
      const q0 = Date.now()
      quiet('tmux', ['-L', SOCKET, 'list-sessions'])
      slowest = Math.max(slowest, Date.now() - q0)
      return (await api('GET', '/api/resources')).body.actions.filter((a) => a.kind === 'oom' && a.sessionId === runaway.id).length >= 1
    }, 120000, 250)
    const took = Date.now() - t0
    const waited = (stalled() - before) / 1000
    const acts = (await api('GET', '/api/resources')).body.actions
    if (!oomed) note('FAIL', 'neighbour', `the session that grew was not stopped, or nothing says so, in ${took}ms: ${JSON.stringify(acts)}; the kernel says ${readFileSync(`/sys/fs/cgroup${cgroupOf(pane(runaway))}/memory.events`, 'utf8').replace(/\s+/g, ' ')}`)
    if (!existsSync(`/proc/${neighbourPid}`) || acts.some((a) => a.kind === 'oom' && a.sessionId === neighbour.id)) {
      note('FAIL', 'neighbour', 'the kernel ended a process in a session that was doing nothing')
    } else if (oomed) pass('neighbour', `only the session that grew was stopped, in ${took}ms`)
    if (!(waited < took * 0.02) || slowest > 1000) note('FAIL', 'neighbour/tmux', `the tmux server waited on memory for ${waited}ms of ${took}ms; slowest answer ${slowest}ms`)
    else pass('neighbour/tmux', `the tmux server waited on memory for ${waited}ms of ${took}ms; slowest answer ${slowest}ms`)

    if (blind > 8) note('FAIL', 'watching', `the panel went ${blind.toFixed(1)}s without looking at the sessions`)
    else pass('watching', `the panel never went more than ${blind.toFixed(1)}s without looking at the sessions`)

    const sorted = [...latencies].sort((a, b) => a - b)
    const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0
    const worst = sorted[sorted.length - 1] ?? 0
    if (sorted.length < 10) note('FAIL', 'answering', `only ${sorted.length} measurements`)
    else if (p95 > 500 || worst > 3000) note('FAIL', 'answering', `the panel slowed with the sessions: p95 ${p95}ms, worst ${worst}ms over ${sorted.length}`)
    else pass('answering', `the panel kept answering: p95 ${p95}ms, worst ${worst}ms over ${sorted.length} requests`)
  }

  // ── layout at every size, theme and language ────────────────────────────
  for (const lang of ['zh', 'en']) {
    for (const theme of ['light', 'dark']) {
      for (const [w, h] of [[400, 800], [820, 1000], [1400, 950]]) {
        const where = `layout/${lang}/${theme}/${w}`
        const ctx = await browser.newContext({ viewport: { width: w, height: h } })
        await ctx.request.post(`${BASE}/api/auth/login`, { data: { username: USERNAME, password: PASSWORD }, headers: { Origin: BASE } })
        const tab = await ctx.newPage()
        const tabErrors = []
        tab.on('pageerror', (e) => tabErrors.push(String(e)))
        await tab.goto(`${BASE}/`, { waitUntil: 'commit' })
        await tab.evaluate(([l, t]) => {
          localStorage.setItem('vibepanel.lang', l)
          localStorage.setItem('vibepanel.theme', t)
        }, [lang, theme])
        await tab.goto(`${BASE}/`, { waitUntil: 'networkidle' })
        if (!(await openResources(tab))) {
          note('FAIL', where, 'the tab did not render')
          await ctx.close()
          continue
        }
        // Open the first session's processes, so the widest row is measured.
        const row = tab.getByTestId('resources-session').first()
        if (await row.count()) await row.locator('button').first().click()
        await sleep(600)
        // An armed button is the widest the tab gets: its words are longer than
        // the idle ones, and it must still be inside the dialog.
        const endBtn = tab.getByTestId('resources-end-session').first()
        if (await endBtn.count()) {
          await endBtn.click()
          const inside = await tab.evaluate(() => {
            const b = document.querySelector('[data-testid="resources-end-session"][data-phase="armed"]')
            const body = document.querySelector('[data-testid="settings-body"]')
            if (!b || !body) return null
            const r = b.getBoundingClientRect()
            const c = body.getBoundingClientRect()
            return r.left >= c.left - 1 && r.right <= c.right + 1 && b.scrollWidth <= b.clientWidth + 1
          })
          if (inside !== true) note('FAIL', where, `the armed button does not fit the dialog (${inside})`)
        }
        await tab.screenshot({ path: join(SHOTS, `resources-${lang}-${theme}-${w}.png`) })
        if (await tab.locator('[data-testid="resources-end-session"][data-phase="armed"]').count()) await tab.keyboard.press('Escape')
        const body = tab.getByTestId('settings-body')
        const overflowX = await body.evaluate((el) => el.scrollWidth > el.clientWidth + 1)
        if (overflowX) note('FAIL', where, 'the tab is wider than the dialog body')
        const { examined, found } = await findUnreachable(tab, sleep)
        if (examined < 20) note('FAIL', where, `the overflow scan measured ${examined} elements`)
        else if (found.length) note('FAIL', where, `unreachable content: ${found.slice(0, 5).join(' | ')}`)
        const unnamed = await findUnnamedControls(tab)
        if (unnamed.length) note('FAIL', where, `controls with no name: ${unnamed.slice(0, 5).join(', ')}`)
        const faded = await findFadedControls(tab)
        if (faded.length) note('FAIL', where, `faded controls: ${faded.slice(0, 5).join(', ')}`)
        if (tabErrors.length) note('FAIL', where, `errors: ${tabErrors.slice(0, 3).join(' | ')}`)
        if (!overflowX && !found.length && !unnamed.length && !faded.length && !tabErrors.length) pass(where, 'clean')
        await ctx.close()
      }
    }
  }

  if (errors.length) note('FAIL', 'console', errors.slice(0, 5).join(' | '))
  else pass('console', 'no page errors on the main tab')
} catch (e) {
  note('FAIL', 'resources-check', e.stack ?? String(e))
} finally {
  await browser?.close().catch(() => {})
  cleanup()
  // The hog's six 300 MB files, not the screenshots.
  for (let i = 1; i <= 6; i++) rmSync(join(work, `w${i}.bin`), { force: true })
}

const fails = findings.filter((f) => f.sev === 'FAIL').length
const warns = findings.filter((f) => f.sev === 'WARN').length
console.log(`\nscreenshots: ${SHOTS}`)
console.log(`=== resources check: ${fails} FAIL, ${warns} WARN ===`)
process.exit(fails > 0 ? 1 : 0)
