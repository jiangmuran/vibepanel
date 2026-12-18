// Signed-in devices, driven in real browsers against the real binary.
//
// Several browsers and a program sign in to one panel. What it covers: the
// list in Settings → Account (this browser marked, the address, how each
// signed in, programs under their own heading); a new sign-in arriving as a
// card on the page already open, without taking the focus, and as a row in
// the open list; "It was me" and Sign out on the card, with what the press did
// said in the card before it leaves; a token used for the first time; removing
// a row by pressing twice, with no dialog; signing out the others with and
// without tokens; a token refused on every one of these routes; the card on a
// phone, under the header; reduced motion; and the list and the card at three
// widths in both themes and both languages. That a browser is out is asked of
// the server with that browser's own cookie, never read off the page.

import { chromium } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertFreshBuild } from './lib/fresh.mjs'
import { sweepStaleSockets } from './lib/stale.mjs'
import { findUnreachable } from './lib/overflow.mjs'
import { findUnnamedControls } from './lib/names.mjs'
import { findFadedControls } from './lib/faded.mjs'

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
const SOCKET = `vpdev-${process.pid}`
const BASE = `http://127.0.0.1:${PORT}`
const USERNAME = 'dev'
const PASSWORD = 'devices-check-password-1'
const PHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const FIREFOX_UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0'
const EDGE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0'

