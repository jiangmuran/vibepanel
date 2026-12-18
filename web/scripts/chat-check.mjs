// The Chat page, driven in a real browser against the real binary.
//
// What it covers: the rail link reaches /chat; every adapter this build has
// gets a card; a token saved on Telegram starts a channel whose health line
// says something within seconds; a 飞书 card shows its request URL after
// saving; the 微信 sign-in either draws a QR code or says why not; a rule is
// added, saved and previewed against a real session; the key table and the
// advanced mode's form save; a hook report with a message reaches the panel's
// message table and shows in the session list; a card's deep link opens the
// panel at that session; and the page fits at phone, tablet and desktop
// widths in both themes and both languages, with the shared probes for
// overflow, small targets, unnamed controls and faded controls.
//
// What it does not cover: any real IM. No message is sent anywhere; the
// Telegram token is a fake, and the channel's health line is expected to say
// so. The adapters' own tests cover the wire against fake servers.

import { chromium } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertFreshBuild } from './lib/fresh.mjs'
import { sweepStaleSockets } from './lib/stale.mjs'
import { findUnreachable } from './lib/overflow.mjs'
import { findSmallTargets } from './lib/tap.mjs'
import { findClippedTabs } from './lib/tabs.mjs'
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
const SOCKET = `vpchat-${process.pid}`
const BASE = `http://127.0.0.1:${PORT}`
const USERNAME = 'chat'
const PASSWORD = 'chat-check-password-1'

