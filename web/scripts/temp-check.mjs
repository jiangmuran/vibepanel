// Temporary sessions, in a browser.
//
//   npm run build && (cd .. && go build -o vibepanel ./cmd/vibepanel)
//   npm run check:temp
//
// What the Go tests cannot see: that the sidebar button opens a picker that
// says what temporary means and has nothing to tick; that a picker opened
// from a project has no switch either; that the session lands in one group at
// the top and its workspace is never drawn as a project; that the header
// marks it with a chip and no bar above the terminal, whose card opens by
// itself once per browser, names the rule and the directory, and holds keep
// and delete now; that ending the last session keeps the
// directory and draws an ended row saying when it goes, that the row opens
// it again in the same directory and deletes it now behind a confirm naming
// the directory; that "keep" turns it into a project; the
// pasted-files setting; and all of it on a phone in both themes and both
// languages. The directory is asked of the filesystem, not of the panel.
import { chromium } from 'playwright'
import { spawn, execSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assertFreshBuild } from './lib/fresh.mjs'
import { sweepStaleSockets } from './lib/stale.mjs'
import { answerSignIns } from './lib/signins.mjs'
const BIN = process.argv[2] ?? new URL('../../vibepanel', import.meta.url).pathname
assertFreshBuild(BIN, new URL('../../', import.meta.url).pathname)
sweepStaleSockets((msg) => console.log(`==> ${msg}`))
const SHOTS = process.argv[3] ?? join(tmpdir(), 'vptemp-shots')
mkdirSync(SHOTS, { recursive: true })

const PORT = await new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})
const SOCKET = `vptemp-${process.pid}`
const DATA = mkdtempSync(join(tmpdir(), 'vptemp-'))
// Its own home, for the reason archive-check gives.
const FAKE_HOME = mkdtempSync(join(tmpdir(), 'vptemp-home-'))
const ROOT = join(DATA, 'temp')
const BASE = `http://127.0.0.1:${PORT}`
const USERNAME = 'tempuser'
const PASSWORD = 'a sufficiently long password'

const findings = []
const pageErrors = []
const note = (sev, area, msg) => findings.push({ sev, area, msg })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let serverLog = ''
const server = spawn(BIN, ['serve', '--addr', `127.0.0.1:${PORT}`], {
  env: {
    ...process.env,
    HOME: FAKE_HOME,
    VIBEPANEL_DATA_DIR: join(DATA, 'data'),
    VIBEPANEL_EPHEMERAL_DIR: ROOT,
    VIBEPANEL_TMUX_SOCKET: SOCKET,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
server.stdout.on('data', (d) => (serverLog += d))
server.stderr.on('data', (d) => (serverLog += d))

let browser
let cleanedUp = false
async function cleanup() {
  if (cleanedUp) return
  cleanedUp = true
  try { await browser?.close() } catch { /* already gone */ }
  server.kill('SIGTERM')
  await sleep(500)
  // Only this check's socket, always -- red line 1.
  try { execSync(`tmux -L ${SOCKET} kill-server`, { stdio: 'ignore' }) } catch { /* none */ }
  try { rmSync(DATA, { recursive: true, force: true }) } catch { /* best effort */ }
  try { rmSync(FAKE_HOME, { recursive: true, force: true }) } catch { /* best effort */ }
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => void cleanup().finally(() => process.exit(130)))
}

let cookie = ''
async function api(path, init = {}) {
  const res = await fetch(BASE + path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Origin: BASE,
      ...(cookie ? { Cookie: cookie } : {}),
      ...(init.headers ?? {}),
    },
  })
  if (res.status >= 400) {
    throw new Error(`${init.method ?? 'GET'} ${path} -> ${res.status} ${await res.text()}`)
  }
  return res
}
const json = async (path, init) => (await api(path, init)).json()
// Not the marker that says the directory is the panel's (storage.go).
const workspaces = (root = ROOT) => (existsSync(root) ? readdirSync(root).filter((n) => !n.startsWith('.')) : [])

async function signIn(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-testid="login-form"]').waitFor({ timeout: 10000 })
  await page.locator('[data-testid="auth-username"]').fill(USERNAME)
  await page.locator('[data-testid="auth-password"]').fill(PASSWORD)
  await page.locator('[data-testid="auth-submit"]').click()
  await page.locator('[data-testid="add-ephemeral"]').first().waitFor({ timeout: 10000 })
  await sleep(600)
}

