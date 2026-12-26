// A folder from the browser's machine, mounted into a project
// (docs/client-mounts.md), against a real panel, a real FUSE mount and a
// real tmux session.
//
// Playwright cannot click through the operating system's folder picker,
// so the picker is replaced by one that hands back a folder in the page's
// own private storage (OPFS) -- the same handle type, the same calls, the
// same permission model minus the prompt. Everything after the pick is
// real: the tab serves the folder over its socket, the panel's mountd
// mounts it with FUSE where a session reads it, and what a session
// writes is read back out of the page's storage.
//
// What it drives: the dialog's two modes and the facts it states; a live
// read-write folder that a session in tmux reads and writes; the files
// that run by themselves refused at the kernel and listed as refused;
// undo putting a changed file back; the tab closing making reads EIO at
// once and a new tab taking the folder back; unmounting from the page;
// the copy a browser without locks makes, a session's change in it, and
// bringing it back; a browser with no picker told so; another browser
// of the same owner seeing the folder and unable to serve it; layout at
// three widths in both themes and languages.
import { chromium } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { spawn, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

if (!existsSync('/dev/fuse')) {
  console.log('=== mounts check: no /dev/fuse here; it needs FUSE ===')
  process.exit(1)
}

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
const SOCKET = `vpmounts-${process.pid}`
const BASE = `http://127.0.0.1:${PORT}`

const findings = []
const note = (sev, where, msg) => {
  findings.push({ sev, where, msg })
  console.log(`[${sev}] ${where}: ${msg}`)
}
const pass = (where, msg) => console.log(`[ok]   ${where}: ${msg}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(pred, ms = 10000, step = 150) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    try {
      if (await pred()) return true
    } catch {
      /* not yet */
    }
    await sleep(step)
  }
  return false
}
const check = (ok, where, msg, detail = '') => (ok ? pass(where, msg) : note('FAIL', where, `${msg}${detail ? `: ${detail}` : ''}`))

const work = mkdtempSync(join(tmpdir(), 'vpmounts-'))
const HOME = join(work, 'home')
const DATA = join(work, 'data')
const SHOTS = join(work, 'shots')
const PROJECT = join(work, 'project')
// Empty but first on PATH: the failed-mount section puts a fusermount3
// here that refuses, which is what a container without FUSE rights does.
const FAKEBIN = join(work, 'bin')
for (const d of [HOME, SHOTS, PROJECT, FAKEBIN]) mkdirSync(d, { recursive: true })
execFileSync('git', ['init', '-q', PROJECT])

const env = {
  ...process.env,
  PATH: `${FAKEBIN}:${ROOT}:/usr/bin:/bin`,
  HOME,
  VIBEPANEL_DATA_DIR: DATA,
  VIBEPANEL_TMUX_SOCKET: SOCKET,
  VIBEPANEL_ADDR: `127.0.0.1:${PORT}`,
  VIBEPANEL_ISOLATION: 'off',
}

let server
let browser
function cleanup() {
  server?.kill('SIGTERM')
  // Whatever is still mounted under the project: a check that fails half
  // way leaves a FUSE mount behind that every later `ls` hangs on.
  try {
    for (const line of readFileSync('/proc/self/mounts', 'utf8').split('\n')) {
      const at = line.split(' ')[1]
      if (at?.startsWith(PROJECT)) execFileSync('fusermount3', ['-uz', at], { stdio: 'ignore' })
    }
  } catch {
    /* nothing mounted */
  }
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

// The picker, replaced: a folder in this origin's private storage, seeded
// once. `lockless` takes Web Locks away, which is how a browser that can
// pick but not serve live is made; `pickerless` takes the picker away.
function pickerScript({ lockless = false, pickerless = false, folder = 'laptop' } = {}) {
  return ([lockless, pickerless, folder]) => {
    if (pickerless) {
      delete window.showDirectoryPicker
      return
    }
    if (lockless) Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true })
    const seed = async () => {
      const root = await navigator.storage.getDirectory()
      const d = await root.getDirectoryHandle(folder, { create: true })
      const put = async (dir, name, text) => {
        const w = await (await dir.getFileHandle(name, { create: true })).createWritable()
        await w.write(text)
        await w.close()
      }
      try {
        await d.getFileHandle('notes.md')
      } catch {
        await put(d, 'notes.md', '# from the laptop\n')
        const src = await d.getDirectoryHandle('src', { create: true })
        await put(src, 'a.txt', 'alpha\n')
        const git = await d.getDirectoryHandle('.git', { create: true })
        await git.getDirectoryHandle('hooks', { create: true })
        await d.getDirectoryHandle('.vscode', { create: true })
      }
      return d
    }
    window.showDirectoryPicker = async () => seed()
    window.__readLaptop = async (path) => {
      const root = await navigator.storage.getDirectory()
      let d = await root.getDirectoryHandle(folder)
      const segs = path.split('/')
      for (const s of segs.slice(0, -1)) d = await d.getDirectoryHandle(s)
      try {
        return await (await (await d.getFileHandle(segs[segs.length - 1])).getFile()).text()
      } catch {
        return null
      }
    }
  }
}

/** Runs a line in the session's shell and waits for its marker file. */
async function inSession(name, line, marker) {
  execFileSync('tmux', ['-L', SOCKET, 'send-keys', '-t', `=${name}:`, '-l', `${line}; touch ${marker}`])
  execFileSync('tmux', ['-L', SOCKET, 'send-keys', '-t', `=${name}:`, 'Enter'])
  return until(() => existsSync(marker), 8000)
}

try {
  let log = ''
  server = spawn(BIN, ['serve'], { stdio: ['ignore', 'pipe', 'pipe'], env })
  server.stdout.on('data', (d) => { log += d })
  server.stderr.on('data', (d) => { log += d })
  process.on('exit', () => writeFileSync(join(SHOTS, 'panel.log'), log))
  let setupToken = ''
  for (let i = 0; i < 60 && !setupToken; i++) {
    await sleep(300)
    setupToken = (/^ {6}([A-Za-z0-9_-]{30,})$/m.exec(log) ?? [])[1] ?? ''
  }
  if (!setupToken) throw new Error(`no setup token in:\n${log}`)

  browser = await chromium.launch({ headless: true })
  const owner = await browser.newContext({ viewport: { width: 1280, height: 950 } })
  const setup = await owner.request.post(`${BASE}/api/auth/setup`, { data: { token: setupToken, username: 'dev', password: 'mounts-check-password-1' } })
  if (setup.status() !== 201) throw new Error(`setup: ${setup.status()} ${await setup.text()}`)
  await owner.request.post(`${BASE}/api/settings/tour`, { headers: { Origin: BASE } })
  const api = async (method, path, data) => {
    const res = await owner.request.fetch(`${BASE}${path}`, { method, data, headers: { Origin: BASE, 'Content-Type': 'application/json' } })
    const text = await res.text()
    let body = null
    try { body = text ? JSON.parse(text) : null } catch { body = text }
    return { status: res.status(), body }
  }
  const project = (await api('POST', '/api/projects', { name: 'mounts', path: PROJECT })).body
  const sess = (await api('POST', '/api/sessions', { projectId: project.id, title: 'reader', command: ['sh'] })).body
  const tmuxName = sess.tmuxName ?? sess.tmux ?? `vp_${sess.id}`
  const MNT = join(PROJECT, '.client', 'laptop')

  const errors = []
  const page = await owner.newPage()
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.addInitScript(() => localStorage.setItem('vibepanel.lang', 'en'))
  await page.addInitScript(pickerScript(), [false, false, 'laptop'])
  const openFiles = async (p) => {
    await p.goto(`${BASE}/?session=${sess.id}`, { waitUntil: 'networkidle' })
    const tab = p.getByTestId('panel-tab-files')
    // A narrow window keeps the panel behind the header's button (a sheet
    // on a phone); open it the way a person would.
    await until(() => p.getByTestId('right-show').count().then((n) => n > 0), 8000)
    if (!(await tab.isVisible().catch(() => false))) await p.getByTestId('right-show').click().catch(() => {})
    await until(() => tab.count().then((n) => n > 0))
    if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click()
    await until(() => p.getByTestId('mounts').count().then((n) => n > 0))
  }
  await openFiles(page)

  // ── the dialog ──────────────────────────────────────────────────────────
  {
    const where = 'dialog'
    await page.getByTestId('mount-add').click()
    await until(() => page.getByTestId('mount-dialog').isVisible())
    const ro = await page.getByTestId('mount-mode-ro').getAttribute('aria-checked')
    check(ro === 'true', where, 'read-only is the mode it starts in', ro)
    await page.getByTestId('mount-mode-rw').click()
    const text = await page.getByTestId('mount-dialog').innerText()
    check(/\.client\/<name>/.test(text) && /Anything running as you/.test(text) && /Closing every tab/.test(text) && /\.git\/hooks/.test(text),
      where, 'it says where it appears, who can read it, what ends it and what stays unwritable', text.replace(/\s+/g, ' ').slice(0, 200))
    check(await page.getByTestId('mount-copy-note').count() === 0, where, 'no copy note where a live mount is possible')
    await page.screenshot({ path: join(SHOTS, 'dialog-rw.png') })
    await page.getByTestId('mount-pick').click()
    const live = await until(() => page.locator('[data-testid="mount-row"][data-mount="laptop"]').getAttribute('data-state').then((s) => s === 'live'), 15000)
    check(live, where, 'picking the folder mounts it, and the row says live')
    check(await until(() => existsSync(join(MNT, 'notes.md')), 8000), where, 'the folder appears at .client/laptop')
  }

  // ── a session reads and writes it ──────────────────────────────────────
  {
    const where = 'session'
    const ok = await inSession(tmuxName, `cd ${PROJECT} && cat .client/laptop/notes.md > from-laptop.txt && echo 'by an agent' > .client/laptop/src/out.txt && printf 'changed\\n' > .client/laptop/notes.md`, join(work, 'm1'))
    check(ok, where, 'a shell in tmux ran against the mount')
    const read = existsSync(join(PROJECT, 'from-laptop.txt')) ? readFileSync(join(PROJECT, 'from-laptop.txt'), 'utf8') : ''
    check(read === '# from the laptop\n', where, "a session reads the laptop's file", JSON.stringify(read))
    const out = await until(async () => (await page.evaluate(() => window.__readLaptop('src/out.txt'))) === 'by an agent\n')
    check(out, where, "what the session wrote is on the laptop")
    const notes = await page.evaluate(() => window.__readLaptop('notes.md'))
    check(notes === 'changed\n', where, 'an overwrite reaches the laptop', JSON.stringify(notes))
    check(existsSync(join(PROJECT, '.git', 'info', 'exclude')) && readFileSync(join(PROJECT, '.git', 'info', 'exclude'), 'utf8').includes('/.client/'),
      where, '.client is kept out of git without touching .gitignore')
  }

  // ── what runs by itself is refused ─────────────────────────────────────
  {
    const where = 'protected'
    await inSession(tmuxName, `cd ${PROJECT} && (printf '#!/bin/sh\\n' > .client/laptop/.git/hooks/pre-commit; echo $? > hook-rc) 2>hook-err; (mkdir .client/laptop/src/y && mv .client/laptop/src/y .client/laptop/src/.git) 2>mv-err; true`, join(work, 'm2'))
    const err = existsSync(join(PROJECT, 'hook-err')) ? readFileSync(join(PROJECT, 'hook-err'), 'utf8') : ''
    check(/Permission denied/.test(err), where, 'writing a git hook is EACCES in the session', err.trim())
    const hook = await page.evaluate(() => window.__readLaptop('.git/hooks/pre-commit'))
    check(hook === null, where, 'and nothing reached the laptop')
    const mvErr = existsSync(join(PROJECT, 'mv-err')) ? readFileSync(join(PROJECT, 'mv-err'), 'utf8') : ''
    check(/Permission denied/.test(mvErr), where, 'a folder renamed to .git is refused too', mvErr.trim())
    await page.locator('[data-testid="mount-row"][data-mount="laptop"]').getByTestId('mount-changes').click()
    await until(() => page.getByTestId('mount-changes-dialog').isVisible())
    const refused = await until(() => page.getByTestId('mount-refused').count().then((n) => n > 0))
    check(refused, where, 'the refusal is listed in the changes')
  }

  // ── undo ───────────────────────────────────────────────────────────────
  {
    const where = 'undo'
    const rows = page.getByTestId('mount-change')
    await until(() => rows.count().then((n) => n >= 2))
    const listed = await rows.allInnerTexts()
    check(listed.some((r) => /notes\.md/.test(r)) && listed.some((r) => /src\/out\.txt/.test(r)), where, 'the changes list names each file a session changed', listed.join(' | '))
    const notesRow = rows.filter({ hasText: 'notes.md' }).first()
    await notesRow.getByTestId('mount-undo').click()
    const back = await until(async () => (await page.evaluate(() => window.__readLaptop('notes.md'))) === '# from the laptop\n')
    check(back, where, 'undo puts the file back as it was before the session changed it')
    const created = rows.filter({ hasText: 'src/out.txt' }).first()
    await created.getByTestId('mount-undo').click()
    check(await until(async () => (await page.evaluate(() => window.__readLaptop('src/out.txt'))) === null), where, 'undoing a new file removes it')
    await page.screenshot({ path: join(SHOTS, 'changes.png') })
    await page.keyboard.press('Escape')
  }

  // ── another browser of the same owner ──────────────────────────────────
  {
    const where = 'other browser'
    const other = await browser.newContext()
    const login = await other.request.post(`${BASE}/api/auth/login`, { data: { username: 'dev', password: 'mounts-check-password-1' } })
    check(login.ok(), where, 'a second browser signs in', String(login.status()))
    const seen = await (await other.request.get(`${BASE}/api/mounts`)).json()
    const row = seen.mounts.find((m) => m.name === 'laptop')
    check(row && row.mine === false && !('session' in row), where, 'it sees the folder, not as its own, and never the session it belongs to', JSON.stringify(row ?? {}).slice(0, 160))
    const p2 = await other.newPage()
    await p2.goto(BASE)
    const refused = await p2.evaluate((id) => new Promise((r) => {
      const ws = new WebSocket(`ws://${location.host}/ws/mount/${id}`)
      ws.onopen = () => r('opened')
      ws.onerror = () => r('refused')
    }), row?.id)
    check(refused === 'refused', where, "it cannot open the folder's socket", refused)
    await other.close()
  }

  // ── the tab goes, and comes back ───────────────────────────────────────
  {
    const where = 'tab'
    await page.close()
    const stalled = await until(async () => (await api('GET', '/api/mounts')).body.mounts.find((m) => m.name === 'laptop')?.state === 'stalled')
    check(stalled, where, 'closing the only tab stalls the folder')
    await sleep(1200)
    const t0 = Date.now()
    let code = ''
    try { readFileSync(join(MNT, 'notes.md')) } catch (e) { code = e.code }
    check(code === 'EIO' && Date.now() - t0 < 1500, where, 'a read with no tab is EIO, at once, never ENOENT', `${code} in ${Date.now() - t0}ms`)
    const again = await owner.newPage()
    again.on('pageerror', (e) => errors.push(String(e)))
    await again.addInitScript(() => localStorage.setItem('vibepanel.lang', 'en'))
    await again.addInitScript(pickerScript(), [false, false, 'laptop'])
    await openFiles(again)
    const back = await until(() => again.locator('[data-testid="mount-row"][data-mount="laptop"]').getAttribute('data-state').then((s) => s === 'live'), 15000)
    check(back, where, 'a new tab of the same browser serves it again by itself')
    let text = ''
    await until(() => { try { text = readFileSync(join(MNT, 'notes.md'), 'utf8'); return true } catch { return false } })
    check(text === '# from the laptop\n', where, 'and reads work again', JSON.stringify(text))

    // ── the panel restarts ───────────────────────────────────────────────
    // The premise of the project, for a mount: mountd is tmux's child and
    // stays mounted; reads fail with EIO while the panel is away, and the
    // folder comes back with nobody doing anything.
    {
      const w = 'restart'
      server.kill('SIGTERM')
      await new Promise((r) => server.once('exit', r))
      const mounted = readFileSync('/proc/self/mounts', 'utf8').includes(MNT)
      check(mounted, w, 'the mount outlives the panel')
      let code = ''
      try { readFileSync(join(MNT, 'notes.md')) } catch (e) { code = e.code }
      check(code === 'EIO', w, 'a read while the panel is away is EIO', code)
      server = spawn(BIN, ['serve'], { stdio: ['ignore', 'pipe', 'pipe'], env })
      server.stdout.on('data', (d) => { log += d })
      server.stderr.on('data', (d) => { log += d })
      let text2 = ''
      const came = await until(() => { try { text2 = readFileSync(join(MNT, 'notes.md'), 'utf8'); return true } catch { return false } }, 30000, 300)
      check(came && text2 === '# from the laptop\n', w, 'after a restart the folder answers again by itself', JSON.stringify(text2))
      const st = await until(() => again.locator('[data-testid="mount-row"][data-mount="laptop"]').getAttribute('data-state').then((s) => s === 'live'), 20000)
      check(st, w, 'and the row says live again')
    }

    // ── unmounting ───────────────────────────────────────────────────────
    await again.locator('[data-testid="mount-row"][data-mount="laptop"]').getByTestId('mount-end').click()
    await until(() => again.getByTestId('confirm-yes').isVisible())
    const stillThere = readFileSync('/proc/self/mounts', 'utf8').includes(MNT)
    check(stillThere, 'unmount', 'nothing happens until the question is answered')
    await again.getByTestId('confirm-yes').click()
    const gone = await until(() => !readFileSync('/proc/self/mounts', 'utf8').includes(MNT) && !existsSync(MNT), 10000)
    check(gone, 'unmount', 'unmounting takes the mount and its mountpoint away')
    check(await until(() => again.locator('[data-testid="mount-row"][data-mount="laptop"]').count().then((n) => n === 0)), 'unmount', 'and the row')
    await sleep(1500) // the fallback unmount runs a second after
    // tmux draws a failed background command as view mode over the
    // current pane, which capture-pane does not see; the mode is what shows.
    const mode = execFileSync('tmux', ['-L', SOCKET, 'display-message', '-p', '-t', `=${tmuxName}:`, '#{pane_in_mode}:#{pane_mode}'], { encoding: 'utf8' }).trim()
    check(mode === '0:', 'unmount', "nothing the panel ran in the background drew over the session's pane", mode)
    await again.close()
  }

  // ── a copy, where live is not possible ─────────────────────────────────
  {
    const where = 'copy'
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 950 }, storageState: await owner.storageState() })
    const p = await ctx.newPage()
    p.on('pageerror', (e) => errors.push(String(e)))
    await p.addInitScript(() => localStorage.setItem('vibepanel.lang', 'en'))
    await p.addInitScript(pickerScript({ lockless: true }), [true, false, 'laptop'])
    await openFiles(p)
    await p.getByTestId('mount-add').click()
    await until(() => p.getByTestId('mount-dialog').isVisible())
    check(await p.getByTestId('mount-copy-note').isVisible(), where, 'a browser that cannot serve live is told it gets a copy')
    await p.getByTestId('mount-mode-rw').click()
    await p.getByTestId('mount-pick').click()
    const ready = await until(() => p.locator('[data-testid="mount-row"][data-mount="laptop"]').getAttribute('data-state').then((s) => s === 'copy'), 15000)
    check(ready, where, 'the copy is made and the row says so')
    const copied = existsSync(join(MNT, 'src', 'a.txt')) ? readFileSync(join(MNT, 'src', 'a.txt'), 'utf8') : ''
    check(copied === 'alpha\n' && !existsSync(join(MNT, '.git')), where, 'the files are in .client/laptop, without .git', JSON.stringify(copied))
    writeFileSync(join(MNT, 'src', 'a.txt'), 'ALPHA\n')
    await p.locator('[data-testid="mount-row"][data-mount="laptop"]').getByTestId('mount-changes').click()
    await until(() => p.getByTestId('mount-change').count().then((n) => n > 0))
    const listed = await p.getByTestId('mount-change').allInnerTexts()
    check(listed.length === 1 && /src\/a\.txt/.test(listed[0]), where, "a session's change in the copy is listed", listed.join(' | '))
    await p.getByTestId('mount-bring').click()
    const brought = await until(async () => (await p.evaluate(() => window.__readLaptop('src/a.txt'))) === 'ALPHA\n')
    check(brought, where, 'bringing it back writes it to the folder on this computer')
    await p.keyboard.press('Escape')
    await p.locator('[data-testid="mount-row"][data-mount="laptop"]').getByTestId('mount-end').click()
    await p.getByTestId('confirm-yes').click()
    check(await until(() => !existsSync(MNT)), where, 'unmounting a copy deletes it from the server')
    await ctx.close()
  }

  // ── no picker ──────────────────────────────────────────────────────────
  {
    const where = 'unsupported'
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 950 }, storageState: await owner.storageState() })
    const p = await ctx.newPage()
    await p.addInitScript(() => localStorage.setItem('vibepanel.lang', 'en'))
    await p.addInitScript(pickerScript({ pickerless: true }), [false, true, 'laptop'])
    await openFiles(p)
    await p.getByTestId('mount-add').click()
    await until(() => p.getByTestId('mount-dialog').isVisible())
    const said = await p.getByTestId('mount-unsupported').innerText().catch(() => '')
    const disabled = await p.getByTestId('mount-pick').isDisabled()
    check(/Chrome or Edge/.test(said) && disabled, where, 'a browser with no picker is told which one to use, and cannot pick', said)
    await ctx.close()
  }

  // ── a server that cannot mount ─────────────────────────────────────────
  {
    const where = 'mount fails'
    const fake = join(FAKEBIN, 'fusermount3')
    writeFileSync(fake, '#!/bin/sh\necho "fusermount3: mount failed: Operation not permitted" >&2\nexit 1\n')
    chmodSync(fake, 0o755)
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 950 }, storageState: await owner.storageState() })
    const p = await ctx.newPage()
    p.on('pageerror', (e) => errors.push(String(e)))
    await p.addInitScript(() => localStorage.setItem('vibepanel.lang', 'en'))
    await p.addInitScript(pickerScript(), [false, false, 'laptop'])
    await openFiles(p)
    await p.getByTestId('mount-add').click()
    await until(() => p.getByTestId('mount-dialog').isVisible())
    const t0 = Date.now()
    await p.getByTestId('mount-pick').click()
    const said = await until(() => p.getByTestId('mount-error').isVisible(), 30000)
    const words = await p.getByTestId('mount-error').innerText().catch(() => '')
    check(said && /could not mount/.test(words), where, 'a mount the server cannot make is said in the dialog, with what to do instead', `${words} after ${Math.round((Date.now() - t0) / 1000)}s`)
    const reason = (await api('GET', '/api/mounts')).body.mounts.filter((m) => m.name === 'laptop' && m.kind === 'live').sort((a, b) => b.created.localeCompare(a.created))[0]
    check(reason?.state === 'ended' && reason?.reason === 'mount-failed', where, 'the panel ended it with the reason', `${reason?.state} ${reason?.reason ?? ''}`)
    const logged = existsSync(join(DATA, 'mounts', `${reason?.id}.log`)) ? readFileSync(join(DATA, 'mounts', `${reason?.id}.log`), 'utf8') : ''
    check(/fusermount|exit status/.test(logged), where, "mountd kept why, where the runbook says to look", logged.trim())
    await p.screenshot({ path: join(SHOTS, 'mount-failed.png') })
    rmSync(fake)
    await p.getByTestId('mount-as-copy').click()
    const ready = await until(() => p.locator('[data-testid="mount-row"][data-mount="laptop"]').getAttribute('data-state').then((s) => s === 'copy'), 15000)
    check(ready, where, '"Make a copy" makes one from the folder already picked')
    const row = p.locator('[data-testid="mount-row"][data-mount="laptop"]')
    await row.getByTestId('mount-end').click()
    await p.getByTestId('confirm-yes').click()
    await until(() => !existsSync(MNT))
    await ctx.close()
  }

  // ── layout ─────────────────────────────────────────────────────────────
  // A folder to draw: a copy, made through the API so each layout run
  // does not pick one.
  {
    const made = await api('POST', `/api/projects/${project.id}/mounts`, { name: 'design files', mode: 'rw', snapshot: true })
    await api('POST', `/api/mounts/${made.body.id}/snapshot`, {})
  }
  for (const w of [390, 820, 1280]) {
    for (const [lang, theme] of [['en', 'light'], ['zh', 'dark']]) {
      const where = `layout ${w} ${lang} ${theme}`
      const ctx = await browser.newContext({ viewport: { width: w, height: 900 }, storageState: await owner.storageState() })
      const tab = await ctx.newPage()
      const tabErrors = []
      tab.on('pageerror', (e) => tabErrors.push(String(e)))
      await tab.addInitScript(([l, th]) => {
        localStorage.setItem('vibepanel.lang', l)
        localStorage.setItem('vibepanel.theme', th)
      }, [lang, theme])
      await tab.addInitScript(pickerScript(), [false, false, 'laptop'])
      await openFiles(tab)
      await until(() => tab.getByTestId('mount-row').count().then((n) => n > 0))
      await tab.screenshot({ path: join(SHOTS, `section-${lang}-${theme}-${w}.png`) })
      const spill = await tab.evaluate(() =>
        [...document.querySelectorAll('[data-testid="mounts"] button')]
          .filter((b) => {
            const box = b.closest('[data-testid="mounts"]').getBoundingClientRect()
            const r = b.getBoundingClientRect()
            return r.right > box.right + 0.5 || r.left < box.left - 0.5
          })
          .map((b) => b.dataset.testid ?? b.textContent),
      )
      if (spill.length) note('FAIL', where, `buttons outside the section: ${spill.join(', ')}`)
      await tab.getByTestId('mount-add').click()
      await until(() => tab.getByTestId('mount-dialog').isVisible())
      await tab.getByTestId('mount-mode-rw').click()
      await sleep(250)
      await tab.screenshot({ path: join(SHOTS, `dialog-${lang}-${theme}-${w}.png`) })
      const dialogWide = await tab.evaluate(() => {
        const d = document.querySelector('[data-testid="mount-dialog"]').getBoundingClientRect()
        return d.right > window.innerWidth || d.left < 0
      })
      if (dialogWide) note('FAIL', where, 'the dialog does not fit the window')
      const { found } = await findUnreachable(tab, sleep)
      if (found.length) note('FAIL', where, `unreachable content: ${found.slice(0, 5).join(' | ')}`)
      const unnamed = await findUnnamedControls(tab)
      if (unnamed.length) note('FAIL', where, `controls with no name: ${unnamed.slice(0, 5).join(', ')}`)
      const faded = await findFadedControls(tab)
      if (faded.length) note('FAIL', where, `faded controls: ${faded.slice(0, 5).join(', ')}`)
      if (tabErrors.length) note('FAIL', where, `errors: ${tabErrors.slice(0, 3).join(' | ')}`)
      if (!spill.length && !dialogWide && !found.length && !unnamed.length && !faded.length && !tabErrors.length) pass(where, 'clean')
      await ctx.close()
    }
  }

  if (errors.length) note('FAIL', 'console', errors.slice(0, 5).join(' | '))
  else pass('console', 'no page errors')
} catch (e) {
  note('FAIL', 'mounts-check', e.stack ?? String(e))
} finally {
  await browser?.close().catch(() => {})
  cleanup()
}

const fails = findings.filter((f) => f.sev === 'FAIL').length
const warns = findings.filter((f) => f.sev === 'WARN').length
console.log(`\nscreenshots: ${SHOTS}`)
console.log(`=== mounts check: ${fails} FAIL, ${warns} WARN ===`)
process.exit(fails > 0 ? 1 : 0)
