// Dragging in the sidebar, in a browser: a project among projects and a
// session into another project, with a mouse, a finger and the keyboard.
//
//   npm run build && (cd .. && go build -o vibepanel ./cmd/vibepanel)
//   npm run check:drag
//
// What the unit tests of sidebarDrag.ts cannot see: that a press becomes a
// lift and a lift a drop on a real page, that a finger still scrolls the list
// and holding it lifts instead, that Escape puts things back, that the
// keyboard can do all of it -- and, asked of the server after a reload rather
// than of the screen, that what was dropped is what is stored.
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
const SHOTS = process.argv[3] ?? join(tmpdir(), 'vpdrag-shots')
mkdirSync(SHOTS, { recursive: true })

const PORT = await new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})
const SOCKET = `vpdrag-${process.pid}`
const DATA = mkdtempSync(join(tmpdir(), 'vpdrag-'))
// A home of its own, so nothing here can reach a real agent's config.
const FAKE_HOME = mkdtempSync(join(tmpdir(), 'vpdrag-home-'))
const BASE = `http://127.0.0.1:${PORT}`
const USERNAME = 'dragger'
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

/** The order and grouping the server holds: what a reload will draw. */
async function stored() {
  const st = await json('/api/state')
  const names = new Map(st.projects.map((p) => [p.id, p.name]))
  return {
    order: st.projects.filter((p) => !p.ephemeral).map((p) => p.name),
    groupOf: (title) => names.get(st.sessions.find((s) => s.title === title)?.projectId) ?? null,
  }
}

const drawnOrder = (page) =>
  page.$$eval('[data-testid="project-group"]', (els) =>
    els.map((el) => el.querySelector('[data-testid="inline-name"]')?.textContent?.trim() ?? ''),
  )
const drawnGroupOf = (page, title) =>
  page.evaluate((t) => {
    const row = [...document.querySelectorAll('[data-testid="session-row"]')].find((r) => r.textContent?.includes(t))
    return row?.closest('[data-testid="project-group"]')?.querySelector('[data-testid="inline-name"]')?.textContent?.trim() ?? null
  }, title)
const group = (page, name) =>
  page.locator('[data-testid="project-group"]').filter({ has: page.locator('[data-testid="inline-name"]', { hasText: new RegExp(`^${name}$`) }) })
const row = (page, title) => page.locator('[data-testid="session-row"]').filter({ hasText: title })

/** Nothing a drag drew may be left behind once it is over. */
async function nothingLeftOver(page, area) {
  const left = await page.evaluate(() => {
    const out = []
    for (const el of document.querySelectorAll('[data-drag-project], [data-drag-session], [data-drag-header], .vp-pill')) {
      if (el.style.translate) out.push(`${el.getAttribute('data-drag-project') ?? el.getAttribute('data-drag-session') ?? el.getAttribute('data-drag-header') ?? 'pill'} translate=${el.style.translate}`)
    }
    for (const el of document.querySelectorAll('[data-lifted], [data-lifted-unit]')) out.push(`${el.tagName} still lifted`)
    for (const el of document.querySelectorAll('[data-testid="drag-slot"], [data-testid="drag-zone"]')) {
      if (el.dataset.on === 'true') out.push(`${el.dataset.testid} still shown`)
    }
    if (document.documentElement.hasAttribute('data-vp-dragging')) out.push('the page still says it is dragging')
    return out
  })
  if (left.length > 0) note('FAIL', area, `left behind after the drag: ${left.join('; ')}`)
}

async function center(locator) {
  const b = await locator.boundingBox()
  if (!b) throw new Error('no box')
  return { x: b.x + b.width / 2, y: b.y + b.height / 2, box: b }
}

/**
 * A mouse drag in steps, with `mid` run while it is still held. Each step is
 * a frame or so apart, as a hand is: the drag draws on animation frames.
 */