/** Nothing inside `sel` may reach past the viewport's right edge. */
async function fitsWidth(page, sel, area) {
  const over = await page.evaluate((s) => {
    const root = document.querySelector(s)
    if (!root) return ['(missing)']
    const w = document.documentElement.clientWidth
    const out = []
    for (const el of [root, ...root.querySelectorAll('*')]) {
      const r = el.getBoundingClientRect()
      if (r.width > 0 && r.right > w + 1) out.push(`${el.tagName.toLowerCase()}[${el.getAttribute('data-testid') ?? ''}] right=${Math.round(r.right)} > ${w}`)
    }
    return out.slice(0, 5)
  }, sel)
  if (over.length > 0) note('FAIL', area, `${sel} does not fit the screen: ${over.join('; ')}`)
}

/** Where the terminal starts: a bar above it would push this down. */
const terminalTop = (page) =>
  page.evaluate(() => document.querySelector('[data-testid="terminal-area"]')?.getBoundingClientRect().top ?? null)

/** Selects a session in the sidebar by id, opening the drawer on a phone. */
async function selectRow(page, sid) {
  await page.locator(`[data-testid="session-row"][data-session-id="${sid}"]`).click()
  await sleep(500)
}

/** Opens the temporary picker and starts its first profile; returns the new session's id. */
async function startTemp(page, area) {
  const before = new Set((await json('/api/state')).sessions.map((s) => s.id))
  await page.locator('[data-testid="add-ephemeral"]').first().click()
  const picker = page.locator('[data-testid="launch-picker"]')
  await picker.waitFor({ timeout: 5000 })
  await sleep(400) // the panel's entrance, so the screenshot is of the result
  const explain = page.locator('[data-testid="temp-explain"]')
  if (!(await explain.isVisible().catch(() => false))) {
    note('FAIL', area, 'the temporary picker does not say what temporary means')
  } else {
    // Read from the server's setting, not assumed: the default is a day.
    await page.waitForFunction(() => /a day|1 天/.test(document.querySelector('[data-testid="temp-explain"]')?.textContent ?? ''), null, { timeout: 3000 })
      .catch(async () => note('FAIL', area, `the explanation does not say a day: ${JSON.stringify(await explain.innerText())}`))
  }
  if ((await picker.locator('input[type="checkbox"]').count()) !== 0) {
    note('FAIL', area, 'the temporary picker still has something to tick')
  }
  await fitsWidth(page, '[data-testid="launch-picker"]', area)
  await page.screenshot({ path: join(SHOTS, `${area}-picker.png`) })
  await picker.locator('[data-testid="launch-option"]').first().click()
  for (let i = 0; i < 40; i++) {
    const made = (await json('/api/state')).sessions.find((s) => !before.has(s.id) && !s.scratch)
    if (made) {
      await sleep(500)
      return made.id
    }
    await sleep(150)
  }
  throw new Error(`${area}: no session appeared after picking a profile`)
}

