// Sharing a session with a person (docs/collab.md), in two browsers.
//
//   npm run build && (cd .. && go build -o vibepanel ./cmd/vibepanel)
//   npm run check:collab
//
// The Go tests hold every route, level and refusal. What they cannot see is
// the two pages a person uses: that the session's title opens a card, that
// the invite dialog makes a link and a code the guest can use and says they
// are shown once; that the guest page asks for the code, takes the invite out
// of the address bar, draws the owner's screen and nothing of the panel;
// that a suggestion reaches the owner's card and, approved, the terminal;
// that keys appear only while the agent waits; that co-drive types at once
// and stops the moment the owner's last page closes; that taking a seat back
// ends the guest's page within seconds; that a used invite is a dead link;
// the Sharing page's list and "take all back"; and all of it fitting a phone
// in both themes, on both sides. What reached the terminal is read from the
// guest's screen, which is the pane, not from what the page says it sent.
import { chromium } from 'playwright'
import { spawn, execSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assertFreshBuild } from './lib/fresh.mjs'
import { sweepStaleSockets } from './lib/stale.mjs'
import { answerSignIns } from './lib/signins.mjs'
const BIN = process.argv[2] ?? new URL('../../vibepanel', import.meta.url).pathname
assertFreshBuild(BIN, new URL('../../', import.meta.url).pathname)
sweepStaleSockets((msg) => console.log(`==> ${msg}`))
const SHOTS = process.argv[3] ?? join(tmpdir(), 'vpcollab-shots')
mkdirSync(SHOTS, { recursive: true })

const PORT = await new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})
const SOCKET = `vpcollab-${process.pid}`
const DATA = mkdtempSync(join(tmpdir(), 'vpcollab-'))
// Its own home, for the reason archive-check gives.
const FAKE_HOME = mkdtempSync(join(tmpdir(), 'vpcollab-home-'))
const BASE = `http://127.0.0.1:${PORT}`
const USERNAME = 'collabowner'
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

/** Nothing inside `sel` may reach past the viewport's right edge. */
async function fitsWidth(page, sel, area) {
  const over = await page.evaluate((s) => {
    const root = document.querySelector(s)
    if (!root) return ['(missing)']
    const w = document.documentElement.clientWidth
    const out = []
    for (const el of [root, ...root.querySelectorAll('*')]) {
      // The terminal pans sideways on a phone on purpose: the owner's grid is
      // wider than the screen by design, inside a box that scrolls. The box
      // itself must fit; what it scrolls is not measured.
      if (el.closest('[data-testid="guest-pan"]') && el.getAttribute('data-testid') !== 'guest-pan') continue
      // The wallpaper's light fields are drawn past the edges on purpose
      // and clipped by the wall, a fixed box the size of the screen, which
      // is itself measured here.
      if (el.closest('[data-testid="guest-wall"]') && el.getAttribute('data-testid') !== 'guest-wall') continue
      const r = el.getBoundingClientRect()
      if (r.width > 0 && r.right > w + 1) out.push(`${el.tagName.toLowerCase()}[${el.getAttribute('data-testid') ?? ''}] right=${Math.round(r.right)} > ${w}`)
    }
    return out.slice(0, 5)
  }, sel)
  if (over.length > 0) note('FAIL', area, `${sel} does not fit the screen: ${over.join('; ')}`)
}

/** Every listed control is at least 40px tall: a finger, not a pointer. */
async function tall(page, ids, area) {
  for (const id of ids) {
    const b = await page.locator(`[data-testid="${id}"]`).first().boundingBox()
    if (!b) note('FAIL', area, `${id} is not on screen`)
    else if (b.height < 40) note('FAIL', area, `${id} is ${Math.round(b.height)}px tall on a phone`)
  }
}

/** The guest's screen as text: what the pane holds, as xterm drew it. */
const screenText = (page) =>
  page.evaluate(() =>
    [...(document.querySelector('[data-testid="guest-screen"] .xterm-rows')?.children ?? [])].map((r) => r.textContent ?? '').join('\n'),
  )

async function until(area, what, fn, ms = 8000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try {
      if (await fn()) return true
    } catch { /* not yet */ }
    await sleep(150)
  }
  note('FAIL', area, what)
  return false
}

async function signIn(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-testid="login-form"]').waitFor({ timeout: 10000 })
  await page.locator('[data-testid="auth-username"]').fill(USERNAME)
  await page.locator('[data-testid="auth-password"]').fill(PASSWORD)
  await page.locator('[data-testid="auth-submit"]').click()
  await page.locator('[data-testid="session-title"]').first().waitFor({ timeout: 15000 })
  await sleep(600)
}

async function openCard(page) {
  const card = page.locator('[data-testid="session-card"]')
  if (!(await card.isVisible().catch(() => false))) {
    await page.locator('[data-testid="session-title"]').click()
    await card.waitFor({ timeout: 3000 })
    await sleep(400)
  }
  return card
}

