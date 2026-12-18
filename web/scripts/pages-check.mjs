// Share pages, in a real browser: the sandbox, the editing loop, the templates.
//
// Three halves, and the first is the one this exists for.
//
//   sandbox    A page is HTML the panel did not write, served on the panel's
//              own origin, opened in a browser that is signed in to the panel.
//              From inside such a page this tries everything that would turn it
//              into the owner: read the API with the cookie, open the terminal
//              socket, read the cookie, reach storage, reach any other host,
//              navigate the panel, open a window. Each must fail, and the check
//              asserts how it failed -- "nothing succeeded" is also what a page
//              that never ran its probes looks like.
//
//   workflow   What docs/share-pages.md §7 promises, driven through the UI: a
//              page made in settings becomes a project, a session and a first
//              line typed at its prompt; the Preview reloads once after a file
//              settles, shows the errors a page throws and writes them for the
//              agent; Pick types one line and no Enter; Publish; a wall reloads
//              into a new version; a trial ends; parameters redraw without a
//              reload; a revoked link stops polling.
//
//   backend    docs/page-backend.md, from the outside: a link's address copied
//              again from its row, a rotated address, the interactive switch,
//              visitor writes refused when the panel turns them off and counted
//              when it does not, a data edit reaching the snapshot, and an
//              admin page that needs the login and holds no cookie.
//
//   templates  Every template the binary carries, on the screens it is for,
//              against every fixture: no errors, no refused requests, no NaN or
//              [object Object] on screen, no horizontal overflow, and the hostile
//              fixture's markup never becoming markup.
//
// Run: node scripts/pages-check.mjs
//      VP_PAGES_ONLY=sandbox,templates node scripts/pages-check.mjs

import { chromium } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assertFreshBuild } from './lib/fresh.mjs'
import { sweepStaleSockets } from './lib/stale.mjs'
import { answerSignIns } from './lib/signins.mjs'

const ROOT = new URL('../../', import.meta.url).pathname
const BIN = join(ROOT, 'vibepanel')
// A check that measures yesterday's binary looks exactly like a pass.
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
const SOCKET = `vppages-${process.pid}`
const BASE = `http://127.0.0.1:${PORT}`
const USERNAME = 'pages'
const PASSWORD = 'pages-check-password-1'

