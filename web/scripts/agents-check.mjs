// The Agents page (docs/agents.md), against a real panel in a throwaway
// HOME: every write lands there and nowhere else, which is checked by hash
// against the real home at the end.
//
// What it drives: the review before a write (the exact text, the files,
// valid JSON for the JSON ones), the write landing in the file, the state
// word and shape changing, "told about messages" following state reporting,
// turning off behind a question and the file coming back, a foreign entry
// refused with words and no button, the proof line counting a running
// session that has not reported and then one that has, the settings
// group's overview and its link, `vibepanel agents off --all` taking every
// one back from a shell, and the layout at three widths in both themes and
// languages.
import { chromium } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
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
const SOCKET = `vpagents-${process.pid}`
const BASE = `http://127.0.0.1:${PORT}`

const findings = []
const note = (sev, where, msg) => {
  findings.push({ sev, where, msg })
  console.log(`[${sev}] ${where}: ${msg}`)
}
const pass = (where, msg) => console.log(`[ok]   ${where}: ${msg}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(pred, ms = 8000, step = 150) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await pred()) return true
    await sleep(step)
  }
  return false
}
const check = (ok, where, msg, detail = '') => (ok ? pass(where, msg) : note('FAIL', where, `${msg}${detail ? `: ${detail}` : ''}`))

// The real home's agent files, hashed before and after: the throwaway HOME
// is the whole safety of this check, and the first run of render-check that
// got it wrong edited somebody's real settings.json.
const REAL = homedir()
const realFiles = ['.claude/settings.json', '.codex/hooks.json', '.codex/config.toml', '.pi/agent/extensions/vibepanel.ts']
const hashAll = () =>
  realFiles.map((f) => {
    const p = join(REAL, f)
    return existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : '-'
  })
const realBefore = hashAll()

const work = mkdtempSync(join(tmpdir(), 'vpagents-'))
const HOME = join(work, 'home')
const DATA = join(work, 'data')
const SHOTS = join(work, 'shots')
const FAKEBIN = join(work, 'bin')
for (const d of [HOME, SHOTS, FAKEBIN]) mkdirSync(d, { recursive: true })

// Two agents on PATH, so they are found on this machine whatever is
// installed here. The fake codex reports through the panel's own reporter
// once asked to (a file appears), and keeps its name as the foreground
// process: a script run by its shebang is named after the script.
const REPORTER = join(DATA, 'hooks', 'vibepanel-report.sh')
writeFileSync(join(FAKEBIN, 'claude'), '#!/bin/sh\nwhile :; do sleep 1; done\n')
writeFileSync(
  join(FAKEBIN, 'codex'),
  `#!/bin/sh\nwhile :; do if [ -e "$HOME/report-now" ]; then rm -f "$HOME/report-now"; "${REPORTER}" working; fi; sleep 0.3; done\n`,
)
chmodSync(join(FAKEBIN, 'claude'), 0o755)
chmodSync(join(FAKEBIN, 'codex'), 0o755)