try {
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(BASE + '/api/health')).ok) break } catch { /* not up */ }
    await sleep(150)
  }
  const token = /one-time setup token:\s*\n\s*\n\s*(\S+)/.exec(serverLog)?.[1]
  if (!token) throw new Error(`no setup token in the server output:\n${serverLog}`)
  const setup = await api('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify({ token, username: USERNAME, password: PASSWORD }),
  })
  cookie = (setup.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ')
  await api('/api/settings/tour', { method: 'POST' })

  const dirA = mkdtempSync(join(DATA, 'alpha-'))
  const alpha = await json('/api/projects', { method: 'POST', body: JSON.stringify({ path: dirA, name: 'alpha' }) })
  await json('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ projectId: alpha.id, command: ['sleep', '600'], title: 'long job' }),
  })

  browser = await chromium.launch({ headless: true })

  answerSignIns(browser)

  for (const scheme of ['light', 'dark']) {
    const area = `desktop-${scheme}`
    const ctx = await browser.newContext({
      serviceWorkers: 'block',
      viewport: { width: 1280, height: 860 },
      colorScheme: scheme,
      locale: scheme === 'dark' ? 'zh-CN' : 'en-US',
    })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    await signIn(page)

    // ── A project's picker has nothing to tick ─────────────────────────────
    const alphaGroup = page.locator('[data-testid="project-group"]').filter({ hasText: 'alpha' })
    await alphaGroup.hover()
    await alphaGroup.locator('[data-testid="project-new-shell"]').click()
    await page.locator('[data-testid="launch-picker"]').waitFor({ timeout: 5000 })
    if ((await page.locator('[data-testid="launch-picker"] input[type="checkbox"]').count()) !== 0) {
      note('FAIL', area, "a project's picker still has the throwaway switch")
    }
    if ((await page.locator('[data-testid="temp-explain"]').count()) !== 0) {
      note('FAIL', area, "a project's picker explains temporary sessions")
    }
    await page.keyboard.press('Escape')
    await sleep(300)

    // ── Start one ──────────────────────────────────────────────────────────
    const wsBefore = workspaces().length
    const groupsBefore = await page.locator('[data-testid="project-group"]').count()
    const sid = await startTemp(page, area)
    if (workspaces().length !== wsBefore + 1) {
      note('FAIL', area, `no directory under the root: ${workspaces().length} vs ${wsBefore}`)
    }
    const groupEl = page.locator('[data-testid="temp-group"]')
    if (!(await groupEl.isVisible().catch(() => false))) {
      note('FAIL', area, 'no temporary group in the sidebar')
    } else {
      const first = await page.evaluate(() => {
        const nav = document.querySelector('nav')
        const firstSection = nav?.querySelector('section')
        return firstSection?.getAttribute('data-testid')
      })
      if (first !== 'temp-group') note('FAIL', area, `the temporary group is not at the top (first section: ${first})`)
      if ((await groupEl.locator(`[data-session-id="${sid}"]`).count()) !== 1) {
        note('FAIL', area, 'the new session is not in the temporary group')
      }
    }
    if ((await page.locator('[data-testid="project-group"]').count()) !== groupsBefore) {
      note('FAIL', area, 'the workspace is drawn as a project')
    }
    // ── The header's chip, and its card ────────────────────────────────────
    const chip = page.locator('header [data-testid="temp-chip"]')
    const card = page.locator('[data-testid="temp-card"]')
    if ((await page.locator('[data-testid="temp-bar"]').count()) !== 0) note('FAIL', area, 'the bar above the terminal is back')
    if (!(await chip.isVisible().catch(() => false))) note('FAIL', area, 'no temporary chip in the header')
    // The first temporary session in this browser opens the card by itself,
    // without taking the keyboard from the terminal.
    await card.waitFor({ timeout: 3000 }).catch(() => {})
    if (!(await card.isVisible().catch(() => false))) {
      note('FAIL', area, 'the card did not open by itself on the first temporary session')
    } else {
      const text = await card.innerText()
      if (!/a day|1 天/.test(text)) note('FAIL', area, `the card does not say how long it is kept: ${JSON.stringify(text)}`)
      if (!text.includes(ROOT)) note('FAIL', area, `the card does not name the directory: ${JSON.stringify(text)}`)
      if (await card.evaluate((el) => el.contains(document.activeElement))) {
        note('FAIL', area, 'the card took focus when it opened by itself')
      }
      await fitsWidth(page, '[data-testid="temp-card"]', area)
      await page.screenshot({ path: join(SHOTS, `${area}-card-first.png`) })
      // A click on the terminal closes it and still lands.
      await page.locator('[data-testid="terminal-area"]').click({ position: { x: 300, y: 300 } })
      await sleep(500)
      if (await card.isVisible().catch(() => false)) note('FAIL', area, 'a click outside did not close the card')
    }
    // No row is spent on it: the terminal starts where it does for a project's session.
    const tempTop = await terminalTop(page)
    const longJob = (await json('/api/state')).sessions.find((x) => x.title === 'long job')
    await selectRow(page, longJob.id)
    const projTop = await terminalTop(page)
    if (tempTop === null || projTop === null || Math.abs(tempTop - projTop) > 0.5) {
      note('FAIL', area, `the terminal starts at ${tempTop}px on a temporary session and ${projTop}px on a project's`)
    }
    if ((await chip.count()) !== 0) note('FAIL', area, "a project's session has the temporary chip")
    await selectRow(page, sid)
    // Seen once is seen: not on a reload.
    await page.reload()
    await chip.waitFor({ timeout: 10000 }).catch(() => {})
    await sleep(1200)
    if (await card.isVisible().catch(() => false)) note('FAIL', area, 'the card opened by itself again after a reload')
    await page.screenshot({ path: join(SHOTS, `${area}-reloaded.png`) })
    // Pressed, it opens with the keyboard in it, and Escape puts it away.
    await chip.click()
    await card.waitFor({ timeout: 3000 }).catch(() => {})
    await sleep(500)
    if (!(await card.isVisible().catch(() => false))) note('FAIL', area, 'pressing the chip does not open the card')
    else if (!(await card.evaluate((el) => el.contains(document.activeElement)))) note('FAIL', area, 'the card opened from the chip does not have the keyboard')
    await page.screenshot({ path: join(SHOTS, `${area}-card.png`) })
    await page.keyboard.press('Escape')
    await sleep(500)
    if (await card.isVisible().catch(() => false)) note('FAIL', area, 'Escape did not close the card')
    // The workspace's row name is a timestamp nobody chose; nothing on
    // screen may call it that.
    const stamp = /\b\d\d-\d\d \d\d:\d\d\b/.exec(await page.locator('body').innerText())
    if (stamp) note('FAIL', area, `the workspace's internal name is on screen: ${stamp[0]}`)
    await page.screenshot({ path: join(SHOTS, `${area}-session.png`) })

    // ── End it: nothing is deleted, the row says when it will be ─────────
    const projectId = (await json('/api/state')).sessions.find((x) => x.id === sid)?.projectId
    const row = page.locator(`[data-testid="temp-group"] [data-session-id="${sid}"]`)
    await row.hover()
    await row.locator('[data-testid="kill-session"]').click()
    await page.locator('[data-testid="confirm-yes"]').waitFor({ timeout: 3000 })
    await page.locator('[data-testid="confirm-yes"]').click()
    await sleep(1200)
    if (workspaces().length !== wsBefore + 1) note('FAIL', area, 'ending the last session removed the directory')
    const endedRow = page.locator(`[data-testid="temp-ended"][data-project-id="${projectId}"]`)
    if (!(await endedRow.isVisible().catch(() => false))) {
      note('FAIL', area, 'no ended row for the workspace whose session ended')
    } else {
      const when = await endedRow.locator('[data-testid="temp-ended-when"]').innerText()
      if (!/24/.test(when)) note('FAIL', area, `the ended row does not say it goes in 24 hours: ${JSON.stringify(when)}`)
      await fitsWidth(page, '[data-testid="temp-group"]', area)
    }
    await page.screenshot({ path: join(SHOTS, `${area}-ended.png`) })

    // ── Open it again: the ordinary picker, a session in the same directory ─
    await endedRow.locator('[data-testid="temp-reopen"]').click()
    const again = page.locator('[data-testid="launch-picker"]')
    await again.waitFor({ timeout: 5000 })
    if (await page.locator('[data-testid="temp-explain"]').isVisible().catch(() => false)) {
      note('FAIL', area, 'opening an ended session again explains a fresh directory')
    }
    const seen = new Set((await json('/api/state')).sessions.map((x) => x.id))
    await again.locator('[data-testid="launch-option"]').first().click()
    let reopened = null
    for (let i = 0; i < 40 && !reopened; i++) {
      await sleep(250)
      reopened = (await json('/api/state')).sessions.find((x) => !seen.has(x.id) && !x.scratch) ?? null
    }
    if (!reopened || reopened.projectId !== projectId) {
      note('FAIL', area, `opening it again did not start in the same workspace: ${JSON.stringify(reopened)}`)
    } else {
      await sleep(600)
      if (await endedRow.isVisible().catch(() => false)) note('FAIL', area, 'the ended row is still drawn beside its new session')
      if ((await groupEl.locator(`[data-session-id="${reopened.id}"]`).count()) !== 1) {
        note('FAIL', area, 'the reopened session is not in the temporary group')
      }
      await api(`/api/sessions/${reopened.id}`, { method: 'DELETE' })
      await sleep(1000)
    }

    // ── Delete it now: the one confirm, naming the directory ─────────────
    await endedRow.locator('[data-testid="temp-delete"]').click()
    const body = page.locator('[data-testid="confirm-body"]')
    await body.waitFor({ timeout: 3000 })
    await sleep(400)
    if (!(await body.innerText()).includes(ROOT)) {
      note('FAIL', area, `deleting does not name the directory: ${JSON.stringify(await body.innerText())}`)
    }
    await page.screenshot({ path: join(SHOTS, `${area}-delete-confirm.png`) })
    await page.locator('[data-testid="confirm-yes"]').click()
    await sleep(1200)
    if (workspaces().length !== wsBefore) note('FAIL', area, 'the directory survived delete now')
    if (await groupEl.isVisible().catch(() => false)) note('FAIL', area, 'the empty temporary group is still drawn')

    // ── Delete a running one now, from the header ─────────────────────────
    {
      const before = workspaces().length
      const sid3 = await startTemp(page, `${area}-delete`)
      await page.locator('header [data-testid="temp-chip"]').click()
      await page.locator('[data-testid="temp-delete-now"]').click()
      const confirm = page.locator('[data-testid="confirm-body"]')
      await confirm.waitFor({ timeout: 3000 })
      await sleep(400)
      if (!(await confirm.innerText()).includes(ROOT)) {
        note('FAIL', area, `deleting from the header does not name the directory: ${JSON.stringify(await confirm.innerText())}`)
      }
      await page.screenshot({ path: join(SHOTS, `${area}-delete-running-confirm.png`) })
      await page.locator('[data-testid="confirm-yes"]').click()
      await sleep(1500)
      if (workspaces().length !== before) note('FAIL', area, 'the directory survived delete now from the header')
      if ((await json('/api/state')).sessions.some((x) => x.id === sid3)) note('FAIL', area, 'the session survived delete now from the header')
    }

    // ── Keep one ───────────────────────────────────────────────────────────
    const sid2 = await startTemp(page, `${area}-keep`)
    await api(`/api/sessions/${sid2}`, { method: 'PATCH', body: JSON.stringify({ title: `probe ${scheme}` }) })
    await sleep(500)
    await page.locator('header [data-testid="temp-chip"]').click()
    await page.locator('[data-testid="temp-keep"]').click()
    await sleep(1000)
    if (await page.locator('[data-testid="temp-chip"]').isVisible().catch(() => false)) note('FAIL', area, 'the chip is still there after keeping')
    const keptGroup = page.locator('[data-testid="project-group"]').filter({ hasText: `probe ${scheme}` })
    if ((await keptGroup.count()) !== 1) note('FAIL', area, 'the kept workspace is not a project named after its session')
    if (await groupEl.isVisible().catch(() => false)) note('FAIL', area, 'the kept session is still in the temporary group')
    const kept = (await json('/api/state')).projects.find((p) => p.name === `probe ${scheme}`)
    if (!kept || kept.ephemeral) note('FAIL', area, `the kept project is still flagged: ${JSON.stringify(kept)}`)
    await page.screenshot({ path: join(SHOTS, `${area}-kept.png`) })

    await ctx.close()
  }

  // ── The pasted-files setting ─────────────────────────────────────────────
  {
    const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 860 } })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    await signIn(page)
    await page.locator('[data-testid="settings-open"]').click()
    const seven = page.locator('[data-testid="paste-keep-7"]')
    await seven.waitFor({ timeout: 5000 }).catch(() => {})
    if (!(await seven.isChecked().catch(() => false))) {
      note('FAIL', 'paste', 'the pasted-files rule is not shown at its default of 7 days')
    }
    await page.locator('[data-testid="paste-keep-1"]').check()
    await sleep(700)
    if ((await json('/api/settings')).pasteKeepDays !== 1) note('FAIL', 'paste', 'choosing a day did not reach the server')
    await page.locator('[data-testid="paste-keep-1"]').scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(SHOTS, 'paste-setting.png') })
    await ctx.close()
  }

  // ── Ended ones fold under one line once there are two ────────────────────
  // Five ended rows stacked above the projects pushed the work a screen down
  // (「可以折叠一下」). One is drawn as itself; two or more are a line that
  // opens, closed by default, remembered across a reload, and inert while
  // closed so Tab does not walk into buttons nobody can see.
  {
    const area = 'ended-fold'
    const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 860 } })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    await signIn(page)
    const pids = []
    for (let i = 0; i < 3; i++) {
      const sid = await startTemp(page, `${area}-${i}`)
      pids.push((await json('/api/state')).sessions.find((x) => x.id === sid)?.projectId)
      await api(`/api/sessions/${sid}`, { method: 'DELETE' })
      await sleep(600)
    }
    await sleep(800)
    const fold = page.locator('[data-testid="temp-ended-fold"]')
    const rows = page.locator('[data-testid="temp-ended"]')
    const listInert = () => page.evaluate(() => document.querySelector('[data-testid="temp-ended-list"]')?.inert ?? null)
    // Measured as the list's own height: a folded row is clipped, not hidden,
    // and Playwright's isVisible counts a clipped box as shown.
    const anyRowShown = async () =>
      (await page.evaluate(() => document.querySelector('[data-testid="temp-ended-list"]')?.getBoundingClientRect().height ?? 0)) > 1
    if (!(await fold.isVisible().catch(() => false))) {
      note('FAIL', area, 'three ended sessions are not folded under one line')
    } else {
      const label = await fold.innerText()
      if (!/3/.test(label)) note('FAIL', area, `the fold does not say how many: ${JSON.stringify(label)}`)
      if ((await fold.getAttribute('aria-expanded')) !== 'false') note('FAIL', area, 'the fold is not closed by default')
      if (await anyRowShown()) note('FAIL', area, 'an ended row is drawn while the fold is closed')
      if ((await listInert()) !== true) note('FAIL', area, 'the closed fold is not inert: Tab reaches its hidden buttons')
      await fitsWidth(page, '[data-testid="temp-group"]', area)
      await page.screenshot({ path: join(SHOTS, `${area}-closed.png`) })

      await fold.click()
      await sleep(500)
      const listH = await page.evaluate(() => document.querySelector('[data-testid="temp-ended-list"]')?.getBoundingClientRect().height ?? 0)
      const rowsH = await rows.evaluateAll((els) => els.reduce((n, e) => n + e.getBoundingClientRect().height, 0))
      if ((await rows.count()) !== 3 || rowsH < 60 || listH < rowsH) {
        note('FAIL', area, `opening the fold does not show the 3 ended rows (list ${listH}px, rows ${rowsH}px)`)
      }
      if ((await listInert()) !== false) note('FAIL', area, 'the open fold is still inert')
      // The selection pill follows the row the fold pushed down. It is placed
      // on render and the fold moves for 180ms after, so it stayed on the row
      // that slid under it.
      const off = await page.evaluate(() => {
        const row = document.querySelector('[data-testid="session-row"][aria-current="true"]')
        const pill = document.querySelector('[data-testid="selection-pill"]')
        if (!row || !pill) return null
        return Math.abs(row.getBoundingClientRect().top - pill.getBoundingClientRect().top)
      })
      if (off === null || off > 2) note('FAIL', area, `the selection pill is ${off}px off the selected row after the fold opened`)
      await page.screenshot({ path: join(SHOTS, `${area}-open.png`) })

      await page.reload()
      await fold.waitFor({ timeout: 10000 })
      await sleep(500)
      if ((await fold.getAttribute('aria-expanded')) !== 'true') note('FAIL', area, 'the fold forgot it was open across a reload')

      // Down to one: no fold, the row itself.
      await api(`/api/ephemeral/${pids[0]}`, { method: 'DELETE' })
      await api(`/api/ephemeral/${pids[1]}`, { method: 'DELETE' })
      await sleep(1200)
      if (await fold.isVisible().catch(() => false)) note('FAIL', area, 'one ended session is still behind a fold')
      if (!(await rows.first().isVisible().catch(() => false))) note('FAIL', area, 'the one ended session is not drawn')
      else note('PASS', area, 'two or more ended sessions fold under a count, closed and inert by default, remembered; one is drawn as itself')
    }
    for (const pid of pids) await api(`/api/ephemeral/${pid}`, { method: 'DELETE' }).catch(() => {})
    await page.evaluate(() => localStorage.removeItem('vibepanel.tempEndedOpen'))
    await ctx.close()
  }

  // ── Where things go: the storage section, and moving temporary sessions ──
  for (const [w, h, area] of [[1280, 860, 'storage-desktop'], [390, 844, 'storage-phone']]) {
    const ctx = await browser.newContext({
      serviceWorkers: 'block',
      viewport: { width: w, height: h },
      ...(w < 500 ? { hasTouch: true, isMobile: true, locale: 'zh-CN', colorScheme: 'dark' } : {}),
    })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    await page.goto(BASE, { waitUntil: 'domcontentloaded' })
    await page.locator('[data-testid="login-form"]').waitFor({ timeout: 10000 })
    await page.locator('[data-testid="auth-username"]').fill(USERNAME)
    await page.locator('[data-testid="auth-password"]').fill(PASSWORD)
    await page.locator('[data-testid="auth-submit"]').click()
    await page.locator('[data-testid="settings-open"]').first().waitFor({ timeout: 10000 })
    await sleep(500)
    await page.locator('[data-testid="settings-open"]').first().click()
    await page.locator('[data-testid="settings-group-panel"]').click()
    const section = page.locator('[data-section="storage"]')
    await section.waitFor({ timeout: 5000 }).catch(() => {})
    await section.scrollIntoViewIfNeeded().catch(() => {})
    // This machine has its fake home and data directory on one disk, so the
    // disk is said once; the per-row lines are for a machine where they
    // differ, and the Go tests and the monitor's check cover that shape.
    const one = page.locator('[data-testid="storage-one-disk"]')
    const text = await one.innerText().catch(() => '')
    if (!/GiB|MiB/.test(text)) note('FAIL', area, `the storage section does not say which disk: ${JSON.stringify(text)}`)
    if ((await page.locator('[data-testid$="-disk"][data-testid^="storage-"]:not([data-testid="storage-one-disk"])').count()) !== 0) {
      note('FAIL', area, 'one disk is repeated on every row')
    }
    await fitsWidth(page, '[data-section="storage"]', area)
    await sleep(300)
    await page.screenshot({ path: join(SHOTS, `${area}.png`) })

    if (w >= 500) {
      // A directory with somebody's files in it is refused, and says so.
      const busy = join(FAKE_HOME, 'Downloads')
      mkdirSync(busy, { recursive: true })
      writeFileSync(join(busy, 'holiday.jpg'), 'x')
      await page.locator('[data-testid="storage-temp-change"]').click()
      await page.locator('[data-testid="storage-temp-input"]').fill(busy)
      await page.locator('[data-testid="storage-temp-save"]').click()
      const error = page.locator('[data-testid="storage-temp-error"]')
      await error.waitFor({ timeout: 3000 }).catch(() => {})
      if (!(await error.isVisible().catch(() => false))) note('FAIL', area, 'a directory with files in it was not refused on screen')
      if (existsSync(join(busy, '.vibepanel-root'))) note('FAIL', area, 'a refused directory was marked')
      await page.screenshot({ path: join(SHOTS, `${area}-refused.png`) })

      // A new one is taken over, and the next temporary session is made in it.
      const moved = join(FAKE_HOME, 'big disk', 'temp')
      await page.locator('[data-testid="storage-temp-input"]').fill(moved)
      await page.locator('[data-testid="storage-temp-save"]').click()
      await sleep(800)
      const shown = await page.locator('[data-testid="storage-temp-dir"]').innerText().catch(() => '')
      if (shown !== moved) note('FAIL', area, `the temporary-session row shows ${JSON.stringify(shown)} after the move`)
      if (!existsSync(join(moved, '.vibepanel-root'))) note('FAIL', area, 'the new directory was not marked as the panel\'s')
      await page.screenshot({ path: join(SHOTS, `${area}-moved.png`) })
      await page.keyboard.press('Escape')
      await sleep(400)
      const before = workspaces(moved).length
      const sid = await startTemp(page, `${area}-start`)
      if (workspaces(moved).length !== before + 1) note('FAIL', area, `no workspace under the moved root: ${workspaces(moved).join(', ')}`)
      const pid = (await json('/api/state')).sessions.find((x) => x.id === sid)?.projectId
      await api(`/api/sessions/${sid}`, { method: 'DELETE' })
      await api(`/api/ephemeral/${pid}`, { method: 'DELETE' })
      if (workspaces(moved).length !== before) note('FAIL', area, 'delete now left the workspace under the moved root')
      await api('/api/settings/storage/temp', { method: 'PUT', body: JSON.stringify({ dir: '' }) })
    }
    await ctx.close()
  }

  // ── A phone, both themes ─────────────────────────────────────────────────
  for (const scheme of ['light', 'dark']) {
    const area = `phone-${scheme}`
    const phone = await browser.newContext({
      serviceWorkers: 'block',
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      colorScheme: scheme,
      locale: scheme === 'dark' ? 'zh-CN' : 'en-US',
    })
    const p = await phone.newPage()
    p.on('pageerror', (e) => pageErrors.push(String(e)))
    await p.goto(BASE, { waitUntil: 'domcontentloaded' })
    await p.locator('[data-testid="login-form"]').waitFor({ timeout: 10000 })
    await p.locator('[data-testid="auth-username"]').fill(USERNAME)
    await p.locator('[data-testid="auth-password"]').fill(PASSWORD)
    await p.locator('[data-testid="auth-submit"]').click()
    await p.locator('[data-testid="menu-button"]').waitFor({ timeout: 10000 })
    await p.locator('[data-testid="menu-button"]').click()
    await sleep(500)
    const btn = p.locator('[data-testid="add-ephemeral"]')
    const box = await btn.boundingBox()
    if (!box) note('FAIL', area, 'no temporary button in the drawer')
    else if (box.height < 40) note('FAIL', area, `the temporary button is ${box.height}px tall on a phone`)
    const sid = await startTemp(p, area)
    const chip = p.locator('header [data-testid="temp-chip"]')
    const card = p.locator('[data-testid="temp-card"]')
    if (!(await chip.isVisible().catch(() => false))) note('FAIL', area, 'no temporary chip in the header on a phone')
    await fitsWidth(p, 'header', area)
    await card.waitFor({ timeout: 3000 }).catch(() => {})
    if (!(await card.isVisible().catch(() => false))) note('FAIL', area, 'the card did not open by itself on a phone')
    else {
      await sleep(500)
      await fitsWidth(p, '[data-testid="temp-card"]', area)
      for (const id of ['temp-keep', 'temp-delete-now', 'temp-card-close']) {
        const b = await p.locator(`[data-testid="${id}"]`).boundingBox()
        if (!b || b.height < 40) note('FAIL', area, `${id} is ${b?.height}px tall on a phone`)
      }
      await p.screenshot({ path: join(SHOTS, `${area}-card-first.png`) })
      await p.locator('[data-testid="temp-card-close"]').click()
      await sleep(500)
      if (await card.isVisible().catch(() => false)) note('FAIL', area, 'the close button did not close the card on a phone')
    }
    const hb = await p.locator('header').boundingBox()
    if (!hb || hb.height > 64) note('FAIL', area, `the header is ${hb?.height}px tall on a phone with the chip`)
    await p.screenshot({ path: join(SHOTS, `${area}-session.png`) })
    await p.locator('[data-testid="menu-button"]').click()
    await sleep(500)
    await fitsWidth(p, '[data-testid="temp-group"]', area)
    await p.screenshot({ path: join(SHOTS, `${area}-drawer.png`) })
    // Ended, on a phone: the row and its three buttons fit the drawer.
    const pid = (await json('/api/state')).sessions.find((x) => x.id === sid)?.projectId
    await api(`/api/sessions/${sid}`, { method: 'DELETE' })
    await sleep(1000)
    const ended = p.locator(`[data-testid="temp-ended"][data-project-id="${pid}"]`)
    if (!(await ended.isVisible().catch(() => false))) note('FAIL', area, 'no ended row in the drawer')
    else {
      await fitsWidth(p, '[data-testid="temp-group"]', area)
      const del = await ended.locator('[data-testid="temp-delete"]').boundingBox()
      if (!del || del.height < 40) note('FAIL', area, `the delete button is ${del?.height}px tall on a phone`)
    }
    await p.screenshot({ path: join(SHOTS, `${area}-drawer-ended.png`) })
    await api(`/api/ephemeral/${pid}`, { method: 'DELETE' })
    await phone.close()
  }
  // The two kept ones stay -- keeping is the point -- and nothing else does.
  if (workspaces().length !== 2) note('FAIL', 'cleanup', `under the root: ${workspaces().join(', ')}, want the two kept`)
} catch (err) {
  note('FAIL', 'harness', String(err?.stack ?? err))
} finally {
  for (const e of [...new Set(pageErrors)]) note('FAIL', 'js', `uncaught: ${e}`)
  await cleanup()
}

const fails = findings.filter((f) => f.sev === 'FAIL').length
console.log(`\n=== temp check: ${fails} FAIL, ${findings.filter((f) => f.sev === 'WARN').length} WARN ===`)
for (const f of findings) console.log(`[${f.sev}] ${f.area}: ${f.msg}`)
console.log(`\nscreenshots: ${SHOTS}`)
await new Promise((resolve) => process.stdout.write('', resolve))
process.exit(fails > 0 ? 1 : 0)