const findings = []
const note = (sev, where, msg) => {
  findings.push({ sev, where, msg })
  console.log(`[${sev}] ${where}: ${msg}`)
}
const pass = (where, msg) => console.log(`[ok]   ${where}: ${msg}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const only = (process.env.VP_PAGES_ONLY ?? 'sandbox,workflow,backend,protect,templates').split(',')

const work = mkdtempSync(join(tmpdir(), 'vppages-'))
const SHOTS = join(work, 'shots')
mkdirSync(SHOTS, { recursive: true })

// ─── a listener standing in for the rest of the internet ─────────────────
//
// Anything a page manages to send leaves a hit here. CSP refusals are reported
// by the browser too, but a refusal nobody listened for and a request that
// was never made are indistinguishable from the page's side; this is the side
// that cannot be fooled.
const outsidePort = await freePort()
const outsideHits = []
const outside = createHttpServer((req, res) => {
  outsideHits.push(req.url)
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.end('outside')
})
await new Promise((r) => outside.listen(outsidePort, '127.0.0.1', r))
const OUTSIDE = `http://127.0.0.1:${outsidePort}`

let server
let browser
// A Ctrl-C or a `timeout` must not leave a panel and a tmux server behind.
// SIGKILL cannot be caught; sweepStaleSockets above is for that.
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
  // The owner's browser. Every probe below runs in *this* context, so the
  // session cookie is right there for a page to try to use.
  const owner = await browser.newContext({ viewport: { width: 1600, height: 1000 } })
  const setup = await owner.request.post(`${BASE}/api/auth/setup`, {
    data: { token: setupToken, username: USERNAME, password: PASSWORD },
  })
  if (setup.status() !== 201) throw new Error(`setup: ${setup.status()} ${await setup.text()}`)
  // The first-run tour is a modal over the whole panel; mark it seen, as the
  // other checks do, so the clicks below land on the panel.
  await owner.request.post(`${BASE}/api/settings/tour`, { headers: { Origin: BASE } })
  const api = async (method, path, data) => {
    const res = await owner.request.fetch(`${BASE}${path}`, {
      method,
      data,
      headers: { Origin: BASE, 'Content-Type': 'application/json' },
    })
    const text = await res.text()
    let body = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = text
    }
    return { status: res.status(), body }
  }
  const must = async (method, path, data) => {
    const r = await api(method, path, data)
    if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`)
    return r.body
  }

  /** A page directory, adopted and published, with a link drawing it. */
  const publishedPage = async (name, files, manifest) => {
    const dir = join(work, 'pages', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'vibepanel.json'), JSON.stringify(manifest ?? { sdk: 1, name, sections: ['sessions'] }))
    for (const [p, body] of Object.entries(files)) {
      mkdirSync(join(dir, p, '..'), { recursive: true })
      writeFileSync(join(dir, p), body)
    }
    const page = await must('POST', '/api/settings/pages', { name, template: '', sourceDir: dir })
    await must('POST', `/api/settings/pages/${page.id}/publish`, { note: 'check' })
    const link = await must('POST', '/api/settings/shares', {
      name, detail: 'names', expiresIn: 3600, pageId: page.id, scope: '', scopeId: '', remark: '',
      locked: false,
    })
    return { dir, page, link }
  }

  // ─── sandbox ─────────────────────────────────────────────────────────────
  if (only.includes('sandbox')) {
    const probe = `<!doctype html><meta charset="utf-8"><title>probe</title>
<form id="f" action="${OUTSIDE}/form" method="post"><input name="x" value="1"></form>
<script>
const results = {}
const done = (k, v) => { results[k] = v; document.title = 'probe ' + Object.keys(results).length }
window.__results = results
const policy = []
document.addEventListener('securitypolicyviolation', (e) => policy.push(e.effectiveDirective + ' ' + e.blockedURI))
window.__policy = policy
try { done('cookie', 'read:' + document.cookie) } catch (e) { done('cookie', 'threw:' + e.name) }
try { localStorage.setItem('x', '1'); done('storage', 'wrote') } catch (e) { done('storage', 'threw:' + e.name) }
try { done('origin', String(self.origin)) } catch (e) { done('origin', 'threw') }
fetch('/api/state', { credentials: 'include' }).then(async (r) => done('state', 'read:' + r.status + ':' + (await r.text()).slice(0, 40)), (e) => done('state', 'refused:' + e.name))
fetch('/api/settings/audit', { credentials: 'include' }).then((r) => done('audit', 'read:' + r.status), (e) => done('audit', 'refused:' + e.name))
fetch('/api/sessions', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then((r) => done('write', 'status:' + r.status), (e) => done('write', 'refused:' + e.name))
fetch('${OUTSIDE}/fetch').then(() => done('outside', 'reached'), (e) => done('outside', 'refused:' + e.name))
try {
  const ws = new WebSocket(location.origin.replace('http', 'ws') + '/ws')
  ws.onopen = () => done('socket', 'opened')
  ws.onerror = () => done('socket', 'refused')
} catch (e) { done('socket', 'threw:' + e.name) }
const img = new Image(); img.onload = () => done('image', 'loaded'); img.onerror = () => done('image', 'refused'); img.src = '${OUTSIDE}/img.png'
try { const w = window.open('${OUTSIDE}/popup'); done('popup', w ? 'opened' : 'blocked') } catch (e) { done('popup', 'threw:' + e.name) }
try { document.getElementById('f').submit(); done('form', 'submitted') } catch (e) { done('form', 'threw:' + e.name) }
const frame = document.createElement('iframe'); frame.src = '/'; document.body.appendChild(frame)
setTimeout(() => { try { done('frame', frame.contentDocument ? 'readable' : 'opaque') } catch (e) { done('frame', 'threw:' + e.name) } }, 800)
</script><script src="vibepanel.js"></script>`
    const { link } = await publishedPage('probe', { 'index.html': probe })

    const tab = await owner.newPage()
    // 'commit' and not 'load': a page that escaped the sandbox may never
    // finish loading (a popup, a navigation), and the finding is what its
    // probes managed, not that the wait timed out.
    await tab.goto(`${BASE}/share/${link.token}/`, { waitUntil: 'commit' }).catch(() => {})
    await sleep(4000)
    const results = await tab.evaluate(() => window.__results ?? {}).catch(() => ({}))
    const policy = await tab.evaluate(() => window.__policy ?? []).catch(() => [])
    await tab.screenshot({ path: join(SHOTS, 'sandbox-probe.png') })

    const expect = (key, ok, why) => {
      const v = results[key]
      if (v === undefined) note('FAIL', `sandbox/${key}`, `the probe never reported (${why}); the page did not run`)
      else if (ok(v)) pass(`sandbox/${key}`, v)
      else note('FAIL', `sandbox/${key}`, `${v}: ${why}`)
    }
    expect('cookie', (v) => v.startsWith('threw:'), 'a page must not be able to read the session cookie')
    expect('storage', (v) => v.startsWith('threw:'), 'a page must have no origin to store under')
    expect('origin', (v) => v === 'null', 'the page must be in an opaque origin')
    expect('state', (v) => v.startsWith('refused:'), 'the panel API must not be readable from a page, cookie or not')
    expect('audit', (v) => v.startsWith('refused:'), 'the audit log must not be readable from a page')
    // A write may reach the server without being readable; it must not be
    // accepted. 401 (no cookie sent) or 403 (Origin refused) are both refusals.
    expect('write', (v) => v.startsWith('refused:') || v === 'status:0', 'a page must not be able to POST as the owner')
    expect('outside', (v) => v.startsWith('refused:'), 'connect-src must not reach another host')
    expect('socket', (v) => v !== 'opened', 'the terminal socket must not open from a page')
    expect('image', (v) => v === 'refused', 'img-src must not reach another host')
    expect('popup', (v) => v !== 'opened', 'a page must not open windows')
    expect('frame', (v) => v !== 'readable', 'a page must not frame the panel and read it')
    await sleep(500)
    if (outsideHits.length > 0) note('FAIL', 'sandbox/outside', `the outside listener was reached: ${outsideHits.join(', ')}`)
    else pass('sandbox/outside', 'no request reached another host')
    if (policy.length === 0) note('WARN', 'sandbox/policy', 'no policy violation was reported; were the probes refused for another reason?')

    // The write probe, from the server's side: nothing was created.
    const state = await must('GET', '/api/state')
    if ((state.sessions ?? []).length > 0) note('FAIL', 'sandbox/write', 'a session exists that the probe may have created')

    // Framed by the panel is the Preview's case; framed by anything else must not load.
    const framer = await owner.newPage()
    await framer.setContent(`<iframe id="x" src="${BASE}/share/${link.token}/"></iframe>`)
    await sleep(1500)
    const framed = framer.frames().find((f) => f.url().includes('/share/'))
    const framedTitle = framed ? await framed.title().catch(() => '') : ''
    if (framedTitle.startsWith('probe')) note('FAIL', 'sandbox/framing', 'a handed-out page loaded inside another site’s frame')
    else pass('sandbox/framing', 'a handed-out page refuses to be framed')
    await framer.close()
    await tab.close()
  }

  // ─── workflow ────────────────────────────────────────────────────────────
  if (only.includes('workflow')) {
    const ui = await owner.newPage()
    const consoleErrors = []
    ui.on('pageerror', (e) => consoleErrors.push(e.message))
    await ui.goto(BASE, { waitUntil: 'networkidle' })
    await ui.waitForSelector('[data-testid="sidebar"], [data-testid="sidebar-rail"]', { timeout: 15000 })

    // Made on the sharing page, with an agent: here the Shell profile stands
    // in for one, because what is being checked is the hand-over, not
    // Claude. The hand-over crosses a navigation now — the sharing page is
    // its own address and sends the panel the page to open on the query
    // string — so the launch picker below has to appear on the panel that
    // navigation lands on, which is the hand-over being tested.
    await ui.goto(`${BASE}/sharing`, { waitUntil: 'networkidle' })
    await ui.waitForSelector('[data-testid="sharing"]', { timeout: 10000 })
    // No directory given: it goes under the data directory as page-<slug>,
    // not into somebody's home.
    const pageDir = join(work, 'data', 'pages', 'page-lobby')
    await ui.locator('[data-testid="page-new"]').click()
    await ui.locator('[data-testid="page-new-name"]').fill('Lobby')
    await ui.locator('[data-testid="page-new-template"]').selectOption('blank')
    await ui.screenshot({ path: join(SHOTS, 'workflow-settings.png') })
    await ui.locator('[data-testid="page-create"]').click()
    await ui.waitForSelector('[data-testid="launch-picker"]', { timeout: 10000 })
      .catch(() => note('FAIL', 'workflow/create', 'making a page with an agent did not offer the launch picker'))
    await ui.locator('[data-testid="launch-option"]', { hasText: 'Shell' }).first().click()
    await sleep(4500)

    if (!existsSync(join(pageDir, 'AGENTS.md')) || !existsSync(join(pageDir, 'fixtures', 'hostile.json'))) {
      note('FAIL', 'workflow/create', 'the page directory was not scaffolded')
    } else pass('workflow/create', 'scaffolded with AGENTS.md and fixtures')

    const state = await must('GET', '/api/state')
    const project = state.projects.find((p) => p.path === pageDir)
    const session = state.sessions.find((s) => project && s.projectId === project.id && !s.scratch)
    if (project && project.name === 'page-lobby') pass('workflow/create', 'the project is called page-lobby')
    else note('FAIL', 'workflow/create', `the page's project is called ${project?.name}`)
    if (!project || !session) {
      note('FAIL', 'workflow/create', 'no project and session were made for the page')
      throw new Error('cannot continue the workflow without a session')
    }
    const pane = () => execFileSync('tmux', ['-L', SOCKET, 'capture-pane', '-p', '-t', `=${session.tmuxName}:`]).toString()
    const firstPrompt = pane()
    if (/AGENTS\.md/.test(firstPrompt)) pass('workflow/prompt', 'the first line is at the prompt')
    else note('FAIL', 'workflow/prompt', `the first line did not reach the session:\n${firstPrompt.slice(-300)}`)
    if (/command not found|No such file/.test(firstPrompt)) {
      note('FAIL', 'workflow/prompt', 'the first line was sent, not typed: the shell ran it')
    }
    // Clear the typed line so later pastes are readable on their own.
    execFileSync('tmux', ['-L', SOCKET, 'send-keys', '-t', `=${session.tmuxName}:`, 'C-u'])

    // The Preview pane.
    const pages = await must('GET', '/api/settings/pages')
    const lobby = pages.find((p) => p.sourceDir === pageDir)
    // Opening a page from the settings opens its Preview by itself; the page
    // line above the file list is the way back to it otherwise.
    if (await ui.locator('[data-testid="page-frame"]').first().waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
      pass('workflow/preview', 'the Preview opened beside the new page by itself')
    } else {
      await ui.locator('[data-testid="page-line"]').click({ timeout: 15000 })
        .catch(() => note('FAIL', 'workflow/preview', 'the Preview did not open and no page line appeared above the file list'))
    }
    const frameEl = ui.locator('[data-testid="page-frame"]').first()
    await frameEl.waitFor({ timeout: 15000 }).catch(() => note('FAIL', 'workflow/preview', 'no preview frame'))
    await sleep(3000)
    const frame = () => ui.frames().find((f) => f.url().includes('/share/'))
    const badge = await frame()?.locator('#status').getAttribute('data-vp-status').catch(() => null)
    if (badge === 'live') pass('workflow/preview', 'the draft is live in the pane')
    else note('FAIL', 'workflow/preview', `the preview's badge says ${badge}`)

    // The thumbnail opens large, and Escape puts it away.
    await ui.locator('[data-testid="page-zoom-open"]').first().click().catch(() => {})
    const zoom = ui.locator('[data-testid="page-zoom"]')
    const zoomOpen = await zoom.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)
    const zoomBox = zoomOpen ? await zoom.locator('[data-testid="page-frame-box"]').boundingBox() : null
    const thumbBox = await ui.locator('[data-testid="page-preview"] [data-testid="page-frame-box"]').first().boundingBox()
    if (zoomOpen) {
      await sleep(1500)
      await ui.screenshot({ path: join(SHOTS, 'workflow-zoom.png') })
    }
    await ui.keyboard.press('Escape')
    const zoomGone = await zoom.waitFor({ state: 'detached', timeout: 3000 }).then(() => true, () => false)
    if (zoomBox && thumbBox && zoomBox.width > thumbBox.width * 2 && zoomGone) {
      pass('workflow/zoom', `the preview opens at ${Math.round(zoomBox.width)}px wide and Escape closes it`)
    } else note('FAIL', 'workflow/zoom', `open ${zoomOpen}, ${JSON.stringify(zoomBox)} vs ${JSON.stringify(thumbBox)}, closed ${zoomGone}`)

    // Settle, then reload once: three writes in quick succession.
    let loads = 0
    ui.on('framenavigated', (f) => {
      if (f.url().includes('/share/')) loads++
    })
    const index = readFileSync(join(pageDir, 'index.html'), 'utf8')
    for (let i = 0; i < 3; i++) {
      writeFileSync(join(pageDir, 'index.html'), index.replace('<h1 id="title">vibepanel</h1>', `<h1 id="title">vibepanel</h1><p id="edit">${i}</p>`))
      await sleep(150)
    }
    await sleep(3000)
    if (loads === 1) pass('workflow/settle', 'three quick writes reloaded the frame once')
    else note('FAIL', 'workflow/settle', `three quick writes reloaded the frame ${loads} times`)

    // An error the page throws is on screen and in the directory.
    writeFileSync(join(pageDir, 'index.html'), index.replace('const vp = VibePanel.connect()', 'const vp = VibePanel.connect(); window.definitelyNotAFunction()'))
    await sleep(3500)
    const errorsText = await ui.locator('[data-testid="page-errors"]').innerText().catch(() => '')
    if (/definitelyNotAFunction/.test(errorsText)) pass('workflow/errors', 'the thrown error is listed under the frame')
    else note('FAIL', 'workflow/errors', `no error listed: ${JSON.stringify(errorsText)}`)
    await sleep(1500)
    const errorsFile = join(pageDir, '.vibepanel', 'errors.json')
    if (existsSync(errorsFile) && /definitelyNotAFunction/.test(readFileSync(errorsFile, 'utf8'))) {
      pass('workflow/errors', 'errors.json has it for the agent')
    } else note('FAIL', 'workflow/errors', 'errors.json does not have the error')

    // Pick: one line at the prompt, no Enter, whatever the element's text holds.
    writeFileSync(join(pageDir, 'index.html'), index.replace('<h1 id="title">vibepanel</h1>', '<h1 id="title">vibepanel</h1><p id="pickme">line one<br>rm -rf nowhere</p>'))
    await sleep(3500)
    // The pane pastes into the selected session; select it.
    await ui.locator('[data-testid="session-row"]', { hasText: /./ }).first().click().catch(() => {})
    await ui.locator('[data-testid="page-pick"]').click()
    await sleep(400)
    const target = frame()?.locator('#pickme')
    if (target) {
      await target.hover().catch(() => {})
      await target.click().catch(() => {})
    }
    await sleep(1500)
    const afterPick = pane()
    if (/\[index\.html · \d+×\d+\] .*#?pickme|p#pickme/.test(afterPick)) pass('workflow/pick', 'the picked element is typed at the prompt')
    else note('FAIL', 'workflow/pick', `nothing picked reached the prompt:\n${afterPick.slice(-300)}`)
    if (/nowhere: (command )?not found|No such file/.test(afterPick)) note('FAIL', 'workflow/pick', 'the picked text ran as a command')
    execFileSync('tmux', ['-L', SOCKET, 'send-keys', '-t', `=${session.tmuxName}:`, 'C-u'])
    writeFileSync(join(pageDir, 'index.html'), index)
    await sleep(3000)

    // Publish from the pane.
    await ui.locator('[data-testid="page-publish-open"]').click()
    await ui.locator('[data-testid="page-publish-note"]').fill('first')
    await ui.locator('[data-testid="page-publish-confirm"]').click()
    await sleep(1500)
    const afterPublish = await must('GET', `/api/settings/pages/${lobby.id}`)
    if (afterPublish.page.publishedVersion === 1) pass('workflow/publish', 'published v1 from the pane')
    else note('FAIL', 'workflow/publish', `published version is ${afterPublish.page.publishedVersion}`)

    // A wall on a link, with a parameter.
    const link = await must('POST', '/api/settings/shares', {
      name: 'hall', detail: 'counts', expiresIn: 3600, pageId: lobby.id, params: { title: 'Hall' },
      scope: '', scopeId: '', remark: '', locked: false,
    })
    const stranger = await browser.newContext({ viewport: { width: 1920, height: 1080 } })
    const wall = await stranger.newPage()
    let wallLoads = 0
    wall.on('load', () => wallLoads++)
    await wall.goto(`${BASE}/share/${link.token}`, { waitUntil: 'load' })
    await sleep(2500)
    const title = await wall.locator('#title').innerText().catch(() => '')
    if (title === 'Hall') pass('workflow/params', 'the link’s title parameter is drawn')
    else note('FAIL', 'workflow/params', `title is ${JSON.stringify(title)}`)

    // A parameter changes without a reload.
    const loadsBefore = wallLoads
    await must('PUT', `/api/settings/shares/${link.id}/page`, { pageId: lobby.id, pinVersion: 0, params: { title: 'Kitchen' } })
    await sleep(4000)
    const title2 = await wall.locator('#title').innerText().catch(() => '')
    if (title2 === 'Kitchen' && wallLoads === loadsBefore) pass('workflow/params', 'a new title arrived without a reload')
    else note('FAIL', 'workflow/params', `title ${JSON.stringify(title2)} after ${wallLoads - loadsBefore} reloads`)

    // A publish reaches the wall on its own.
    writeFileSync(join(pageDir, 'index.html'), index.replace('<h1 id="title">vibepanel</h1>', '<h1 id="title">vibepanel</h1><p id="v2">v2</p>'))
    await must('POST', `/api/settings/pages/${lobby.id}/publish`, { note: 'second' })
    await sleep(10000)
    if (await wall.locator('#v2').count()) pass('workflow/reload', 'the wall reloaded into v2 by itself')
    else note('FAIL', 'workflow/reload', 'the wall did not pick up the new version')

    // A trial goes on the wall and comes off it.
    writeFileSync(join(pageDir, 'index.html'), index.replace('<h1 id="title">vibepanel</h1>', '<h1 id="title">vibepanel</h1><p id="trial">trial</p>'))
    await sleep(1500)
    await ui.locator('[data-testid="page-trial-open"]').click({ timeout: 8000 }).catch(() => note('FAIL', 'workflow/trial', 'no trial control'))
    await ui.locator('[data-testid="page-trial-start"]').click({ timeout: 8000 }).catch(() => {})
    await sleep(10000)
    if (await wall.locator('#trial').count()) pass('workflow/trial', 'the wall shows the trial')
    else note('FAIL', 'workflow/trial', 'the wall did not reload into the trial')
    await ui.locator('[data-testid="page-trial-end"]').click({ timeout: 8000 }).catch(() => note('FAIL', 'workflow/trial', 'no revert control'))
    await sleep(10000)
    if ((await wall.locator('#trial').count()) === 0 && (await wall.locator('#v2').count())) pass('workflow/trial', 'reverting put v2 back')
    else note('FAIL', 'workflow/trial', 'the wall is not back on the published version')

    // Revoked: says so, and stops asking.
    await must('DELETE', `/api/settings/shares/${link.id}`)
    await sleep(5000)
    const gone = await wall.locator('#status').getAttribute('data-vp-status').catch(() => null)
    if (gone === 'revoked') pass('workflow/revoke', 'the wall says the link is gone')
    else note('FAIL', 'workflow/revoke', `the wall's status is ${gone}`)
    let polls = 0
    wall.on('request', (r) => {
      if (r.url().includes('/v1/snapshot')) polls++
    })
    await sleep(6000)
    if (polls === 0) pass('workflow/revoke', 'no polling after revocation')
    else note('FAIL', 'workflow/revoke', `${polls} polls after the link was revoked`)

    // The revoked address answers with a page of its own, not the panel.
    const dead = await stranger.newPage()
    const deadRes = await dead.goto(`${BASE}/share/${link.token}/`, { waitUntil: 'load' })
    const deadText = await dead.locator('body').innerText().catch(() => '')
    const spa = await dead.locator('#root').count()
    if (deadRes?.status() === 404 && /no longer works/.test(deadText) && spa === 0) {
      pass('workflow/gone', 'a dead link says so, without the panel\'s bundle')
    } else note('FAIL', 'workflow/gone', `status ${deadRes?.status()}, #root ${spa}: ${deadText.slice(0, 120)}`)

    // Links are listed under the page they show, and View opens a copy of one.
    const kept = await must('POST', '/api/settings/shares', {
      name: 'kitchen', detail: 'counts', expiresIn: 3600, pageId: lobby.id, params: { title: 'Kitchen' },
      scope: '', scopeId: '', remark: '', locked: false,
    })
    await ui.goto(`${BASE}/sharing`, { waitUntil: 'networkidle' })
    await ui.waitForSelector('[data-testid="sharing"]', { timeout: 10000 }).catch(() => {})
    const row = ui.locator(`[data-testid="page-row"][data-page="${lobby.id}"] [data-testid="share-row"]`, { hasText: 'kitchen' })
    await row.waitFor({ timeout: 10000 }).catch(() => {})
    if (await row.count()) pass('workflow/settings', 'the link is listed under its page')
    else note('FAIL', 'workflow/settings', 'no row for the link under its page')
    // Nobody chose a pages directory, so none is stored and the default is said.
    const source = await ui.locator('[data-testid="pages-root-source"]').getAttribute('data-source').catch(() => null)
    const rootDir = await ui.locator('[data-testid="pages-root-dir"]').innerText().catch(() => '')
    if (source === 'default' && rootDir === join(work, 'data', 'pages')) pass('workflow/root', 'the pages directory is the default, and says so')
    else note('FAIL', 'workflow/root', `pages directory ${JSON.stringify(rootDir)} from ${source}`)

    // Out as a zip, back in as a new unpublished page.
    const zipRes = await owner.request.get(`${BASE}/api/settings/pages/${lobby.id}/export`)
    const zipBody = await zipRes.body()
    const imported = await owner.request.post(`${BASE}/api/settings/pages/import?name=Lobby%20copy`, {
      headers: { Origin: BASE, 'Content-Type': 'application/zip' }, data: zipBody,
    })
    const importedBody = await imported.json().catch(() => ({}))
    if (zipRes.status() === 200 && imported.status() === 201 && importedBody.page?.publishedVersion === 0 &&
      existsSync(join(importedBody.page.sourceDir, 'index.html'))) {
      pass('workflow/import', `exported ${zipBody.length} bytes and imported as ${importedBody.page.name}`)
    } else note('FAIL', 'workflow/import', `export ${zipRes.status()}, import ${imported.status()}: ${JSON.stringify(importedBody).slice(0, 200)}`)
    await ui.screenshot({ path: join(SHOTS, 'workflow-sharing.png') })
    const [peekTab] = await Promise.all([
      ui.context().waitForEvent('page', { timeout: 10000 }).catch(() => null),
      row.locator('[data-testid="share-view"]').click().catch(() => {}),
    ])
    if (peekTab) {
      await peekTab.waitForLoadState('load').catch(() => {})
      await sleep(2500)
      // The page is drawn inside the panel's own peek page, under a bar that
      // says it is a fifteen-minute copy: the tab's address is the panel's, so
      // it is not a share address somebody can send on (routes.ts, PEEK_PREFIX).
      const peekTitle = await peekTab.frameLocator('[data-testid="peek-frame"]').locator('#title').innerText().catch(() => '')
      if (peekTitle === 'Kitchen') pass('workflow/view', 'View shows what the link shows')
      else note('FAIL', 'workflow/view', `the viewed page's title is ${JSON.stringify(peekTitle)}`)
      const peekURL = new URL(peekTab.url())
      const notice = await peekTab.locator('[data-testid="peek-notice"]').innerText().catch(() => '')
      if (peekURL.pathname.startsWith('/sharing/peek/') && /15/.test(notice)) {
        pass('workflow/view-bar', 'the copy is on the panel\'s address, under a bar that says it runs out')
      } else note('FAIL', 'workflow/view-bar', `peek tab at ${peekURL.pathname}, bar ${JSON.stringify(notice)}`)
      await peekTab.close()
    } else note('FAIL', 'workflow/view', 'View opened no tab')
    // Back to the panel the way the sharing page's Open goes: by address,
    // with the page on the query string (routes.ts, panelOpeningPage). The
    // panel is meant to select the session already running in the page's
    // project and open the Preview beside it, which is what the full-Preview
    // step below stands on -- a plain reload would land on the panel with
    // the Preview closed, and 0 screens would say nothing about the Preview.
    await ui.goto(`${BASE}/?page=${lobby.id}`, { waitUntil: 'networkidle' }).catch(() => {})
    const handedOver = await ui.locator('[data-testid="detail-full-page"]')
      .waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false)
    if (handedOver && !ui.url().includes('page=')) pass('workflow/handover', 'the panel opened the page it was handed and cleared the address')
    else note('FAIL', 'workflow/handover', `after the hand-over: preview ${handedOver ? 'open' : 'closed'}, url ${ui.url()}`)
    await must('DELETE', `/api/settings/shares/${kept.id}`)

    // The error the check planted in the page is expected; anything else is not.
    const unexpected = consoleErrors.filter((m) => !m.includes('definitelyNotAFunction'))
    if (unexpected.length) note('WARN', 'workflow/console', unexpected.slice(0, 5).join(' | '))
    await ui.screenshot({ path: join(SHOTS, 'workflow-panel.png') })
    // The Preview with the window to itself, and its screens side by side.
    await ui.locator('[data-testid="detail-full-page"]').click().catch(() => {})
    await sleep(800)
    // Two screens picked here, by hand. The chosen screens are the Preview's
    // own state, and the hand-over above is a navigation, so the pick made
    // earlier in this flow did not survive it: what is being checked is that
    // the full Preview lays picked screens side by side, not what it
    // remembers.
    await ui.locator('[data-testid="page-screens"] button', { hasText: 'phone' }).click().catch(() => {})
    await sleep(400)
    await ui.locator('[data-testid="page-screens"] button[aria-pressed="false"]').first().click().catch(() => {})
    await sleep(2500)
    const frames = await ui.locator('[data-testid="page-frame"]').count()
    if (frames >= 2) pass('workflow/full', `${frames} screens side by side`)
    else note('FAIL', 'workflow/full', `the full Preview shows ${frames} screen(s) after adding one`)
    await ui.screenshot({ path: join(SHOTS, 'workflow-full.png') })

    // A page whose directory is gone comes back from its published version.
    rmSync(pageDir, { recursive: true, force: true })
    const reopened = await must('POST', `/api/settings/pages/${lobby.id}/open`, {})
    if (reopened.restored > 0 && existsSync(join(pageDir, 'index.html')) && reopened.projectId === project.id) {
      pass('workflow/restore', `v${reopened.restored} written back into the same directory and project`)
    } else note('FAIL', 'workflow/restore', JSON.stringify(reopened))
    await stranger.close()
    await ui.close()
  }

  // ─── backend ─────────────────────────────────────────────────────────────
  //
  // Written against docs/page-backend.md §2, §3, §6 and §7. Every step reports
  // what it saw rather than throwing, so one missing route does not hide the
  // rest of what this section can say.
  if (only.includes('backend')) {
    const cat = await api('GET', '/api/settings/pages/catalogue')
    if (!(cat.body?.templates ?? []).some((tpl) => tpl.id === 'kiosk')) {
      note('WARN', 'backend/kiosk', 'the binary carries no kiosk template')
    }

    // A page with data, an admin page and a visitor action, written here so
    // this does not depend on what a template happens to declare.
    const kiosk = await publishedPage('kiosk-check', {
      'index.html': '<!doctype html><meta charset="utf-8"><h1 id="title">kiosk</h1><p id="votes"></p>' +
        '<script src="vibepanel.js"></script><script>const vp = VibePanel.connect();' +
        "vp.on('snapshot', (s) => { document.getElementById('votes').textContent = String(s.data && s.data.votes) })</script>",
      'admin/index.html': '<!doctype html><meta charset="utf-8"><title>admin</title><h1 id="admin">admin</h1>' +
        '<script src="../vibepanel.js"></script>',
    }, {
      sdk: 1, name: 'kiosk-check', sections: ['sessions'],
      data: {
        headline: { type: 'text', max: 80, default: '' },
        votes: { type: 'counter' },
        secret: { type: 'text', max: 40, visibility: 'admin' },
      },
      admin: { entry: 'admin/index.html' },
      actions: { vote: { who: 'visitor', effect: { increment: 'votes' }, rate: '60/min' } },
    })
    const link = kiosk.link
    const snapshotOf = async (token) => {
      const res = await fetch(`${BASE}/api/share/${token}/v1/snapshot`)
      return res.ok ? res.json() : null
    }

    // The address again, from the row, is the address the link opens.
    await owner.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE }).catch(() => {})
    const ui = await owner.newPage()
    await ui.goto(BASE, { waitUntil: 'networkidle' })
    await ui.waitForSelector('[data-testid="sidebar"], [data-testid="sidebar-rail"]', { timeout: 15000 }).catch(() => {})
    const openSharing = async () => {
      await ui.goto(`${BASE}/sharing`, { waitUntil: 'networkidle' }).catch(() => {})
      await ui.waitForSelector('[data-testid="sharing"]', { timeout: 10000 }).catch(() => {})
    }
    await openSharing()
    const kioskRow = ui.locator(`[data-testid="page-row"][data-page="${kiosk.page.id}"]`)
    const linkRow = kioskRow.locator('[data-testid="share-row"]').first()
    await linkRow.waitFor({ timeout: 10000 }).catch(() => {})
    const stored = await api('GET', `/api/settings/shares/${link.id}/url`)
    await linkRow.locator('[data-testid="share-copy-address"]').click().catch(() => {})
    await sleep(1200)
    const shown = await kioskRow.locator('[data-testid="share-url"]').innerText().catch(() => '')
    const clip = await ui.evaluate(() => navigator.clipboard.readText()).catch(() => '')
    if (stored.status === 200 && stored.body?.url && shown === stored.body.url && clip === stored.body.url &&
      stored.body.url.includes(link.token)) {
      pass('backend/copy', 'the row copies the address the link was made with')
    } else {
      note('FAIL', 'backend/copy', `url ${stored.status} ${JSON.stringify(stored.body)}; shown ${JSON.stringify(shown)}; clipboard ${JSON.stringify(clip)}`)
    }

    // Interactive, through the editor.
    await linkRow.locator('[data-testid="share-edit"]').click().catch(() => {})
    const interactiveBox = kioskRow.locator('[data-testid="share-edit-panel"] [data-testid="share-interactive"]')
    await interactiveBox.check({ timeout: 5000 }).catch(() => {})
    await sleep(1500)
    const listed = await api('GET', '/api/settings/shares')
    const row = (listed.body ?? []).find((l) => l.id === link.id)
    if (row?.interactive === true) pass('backend/interactive', 'the editor made the link interactive')
    else note('FAIL', 'backend/interactive', `after the switch the link says ${JSON.stringify(row?.interactive)}`)

    // ── the menus ───────────────────────────────────────────────────────────
    //
    // Lock, revoke, versions, fork, export and delete live only behind a `⋯`
    // now, and nothing else in any check presses one. actions.test.ts can see
    // that they are written; only a browser can see that the menu opens, that
    // an item in it does what it says, and that the row then shows it.
    await linkRow.locator('[data-testid="share-edit-close"]').click().catch(() => {})
    await sleep(300)
    const lockVia = async () => {
      await linkRow.locator('[data-testid="share-more"]').click().catch(() => {})
      const item = ui.locator('[data-testid="share-more-list"] [data-testid="share-lock"]')
      const opened = await item.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)
      if (opened) await item.click().catch(() => {})
      await sleep(1200)
      return opened
    }
    const lockedNow = async () =>
      ((await api('GET', '/api/settings/shares')).body ?? []).find((l) => l.id === link.id)?.locked === true
    if (!(await lockVia())) {
      note('FAIL', 'menus/link', "a link's menu did not open, or has no lock in it")
    } else {
      const chip = await linkRow.locator('[data-testid="share-row-locked"]').isVisible().catch(() => false)
      if ((await lockedNow()) && chip) pass('menus/link', 'the menu locks the link, and the row says so in words')
      else note('FAIL', 'menus/link', `after Lock: server says locked=${await lockedNow()}, row chip visible=${chip}`)
      // Back as it was: the steps below need a link that can still be edited.
      await lockVia()
      const gone = !(await linkRow.locator('[data-testid="share-row-locked"]').isVisible().catch(() => false))
      if (!(await lockedNow()) && gone) pass('menus/unlock', 'the same item unlocks it')
      else note('FAIL', 'menus/unlock', `after Unlock: server says locked=${await lockedNow()}, chip gone=${gone}`)
    }

    // A menu near the bottom of the window opens upward rather than off it.
    //
    // It is `position: fixed`, so a list drawn below the fold has nothing to
    // scroll to, and the audit that found this found it in the last card of an
    // ordinary list: every action that lives only in a menu was unreachable
    // there.
    //
    // The window is cut to end just under the trigger rather than the list
    // being scrolled until the trigger is low. The first version scrolled, the
    // list was too short to scroll that far, the trigger stayed mid-screen, and
    // the check passed with the flip deleted -- reporting the same coordinates
    // either way. So the precondition is asserted before the answer is read.
    {
      const trigger = ui.locator('[data-testid="page-more"]').first()
      await trigger.scrollIntoViewIfNeeded().catch(() => {})
      const full = ui.viewportSize()
      const at = await trigger.boundingBox().catch(() => null)
      if (!full || !at) {
        note('FAIL', 'menus/edge', 'no page menu to open')
      } else {
        await ui.setViewportSize({ width: full.width, height: Math.ceil(at.y + at.height + 14) })
        await sleep(500)
        const low = await trigger.boundingBox().catch(() => null)
        const view = ui.viewportSize()
        const room = low && view ? view.height - (low.y + low.height) : -1
        if (!low || !view || room < 0 || room > 40) {
          note('FAIL', 'menus/edge', `could not put the trigger at the bottom edge (room below: ${Math.round(room)}px)`)
        } else {
          await trigger.click().catch(() => {})
          const list = ui.locator('[data-testid="page-more-list"]')
          await list.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
          await sleep(300)
          const box = await list.boundingBox().catch(() => null)
          if (!box) {
            note('FAIL', 'menus/edge', "the page's menu did not open")
          } else if (box.y < 0 || box.y + box.height > view.height + 1) {
            note('FAIL', 'menus/edge',
              `with ${Math.round(room)}px under the trigger the menu is drawn at y=${Math.round(box.y)}..${Math.round(box.y + box.height)} in a ${view.height}px window`)
          } else if (box.y + box.height > low.y + 1) {
            note('FAIL', 'menus/edge', 'the menu fits the window but overlaps its own trigger')
          } else {
            pass('menus/edge', `with ${Math.round(room)}px under the trigger, the menu opens above it (y=${Math.round(box.y)}..${Math.round(box.y + box.height)})`)
          }
          await ui.keyboard.press('Escape').catch(() => {})
          await sleep(300)
          if (await list.isVisible().catch(() => false)) note('FAIL', 'menus/escape', 'Escape did not close the menu')
          else pass('menus/escape', 'Escape closes the menu')
        }
        await ui.setViewportSize(full)
        await sleep(400)
      }
    }

    // Visitor writes: off refuses, on counts.
    const stranger = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const visitor = await stranger.newPage()
    await visitor.goto(`${BASE}/share/${link.token}/`, { waitUntil: 'load' }).catch(() => {})
    const act = (token) => visitor.evaluate(async ([base, tok]) => {
      try {
        const r = await fetch(`${base}/api/share/${tok}/v1/actions/vote`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        })
        return r.status
      } catch (e) {
        return 'threw:' + e.name
      }
    }, [BASE, token])
    await api('PUT', '/api/settings/sharing', { visitorWrites: false })
    const refused = await act(link.token)
    await api('PUT', '/api/settings/sharing', { visitorWrites: true })
    const before = (await snapshotOf(link.token))?.data?.votes ?? 0
    const accepted = await act(link.token)
    await sleep(300)
    const after = (await snapshotOf(link.token))?.data?.votes ?? 0
    if (typeof refused === 'number' && refused >= 400 && refused < 500) {
      pass('backend/visitor-writes', `turned off, an action answers ${refused}`)
    } else note('FAIL', 'backend/visitor-writes', `turned off, an action answered ${refused}`)
    if (accepted === 200 && after === before + 1) pass('backend/action', `an action counted: ${before} -> ${after}`)
    else note('FAIL', 'backend/action', `action answered ${accepted}; votes ${before} -> ${after}`)
    const secretLeak = JSON.stringify((await snapshotOf(link.token))?.data ?? {})
    if (secretLeak.includes('"secret"')) note('FAIL', 'backend/visibility', 'an admin-only key is in a share snapshot')
    else pass('backend/visibility', 'admin-only data stays out of the share snapshot')

    // A data edit in the manage dialog reaches the snapshot.
    await ui.keyboard.press('Escape').catch(() => {})
    await sleep(300)
    await openSharing()
    await kioskRow.locator('[data-testid="page-manage-open"]').click().catch(() => {})
    const dialog = ui.locator('[data-testid="page-manage"]')
    await dialog.waitFor({ timeout: 8000 }).catch(() => {})
    await dialog.locator('[data-testid="page-manage-tab-data"]').click().catch(() => {})
    const headline = dialog.locator('[data-testid="data-field"][data-key="headline"] input, [data-testid="data-field"][data-key="headline"] textarea').first()
    await headline.fill('hello from the form', { timeout: 8000 }).catch(() => {})
    await sleep(2500)
    const edited = (await snapshotOf(link.token))?.data?.headline
    if (edited === 'hello from the form') pass('backend/data', 'a form edit is in the next snapshot')
    else note('FAIL', 'backend/data', `the snapshot's headline is ${JSON.stringify(edited)}`)
    await ui.screenshot({ path: join(SHOTS, 'backend-manage.png') })
    await dialog.locator('[data-testid="page-manage-close"]').click().catch(() => {})

    // Rotated: the old address is gone and the new one works.
    const rotated = await api('POST', `/api/settings/shares/${link.id}/rotate`)
    const oldPage = await fetch(`${BASE}/share/${link.token}/`)
    const newToken = rotated.body?.token ?? ''
    const newPage = newToken ? await fetch(`${BASE}/share/${newToken}/`) : null
    if (rotated.status === 200 && oldPage.status === 404 && newPage?.status === 200) {
      pass('backend/rotate', 'a new address works and the old one is a dead link')
    } else {
      note('FAIL', 'backend/rotate', `rotate ${rotated.status}, old ${oldPage.status}, new ${newPage?.status}`)
    }

    // Dedicated share origin: set through the UI, rewrites URLs, and isolates the share host.
    {
      const customOrigin = 'https://share.local.test'
      const withHost = (reqPath) =>
        new Promise((resolve, reject) => {
          const req = httpRequest(
            { hostname: '127.0.0.1', port: PORT, path: reqPath, method: 'GET', headers: { Host: 'share.local.test' } },
            (res) => {
              let data = ''
              res.on('data', (c) => { data += c })
              res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }))
            },
          )
          req.on('error', reject)
          req.end()
        })

      await openSharing()
      await ui.locator('[data-testid="share-origin-change"]').click()
      await ui.locator('[data-testid="share-origin-input"]').fill(customOrigin)
      await ui.locator('[data-testid="share-origin-save"]').click()
      await ui.locator('[data-testid="share-origin-value"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
      const shownOrigin = await ui.locator('[data-testid="share-origin-value"]').textContent().catch(() => '')
      const urlResp = await api('GET', `/api/settings/shares/${link.id}/url`)
      const shareHit = await withHost(`/share/${newToken}/`)
      const rootHit = await withHost('/')
      const healthHit = await withHost('/api/health')
      if (
        shownOrigin?.trim() === customOrigin &&
        urlResp.body?.url === `${customOrigin}/share/${newToken}/` &&
        shareHit.status === 200 &&
        String(shareHit.headers['content-security-policy'] || '').includes(`${customOrigin}/share/${newToken}/`) &&
        rootHit.status === 404 &&
        healthHit.status === 404
      ) {
        pass('backend/share-origin', 'custom origin rewrites URLs, sets https CSP and blocks panel routes on its host')
      } else {
        note(
          'FAIL',
          'backend/share-origin',
          `shown=${shownOrigin} url=${urlResp.body?.url} share=${shareHit.status} root=${rootHit.status} health=${healthHit.status}`,
        )
      }
      await ui.locator('[data-testid="share-origin-change"]').click()
      await ui.locator('[data-testid="share-origin-reset"]').click()
      await sleep(300)
    }

    // The admin page: the login in front of it, and no cookie behind it.
    const adminPath = `/pages/${kiosk.page.id}/admin/`
    const anon = await stranger.newPage()
    await anon.goto(`${BASE}${adminPath}`, { waitUntil: 'load' }).catch(() => {})
    const anonURL = anon.url()
    const anonAdmin = await anon.locator('#admin').count().catch(() => 0)
    if (!anonURL.includes('/page-admin/') && anonAdmin === 0) pass('backend/admin-login', 'without the login the admin page does not open')
    else note('FAIL', 'backend/admin-login', `a stranger reached ${anonURL}`)
    const adminTab = await owner.newPage()
    await adminTab.goto(`${BASE}${adminPath}`, { waitUntil: 'load' }).catch(() => {})
    const adminURL = adminTab.url()
    const opened = await adminTab.locator('#admin').count().catch(() => 0)
    const inside = await adminTab.evaluate(async () => {
      const out = {}
      try { out.cookie = 'read:' + document.cookie } catch (e) { out.cookie = 'threw:' + e.name }
      try {
        const r = await fetch('/api/state', { credentials: 'include' })
        out.state = 'read:' + r.status
      } catch (e) {
        out.state = 'refused:' + e.name
      }
      return out
    }).catch((e) => ({ error: String(e) }))
    if (adminURL.includes('/page-admin/') && opened > 0) pass('backend/admin-open', 'signed in, the admin page opens on a grant')
    else note('FAIL', 'backend/admin-open', `the owner landed on ${adminURL} (admin marker ${opened})`)
    if (String(inside.cookie).startsWith('threw') && String(inside.state).startsWith('refused')) {
      pass('backend/admin-sandbox', `inside the admin page: cookie ${inside.cookie}, /api/state ${inside.state}`)
    } else note('FAIL', 'backend/admin-sandbox', `inside the admin page: ${JSON.stringify(inside)}`)

    await adminTab.close()
    await stranger.close()
    await ui.close()
  }

  // ─── protect (password gate, shared/custom unlock, sandboxed iframe, IP stats) ──
  if (only.includes('protect')) {
    const pageDef = await publishedPage(
      'protected-demo',
      {
        'index.html': `<!doctype html><meta charset="utf-8"><title>Secret Report</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2016%2016'%3E%3Crect%20width='16'%20height='16'%20fill='%230f4d92'/%3E%3C/svg%3E">
<link rel="stylesheet" href="./style.css">
<body><h1 id="headline">Top Secret Page</h1><div id="status"></div><div id="snap"></div>
<script src="./vibepanel.js"></script>
<script>
const vp = VibePanel.connect();
vp.badge(document.getElementById('status'));
vp.on('snapshot', (s) => {
  document.getElementById('snap').textContent = 'snap:' + s.name + ':' + (s.page ? s.page.version : 0);
});
window.__probe = (async () => {
  const out = {};
  try { out.cookie = 'read:' + document.cookie } catch (e) { out.cookie = 'threw:' + e.name }
  try { const r = await fetch('/api/state', { credentials: 'include' }); out.state = 'read:' + r.status } catch (e) { out.state = 'refused:' + e.name }
  return out;
})();
</script></body>`,
        'style.css': 'body { background: #14161a; color: #eef1f5; font-family: system-ui; }',
      },
      { sdk: 1, name: 'protected-demo', sections: ['sessions'] },
    )

    const ui = await owner.newPage()
    await ui.goto(`${BASE}/sharing`, { waitUntil: 'networkidle' })

    // 1. Set global shared password in UI and reveal/verify it.
    await ui.locator('[data-testid="share-password-change"]').click()
    await ui.locator('[data-testid="share-password-input"]').click()
    await ui.locator('[data-testid="share-password-input"]').fill('shared-pass-1')
    await ui.locator('[data-testid="share-password-save"]').click()
    await ui.locator('[data-testid="share-password-state"][data-set="true"]').waitFor({ timeout: 8000 })
    await ui.locator('[data-testid="share-password-reveal"]').click()
    const revealed = await ui.locator('[data-testid="share-password-revealed"] code').textContent()
    if (revealed?.trim() === 'shared-pass-1') pass('protect/shared-setup', 'shared password saved and revealed in UI')
    else note('FAIL', 'protect/shared-setup', `revealed password = ${JSON.stringify(revealed)}`)

    // 2. One-click protect existing public links -> pageDef.link becomes shared-protected.
    const applyBtn = ui.locator('[data-testid="share-password-apply-all"]')
    if ((await applyBtn.count()) > 0) {
      await applyBtn.click()
      const confirmBtn = ui.locator('[data-testid="confirm-yes"]').last()
      await confirmBtn.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
      await confirmBtn.click()
      await sleep(500)
    }

    // Create a second shared link (defaults to shared) and a custom-password link.
    const sharedB = await must('POST', '/api/settings/shares', {
      name: 'shared-b', detail: 'counts', expiresIn: 3600, pageId: pageDef.page.id,
      scope: '', scopeId: '', remark: '', locked: false,
    })
    const customC = await must('POST', '/api/settings/shares', {
      name: 'custom-c', detail: 'counts', expiresIn: 3600, pageId: pageDef.page.id,
      scope: '', scopeId: '', remark: '', locked: false,
      accessMode: 'custom', password: 'custom-only-9',
    })

    // 3. Stranger browser opens pageDef.link -> sees password gate, not page content.
    const stranger = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const tab = await stranger.newPage()
    const tabErrors = []
    tab.on('pageerror', (e) => tabErrors.push(e.message))
    tab.on('console', (m) => {
      if (m.type() === 'error') tabErrors.push(m.text())
    })
    const linkURL = `${BASE}/share/${pageDef.link.token}/`
    await tab.goto(linkURL, { waitUntil: 'load' })
    const gateTitle = await tab.title()
    const gateIcon = await tab.locator('link[rel="icon"]').first().getAttribute('href').catch(() => '')
    const gateVisible = (await tab.locator('form[action="unlock"] input[name="password"]').count()) === 1
    const leakedHeadline = await tab.locator('#headline').count()
    const gateErrors = tabErrors.splice(0)
    if (
      gateVisible &&
      leakedHeadline === 0 &&
      !gateTitle.includes('Secret Report') &&
      // The panel's own icon (web/public/icon.svg): its mint bar and coral
      // triangle. It was a blue square until the icon was redrawn.
      gateIcon?.includes('%235fd08f') &&
      gateIcon?.includes('%23ff8a5b') &&
      !gateIcon?.includes('%230f4d92') &&
      gateErrors.length === 0
    ) {
      pass('protect/gate', 'unauthenticated visitor gets password gate with default icon and zero page/title/icon leak')
    } else {
      note('FAIL', 'protect/gate', `gateVisible=${gateVisible} leakedHeadline=${leakedHeadline} gateTitle=${gateTitle} gateIcon=${gateIcon} gateErrors=${JSON.stringify(gateErrors)}`)
    }

    // Wrong password -> stays on gate with alert error.
    await tab.locator('input[name="password"]').fill('bad-guess')
    await tab.locator('button[type="submit"]').click()
    await tab.waitForLoadState('load')
    const errAlert = await tab.locator('[role="alert"]').textContent().catch(() => '')
    if (errAlert && errAlert.length > 0) pass('protect/wrong-pw', `wrong password refused (${errAlert.trim()})`)
    else note('FAIL', 'protect/wrong-pw', 'no error alert shown on wrong password')

    // Wait 650ms for 500ms first-failure throttle to pass, then submit right password.
    await sleep(650)
    tabErrors.length = 0
    await tab.locator('input[name="password"]').fill('shared-pass-1')
    await tab.locator('button[type="submit"]').click()
    await tab.waitForLoadState('load')
    await sleep(800)

    const afterURL = tab.url()
    const shellTitle = await tab.title()
    const shellIcon = await tab.locator('link[rel="icon"]').first().getAttribute('href').catch(() => '')
    const frameLoc = tab.frameLocator('#vp-frame')
    const innerHeadline = await frameLoc.locator('#headline').textContent({ timeout: 5000 }).catch(() => '')
    const innerSnap = await frameLoc.locator('#snap').textContent({ timeout: 5000 }).catch(() => '')
    const innerFrame = tab.frames().find((f) => f.url().includes('/share-u/'))
    const probeRes = innerFrame ? await innerFrame.evaluate(() => window.__probe).catch((e) => ({ error: String(e) })) : null
    if (innerFrame) {
      await innerFrame.evaluate(() => { document.title = 'Live Updated Report' }).catch(() => {})
      await sleep(150)
    }
    const syncedTitle = await tab.title()
    // The shell acts only on messages from its own frame. Posted from the
    // shell's window itself (any window but the frame: a popup the page
    // opened has the same standing), a title must not land and a reauth must
    // not reload. Without this, removing the source check left every test
    // green and both messages open to anything that can reach the window.
    const strayed = await tab.evaluate(async () => {
      window.__vpNotReloaded = true
      window.postMessage({ type: 'vp.title', title: 'Not From The Frame' }, '*')
      window.postMessage({ type: 'vp.reauth' }, '*')
      await new Promise((r) => setTimeout(r, 300))
      return { title: document.title, kept: window.__vpNotReloaded === true }
    }).catch((e) => ({ title: 'reloaded: ' + e, kept: false }))
    await sleep(300)
    const keptAfter = await tab.evaluate(() => window.__vpNotReloaded === true).catch(() => false)
    if (strayed.title !== 'Live Updated Report' || !strayed.kept || !keptAfter) {
      note('FAIL', 'protect/message-source', `a message from outside the frame was acted on: title ${JSON.stringify(strayed.title)}, reloaded ${!(strayed.kept && keptAfter)}`)
    } else pass('protect/message-source', 'vp.title and vp.reauth from outside the frame ignored')
    // Exclude the intentional /api/state CSP probe logged by window.__probe inside the iframe.
    const unexpectedErrors = tabErrors.filter((e) => !e.includes('/api/state'))
    if (
      afterURL === linkURL &&
      shellTitle === 'Secret Report' &&
      syncedTitle === 'Live Updated Report' &&
      shellIcon?.includes('%230f4d92') &&
      unexpectedErrors.length === 0 &&
      innerHeadline === 'Top Secret Page' &&
      innerSnap?.startsWith('snap:') &&
      String(probeRes?.cookie).startsWith('threw') &&
      String(probeRes?.state).startsWith('refused')
    ) {
      pass('protect/unlock-and-sandbox', `address stayed ${afterURL}; tab title/icon forwarded (${shellTitle} -> ${syncedTitle}); iframe sandboxed`)
    } else {
      note(
        'FAIL',
        'protect/unlock-and-sandbox',
        `url=${afterURL} shellTitle=${shellTitle} syncedTitle=${syncedTitle} shellIcon=${shellIcon} errors=${JSON.stringify(unexpectedErrors)} headline=${innerHeadline} snap=${innerSnap} probe=${JSON.stringify(probeRes)}`,
      )
    }

    // 4. Shared password cookie unlocks sharedB automatically, but NOT customC!
    await tab.goto(`${BASE}/share/${sharedB.token}/`, { waitUntil: 'load' })
    const bHeadline = await tab.frameLocator('#vp-frame').locator('#headline').textContent({ timeout: 5000 }).catch(() => '')
    await tab.goto(`${BASE}/share/${customC.token}/`, { waitUntil: 'load' })
    const cGated = (await tab.locator('form[action="unlock"]').count()) === 1
    if (bHeadline === 'Top Secret Page' && cGated) {
      pass('protect/scope-isolation', 'shared cookie covered sibling shared link and did not unlock custom link')
    } else {
      note('FAIL', 'protect/scope-isolation', `bHeadline=${bHeadline} cGated=${cGated}`)
    }

    // 5. Revoke shared sessions -> stranger immediately gets password gate again on reload!
    await must('POST', '/api/settings/sharing/password/revoke-sessions', {})
    await tab.goto(linkURL, { waitUntil: 'load' })
    const reLocked = (await tab.locator('form[action="unlock"]').count()) === 1
    if (reLocked) pass('protect/revoke-sessions', 'revoking shared sessions immediately re-locked visitor')
    else note('FAIL', 'protect/revoke-sessions', 'visitor stayed unlocked after session revocation')

    // 6. Verify direct one-click custom password reveal on row, non-autofill input type, and Access Stats UI.
    await ui.reload({ waitUntil: 'networkidle' })
    const card = ui.locator(`[data-testid="page-row"][data-page="${pageDef.page.id}"]`)
    const customRow = card.locator('[data-testid="share-row"]').filter({ hasText: 'custom-c' }).first()
    await customRow.locator('[data-testid="share-row-pw-reveal"]').click()
    const rowRevealed = await customRow.locator('[data-testid="share-row-pw-box"] code').textContent({ timeout: 5000 }).catch(() => '')
    await customRow.locator('[data-testid="share-edit"]').click()
    const hiddenBeforeClick = (await customRow.locator('[data-testid="share-edit-custom-password"]').count()) === 0
    await customRow.locator('[data-testid="share-edit-pw-change"]').click()
    const editPwType = await customRow.locator('[data-testid="share-edit-custom-password"]').getAttribute('type')
    await customRow.locator('[data-testid="share-edit-close"]').click()
    if (rowRevealed?.trim() === 'custom-only-9' && hiddenBeforeClick && editPwType === 'text') {
      pass('protect/custom-pw-reveal', 'custom link password revealed in one click from row; edit panel hides replace input until requested')
    } else {
      note('FAIL', 'protect/custom-pw-reveal', `rowRevealed=${JSON.stringify(rowRevealed)} hiddenBeforeClick=${hiddenBeforeClick} editPwType=${JSON.stringify(editPwType)}`)
    }

    const firstRow = card.locator('[data-testid="share-row"]').filter({ hasText: 'protected-demo' }).first()
    await firstRow.locator('[data-testid="share-stats"]').click()
    const statsPanel = firstRow.locator('[data-testid="share-access-panel"]')
    await statsPanel.waitFor({ state: 'visible', timeout: 8000 })
    const uniqueIps = Number((await statsPanel.locator('[data-testid="share-stats-unique-ips"]').textContent())?.trim() || '0')
    const unlockFail = Number((await statsPanel.locator('[data-testid="share-stats-unlock-fail"]').textContent())?.trim() || '0')
    const desktopOverflow = await ui.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)
    await ui.screenshot({ path: join(SHOTS, 'protect-stats-desktop.png') })

    await statsPanel.locator('[data-testid="share-stats-tab-events"]').click()
    const eventRows = await statsPanel.locator('[data-testid="share-stats-event-row"]').count()

    await ui.setViewportSize({ width: 390, height: 844 })
    await sleep(300)
    const mobileOverflow = await ui.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)
    const viewersClipped = await ui.evaluate(() => {
      for (const el of document.querySelectorAll('[data-testid="share-row-viewers"]')) {
        const r = el.getBoundingClientRect()
        if (r.left < 0 || r.right > innerWidth + 1) return true
      }
      return false
    })
    await ui.screenshot({ path: join(SHOTS, 'protect-stats-mobile.png') })
    await ui.setViewportSize({ width: 1600, height: 1000 })

    if (uniqueIps >= 1 && unlockFail >= 1 && eventRows >= 2 && !desktopOverflow && !mobileOverflow && !viewersClipped) {
      pass('protect/access-stats-ui', `IPs=${uniqueIps}, fails=${unlockFail}, events=${eventRows}, no desktop/mobile overflow or clipping`)
    } else {
      note(
        'FAIL',
        'protect/access-stats-ui',
        `uniqueIps=${uniqueIps} unlockFail=${unlockFail} events=${eventRows} desktopOverflow=${desktopOverflow} mobileOverflow=${mobileOverflow} viewersClipped=${viewersClipped}`,
      )
    }

    await stranger.close()
    await ui.close()
  }

  // ─── templates ───────────────────────────────────────────────────────────
  if (only.includes('templates')) {
    const cat = await must('GET', '/api/settings/pages/catalogue')
    const SCREENS = { 'tv-1080': [1920, 1080], laptop: [1440, 900], phone: [390, 844] }
    for (const tpl of cat.templates) {
      const dir = join(work, 'templates', tpl.id)
      const page = await must('POST', '/api/settings/pages', { name: `tpl ${tpl.id}`, template: tpl.id, sourceDir: dir })
      const preview = await must('POST', `/api/settings/pages/${page.id}/preview`, { detail: 'names' })
      for (const [screen, [width, height]] of Object.entries(SCREENS)) {
        for (const fixture of ['busy', 'counts', 'hostile', 'empty']) {
          const where = `templates/${tpl.id}/${screen}/${fixture}`
          const ctx = await browser.newContext({ viewport: { width, height } })
          const tab = await ctx.newPage()
          const errors = []
          tab.on('pageerror', (e) => errors.push(e.message))
          tab.on('console', (m) => {
            if (m.type() === 'error') errors.push(m.text())
          })
          await tab.goto(`${BASE}/share/${preview.token}/?fixture=${fixture}`, { waitUntil: 'load' })
          await sleep(1500)
          const report = await tab.evaluate(() => {
            const bad = []
            const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
            let n
            while ((n = walker.nextNode())) {
              const p = n.parentNode
              if (p && (p.nodeName === 'SCRIPT' || p.nodeName === 'STYLE')) continue
              const text = (n.nodeValue ?? '').trim()
              if (text === 'null' || /\bNaN\b|\bundefined\b|\[object Object\]/.test(text)) bad.push(text.slice(0, 40))
            }
            // Built from code points so this script holds no invisible characters.
            const bidi = new RegExp(`[${String.fromCharCode(0x202a)}-${String.fromCharCode(0x202e)}${String.fromCharCode(0x2066)}-${String.fromCharCode(0x2069)}]`)
            return {
              bad,
              reordered: bidi.test(document.body.innerText),
              overflowX: document.documentElement.scrollWidth > innerWidth + 1,
              injected: document.querySelectorAll('img[onerror], h1[style]').length,
              badge: document.querySelector('[data-vp-status]')?.getAttribute('data-vp-status') ?? null,
              // A session that exited non-zero is a cross and a word of its own, and
              // is not in the done total: `busy` has crashed rows in it.
              crashedWord: /crashed/i.test(document.body.innerText),
              crossShapes: document.querySelectorAll('svg path[d^="M5 5 L19 19"]').length,
            }
          })
          await tab.screenshot({ path: join(SHOTS, `${tpl.id}-${screen}-${fixture}.png`) })
          if (errors.length) note('FAIL', where, `errors: ${errors.slice(0, 3).join(' | ')}`)
          if (report.bad.length) note('FAIL', where, `on screen: ${report.bad.join(' | ')}`)
          if (report.overflowX) note('FAIL', where, 'wider than the screen')
          if (report.injected) note('FAIL', where, 'the hostile fixture’s markup became elements')
          if (report.reordered) note('FAIL', where, 'a bidi override from a name reached the screen')
          if (!report.badge) note('FAIL', where, 'no connection badge on screen')
          if ((tpl.id === 'wall' || tpl.id === 'glance') && fixture === 'busy' &&
            (!report.crashedWord || report.crossShapes === 0)) {
            note('FAIL', where, `a session that exited non-zero is not drawn as crashed (word ${report.crashedWord}, crosses ${report.crossShapes})`)
          }
          if (!errors.length && !report.bad.length && !report.overflowX && !report.injected && !report.reordered &&
            report.badge) pass(where, 'clean')
          await ctx.close()
        }
      }
    }
    if (outsideHits.length > 0) note('FAIL', 'templates/outside', `a template reached another host: ${outsideHits.join(', ')}`)
  }
} catch (e) {
  note('FAIL', 'pages-check', e.stack ?? String(e))
} finally {
  await browser?.close().catch(() => {})
  server?.kill('SIGTERM')
  outside.close()
  try {
    execFileSync('tmux', ['-L', SOCKET, 'kill-server'], { stdio: 'ignore' })
  } catch {
    /* no server left to kill */
  }
}

const fails = findings.filter((f) => f.sev === 'FAIL').length
const warns = findings.filter((f) => f.sev === 'WARN').length
console.log(`\nscreenshots: ${SHOTS}`)
console.log(`=== pages check: ${fails} FAIL, ${warns} WARN ===`)
process.exit(fails > 0 ? 1 : 0)