/** Makes an invite through the dialog; returns { url, code, seat }. */
async function invite(page, area, { label, level, code }) {
  await openCard(page)
  await page.locator('[data-testid="share-open"]').click()
  const dlg = page.locator('[data-testid="share-dialog"]')
  await dlg.waitFor({ timeout: 3000 })
  await sleep(400)
  if (label) await page.locator('[data-testid="share-label"]').fill(label)
  await page.locator(`[data-testid="share-role-${level}"]`).click()
  if (level === 'drive') {
    await sleep(350)
    if (!(await page.locator('[data-testid="drive-warn"]').isVisible())) note('FAIL', area, 'co-drive is chosen and nothing warns')
    const weekOff = await page.locator('[data-testid="share-expiry"] option[value="week"]').isDisabled()
    if (!weekOff) note('FAIL', area, 'a week of co-drive can be chosen')
  }
  if (code) await page.locator('[data-testid="share-code"]').selectOption('yes')
  await fitsWidth(page, '[data-testid="share-dialog"]', area)
  await page.screenshot({ path: join(SHOTS, `${area}-dialog-${level}.png`) })
  await page.locator('[data-testid="share-create"]').click()
  await page.locator('[data-testid="share-link"]').waitFor({ timeout: 5000 })
  await sleep(400)
  const url = (await page.locator('[data-testid="share-link"]').innerText()).trim()
  const digits = code ? (await page.locator('[data-testid="share-code-value"]').innerText()).trim() : ''
  if (!url.startsWith(`${BASE}/c/#`)) note('FAIL', area, `the link is ${url}`)
  if (code && !/^\d{6}$/.test(digits)) note('FAIL', area, `the code is ${JSON.stringify(digits)}`)
  await fitsWidth(page, '[data-testid="share-dialog"]', area)
  await page.screenshot({ path: join(SHOTS, `${area}-dialog-made.png`) })
  // Clicking outside must not lose a link that is shown once.
  await page.mouse.click(5, 5)
  await sleep(300)
  if (!(await dlg.isVisible())) note('FAIL', area, 'a click outside closed the dialog holding a link shown once')
  await page.locator('[data-testid="share-done"]').click()
  await sleep(400)
  const seats = (await json('/api/collab')).seats
  const seat = seats.find((s) => s.label === (label ?? '') && s.claimedAt === 0 && s.level === level)
  if (!seat) note('FAIL', area, `no unopened ${level} seat labelled ${label} on the server`)
  return { url, code: digits, seat: seat?.id }
}

/** A guest opens an invite: the invite page, the code, the seat page. */
async function claimAs(page, area, inv, { wrongFirst = false } = {}) {
  await page.goto(inv.url, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-testid="guest-invite"]').waitFor({ timeout: 8000 })
  await sleep(400)
  if (page.url().includes('#')) note('FAIL', area, `the invite is still in the address bar: ${page.url()}`)
  if (inv.code) {
    if (!(await page.locator('[data-testid="guest-join"]').isDisabled())) note('FAIL', area, 'join is offered before the code is typed')
    if (wrongFirst) {
      const wrong = inv.code === '000000' ? '111111' : '000000'
      await page.locator('[data-testid="guest-code"]').fill(wrong)
      await page.locator('[data-testid="guest-join"]').click()
      await until(area, 'a wrong code says nothing', () => page.locator('[data-testid="guest-error"]').isVisible())
    }
    await page.locator('[data-testid="guest-code"]').fill(inv.code)
  }
  await fitsWidth(page, '[data-testid="guest-invite"]', area)
  await page.screenshot({ path: join(SHOTS, `${area}-invite.png`) })
  await page.locator('[data-testid="guest-join"]').click()
  await page.locator('[data-testid="guest-seat"]').waitFor({ timeout: 8000 }).catch(async (err) => {
    await page.screenshot({ path: join(SHOTS, `${area}-stuck.png`) })
    throw new Error(`${area}: no seat page after joining; the page says ${JSON.stringify(await page.locator('body').innerText())} at ${page.url()}: ${err}`)
  })
  const path = new URL(page.url()).pathname
  if (path !== `/c/${inv.seat}`) note('FAIL', area, `the seat page is at ${path}, want /c/${inv.seat}`)
  await until(area, 'the guest screen never showed the pane', async () => (await screenText(page)).includes('COLLAB-MARK'))
}

