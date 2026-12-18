// The first five minutes, in a browser.
//
//   npm run build && (cd .. && go build -o vibepanel ./cmd/vibepanel)
//   npm run check:first-run
//
// Every other harness starts by reaching past this. They complete the setup
// through `POST /api/auth/setup` because they need a cookie to seed with, so
// the one screen a new user cannot avoid — paste the one-time token, choose a
// password — had never been driven in a browser at all. Neither had adding the
// first project, which goes through a `window.prompt` and is the first thing
// anyone does after signing in.
//
// Nothing here was broken when it was first run. That is the point of writing
// it down rather than checking once: this is the screen where a regression
// costs the most and would be noticed the latest.
import { chromium } from 'playwright'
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
const SHOTS = process.argv[3] ?? join(tmpdir(), 'vpfirstrun-shots')
mkdirSync(SHOTS, { recursive: true })

const PORT = await new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})
const SOCKET = `vpfirstrun-${process.pid}`
const DATA = mkdtempSync(join(tmpdir(), 'vpfirstrun-'))
const BASE = `http://127.0.0.1:${PORT}`

const findings = []
const pageErrors = []
const note = (sev, area, msg) => findings.push({ sev, area, msg })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let serverLog = ''
// A home of its own, which this check did not have.
//
// The tour turns on state reporting, and state reporting is four lines written
// into ~/.claude/settings.json -- so without this, running `make
// first-run-check` edited the *developer's* own Claude Code configuration and
// left it edited. render-check has had a FAKE_HOME since it started reading
// transcripts; this one had no reason to until it grew a step that writes.
const FAKE_HOME = mkdtempSync(join(tmpdir(), 'vpfirst-home-'))
// A directory named like the share skill that the panel did not write: the tour
// has to show it as somebody else's, with no way to install over it.
mkdirSync(join(FAKE_HOME, '.codex', 'skills', 'vibepanel-share'), { recursive: true })