const env = {
  ...process.env,
  PATH: `${FAKEBIN}:${ROOT}:/usr/bin:/bin`,
  HOME,
  CODEX_HOME: '',
  XDG_CONFIG_HOME: '',
  VIBEPANEL_DATA_DIR: DATA,
  VIBEPANEL_TMUX_SOCKET: SOCKET,
  VIBEPANEL_ADDR: `127.0.0.1:${PORT}`,
  VIBEPANEL_ISOLATION: 'off',
}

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
  server = spawn(BIN, ['serve'], { stdio: ['ignore', 'pipe', 'pipe'], env })
  server.stdout.on('data', (d) => { log += d })
  server.stderr.on('data', (d) => { log += d })
  let setupToken = ''
  for (let i = 0; i < 60 && !setupToken; i++) {
    await sleep(300)
    setupToken = (/^ {6}([A-Za-z0-9_-]{30,})$/m.exec(log) ?? [])[1] ?? ''
  }
  if (!setupToken) throw new Error(`no setup token in:\n${log}`)

  browser = await chromium.launch({ headless: true })
  const owner = await browser.newContext({ viewport: { width: 1280, height: 950 } })
  const setup = await owner.request.post(`${BASE}/api/auth/setup`, { data: { token: setupToken, username: 'dev', password: 'agents-check-password-1' } })
  if (setup.status() !== 201) throw new Error(`setup: ${setup.status()} ${await setup.text()}`)
  await owner.request.post(`${BASE}/api/settings/tour`, { headers: { Origin: BASE } })
  const api = async (method, path, data) => {
    const res = await owner.request.fetch(`${BASE}${path}`, { method, data, headers: { Origin: BASE, 'Content-Type': 'application/json' } })
    const text = await res.text()
    let body = null
    try { body = text ? JSON.parse(text) : null } catch { body = text }
    return { status: res.status(), body }
  }
  const errors = []
  const page = await owner.newPage()
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.addInitScript(() => localStorage.setItem('vibepanel.lang', 'en'))
  await page.goto(`${BASE}/agents`, { waitUntil: 'networkidle' })
  await until(() => page.getByTestId('agent-claude').count().then((n) => n > 0))

  // ── what is here ────────────────────────────────────────────────────────
  {
    const where = 'found'
    const claude = await page.getByTestId('agent-claude').getAttribute('data-detected')
    const codex = await page.getByTestId('agent-codex').getAttribute('data-detected')
    check(claude === 'true' && codex === 'true', where, 'the two agents on PATH are cards on the page', `${claude} ${codex}`)
    const othersShown = await page.getByTestId('agent-kimi').count()
    const fold = await page.getByTestId('agents-others').innerText().catch(() => '')
    check(othersShown === 0 && /\(\d+\)/.test(fold), where, 'agents not found here fold under one line', fold)
  }

  // ── a write, reviewed first ─────────────────────────────────────────────
  {
    const where = 'review'
    const settings = join(HOME, '.claude', 'settings.json')
    await page.getByTestId('agent-claude-state-on').click()
    await until(() => page.getByTestId('agent-review-text').innerText().then((t) => t.trim().length > 10))
    const text = await page.getByTestId('agent-review-text').innerText()
    let parsed = null
    try { parsed = JSON.parse(text) } catch { /* reported below */ }
    check(parsed?.hooks?.Stop, where, 'the review shows the exact JSON it writes, and it parses', text.slice(0, 120))
    const files = await page.getByTestId('agent-review-file').allInnerTexts()
    check(files.length === 1 && files[0] === '~/.claude/settings.json', where, 'it names the file, in the home', files.join(', '))
    check(!existsSync(settings), where, 'nothing is written while the review is open')
    await page.getByTestId('agent-review-write').click()
    await until(() => page.getByTestId('agent-claude-state').getAttribute('data-state').then((s) => s === 'on'))
    const onDisk = existsSync(settings) ? readFileSync(settings, 'utf8') : ''
    check(onDisk.includes(REPORTER), where, 'Write put the hooks in the throwaway home')
    const talk = await page.getByTestId('agent-claude-talk').getAttribute('data-state')
    check(talk === 'on', where, '"told about messages" is on with state reporting', talk)
    const word = await page.getByTestId('agent-claude-state-state').innerText()
    check(word === 'On', where, 'the state is said in words', word)
  }

  // ── turning off asks, and takes only the panel's part ───────────────────
  {
    const where = 'off'
    const settings = join(HOME, '.claude', 'settings.json')
    const doc = JSON.parse(readFileSync(settings, 'utf8'))
    doc.theme = 'dark'
    writeFileSync(settings, JSON.stringify(doc, null, 2))
    await page.getByTestId('agent-claude-state-off').click()
    await until(() => page.getByTestId('confirm-yes').isVisible())
    check(existsSync(settings) && readFileSync(settings, 'utf8').includes(REPORTER), where, 'nothing changes until the question is answered')
    await page.getByTestId('confirm-yes').click()
    await until(() => page.getByTestId('agent-claude-state').getAttribute('data-state').then((s) => s === 'off'))
    const after = JSON.parse(readFileSync(settings, 'utf8'))
    check(!JSON.stringify(after).includes(REPORTER) && after.theme === 'dark', where, 'the hooks came out and the person\'s own key stayed', JSON.stringify(after))
  }

  // ── somebody else's entry ───────────────────────────────────────────────
  {
    const where = 'foreign'
    mkdirSync(join(HOME, '.codex'), { recursive: true })
    const foreign = '[mcp_servers.vibepanel]\ncommand = "mine"\n'
    writeFileSync(join(HOME, '.codex', 'config.toml'), foreign)
    await page.reload({ waitUntil: 'networkidle' })
    await until(() => page.getByTestId('agent-codex-mcp').count().then((n) => n > 0))
    const st = await page.getByTestId('agent-codex-mcp').getAttribute('data-state')
    const noteText = await page.getByTestId('agent-codex-mcp-note').innerText().catch(() => '')
    const button = await page.getByTestId('agent-codex-mcp-on').count()
    check(st === 'foreign' && /did not write/.test(noteText) && button === 0, where, 'a foreign MCP entry is named and offers no write', `${st} ${noteText} ${button}`)
    const r = await api('POST', '/api/settings/agents/codex/mcp', { on: true })
    check(r.status === 409 && readFileSync(join(HOME, '.codex', 'config.toml'), 'utf8') === foreign, where, 'the route refuses it too and the file is unchanged', `${r.status}`)
    writeFileSync(join(HOME, '.codex', 'config.toml'), '')
  }

  // ── what actually reported ──────────────────────────────────────────────
  {
    const where = 'proof'
    const proj = (await api('POST', '/api/projects', { name: 'p', path: (mkdirSync(join(work, 'p'), { recursive: true }), join(work, 'p')) })).body
    const s = await api('POST', '/api/sessions', { projectId: proj.id, title: 'cx', command: ['codex'] })
    if (s.status !== 201) throw new Error(`session: ${s.status} ${JSON.stringify(s.body)}`)
    await page.reload({ waitUntil: 'networkidle' })
    const proof = page.getByTestId('agent-codex-proof')
    await until(() => proof.getAttribute('data-sessions').then((n) => n === '1'), 10000)
    const silent = await proof.innerText()
    check((await proof.getAttribute('data-reporting')) === '0' && /not reporting/.test(silent), where, 'a running session no hook reached is counted as not reporting', silent)
    writeFileSync(join(HOME, 'report-now'), '')
    await until(() => !existsSync(join(HOME, 'report-now')), 5000)
    await sleep(500)
    await page.reload({ waitUntil: 'networkidle' })
    await until(() => proof.getAttribute('data-reporting').then((n) => n === '1'), 8000)
    const ok = await proof.innerText()
    check((await proof.getAttribute('data-reporting')) === '1' && /all reporting/.test(ok), where, 'after one report it says so', ok)
  }

  // ── the settings group points here ──────────────────────────────────────
  {
    const where = 'settings'
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle' })
    await page.getByTestId('settings-open').first().click()
    await page.getByTestId('settings-group-agents').click()
    await until(() => page.getByTestId('agents-overview').isVisible())
    const href = await page.getByTestId('agents-open').getAttribute('href')
    const rail = await page.getByTestId('settings-agents-link').getAttribute('href')
    const rows = await page.locator('[data-testid="agents-overview"] li').count()
    check(href === '/agents' && rail === '/agents' && rows >= 2, where, 'the overview lists the agents here and links to the page', `${href} ${rail} ${rows}`)
    await page.keyboard.press('Escape')
  }

  // ── layout ──────────────────────────────────────────────────────────────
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
      await tab.goto(`${BASE}/agents`, { waitUntil: 'networkidle' })
      await until(() => tab.getByTestId('agent-codex').count().then((n) => n > 0))
      await tab.getByTestId('agents-others').click()
      await sleep(300)
      await tab.screenshot({ path: join(SHOTS, `agents-${lang}-${theme}-${w}.png`), fullPage: true })
      const pageWide = await tab.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
      if (pageWide) note('FAIL', where, 'the page scrolls sideways')
      // Every button inside its own card: a row whose buttons spill out of
      // the card is the 「错位」 the container queries exist to prevent.
      const spill = await tab.evaluate(() =>
        [...document.querySelectorAll('[data-testid^="agent-"][data-detected] button')]
          .filter((b) => {
            const card = b.closest('section').getBoundingClientRect()
            const r = b.getBoundingClientRect()
            return r.right > card.right + 0.5 || r.left < card.left - 0.5
          })
          .map((b) => b.dataset.testid ?? b.textContent),
      )
      if (spill.length) note('FAIL', where, `buttons outside their card: ${spill.slice(0, 5).join(', ')}`)
      const { examined, found } = await findUnreachable(tab, sleep)
      if (examined < 20) note('FAIL', where, `the overflow scan measured ${examined} elements`)
      else if (found.length) note('FAIL', where, `unreachable content: ${found.slice(0, 5).join(' | ')}`)
      const unnamed = await findUnnamedControls(tab)
      if (unnamed.length) note('FAIL', where, `controls with no name: ${unnamed.slice(0, 5).join(', ')}`)
      const faded = await findFadedControls(tab)
      if (faded.length) note('FAIL', where, `faded controls: ${faded.slice(0, 5).join(', ')}`)
      if (tabErrors.length) note('FAIL', where, `errors: ${tabErrors.slice(0, 3).join(' | ')}`)
      if (!pageWide && !spill.length && !found.length && !unnamed.length && !faded.length && !tabErrors.length) pass(where, 'clean')
      await ctx.close()
    }
  }

  // ── from a shell ────────────────────────────────────────────────────────
  {
    const where = 'cli'
    await api('POST', '/api/settings/agents/codex/mcp', { on: true })
    await api('POST', '/api/settings/agents/claude/state', { on: true })
    const out = execFileSync(BIN, ['agents', 'off', '--all'], { env, encoding: 'utf8' })
    const cfg = readFileSync(join(HOME, '.codex', 'config.toml'), 'utf8')
    const claude = readFileSync(join(HOME, '.claude', 'settings.json'), 'utf8')
    check(!cfg.includes('mcp_servers') && !claude.includes(REPORTER) && /codex\/mcp/.test(out), where, '`agents off --all` takes every one back without the browser', out.trim())
  }

  if (errors.length) note('FAIL', 'console', errors.slice(0, 5).join(' | '))
  else pass('console', 'no page errors')
} catch (e) {
  note('FAIL', 'agents-check', e.stack ?? String(e))
} finally {
  await browser?.close().catch(() => {})
  cleanup()
}

const realAfter = hashAll()
if (realAfter.join() !== realBefore.join()) note('FAIL', 'home', 'a file in the real home changed during the check')
else pass('home', 'the real home is untouched')

const fails = findings.filter((f) => f.sev === 'FAIL').length
const warns = findings.filter((f) => f.sev === 'WARN').length
console.log(`\nscreenshots: ${SHOTS}`)
console.log(`=== agents check: ${fails} FAIL, ${warns} WARN ===`)
process.exit(fails > 0 ? 1 : 0)
