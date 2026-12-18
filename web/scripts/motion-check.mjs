// Motion, in a browser: the things that move, and that they move.
//
//   npm run build && (cd .. && go build -o vibepanel ./cmd/vibepanel)
//   npm run check:motion
//
// None of this is visible to a unit test, and most of it is invisible to a
// screenshot as well: a screenshot of a sheet that slides and of one that
// jumps is the same picture. What is asked here is the movement itself -- a
// pill caught half way between two rows, a row with a slide running on it, a
// dialog still in the page after it was closed, a drawer that follows a drag
// and then either goes or comes back -- and that each of them stops under
// reduced motion, where moving is the bug.
//
// About a minute, where render-check is twenty: small enough to mutation-test
// each guard by taking it out and watching this go red (docs/build-log.md,
// "Two themes, and things that leave as well as arrive").
import { chromium } from 'playwright'
import { spawn, execSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assertFreshBuild } from './lib/fresh.mjs'
import { sweepStaleSockets } from './lib/stale.mjs'
import { answerSignIns } from './lib/signins.mjs'
const BIN = process.argv[2] ?? new URL('../../vibepanel', import.meta.url).pathname
assertFreshBuild(BIN, new URL('../../', import.meta.url).pathname)
sweepStaleSockets((msg) => console.log(`==> ${msg}`))
const SHOTS = process.argv[3] ?? join(tmpdir(), 'vpmotion-shots')
mkdirSync(SHOTS, { recursive: true })

const PORT = await new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})
const SOCKET = `vpmotion-${process.pid}`
const DATA = mkdtempSync(join(tmpdir(), 'vpmotion-'))
const FAKE_HOME = mkdtempSync(join(tmpdir(), 'vpmotion-home-'))
const BASE = `http://127.0.0.1:${PORT}`
const USERNAME = 'mover'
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

async function signIn(page, wait) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-testid="login-form"]').waitFor({ timeout: 10000 })
  await page.locator('[data-testid="auth-username"]').fill(USERNAME)
  await page.locator('[data-testid="auth-password"]').fill(PASSWORD)
  await page.locator('[data-testid="auth-submit"]').click()
  await page.locator(wait).first().waitFor({ timeout: 10000 })
  await sleep(800)
}

/** The pill's translateY, as painted right now (mid-transition included). */
const pillY = (page) =>
  page.evaluate(() => {
    const p = document.querySelector('[data-testid="selection-pill"]')
    if (!p) return null
    const m = getComputedStyle(p).transform
    return {
      y: m && m !== 'none' ? new DOMMatrixReadOnly(m).m42 : 0,
      opacity: Number(getComputedStyle(p).opacity),
    }
  })

/** A row's top inside the sidebar's list, from the layout. */
const rowTop = (page, id) =>
  page.evaluate((sid) => {
    const nav = document.querySelector('[data-testid="sidebar"] nav')
    const row = document.querySelector(`[data-testid="session-row"][data-session-id="${sid}"]`)
    if (!nav || !row) return null
    let top = 0
    for (let at = row; at && at !== nav; at = at.offsetParent) top += at.offsetTop
    return top
  }, id)