async function mouseDrag(page, from, to, mid) {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  const steps = 16
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps)
    await sleep(16)
  }
  await sleep(250)
  if (mid) await mid()
  await page.mouse.up()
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

  const ids = {}
  for (const name of ['alpha', 'bravo', 'charlie']) {
    const p = await json('/api/projects', { method: 'POST', body: JSON.stringify({ path: mkdtempSync(join(DATA, `${name}-`)), name }) })
    ids[name] = p.id
    for (const n of ['one', 'two']) {
      await json('/api/sessions', { method: 'POST', body: JSON.stringify({ projectId: p.id, command: ['sleep', '900'], title: `${name} ${n}` }) })
    }
  }
  // A manual order to start from, so every assertion below compares against
  // a known arrangement rather than whatever activity made of it.
  await api('/api/projects/reorder', { method: 'POST', body: JSON.stringify({ ids: [ids.alpha, ids.bravo, ids.charlie] }) })
  // A temporary session: its row must not lift, and its workspace is not a
  // place a session can be put.
  const temp = await json('/api/ephemeral', { method: 'POST', body: '{}' })
  await json('/api/sessions', { method: 'POST', body: JSON.stringify({ projectId: temp.id, command: ['sleep', '900'], title: 'scratchpad' }) })

  browser = await chromium.launch({ headless: true })

  answerSignIns(browser)
  const cookies = cookie.split('; ').map((c) => {
    const at = c.indexOf('=')
    return { name: c.slice(0, at), value: c.slice(at + 1), url: BASE }
  })
  const open = async (opts) => {
    const ctx = await browser.newContext({ serviceWorkers: 'block', ...opts })
    await ctx.addCookies(cookies)
    const page = await ctx.newPage()
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    await page.goto(BASE, { waitUntil: 'domcontentloaded' })
    // A phone lands on the session with the list behind the menu button.
    await page.locator('[data-testid="project-group"], [data-testid="menu-button"]').first().waitFor({ timeout: 10000 })
    // Past the first second and a half, in which the list does not slide
    // (flip.ts, SETTLE_MS): the drop's slide is one of the things checked.
    await sleep(1800)
    return { ctx, page }
  }

  // ── A mouse, light ───────────────────────────────────────────────────────
  {
    const { ctx, page } = await open({ viewport: { width: 1280, height: 860 }, colorScheme: 'light' })
    const area = 'mouse'

    // A server a long way off, for the first drop only. Here it answers in a
    // few milliseconds, inside any window this could wait for, and a list
    // that only redraws when the snapshot arrives looked drawn at once.
    let slowOnce = true
    await page.route('**/api/projects/reorder', async (r) => {
      if (slowOnce) {
        slowOnce = false
        await sleep(700)
      }
      await r.continue()
    })

    // charlie by its grip, to the top.
    const charlie = group(page, 'charlie')
    await charlie.hover()
    const grip = await center(charlie.locator('[data-testid="project-grip"]'))
    const alphaHead = await center(group(page, 'alpha').locator('[data-drag-header]'))
    let sawSlot = false
    let sawFold = false
    let letGoAt = 0
    const charlieHead = charlie.locator('[data-drag-header]')
    await mouseDrag(page, grip, { x: grip.x + 30, y: alphaHead.y - 4 }, async () => {
      sawSlot = await page.locator('[data-testid="drag-slot"][data-on="true"]').count() === 1
      sawFold = await charlie.locator('[data-testid="project-folded-count"]').isVisible().catch(() => false)
      if (await charlie.locator('[data-drag-header][data-lifted]').count() !== 1) {
        note('FAIL', area, 'the project under the pointer is not drawn lifted')
      }
      // What it passes moves aside, rather than a line appearing between.
      const aside = await group(page, 'alpha').evaluate((el) => el.style.translate)
      if (!aside) note('FAIL', area, 'alpha did not move aside for charlie')
      await page.screenshot({ path: join(SHOTS, 'desktop-light-project-mid.png') })
      letGoAt = await charlieHead.evaluate((el) => el.getBoundingClientRect().top)
    })
    // The slide starts from where it was let go. Measured from its layout
    // box instead, FLIP still animates -- from the bottom of the list, where
    // charlie was before it was lifted, so it leaves the pointer and comes
    // back up: an animation that passes "did it slide" and looks broken.
    const firstFrame = await charlieHead.evaluate((el) => el.getBoundingClientRect().top)
    if (Math.abs(firstFrame - letGoAt) > 24) {
      note('FAIL', area, `the dropped project's slide started at y=${Math.round(firstFrame)}, not where it was let go (y=${Math.round(letGoAt)})`)
    }
    if (!sawSlot) note('FAIL', area, 'no slot showed where the project would land')
    if (!sawFold) note('FAIL', area, 'the lifted project was not carried folded')
    // Drawn where it was dropped at once, not after a round trip: a list
    // that snaps back and then jumps reads as a drop that failed.
    await sleep(60)
    const soon = await drawnOrder(page)
    if (soon[0] !== 'charlie') note('FAIL', area, `60ms after the drop the list draws ${JSON.stringify(soon)}; the drop is not drawn until the server answers`)
    const slid = await page.locator(`[data-drag-header="${ids.charlie}"]`).evaluate((el) =>
      el.getAnimations().some((a) => a.id === 'vp-flip'))
    if (!slid) note('FAIL', area, 'the dropped project jumped into place instead of sliding from where it was let go')
    await sleep(900)
    await nothingLeftOver(page, area)
    let s = await stored()
    if (s.order.join(' ') !== 'charlie alpha bravo') note('FAIL', area, `dragging charlie to the top stored ${JSON.stringify(s.order)}`)

    // alpha by its name, not its grip, down below bravo: the downward arm.
    const alphaName = await center(group(page, 'alpha').locator('[data-drag-header] [data-testid="inline-name"]'))
    const bravoBox = await group(page, 'bravo').boundingBox()
    await mouseDrag(page, alphaName, { x: alphaName.x, y: bravoBox.y + bravoBox.height - 4 })
    await sleep(1000)
    await nothingLeftOver(page, area)
    s = await stored()
    if (s.order.join(' ') !== 'charlie bravo alpha') note('FAIL', area, `dragging alpha by its name below bravo stored ${JSON.stringify(s.order)}`)

    // Escape while held puts it back, and nothing is stored.
    const bravoGrip = group(page, 'bravo')
    await bravoGrip.hover()
    const bg = await center(bravoGrip.locator('[data-testid="project-grip"]'))
    const top = await center(group(page, 'charlie').locator('[data-drag-header]'))
    await mouseDrag(page, bg, { x: bg.x, y: top.y - 6 }, async () => {
      await page.keyboard.press('Escape')
      await sleep(100)
    })
    await sleep(900)
    await nothingLeftOver(page, `${area}-escape`)
    s = await stored()
    if (s.order.join(' ') !== 'charlie bravo alpha') note('FAIL', `${area}-escape`, `Escape did not cancel: stored ${JSON.stringify(s.order)}`)
    if ((await drawnOrder(page)).join(' ') !== 'charlie bravo alpha') note('FAIL', `${area}-escape`, `Escape did not put it back on screen: ${JSON.stringify(await drawnOrder(page))}`)

    // A flick: lifted, carried and let go with no frame drawn in between. The
    // drop used to commit the plan of the last frame, which was none, and the
    // project went nowhere (render-check found it, with a 12-step drag).
    const flick = async (name, to) => {
      const g = group(page, name)
      await g.hover()
      const at = await center(g.locator('[data-testid="project-grip"]'))
      await page.mouse.move(at.x, at.y)
      await page.mouse.down()
      await page.mouse.move(to.x, to.y, { steps: 3 })
      await page.mouse.up()
      await sleep(1000)
    }
    const charlieTop = await center(group(page, 'charlie').locator('[data-drag-header]'))
    await flick('alpha', { x: charlieTop.x, y: charlieTop.y - 10 })
    s = await stored()
    if (s.order.join(' ') !== 'alpha charlie bravo') note('FAIL', `${area}-flick`, `a quick flick of alpha to the top stored ${JSON.stringify(s.order)}`)
    const lastBox = await group(page, 'bravo').boundingBox()
    await flick('alpha', { x: charlieTop.x, y: lastBox.y + lastBox.height + 10 })
    await nothingLeftOver(page, `${area}-flick`)
    s = await stored()
    if (s.order.join(' ') !== 'charlie bravo alpha') note('FAIL', `${area}-flick`, `a quick flick of alpha back to the end stored ${JSON.stringify(s.order)}`)

    // The same flick inside one task, so no frame can be drawn between the
    // lift and the drop however fast the machine is. Playwright's own moves
    // each wait on the page, and a frame usually slips in between them.
    await group(page, 'alpha').hover()
    const alphaGrip = await center(group(page, 'alpha').locator('[data-testid="project-grip"]'))
    await page.evaluate(({ from, to }) => {
      const grip = document.elementFromPoint(from.x, from.y)
      const ev = (type, at) => new PointerEvent(type, {
        bubbles: true, cancelable: true, composed: true, pointerId: 7, isPrimary: true,
        pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: at.x, clientY: at.y,
      })
      grip.dispatchEvent(ev('pointerdown', from))
      grip.dispatchEvent(ev('pointermove', { x: from.x, y: from.y - 10 }))
      grip.dispatchEvent(ev('pointermove', to))
      grip.dispatchEvent(ev('pointerup', to))
    }, { from: alphaGrip, to: { x: alphaGrip.x, y: charlieTop.y - 10 } })
    await sleep(1000)
    await nothingLeftOver(page, `${area}-flick`)
    s = await stored()
    if (s.order.join(' ') !== 'alpha charlie bravo') note('FAIL', `${area}-flick`, `a flick inside one frame stored ${JSON.stringify(s.order)}; the drop was decided before the pointer got there`)
    await flick('alpha', { x: charlieTop.x, y: lastBox.y + lastBox.height + 10 })
    s = await stored()
    if (s.order.join(' ') !== 'charlie bravo alpha') note('FAIL', `${area}-flick`, `the second flick back to the end stored ${JSON.stringify(s.order)}`)

    // A session into another project.
    const one = await center(row(page, 'alpha one'))
    const charlieBox = await group(page, 'charlie').boundingBox()
    let sawZone = false
    await mouseDrag(page, one, { x: one.x, y: charlieBox.y + charlieBox.height / 2 }, async () => {
      sawZone = await page.locator('[data-testid="drag-zone"][data-on="true"]').count() === 1
      if (await group(page, 'charlie').locator('[data-drop-target]').count() !== 1) {
        note('FAIL', area, 'the project a session is over does not say so')
      }
      if (await row(page, 'alpha one').evaluate((el) => !el.hasAttribute('data-lifted'))) {
        note('FAIL', area, 'the session under the pointer is not drawn lifted')
      }
      // The card itself names where it goes: over a short group it covers
      // the header that would otherwise say so.
      const into = (await row(page, 'alpha one').locator('[data-testid="drag-into"]').textContent().catch(() => ''))?.trim()
      if (into !== 'charlie') note('FAIL', area, `the lifted session names ${JSON.stringify(into)} as where it goes, not charlie`)
      await page.screenshot({ path: join(SHOTS, 'desktop-light-session-mid.png') })
    })
    if (!sawZone) note('FAIL', area, 'no outline showed the project the session would go into')
    await sleep(60)
    if ((await drawnGroupOf(page, 'alpha one')) !== 'charlie') note('FAIL', area, 'a dropped session is not drawn in its new project at once')
    await sleep(1000)
    await nothingLeftOver(page, area)
    s = await stored()
    if (s.groupOf('alpha one') !== 'charlie') note('FAIL', area, `dragging "alpha one" into charlie stored it in ${s.groupOf('alpha one')}`)

    // Dropped back over its own project: nothing changes.
    // Let go over the row itself, which is where the click a press ends in
    // lands: a lift is not a click, so the selection must not follow it.
    const selected = () => page.locator('[data-testid="session-row"][aria-current="true"] [data-testid="inline-name"]').textContent().catch(() => null)
    // Chosen, not inherited: which row a fresh page selects depends on the
    // sessions' states, and if it is the row being dragged there is no
    // change to see.
    await row(page, 'bravo one').click()
    await sleep(400)
    const wasSelected = await selected()
    const two = await center(row(page, 'alpha two'))
    await mouseDrag(page, two, { x: two.x, y: two.y + 6 })
    await sleep(800)
    s = await stored()
    if (s.groupOf('alpha two') !== 'alpha') note('FAIL', area, 'a session let go over its own project moved')
    if (wasSelected === 'alpha two') note('WARN', area, 'the release-is-not-a-click case needs another session selected')
    else if ((await selected()) !== wasSelected) note('FAIL', area, `letting go of a dragged row clicked it: the selection went from ${wasSelected} to ${await selected()}`)

    // A temporary session does not lift and does not move.
    const tmp = await center(row(page, 'scratchpad'))
    const target = await group(page, 'bravo').boundingBox()
    await mouseDrag(page, tmp, { x: tmp.x, y: target.y + 10 }, async () => {
      if (await page.locator('[data-lifted]').count() !== 0) note('FAIL', area, 'a temporary session lifted')
    })
    await sleep(800)
    const st = await json('/api/state')
    if (st.sessions.find((x) => x.title === 'scratchpad')?.projectId !== temp.id) note('FAIL', area, 'a temporary session was moved out of its workspace')

    // A click is still a click.
    await row(page, 'bravo two').click()
    await sleep(400)
    if ((await row(page, 'bravo two').getAttribute('aria-current')) !== 'true') note('FAIL', area, 'clicking a session no longer selects it')

    // ── The keyboard ───────────────────────────────────────────────────────
    const ka = 'keyboard'
    // charlie, now first, to the last place: Enter, Down, Down, Enter.
    await page.locator(`[data-drag-grip="${ids.charlie}"]`).focus()
    await page.keyboard.press('Enter')
    await sleep(200)
    if (await page.locator('[data-drag-header][data-lifted]').count() !== 1) note('FAIL', ka, 'Enter on a grip did not lift the project')
    const said = (await page.locator('[data-testid="drag-said"]').textContent())?.trim() ?? ''
    if (!said) note('FAIL', ka, 'lifting from the keyboard said nothing to a screen reader')
    await page.keyboard.press('ArrowDown')
    await sleep(120)
    await page.keyboard.press('ArrowDown')
    await sleep(300)
    await page.screenshot({ path: join(SHOTS, 'desktop-light-keyboard-mid.png') })
    await page.keyboard.press('Enter')
    await sleep(1000)
    await nothingLeftOver(page, ka)
    s = await stored()
    if (s.order.join(' ') !== 'bravo alpha charlie') note('FAIL', ka, `Enter, Down, Down, Enter on charlie stored ${JSON.stringify(s.order)}`)
    const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-drag-grip'))
    if (focused !== ids.charlie) note('FAIL', ka, 'the focus did not stay on the project that was moved')

    // A session: Alt+Shift+Down takes it to the next project.
    await row(page, 'bravo one').focus()
    await page.keyboard.press('Alt+Shift+ArrowDown')
    await sleep(250)
    await page.keyboard.press('Enter')
    await sleep(1000)
    s = await stored()
    if (s.groupOf('bravo one') !== 'alpha') note('FAIL', ka, `Alt+Shift+Down, Enter on "bravo one" stored it in ${s.groupOf('bravo one')}`)

    // And Escape puts it back.
    await row(page, 'bravo two').focus()
    await page.keyboard.press('Alt+Shift+ArrowDown')
    await sleep(200)
    await page.keyboard.press('Escape')
    await sleep(900)
    await nothingLeftOver(page, ka)
    s = await stored()
    if (s.groupOf('bravo two') !== 'bravo') note('FAIL', ka, 'Escape after Alt+Shift+Down still moved the session')

    // What was stored is what a reload draws.
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('[data-testid="project-group"]').first().waitFor({ timeout: 10000 })
    await sleep(800)
    const after = await drawnOrder(page)
    if (after.join(' ') !== 'bravo alpha charlie') note('FAIL', 'reload', `after a reload the projects are ${JSON.stringify(after)}`)
    if ((await drawnGroupOf(page, 'alpha one')) !== 'charlie') note('FAIL', 'reload', 'after a reload "alpha one" is not in charlie')
    await ctx.close()
  }

  // ── A mouse, dark ────────────────────────────────────────────────────────
  {
    const { ctx, page } = await open({ viewport: { width: 1280, height: 860 }, colorScheme: 'dark' })
    const one = await center(row(page, 'charlie one'))
    const alphaBox = await group(page, 'alpha').boundingBox()
    await mouseDrag(page, one, { x: one.x, y: alphaBox.y + 12 }, async () => {
      await page.screenshot({ path: join(SHOTS, 'desktop-dark-session-mid.png') })
    })
    await sleep(1000)
    const s = await stored()
    if (s.groupOf('charlie one') !== 'alpha') note('FAIL', 'mouse-dark', `"charlie one" dropped on alpha is in ${s.groupOf('charlie one')}`)
    await ctx.close()
  }

  // ── A finger, both themes ────────────────────────────────────────────────
  for (const scheme of ['light', 'dark']) {
    const area = `touch-${scheme}`
    const { ctx, page } = await open({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      hasTouch: true,
      isMobile: true,
      colorScheme: scheme,
    })
    if (!(await page.locator('[data-testid="sidebar"][data-overlay="true"]').isVisible().catch(() => false))) {
      await page.locator('[data-testid="menu-button"]').click()
      await sleep(700)
    }
    const cdp = await ctx.newCDPSession(page)
    const touch = (type, x, y) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] })

    // A finger that moves at once is scrolling, and nothing lifts.
    const r = await center(row(page, 'alpha two'))
    await touch('touchStart', r.x, r.y)
    for (let i = 1; i <= 6; i++) {
      await touch('touchMove', r.x, r.y - i * 12)
      await sleep(16)
    }
    const liftedOnSwipe = await page.locator('[data-lifted]').count()
    await touch('touchEnd')
    await sleep(500)
    if (liftedOnSwipe !== 0) note('FAIL', area, 'a finger moving at once lifted a row instead of scrolling')

    // Sideways, then still: the drawer's own swipe, which the browser does
    // not take (the list is pan-y), so no pointercancel ends the press for
    // the hook. Only the hook's own slop does; without it the row lifted in
    // the middle of the swipe that was closing the drawer.
    const sw = await center(row(page, 'charlie one'))
    await touch('touchStart', sw.x, sw.y)
    for (let i = 1; i <= 4; i++) {
      await touch('touchMove', sw.x - i * 5, sw.y)
      await sleep(16)
    }
    await sleep(600)
    const liftedOnSideways = await page.locator('[data-lifted]').count()
    await touch('touchEnd')
    await sleep(600)
    if (liftedOnSideways !== 0) note('FAIL', area, 'a finger that moved sideways and then stopped lifted a row')
    if (!(await page.locator('[data-testid="sidebar"][data-overlay="true"]').isVisible().catch(() => false))) {
      await page.locator('[data-testid="menu-button"]').click()
      await sleep(700)
    }

    // Held, then carried into another project.
    const before = (await stored()).groupOf('alpha two')
    const dest = before === 'bravo' ? 'charlie' : 'bravo'
    const from = await center(row(page, 'alpha two'))
    const destBox = await group(page, dest).boundingBox()
    await touch('touchStart', from.x, from.y)
    await sleep(600)
    if (await row(page, 'alpha two').evaluate((el) => !el.hasAttribute('data-lifted'))) note('FAIL', area, 'holding a row did not lift it')
    const toY = destBox.y + destBox.height / 2
    for (let i = 1; i <= 14; i++) {
      await touch('touchMove', from.x, from.y + ((toY - from.y) * i) / 14)
      await sleep(30)
    }
    await sleep(250)
    await page.screenshot({ path: join(SHOTS, `phone-${scheme}-session-mid.png`) })
    await touch('touchEnd')
    await sleep(1000)
    await nothingLeftOver(page, area)
    if ((await stored()).groupOf('alpha two') !== dest) note('FAIL', area, `"alpha two" carried into ${dest} is in ${(await stored()).groupOf('alpha two')}`)
    // The drop's click is not a tap on the row: that would select the
    // session and close the drawer the drop happened in.
    if (!(await page.locator('[data-testid="sidebar"][data-overlay="true"]').isVisible().catch(() => false))) {
      note('FAIL', area, 'letting go of a dragged row closed the drawer')
    }

    // Held and let go where it was: a rename, as a hold always was. Five
    // times, on different rows: the tap's own mousedown, a few milliseconds
    // after the finger lifts, used to blur the name just opened, and it won
    // that race about one hold in three, so one hold passed most runs.
    // Asked of the input's value: an open name is an input, and the row no
    // longer has the title as text to be found by.
    const editing = page.locator('[data-testid="session-row"] input')
    const holds = ['charlie two', 'bravo one', 'charlie two', 'bravo two', 'charlie two']
    let shut = 0
    for (const title of holds) {
      const h = await center(row(page, title))
      await touch('touchStart', h.x, h.y)
      await sleep(600)
      await touch('touchEnd')
      await sleep(400)
      if (!(await editing.isVisible().catch(() => false)) || (await editing.inputValue()) !== title) shut++
      await page.keyboard.press('Escape')
      await sleep(300)
    }
    if (shut > 0) note('FAIL', area, `holding a row and letting go without moving opened no name ${shut} times in ${holds.length}`)

    // A temporary session cannot be carried anywhere, so holding it is still
    // only a rename: a hold that lifted it would end in nothing at all.
    const sp = await center(row(page, 'scratchpad'))
    await touch('touchStart', sp.x, sp.y)
    await sleep(600)
    if (await page.locator('[data-lifted]').count() !== 0) note('FAIL', area, 'holding a temporary session lifted it')
    await touch('touchEnd')
    await sleep(400)
    if ((await editing.inputValue().catch(() => null)) !== 'scratchpad') {
      note('FAIL', area, 'holding a temporary session and letting go no longer opens its name')
    }
    await page.keyboard.press('Escape')
    await sleep(300)

    // A grip lifts at once under a finger.
    if (scheme === 'light') {
      const order = (await stored()).order
      const last = order[order.length - 1]
      const g = await center(group(page, last).locator('[data-testid="project-grip"]'))
      const firstBox = await group(page, order[0]).boundingBox()
      await touch('touchStart', g.x, g.y)
      for (let i = 1; i <= 14; i++) {
        await touch('touchMove', g.x, g.y + ((firstBox.y + 6 - g.y) * i) / 14)
        await sleep(30)
      }
      await sleep(250)
      await page.screenshot({ path: join(SHOTS, `phone-${scheme}-project-mid.png`) })
      await touch('touchEnd')
      await sleep(1000)
      const now = (await stored()).order
      if (now[0] !== last) note('FAIL', area, `the grip carried ${last} to the top and the order is ${JSON.stringify(now)}`)
    }
    await ctx.close()
  }

  // ── Pictures: mid-drag and after the drop, both languages ───────────────
  // Not asserted beyond the move landing; these are for a person to look at,
  // in every combination the panel is read in.
  for (const locale of ['en-US', 'zh-CN']) {
    for (const scheme of ['light', 'dark']) {
      for (const phone of [false, true]) {
        const tag = `${phone ? 'phone' : 'desktop'}-${scheme}-${locale.slice(0, 2)}`
        const { ctx, page } = await open({
          locale,
          colorScheme: scheme,
          ...(phone
            ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }
            : { viewport: { width: 1280, height: 860 } }),
        })
        if (phone && !(await page.locator('[data-testid="sidebar"][data-overlay="true"]').isVisible().catch(() => false))) {
          await page.locator('[data-testid="menu-button"]').click()
          await sleep(700)
        }
        const now = await stored()
        const title = 'charlie two'
        const dest = now.groupOf(title) === 'alpha' ? 'bravo' : 'alpha'
        const from = await center(row(page, title))
        const destBox = await group(page, dest).boundingBox()
        const toY = destBox.y + Math.min(destBox.height / 2, 40)
        if (phone) {
          const cdp = await ctx.newCDPSession(page)
          const touch = (type, x, y) =>
            cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] })
          await touch('touchStart', from.x, from.y)
          await sleep(600)
          for (let i = 1; i <= 14; i++) {
            await touch('touchMove', from.x, from.y + ((toY - from.y) * i) / 14)
            await sleep(30)
          }
          await sleep(300)
          await page.screenshot({ path: join(SHOTS, `${tag}-session-mid.png`) })
          await touch('touchEnd')
        } else {
          await mouseDrag(page, from, { x: from.x, y: toY }, async () => {
            await page.screenshot({ path: join(SHOTS, `${tag}-session-mid.png`) })
          })
        }
        await sleep(1000)
        await page.screenshot({ path: join(SHOTS, `${tag}-session-after.png`) })
        if ((await stored()).groupOf(title) !== dest) note('FAIL', `shots-${tag}`, `"${title}" carried into ${dest} is in ${(await stored()).groupOf(title)}`)
        if (!phone) {
          // A project by its grip, held over the first one.
          const order = (await stored()).order
          const last = group(page, order[order.length - 1])
          await last.hover()
          const g = await center(last.locator('[data-testid="project-grip"]'))
          const first = await center(group(page, order[0]).locator('[data-drag-header]'))
          await mouseDrag(page, g, { x: g.x + 20, y: first.y - 4 }, async () => {
            await page.screenshot({ path: join(SHOTS, `${tag}-project-mid.png`) })
          })
          await sleep(1000)
          await page.screenshot({ path: join(SHOTS, `${tag}-project-after.png`) })
        }
        await ctx.close()
      }
    }
  }

  // ── The list scrolls under a finger held at its edge ─────────────────────
  {
    const area = 'autoscroll'
    for (let i = 1; i <= 16; i++) {
      const name = `p${String(i).padStart(2, '0')}`
      await json('/api/projects', { method: 'POST', body: JSON.stringify({ path: mkdtempSync(join(DATA, `${name}-`)), name }) })
    }
    // Put them in a known order with the newest last.
    const st = await json('/api/state')
    const named = st.projects.filter((p) => !p.ephemeral)
    const byName = (n) => named.find((p) => p.name === n).id
    const want = ['bravo', 'alpha', 'charlie', ...named.map((p) => p.name).filter((n) => /^p\d\d$/.test(n)).sort()]
    await api('/api/projects/reorder', { method: 'POST', body: JSON.stringify({ ids: want.map(byName) }) })
    const { ctx, page } = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    if (!(await page.locator('[data-testid="sidebar"][data-overlay="true"]').isVisible().catch(() => false))) {
      await page.locator('[data-testid="menu-button"]').click()
      await sleep(700)
    }
    const nav = page.locator('[data-testid="sidebar"] nav')
    await nav.evaluate((el) => (el.scrollTop = el.scrollHeight))
    await sleep(400)
    const cdp = await ctx.newCDPSession(page)
    const touch = (type, x, y) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] })
    const g = await center(group(page, 'p16').locator('[data-testid="project-grip"]'))
    const navBox = await nav.boundingBox()
    await touch('touchStart', g.x, g.y)
    const edge = navBox.y + 6
    for (let i = 1; i <= 10; i++) {
      await touch('touchMove', g.x, g.y + ((edge - g.y) * i) / 10)
      await sleep(30)
    }
    // Held at the edge: small moves, as a finger never quite holds still.
    for (let i = 0; i < 90; i++) {
      await touch('touchMove', g.x + (i % 2), edge)
      await sleep(30)
    }
    const scrolled = await nav.evaluate((el) => el.scrollTop)
    await touch('touchEnd')
    await sleep(1000)
    if (scrolled > 4) note('FAIL', area, `held at the top edge for 2.7s the list is still scrolled ${scrolled}px down`)
    const order = (await stored()).order
    if (order[0] !== 'p16') note('FAIL', area, `p16 carried to the top of a scrolled list landed at ${order.indexOf('p16')}`)
    await ctx.close()
  }
} catch (err) {
  note('FAIL', 'harness', String(err?.stack ?? err))
} finally {
  for (const e of [...new Set(pageErrors)]) note('FAIL', 'js', `uncaught: ${e}`)
  await cleanup()
}

const fails = findings.filter((f) => f.sev === 'FAIL').length
console.log(`\n=== drag check: ${fails} FAIL, ${findings.filter((f) => f.sev === 'WARN').length} WARN ===`)
for (const f of findings) console.log(`[${f.sev}] ${f.area}: ${f.msg}`)
console.log(`\nscreenshots: ${SHOTS}`)
await new Promise((resolve) => process.stdout.write('', resolve))
process.exit(fails > 0 ? 1 : 0)