const findings = []
const note = (sev, where, msg) => {
  findings.push({ sev, where, msg })
  console.log(`[${sev}] ${where}: ${msg}`)
}
const pass = (where, msg) => console.log(`[ok]   ${where}: ${msg}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(pred, ms = 8000, step = 100) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await pred()) return true
    await sleep(step)
  }
  return false
}

const work = mkdtempSync(join(tmpdir(), 'vpdev-'))
const SHOTS = join(work, 'shots')
mkdirSync(SHOTS, { recursive: true })

let server
let browser
function cleanup() {
  server?.kill('SIGTERM')
  try {
    execFileSync('tmux', ['-L', SOCKET, 'kill-server'], { stdio: 'ignore' })
  } catch {
    /* no server was started */
  }
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    cleanup()
    process.exit(130)
  })
}

try {
  let log = ''
  server = spawn(BIN, ['serve'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: work, VIBEPANEL_DATA_DIR: join(work, 'data'), VIBEPANEL_TMUX_SOCKET: SOCKET, VIBEPANEL_ADDR: `127.0.0.1:${PORT}`, VIBEPANEL_ISOLATION: 'off' },
  })
  server.stdout.on('data', (d) => { log += d })
  server.stderr.on('data', (d) => { log += d })
  let setupToken = ''
  for (let i = 0; i < 60 && !setupToken; i++) {
    await sleep(300)
    setupToken = (/^ {6}([A-Za-z0-9_-]{30,})$/m.exec(log) ?? [])[1] ?? ''
  }
  if (!setupToken) throw new Error(`no setup token in:\n${log}`)

  browser = await chromium.launch({ headless: true })
  const owner = await browser.newContext({ viewport: { width: 1400, height: 950 } })
  const setup = await owner.request.post(`${BASE}/api/auth/setup`, { data: { token: setupToken, username: USERNAME, password: PASSWORD } })
  if (setup.status() !== 201) throw new Error(`setup: ${setup.status()} ${await setup.text()}`)
  await owner.request.post(`${BASE}/api/settings/tour`, { headers: { Origin: BASE } })
  const api = async (ctx, method, path, data, headers = {}) => {
    const res = await ctx.request.fetch(`${BASE}${path}`, { method, data, headers: { Origin: BASE, 'Content-Type': 'application/json', ...headers } })
    const text = await res.text()
    let body = null
    try { body = text ? JSON.parse(text) : null } catch { body = text }
    return { status: res.status(), body }
  }
  // Another browser, signed in: its own cookie jar and what it says it is.
  const signIn = async (userAgent, viewport = { width: 1280, height: 800 }) => {
    const ctx = await browser.newContext({ userAgent, viewport })
    const r = await ctx.request.post(`${BASE}/api/auth/login`, { data: { username: USERNAME, password: PASSWORD }, headers: { Origin: BASE } })
    if (r.status() !== 200) throw new Error(`sign-in as ${userAgent.slice(0, 30)}: ${r.status()} ${await r.text()}`)
    return ctx
  }
  const stillIn = async (ctx) => (await ctx.request.get(`${BASE}/api/state`)).status() === 200

  const page = await owner.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' })
  await page.evaluate(() => localStorage.setItem('vibepanel.lang', 'en'))
  await page.reload({ waitUntil: 'networkidle' })

  const openDevices = async (tab) => {
    await tab.locator('[data-testid="settings-open"]').click()
    await tab.getByTestId('settings-group-account').click()
    return until(() => tab.getByTestId('devices').count().then((n) => n > 0), 6000)
  }
  const rows = (tab) => tab.getByTestId('device-row')
  const rowOf = (tab, name) => rows(tab).filter({ has: tab.getByTestId('device-name').filter({ hasText: name }) })
  const cards = (tab) => tab.getByTestId('new-device')

  // ── alone ───────────────────────────────────────────────────────────────
  if (!(await openDevices(page))) throw new Error('the devices list did not render')
  {
    const n = await rows(page).count()
    const first = rows(page).first()
    const current = await first.getAttribute('data-current')
    const method = (await first.getByTestId('device-method').innerText()).trim()
    const ip = (await first.getByTestId('device-ip').innerText()).trim()
    const active = await first.getByTestId('device-active').count()
    if (n !== 1 || current !== 'true' || method !== 'First setup' || ip !== '127.0.0.1' || !active) {
      note('FAIL', 'alone', `rows ${n}, current ${current}, method "${method}", ip "${ip}", active ${active}`)
    } else pass('alone', 'this browser is listed, marked, with its address and how it signed in')
    if (await first.getByTestId('device-remove').count()) note('FAIL', 'alone', 'this browser offers to sign itself out')
    if (!(await page.getByTestId('devices-alone').count()) || (await page.getByTestId('devices-remove-others').count())) {
      note('FAIL', 'alone', 'with nobody else in, the page still offers to sign the others out')
    }
  }

  // ── a sign-in arrives ───────────────────────────────────────────────────
  // Typed into while it arrives: the card must not take the keyboard.
  await page.locator('[data-testid="settings-close"]').click()
  const focusBefore = await page.evaluate(() => document.activeElement?.tagName ?? '')
  const phone = await signIn(PHONE_UA, { width: 390, height: 844 })
  const arrived = await until(() => cards(page).count().then((n) => n === 1), 5000, 50)
  if (!arrived) {
    note('FAIL', 'card', 'a browser signed in and no card appeared on the page already open')
  } else {
    const card = cards(page).first()
    const said = {
      name: (await card.getByTestId('new-device-name').innerText()).trim(),
      ip: (await card.getByTestId('new-device-ip').innerText()).trim(),
      method: (await card.getByTestId('new-device-method').innerText()).trim(),
      title: (await card.locator('header').innerText()).trim(),
    }
    if (said.name !== 'Safari · iPhone' || said.ip !== '127.0.0.1' || said.method !== 'Password' || said.title !== 'New sign-in') {
      note('FAIL', 'card', `the card says ${JSON.stringify(said)}`)
    } else pass('card', 'a sign-in arrives as a card naming the device, the address and the method')
    const anim = await card.evaluate((el) => getComputedStyle(el).animationName)
    if (!anim.includes('vp-device-drop')) note('FAIL', 'card/motion', `the card's entrance is "${anim}"`)
    await sleep(700)
    await page.screenshot({ path: join(SHOTS, 'card-1400.png') })
    const box = await card.boundingBox()
    const header = await page.locator('header').first().boundingBox()
    if (!box || box.x < 0 || box.x + box.width > 1400 || box.y < (header?.height ?? 0) - 1) {
      note('FAIL', 'card/place', `the card is at ${JSON.stringify(box)}`)
    }
    const focusAfter = await page.evaluate(() => document.activeElement?.tagName ?? '')
    // Nor does pressing one of its buttons: the mouse goes down and the focus
    // stays where the typing was.
    await page.evaluate(() => {
      const probe = document.createElement('input')
      probe.id = 'vp-focus-probe'
      probe.style.cssText = 'position:fixed;left:8px;bottom:8px;width:40px;opacity:0.01'
      document.body.append(probe)
      probe.focus()
    })
    const okBox = await card.getByTestId('new-device-ok').boundingBox()
    await page.mouse.move(okBox.x + okBox.width / 2, okBox.y + okBox.height / 2)
    await page.mouse.down()
    const kept = await page.evaluate(() => document.activeElement?.id === 'vp-focus-probe')
    await page.mouse.move(700, 600)
    await page.mouse.up()
    await page.evaluate(() => document.getElementById('vp-focus-probe')?.remove())
    if (!kept) note('FAIL', 'card/focus', 'pressing a button on the card took the focus from where the typing was')
    if (focusAfter !== focusBefore) note('FAIL', 'card/focus', `the card moved the focus from ${focusBefore} to ${focusAfter}`)
    else pass('card/focus', 'the card took the focus from nothing')

    // "It was me": the card goes, playing its exit, and the browser stays in.
    await card.getByTestId('new-device-ok').click()
    const leavingSeen = await until(() => page.getByTestId('new-device-leaving').count().then((n) => n > 0), 400, 10)
    const gone = await until(async () => (await cards(page).count()) === 0 && (await page.getByTestId('new-device-leaving').count()) === 0, 3000, 50)
    if (!gone) note('FAIL', 'card/mine', 'the card stayed after "It was me"')
    else if (!leavingSeen) note('FAIL', 'card/mine', 'the card vanished without an exit')
    else if (!(await stillIn(phone))) note('FAIL', 'card/mine', '"It was me" signed the browser out')
    else pass('card/mine', '"It was me" takes the card away with an exit and leaves the browser in')
  }

  // VP_DEV_FRAMES=1: the card arriving and leaving, a frame every 40ms, for
  // looking at the motion rather than asserting about it.
  if (process.env.VP_DEV_FRAMES) {
    const frames = async (name, n) => {
      for (let i = 0; i < n; i++) {
        await page.screenshot({ path: join(SHOTS, `frame-${name}-${String(i).padStart(2, '0')}.png`), clip: { x: 1040, y: 40, width: 360, height: 320 } })
        await sleep(25)
      }
    }
    const first = await signIn(EDGE_UA)
    await until(() => cards(page).count().then((n) => n === 1), 5000, 5)
    await frames('in', 8)
    await sleep(600)
    const second = await signIn(FIREFOX_UA)
    await until(() => cards(page).count().then((n) => n === 2), 5000, 5)
    await frames('push', 8)
    await sleep(600)
    await cards(page).first().getByTestId('new-device-remove').click()
    await frames('done', 6)
    await sleep(1300)
    await frames('out', 10)
    await cards(page).first().getByTestId('new-device-ok').click()
    await sleep(500)
    await first.close()
    await second.close()
  }

  // ── a sign-in while the list is open, removed from its card ─────────────
  if (!(await openDevices(page))) throw new Error('the devices list did not render')
  await until(() => rows(page).count().then((n) => n === 2))
  const firefox = await signIn(FIREFOX_UA)
  const newRow = rowOf(page, 'Firefox · Linux')
  if (!(await until(() => newRow.count().then((n) => n === 1), 5000, 50))) {
    note('FAIL', 'list/arrive', 'a sign-in did not appear in the open list')
  } else {
    const marked = await newRow.evaluate((el) => el.closest('.vp-device-row')?.hasAttribute('data-arrived') ?? false)
    const old = await rowOf(page, 'Safari · iPhone').evaluate((el) => el.closest('.vp-device-row')?.hasAttribute('data-arrived') ?? false)
    if (!marked || old) note('FAIL', 'list/arrive', `the new row is marked ${marked}, a row that was already there ${old}`)
    else pass('list/arrive', 'a sign-in appears in the open list, and only it is marked as new')
  }
  {
    const card = cards(page).first()
    if (!(await until(() => cards(page).count().then((n) => n === 1), 5000, 50))) note('FAIL', 'card/remove', 'no card for the second sign-in')
    else {
      await card.getByTestId('new-device-remove').click()
      const said = await until(() => card.getByTestId('new-device-done').count().then((n) => n > 0), 4000, 30)
      const words = said ? (await card.getByTestId('new-device-done').innerText()).trim() : ''
      if (said) {
        await sleep(450)
        await page.screenshot({ path: join(SHOTS, 'card-done-1400.png') })
      }
      const out = await until(async () => !(await stillIn(firefox)), 4000, 100)
      const cleared = await until(async () => (await cards(page).count()) === 0 && (await newRow.count()) === 0, 5000, 100)
      if (!said || words !== 'Signed out') note('FAIL', 'card/remove', `the card did not say what the press did ("${words}")`)
      else if (!out) note('FAIL', 'card/remove', 'the browser removed from the card still gets in')
      else if (!cleared) note('FAIL', 'card/remove', 'the card or the row stayed after the browser was signed out')
      else if (!(await stillIn(phone)) || !(await stillIn(owner))) note('FAIL', 'card/remove', 'signing one browser out took another with it')
      else pass('card/remove', 'Sign out on the card ends that browser, says so, and takes the card and the row away')
    }
  }

  // ── a program ───────────────────────────────────────────────────────────
  const minted = await api(owner, 'POST', '/api/settings/tokens', { name: 'ci' })
  const token = minted.body?.token
  const withToken = (path, method = 'GET', body) =>
    fetch(`${BASE}${path}`, { method, body, headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'curl/8.5.0', 'Content-Type': 'application/json' } })
  if ((await withToken('/api/state')).status !== 200) note('FAIL', 'token', 'the token does not work')
  if (!(await until(() => cards(page).count().then((n) => n === 1), 5000, 50))) {
    note('FAIL', 'token/card', 'a token used for the first time raised no card')
  } else {
    const card = cards(page).first()
    const title = (await card.locator('header').innerText()).trim()
    const name = (await card.getByTestId('new-device-name').innerText()).trim()
    if (title !== 'Token used from a new address' || !name.startsWith('ci · ') || (await card.getAttribute('data-kind')) !== 'api') {
      note('FAIL', 'token/card', `the card says "${title}" about "${name}"`)
    } else pass('token/card', 'a token used from a new address arrives as a card that names it')
    await card.getByTestId('new-device-ok').click()
  }
  await withToken('/api/state')
  await sleep(600)
  if (await cards(page).count()) note('FAIL', 'token/card', 'the same token from the same address raised a second card')
  {
    const row = rows(page).filter({ has: page.locator('[data-testid="device-name"]', { hasText: 'ci · ' }) })
    const ok = await until(() => row.count().then((n) => n === 1), 4000)
    const heading = await page.getByTestId('devices').locator('h4').count()
    const method = ok ? (await row.getByTestId('device-method').innerText()).trim() : ''
    if (!ok || !heading || method !== 'API token') note('FAIL', 'token/row', `row ${ok}, heading ${heading}, method "${method}"`)
    else pass('token/row', 'the token is listed under Programs with where it was used from')
  }
  // The door: a token on these routes, alone and beside nothing else.
  {
    const list = (await api(owner, 'GET', '/api/settings/devices')).body
    const victim = list.find((d) => d.kind === 'browser' && !d.current)
    const codes = [
      (await withToken('/api/settings/devices')).status,
      (await withToken(`/api/settings/devices/${victim.id}`, 'DELETE')).status,
      (await withToken('/api/settings/devices/remove-others', 'POST', '{"tokens":true}')).status,
    ]
    if (codes.some((c) => c !== 403) || !(await stillIn(phone))) note('FAIL', 'door', `a token on the devices routes answered ${codes.join(', ')}`)
    else pass('door', 'a token can neither read the list nor remove anything on it')
  }

  // ── pressing twice ──────────────────────────────────────────────────────
  {
    const row = rowOf(page, 'Safari · iPhone')
    const btn = row.getByTestId('device-remove')
    await btn.scrollIntoViewIfNeeded()
    await btn.click()
    const armed = await until(() => btn.getAttribute('data-phase').then((v) => v === 'armed'), 1500, 30)
    const words = (await btn.innerText()).trim()
    const dialogs = await page.locator('[data-testid="confirm-dialog"]').count()
    if (!armed || !/again/i.test(words) || dialogs || !(await stillIn(phone))) {
      note('FAIL', 'row/arm', `armed ${armed}, words "${words}", dialogs ${dialogs}, still in ${await stillIn(phone)}`)
    } else pass('row/arm', `the first press arms in words and ends nothing: "${words}"`)
    await page.screenshot({ path: join(SHOTS, 'armed-1400.png') })
    await page.keyboard.press('Escape')
    const disarmed = await until(() => btn.getAttribute('data-phase').then((v) => v === 'idle'), 1000, 30)
    if (!disarmed || !(await page.getByTestId('settings-body').count())) note('FAIL', 'row/escape', 'Escape did not disarm, or closed the dialog')
    await btn.dblclick()
    const out = await until(async () => !(await stillIn(phone)), 4000, 100)
    const gone = await until(() => row.count().then((n) => n === 0), 4000, 100)
    if (!out || !gone) note('FAIL', 'row/remove', `the second press: signed out ${out}, row gone ${gone}`)
    else pass('row/remove', 'the second press signs the browser out and the row closes')
  }

  // ── the others, all at once ─────────────────────────────────────────────
  const a = await signIn(EDGE_UA)
  const b = await signIn(PHONE_UA, { width: 390, height: 844 })
  await until(() => cards(page).count().then((n) => n === 2), 5000, 50)
  if ((await cards(page).count()) !== 2) note('FAIL', 'stack', `two sign-ins made ${await cards(page).count()} cards`)
  else {
    await sleep(700)
    await page.screenshot({ path: join(SHOTS, 'stack-1400.png') })
    const boxes = await cards(page).evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map((r) => [r.top, r.bottom]))
    if (boxes[1][0] < boxes[0][1]) note('FAIL', 'stack', `the cards overlap: ${JSON.stringify(boxes)}`)
    else pass('stack', 'two sign-ins are two cards, one under the other')
  }
  {
    await until(() => rows(page).count().then((n) => n === 4))
    const all = page.getByTestId('devices-remove-others')
    await all.scrollIntoViewIfNeeded()
    if (await page.getByTestId('devices-token-note').count()) note('FAIL', 'others', 'the note about tokens shows before the box is ticked')
    await all.click()
    await until(() => all.getAttribute('data-phase').then((v) => v === 'armed'), 1500, 30)
    await all.click()
    const out = await until(async () => !(await stillIn(a)) && !(await stillIn(b)), 5000, 100)
    const left = await until(() => rows(page).count().then((n) => n === 2), 5000, 100)
    const cleared = await until(() => cards(page).count().then((n) => n === 0), 5000, 100)
    if (!out || !left) note('FAIL', 'others', `the others: signed out ${out}, two rows left ${left}`)
    else if (!cleared) note('FAIL', 'others', 'cards stayed for browsers that are no longer signed in')
    else if (!(await stillIn(owner)) || (await withToken('/api/state')).status !== 200) note('FAIL', 'others', 'this browser or the token went too')
    else pass('others', 'signing the others out leaves this browser and the token, and takes their cards')

    const box = page.getByTestId('devices-with-tokens')
    await box.check()
    if (!(await until(() => page.getByTestId('devices-token-note').isVisible(), 1500, 50))) note('FAIL', 'others/tokens', 'ticking the box says nothing about what stops')
    await page.screenshot({ path: join(SHOTS, 'tokens-1400.png') })
    await all.click()
    await until(() => all.getAttribute('data-phase').then((v) => v === 'armed'), 1500, 30)
    await all.click()
    const revoked = await until(async () => (await withToken('/api/state')).status === 401, 5000, 100)
    const alone = await until(() => page.getByTestId('devices-alone').count().then((n) => n > 0), 5000, 100)
    if (!revoked || !alone) note('FAIL', 'others/tokens', `with the box ticked: token revoked ${revoked}, list says alone ${alone}`)
    else pass('others/tokens', 'with the box ticked the token is revoked too, and the list says nobody else is in')
  }
  await page.locator('[data-testid="settings-close"]').click()

  // ── a phone, and no motion ──────────────────────────────────────────────
  for (const [name, opts] of [['phone', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }], ['calm', { viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' }]]) {
    const ctx = await browser.newContext(opts)
    await ctx.request.post(`${BASE}/api/auth/login`, { data: { username: USERNAME, password: PASSWORD }, headers: { Origin: BASE } })
    const tab = await ctx.newPage()
    await tab.goto(`${BASE}/`, { waitUntil: 'networkidle' })
    await cards(page).first().getByTestId('new-device-ok').click().catch(() => {})
    const other = await signIn(FIREFOX_UA)
    if (!(await until(() => cards(tab).count().then((n) => n === 1), 5000, 50))) {
      note('FAIL', name, 'no card')
    } else {
      await sleep(name === 'calm' ? 100 : 700)
      await tab.screenshot({ path: join(SHOTS, `card-${name}.png`) })
      const box = await cards(tab).first().boundingBox()
      const vw = opts.viewport.width
      const head = await tab.locator('header').first().boundingBox()
      const inside = box && box.x >= 0 && box.x + box.width <= vw + 0.5 && box.y >= (head ? head.y + head.height - 1 : 0)
      const buttons = await cards(tab).first().locator('button').evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).every((r) => r.left >= 0 && r.right <= innerWidth && r.height >= 24))
      // Two more behind it: still one card on a phone, saying how many wait,
      // and short enough to leave a sheet's close button under a finger.
      let clear = true
      if (name === 'phone') {
        const more = [await signIn(EDGE_UA), await signIn(PHONE_UA)]
        const counted = await until(() => cards(tab).first().getByTestId('new-device-waiting').innerText().then((s) => /2/.test(s), () => false), 4000, 100)
        if ((await cards(tab).count()) !== 1 || !counted) note('FAIL', 'phone/queue', `three sign-ins on a phone: ${await cards(tab).count()} cards, counted ${counted}`)
        await tab.locator('[data-testid="menu-button"]').click()
        await sleep(500)
        await tab.locator('[data-testid="open-panel-sheet"]').click()
        await sleep(700)
        await tab.screenshot({ path: join(SHOTS, 'card-phone-sheet.png') })
        clear = await tab.evaluate(() => {
          const b = document.querySelector('[data-testid="panel-sheet"] [data-testid="panel-collapse"]')
          if (!b) return false
          const r = b.getBoundingClientRect()
          const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          return top === b || b.contains(top)
        })
        if (!clear) note('FAIL', 'phone/sheet', "the card covers the close button of the sheet opened under it")
        else pass('phone/sheet', 'one card at a time, counting the rest, and a sheet under it can still be closed')
        await tab.locator('[data-testid="panel-sheet"] [data-testid="panel-collapse"]').click().catch(() => {})
        await sleep(500)
        // And with the drawer open, which is drawn over most of what is on a
        // phone: the card's answers have to be the thing a finger lands on.
        // Nothing has broken this; it is here because it is the first place
        // a change to the card's layer would show.
        await tab.locator('[data-testid="menu-button"]').click()
        await sleep(600)
        const reachable = await cards(tab).first().locator('button').evaluateAll((els) => els.every((b) => {
          const r = b.getBoundingClientRect()
          const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          return top === b || b.contains(top)
        }))
        if (!reachable) note('FAIL', 'phone/drawer', "with the drawer open the card's buttons are under it")
        else pass('phone/drawer', 'with the drawer open the card is still on top and can be answered')
        await tab.mouse.click(380, 600).catch(() => {})
        await sleep(500)
        for (const m of more) {
          const list = (await api(ctx, 'GET', '/api/settings/devices')).body
          void m
          for (const d of list) if (d.kind === 'browser' && !d.current && d.label !== 'Firefox · Linux') await api(ctx, 'DELETE', `/api/settings/devices/${d.id}`)
        }
        await until(() => cards(tab).first().getByTestId('new-device-name').innerText().then((s) => s.includes('Firefox'), () => false), 6000, 100)
      }
      if (!inside || !buttons) note('FAIL', name, `the card is at ${JSON.stringify(box)} under a header ending at ${head ? head.y + head.height : '?'}; buttons on screen ${buttons}`)
      else {
        await cards(tab).first().getByTestId('new-device-remove').click()
        const out = await until(async () => !(await stillIn(other)), 4000, 100)
        const gone = await until(async () => (await cards(tab).count()) === 0 && (await tab.getByTestId('new-device-leaving').count()) === 0, 5000, 100)
        if (!out || !gone) note('FAIL', name, `Sign out on the card: signed out ${out}, card gone ${gone}`)
        else pass(name, name === 'phone' ? 'on a phone the card sits under the header, on screen, and works' : 'without motion the card still arrives, answers and leaves')
      }
    }
    await cards(page).first().getByTestId('new-device-ok').click().catch(() => {})
    await api(ctx, 'POST', '/api/auth/logout')
    await ctx.close()
  }

  // ── every size, theme and language ──────────────────────────────────────
  // With something of every kind on the list and a card up.
  await signIn(PHONE_UA, { width: 390, height: 844 })
  await signIn(EDGE_UA)
  const t2 = (await api(owner, 'POST', '/api/settings/tokens', { name: 'a-rather-long-name-for-a-deploy-token' })).body.token
  await fetch(`${BASE}/api/state`, { headers: { Authorization: `Bearer ${t2}`, 'User-Agent': 'curl/8.5.0' } })
  await api(owner, 'POST', '/api/settings/tokens', { name: 'cli' })
  for (const lang of ['zh', 'en']) {
    for (const theme of ['light', 'dark']) {
      for (const [w, h] of [[390, 844], [820, 1000], [1400, 950]]) {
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
        // A card, over the page and then over the dialog.
        const extra = await signIn(FIREFOX_UA)
        await until(() => cards(tab).count().then((n) => n === 1), 5000, 50)
        await sleep(700)
        await tab.screenshot({ path: join(SHOTS, `card-${lang}-${theme}-${w}.png`) })
        const card = await cards(tab).first().boundingBox()
        if (!card || card.x < 0 || card.x + card.width > w + 0.5) note('FAIL', where, `the card is off the screen: ${JSON.stringify(card)}`)
        const clipped = await cards(tab).first().locator('button, [data-testid="new-device-name"]').evaluateAll((els) =>
          els.filter((el) => el.tagName === 'BUTTON' && el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent))
        if (clipped.length) note('FAIL', where, `words cut off on the card: ${clipped.join(', ')}`)
        await cards(tab).first().getByTestId('new-device-ok').click()
        if (!(await openDevices(tab))) {
          note('FAIL', where, 'the list did not render')
          await ctx.close()
          continue
        }
        await tab.locator('[data-section="devices"]').scrollIntoViewIfNeeded()
        await until(() => rows(tab).count().then((n) => n >= 6), 5000)
        // The widest a row gets: armed.
        const btn = tab.getByTestId('device-remove').first()
        await btn.click()
        const fits = await tab.evaluate(() => {
          const b = document.querySelector('[data-testid="device-remove"][data-phase="armed"]')
          const body = document.querySelector('[data-testid="settings-body"]')
          if (!b || !body) return null
          const r = b.getBoundingClientRect()
          const c = body.getBoundingClientRect()
          return r.left >= c.left - 1 && r.right <= c.right + 1 && b.scrollWidth <= b.clientWidth + 1
        })
        if (fits !== true) note('FAIL', where, `the armed button does not fit the dialog (${fits})`)
        await tab.screenshot({ path: join(SHOTS, `list-${lang}-${theme}-${w}.png`) })
        await tab.keyboard.press('Escape')
        const body = tab.getByTestId('settings-body')
        const overflowX = await body.evaluate((el) => el.scrollWidth > el.clientWidth + 1)
        if (overflowX) note('FAIL', where, 'the list is wider than the dialog body')
        const { examined, found } = await findUnreachable(tab, sleep)
        if (examined < 20) note('FAIL', where, `the overflow scan measured ${examined} elements`)
        else if (found.length) note('FAIL', where, `unreachable content: ${found.slice(0, 5).join(' | ')}`)
        const unnamed = await findUnnamedControls(tab)
        if (unnamed.length) note('FAIL', where, `controls with no name: ${unnamed.slice(0, 5).join(', ')}`)
        const faded = await findFadedControls(tab)
        if (faded.length) note('FAIL', where, `faded controls: ${faded.slice(0, 5).join(', ')}`)
        if (tabErrors.length) note('FAIL', where, `errors: ${tabErrors.slice(0, 3).join(' | ')}`)
        if (fits === true && !overflowX && !found.length && !unnamed.length && !faded.length && !tabErrors.length && !clipped.length) pass(where, 'clean')
        // Leave the list as it was for the next size.
        const mine = (await api(ctx, 'GET', '/api/settings/devices')).body
        for (const d of mine) {
          if (d.kind === 'browser' && !d.current && d.label === 'Firefox · Linux') await api(ctx, 'DELETE', `/api/settings/devices/${d.id}`)
        }
        await api(ctx, 'POST', '/api/auth/logout')
        await extra.close()
        await ctx.close()
      }
    }
  }

  if (errors.length) note('FAIL', 'console', errors.slice(0, 5).join(' | '))
  else pass('console', 'no page errors on the main tab')
} catch (e) {
  note('FAIL', 'devices-check', e.stack ?? String(e))
} finally {
  await browser?.close().catch(() => {})
  cleanup()
}

const fails = findings.filter((f) => f.sev === 'FAIL').length
const warns = findings.filter((f) => f.sev === 'WARN').length
console.log(`\nscreenshots: ${SHOTS}`)
console.log(`=== devices check: ${fails} FAIL, ${warns} WARN ===`)
process.exit(fails > 0 ? 1 : 0)