async function setLevel(page, seat, level) {
  await openCard(page)
  const row = page.locator(`[data-testid="person-${seat}"]`)
  await row.hover()
  await page.locator(`[data-testid="person-menu-${seat}"]`).click()
  await page.locator(`[data-testid="set-level-${seat}-${level}"]`).click()
  await sleep(400)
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

  const dir = mkdtempSync(join(DATA, 'proj-'))
  const proj = await json('/api/projects', { method: 'POST', body: JSON.stringify({ path: dir, name: 'collab' }) })
  // cat echoes what it is given, so what a guest typed is on the screen,
  // and the mark says the screen is this pane.
  const sess = await json('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ projectId: proj.id, command: ['sh', '-c', 'echo COLLAB-MARK; exec cat'], title: 'shared job' }),
  })
  const sid = sess.id
  const setState = (state) => api(`/api/sessions/${sid}`, { method: 'PATCH', body: JSON.stringify({ state }) })

  browser = await chromium.launch({ headless: true })

  answerSignIns(browser)
  // Every page here reads the guest's screen as DOM text, which only xterm's
  // DOM renderer draws; the guest's page is on WebGL like the owner's now.
  // 'renderer-gpu' below is the one context left on the default.
  const gpuContext = browser.newContext.bind(browser)
  browser.newContext = async (opts) => {
    const c = await gpuContext(opts)
    await c.addInitScript(() => localStorage.setItem('vibepanel.renderer', 'dom'))
    return c
  }
  const watch = (p) => p.on('pageerror', (e) => pageErrors.push(String(e)))

  // ── Owner on a desktop, a guest on a desktop ───────────────────────────
  const ownerCtx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 }, colorScheme: 'light' })
  const owner = await ownerCtx.newPage()
  watch(owner)
  await owner.addInitScript(() => localStorage.setItem('vibepanel.renderer', 'dom'))
  await signIn(owner)

  {
    const area = 'owner-desktop'
    const card = await openCard(owner)
    if (!(await card.innerText()).match(/Not shared|没有分享/)) note('FAIL', area, 'an unshared card does not say so')
    if (await owner.locator('[data-testid="session-shared"]').isVisible().catch(() => false)) note('FAIL', area, 'an unshared title shows a count')
    await owner.screenshot({ path: join(SHOTS, `${area}-card-empty.png`) })
  }

  const ana = await invite(owner, 'owner-desktop', { label: 'Ana', level: 'propose', code: true })
  {
    const area = 'owner-desktop'
    // An invite nobody has opened marks the title, without a number: nobody
    // is watching yet.
    await until(area, 'the title is not marked after an invite', () => owner.locator('[data-testid="session-shared"]').isVisible())
    if (/\d/.test(await owner.locator('[data-testid="session-shared"]').innerText())) note('FAIL', area, 'an unopened invite is counted as somebody watching')
    const card = await openCard(owner)
    if (!(await card.locator(`[data-testid="person-${ana.seat}"]`).isVisible())) note('FAIL', area, 'the invite is not a row on the card')
    if (!(await card.innerText()).match(/Link not opened|还没打开/)) note('FAIL', area, 'an unopened invite does not say so')
    await owner.screenshot({ path: join(SHOTS, `${area}-card-invited.png`) })
    // Escape closes it straight after a click: the card takes focus on
    // opening. Closed, so news about this session is said as a toast; with
    // it open, the card says it.
    await owner.keyboard.press('Escape')
    await sleep(400)
    if (await card.isVisible()) note('FAIL', area, 'Escape did not close the card')
  }

  const guestCtx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 }, colorScheme: 'dark', locale: 'zh-CN' })
  const guest = await guestCtx.newPage()
  watch(guest)
  // What the guest page says about its theme, on the screen socket. A drive
  // seat says it so a takeover hands the agent the guest's palette; any other
  // seat must never say it, because the server closes a socket that sends a
  // frame its seat may not.
  const schemes = []
  guest.on('websocket', (ws) => {
    if (!ws.url().endsWith('/screen')) return
    ws.on('framesent', (f) => {
      if (typeof f.payload !== 'string') return
      try {
        const m = JSON.parse(f.payload)
        if (m.t === 'scheme') schemes.push(m.dark)
      } catch {
        // Not JSON: typing, which is binary anyway.
      }
    })
  })
  {
    const area = 'guest-desktop'
    await claimAs(guest, area, ana, { wrongFirst: true })
    // The guest page is its own root: nothing of the panel loaded.
    const panelBits = await guest.evaluate(() => [...document.querySelectorAll('script[src]')].map((s) => s.getAttribute('src')))
    if (panelBits.some((s) => /\/assets\/index-/.test(s ?? ''))) note('FAIL', area, `the guest page loaded the panel's bundle: ${panelBits}`)
    const cookies = (await guestCtx.cookies()).map((c) => `${c.name}@${c.path}`)
    if (cookies.length !== 1 || !cookies[0].startsWith(`vibepanel_seat@/api/c/v1/${ana.seat}`)) note('FAIL', area, `the guest holds ${cookies.join(', ')}`)
    await until('owner-desktop', 'the owner was not told the invite was opened', () => owner.locator('[data-testid="toast"]').filter({ hasText: /Ana/ }).first().isVisible())
    await openCard(owner)
    await until('owner-desktop', 'the card never showed the guest online', async () => (await owner.locator(`[data-testid="person-${ana.seat}"]`).innerText()).match(/Online|在线/))
    await until('owner-desktop', 'the title does not count the guest who joined', async () => (await owner.locator('[data-testid="session-shared"]').innerText()).includes('1'))
    await fitsWidth(guest, '[data-testid="guest-seat"]', area)
    await guest.screenshot({ path: join(SHOTS, `${area}-propose.png`) })

    // A suggestion: pending on the guest, on the owner's card, approved, typed.
    await guest.locator('[data-testid="guest-input"]').fill('hello-proposal')
    await guest.locator('[data-testid="guest-send"]').click()
    await until(area, 'the suggestion is not shown as waiting', () => guest.locator('[data-testid="guest-proposal"][data-state="pending"]').first().isVisible())
    await until('owner-desktop', 'no pending count on the title', () => owner.locator('[data-testid="session-pending"]').isVisible())
    await openCard(owner)
    const prop = (await json('/api/collab')).proposals.find((p) => p.text === 'hello-proposal')
    if (!prop) note('FAIL', area, 'the suggestion is not on the server')
    else {
      await owner.screenshot({ path: join(SHOTS, 'owner-desktop-card-proposal.png') })
      if ((await screenText(guest)).includes('hello-proposal')) note('FAIL', area, 'a suggestion reached the terminal before it was approved')
      await owner.locator(`[data-testid="approve-${prop.id}"]`).click()
      await until(area, 'the approved suggestion never reached the terminal', async () => (await screenText(guest)).includes('hello-proposal'))
      await until(area, 'the guest was not told it was sent', () => guest.locator('[data-testid="guest-proposal"][data-state="sent"]').first().isVisible())
      if (await owner.locator('[data-testid="session-pending"]').isVisible().catch(() => false)) {
        await sleep(1000)
        if (await owner.locator('[data-testid="session-pending"]').isVisible().catch(() => false)) note('FAIL', 'owner-desktop', 'the pending count stayed after approving')
      }
    }

    // Two lines stay two lines: the box grows rather than flattening them.
    await guest.locator('[data-testid="guest-input"]').fill('first line\nsecond line')
    await guest.locator('[data-testid="guest-send"]').click()
    await until(area, 'a two-line suggestion did not arrive as two lines', async () =>
      (await json('/api/collab')).proposals.some((p) => p.text === 'first line\nsecond line'))
    const two = (await json('/api/collab')).proposals.find((p) => p.text === 'first line\nsecond line')
    if (two) {
      await openCard(owner)
      await owner.locator(`[data-testid="reject-${two.id}"]`).click()
      await sleep(400)
    }

    // A rejected one stays out of the terminal.
    await guest.locator('[data-testid="guest-input"]').fill('rejected-line')
    await guest.locator('[data-testid="guest-send"]').click()
    await sleep(800)
    const rej = (await json('/api/collab')).proposals.find((p) => p.text === 'rejected-line')
    if (rej) {
      await openCard(owner)
      await owner.locator(`[data-testid="reject-${rej.id}"]`).click()
      await until(area, 'the guest was not told it was not sent', () => guest.locator('[data-testid="guest-proposal"][data-state="rejected"]').first().isVisible())
      await sleep(500)
      if ((await screenText(guest)).includes('rejected-line')) note('FAIL', area, 'a rejected suggestion reached the terminal')
    } else note('FAIL', area, 'the second suggestion is not on the server')

    // Keys: folded away while the agent works, there while it waits.
    await setState('working')
    await sleep(2500)
    const keyBox = await guest.locator('[data-testid="guest-keys"]').boundingBox()
    if (!keyBox || keyBox.height > 4) note('FAIL', area, `the answer keys are open while the agent is working (${keyBox?.height}px)`)
    await setState('waiting')
    await until(area, 'the answer keys never opened for a waiting agent', async () => ((await guest.locator('[data-testid="guest-keys"]').boundingBox())?.height ?? 0) > 30)
    await sleep(500)
    await guest.screenshot({ path: join(SHOTS, `${area}-waiting.png`) })
    await guest.locator('[data-testid="guest-key-y"]').click()
    await until(area, 'a key from the guest never reached the pane', async () => /^y\s*$/m.test(await screenText(guest)))

    if (schemes.length) note('FAIL', area, `a seat that may not drive sent its theme (${schemes}); the server closes it for that`)
    // Co-drive: the terminal is a keyboard, as on another device of the
    // owner's, while the owner is here; a desktop has no box to type into.
    await setLevel(owner, ana.seat, 'drive')
    await until(area, 'the guest page did not follow the level change', async () => (await guest.locator('[data-testid="guest-seat"]').getAttribute('data-level')) === 'drive')
    // The guest is on dark and the owner on light: a takeover would leave the
    // agent drawing for the owner's light unless the page says which it is.
    await until(area, 'a drive seat on the dark theme never said so', async () => schemes.at(-1) === true)
    if ((await guest.locator('[data-testid="guest-input"]').count()) > 0) note('FAIL', area, 'a co-drive desktop still has a box to type into')
    await until(area, 'the terminal never took keys for co-drive', async () => (await guest.locator('[data-testid="guest-screen"]').getAttribute('data-typing')) === 'true')
    // Watched from before the first key: a keycap rises from the title and
    // the row for the keys, and lives half a second.
    const toldTyping = owner
      .locator('[data-testid="live-key"]')
      .first()
      .waitFor({ state: 'attached', timeout: 10000 })
      .then(() => true, () => false)
    await guest.locator('[data-testid="guest-screen"]').click()
    await guest.keyboard.type('drive-keys')
    await guest.keyboard.press('Enter')
    await until(area, 'keys typed in the terminal never reached the pane', async () => (await screenText(guest)).split('drive-keys').length >= 3)
    // Ctrl is a key too: Ctrl-U at cat's line throws away what was typed.
    await guest.keyboard.type('half-line')
    await guest.keyboard.press('Control+U')
    await guest.keyboard.type('whole-line')
    await guest.keyboard.press('Enter')
    await until(area, 'Ctrl-U from the guest did not reach the pane as a key', async () => /^whole-line\s*$/m.test(await screenText(guest)))
    await guest.screenshot({ path: join(SHOTS, `${area}-drive.png`) })
    if (!(await toldTyping)) note('FAIL', 'owner-desktop', 'the guest typed and no keycap rose on the owner page')
    // The marks of somebody on the session: the row's pill, the ring.
    {
      const row = owner.locator('[data-testid="session-live"]').first()
      if ((await row.getAttribute('data-mode').catch(() => null)) !== 'type') note('FAIL', 'owner-desktop', `the row of a session a guest types in is marked ${await row.getAttribute('data-mode').catch(() => 'nothing')}`)
      if ((await owner.locator('[data-testid="live-ring"]').getAttribute('data-on')) !== 'true') note('FAIL', 'owner-desktop', 'the terminal a guest is on has no ring')
      await guest.locator('[data-testid="guest-screen"]').click()
      await guest.keyboard.type('marks', { delay: 60 })
      await owner.screenshot({ path: join(SHOTS, 'owner-desktop-live-typing.png') })
      await guest.keyboard.press('Enter')
    }
    const shared = await owner.locator('[data-testid="session-shared"] svg').getAttribute('class')
    if (!/keyboard/.test(shared ?? '')) note('FAIL', 'owner-desktop', `the title does not show that someone can type (${shared})`)

    // Takeover: asked, put in front of the owner, allowed; the grid is the
    // guest's window until the owner takes it back.
    await guest.setViewportSize({ width: 1100, height: 700 })
    await guest.locator('[data-testid="guest-takeover"]').click()
    await until(area, 'asking to take over did not say it waits', async () => (await guest.locator('[data-testid="guest-takeover"]').getAttribute('data-state')) === 'asked')
    const ask = owner.locator(`[data-testid="takeover-ask-${ana.seat}"]`)
    await until('owner-desktop', 'the owner was not asked about the takeover', () => ask.isVisible())
    await owner.screenshot({ path: join(SHOTS, `owner-desktop-takeover-ask.png`) })
    await owner.locator(`[data-testid="takeover-allow-${ana.seat}"]`).click()
    await until(area, 'an allowed takeover did not reach the guest', async () => (await guest.locator('[data-testid="guest-takeover"]').getAttribute('data-state')) === 'on')
    await until(area, 'the guest screen did not fill the window in control', async () => (await guest.locator('[data-testid="guest-pan"]').getAttribute('data-controlling')) === 'true')
    await until('owner-desktop', 'the prompt stayed after it was answered', async () => !(await ask.isVisible()))
    await until('owner-desktop', 'the owner is not offered the grid back on the terminal', () => owner.locator('[data-testid="take-control"]').isVisible())
    await until('owner-desktop', 'the row of a session a guest holds is not marked in control', async () => (await owner.locator('[data-testid="session-live"]').first().getAttribute('data-mode')) === 'control')
    if (!(await owner.locator('[data-testid="session-shared"]').innerText()).includes('Ana')) note('FAIL', 'owner-desktop', 'the title does not name who is in control')
    // The owner's pill names the session's grid, which is now the guest's.
    const sized = async () => (await owner.locator('[data-testid="take-control"]').innerText()).match(/\d+×\d+/)?.[0] ?? ''
    await sleep(600)
    const asGuest = await sized()
    await guest.setViewportSize({ width: 900, height: 650 })
    await until(area, 'the grid did not follow the guest window while in control', async () => (await sized()) !== asGuest, 6000)
    await sleep(500)
    await guest.screenshot({ path: join(SHOTS, `${area}-takeover-on.png`) })
    await openCard(owner)
    await until('owner-desktop', 'the card does not show who is in control', () => owner.locator(`[data-testid="driving-${ana.seat}"]`).isVisible())
    await owner.screenshot({ path: join(SHOTS, `owner-desktop-card-driving.png`) })
    await owner.locator(`[data-testid="take-back-${ana.seat}"]`).click()
    await until(area, 'taking it back did not reach the guest', async () => (await guest.locator('[data-testid="guest-takeover"]').getAttribute('data-state')) === 'none')
    await until(area, 'the guest was not told it was taken back', () => guest.locator('[data-testid="guest-flash"]').isVisible())
    await until('owner-desktop', 'the grid did not come back to the owner window', async () => !(await owner.locator('[data-testid="take-control"]').isVisible()))
    // A theme switched on the guest's page is said again: system (dark here),
    // then light.
    {
      const before = schemes.length
      const themeBtn = guest.locator('[data-testid="guest-theme"]')
      for (let i = 0; i < 3 && schemes.at(-1) !== false; i++) {
        await themeBtn.click()
        await sleep(200)
      }
      if (schemes.length === before || schemes.at(-1) !== false) note('FAIL', area, `switching the guest page to light was not said to the server (${schemes.slice(before)})`)
      while ((await guest.evaluate(() => document.documentElement.dataset.theme ?? '')) !== 'dark') {
        await themeBtn.click()
        await sleep(200)
      }
      await until(area, 'switching back to dark was not said', async () => schemes.at(-1) === true)
    }
    await owner.keyboard.press('Escape')
    // In another session: the guest's keys come to the owner as a card in
    // the corner, which goes back to the session.
    {
      const side = await json('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({ projectId: proj.id, command: ['sh', '-c', 'exec cat'], title: 'side job' }),
      })
      const sideRow = owner.locator('[data-testid="session-row"]', { hasText: 'side job' })
      await until('owner-desktop', 'the second session never reached the sidebar', () => sideRow.isVisible())
      await sideRow.click()
      await until('owner-desktop', 'the second session did not open', async () => (await owner.locator('[data-testid="session-title"]').innerText()).includes('side job'))
      if ((await owner.locator('[data-testid="live-ring"]').getAttribute('data-on')) === 'true') note('FAIL', 'owner-desktop', 'a session nobody else is on wears the ring')
      await guest.locator('[data-testid="guest-screen"]').click()
      await guest.keyboard.type('away-keys', { delay: 40 })
      const card = owner.locator('[data-testid="live-card"]')
      await until('owner-desktop', 'keys in another session showed no card', () => card.isVisible())
      await until('owner-desktop', 'the card does not show what the guest typed', async () => (await owner.locator('[data-testid="live-card-line"]').innerText()).includes('away-keys'))
      await owner.screenshot({ path: join(SHOTS, 'owner-desktop-live-card.png') })
      await owner.locator('[data-testid="live-card-open"]').click()
      await until('owner-desktop', 'the card did not go to the session', async () => (await owner.locator('[data-testid="session-title"]').innerText()).includes('shared job'))
      await until('owner-desktop', 'the card stayed over the session it is about', async () => !(await card.isVisible()))
      // Behind another tab: the title says who is in which session, and
      // stops saying it when the tab is in front again.
      const setHidden = (h) => owner.evaluate((v) => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => v })
        document.dispatchEvent(new Event('visibilitychange'))
      }, h)
      await setHidden(true)
      await guest.keyboard.press('Enter')
      await until('owner-desktop', 'the tab title does not say a guest is in a session', async () => (await owner.title()).includes('Ana'))
      await setHidden(false)
      await until('owner-desktop', 'the tab title kept the guest after the tab came back', async () => !(await owner.title()).includes('Ana'))
      await api(`/api/sessions/${side.id}`, { method: 'DELETE' })
    }
    // Asked again and refused.
    await sleep(400)
    await guest.locator('[data-testid="guest-takeover"]').click()
    await until('owner-desktop', 'the second request was not shown', () => ask.isVisible())
    await owner.locator(`[data-testid="takeover-deny-${ana.seat}"]`).click()
    await until(area, 'a refusal did not reach the guest', async () => (await guest.locator('[data-testid="guest-flash"]').innerText()).match(/没有同意|said no/))
    await guest.setViewportSize({ width: 1440, height: 900 })

    await owner.close()
    await until(area, 'co-drive still takes keys with the owner gone', async () => (await guest.locator('[data-testid="guest-screen"]').getAttribute('data-typing')) === 'false', 10000)
    if ((await guest.locator('[data-testid="guest-takeover"]').isEnabled())) note('FAIL', area, 'a takeover can be asked for with nobody to allow it')
    if (!(await guest.locator('[data-testid="guest-owner"]').getAttribute('data-here')).includes('false')) note('FAIL', area, 'the guest page says the owner is here')
    await guest.screenshot({ path: join(SHOTS, `${area}-drive-away.png`) })
  }

  const owner2 = await ownerCtx.newPage()
  watch(owner2)
  await owner2.goto(BASE, { waitUntil: 'domcontentloaded' })
  await owner2.locator('[data-testid="session-title"]').waitFor({ timeout: 15000 })
  {
    const area = 'guest-desktop'
    await until(area, 'co-drive did not come back with the owner', async () => (await guest.locator('[data-testid="guest-screen"]').getAttribute('data-typing')) === 'true', 10000)
    // Down to view: nothing to press, nothing to type.
    await setLevel(owner2, ana.seat, 'view')
    await until(area, 'the dock stayed after dropping to view', async () => (await guest.locator('[data-testid="guest-dock"]').count()) === 0)
    // Taken back: the page ends by itself.
    await openCard(owner2)
    await owner2.locator(`[data-testid="person-${ana.seat}"]`).hover()
    await owner2.locator(`[data-testid="person-menu-${ana.seat}"]`).click()
    await owner2.locator(`[data-testid="ask-remove-${ana.seat}"]`).click()
    await owner2.locator(`[data-testid="remove-${ana.seat}"]`).click()
    await until(area, 'the guest page did not end when the seat was taken back', async () => (await guest.locator('[data-testid="guest-ended"]').getAttribute('data-why')) === 'revoked', 6000)
    await sleep(700)
    await guest.screenshot({ path: join(SHOTS, `${area}-revoked.png`) })
    // And a reload after it is the same answer, not the panel's sign-in.
    await guest.reload()
    await until(area, 'a reload after revoking shows something else', () => guest.locator('[data-testid="guest-ended"]').isVisible())
    // The used invite, from another browser, is a dead link.
    const other = await browser.newContext({ serviceWorkers: 'block' })
    const op = await other.newPage()
    watch(op)
    await op.goto(ana.url)
    await until(area, 'a used invite opened again', async () => (await op.locator('[data-testid="guest-ended"]').getAttribute('data-why')) === 'gone')
    await other.close()
  }
  await guestCtx.close()

  // ── Phones, both themes, both languages ─────────────────────────────────
  for (const scheme of ['light', 'dark']) {
    const area = `phone-${scheme}`
    const inv = await invite(owner2, 'owner-desktop', { label: `Phone ${scheme}`, level: 'keys', code: false })
    const ctx = await browser.newContext({
      serviceWorkers: 'block',
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      colorScheme: scheme,
      locale: scheme === 'dark' ? 'zh-CN' : 'en-US',
    })
    const p = await ctx.newPage()
    watch(p)
    await claimAs(p, area, inv)
    await setState('working')
    await sleep(2000)
    await fitsWidth(p, '[data-testid="guest-seat"]', area)
    await tall(p, ['guest-stop'], area)
    await p.screenshot({ path: join(SHOTS, `${area}-guest.png`) })
    await setState('waiting')
    await until(area, 'the keys never opened on a phone', async () => ((await p.locator('[data-testid="guest-keys"]').boundingBox())?.height ?? 0) > 30)
    await sleep(400)
    await tall(p, ['guest-key-up', 'guest-key-enter', 'guest-key-1', 'guest-stop'], area)
    await fitsWidth(p, '[data-testid="guest-dock"]', area)
    // The dock is at the foot of the screen, and the screen sits on it.
    const dock = await p.locator('[data-testid="guest-dock"]').boundingBox()
    if (!dock || dock.y + dock.height < 844 - 2) note('FAIL', area, `the dock is not at the foot of the page (${JSON.stringify(dock)})`)
    await p.screenshot({ path: join(SHOTS, `${area}-guest-waiting.png`) })

    // The owner on a phone: the card is a sheet and fits.
    const octx = await browser.newContext({
      serviceWorkers: 'block',
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      colorScheme: scheme,
      locale: scheme === 'dark' ? 'zh-CN' : 'en-US',
    })
    const op = await octx.newPage()
    watch(op)
    await op.addInitScript(() => localStorage.setItem('vibepanel.renderer', 'dom'))
    await signIn(op)
    await fitsWidth(op, 'header', `owner-${area}`)
    await openCard(op)
    await fitsWidth(op, '[data-testid="session-card"]', `owner-${area}`)
    await tall(op, ['share-open', `person-menu-${inv.seat}`], `owner-${area}`)
    await op.screenshot({ path: join(SHOTS, `owner-${area}-card.png`) })
    await op.locator('[data-testid="share-open"]').click()
    await op.locator('[data-testid="share-dialog"]').waitFor({ timeout: 3000 })
    await sleep(400)
    await fitsWidth(op, '[data-testid="share-dialog"]', `owner-${area}`)
    await tall(op, ['share-create'], `owner-${area}`)
    await op.screenshot({ path: join(SHOTS, `owner-${area}-dialog.png`) })
    await octx.close()
    await ctx.close()
  }

  // ── The guest's terminal draws as the owner's does ─────────────────────
  {
    const area = 'renderer-gpu'
    const made = await json(`/api/sessions/${sid}/collab`, {
      method: 'POST',
      body: JSON.stringify({ level: 'drive', expiry: 'hour', label: 'Gpu', code: false, onlyOnline: false }),
    })
    const ctx = await gpuContext({ serviceWorkers: 'block' })
    const p = await ctx.newPage()
    watch(p)
    await p.goto(`${BASE}${made.path}`, { waitUntil: 'domcontentloaded' })
    await p.locator('[data-testid="guest-join"]').click()
    await p.locator('[data-testid="guest-seat"]').waitFor({ timeout: 8000 })
    await sleep(1200)
    const drawn = await p.evaluate(() => {
      const scr = document.querySelector('[data-testid="guest-screen"]')
      return {
        canvas: !!scr?.querySelector('.xterm-screen canvas'),
        rows: !!scr?.querySelector('.xterm-rows'),
        echo: !!scr?.querySelector('[data-testid="local-echo"]'),
        gl: !!document.createElement('canvas').getContext('webgl2'),
      }
    })
    // A browser without WebGL keeps the DOM renderer, which is the fallback
    // working; only a browser that has it and did not use it is a failure.
    if (drawn.gl && !drawn.canvas) note('FAIL', area, 'the guest screen is on the DOM renderer in a browser with WebGL')
    if (!drawn.echo) note('FAIL', area, 'the guest screen has no local echo layer')
    await ctx.close()
    await api(`/api/collab/seats/${made.seat.id}`, { method: 'DELETE' })
  }

  // ── A session that goes while a guest watches ──────────────────────────
  {
    const area = 'session-ends'
    const gone = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ projectId: proj.id, command: ['sh', '-c', 'echo COLLAB-MARK; exec cat'], title: 'short job' }),
    })
    const made = await json(`/api/sessions/${gone.id}/collab`, {
      method: 'POST',
      body: JSON.stringify({ level: 'propose', expiry: 'hour', label: 'Watcher', code: false, onlyOnline: false }),
    })
    const ctx = await browser.newContext({ serviceWorkers: 'block' })
    const p = await ctx.newPage()
    watch(p)
    await claimAs(p, area, { url: `${BASE}${made.path}`, code: '', seat: made.seat.id })
    await p.locator('[data-testid="guest-input"]').fill('a draft nobody sends')
    await api(`/api/sessions/${gone.id}`, { method: 'DELETE' })
    await until(area, 'the guest page did not say the session ended', async () => (await p.locator('[data-testid="guest-ended"]').getAttribute('data-why')) === 'ended', 10000)
    await sleep(700)
    await p.screenshot({ path: join(SHOTS, `${area}.png`) })
    await ctx.close()
  }

  // ── The Sharing page: everyone, and taking it all back ─────────────────
  {
    const area = 'sharing-page'
    const left = (await json('/api/collab')).seats.length
    if (left < 2) note('FAIL', area, `expected the phone seats to remain, have ${left}`)
    await owner2.goto(`${BASE}/sharing`, { waitUntil: 'domcontentloaded' })
    await until(area, 'no list of people on the Sharing page', () => owner2.locator('[data-testid="collab-people"]').isVisible(), 10000)
    await fitsWidth(owner2, '[data-testid="collab-people"]', area)
    await owner2.screenshot({ path: join(SHOTS, `${area}.png`) })
    await owner2.locator('[data-testid="collab-revoke-all"]').click()
    await owner2.locator('[data-testid="confirm-no"]').click()
    await sleep(400)
    if ((await json('/api/collab')).seats.length !== left) note('FAIL', area, 'cancelling "take all back" took something back')
    await owner2.locator('[data-testid="collab-revoke-all"]').click()
    await owner2.locator('[data-testid="confirm-yes"]').click()
    await until(area, 'take all back left seats', async () => (await json('/api/collab')).seats.length === 0)
    await until(area, 'the list stayed after taking all back', async () => (await owner2.locator('[data-testid="collab-people"]').count()) === 0)
  }
} catch (err) {
  note('FAIL', 'harness', String(err?.stack ?? err))
} finally {
  for (const e of [...new Set(pageErrors)]) note('FAIL', 'js', `uncaught: ${e}`)
  await cleanup()
}

const fails = findings.filter((f) => f.sev === 'FAIL').length
console.log(`\n=== collab check: ${fails} FAIL, ${findings.filter((f) => f.sev === 'WARN').length} WARN ===`)
for (const f of findings) console.log(`[${f.sev}] ${f.area}: ${f.msg}`)
console.log(`\nscreenshots: ${SHOTS}`)
await new Promise((resolve) => process.stdout.write('', resolve))
process.exit(fails > 0 ? 1 : 0)