const findings = []
const note = (sev, where, msg) => {
  findings.push({ sev, where, msg })
  console.log(`[${sev}] ${where}: ${msg}`)
}
const pass = (where, msg) => console.log(`[ok]   ${where}: ${msg}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const work = mkdtempSync(join(tmpdir(), 'vpchat-'))
const SHOTS = join(work, 'shots')
mkdirSync(SHOTS, { recursive: true })

let server
let browser
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    server?.kill('SIGTERM')
    try {
      execFileSync('tmux', ['-L', SOCKET, 'kill-server'], { stdio: 'ignore' })
    } catch {
      /* nothing to kill */
    }
    process.exit(130)
  })
}

/** Waits for a predicate, polling; returns false rather than throwing. */
async function until(pred, ms = 8000, step = 150) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await pred()) return true
    await sleep(step)
  }
  return false
}

try {
  const busy = await fetch(`${BASE}/api/health`).then(() => true).catch(() => false)
  if (busy) throw new Error(`something is already answering on ${BASE}`)
  server = spawn(BIN, ['serve', '-addr', `127.0.0.1:${PORT}`, '-data-dir', join(work, 'data'),
    '-tmux-socket', SOCKET], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: work } })
  let log = ''
  server.stdout.on('data', (d) => { log += d })
  server.stderr.on('data', (d) => { log += d })
  let setupToken = ''
  for (let i = 0; i < 50 && !setupToken; i++) {
    await sleep(300)
    setupToken = (/^ {6}([A-Za-z0-9_-]{30,})$/m.exec(log) ?? [])[1] ?? ''
  }
  if (!setupToken) throw new Error(`no setup token in:\n${log}`)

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

  // A project and a session to route, address and deep-link to.
  const projectDir = join(work, 'proj')
  mkdirSync(projectDir, { recursive: true })
  const project = await must('POST', '/api/projects', { path: projectDir, name: 'chatproj' })
  const session = await must('POST', '/api/sessions', { projectId: project.id, command: ['sleep', '600'] })
  await must('PATCH', `/api/sessions/${session.id}`, { title: 'fix the bridge' })

  // The hook token, from the session's own environment: what a hook script
  // reads, read the same way.
  const hookToken = execFileSync('tmux', ['-L', SOCKET, 'show-environment', '-t', `=${session.tmuxName}`, 'VIBEPANEL_TOKEN'])
    .toString().trim().replace(/^VIBEPANEL_TOKEN=/, '')
  if (!hookToken) throw new Error('no hook token in the session environment')

  const page = await owner.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })

  // ── the way in ───────────────────────────────────────────────────────────
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' })
  await page.evaluate(() => localStorage.setItem('vibepanel.lang', 'zh'))
  await page.reload({ waitUntil: 'networkidle' })
  const settingsButton = page.locator('button[title="设置"], button[title="Settings"]').first()
  if (await settingsButton.count()) {
    await settingsButton.click()
    const link = page.getByTestId('settings-chat-link')
    if (await until(() => link.count().then((n) => n > 0), 4000)) {
      // The dialog is still settling when the link appears, and a settling
      // element is one playwright waits on forever; the link's job is its
      // href, so that is what is checked, then it is pressed.
      const href = await link.getAttribute('href')
      if (href !== '/chat') note('FAIL', 'rail', `the chat link points at ${href}`)
      else pass('rail', 'the settings rail links to /chat')
      // The two page links are rail items like the groups above them: the
      // same height, and the same step from one to the next. They were
      // packed tighter and read as a different, smaller list.
      await sleep(400)
      const boxes = await page.evaluate(() => {
        // The step is read between two adjacent groups. account and panel
        // stopped being adjacent when Resources got its own group, and a
        // pair two rows apart reads as a double step.
        const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, left: r.left, height: r.height } }
        const groups = [...document.querySelectorAll('[data-testid^="settings-group-"]')].slice(0, 2)
        const named = ['settings-sharing-link', 'settings-chat-link'].map((id) => document.querySelector(`[data-testid="${id}"]`))
        return [...groups, ...named].map((el) => (el ? box(el) : null))
      })
      if (boxes.some((b) => !b)) note('FAIL', 'rail', 'a rail item is missing')
      else {
        const [a, p, s, c] = boxes
        const tabStep = p.top - a.top
        const linkStep = c.top - s.top
        if (Math.abs(s.height - p.height) > 1 || Math.abs(linkStep - tabStep) > 1) {
          note('FAIL', 'rail', `page links are ${s.height}px tall a ${linkStep}px step; tabs are ${p.height}px a ${tabStep}px step`)
        } else pass('rail', `page links match the tabs: ${s.height}px, ${linkStep}px apart`)
      }
      await page.screenshot({ path: join(SHOTS, 'settings-rail-1400.png') })
    } else {
      note('FAIL', 'rail', 'no chat link in the settings rail')
    }
  } else {
    note('WARN', 'rail', 'could not find the settings button; going to /chat directly')
  }
  await page.goto(`${BASE}/chat`, { waitUntil: 'networkidle' })
  if (!(await until(() => page.getByTestId('chat').count().then((n) => n > 0)))) {
    throw new Error('the chat page did not render')
  }
  // One tab at a time now; each tab puts its sections on screen.
  const TABS = { channels: ['channels'], peers: ['peers'], routes: ['routes'], alerts: ['alerts'], assistant: ['assistant', 'keys'], log: ['log'] }
  const openTab = async (p, id) => {
    await p.getByTestId(`chat-tab-${id}`).click()
    await until(() => p.locator(`[data-section="${TABS[id][0]}"]`).count().then((n) => n > 0), 4000)
  }
  for (const [tabId, ids] of Object.entries(TABS)) {
    await openTab(page, tabId)
    for (const id of ids) {
      if ((await page.locator(`[data-section="${id}"]`).count()) === 0) note('FAIL', 'sections', `no ${id} section under the ${tabId} tab`)
    }
  }
  pass('sections', 'every tab puts its sections on screen')
  await openTab(page, 'channels')
  for (const kind of ['telegram', 'feishu', 'weixin']) {
    if (!(await page.getByTestId(`chat-overview-${kind}`).isVisible())) note('FAIL', 'channels', `no ${kind} overview card`)
  }
  pass('channels', 'a card per adapter')

  const openChannel = async (kind) => {
    await page.getByTestId(`chat-nav-${kind}`).click()
    await page.getByTestId(`chat-channel-${kind}`).waitFor({ state: 'visible' })
  }
  const expectStep = async (kind, step, progress) => {
    const headings = page.getByTestId(`chat-channel-${kind}`).locator('.chat-step-heading')
    const state = await headings.evaluateAll((els) => els.map((el) => ({ open: el.getAttribute('aria-expanded') === 'true', locked: el.disabled })))
    if (state.filter((s) => s.open).length !== 1 || !state[step - 1]?.open || state.some((s, i) => s.locked !== (i + 1 > progress))) {
      note('FAIL', 'steps', `${kind}: expected step ${step}, progress ${progress}; got ${JSON.stringify(state)}`)
    } else pass('steps', `${kind}: only step ${step} is open, later steps are locked`)
  }
  await page.getByTestId('chat-overview-telegram').click()
  await expectStep('telegram', 1, 1)
  await page.fill('#chat-telegram-token', 'unfinished-token')
  await openChannel('feishu')
  await openChannel('telegram')
  if (await page.inputValue('#chat-telegram-token') !== 'unfinished-token') note('FAIL', 'channels', 'changing adapters discarded the token draft')
  else pass('channels', 'adapter navigation retains the credential draft')
  // And across sections: People is where somebody goes mid-setup to see who
  // has said hello, and the cards were unmounted on the way.
  await openTab(page, 'peers')
  await openChannel('telegram')
  if (await page.inputValue('#chat-telegram-token') !== 'unfinished-token') note('FAIL', 'channels', 'visiting People discarded the token draft')
  else pass('channels', 'a visit to People keeps the credential draft')
  await page.reload({ waitUntil: 'networkidle' })
  await page.getByTestId('chat-channel-telegram').waitFor({ state: 'visible' })
  if (!page.url().endsWith('#channels/telegram')) note('FAIL', 'channels', 'the selected adapter did not survive reload')
  else pass('channels', 'adapter detail has a reloadable URL')

  // ── Consent: nothing reaches an outside service before the owner accepts ─
  const refused = await api('PUT', '/api/chat/channels/telegram', { enabled: true, values: { token: '1:x' } })
  if (refused.status !== 409) note('FAIL', 'consent', `switching a channel on without consent answered ${refused.status}`)
  else pass('consent', 'the server refuses to switch a channel on before consent')

  // ── Telegram: a fake token becomes a channel whose health line speaks ────
  await page.fill('#chat-telegram-token', '123456:not-a-real-token')
  await page.getByTestId('chat-save-telegram').click()
  const asked = await until(() => page.getByTestId('confirm-dialog').count().then((n) => n > 0), 5000)
  if (!asked) note('FAIL', 'consent', 'saving the first channel did not ask for consent')
  else {
    const body = (await page.getByTestId('confirm-body').textContent()) ?? ''
    if (!/Telegram/.test(body)) note('FAIL', 'consent', `the consent does not name where content goes: ${body}`)
    else pass('consent', 'the first channel asks, naming the services')
    await page.getByTestId('confirm-yes').click()
  }
  const health = page.getByTestId('chat-health-telegram')
  const spoke = await until(async () => {
    const text = await health.textContent().catch(() => '')
    return /运行中|已停止|Running|Stopped/.test(text ?? '')
  }, 10000)
  if (!spoke) note('FAIL', 'telegram', `the health line never said anything: ${await health.textContent().catch(() => '')}`)
  else pass('telegram', `health line: ${(await health.textContent()).trim().slice(0, 80)}`)
  const chatAfterSave = await must('GET', '/api/chat')
  const tg = chatAfterSave.channels.find((c) => c.kind === 'telegram')
  if (!tg || !tg.secretSet.token || 'token' in tg.values) note('FAIL', 'telegram', `the token leaked or was not stored: ${JSON.stringify(tg)}`)
  else pass('telegram', 'the token is stored and not returned')
  await expectStep('telegram', 2, 2)

  // ── 飞书: the request URL appears once saved ─────────────────────────────
  await openChannel('feishu')
  await expectStep('feishu', 1, 1)
  await page.fill('#chat-feishu-app_id', 'cli_test')
  await page.fill('#chat-feishu-app_secret', 'secret')
  await page.fill('#chat-feishu-verification_token', 'verify')
  await page.getByTestId('chat-save-feishu').click()
  await page.waitForTimeout(300)
  if ((await page.getByTestId('confirm-dialog').count()) > 0) note('FAIL', 'consent', 'asked again after it was accepted')
  const urlShown = await until(() => page.locator('[data-testid="chat-channel-feishu"] code').count().then((n) => n > 0), 8000)
  if (!urlShown) note('FAIL', 'feishu', 'no request URL after saving')
  else {
    const shown = await page.locator('[data-testid="chat-channel-feishu"] code').first().textContent()
    if (!shown.includes('/api/chat/hooks/feishu')) note('FAIL', 'feishu', `request URL is ${shown}`)
    else pass('feishu', `request URL ${shown}`)
  }
  await expectStep('feishu', 2, 2)
  await page.getByTestId('chat-webhook-next-feishu').click()
  await expectStep('feishu', 3, 3)
  await page.getByTestId('chat-channel-feishu').locator('.chat-step-heading').nth(0).click()
  await expectStep('feishu', 1, 3)
  await page.getByTestId('chat-channel-feishu').locator('.chat-step-heading').nth(2).click()
  await expectStep('feishu', 3, 3)

  // The door answers 404 to a challenge for a kind that is not running as a
  // webhook... 飞书 is: the handshake needs the verification token. A wrong
  // one must be refused.
  const bad = await fetch(`${BASE}/api/chat/hooks/feishu`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'url_verification', challenge: 'x', token: 'wrong' }),
  })
  if (bad.status === 200) note('FAIL', 'feishu', 'a handshake with the wrong token was accepted')
  else pass('feishu', `a handshake with the wrong token gets ${bad.status}`)
  const good = await fetch(`${BASE}/api/chat/hooks/feishu`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'url_verification', challenge: 'abc', token: 'verify' }),
  })
  const goodBody = await good.text()
  if (good.status !== 200 || !goodBody.includes('abc')) note('FAIL', 'feishu', `handshake: ${good.status} ${goodBody}`)
  else pass('feishu', 'the handshake answers the challenge')

  // ── 微信: sign-in starts, and either draws or says why not ───────────────
  await openChannel('weixin')
  await page.getByTestId('chat-login-start-weixin').click()
  const loginLine = page.getByTestId('chat-login-weixin')
  const loginSpoke = await until(async () => {
    if ((await page.locator('[data-testid="chat-channel-weixin"] img').count()) > 0) return true
    const text = await loginLine.textContent().catch(() => '')
    return (text ?? '').trim().length > 0
  }, 25000)
  if (!loginSpoke) {
    // No network, or the IM did not answer: the button must at least say so
    // through a toast rather than sit there.
    const toast = await page.getByTestId('toast').count()
    if (toast === 0) note('FAIL', 'weixin', 'sign-in neither drew a code nor said anything')
    else pass('weixin', 'sign-in could not start and said so')
  } else {
    pass('weixin', (await page.locator('[data-testid="chat-channel-weixin"] img').count()) > 0 ? 'a QR code is on screen' : `sign-in said: ${(await loginLine.textContent()).trim()}`)
  }

  // ── a hook report carries a message, and the session gets a handle ──────
  const report = await fetch(`${BASE}/api/hook/state?sessionId=${session.id}&state=waiting`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hookToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'go test ./...' } }),
  })
  if (report.status !== 204) note('FAIL', 'hook', `hook report: ${report.status}`)
  const chat = await must('GET', '/api/chat')
  const row = chat.sessions.find((s) => s.id === session.id)
  if (!row || row.handle < 1 || row.title !== 'fix the bridge') note('FAIL', 'hook', `session not listed with a handle: ${JSON.stringify(row)}`)
  else pass('hook', `session listed as [${row.handle}] ${row.title}`)

  // ── rules: add, save, preview ───────────────────────────────────────────
  await page.reload({ waitUntil: 'networkidle' })
  await openTab(page, 'routes')
  await page.getByText('加一条规则').click()
  const rule = page.getByTestId('chat-rule-0')
  await rule.locator('input[placeholder="规则名"]').fill('test rule')
  await page.getByTestId('chat-save-routes').click()
  const saved = await until(async () => (await must('GET', '/api/chat')).routes.rules.some((r) => r.name === 'test rule'))
  if (!saved) note('FAIL', 'routes', 'the rule did not save')
  else pass('routes', 'a rule saves')
  await page.getByTestId('chat-preview-session').selectOption(session.id)
  const previewed = await until(() => page.getByTestId('chat-preview-result').count().then((n) => n > 0))
  if (!previewed) note('FAIL', 'routes', 'no preview result')
  else pass('routes', `preview: ${(await page.getByTestId('chat-preview-result').textContent()).trim()}`)
  const bogus = await api('PUT', '/api/chat/routes', { rules: [{ enabled: true, screenshot: 'maybe' }], default: { to: ['*'] } })
  if (bogus.status !== 400) note('FAIL', 'routes', `a bad table was accepted: ${bogus.status}`)
  else pass('routes', 'a bad table is refused')

  // ── alerts: thresholds save, nonsense is refused ────────────────────────
  await openTab(page, 'alerts')
  await page.getByTestId('chat-alert-cpuMinutes').fill('15')
  await page.getByTestId('chat-save-alerts').click()
  const alertsSaved = await until(async () => (await must('GET', '/api/chat')).alerts.cpuMinutes === 15)
  if (!alertsSaved) note('FAIL', 'alerts', 'the alert thresholds did not save')
  else pass('alerts', 'alert thresholds save')
  const silly = await api('PUT', '/api/chat/alerts', { enabled: true, cpuPercent: 5, cpuMinutes: 1, memPercent: 90, diskPercent: 90, to: ['*'] })
  if (silly.status !== 400) note('FAIL', 'alerts', `a threshold of 5% was accepted: ${silly.status}`)
  else pass('alerts', 'a threshold that would alert all day is refused')

  // ── keys and the advanced mode's form ───────────────────────────────────
  await openTab(page, 'assistant')
  await page.getByTestId('chat-key-codex-approve').fill('y Enter')
  await page.locator('[data-testid="chat-keys"] button', { hasText: '保存' }).click()
  const keysSaved = await until(async () => {
    const c = await must('GET', '/api/chat')
    return JSON.stringify(c.tools.codex.approve) === JSON.stringify(['y', 'Enter'])
  })
  if (!keysSaved) note('FAIL', 'keys', 'the key table did not save')
  else pass('keys', 'the key table saves')
  const evil = await api('PUT', '/api/chat/keys', { codex: { approve: ['rm -rf /'], deny: ['n'], interrupt: ['Escape'], submit: ['Enter'] } })
  if (evil.status !== 400) note('FAIL', 'keys', `a key with a space was accepted: ${evil.status}`)
  else pass('keys', 'a key that is text is refused')

  await openTab(page, 'peers')
  await page.getByTestId('chat-lang').selectOption('en')
  const langSaved = await until(async () => (await must('GET', '/api/chat')).lang === 'en')
  if (!langSaved) note('FAIL', 'assistant', 'the bot language did not save')
  else pass('assistant', 'the bot language saves')
  const asst = await api('PUT', '/api/chat/assistant', { enabled: false, harness: 'codex', model: '', profileId: '', maxTurns: 4, budgetUsd: 1, timeoutSeconds: 60 })
  if (asst.status !== 200) note('FAIL', 'assistant', `save: ${asst.status} ${JSON.stringify(asst.body)}`)
  else pass('assistant', 'the advanced mode saves')

  // ── the tools door: the owner's cookie does not open it ─────────────────
  const tools = await api('GET', '/api/chat/tools/sessions')
  if (tools.status !== 401) note('FAIL', 'tools', `the session cookie reached the tools: ${tools.status}`)
  else pass('tools', 'the tools door refuses the session cookie')

  // ── the deep link opens the panel at the session ────────────────────────
  await page.goto(`${BASE}/?session=${session.id}`, { waitUntil: 'networkidle' })
  const selected = await until(() => page.evaluate(() => localStorage.getItem('vibepanel.selected')).then((v) => v === session.id))
  if (!selected) note('FAIL', 'deeplink', 'the session was not selected')
  else if (!page.url().endsWith('/')) note('FAIL', 'deeplink', `the query stayed on the address bar: ${page.url()}`)
  else pass('deeplink', 'opens the panel at the session and clears the query')

  // ── layout at every size, theme and language ────────────────────────────
  for (const lang of ['zh', 'en']) {
    for (const theme of ['light', 'dark']) {
      for (const [w, h] of [[400, 800], [820, 1000], [1400, 950]]) {
        const where = `layout/${lang}/${theme}/${w}`
        // Touch emulation at the phone width, because that is the device the
        // scan below is about: the 44px floor in styles.css is behind
        // `(pointer: coarse)`, so a narrow window with a mouse measures the
        // desktop sizes and reports every header control as a small target --
        // four warnings that said nothing about a phone, while a control that
        // really is small on one (a link that the floor did not cover) sat
        // among them unnoticed.
        //
        // hasTouch *and* isMobile: Chromium reports `(pointer: coarse)` only
        // under real touch emulation, and hasTouch alone did not produce it --
        // the four warnings came back unchanged, which is how the first
        // version of this was found to be measuring nothing new.
        const phone = w === 400
        const ctx = await browser.newContext({
          viewport: { width: w, height: h },
          hasTouch: phone,
          isMobile: phone,
        })
        const tab = await ctx.newPage()
        const tabErrors = []
        tab.on('pageerror', (e) => tabErrors.push(String(e)))
        await tab.goto(`${BASE}/`, { waitUntil: 'commit' })
        await tab.evaluate(([l, t]) => {
          localStorage.setItem('vibepanel.lang', l)
          localStorage.setItem('vibepanel.theme', t)
        }, [lang, theme])
        // The cookie is per context; sign this one in the same way.
        await ctx.request.post(`${BASE}/api/auth/login`, { data: { username: USERNAME, password: PASSWORD }, headers: { Origin: BASE } })
        await tab.goto(`${BASE}/chat`, { waitUntil: 'networkidle' })
        if (!(await until(() => tab.getByTestId('chat').count().then((n) => n > 0), 6000))) {
          note('FAIL', where, 'the page did not render')
          await ctx.close()
          continue
        }
        await sleep(500)
        // Before the screenshots: a fullPage screenshot re-applies the page's
        // device metrics without the touch emulation this context was made
        // with, so `(pointer: coarse)` is false from then on and the scan
        // below measures a narrow desktop instead of a phone. Measured --
        // maxTouchPoints 1 before the first screenshot and 0 after it.
        if (w === 400) {
          const { small } = await findSmallTargets(tab, 32)
          if (small.length) note('WARN', where, `small tap targets: ${small.slice(0, 5).join(', ')}`)
        }
        await tab.screenshot({ path: join(SHOTS, `chat-${lang}-${theme}-${w}.png`), fullPage: true })
        // The page scrolls inside its own root, which fullPage cannot see
        // past, so each section is also photographed on its own at the
        // phone width, where a reviewer needs it most.
        if (w === 400) {
          for (const id of Object.keys(TABS)) {
            await openTab(tab, id)
            await sleep(200)
            await tab.screenshot({ path: join(SHOTS, `chat-${lang}-${theme}-${w}-${id}.png`), fullPage: true })
          }
          await openTab(tab, 'channels')
        }
        for (const kind of ['feishu', 'telegram', 'weixin']) {
          await tab.getByTestId(`chat-nav-${kind}`).click()
          await tab.getByTestId(`chat-channel-${kind}`).waitFor({ state: 'visible' })
          const scan = await findUnreachable(tab, sleep)
          if (scan.found.length) note('FAIL', `${where}/${kind}`, `unreachable detail: ${scan.found.slice(0, 4).join(' | ')}`)
          const unnamedDetail = await findUnnamedControls(tab)
          if (unnamedDetail.length) note('FAIL', `${where}/${kind}`, `unnamed: ${unnamedDetail.slice(0, 4).join(', ')}`)
          await tab.screenshot({ path: join(SHOTS, `chat-${lang}-${theme}-${w}-${kind}.png`), fullPage: true })
        }
        await openTab(tab, 'channels')
        const overflowX = await tab.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)
        if (overflowX) note('FAIL', where, 'the page is wider than the screen')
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

  // ── tabs: never narrower than their label, never silently clipped ──────
  // English at the wide end, where "Alerts" ran into the next tab's icon, and
  // Chinese at 320px, where the strip showed three of five with nothing to say
  // there were more. The other two corners are the same code with the other
  // failure, so they are cheap and run too.
  for (const [lang, w] of [['en', 1440], ['zh', 320], ['en', 320], ['zh', 1440]]) {
    const where = `tabs/${lang}/${w}`
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } })
    const tab = await ctx.newPage()
    await tab.goto(`${BASE}/`, { waitUntil: 'commit' })
    await tab.evaluate((l) => localStorage.setItem('vibepanel.lang', l), lang)
    await ctx.request.post(`${BASE}/api/auth/login`, { data: { username: USERNAME, password: PASSWORD }, headers: { Origin: BASE } })
    await tab.goto(`${BASE}/chat`, { waitUntil: 'networkidle' })
    if (!(await until(() => tab.getByTestId('chat-tab-alerts').count().then((n) => n > 0), 6000))) {
      note('FAIL', where, 'the chat tabs did not render')
      await ctx.close()
      continue
    }
    await sleep(400)
    const chat = await findClippedTabs(tab)
    if (chat.examined < 2) note('FAIL', where, `measured ${chat.examined} language tabs`)
    else if (chat.out.length) note('FAIL', where, `language tabs: ${chat.out.slice(0, 4).join(' | ')}`)
    else pass(where, 'language tabs fit their labels and are reachable')
    const navigation = tab.locator('.chat-nav-item')
    const navFailures = []
    for (let i = 0; i < await navigation.count(); i++) {
      const item = navigation.nth(i)
      await item.scrollIntoViewIfNeeded()
      const problem = await item.evaluate((el) => {
        const r = el.getBoundingClientRect()
        const nav = el.closest('nav').getBoundingClientRect()
        if (el.scrollWidth > el.clientWidth + 1) return `${el.textContent}: clipped label`
        if (r.left < Math.max(0, nav.left) - 1 || r.right > Math.min(innerWidth, nav.right) + 1) return `${el.textContent}: unreachable navigation item`
        return ''
      })
      if (problem) navFailures.push(problem)
    }
    if (await navigation.count() !== Object.keys(TABS).length + 3) note('FAIL', where, 'missing navigation destinations')
    else if (navFailures.length) note('FAIL', where, navFailures.join(' | '))
    else pass(where, 'every navigation destination fits and scrolls into reach')

    await tab.goto(`${BASE}/`, { waitUntil: 'networkidle' })
    await tab.locator('button[title="设置"], button[title="Settings"]').first().click()
    if (await until(() => tab.getByTestId('settings-rail').count().then((n) => n > 0), 4000)) {
      await sleep(500)
      const rail = await findClippedTabs(tab)
      if (rail.examined < 5) note('FAIL', where, `measured ${rail.examined} settings tabs`)
      else if (rail.out.length) note('FAIL', where, `settings tabs: ${rail.out.slice(0, 4).join(' | ')}`)
      else pass(where, 'settings tabs fit their labels and are reachable')
    } else {
      note('FAIL', where, 'the settings rail did not render')
    }
    await ctx.close()
  }

  if (errors.length) note('FAIL', 'console', errors.slice(0, 5).join(' | '))
  else pass('console', 'no page errors on the main tab')
} catch (e) {
  note('FAIL', 'chat-check', e.stack ?? String(e))
} finally {
  await browser?.close().catch(() => {})
  server?.kill('SIGTERM')
  try {
    execFileSync('tmux', ['-L', SOCKET, 'kill-server'], { stdio: 'ignore' })
  } catch {
    /* no server left to kill */
  }
}

const fails = findings.filter((f) => f.sev === 'FAIL').length
const warns = findings.filter((f) => f.sev === 'WARN').length
console.log(`\nscreenshots: ${SHOTS}`)
console.log(`=== chat check: ${fails} FAIL, ${warns} WARN ===`)
process.exit(fails > 0 ? 1 : 0)