const server = spawn(BIN, ['serve', '--addr', `127.0.0.1:${PORT}`], {
  env: {
    ...process.env,
    HOME: FAKE_HOME,
    // Codex and dsh honour these before HOME, so one set in the developer's
    // shell would send the share-skill step to their real agent directories.
    CODEX_HOME: '',
    DSH_HOME: '',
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
  try { execSync(`tmux -L ${SOCKET} kill-server`, { stdio: 'ignore' }) } catch { /* none */ }
  try { rmSync(DATA, { recursive: true, force: true }) } catch { /* best effort */ }
  try { rmSync(FAKE_HOME, { recursive: true, force: true }) } catch { /* best effort */ }
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => void cleanup().finally(() => process.exit(130)))
}

try {
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(BASE + '/api/health')).ok) break } catch { /* not up */ }
    await sleep(150)
  }

  // The token is printed once, at startup, and it is the only way in.
  const token = /one-time setup token:\s*\n\s*\n\s*(\S+)/.exec(serverLog)?.[1]
  if (!token) {
    note('FAIL', 'setup', `no setup token in the server output; there is no way to sign in:\n${serverLog}`)
    throw new Error('no setup token')
  }

  browser = await chromium.launch({ headless: true })

  answerSignIns(browser)
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => pageErrors.push(String(e)))
  await page.goto(BASE, { waitUntil: 'domcontentloaded' })
  await sleep(1200)

  const setupForm = page.locator('[data-testid="setup-form"]')
  if (!(await setupForm.isVisible().catch(() => false))) {
    const login = await page.locator('[data-testid="login-form"]').isVisible().catch(() => false)
    note('FAIL', 'setup',
      login
        ? 'a panel with no account offered the sign-in form; there is no account to sign in to'
        : 'a panel with no account showed neither the setup form nor the sign-in form')
    throw new Error('no setup form')
  }
  await page.screenshot({ path: join(SHOTS, 'setup.png') })

  // A password that is too short has to be refused *and explained*, on the
  // screen, without losing the token that was already typed. Silently doing
  // nothing here is a panel that cannot be set up and does not say why.
  await page.locator('[data-testid="setup-token"]').fill(token)
  await page.locator('[data-testid="auth-username"]').fill('firstrun')
  await page.locator('[data-testid="auth-password"]').fill('short')
  await page.locator('[data-testid="auth-submit"]').click()
  await sleep(1200)
  const refusal = await page.locator('[data-testid="auth-error"]').innerText().catch(() => '')
  if (!refusal.trim()) {
    note('FAIL', 'setup', 'a too-short password was refused with nothing on screen to say so')
  } else if (!/\d/.test(refusal)) {
    note('WARN', 'setup',
      `the refusal does not say how long it has to be: ${JSON.stringify(refusal.trim())}`)
  }
  if (!(await setupForm.isVisible().catch(() => false))) {
    note('FAIL', 'setup', 'a refused password left the setup form; there is no way back to it')
  }
  if ((await page.locator('[data-testid="setup-token"]').inputValue().catch(() => '')) !== token) {
    note('FAIL', 'setup',
      'the one-time token was cleared by a failed attempt, and it is printed once')
  }

  await page.locator('[data-testid="auth-password"]').fill('a sufficiently long password')
  await page.locator('[data-testid="auth-submit"]').click()
  const landed = await page.waitForSelector('[data-testid="sidebar"]', { timeout: 20000 })
    .then(() => true).catch(() => false)
  if (!landed) {
    note('FAIL', 'setup', 'completing the wizard did not land in the panel')
    throw new Error('setup did not complete')
  }
  await sleep(1500)

  // The tour, which is the thing a first run actually meets.
  //
  // Driven here and dismissed through the API in every other browser check:
  // this is the one that is about the first run, and everywhere else it is a
  // modal sitting over what the check came to look at.
  const tour = page.locator('[data-testid="tour"]')
  if (!(await tour.isVisible().catch(() => false))) {
    note('FAIL', 'tour', 'a fresh install did not offer the tour')
  } else {
    await page.screenshot({ path: join(SHOTS, 'tour-1.png') })
    // The step that the whole thing exists for: turning on state reporting,
    // without which a finished agent stays blue forever.
    await page.locator('[data-testid="tour-next"]').click()
    await sleep(600)
    if ((await page.locator('[data-tour-agent]').count()) !== 3) {
      note('FAIL', 'tour', 'the reporting step does not offer all three agents')
    }
    // The outcome, not the button. Whether the button is there at all depends
    // on whether the agent is already wired up, and what this cares about is
    // that after the step the reporting is on.
    const before = await page.evaluate(() => fetch('/api/settings/hooks').then((r) => r.json()))
    const btn = page.locator('[data-testid="tour-install-claude"]')
    if (await btn.count()) {
      await btn.click()
      await sleep(1500)
    } else if (!before.installed) {
      note('FAIL', 'tour', 'no way to turn Claude Code reporting on, and it is not on')
    }
    const st = await page.evaluate(() => fetch('/api/settings/hooks').then((r) => r.json()))
    if (!st.installed) {
      note('FAIL', 'tour',
        `the reporting step left Claude Code unwired (events: ${JSON.stringify(st.events)})`)
    }
    await page.screenshot({ path: join(SHOTS, 'tour-2.png') })

    // Step 3 is Claude Code settings (tune), step 4 is the optional agent share
    // plugin step: verify all four harnesses appear and enabling one writes its
    // bundle inside FAKE_HOME.
    await page.locator('[data-testid="tour-next"]').click()
    await sleep(400)
    await page.locator('[data-testid="tour-next"]').click()
    await sleep(600)
    if ((await page.locator('[data-tour-shareskill]').count()) !== 4) {
      note('FAIL', 'tour', 'the share plugin step does not offer all four agents')
    }
    const skillBtn = page.locator('[data-testid="tour-shareskill-claude"]')
    if (await skillBtn.count()) {
      await skillBtn.click()
      await sleep(1200)
    }
    const skillSt = await page.evaluate(() => fetch('/api/settings/share-skill').then((r) => r.json()))
    const claudeSkill = skillSt.agents?.find((a) => a.id === 'claude')
    if (!claudeSkill?.installed) {
      note('FAIL', 'tour',
        `the share plugin step left Claude Code uninstalled (${JSON.stringify(claudeSkill)})`)
    }
    await page.screenshot({ path: join(SHOTS, 'tour-4-shareskill.png') })
    if (!(await page.locator('[data-testid="tour-shareskill-codex-foreign"]').isVisible().catch(() => false)) ||
        (await page.locator('[data-testid="tour-shareskill-codex"]').count())) {
      note('FAIL', 'tour', 'a directory the panel did not create at the Codex path is not shown as foreign, or still offers an install')
    }

    // "Continue in settings" opens Settings from inside the tour. It has to
    // land above the tour's backdrop, or it is there and cannot be clicked.
    await page.locator('[data-testid="tour-to-shareskill"]').click()
    await sleep(800)
    const onTop = await page.evaluate(() => {
      const d = document.querySelector('[data-testid="settings"]')
      if (!d) return 'no settings dialog'
      const r = d.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + 20)
      return hit && d.contains(hit) ? 'ok' : 'the tour covers the settings dialog'
    })
    if (onTop !== 'ok') note('FAIL', 'tour', `settings opened from the tour: ${onTop}`)
    await page.locator('[data-testid="settings-close"]').click().catch(() => {})
    await sleep(400)

    // And it goes away for good.
    await page.locator('[data-testid="tour-skip"]').click()
    await sleep(600)
    await page.reload()
    await page.waitForSelector('[data-testid="sidebar"]', { timeout: 20000 }).catch(() => {})
    await sleep(1200)
    if (await page.locator('[data-testid="tour"]').isVisible().catch(() => false)) {
      note('FAIL', 'tour', 'it came back after being dismissed')
    }
  }

  // An empty panel has to say what to do next.
  const empty = await page.innerText('body')
  if (!/add.*project/i.test(empty)) {
    note('FAIL', 'empty', 'a panel with no projects does not say to add one')
  }
  await page.screenshot({ path: join(SHOTS, 'empty.png') })

  // Adding the first project, through the directory picker, which is what a
  // person does.
  //
  // This used to drive a window.prompt and accept a typed path. The prompt is
  // gone -- the first thing anybody said about this panel was that there was no
  // way to pick a directory -- and the check went on passing against a dialog
  // that no longer opens, because `page.once('dialog')` simply never fired and
  // the assertion under it read a body that had not changed. It is the picker's
  // own controls now.
  await page.locator('[data-testid="add-project"]').first().click()
  await sleep(1200)
  if ((await page.locator('[data-testid="dir-picker"]').count()) === 0) {
    note('FAIL', 'project', 'clicking "Add project" opened no directory picker')
  } else {
    // A path that does not exist, typed into the field.
    //
    // One field, at the top, with the breadcrumbs inside it to the left of the
    // caret: what you type decides which of the two things it is. A leading /
    // or ~ is a place and Enter goes there; anything else filters what is on
    // screen. The refusal lands under that same field rather than in a strip
    // above the buttons, which is why the assertion below reads the body
    // rather than one element.
    const manual = page.locator('[data-testid="dir-search"]')
    await manual.fill(join(DATA, 'not-created-yet'))
    await manual.press('Enter')
    await sleep(1500)
    const afterBad = await page.innerText('body')
    if (!/no such file|does not exist|cannot open|not a directory/i.test(afterBad)) {
      note('FAIL', 'project',
        'a directory that does not exist was refused with nothing on screen to explain it; ' +
        'the first thing a new user does is accept whatever is in front of them')
    }
    await page.screenshot({ path: join(SHOTS, 'bad-path.png') })

    // A real directory, and deliberately not under HOME: DATA and FAKE_HOME are
    // two different temporary directories.
    //
    // This is the case the picker could not do anything with for a while. The
    // listing was rooted at the home directory, so a repository on /srv, /opt
    // or a mounted volume -- which on a server is where repositories are -- was
    // somewhere the control whose whole job is reaching a directory could not
    // reach. 「为什么我的只能识别root文件夹下的文件和文件夹」. Enter goes there
    // now, and the check that it *arrived* is the check that the fix is real:
    // accepting a typed path never needed the picker to work.
    const real = join(DATA, 'work')
    mkdirSync(real, { recursive: true })
    await manual.fill(real)
    await manual.press('Enter')
    await sleep(1500)
    const crumbLabels = await page.locator('[data-testid="dir-crumbs"] button').allInnerTexts()
    if (crumbLabels[0] !== '/') {
      note('FAIL', 'project',
        `the crumb bar starts at ${JSON.stringify(crumbLabels[0])} rather than "/", so there is ` +
        'no way to click up out of wherever the picker opened')
    }
    if (!crumbLabels.includes('work')) {
      note('FAIL', 'project',
        `typing a directory outside HOME did not go there: the crumbs read ${crumbLabels.join(' / ')}. ` +
        'A project outside the home directory is the normal case on a server')
    }
    await page.screenshot({ path: join(SHOTS, 'outside-home.png') })

    // The field navigates and the button takes. Two controls, two jobs, both
    // labelled -- the button used to be a second Enter for paths under HOME.
    await page.locator('[data-testid="dir-confirm"]').click()
    await sleep(2500)
    if ((await page.locator('[data-testid="project-group"]').count()) === 0) {
      note('FAIL', 'project', 'a real directory was accepted but no project appeared in the sidebar')
    }
    if ((await page.locator('[data-testid="dir-picker"]').count()) !== 0) {
      note('FAIL', 'project', 'the picker stayed open after it had made the project')
    }
    if (/no such file|does not exist|cannot open/i.test(await page.innerText('body'))) {
      note('FAIL', 'project', 'the failed attempt is still on screen after a successful one')
    }
  }
  await page.screenshot({ path: join(SHOTS, 'first-project.png') })
} catch (err) {
  note('FAIL', 'harness', String(err?.stack ?? err))
} finally {
  for (const e of [...new Set(pageErrors)]) note('FAIL', 'js', `uncaught: ${e}`)
  await cleanup()
}

// Counting WARN rather than everything-that-is-not-FAIL. The
// subtraction was right only while FAIL and WARN were the only
// severities this file used: the first PASS recorded here was
// reported as a warning, and a summary that invents warnings is one
// people stop reading.
const fails = findings.filter((f) => f.sev === 'FAIL').length
console.log(`\n=== first-run check: ${fails} FAIL, ${findings.filter((f) => f.sev === 'WARN').length} WARN ===`)
for (const f of findings) console.log(`[${f.sev}] ${f.area}: ${f.msg}`)
console.log(`\nscreenshots: ${SHOTS}`)
await new Promise((resolve) => process.stdout.write('', resolve))
process.exit(fails > 0 ? 1 : 0)
