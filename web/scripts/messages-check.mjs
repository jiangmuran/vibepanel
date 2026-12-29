// Messages between sessions (docs/messages.md), driven end to end: real
// sessions running real shells, the agent's side typed into them as an agent
// would run it (`vibepanel me msg ...`, `vibepanel me mcp`), and the owner's
// side through the /messages page in a browser.
//
// What it covers: a message within a project delivered and one to another
// project refused, with the refusal said in the thread; a message to the
// person as a toast on the open panel; prompt input switched on from the page
// and a context message typed into the recipient's terminal; a sender blocked
// from the page and its next message refused; two projects linked from the
// page and then a project closed; a pipe and a follow between two shells as a
// stream; the MCP server listing peers; a session's token refused on the
// owner's routes; and the page at three widths in both themes and both
// languages. What reached a terminal is read from its screen, and what the
// rules decided is asked of the server, never read off the page.

import { chromium } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, existsSync } from 'node:fs'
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
const SOCKET = `vpmsg-${process.pid}`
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

const work = mkdtempSync(join(tmpdir(), 'vpmsg-'))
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
    // The binary first on PATH: the sessions run `vibepanel me msg` the way
    // an agent would, and it has to be this build's.
    env: {
      ...process.env,
      PATH: `${ROOT}:${process.env.PATH}`,
      HOME: work,
      VIBEPANEL_DATA_DIR: join(work, 'data'),
      VIBEPANEL_TMUX_SOCKET: SOCKET,
      VIBEPANEL_ADDR: `127.0.0.1:${PORT}`,
      VIBEPANEL_ISOLATION: 'off',
    },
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
  const setup = await owner.request.post(`${BASE}/api/auth/setup`, { data: { token: setupToken, username: 'dev', password: 'messages-check-password-1' } })
  if (setup.status() !== 201) throw new Error(`setup: ${setup.status()} ${await setup.text()}`)
  await owner.request.post(`${BASE}/api/settings/tour`, { headers: { Origin: BASE } })
  const api = async (method, path, data) => {
    const res = await owner.request.fetch(`${BASE}${path}`, { method, data, headers: { Origin: BASE, 'Content-Type': 'application/json' } })
    const text = await res.text()
    let body = null
    try { body = text ? JSON.parse(text) : null } catch { body = text }
    return { status: res.status(), body }
  }

  const dir = (name) => {
    const d = join(work, name)
    mkdirSync(d, { recursive: true })
    return d
  }
  const alpha = (await api('POST', '/api/projects', { name: 'alpha', path: dir('alpha') })).body
  const beta = (await api('POST', '/api/projects', { name: 'beta', path: dir('beta') })).body
  const session = async (projectId, title, command) => {
    const r = await api('POST', '/api/sessions', { projectId, title, command })
    if (r.status !== 201) throw new Error(`session ${title}: ${r.status} ${JSON.stringify(r.body)}`)
    return r.body
  }
  // a2 reports, by hook, that its turn is over, and then echoes whatever is
  // typed into it: what an agent at its prompt looks like to this feature.
  const hookDone = 'curl -s -X POST "$VIBEPANEL_URL/api/hook/state?sessionId=$VIBEPANEL_SESSION_ID&state=done" -H "Authorization: Bearer $VIBEPANEL_TOKEN" >/dev/null; exec cat'
  const a1 = await session(alpha.id, 'api half', ['bash', '--norc', '-i'])
  const a2 = await session(alpha.id, 'web half', ['sh', '-c', hookDone])
  const b1 = await session(beta.id, 'other repo', ['bash', '--norc', '-i'])
  const type = (s, text) => api('POST', `/api/sessions/${s.id}/input`, { text, submit: true })
  const screen = async (s) => (await api('GET', `/api/sessions/${s.id}/screen`)).body?.text ?? ''
  const conversation = async (party, peer) => (await api('GET', `/api/messages?party=${party}${peer ? `&peer=${peer}` : ''}`)).body ?? []
  const lastFrom = async (from) => {
    const list = await conversation(from.id)
    return list.filter((m) => m.fromId === from.id).at(-1)
  }
  await sleep(1500)

  // The panel, open, to be told.
  const panel = await owner.newPage()
  const errors = []
  panel.on('pageerror', (e) => errors.push(String(e)))
  await panel.goto(`${BASE}/`, { waitUntil: 'networkidle' })
  await panel.evaluate(() => localStorage.setItem('vibepanel.lang', 'en'))
  await panel.reload({ waitUntil: 'networkidle' })

  // ── the agent's side, typed into shells ─────────────────────────────────
  await type(a1, `vibepanel me msg send ${a2.id} "schema merged, rebase first"`)
  const within = await until(async () => (await lastFrom(a1))?.text === 'schema merged, rebase first', 8000)
  const m1 = await lastFrom(a1)
  check(within && m1?.status === 'delivered', 'within a project', 'delivered from one shell to another', JSON.stringify(m1))

  await type(a1, `vibepanel me msg send ${b1.id} "hello over there"`)
  await until(async () => (await lastFrom(a1))?.toId === b1.id, 8000)
  const m2 = await lastFrom(a1)
  check(m2?.status === 'refused' && m2?.why === 'other-project' && m2?.text === '', 'across projects', 'refused, without its words', JSON.stringify(m2))
  check(await until(async () => (await screen(a1)).includes('other-project'), 5000), 'across projects', 'the agent was told why')

  const peersOut = join(work, 'peers.txt')
  await type(a1, `vibepanel me msg peers > ${peersOut}`)
  await until(() => existsSync(peersOut) && readFileSync(peersOut, 'utf8').includes('web half'), 5000)
  const peers = existsSync(peersOut) ? readFileSync(peersOut, 'utf8') : ''
  check(peers.includes(a2.id) && !peers.includes(b1.id) && !peers.includes('other repo'), 'isolation', 'peers lists its project and not the other', peers.slice(-400))

  await type(a1, `vibepanel me msg send you "ready for review"`)
  const toast = await until(() => panel.getByText('api half wrote to you').count().then((n) => n > 0), 8000)
  check(toast, 'to the person', 'a toast on the open panel')

  // ── the owner's page ────────────────────────────────────────────────────
  const page = await owner.newPage()
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto(`${BASE}/messages`, { waitUntil: 'networkidle' })
  await page.evaluate(() => localStorage.setItem('vibepanel.lang', 'en'))
  await page.reload({ waitUntil: 'networkidle' })
  const party = (s) => page.locator(`[data-testid="msg-party"][data-session="${s.id}"]`)
  const open = async (s) => {
    await party(s).click()
    await until(() => page.locator(`[data-testid="msg-details"][data-session="${s.id}"]`).count().then((n) => n > 0), 4000)
  }
  const graph = async () => (await api('GET', '/api/messages/graph')).body
  check(await until(() => page.getByTestId('msg-directory').count().then((n) => n > 0)), 'page', 'the directory is drawn')
  check((await page.getByTestId('msg-project').count()) === 2, 'page', 'one section per project')
  check((await page.locator(`[data-testid="msg-project"][data-project="${alpha.id}"] [data-testid="msg-party"]`).count()) === 2, 'page', 'each session under its own project')
  check(await until(async () => (await page.getByTestId('msg-thread').innerText()).includes('ready for review')), 'page', 'your inbox is the first thing shown')
  await page.getByTestId('msg-search').fill('other')
  check(await until(async () => (await page.getByTestId('msg-party').count()) === 1 && (await party(b1).count()) === 1), 'search', 'narrows to the session')
  await page.getByTestId('msg-search').fill('alpha')
  check(await until(async () => (await page.getByTestId('msg-party').count()) === 2), 'search', 'a project name keeps its sessions')
  await page.getByTestId('msg-search').fill('')

  // a1's conversation: what it sent, and what became of it, in words.
  await open(a1)
  const items = page.locator('[data-testid="msg-thread"] [data-testid="msg-item"]')
  check(await until(async () => (await items.count()) >= 2), 'thread', 'the conversation is listed')
  const refusedItem = page.locator(`[data-testid="msg-item"][data-id="${m2.id}"]`)
  check((await refusedItem.getAttribute('data-stage')) === 'refused', 'thread', 'the refusal is a stage of its own')
  check((await refusedItem.innerText()).includes('Another project'), 'thread', 'the refusal says why', await refusedItem.innerText())
  check((await page.getByTestId('msg-hears').first().getAttribute('data-hears')) === 'never', 'hears', 'a shell says it is not told')

  // Prompt input, switched on from the page, and a message typed in.
  await open(a2)
  await page.getByTestId('msg-accept-context').click()
  check(await until(async () => (await graph()).sessions.find((x) => x.id === a2.id)?.accept === 'context'), 'prompt input', 'switched on from the page')
  await type(a1, `vibepanel me msg send ${a2.id} --mode context "run the web tests"`)
  check(await until(async () => (await screen(a2)).includes('run the web tests'), 8000), 'prompt input', 'typed into the recipient’s terminal')
  check((await screen(a2)).includes('vibepanel me msg reply'), 'prompt input', 'with the line that says how to reply')

  // A shell is never typed into, and the person is told so at once rather
  // than left with a message waiting for a turn a shell does not have.
  await api('POST', '/api/messages/rules', { kind: 'session', id: b1.id, value: 'context' })
  await api('POST', '/api/messages', { to: b1.id, text: 'echo SHOULD-NOT-RUN', mode: 'context' })
  await sleep(1500)
  const b1Queued = (await conversation(b1.id)).at(-1)
  check(
    b1Queued?.status === 'delivered' && b1Queued?.mode === 'inbox' && b1Queued?.why === 'at-shell' && !(await screen(b1)).includes('SHOULD-NOT-RUN'),
    'prompt input',
    'a shell is not typed into, and the message is its inbox with the reason',
    JSON.stringify(b1Queued),
  )
  await api('POST', `/api/messages/${b1Queued.id}/reject`, {})
  await api('POST', '/api/messages/rules', { kind: 'session', id: b1.id, value: 'inbox' })

  // The person writes from the page: typed in by default.
  await open(a2)
  check((await page.getByTestId('msg-how-context').getAttribute('aria-checked')) === 'true', 'compose', 'typed into its prompt by default')
  await page.getByTestId('msg-compose-text').fill('FROM-THE-PAGE')
  await page.getByTestId('msg-compose-text').press('Enter')
  check(await until(async () => (await screen(a2)).includes('FROM-THE-PAGE'), 8000), 'compose', 'what the person wrote reached the terminal',
    JSON.stringify({ last: (await conversation(a2.id)).slice(-3).map((m) => [m.fromKind, m.mode, m.status, m.why, m.toldHow, m.text.slice(0, 30)]), s: (await graph()).sessions.find((x) => x.id === a2.id) }))
  check(await until(() => page.locator('[data-testid="msg-item"][data-stage="typed"]', { hasText: 'FROM-THE-PAGE' }).count().then((n) => n > 0)), 'compose', 'and the page says it was typed in')

  // Block a1 from the message's menu, then a1's next message is refused.
  await open(a2)
  const fromA1 = page.locator('[data-testid="msg-item"]', { hasText: 'schema merged' })
  await fromA1.getByTestId('msg-item-menu').click()
  await page.getByTestId('msg-block').click()
  check(await until(() => page.locator('[data-testid="msg-blocks"] [data-testid="msg-unblock"]').count().then((n) => n > 0)), 'block', 'listed under the session')
  await type(a1, `vibepanel me msg send ${a2.id} "are you there"`)
  await until(async () => (await lastFrom(a1))?.text === '' && (await lastFrom(a1))?.why === 'blocked', 8000)
  check((await lastFrom(a1))?.why === 'blocked', 'block', 'the next message is refused')
  await page.getByTestId('msg-unblock').first().click()
  await until(() => page.getByTestId('msg-unblock').count().then((n) => n === 0))

  // Introduce a2 to b1 from the page: one pair across the two projects.
  await open(a2)
  await page.getByTestId('msg-introduce').click()
  const picker = page.getByTestId('msg-picker')
  check(await until(() => picker.count().then((n) => n > 0)), 'introduce', 'the picker opens')
  check((await picker.locator(`[data-testid="msg-picker-row"][data-session="${a1.id}"]`).getAttribute('data-blocked')) !== null, 'introduce', 'a session of the same project is offered with why not')
  check((await picker.getByTestId('msg-picker-project').count()) === 2, 'introduce', 'the picker is grouped by project')
  await page.getByTestId('msg-picker-search').fill('other')
  await picker.locator(`[data-testid="msg-picker-row"][data-session="${b1.id}"]`).click()
  await page.getByTestId('msg-picker-note').fill('ask it about\nthe schema')
  await page.getByTestId('msg-picker-go').click()
  check(await until(() => page.getByTestId('msg-introduced').count().then((n) => n > 0)), 'introduce', 'listed under the session')
  const introRow = page.locator('[data-testid="msg-item"][data-intro]').first()
  check(await until(() => introRow.count().then((n) => n > 0)), 'introduce', 'the thread says what happened in words')
  const introText = await introRow.innerText()
  check(introText.includes('the schema') && !introText.includes('\uFFFD') && !introText.includes('I am giving you'), 'introduce', 'with the person’s line and not the agent’s sentence', introText.slice(0, 300))
  await type(b1, 'vibepanel me msg inbox')
  check(await until(async () => (await screen(b1)).includes(`vibepanel me msg send ${a2.id}`), 8000), 'introduce', 'the other session reads who and how', (await screen(b1)).slice(-400))
  await type(b1, `vibepanel me msg send ${a2.id} "introduced"`)
  await until(async () => (await lastFrom(b1))?.text === 'introduced', 8000)
  check((await lastFrom(b1))?.status === 'delivered', 'introduce', 'the pair may write across projects')
  await type(a1, `vibepanel me msg send ${b1.id} "not me"`)
  await until(async () => (await lastFrom(a1))?.why === 'other-project', 8000)
  check((await lastFrom(a1))?.why === 'other-project', 'introduce', 'a third session may not')
  await page.getByTestId('msg-intro-remove').first().click()
  check(await until(() => page.getByTestId('msg-introduced').count().then((n) => n === 0)), 'introduce', 'taken back')
  await page.screenshot({ path: join(SHOTS, 'introduce.png'), fullPage: true })

  // A session asks to type into another; the owner answers on a card.
  const ask1 = join(work, 'ask1.txt')
  await type(a1, `vibepanel session send ${a2.id} "KEYS-ONE" --enter > ${ask1} 2>&1 &`)
  const card = page.getByTestId('input-request')
  check(await until(() => card.count().then((n) => n > 0), 8000), 'typing', 'a card on the messages page')
  check(await until(() => panel.getByTestId('input-request').count().then((n) => n > 0), 8000), 'typing', 'and on the panel')
  check((await page.getByTestId('input-request-text').first().innerText()).includes('KEYS-ONE'), 'typing', 'the card shows the exact text')
  check(!(await screen(a2)).includes('KEYS-ONE'), 'typing', 'nothing typed before the yes')
  await page.screenshot({ path: join(SHOTS, 'typing-card.png') })
  await page.getByTestId('input-allow').first().click()
  check(await until(async () => (await screen(a2)).includes('KEYS-ONE'), 8000), 'typing', 'typed after the yes')
  check(await until(() => existsSync(ask1) && readFileSync(ask1, 'utf8').includes('typed into'), 8000), 'typing', 'the asker is told', existsSync(ask1) ? readFileSync(ask1, 'utf8') : '')
  check(await until(() => panel.getByTestId('input-request').count().then((n) => n === 0), 8000), 'typing', 'the other page lets the card go')

  const ask2 = join(work, 'ask2.txt')
  await type(a1, `vibepanel me type ${a2.id} "KEYS-NO" > ${ask2} 2>&1 &`)
  await until(() => card.count().then((n) => n > 0), 8000)
  await page.getByTestId('input-deny').first().click()
  check(await until(() => existsSync(ask2) && readFileSync(ask2, 'utf8').includes('said no'), 8000), 'typing', 'a no reaches the asker')
  check(!(await screen(a2)).includes('KEYS-NO'), 'typing', 'and nothing is typed')

  await type(a1, `vibepanel me type ${a2.id} "KEYS-PAIR" > /dev/null 2>&1 &`)
  await until(() => card.count().then((n) => n > 0), 8000)
  await page.getByTestId('input-allow-pair').first().click()
  await until(async () => (await screen(a2)).includes('KEYS-PAIR'), 8000)
  await sleep(1600)
  await type(a1, `vibepanel me type ${a2.id} "KEYS-FREE"`)
  check(await until(async () => (await screen(a2)).includes('KEYS-FREE'), 8000) && (await card.count()) === 0, 'typing', 'a yes for the pair types without a card')
  await open(a1)
  check(await until(() => page.getByTestId('input-grants').count().then((n) => n > 0), 5000), 'typing', 'the yes is listed under the asker')
  await page.getByTestId('input-grant-revoke').first().click()
  check(await until(() => page.getByTestId('input-grants').count().then((n) => n === 0), 5000), 'typing', 'and taken back')

  // Link the two projects from alpha's settings.
  await page.locator(`[data-testid="msg-project"][data-project="${alpha.id}"] [data-testid="msg-project-head"]`).click()
  check(await until(() => page.getByTestId('msg-project-overview').count().then((n) => n > 0)), 'project', 'its sessions in the middle')
  await page.locator(`[data-testid="msg-link-toggle"][data-project="${beta.id}"]`).click()
  check(await until(async () => (await graph()).links.length === 1), 'link', 'made from the page')
  await type(a1, `vibepanel me msg send ${b1.id} "now linked"`)
  await until(async () => (await lastFrom(a1))?.text === 'now linked', 8000)
  check((await lastFrom(a1))?.status === 'delivered', 'link', 'delivered across the link')

  // Close beta from the page.
  await page.locator(`[data-testid="msg-project"][data-project="${beta.id}"] [data-testid="msg-project-head"]`).click()
  await page.getByTestId('msg-reach-closed').click()
  check(await until(async () => (await graph()).projects.find((x) => x.id === beta.id)?.reach === 'closed'), 'close', 'closed from the page')
  check(await until(() => page.locator(`[data-testid="msg-project"][data-project="${beta.id}"] [data-testid="msg-project-head"] svg.lucide-lock`).count().then((n) => n > 0)), 'close', 'the project is marked closed by a lock, not a colour')
  await type(a1, `vibepanel me msg send ${b1.id} "after closing"`)
  await until(async () => (await lastFrom(a1))?.why === 'project-closed', 8000)
  check((await lastFrom(a1))?.why === 'project-closed', 'close', 'refused')
  await api('POST', '/api/messages/rules', { kind: 'project', id: beta.id, value: 'project' })

  // The session's title card leads here.
  await panel.locator('[data-testid="session-row"]', { hasText: 'web half' }).first().click()
  const titleBtn = panel.getByTestId('session-title')
  if (await until(async () => (await titleBtn.count()) > 0 && (await titleBtn.first().innerText()).includes('web half'), 8000)) {
    await titleBtn.first().click()
    const link = panel.getByTestId('session-messages')
    check(await until(() => link.count().then((n) => n > 0), 4000), 'session card', 'a messages row')
    check((await link.getAttribute('href')) === `/messages?s=${a2.id}`, 'session card', 'pointing at this session')
  } else {
    note('FAIL', 'session card', 'no session title to open the card from')
  }

  // A deep link opens that session.
  await page.goto(`${BASE}/messages?s=${b1.id}`, { waitUntil: 'networkidle' })
  check(await until(() => page.locator(`[data-testid="msg-details"][data-session="${b1.id}"]`).count().then((n) => n > 0)), 'deep link', 'opens the session it names')

  // A stream: one shell follows, another pipes.
  const out = join(work, 'stream.jsonl')
  await type(b1, `vibepanel me msg wait --follow --json > ${out} &`)
  await sleep(800)
  await type(a1, `printf 'line one\\nline two\\n' | vibepanel me msg pipe ${b1.id}`)
  const streamed = await until(() => existsSync(out) && readFileSync(out, 'utf8').includes('line two'), 10000)
  check(streamed, 'stream', 'piped lines arrive at the follower', existsSync(out) ? readFileSync(out, 'utf8') : 'no file')
  await type(b1, 'kill %1')

  // MCP, as an agent's harness would start it.
  const mcpOut = join(work, 'mcp.json')
  await type(a1, `printf '%s\\n' '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_peers","arguments":{}}}' | vibepanel me mcp > ${mcpOut}`)
  check(await until(() => existsSync(mcpOut) && readFileSync(mcpOut, 'utf8').includes(a2.id), 8000), 'mcp', 'list_peers answers with the peer')

  // A session's own token is not a credential on the owner's routes.
  const tok = join(work, 'tok.txt')
  await type(a1, `curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $VIBEPANEL_TOKEN" -H "X-Vibepanel-Session: $VIBEPANEL_SESSION_ID" "$VIBEPANEL_URL/api/messages/graph" > ${tok}`)
  await until(() => existsSync(tok) && readFileSync(tok, 'utf8').length >= 3, 5000)
  check(existsSync(tok) && readFileSync(tok, 'utf8') === '401', 'owner routes', 'a session token is refused', existsSync(tok) ? readFileSync(tok, 'utf8') : '')

  // ── layout ──────────────────────────────────────────────────────────────
  for (const lang of ['en', 'zh']) {
    for (const theme of ['light', 'dark']) {
      for (const [w, h] of [[1440, 900], [900, 900], [390, 844]]) {
        const where = `layout ${lang} ${theme} ${w}`
        const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: theme, storageState: await owner.storageState() })
        const tab = await ctx.newPage()
        const tabErrors = []
        tab.on('pageerror', (e) => tabErrors.push(String(e)))
        await tab.addInitScript(([l, th]) => {
          localStorage.setItem('vibepanel.lang', l)
          localStorage.setItem('vibepanel.theme', th)
        }, [lang, theme])
        await tab.goto(`${BASE}/messages?s=${a2.id}`, { waitUntil: 'networkidle' })
        await until(() => tab.getByTestId(w < 768 ? 'msg-thread' : 'msg-directory').count().then((n) => n > 0))
        await sleep(400)
        await tab.screenshot({ path: join(SHOTS, `messages-${lang}-${theme}-${w}.png`), fullPage: true })
        const pageWide = await tab.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
        if (pageWide) note('FAIL', where, 'the page scrolls sideways')
        const { examined, found } = await findUnreachable(tab, sleep)
        if (examined < 20) note('FAIL', where, `the overflow scan measured ${examined} elements`)
        else if (found.length) note('FAIL', where, `unreachable content: ${found.slice(0, 5).join(' | ')}`)
        const unnamed = await findUnnamedControls(tab)
        if (unnamed.length) note('FAIL', where, `controls with no name: ${unnamed.slice(0, 5).join(', ')}`)
        const faded = await findFadedControls(tab)
        if (faded.length) note('FAIL', where, `faded controls: ${faded.slice(0, 5).join(', ')}`)
        if (tabErrors.length) note('FAIL', where, `errors: ${tabErrors.slice(0, 3).join(' | ')}`)
        if (!pageWide && !found.length && !unnamed.length && !faded.length && !tabErrors.length) pass(where, 'clean')
        await ctx.close()
      }
    }
  }

  if (errors.length) note('FAIL', 'console', errors.slice(0, 5).join(' | '))
  else pass('console', 'no page errors')
} catch (e) {
  note('FAIL', 'messages-check', e.stack ?? String(e))
} finally {
  await browser?.close().catch(() => {})
  cleanup()
}

const fails = findings.filter((f) => f.sev === 'FAIL').length
const warns = findings.filter((f) => f.sev === 'WARN').length
console.log(`\nscreenshots: ${SHOTS}`)
console.log(`=== messages check: ${fails} FAIL, ${warns} WARN ===`)
process.exit(fails > 0 ? 1 : 0)