/** Drag with a mouse pointer: pointer events are what the hooks listen to. */
async function drag(page, from, to, steps, msPerStep) {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps)
    if (msPerStep) await sleep(msPerStep)
  }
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

  const dir = mkdtempSync(join(DATA, 'alpha-'))
  const proj = await json('/api/projects', { method: 'POST', body: JSON.stringify({ path: dir, name: 'alpha' }) })
  // A file for the viewer to open, and a second project to archive for a toast.
  writeFileSync(join(dir, 'notes.md'), '# notes\n\nsomething to read\n')
  const bravo = await json('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ path: mkdtempSync(join(DATA, 'bravo-')), name: 'bravo' }),
  })
  await json('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ projectId: bravo.id, command: ['sleep', '600'], title: 'bravo job' }),
  })
  const ids = []
  for (const title of ['one', 'two', 'three', 'four']) {
    const s = await json('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ projectId: proj.id, command: ['sleep', '600'], title }),
    })
    ids.push(s.id)
  }

  browser = await chromium.launch({ headless: true })

  answerSignIns(browser)

  // ── Desktop ──────────────────────────────────────────────────────────────
  {
    const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 860 } })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    await signIn(page, '[data-testid="session-row"]')

    // The card. Drawn, not only classed: a rounded corner and a shadow, and
    // nothing of the old ruled columns left on the sidebar beside it.
    const card = await page.evaluate(() => {
      const main = document.querySelector('main')
      const side = document.querySelector('[data-testid="sidebar"]')
      if (!main || !side) return null
      const m = getComputedStyle(main)
      const s = getComputedStyle(side)
      return {
        radius: parseFloat(m.borderTopLeftRadius),
        shadow: m.boxShadow,
        gap: main.getBoundingClientRect().left - side.getBoundingClientRect().right,
        sideRule: parseFloat(s.borderRightWidth),
      }
    })
    if (!card) note('FAIL', 'card', 'no main column or sidebar')
    else if (card.radius < 8 || card.shadow === 'none' || card.gap < 4 || card.sideRule !== 0) {
      note('FAIL', 'card', `the work is not on a card beside a bare sidebar: ${JSON.stringify(card)}`)
    } else note('PASS', 'card', `radius ${card.radius}px, ${card.gap}px from the sidebar, which has no rule`)

    // The pill: on the selected row, then caught between two rows on the way
    // to the next, then on it.
    // Alpha's rows: the order the pin changes is the order inside a project.
    const rows = page.locator('[data-testid="project-group"]').filter({ hasText: 'alpha' }).locator('[data-testid="session-row"]')
    if ((await rows.count()) !== 4) note('FAIL', 'harness', `alpha shows ${await rows.count()} rows, not 4 (fixture)`)
    const firstId = await rows.nth(0).getAttribute('data-session-id')
    const lastId = await rows.nth(3).getAttribute('data-session-id')
    await rows.nth(0).click()
    await sleep(700)
    const atFirst = await pillY(page)
    const firstTop = await rowTop(page, firstId)
    const lastTop = await rowTop(page, lastId)
    if (!atFirst || atFirst.opacity < 0.99 || Math.abs(atFirst.y - firstTop) > 1) {
      note('FAIL', 'pill', `the pill is not on the selected row: ${JSON.stringify(atFirst)} vs row at ${firstTop}`)
    } else {
      const own = await rows.nth(0).evaluate((el) => getComputedStyle(el).backgroundColor)
      if (!/rgba\(0, 0, 0, 0\)|transparent/.test(own)) {
        note('FAIL', 'pill', `the selected row draws a background of its own as well: ${own}`)
      }
      await rows.nth(3).click()
      await sleep(90)
      const mid = await pillY(page)
      await sleep(700)
      const end = await pillY(page)
      if (!mid || !(mid.y > firstTop + 2 && mid.y < lastTop - 2)) {
        note('FAIL', 'pill', `90ms after choosing another row the pill was at ${mid?.y}, not between ${firstTop} and ${lastTop}: it jumped`)
      } else if (!end || Math.abs(end.y - lastTop) > 1) {
        note('FAIL', 'pill', `the pill came to rest at ${end?.y}, not on the row at ${lastTop}`)
      } else note('PASS', 'pill', `slid ${firstTop} -> ${Math.round(mid.y)} -> ${end.y}`)
    }

    // A re-sort slides. Pinning the last row sends it to the top; the rows
    // it passes have to be moving, not already there.
    await api(`/api/sessions/${lastId}`, { method: 'PATCH', body: JSON.stringify({ pinned: true }) })
    let moving = null
    for (let i = 0; i < 60 && !moving; i++) {
      moving = await page.evaluate(() => {
        const out = []
        for (const r of document.querySelectorAll('[data-testid="session-row"]')) {
          if (r.getAnimations().some((a) => a.id === 'vp-flip' && a.playState === 'running')) {
            out.push(r.getAttribute('data-session-id'))
          }
        }
        return out.length ? out : null
      })
      if (!moving) await sleep(25)
    }
    await sleep(700)
    const topNow = await rows.nth(0).getAttribute('data-session-id')
    if (topNow !== lastId) note('FAIL', 'flip', `pinning did not bring the row to the top (fixture): ${topNow}`)
    else if (!moving) note('FAIL', 'flip', 'the list re-sorted and no row slid: it jumped')
    else if (!moving.includes(lastId)) note('FAIL', 'flip', 'rows slid, but not the one that moved')
    else {
      const pillEnd = await pillY(page)
      const t = await rowTop(page, lastId)
      if (!pillEnd || Math.abs(pillEnd.y - t) > 1) note('FAIL', 'pill', `after the re-sort the pill is at ${pillEnd?.y}, the row at ${t}`)
      else note('PASS', 'flip', `${moving.length} rows slid to the new order, and the pill went with the selected one`)
    }
    await api(`/api/sessions/${lastId}`, { method: 'PATCH', body: JSON.stringify({ pinned: false }) })
    await sleep(800)

    // A dialog leaves: in the page and inert for a moment, then gone, and the
    // keyboard is back where it was the moment it starts to go.
    await page.locator('[data-testid="settings-open"]').click()
    await sleep(700)
    await page.locator('[data-testid="settings-close"]').click()
    const leaving = await page.evaluate(() => {
      const d = document.querySelector('[data-testid="settings"]')
      return d
        ? {
            inert: d.closest('[inert]') !== null,
            modal: document.querySelector('[data-vp-modal]:not([data-vp-leaving] *)') !== null,
            gear: document.activeElement === document.querySelector('[data-testid="settings-open"]'),
          }
        : null
    })
    // And the keyboard is free, not only the focus: Tab during the exit moves
    // on from the gear. A dialog that still traps Tab while it leaves sends
    // it into its own inert subtree, where it lands nowhere.
    await page.keyboard.press('Tab')
    const tabbed = await page.evaluate(() => {
      const a = document.activeElement
      return a !== document.body && a !== document.querySelector('[data-testid="settings-open"]') && !a?.closest('[inert]')
    })
    await sleep(700)
    const gone = (await page.locator('[data-testid="settings"]').count()) === 0

    // Closed, and a session chosen at once: its terminal has the keyboard
    // within a few frames, not after the exit. A leaving dialog that still
    // counted as a modal held it off (focus.ts) and the first keys were lost.
    await page.locator('[data-testid="settings-open"]').click()
    await sleep(700)
    await page.locator('[data-testid="settings-close"]').click()
    await page.locator('[data-testid="session-row"][aria-current="true"]').click()
    await sleep(90)
    const typed = await page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') === true)
    await sleep(600)
    const typedLater = await page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') === true)
    if (!typedLater) note('FAIL', 'leave', 'a session chosen while the dialog leaves never gets the keyboard: the leaving dialog still counts as open')
    else if (!typed) note('FAIL', 'leave', 'a session chosen while the dialog leaves gets the keyboard only after the exit: the first keys are lost')
    else note('PASS', 'leave', 'a session chosen while the dialog leaves has the keyboard at once')
    if (!leaving) note('FAIL', 'leave', 'the settings dialog vanished on close instead of leaving')
    else if (!leaving.inert) note('FAIL', 'leave', 'the leaving dialog can still be clicked into')
    else if (leaving.modal) note('FAIL', 'leave', 'a leaving dialog still counts as an open modal: the terminal would refuse keys')
    else if (!leaving.gear) note('FAIL', 'leave', 'while the dialog leaves, the focus is not back on the gear')
    else if (!tabbed) note('FAIL', 'leave', 'Tab pressed while the dialog leaves went nowhere: it still holds the keyboard')
    else if (!gone) note('FAIL', 'leave', 'the dialog was still in the page 700ms after closing')
    else note('PASS', 'leave', 'settings leaves inert, no longer a modal, focus back, then gone')

    // The pill survives the sidebar folding to its rail and back: a new list
    // is a new pill element, which has to be shown again.
    await page.locator('[data-testid="sidebar"] header button').first().click()
    await page.locator('[data-testid="sidebar-rail"]').waitFor({ timeout: 5000 })
    await sleep(300)
    await page.locator('[data-testid="sidebar-rail"] button').first().click()
    await page.locator('[data-testid="session-row"]').first().waitFor({ timeout: 5000 })
    await sleep(700)
    {
      const p = await pillY(page)
      const sel = await page.locator('[data-testid="session-row"][aria-current="true"]').getAttribute('data-session-id')
      const t = await rowTop(page, sel)
      if (!p || p.opacity < 0.99 || Math.abs(p.y - t) > 1) {
        note('FAIL', 'pill', `after the rail and back the pill is ${JSON.stringify(p)}, the selected row at ${t}`)
      } else note('PASS', 'pill', 'back from the rail, the pill is on the selected row')
    }

    // A file viewer is a portal of its own, outside the Presence around it,
    // and still leaves rather than vanishing.
    {
      const entry = page.locator('[data-testid="file-entry"]').filter({ hasText: 'notes.md' })
      if (!(await entry.count())) await page.locator('[data-testid="panel-tab-files"]').click().catch(() => {})
      await entry.first().click({ timeout: 5000 }).catch(() => {})
      const viewer = page.locator('[data-testid="file-viewer"]')
      if (!(await viewer.isVisible().catch(() => false))) {
        await entry.first().dblclick().catch(() => {})
      }
      await viewer.waitFor({ timeout: 5000 }).catch(() => {})
      if (!(await viewer.isVisible().catch(() => false))) note('FAIL', 'viewer', 'could not open notes.md (fixture)')
      else {
        await sleep(700)
        await page.keyboard.press('Escape')
        const during = await page.evaluate(() => {
          const v = document.querySelector('[data-testid="file-viewer"]')
          if (!v) return null
          const back = v.closest('.vp-backdrop')
          return {
            inert: v.closest('[inert]') !== null,
            exit: (back?.getAnimations() ?? []).some((a) => a.animationName?.endsWith('-out')),
          }
        })
        await sleep(700)
        const gone = (await viewer.count()) === 0
        if (!during) note('FAIL', 'viewer', 'the file viewer vanished on Escape instead of leaving')
        else if (!during.inert || !during.exit) note('FAIL', 'viewer', `the leaving viewer: ${JSON.stringify(during)}`)
        else if (!gone) note('FAIL', 'viewer', 'the viewer was still there 700ms after Escape')
        else note('PASS', 'viewer', 'the file viewer leaves, inert, then is gone')
      }
    }

    // A toast plays its exit: the leaving one is still there, animating out.
    {
      const g = page.locator('[data-testid="project-group"]').filter({ hasText: 'bravo' })
      await g.hover()
      const more = g.locator('[data-testid="project-more"]')
      if (await more.isVisible().catch(() => false)) {
        await more.click()
        await page.locator('[role="menu"] [data-testid="project-archive"]').click()
      } else await g.locator('[data-testid="project-archive"]').click()
      const toast = page.locator('[data-testid="toast"]').first()
      await toast.waitFor({ timeout: 5000 }).catch(() => {})
      if (!(await toast.isVisible().catch(() => false))) note('FAIL', 'toast', 'archiving showed no toast (fixture)')
      else {
        await sleep(600)
        await toast.locator('[data-testid="toast-dismiss"]').click()
        await sleep(40)
        const out = await page.evaluate(() => {
          const t = document.querySelector('[data-testid="toast-leaving"]')
          return t ? t.getAnimations().some((a) => a.animationName === 'vp-toast-out') : null
        })
        await sleep(500)
        const left = await page.locator('[data-testid="toast-leaving"]').count()
        if (out === null) note('FAIL', 'toast', 'a dismissed toast vanished instead of leaving')
        else if (!out) note('FAIL', 'toast', 'a dismissed toast stays a moment but plays no exit')
        else if (left) note('FAIL', 'toast', 'a dismissed toast was still there 500ms later')
        else note('PASS', 'toast', 'a dismissed toast animates out, then is gone')
      }
    }

    // Reduced motion: none of it moves.
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await rows.nth(0).click()
    await sleep(60)
    const still = await pillY(page)
    const t0 = await rowTop(page, await rows.nth(0).getAttribute('data-session-id'))
    if (!still || Math.abs(still.y - t0) > 1) note('FAIL', 'reduced', `under reduced motion the pill slid (${still?.y} vs ${t0})`)
    await page.locator('[data-testid="settings-open"]').click()
    await sleep(300)
    await page.locator('[data-testid="settings-close"]').click()
    await sleep(50)
    if ((await page.locator('[data-testid="settings"]').count()) !== 0) {
      note('FAIL', 'reduced', 'under reduced motion the dialog still waits to leave')
    } else note('PASS', 'reduced', 'pill and dialog are immediate under reduced motion')
    await page.emulateMedia({ reducedMotion: null })
    await page.screenshot({ path: join(SHOTS, 'desktop.png') })
    await ctx.close()
  }

  // ── Phone ────────────────────────────────────────────────────────────────
  {
    const ctx = await browser.newContext({
      serviceWorkers: 'block',
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    await signIn(page, '[data-testid="menu-button"]')

    const drawer = page.locator('[data-testid="sidebar"][data-overlay="true"]')
    const openDrawer = async () => {
      await page.locator('[data-testid="menu-button"]').click()
      await drawer.waitFor({ timeout: 5000 })
      await sleep(700)
    }
    const drawerX = () => drawer.evaluate((el) => el.getBoundingClientRect().left)

    // A small, slow push: follows the finger, then comes back.
    await openDrawer()
    const y = 420
    await page.mouse.move(200, y)
    await page.mouse.down()
    for (let i = 1; i <= 6; i++) {
      await page.mouse.move(200 - i * 5, y)
      await sleep(40)
    }
    const following = await drawerX()
    await sleep(200)
    await page.mouse.up()
    await sleep(700)
    const back = (await drawer.count()) ? await drawerX() : null
    if (following > -20) note('FAIL', 'drawer', `a 30px push left the drawer at x=${following}: it does not follow`)
    else if (back === null || Math.abs(back) > 1) note('FAIL', 'drawer', `a short slow push did not spring back (x=${back})`)
    else note('PASS', 'drawer', `followed to x=${Math.round(following)} and came back`)

    // A flick: short and fast, and it goes.
    await drag(page, { x: 240, y }, { x: 170, y }, 4, 8)
    await sleep(700)
    if ((await drawer.count()) !== 0) note('FAIL', 'drawer', 'a fast flick left did not close the drawer')
    else note('PASS', 'drawer', 'a flick closes it')

    // With a finger, starting over the project list. A mouse drag cannot see
    // this: touch-action is only consulted for touch, and the list is a
    // scroll container whose default let the browser take a sideways push
    // and cancel it, so the drawer followed only from its header or footer.
    await openDrawer()
    {
      const row = await page.locator('[data-testid="sidebar"][data-overlay="true"] [data-testid="session-row"]').first().boundingBox()
      const cdp = await page.context().newCDPSession(page)
      const at = (x) => [{ x, y: row.y + row.height / 2, id: 1 }]
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(220) })
      for (let i = 1; i <= 8; i++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(220 - i * 8) })
        await sleep(30)
      }
      const moved = await drawerX()
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await sleep(700)
      if (moved > -20) note('FAIL', 'drawer', `a finger pushing left over the project list left the drawer at x=${moved}`)
      else note('PASS', 'drawer', `a finger over the list moves it too (x=${Math.round(moved)})`)
      await cdp.detach()
      if ((await drawer.count()) === 0) await openDrawer()
    }

    // A vertical drag in the drawer is a scroll, not a push.
    await drag(page, { x: 150, y: 300 }, { x: 140, y: 500 }, 8, 10)
    await sleep(600)
    if ((await drawer.count()) === 0 || Math.abs(await drawerX()) > 1) {
      note('FAIL', 'drawer', 'a vertical drag in the drawer moved or closed it')
    } else note('PASS', 'drawer', 'a vertical drag leaves it where it is')

    // The panel sheet, pulled down by its header: half way and slow goes.
    await page.locator('[data-testid="open-panel-sheet"]').click()
    const sheet = page.locator('[data-testid="panel-sheet"]')
    await sheet.waitFor({ timeout: 5000 })
    await sleep(800)
    const head = await sheet.evaluate((el) => {
      const r = el.firstElementChild.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + 6, h: el.getBoundingClientRect().height }
    })
    await drag(page, { x: head.x, y: head.y }, { x: head.x, y: head.y + 40 }, 4, 50)
    await sleep(800)
    const stayed = (await sheet.count()) === 1
    const settled = stayed ? await sheet.evaluate((el) => getComputedStyle(el).translate) : null
    await drag(page, { x: head.x, y: head.y }, { x: head.x, y: head.y + head.h * 0.6 }, 12, 30)
    await sleep(800)
    if (!stayed) note('FAIL', 'sheet', 'a 40px pull closed the sheet')
    else if (settled && settled !== 'none' && !/^0px( 0px)?$/.test(settled)) {
      note('FAIL', 'sheet', `after a short pull the sheet rests at ${settled}`)
    } else if ((await sheet.count()) !== 0) note('FAIL', 'sheet', 'pulled most of the way down and let go, the sheet stayed')
    else note('PASS', 'sheet', 'a short pull springs back, a long one closes it')

    await page.screenshot({ path: join(SHOTS, 'phone.png') })
    await ctx.close()
  }
} catch (e) {
  note('FAIL', 'harness', String(e?.stack ?? e))
} finally {
  await cleanup()
}

for (const e of pageErrors) note('FAIL', 'pageerror', e)
const fails = findings.filter((f) => f.sev === 'FAIL').length
console.log(`\n=== motion check: ${fails} FAIL ===`)
for (const f of findings) console.log(`[${f.sev}] ${f.area}: ${f.msg}`)
console.log(`\nscreenshots: ${SHOTS}`)
process.exit(fails ? 1 : 0)
