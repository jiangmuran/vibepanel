// Headless render check for vibepanel.
//
// Boots the real binary against a throwaway tmux socket and data dir, drives it
// with a real browser, and reports anything that looks wrong: console errors,
// failed requests, unreadable colour pairs, a terminal that never connects, a
// palette that does not follow the theme.
//
//   npm run build && (cd .. && go build -o vibepanel ./cmd/vibepanel)
//   npm run check:render
//
// It exists because the bugs that matter most here are not the ones a unit
// test sees. Every finding it has produced so far — a replay injecting terminal
// responses into the shell, a viewer claiming the grid by loading the page, the
// terminal palette lagging one theme change behind — needed a real browser
// talking to a real tmux to show up at all.
//
// Exits non-zero on any FAIL. Screenshots land in the directory given as the
// second argument.
import { chromium } from 'playwright'
import { rows as screenRows } from './lib/screen.mjs'
import { spawn, execSync } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtempSync, rmSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sweepStaleSockets } from './lib/stale.mjs'
import { findUnreachable } from './lib/overflow.mjs'
import { findFadedControls } from './lib/faded.mjs'
import { findCoveredControls } from './lib/covered.mjs'
import { findSmallTargets } from './lib/tap.mjs'
import { findInvisibleFocus } from './lib/focus.mjs'
import { findUnnamedControls } from './lib/names.mjs'
import { assertFreshBuild } from './lib/fresh.mjs'
import { checkStatusline } from './lib/statusline.mjs'
import { answerSignIns } from './lib/signins.mjs'

/**
 * The main terminal on screen.
 *
 * The most recently viewed sessions stay mounted and hidden, so `.xterm-screen`
 * on its own matches one of those as soon as a check has switched session once:
 * a strict locator refuses, and `.first()` clicks or measures a terminal nobody
 * can see. The change that kept terminals mounted failed render-check on its
 * first click for exactly that reason.
 */
const MAIN_SCREEN = '[data-testid="main-terminal"]:visible .xterm-screen'
// Inside page.evaluate, where `:visible` does not exist, the same thing is
// written `[data-testid="main-terminal"]:not(.hidden)`.

const BIN = process.argv[2] ?? new URL('../../vibepanel', import.meta.url).pathname
// Measuring a build that does not contain the change is the one failure that
// looks exactly like a pass. See lib/fresh.mjs.
assertFreshBuild(BIN, new URL('../../', import.meta.url).pathname)
// A free port picked by the kernel, not a guess. A hard-coded one silently
// connects to whatever is already listening — including an orphaned server
// from a previous run, which then serves a stale build and produces an hour of
// confusing results.
const PORT = await new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})
const SOCKET = `vprender-${process.pid}`

// Before anything else: a run killed with SIGKILL cannot clean up after
// itself, and what it leaves behind is a tmux server holding live sessions.
sweepStaleSockets((msg) => console.log(`==> ${msg}`))
const DATA = mkdtempSync(join(tmpdir(), 'vprender-'))
const SHOTS = process.argv[3] ?? join(DATA, 'shots')
mkdirSync(SHOTS, { recursive: true })

const findings = []

// Collected at module scope and reported in the finally below.
//
// These lived inside the try and were reported near the end of it, so any
// earlier failure — a click that timed out because the page was blank — threw
// past the one piece of evidence that explained the blank page. One of them
// collected these and never reported them at all. An uncaught error in the
// page is the most informative thing a run can produce; it has to survive the
// run failing.
const pageErrors = []
const note = (sev, area, msg) => findings.push({ sev, area, msg })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Put a panel tab on screen, without pressing one that is already there.
 *
 * The notes tab is a toggle once it is active: pressing it again swaps between
 * the project's note and the one that belongs to no project. So a check that
 * clicks it twice to "make sure" ends up looking at a different note than the
 * one it wrote to -- which is what happened, and it read as the note failing
 * to save.
 */
async function selectTab(target, id) {
  const tab = target.locator(`[data-testid="panel-tab-${id}"]`)
  if ((await tab.getAttribute('aria-selected').catch(() => null)) === 'true') return
  await tab.click()
}


/**
 * Move the settings dialog to one of its groups, and say so if it did not go.
 *
 * The dialog is a rail and one group at a time now, so every block below has
 * to be asked for. Reading back `data-group` rather than trusting the click is
 * the point: a rail item that selects a different group than the one it is
 * labelled with is invisible in a screenshot -- something is on screen, and it
 * is not what was asked for.
 */
async function settingsGroup(page, id) {
  const tab = page.locator(`[data-testid="settings-group-${id}"]`)
  await tab.scrollIntoViewIfNeeded().catch(() => {})
  await tab.click()
  await sleep(500)
  const at = await page.locator('[data-testid="settings-body"]').getAttribute('data-group')
    .catch(() => null)
  if (at !== id) {
    note('FAIL', 'settings', `the settings rail was asked for ${id} and showed ${at}`)
  }
}

/**
 * Open one of the settings' folds, by its summary, the way a person does.
 *
 * What is rarely touched is folded (`Fold` in settings/parts.tsx), and a
 * folded control is in the DOM and not visible, so every step that reaches
 * one has to unfold it first. Through the summary rather than setting `open`,
 * so a summary that stopped opening its fold is a failure here.
 */
async function openFold(page, id) {
  const fold = page.locator(`[data-testid="settings-fold-${id}"]`)
  if ((await fold.count()) === 0) {
    note('FAIL', 'settings', `no ${id} fold in the settings group on screen`)
    return
  }
  if (!(await fold.evaluate((d) => d.open))) await fold.locator('summary').click()
  await sleep(250)
  if (!(await fold.evaluate((d) => d.open))) note('FAIL', 'settings', `pressing the ${id} fold's heading did not open it`)
}

/** note()-reporting wrapper around the name scan. See lib/names.mjs. */
async function scanNames(target, where) {
  const unnamed = await findUnnamedControls(target)
  if (unnamed.length > 0) {
    note('FAIL', 'a11y',
      `in ${where}, controls have no name a screen reader can announce: ${unnamed.join(', ')}`)
  }
}

/** note()-reporting wrapper around the focus scan. See lib/focus.mjs. */
async function scanFocus(target, where) {
  const invisible = await findInvisibleFocus(target)
  if (invisible.length > 0) {
    note('FAIL', 'a11y',
      `in ${where}, these look the same focused as unfocused, so keyboard navigation is ` +
      `invisible: ${invisible.join(', ')}`)
  }
}

/** note()-reporting wrapper around the opacity scan. See lib/faded.mjs. */
async function scanFaded(target, where) {
  const faded = await findFadedControls(target)
  if (faded.length > 0) {
    note('FAIL', 'ui',
      `in ${where}, controls are on screen as far as a script can tell and invisible to a ` +
      `person: ${faded.join(', ')}`)
  }
}

/** note()-reporting wrapper around the occlusion scan. See lib/covered.mjs. */
async function scanCovered(target, where) {
  const covered = await findCoveredControls(target)
  if (covered.length > 0) {
    note('FAIL', 'ui',
      `in ${where}, controls are on screen with something else on top of them: ${covered.join(', ')}`)
  }
}

/** note()-reporting wrapper around the tap scan. See lib/tap.mjs. */
//
// KNOWN GAP, not fixed here: both of these report only when they find
// something, and neither asserts that it looked at anything.
//
// findSmallTargets walks `button, a[href], [role="button"]`. Replace a button
// with a `<div onClick>` — an ordinary refactor — and it returns [] and the
// check passes. An empty result and a clean page are the same value.
// findUnreachable has the same shape.
//
// The other way to go blind, calling this before the view has rendered, is
// covered by accident: this file clicks dozens of specific testids, and a page
// that had not rendered would fail those first and loudly. It is the refactor
// case that has nothing standing in front of it — Playwright clicks a div as
// happily as a button, so every other assertion keeps passing while the rule
// stops being measured.
//
// This is the failure this project has already been bitten by twice: a CSS
// import that resolved to an empty stub so every theme assertion passed against
// nothing, and a `go list` run from the wrong directory so the module guard
// measured itself. Both were found by accident. The two checks added most
// recently — the harness socket sweep and the route walk — assert a floor on
// what they saw for exactly this reason; these two predate that and never got
// it.
//
// The fix is a floor, not a threshold: have the scans report how many
// candidates they examined and fail at zero. Zero is unambiguous — a rendered
// panel has buttons — so it cannot false-positive, which matters for a check
// that takes six minutes and gates a release.
//
// Established by reading, in a stretch where nothing could be run. Not written
// as code for that reason: a browser check nobody can execute is a change that
// fails closed on whoever runs it next.
async function scanTapTargets(target, where, minExpected = 1) {
  const { examined, small } = await findSmallTargets(target)
  // A scan reports "nothing wrong" and a scan that matched nothing report the
  // same thing, which is silence. findSmallTargets walks `button, a[href],
  // [role="button"]`; a control refactored into a `<div onClick>` leaves it,
  // and if enough of them did, this would go on passing while looking at an
  // empty set. The floor cannot catch one control going missing -- that needs
  // an expected count, which is brittle -- but it does catch the scan going
  // blind, and printing the number makes a drop visible between runs.
  if (examined < minExpected) {
    note('FAIL', 'mobile',
      `in ${where}, the tap-target scan looked at ${examined} controls, expected at least ` +
      `${minExpected}. Either the page had not rendered or the selector no longer matches ` +
      'what this panel builds controls out of; either way the check below saw nothing.')
  } else {
    note('PASS', 'mobile', `${examined} tap targets measured in ${where}`)
  }
  if (small.length > 0) {
    note('FAIL', 'mobile',
      `in ${where}, controls are too small for a thumb: ${small.join('; ')}`)
  }
}

/** note()-reporting wrapper around the shared scan. See lib/overflow.mjs. */
async function scanUnreachable(target, where, minExpected = 20) {
  const { examined, found } = await findUnreachable(target, sleep)
  // Same reasoning as scanTapTargets. This one walks every element, so a
  // handful means the page was not there yet rather than that the layout is
  // clean -- which is the reading a silent pass invites.
  if (examined < minExpected) {
    note('FAIL', 'ui',
      `in ${where}, the overflow scan measured ${examined} elements, expected at least ` +
      `${minExpected}; it was looking at a page that had not rendered`)
  }
  if (found.length > 0) {
    note('FAIL', 'ui',
      `in ${where}, content is painted outside its container with no way to scroll to it: ` +
      found.join('; '))
  }
}


/**
 * What the terminal is showing, with any non-breaking spaces normalised.
 *
 * xterm emits one <span> per run of styling, and the text between two spans can
 * come back as U+00A0 rather than U+0020 -- so how a row reads back depends on
 * how many escape sequences produced it, and every `includes(...)` against it
 * stops matching without saying why.
 *
 * Measured in stress-check, which reads `textContent`: making a flood emit
 * eight sequences a line instead of two broke an assertion on a passing tree,
 * and it printed the very text that satisfies it. The codepoints read
 * `6c 69 6e 65 a0 31 39 39 39 39` -- "line", U+00A0, "19999".
 *
 * This file reads `innerText`, and removing the replace below does *not* fail
 * the styled-runs check further down -- also measured. So this is belt and
 * braces here rather than a fix: what it buys is that the decision lives in one
 * place instead of at ten call sites, one of which could reasonably be written
 * with `textContent` tomorrow.
 *
 * Only the terminal. The other innerText reads in this file are React elements,
 * which have no per-run spans.
 */
const screenText = async (target, sel = '.xterm-screen', opts) => {
  // The buffer first, the DOM second.
  //
  // `.xterm-screen` has text only under xterm's DOM renderer. The GPU renderer
  // draws to a canvas and leaves it empty however full the terminal is, so this
  // returned "" for every terminal in the panel the moment the renderer was
  // loaded -- thirteen assertions red at once, each of them describing an empty
  // terminal that was not empty.
  //
  // `sel` is still honoured for the callers that read something other than the
  // terminal; only the default path goes through the buffer.
  //
  // `opts` names which terminal, for the callers that mean a particular one
  // rather than the focused one -- see the bottom-terminal check, where "the
  // focused one" was the whole of a flake.
  if (sel === '.xterm-screen' && typeof target.evaluate === 'function') {
    const rows = await screenRows(target, opts).catch(() => null)
    if (rows && rows.length) return rows.join('\n').replace(/\u00a0/g, ' ')
  }
  return (await target.locator(sel).first().innerText().catch(() => '')).replace(/\u00a0/g, ' ')
}

function parseColor(c) {
  const m = c.match(/rgba?\(([^)]+)\)/)
  if (!m) return null
  const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number)
  return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 }
}
function lum({ r, g, b }) {
  const f = (v) => {
    v /= 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}
function contrast(fg, bg) {
  // Flatten any alpha onto the background before comparing; ignoring it makes
  // translucent secondary text look far more readable than it is.
  const a = fg.a ?? 1
  const flat = { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a) }
  const l1 = lum(flat), l2 = lum(bg)
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1]
  return (hi + 0.05) / (lo + 0.05)
}

let cleanedUp = false
// A throwaway HOME for the server.
//
// The settings page can install agent hooks, which edits ~/.claude/settings.json
// — and the first run of that check did exactly that to the real one. A test
// that reaches outside its own directories is not a test, it is an incident
// waiting for the right moment.
const FAKE_HOME = mkdtempSync(join(tmpdir(), 'vprender-home-'))
mkdirSync(join(FAKE_HOME, '.claude'), { recursive: true })

// One transcript, so the spend block has something to be about.
//
// Without it every assertion below about that block runs against a panel that
// has scanned nothing: `scannedAt` stays 0, the branch that dates a reading is
// unreachable, and a check written to say "do not date a fresh reading" passes
// by never reaching the code. Measured — the assertion was added, the guard it
// was written for was removed, and nothing went red.
//
// The shape is what internal/usage reads: one JSON object per line, `usage` on
// an assistant message. Two lines, so a per-request average is not a division
// by one.
{
  // Now, rather than noon on today's UTC date. For eight hours of every day the
  // UTC date is already tomorrow on a machine west of Greenwich, so a record
  // stamped at its noon is in the future: no range reaches it, the block reads
  // zero, and the full view's chart check failed at 8pm Pacific and passed at
  // 4. Seconds ago also keeps it on the server's today, which the chart's
  // readout reads, except for a run started in the minute before midnight.
  const at = new Date(Date.now() - 5000).toISOString()
  const dir = join(FAKE_HOME, '.claude', 'projects', 'render-check')
  mkdirSync(dir, { recursive: true })
  // id and requestId matter: the reader deduplicates on the pair, because one
  // API response is written as one line per content block carrying the same
  // usage object. Two lines without them are one record, which is how the
  // first version of this seed produced a block with nothing in it.
  const line = (n, input, output) => JSON.stringify({
    type: 'assistant',
    timestamp: at,
    sessionId: 'render-check',
    cwd: FAKE_HOME,
    requestId: `req-${n}`,
    message: {
      id: `msg-${n}`,
      model: 'claude-opus-5',
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: input * 40,
        cache_creation_input_tokens: input * 3,
      },
    },
  })
  writeFileSync(join(dir, 'render-check.jsonl'), line(1, 120, 4400) + '\n' + line(2, 80, 2100) + '\n')
}

const server = spawn(BIN, ['serve'], {
  env: {
    ...process.env,
    HOME: FAKE_HOME,
    VIBEPANEL_DATA_DIR: DATA,
    VIBEPANEL_TMUX_SOCKET: SOCKET,
    VIBEPANEL_ADDR: `127.0.0.1:${PORT}`,
    // localhost is a valid Relying Party ID and a secure context even over
    // plain HTTP, which is what lets passkeys be exercised here at all.
    VIBEPANEL_DOMAIN: 'localhost',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverLog = ''
server.stdout.on('data', (d) => (serverLog += d))
server.stderr.on('data', (d) => (serverLog += d))

const BASE = `http://localhost:${PORT}`
let browser

async function cleanup() {
  if (cleanedUp) return
  cleanedUp = true
  try { await browser?.close() } catch { /* already gone */ }
  server.kill('SIGTERM')
  await sleep(400)
  try { execSync(`tmux -L ${SOCKET} kill-server`, { stdio: 'ignore' }) } catch { /* none */ }
  // kill-server leaves the socket file behind; a few hundred of those pile up
  // fast when this runs in a loop.
  try { rmSync(join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid()}`, SOCKET), { force: true }) } catch { /* best effort */ }
  try { rmSync(DATA, { recursive: true, force: true }) } catch { /* best effort */ }
  try { rmSync(FAKE_HOME, { recursive: true, force: true }) } catch { /* best effort */ }
}

// The server is a child process, and a child does not die because its parent
// was killed. Without these handlers, every `timeout`-terminated run leaves a
// panel listening on a port and a tmux server holding sessions.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    void cleanup().finally(() => process.exit(130))
  })
}

/**
 * Waits for the panel to answer its health probe.
 *
 * Restored after being deleted by accident: extracting the overflow scan into
 * a shared module cut from the scan to the next top-level const, and this sat
 * in between. The sweep caught it a minute later as
 * `ReferenceError: waitHealth is not defined` — which is the argument for
 * running everything after a refactor, not only the thing that was refactored.
 */
async function waitHealth(base, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    try {
      if ((await fetch(base + '/api/health')).ok) return true
    } catch {
      /* not up yet */
    }
    await sleep(150)
  }
  return false
}

const USERNAME = 'render-check'
const PASSWORD = 'a sufficiently long password'
const NEW_PASSWORD = 'a different sufficiently long password'
let cookie = ''

// Fetch carrying the session cookie, for seeding through the API.
//
// 404 and 405 throw rather than being returned, because a check that asks for
// a route the server does not have gets a perfectly ordinary Response and goes
// on to draw conclusions from its body. That happened: a probe polled
// `GET /api/sessions`, which exists only for POST, with `.catch(() => [])` on
// the parse — so every refusal became an empty list, an empty list contained
// no session, and "no session" was the success condition. It reported a
// healthy result in three milliseconds and would have done so against a server
// that was switched off.
//
// 405 as well as 404, and that is not a detail: chi answers a known path with
// an unregistered method with 405, so the first version of this guard checked
// only for 404 and did not catch the exact bug it was written for. Injecting
// the bogus call and watching the run stay green is the only reason that was
// noticed.
//
// Nothing here expects either. If something ever does, it can call fetch.
const authed = async (path, init = {}) => {
  const res = await fetch(BASE + path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(init.headers ?? {}),
    },
  })
  if (res.status === 404 || res.status === 405) {
    throw new Error(
      `${init.method ?? 'GET'} ${path} -> ${res.status}; this server has no such ` +
      'route and method, so whatever this check concluded from the answer was meaningless',
    )
  }
  // 400 is the same failure wearing a different number, and it took longer to
  // find. `decode` calls DisallowUnknownFields, so a request naming a field the
  // server has renamed is refused outright -- and these scripts read the
  // response only when they want a value out of it, so the refusal went
  // nowhere. `parentSessionId` became `scratch` and three scripts kept sending
  // the old name for weeks: the sessions were never created, the fixtures were
  // not the state being checked, and everything downstream of them passed
  // against nothing. Only scale-check noticed, and only because it counted the
  // tabs it had asked for. Nothing here sends a bad body on purpose.
  if (res.status === 400) {
    throw new Error(
      `${init.method ?? 'GET'} ${path} -> 400 ${await res.text()}; the server refused ` +
      'this request, so the state this was building does not exist and nothing ' +
      'measured after it means anything',
    )
  }
  return res
}

try {
  if (!(await waitHealth(BASE))) {
    note('FAIL', 'server', `did not become healthy on ${BASE}\n${serverLog}`)
    throw new Error('server not healthy')
  }

  // The panel now guards everything behind a session, so the check has to go
  // through the real setup flow rather than reaching past it.
  const tokenMatch = serverLog.match(/one-time setup token:\s*\n\s*\n\s*(\S+)/)
  if (!tokenMatch) {
    note('FAIL', 'auth', `no setup token in the server output:\n${serverLog}`)
    throw new Error('no setup token')
  }
  const setupRes = await authed('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify({ token: tokenMatch[1], username: USERNAME, password: PASSWORD }),
  })
  if (setupRes.status !== 201) {
    note('FAIL', 'auth', `setup failed: ${setupRes.status} ${await setupRes.text()}`)
    throw new Error('setup failed')
  }
  cookie = (setupRes.headers.getSetCookie?.() ?? [])
    .map((c) => c.split(';')[0])
    .join('; ')
  if (!cookie) {
    note('FAIL', 'auth', 'setup returned no session cookie')
    throw new Error('no cookie')
  }

  // The first-run tour is a modal over the whole panel, so every check that
  // starts from a fresh install now has to put it away before it can click
  // anything. It is dismissed through the API rather than through the UI: what
  // these checks are about is on the other side of it, and driving a dialog
  // they do not test is a step that can fail for its own reasons.
  //
  // first-run-check is the exception and drives it on purpose.
  await authed('/api/settings/tour', { method: 'POST' })

  // Seed content through the API, the same way the UI would.
  const proj = await (await authed('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ path: process.cwd(), name: 'render-check' }),
  })).json()

  const mkSession = (cmd, title) =>
    authed('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ projectId: proj.id, command: cmd, title }),
    }).then((r) => r.json())

  // Named, not left to the automatic title.
  //
  // Everything below finds the shell by its name. Automatically, a shell is
  // named after the directory it sits in — which is this project's path, which
  // is wherever the harness happens to be run from. The name it looked for was
  // fixed while the directory was not, so the shell was never found, every
  // later step typed into whichever session was selected instead, and the
  // failures pointed anywhere but here.
  await mkSession(['sh', '-c', 'echo RENDER_CHECK_MARKER; exec sh'], 'scratchpad')
  await mkSession(['htop'])

  // A session that rings the terminal bell: without hooks this is the only
  // signal that an agent has stopped and wants a person, and surfacing it is
  // the panel's whole reason to exist.
  await mkSession(['sh', '-c', "sleep 1; printf 'needs you\\a'; exec sleep 300"])

  // A second project, so ordering can be exercised.
  const second = await (await authed('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ path: DATA, name: 'zzz-second' }),
  })).json()
  // ...with a session of its own, so that switching *project* is reachable from
  // the sidebar. Without one, every session row belongs to the same project and
  // a mark that never updates looks exactly like one that does.
  //
  // It also leaves a process behind that has left its tree: the inner shell
  // backgrounds a sleep and exits, and the sleep is handed to init -- the
  // shape of `cmd &`, nohup and a dev server an agent started. The monitor
  // below has to still count it for this session, and name it.
  const secondShell = await (await authed('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({
      projectId: second.id,
      command: ['sh', '-c', "sh -c 'sleep 901 >/dev/null 2>&1 &'; exec sh"],
      title: 'second-shell',
    }),
  })).json()
  await sleep(2500) // let the poller derive titles

  const VIEWPORT = (() => {
  const m = /^(\d+)x(\d+)$/.exec(process.env.VP_VIEWPORT ?? '')
  return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 1440, height: 900 }
})()

browser = await chromium.launch({ headless: true })

answerSignIns(browser)
  // clipboard-write so the OSC 52 path can be checked on its happy path; the
  // refused case gets its own context below, without it.
  const ctx = await browser.newContext({
    // Service workers blocked, and this is load-bearing rather than tidy.
    //
    // The panel registers one for installability and notifications, and it
    // passes every request through with respondWith(fetch(...)). Playwright's
    // page.route does not see requests a service worker makes -- so the moment
    // that worker shipped, every stubbed endpoint in this file silently started
    // testing the real machine instead of the payload under test. Found by a
    // counter on the route handler reading zero while the assertion under it
    // failed against real numbers.
    //
    // The worker itself is covered separately, below.
    serviceWorkers: 'block',
    // Overridable, because three of the last bugs came from a tablet and the
    // only thing separating a tablet from this is the number below:
    //   VP_VIEWPORT=820x1180 make render-check
    // A tablet is not narrow -- NARROW_QUERY is 767px -- so it gets this whole
    // layout, and every check here is one a finger can also fail.
    viewport: VIEWPORT,
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  const page = await ctx.newPage()

  const consoleErrors = []
  // Warnings are not failures and are not noise either: the panel uses them
  // for things it cannot show on screen, such as a note flushed from a
  // component that has already unmounted. Collected so a check that fails can
  // quote the panel's own account of why.
  const consoleWarnings = []
  const failedReqs = []
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text())
    if (m.type() === 'warning') consoleWarnings.push(m.text())
  })
  page.on('pageerror', (e) => pageErrors.push(String(e)))
  page.on('requestfailed', (r) => failedReqs.push(`${r.url()} — ${r.failure()?.errorText}`))

  // Tracks the bell session across the run, so a state that gets clobbered
  // says which step did it rather than only that it happened.
  const bellTrace = []
  const traceBell = async (phase) => {
    try {
      const st = await (await authed('/api/state')).json()
      const row = st.sessions.find((x) => (x.title || x.command) === 'sleep')
      bellTrace.push(`${phase}=${row ? row.state : 'gone'}`)
    } catch {
      bellTrace.push(`${phase}=?`)
    }
  }
  await traceBell('seeded')

  await page.goto(BASE, { waitUntil: 'networkidle' })
  await sleep(1200)

  // A stranger must land on a sign-in form, not on somebody's terminals.
  const loginForm = page.locator('[data-testid="login-form"]')
  await page.screenshot({ path: join(SHOTS, 'login.png') })
  if (!(await loginForm.isVisible().catch(() => false))) {
    note('FAIL', 'auth', 'the browser reached the panel without signing in')
  } else {
    // Wrong credentials must be refused and say so.
    await page.locator('[data-testid="auth-username"]').fill(USERNAME)
    await page.locator('[data-testid="auth-password"]').fill('definitely not it')
    await page.locator('[data-testid="auth-submit"]').click()
    await sleep(1200)
    if (!(await page.locator('[data-testid="auth-error"]').isVisible().catch(() => false))) {
      note('FAIL', 'auth', 'a wrong password produced no visible error')
    }
    if (!(await loginForm.isVisible().catch(() => false))) {
      note('FAIL', 'auth', 'a wrong password let the browser in')
    }

    // The throttle now stands in the way, which is the point. Wait it out.
    await sleep(1500)
    await page.locator('[data-testid="auth-password"]').fill(PASSWORD)
    await page.locator('[data-testid="auth-submit"]').click()
    await page.waitForSelector('[data-testid="sidebar"], [data-testid="sidebar-rail"]', { timeout: 15000 })
      .catch(() => note('FAIL', 'auth', 'signing in did not reach the panel'))
    await sleep(1500)
  }

  await traceBell('signed-in')

  // A signed-in reload must never show the sign-in page, not even for a frame.
  //
  // The loading state used to be drawn inside the sign-in layout, so after the
  // split-screen redesign every refresh flashed the mountain and the brand bar
  // at someone who was never signed out. A screenshot after load cannot see a
  // frame that is gone by then, so an observer installed before the bundle
  // runs records whether either piece of the sign-in page was ever in the DOM.
  // The auth answer is held back 150ms so the window is wide enough to catch
  // on a fast machine, and still under the spinner's delay.
  //
  // On the same page and not a second one: a second tab would take the grid
  // and leave this one a viewer for every arbitration check below. The init
  // script stays for later navigations, where it only sets a flag nothing
  // else reads; the route is removed.
  {
    await page.addInitScript(() => {
      window.__vpSawSignIn = false
      new MutationObserver(() => {
        if (document.querySelector('[data-testid="auth-visual"], [data-testid="login-form"]')) {
          window.__vpSawSignIn = true
        }
      }).observe(document, { subtree: true, childList: true })
    })
    const slowAuth = async (route) => {
      await sleep(150)
      await route.continue()
    }
    await page.route('**/api/auth/state', slowAuth)
    await page.reload()
    await page.waitForSelector('[data-testid="sidebar"], [data-testid="sidebar-rail"]', { timeout: 15000 })
      .catch(() => note('FAIL', 'auth', 'a signed-in reload did not reach the panel'))
    if (await page.evaluate(() => window.__vpSawSignIn)) {
      note('FAIL', 'auth', 'a signed-in reload flashed the sign-in page before the panel')
    }
    await page.unroute('**/api/auth/state', slowAuth)
    await sleep(1500)
  }

  // The sign-in step deliberately submits a wrong password, so its 401 is
  // expected noise. Start collecting once past it.
  consoleErrors.length = 0
  failedReqs.length = 0
  await sleep(500)

  // ── structure ────────────────────────────────────────────────────────────
  const sidebarText = await page.locator('[data-testid="sidebar"]').innerText().catch(() => '')
  if (!sidebarText.toLowerCase().includes('render-check')) {
    note('FAIL', 'ui', `sidebar does not list the project; saw: ${JSON.stringify(sidebarText)}`)
  }
  const sessionRows = await page.locator('[data-testid="session-row"]').count()
  if (sessionRows < 2) note('FAIL', 'ui', `expected 2 session rows, found ${sessionRows}`)

  // The row and the title bar must agree on the name.
  //
  // They are computed from one function for exactly this reason, and the
  // labels are now qualified when two sessions in a project would otherwise
  // read the same — which means the qualification has to reach both. Two
  // places disagreeing about the name of the session you are looking at reads
  // as a rendering glitch rather than as two code paths.
  const headerName = await page
    .locator('[data-testid="session-title"]')
    .innerText()
    .catch(() => '')
  if (headerName) {
    // Exactly, not as a substring. The first version asked whether any row
    // *contained* the header's text, which "xscratchpad" does — so prefixing
    // every row label passed the check. A test for two things agreeing has to
    // compare them, not check that one is somewhere inside the other.
    const rowTexts = await page.$$eval(
      '[data-testid="session-row"] [data-testid="inline-name"]',
      (els) => els.map((el) => el.textContent?.trim() ?? ''),
    )
    if (!rowTexts.includes(headerName)) {
      note('FAIL', 'ui',
        `the title bar calls the session ${JSON.stringify(headerName)} and no row in the sidebar ` +
        `does: ${JSON.stringify(rowTexts)}`)
    }
  }

  await scanUnreachable(page, 'the desktop layout')
  await scanFocus(page, 'the desktop layout')
  await scanNames(page, 'the desktop layout')
  await scanFaded(page, 'the desktop layout')
  await scanCovered(page, 'the desktop layout')

  // ── websocket status ─────────────────────────────────────────────────────
  const status = await page
    .locator('[data-testid="connection"]')
    .getAttribute('data-status')
    .catch(() => null)
  if (status !== 'open') note('FAIL', 'ws', `socket status is ${JSON.stringify(status)}, want "open"`)

  // ── terminal actually painted something ──────────────────────────────────
  await page.waitForSelector('.xterm-screen', { timeout: 8000 }).catch(() =>
    note('FAIL', 'term', 'xterm never mounted'),
  )
  await sleep(1500)
  const termText = await screenText(page)
  if (!termText.trim()) note('FAIL', 'term', 'terminal rendered but is empty')

  // ── typing round trip ────────────────────────────────────────────────────
  // Pick the shell explicitly. Sessions sort by urgency, so the one that rang
  // the bell is at the top and gets auto-selected — typing into it would be
  // typing into a sleep.
  const shellRow = page.locator('[data-testid="session-row"]', { hasText: 'scratchpad' }).first()
  if (await shellRow.isVisible().catch(() => false)) {
    await shellRow.click()
    await sleep(1200)
  } else {
    // Not a warning. Everything after this types into whatever session is
    // selected instead, so a run that cannot find the shell is not a run with
    // one thing missing — it is a run whose remaining results mean nothing.
    note('FAIL', 'ui', 'could not find the shell session row to select')
  }
  await page.locator(MAIN_SCREEN).click()
  await page.keyboard.type('echo BROWSER_TYPED_OK')
  await page.keyboard.press('Enter')
  // A line built out of several styling runs, read back as text.
  //
  // Several assertions in this file grep terminal output for a phrase with
  // spaces in it, and a line split into many styling runs is where that stops
  // being obviously safe: stress-check reads rows with `textContent` and a
  // heavily-coloured line came back with U+00A0 where its spaces were. This
  // file reads `innerText` and does not have that problem -- measured, by
  // removing the normalisation and watching this still pass -- so what this
  // pins is the weaker and still useful thing: a line built from eight
  // sequences reads back as its own text.
  //
  // Eight sequences, so the marker is split across runs on both sides of a
  // space rather than sitting inside one.
  //
  // Normal intensity, not bold. `\033[1m` maps to the bright palette, and the
  // light theme's bright row is 2.2:1 to 4.1:1 on white -- every one of it
  // below AA -- so a bold-red fixture leaves a standing contrast WARN behind.
  // A permanent warning is how warnings stop being read, which is the thing
  // `make verify` was just changed to count. The palette itself is 49.
  await page.keyboard.type(
    "printf '\\033[31mSTYLED\\033[0m \\033[4m\\033[7mRUNS\\033[0m\\033[27m\\033[24m\\033[36m OK\\033[0m\\n'")
  await page.keyboard.press('Enter')
  let styled = false
  for (let i = 0; i < 30; i++) {
    if ((await screenText(page)).includes('STYLED RUNS OK')) { styled = true; break }
    await sleep(300)
  }
  if (!styled) {
    const raw = await page.locator(MAIN_SCREEN).innerText().catch(() => '')
    const near = raw.split('\n').find((r) => r.includes('STYLED')) ?? ''
    note('FAIL', 'term',
      'a line made of several styling runs does not read back as its own text. ' +
      `The row is ${JSON.stringify(near)} and its codepoints are ` +
      JSON.stringify([...near].map((ch) => ch.codePointAt(0).toString(16)).join(' ')))
  }

  let typed = false
  for (let i = 0; i < 40; i++) {
    const t = await screenText(page)
    if ((t.match(/BROWSER_TYPED_OK/g) ?? []).length >= 2) { typed = true; break }
    await sleep(250)
  }
  if (!typed) note('FAIL', 'term', 'typing into the terminal produced no output')

  await traceBell('typed')

  // ── contrast, both themes ────────────────────────────────────────────────
  const probeContrast = async (label) => {
    const results = await page.evaluate(() => {
      const out = []
      const seen = new Set()
      const SKIP = new Set(['STYLE', 'SCRIPT', 'TEMPLATE', 'NOSCRIPT', 'TITLE'])
      const walk = (el) => {
        if (SKIP.has(el.tagName)) return
        const cs = getComputedStyle(el)
        // xterm keeps offscreen measurement nodes in the DOM; they are not
        // shown to anyone and their colours mean nothing.
        if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') return
        const box = el.getBoundingClientRect()
        if (box.width < 1 || box.height < 1) return
        if (box.bottom < 0 || box.right < 0) return
        const text = (el.textContent ?? '').trim()
        const own = Array.from(el.childNodes).some(
          (n) => n.nodeType === 3 && n.textContent.trim(),
        )
        if (own && text) {
          // Walk up for the nearest painted background.
          let bg = 'rgba(0, 0, 0, 0)'
          let p = el
          while (p) {
            const c = getComputedStyle(p).backgroundColor
            if (c && !/rgba\(0, 0, 0, 0\)|transparent/.test(c)) { bg = c; break }
            p = p.parentElement
          }
          const key = `${cs.color}|${bg}|${cs.fontSize}`
          if (!seen.has(key)) {
            seen.add(key)
            out.push({
              color: cs.color, bg, fontSize: parseFloat(cs.fontSize),
              weight: cs.fontWeight, sample: text.slice(0, 40),
            })
          }
        }
        for (const c of el.children) walk(c)
      }
      walk(document.body)
      return out
    })
    for (const r of results) {
      const fg = parseColor(r.color), bg = parseColor(r.bg)
      if (!fg || !bg) continue
      const ratio = contrast(fg, bg)
      const large = r.fontSize >= 18.66 || (r.fontSize >= 14 && Number(r.weight) >= 700)
      const min = large ? 3 : 4.5
      if (ratio < min) {
        note(ratio < 2 ? 'FAIL' : 'WARN', `contrast/${label}`,
          `${ratio.toFixed(2)}:1 (need ${min}) — "${r.sample}" ${r.color} on ${r.bg}`)
      }
    }
  }

  // Drive the real control rather than setting the attribute: the attribute
  // alone changes the CSS but not React's state, so xterm keeps its old
  // palette and the check silently measures a combination no user can produce.
  const themeButton = page.locator('[data-testid="theme-toggle"]')
  const setTheme = async (want) => {
    // One more look than the longest walk: system, four built-ins, and back.
    for (let i = 0; i < 6; i++) {
      const cur = await page.evaluate(() => document.documentElement.dataset.theme ?? 'system')
      if (cur === want) return true
      await themeButton.click()
      await sleep(300)
    }
    return false
  }
  if (!(await setTheme('light'))) note('WARN', 'theme', 'could not reach the light theme via the toggle')
  await sleep(500)
  await probeContrast('light')
  await page.screenshot({ path: join(SHOTS, 'light.png'), fullPage: false })

  if (!(await setTheme('dark'))) note('WARN', 'theme', 'could not reach the dark theme via the toggle')
  await sleep(500)
  await probeContrast('dark')
  await page.screenshot({ path: join(SHOTS, 'dark.png'), fullPage: false })

  // The terminal is the largest surface on the page. xterm holds its own
  // palette, so if it is not rebuilt when the theme changes it stays bright
  // white in dark mode — and React runs child effects before parent ones,
  // which is exactly how that regressed once already.
  // Checks the viewport specifically, not just the nearest painted ancestor of
  // the rows: the viewport is a *sibling* of .xterm-screen, so walking up from
  // the rows skips it entirely — which is how a hard-coded black viewport
  // survived an earlier theme check unnoticed.
  const termLuminance = async () => page.evaluate(() => {
    const el = document.querySelector('[data-testid="main-terminal"]:not(.hidden) .xterm-viewport') ?? document.querySelector('.xterm')
    if (!el) return null
    let p = el
    while (p) {
      const c = getComputedStyle(p).backgroundColor
      if (c && !/rgba\(0, 0, 0, 0\)|transparent/.test(c)) {
        const m = c.match(/rgba?\(([^)]+)\)/)
        if (!m) return null
        const [r, g, b] = m[1].split(/[\s,/]+/).filter(Boolean).map(Number)
        const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
        return { css: c, l: 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b) }
      }
      p = p.parentElement
    }
    return null
  })
  const darkTerm = await termLuminance()
  if (!darkTerm || darkTerm.l > 0.2) {
    note('FAIL', 'theme',
      `terminal background is ${darkTerm?.css ?? 'unknown'} in dark mode (luminance ${darkTerm?.l.toFixed(3)}); xterm did not follow the theme`)
  }
  if (!(await setTheme('light'))) note('WARN', 'theme', 'could not return to the light theme')
  await sleep(600)
  const lightTerm = await termLuminance()
  if (!lightTerm || lightTerm.l < 0.6) {
    note('FAIL', 'theme',
      `terminal background is ${lightTerm?.css ?? 'unknown'} in light mode (luminance ${lightTerm?.l.toFixed(3)})`)
  }

  // A program's own pale RGB on the light terminal. An agent left on its dark
  // theme prints its secondary text in its own pale colours, 2-3:1 on white,
  // and it was reported as 「太浅了」. xterm's minimumContrastRatio, from
  // --vp-term-min-contrast, lifts it; this prints a run of lavender letters
  // (177,185,249: 1.9:1 on white) and counts pixels, which works whichever
  // renderer drew them. Letters, not blocks: xterm draws block and box
  // characters as background and never adjusts them, which is right for
  // drawings and made the first version of this measure nothing.
  await page.locator(MAIN_SCREEN).click()
  await page.keyboard.type("printf 'PALE''MARK \\033[38;2;177;185;249m" + 'M'.repeat(40) + "\\033[0m\\n'")
  await page.keyboard.press('Enter')
  let paleShown = false
  for (let i = 0; i < 30; i++) {
    if ((await screenText(page)).includes('PALEMARK')) { paleShown = true; break }
    await sleep(300)
  }
  await sleep(500)
  const paleShot = await page.locator('[data-testid="main-terminal"]:visible .xterm-screen').first().screenshot().catch(() => null)
  const pale = paleShot && await page.evaluate(async (b64) => {
    const bm = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob())
    const c = new OffscreenCanvas(bm.width, bm.height)
    const x = c.getContext('2d')
    x.drawImage(bm, 0, 0)
    const d = x.getImageData(0, 0, bm.width, bm.height).data
    // raw: the colour as printed. Unlifted, a 40-letter run leaves hundreds
    // of these; lifted, none, and nothing else on this screen is that
    // colour. lifted: bluish and dark, which the lifted run is (and the
    // prompt's blue path is too, which is why raw is the deciding count).
    let raw = 0, lifted = 0
    for (let i = 0; i < d.length; i += 4) {
      const [r, g, b] = [d[i], d[i + 1], d[i + 2]]
      if (Math.abs(r - 177) <= 8 && Math.abs(g - 185) <= 8 && Math.abs(b - 249) <= 8) raw++
      else if (b - r >= 15 && r < 150) lifted++
    }
    return { raw, lifted }
  }, paleShot.toString('base64'))
  if (!paleShown || !pale) {
    note('FAIL', 'theme', 'the pale line never reached the light terminal, so its contrast floor went unmeasured')
  } else if (pale.raw > 20 || pale.lifted < 200) {
    note('FAIL', 'theme',
      `a pale lavender line on the light terminal is drawn as printed (${pale.raw} px as printed, ${pale.lifted} px darkened): ` +
      'the terminal\u2019s minimumContrastRatio is not --vp-term-min-contrast')
  } else {
    note('PASS', 'theme', `a pale lavender line on the light terminal is darkened to read (${pale.lifted} px lifted, ${pale.raw} as printed)`)
  }

  if (!(await setTheme('dark'))) note('WARN', 'theme', 'could not return to the dark theme')
  await sleep(400)

  await traceBell('themes')

  // ── two viewers: sync and size arbitration ───────────────────────────────
  const page2 = await ctx.newPage()
  const p2Errors = []
  page2.on('pageerror', (e) => p2Errors.push(String(e)))
  await page2.setViewportSize({ width: 520, height: 700 })
  await page2.goto(BASE, { waitUntil: 'networkidle' })
  await sleep(2500)
  for (const e of p2Errors) note('FAIL', 'js/viewer2', `uncaught: ${e}`)

  // Wait rather than sampling: the affordance appears only once the subscribe
  // round trip has told this viewer it is passive.
  const takeControlVisible = await page2
    .locator('[data-testid="take-control"]')
    .waitFor({ state: 'visible', timeout: 8000 })
    .then(() => true)
    .catch(() => false)
  if (!takeControlVisible) {
    // Not a warning either. Either the affordance is missing — leaving a phone
    // permanently scaled with no way out — or the second viewer took the grid
    // by arriving, which is the reflow-under-somebody-else's-hands that the
    // whole arbitration design exists to prevent. Both are failures.
    note('FAIL', 'arbitration',
      'the small second viewer shows no "take control" affordance; it may have silently taken the grid')
  }
  // The affordance existing is not the same as somebody being able to see it,
  // and the check above cannot tell those apart: an element at opacity 0 is
  // visible to Playwright. This is the one screen where that distinction is
  // the whole product — the pill is the only way out of a scaled grid.
  await scanFaded(page2, 'the passive viewer')
  await scanCovered(page2, 'the passive viewer')

  await page.bringToFront()
  await page.locator(MAIN_SCREEN).click()
  await page.keyboard.type('echo SYNC_TO_SECOND_VIEWER')
  await page.keyboard.press('Enter')
  let synced = false
  for (let i = 0; i < 40; i++) {
    const t = await screenText(page2)
    if (t.includes('SYNC_TO_SECOND_VIEWER')) { synced = true; break }
    await sleep(250)
  }
  if (!synced) note('FAIL', 'sync', 'the second viewer never saw output typed in the first')

  // A passive viewer scales the owner's grid down to fit. It must not scale it
  // down past the point where there is text on the screen.
  //
  // Measured on a phone watching a session a 1920 desktop owned: scale 0.29, a
  // 13px font rendered at under four pixels, the whole grid squeezed into the
  // top one per cent of the display with a thousand empty pixels underneath —
  // because width was the only binding constraint and nothing used the height.
  // That is not "displayed smaller", and the panel's reason to exist is being
  // able to read an agent's question from a phone.
  // Measured at phone width, which is where the floor actually bites and where
  // somebody actually reads this. page2 is already the passive viewer; shrink
  // it for the measurement and put it back.
  const viewer2Size = page2.viewportSize()
  await page2.setViewportSize({ width: 390, height: 844 })
  await sleep(1500)
  const legibility = await page2.evaluate(() => {
    const screen = document.querySelector('[data-testid="main-terminal"]:not(.hidden) .xterm-screen')
    if (!screen) return null
    let el = screen
    let scale = 1
    while (el && el !== document.body) {
      const t = getComputedStyle(el).transform
      if (t && t !== 'none') { scale = Number(/matrix\(([^,]+)/.exec(t)?.[1] ?? 1); break }
      el = el.parentElement
    }
    const rows = screen.querySelector('.xterm-rows')
    const font = Number(getComputedStyle(rows ?? screen).fontSize.replace('px', ''))
    return { scale: Number(scale.toFixed(3)), font, effective: Number((font * scale).toFixed(2)) }
  })
  if (!legibility) {
    note('FAIL', 'arbitration', 'the passive viewer has no terminal to measure')
  } else if (legibility.effective < 8) {
    note('FAIL', 'arbitration',
      `the passive viewer renders text at ${legibility.effective}px ` +
      `(${legibility.font}px scaled by ${legibility.scale}); below about 8px there are no glyphs left`)
  }

  await page2.screenshot({ path: join(SHOTS, 'viewer2-phone.png') })
  await page2.setViewportSize(viewer2Size)
  await sleep(1000)

  await page2.screenshot({ path: join(SHOTS, 'viewer2-narrow.png') })

  // The converse. A viewer the same size as the owner sees an identical
  // picture, so offering to take the grid would be a permanent button over
  // the terminal that changes nothing when pressed — and invites two windows
  // to trade ownership back and forth.
  const page3 = await ctx.newPage()
  await page3.setViewportSize(page.viewportSize())
  await page3.goto(BASE, { waitUntil: 'networkidle' })
  await sleep(3000)
  if (await page3.locator('[data-testid="take-control"]').isVisible().catch(() => false)) {
    const label = await page3.locator('[data-testid="take-control"]').innerText()
    note('FAIL', 'arbitration',
      `a viewer the same size as the grid owner is still offered "take control" (${label.trim()}); ` +
      'pressing it would change nothing on screen')
  }
  await page3.close()

  await traceBell('two-viewers')

  // A passive viewer resizing its own window must not move the shared grid.
  const gridBefore = await (await authed('/api/state')).json()
  await page2.setViewportSize({ width: 380, height: 600 })
  await sleep(1800)
  const gridAfter = await (await authed('/api/state')).json()
  const before = gridBefore.sessions.map((s) => `${s.id}:${s.cols}x${s.rows}`).join(',')
  const after = gridAfter.sessions.map((s) => `${s.id}:${s.cols}x${s.rows}`).join(',')
  if (before !== after) {
    note('FAIL', 'arbitration',
      `a passive viewer resizing its window moved the shared grid: ${before} -> ${after}`)
  }

  // ── a session switched away from stays mounted, and lets go of the grid ──
  //
  // The most recently viewed main terminals stay mounted, so switching back is
  // a visibility change rather than a replay. Two things were wrong with that
  // when it arrived, both measured against the real binary. A hidden terminal
  // measured its display:none box and published it, and the session it had
  // just left was reflowed to 11x6. And a terminal nobody could see went on
  // holding the grid, so a viewer opening that session long afterwards was
  // passive at a size nobody was using.
  //
  // The server decides the second from `visibility` messages, and the grace
  // period that makes it observable is two minutes, so its rules are pinned in
  // internal/session and internal/ws. What only a browser can say is that the
  // messages are sent, and that a terminal back on screen drives the grid again.
  {
    const visibility = []
    page.on('websocket', (ws) => ws.on('framesent', (f) => {
      if (typeof f.payload !== 'string' || !f.payload.includes('"visibility"')) return
      try { visibility.push(JSON.parse(f.payload)) } catch { /* not a control message */ }
    }))
    // A reload, so that the socket the listener sees is the one the page uses.
    await page.bringToFront()
    await page.reload({ waitUntil: 'networkidle' })
    await sleep(3000)

    const gridOf = async (id) => {
      const s = (await (await authed('/api/state')).json()).sessions.find((x) => x.id === id)
      return s ? `${s.cols}x${s.rows}` : null
    }
    const home = await page.locator('[data-testid="main-terminal"]:visible').first()
      .getAttribute('data-main-session').catch(() => null)
    const away = await page.locator('[data-testid="session-row"]').evaluateAll(
      (rows, skip) => rows.map((r) => r.getAttribute('data-session-id')).find((id) => id && id !== skip) ?? null,
      home,
    )
    if (!home || !away) {
      note('FAIL', 'mounted', `no two sessions to switch between (on screen: ${home}, another: ${away})`)
    } else {
      const left = await gridOf(home)
      await page.locator(`[data-testid="session-row"][data-session-id="${away}"]`).click()
      await sleep(1800)

      const kept = await page.locator(`[data-testid="main-terminal"][data-main-session="${home}"]`).count()
      if (kept !== 1) {
        note('FAIL', 'mounted',
          `the terminal switched away from is not mounted (${kept}); switching back replays the whole buffer`)
      }
      const whileAway = await gridOf(home)
      if (whileAway !== left) {
        note('FAIL', 'mounted',
          `switching away reflowed the session left behind, ${left} -> ${whileAway}: ` +
          'the hidden terminal published the size of a display:none box')
      }
      if (!visibility.some((m) => m.sessionId === home && m.hidden === true)) {
        note('FAIL', 'mounted',
          'switching away sent no visibility message, so the server still counts the hidden ' +
          'terminal as somebody looking and it keeps the grid')
      }

      await page.locator(`[data-testid="session-row"][data-session-id="${home}"]`).click()
      await sleep(2500)
      if (!visibility.some((m) => m.sessionId === home && m.hidden === false)) {
        note('FAIL', 'mounted', 'switching back sent no visibility message')
      }
      // Driving the grid is only visible by moving it. A terminal that came back
      // believing it is passive scales instead, and the grid stays put.
      await page.setViewportSize({ width: VIEWPORT.width - 240, height: VIEWPORT.height - 160 })
      await sleep(1800)
      const resized = await gridOf(home)
      await page.setViewportSize(VIEWPORT)
      await sleep(1800)
      if (resized === left) {
        note('FAIL', 'mounted',
          `back on the session it was driving, resizing the window left the grid at ${left}: ` +
          'the terminal thinks it is a passive viewer of a grid nobody else holds')
      } else if (kept === 1 && whileAway === left) {
        note('PASS', 'mounted',
          `a session switched away from stayed mounted at ${left}, and drove the grid (${resized}) when shown again`)
      }

      // The resize handler's `if (hidden) return`, which the window above no
      // longer needs: its visibility message gives the grid up before the
      // zero-sized box is published, and render-check stayed green with the
      // guard removed. A duplicated tab is different. It carries the same client
      // id in sessionStorage, so the server cannot tell it from the tab that is
      // driving, and its hidden copy of the terminal publishing a display:none
      // size reflows the session in front of the other one.
      const clientId = await page.evaluate(() => sessionStorage.getItem('vibepanel.clientId'))
      const dup = await ctx.newPage()
      await dup.setViewportSize(VIEWPORT)
      await dup.addInitScript((id) => sessionStorage.setItem('vibepanel.clientId', id), clientId)
      await dup.goto(BASE, { waitUntil: 'networkidle' })
      await sleep(2000)
      await dup.locator(`[data-testid="session-row"][data-session-id="${home}"]`).click()
      await sleep(1500)
      const driven = await gridOf(home)
      await dup.locator(`[data-testid="session-row"][data-session-id="${away}"]`).click()
      await sleep(2000)
      const afterDup = await gridOf(home)
      // Back where the original is, before closing. The selection is kept in
      // storage this context shares, so leaving the duplicate on another session
      // made the reload check below come back to that one and report it.
      await dup.locator(`[data-testid="session-row"][data-session-id="${home}"]`).click()
      await sleep(1200)
      await dup.close()
      if (!clientId) {
        note('FAIL', 'mounted', 'no client id in sessionStorage, so the duplicated tab was not a duplicate')
      } else if (afterDup !== driven) {
        note('FAIL', 'mounted',
          `a duplicated tab switching away reflowed the session the original is showing, ${driven} -> ${afterDup}: ` +
          'its hidden terminal published the size of a display:none box under the shared client id')
      }
    }
  }

  // Reuse the focused regression: a passive reveal must not resize xterm or
  // discard a quiet full-screen application's footer.
  await checkStatusline({ browser, ctx, page, base: BASE, mkSession, authed, shots: SHOTS, note })

  // ── reload keeps content ─────────────────────────────────────────────────
  // A background tab is throttled and stops painting, so xterm's DOM renderer
  // has nothing to read. Bring it forward before asserting on what it shows.
  await page.bringToFront()
  await sleep(500)
  const titleBefore = await page.locator('[data-testid="session-title"]').innerText().catch(() => '')
  await page.reload({ waitUntil: 'networkidle' })
  await sleep(3000)
  const titleAfter = await page.locator('[data-testid="session-title"]').innerText().catch(() => '')
  if (titleBefore && titleAfter && titleBefore !== titleAfter) {
    note('FAIL', 'selection',
      `a reload changed the selected session: ${JSON.stringify(titleBefore)} -> ${JSON.stringify(titleAfter)}`)
  }
  const afterReload = await screenText(page)
  if (!afterReload.includes('BROWSER_TYPED_OK')) {
    note('FAIL', 'replay',
      `scrollback did not come back after a reload; terminal shows ${JSON.stringify(
        afterReload.replace(/\s+/g, ' ').trim().slice(0, 200),
      )}`)
  }
  // The replay must not make the fresh terminal re-answer capability queries
  // it finds in the buffer; those answers land at the shell prompt.
  if (/\[\?\d+;\d+c|\[>\d+;\d+;\d+c/.test(afterReload)) {
    note('FAIL', 'replay',
      `terminal responses were injected into the session by the replay: ${JSON.stringify(
        afterReload.replace(/\s+/g, ' ').trim().slice(-120),
      )}`)
  }

  await traceBell('reloaded')

  // ── right panel ──────────────────────────────────────────────────────────
  await page.setViewportSize({ width: 1440, height: 900 })
  await sleep(500)
  const showRight = page.locator('[data-testid="right-show"]')
  const rightPanel = page.locator('[data-testid="right-panel"]')
  // Guarded on the panel, not on the button. `right-show` used to exist only
  // while the panel was hidden, so its visibility answered "is the panel
  // closed" and clicking it was safe. It is a toggle now — always in the
  // header, reporting aria-pressed — which means clicking it while the panel
  // is open closes it, and everything below this line then fails for a reason
  // that has nothing to do with what it is checking.
  if (!(await rightPanel.isVisible().catch(() => false))) {
    await showRight.click().catch(() => {})
    await sleep(600)
  }
  if (!(await rightPanel.isVisible().catch(() => false))) {
    note('FAIL', 'panel', 'the side panel never appeared')
  } else {
    // Every control in the header has to stay reachable. Labelling all four
    // tabs once pushed the collapse button off the edge of a 280px column.
    // The strip draws no words at all now, which takes that risk away.
    for (const id of ['files', 'notes']) {
      await page.locator(`[data-testid="panel-tab-${id}"]`).click()
      await sleep(300)
      const header = await page.locator('[data-testid="panel-header"]').boundingBox()
      const collapse = await page.locator('[data-testid="panel-collapse"]').boundingBox()
      if (!header || !collapse) {
        note('FAIL', 'panel', `header controls missing on the ${id} tab`)
      } else if (collapse.x + collapse.width > header.x + header.width + 1) {
        note('FAIL', 'panel',
          `the collapse button overflows the header on the ${id} tab`)
      }
    }

    // Files
    await selectTab(page, 'files')
    await sleep(900)
    const fileCount = await page.locator('[data-testid="file-entry"]').count()
    if (fileCount === 0) note('FAIL', 'panel/files', 'the file browser listed nothing')

    // The machine, opened out of the dock into its centered dashboard view.
    const openBlock = async (block) => {
      const target = block === 'monitor' ? '[data-testid="monitor-view"]' : `[data-testid="detail-${block}"]`
      if ((await page.locator(target).count()) === 0) {
        await page.locator(`[data-testid="dock-open-${block}"]`).click()
      }
      await sleep(400)
    }
    const closeBlock = async () => {
      await page.keyboard.press('Escape')
      await sleep(400)
    }
    await openBlock('monitor')
    await sleep(3000)
    const monBox = await page.locator('[data-testid="monitor-view"]').boundingBox()
    const monVp = page.viewportSize()
    if (!monBox) {
      note('FAIL', 'panel/monitor', 'clicking monitor did not open the monitor dashboard view')
    } else if (monVp && monVp.width >= 1200 && (monBox.width < 680 || monBox.width >= monVp.width - 8)) {
      note('FAIL', 'panel/monitor',
        `monitor modal width ${Math.round(monBox.width)}px at ${monVp.width}px viewport is neither a centered dashboard nor bounded`)
    }
    const monitorText = await page.locator('[data-testid="system-monitor"]').innerText().catch(() => '')
    for (const want of ['CPU', 'Memory', 'Disk']) {
      if (!monitorText.includes(want)) {
        note('FAIL', 'panel/monitor', `the monitor is missing ${want}: ${JSON.stringify(monitorText)}`)
      }
    }
    if (/\bNaN\b|undefined/.test(monitorText)) {
      note('FAIL', 'panel/monitor', `the monitor rendered a broken value: ${JSON.stringify(monitorText)}`)
    }

    // The figures the payload has always carried and the panel never showed.
    // `diskPath` is the one that changes an answer -- "12% free" means one
    // thing about / and another about the volume a project sits on, and the
    // panel was not saying which it had measured. Load is the other: it is a
    // queue length, it is in every sample, and it was folded into the CPU
    // meter's detail line where it only appeared if the CPU was readable.
    //
    // Both come out of /proc, so both are asserted only where /proc is.
    if (process.platform === 'linux') {
      for (const want of ['Mount', 'Load']) {
        if (!monitorText.includes(want)) {
          note('FAIL', 'panel/monitor',
            `the monitor is missing ${want}: ${JSON.stringify(monitorText.replace(/\s+/g, ' ').trim())}`)
        }
      }
      // Per-session process counts, per row rather than only summed at the
      // foot. A pane at a shell prompt is one process reading zero, which is
      // true and uninteresting, and the row could not say which it was.
      const procCols = await page.locator('[data-testid="session-procs"]').count()
      if (procCols === 0) {
        note('FAIL', 'panel/monitor', 'no session row says how many processes it is measuring')
      }
    }

    // Per-session usage: the machine meters say the box is busy, and this says
    // which session is doing it. End to end against the real /proc rather than
    // a stub, because the part worth checking is the attribution -- a pane pid
    // walked to its whole tree and matched back to a session id -- and a stub
    // asserts nothing about any of that.
    // Case-insensitive: the heading is uppercased in CSS and innerText returns
    // what is rendered, not what the source says.
    if (!/per session/i.test(monitorText)) {
      note('FAIL', 'panel/monitor',
        `the monitor has no per-session section: ${JSON.stringify(monitorText)}`)
    }
    const usageRows = await page.locator('[data-testid="session-usage"]').count()
    if (usageRows === 0) {
      note('FAIL', 'panel/monitor',
        'no session was measured, so the panel cannot answer which one is running away: ' +
        JSON.stringify(monitorText.replace(/\s+/g, ' ').trim()))
    }
    // A detached process is still its session's, and is named by its command
    // line rather than the kernel's fifteen characters. Asked of the session
    // that started a sleep and let its launcher exit; see second-shell.
    if (process.platform === 'linux') {
      const row = page.locator(`[data-testid="session-usage"][data-session="${secondShell.id}"]`)
      if ((await row.count()) === 0) {
        note('FAIL', 'panel/monitor', 'second-shell has no row in the per-session list')
      } else {
        await row.locator('[data-testid="session-usage-toggle"]').click()
        await sleep(800)
        const detached = row.locator('[data-testid="session-top-proc"]').filter({
          has: page.locator('[data-testid="session-top-proc-detached"]'),
        })
        const text = (await detached.first().innerText().catch(() => '')).replace(/\s+/g, ' ')
        if ((await detached.count()) === 0) {
          note('FAIL', 'panel/monitor',
            'a sleep started in second-shell and left behind by its launcher is not counted for it: ' +
            JSON.stringify((await row.innerText().catch(() => '')).replace(/\s+/g, ' ')))
        } else if (!text.includes('sleep 901')) {
          note('FAIL', 'panel/monitor', `the detached process is not named by its command line: ${JSON.stringify(text)}`)
        }
        await row.locator('[data-testid="session-usage-toggle"]').click()
        await sleep(300)
      }
    }

    // A percentage of the whole machine, never top's convention -- the machine
    // meter is an inch above it, and a session reading 310% beside a machine
    // reading 31% invites exactly one wrong conclusion.
    for (const m of monitorText.matchAll(/(\d+(?:\.\d+)?)%/g)) {
      if (Number(m[1]) > 100) {
        note('FAIL', 'panel/monitor', `a meter read ${m[1]}%, which is not a share of anything`)
      }
    }

    // Inspector tabs, pause toggle, and side-drawer companion mode.
    await page.locator('[data-testid="monitor-tab-projects"]').click()
    await sleep(300)
    if (usageRows > 0 && (await page.locator('[data-testid="monitor-projects-list"]').count()) === 0) {
      note('FAIL', 'panel/monitor', 'switching to By project did not render the project ranking list')
    }
    await page.locator('[data-testid="monitor-tab-sessions"]').click()
    await sleep(300)

    await page.locator('[data-testid="monitor-pause"]').click()
    await sleep(150)
    if ((await page.locator('[data-testid="monitor-pause"]').getAttribute('aria-pressed')) !== 'true') {
      note('FAIL', 'panel/monitor', 'pause button did not enter paused state')
    }
    await page.locator('[data-testid="monitor-pause"]').click()
    await sleep(150)

    if ((await page.locator('[data-testid="monitor-dock-toggle"]').isVisible().catch(() => false))) {
      await page.locator('[data-testid="monitor-dock-toggle"]').click()
      await sleep(300)
      const drawerBox = await page.locator('[data-testid="monitor-view"][data-size="drawer"]').boundingBox()
      if (!drawerBox || drawerBox.width > 480) {
        note('FAIL', 'panel/monitor', `side-drawer mode did not dock cleanly: ${JSON.stringify(drawerBox)}`)
      }
      await page.locator('[data-testid="monitor-dock-toggle"]').click()
      await sleep(300)
    }

    // No /proc is not the same as every session idle. A list of zeroes is a
    // measurement nobody made -- the same mistake the machine meters below
    // already have a check for.
    let usageRouteHits = 0
    await page.route('**/api/usage', async (route) => {
      usageRouteHits++
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ readable: false, cores: 8, sessions: {} }),
      })
    })
    await closeBlock()
    await openBlock('monitor')
    await sleep(3000)
    const noProc = await page.locator('[data-testid="system-monitor"]').innerText().catch(() => '')
    if (usageRouteHits === 0) {
      note('FAIL', 'panel/monitor', 'the fake /api/usage was never requested')
    } else if (!/No \/proc/.test(noProc)) {
      note('FAIL', 'panel/monitor',
        'a machine with no /proc gets no per-session explanation, just an empty list: ' +
        JSON.stringify(noProc.replace(/\s+/g, ' ').trim()))
    }
    if (await page.locator('[data-testid="session-usage"]').count() > 0) {
      note('FAIL', 'panel/monitor', 'sessions were drawn from a payload that says it measured nothing')
    }
    await page.unroute('**/api/usage')

    // A machine the panel cannot measure must not be described as an idle one.
    //
    // readMem returns zeroes when /proc/meminfo cannot be opened — every
    // darwin build, and any container that masks /proc — and the disk read
    // does the same when statfs fails. That rendered "Memory 0% · 0 B of 0 B"
    // and "Disk 0% · 0 B free": a measurement nobody made, claiming nothing is
    // in use. The CPU meter beside it already knew better.
    //
    // Served rather than provoked: this machine has a readable /proc, so the
    // only honest way to see that payload is to send it.
    let systemRouteHits = 0
    // Empty rather than absent: the assertions below match on "0%" across the
    // whole panel, and a real per-session row reading 0.0% would trip them
    // while saying nothing about the machine meters under test.
    await page.route('**/api/usage', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ readable: true, cores: 8, sessions: {} }),
      })
    })
    await page.route('**/api/system', async (route) => {
      systemRouteHits++
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          at: Date.now(), cpuPercent: null, cpuReadable: false, cores: 8,
          load1: 1.2, load5: 0.9, load15: 0.7,
          memTotal: 0, memAvailable: 0, swapTotal: 0, swapFree: 0,
          diskTotal: 0, diskFree: 0, uptime: 0,
        }),
      })
    })
    await closeBlock()
    await openBlock('monitor')
    await sleep(3500)
    const unmeasured = await page.locator('[data-testid="system-monitor"]').innerText().catch(() => '')
    if (systemRouteHits === 0) {
      note('FAIL', 'panel/monitor',
        'the fake /api/system was never requested, so every assertion below it is about the ' +
        'real machine rather than the payload under test')
    }
    if (/0 B of 0 B|\b0%/.test(unmeasured)) {
      note('FAIL', 'panel/monitor',
        `the monitor reports a machine it cannot measure as an idle one: ` +
        `${JSON.stringify(unmeasured.replace(/\s+/g, ' ').trim())}`)
    }
    if (/\bup 0m\b/.test(unmeasured)) {
      note('FAIL', 'panel/monitor',
        `an unread /proc/uptime is shown as "up 0m", which reads as a machine that just ` +
        `booted: ${JSON.stringify(unmeasured.replace(/\s+/g, ' ').trim())}`)
    }
    if (/sampling…/.test(unmeasured)) {
      note('FAIL', 'panel/monitor',
        `the CPU meter promises a sample on a machine that has no counters to sample; ` +
        `"sampling…" renews itself every two seconds forever: ` +
        `${JSON.stringify(unmeasured.replace(/\s+/g, ' ').trim())}`)
    }
    if (!unmeasured.includes('—')) {
      note('FAIL', 'panel/monitor',
        `an unreadable meter should read "—" like the CPU one does before its first ` +
        `sample: ${JSON.stringify(unmeasured.replace(/\s+/g, ' ').trim())}`)
    }
    await page.unroute('**/api/system')
    await page.unroute('**/api/usage')
    await closeBlock()

    // The six figures, and the fact that they are six ranks rather than six
    // cards. 「几个数字 有布局 … 好看一点」 — the layout is the request, so
    // this measures it: the hero has to be visibly larger than the pair, and
    // the pair has to be the same size as each other.
    await selectTab(page, 'files')
    await sleep(2500)
    const block = page.locator('[data-testid="token-block"]')
    if ((await block.count()) !== 1) {
      note('FAIL', 'panel/spend', 'the token block is not in the dock')
    } else {
      const ranks = await block.evaluate((el) =>
        [...el.querySelectorAll('[data-testid="spend-figure"]')].map((v) => ({
          label: v.getAttribute('data-rank'),
          size: parseFloat(getComputedStyle(v).fontSize),
        })))
      if (ranks.length < 3) {
        note('FAIL', 'panel/spend', `only ${ranks.length} figures in the block`)
      } else {
        const [hero, ...pair] = ranks
        if (!(hero.size > pair[0].size)) {
          note('FAIL', 'panel/spend',
            `today is not the largest figure: ${JSON.stringify(ranks)}`)
        }
        if (pair.length >= 2 && pair[0].size !== pair[1].size) {
          note('FAIL', 'panel/spend',
            `the two context figures are different sizes: ${JSON.stringify(ranks)}`)
        }
        // Three ranks and no more. Four sizes in a block this small is the
        // "nine font sizes" complaint the scale exists for, one layer up.
        const sizes = new Set(ranks.map((r) => r.size))
        if (sizes.size > 2) {
          note('FAIL', 'panel/spend',
            `${sizes.size} figure sizes in one block: ${JSON.stringify(ranks)}`)
        }
      }
      const footer = await page.locator('[data-testid="token-block-footer"]').innerText()
        .catch(() => '')
      // 时间 and 字数, as qualifiers rather than as two more cards: what was
      // produced, over what period, as of when.
      if (!footer.trim()) {
        note('FAIL', 'panel/spend', 'the block does not say what period it covers')
      }
      // Printed rather than asserted, and that is the honest outcome.
      //
      // The rule is that a reading is dated only once it is behind: inside
      // usage.MinInterval the panel calls it current, so saying "11 seconds
      // ago" is the panel narrating its own scan rather than describing the
      // figures -- the reported `输出 51.5M · 近 30 天 · 11秒钟前读的`.
      //
      // But `scannedAt` is 0 here. The pass that sets it does not finish inside
      // this check's lifetime, so the gate and no gate render identically and
      // no assertion could tell them apart. One was written, the guard it was
      // written for was removed, and nothing went red -- which is the only way
      // to find out that a check is decorative. The logic is covered by
      // ago.test.ts instead; making this bite needs a stale reading, and that
      // means a clock this check does not control.
      note('PASS', 'panel/spend', `footer: ${JSON.stringify(footer)}`)
      // And nothing that implies the panel counted characters or money.
      const blockText = await block.innerText()
      for (const lie of ['$', '¥', '€']) {
        if (blockText.includes(lie)) {
          note('FAIL', 'panel/spend',
            `the block shows ${lie}; pricing is per model and per tier and the panel ` +
            `does not know it: ${JSON.stringify(blockText)}`)
        }
      }
    }

    // The block's header opens the full view directly -- there is no side-panel
    // detail for tokens any more -- and the view lays out as cards that fit
    // the dialog.
    await page.locator('[data-testid="dock-open-tokens"]').click()
    await sleep(800)
    if ((await page.locator('[data-testid="detail-tokens"]').count()) !== 0) {
      note('FAIL', 'tokens/view', 'the dock header opened a side-panel detail, not the full view')
    }
    const view = page.locator('[data-testid="token-view"]')
    if ((await view.count()) !== 1) {
      note('FAIL', 'tokens/view', 'the dock header did not open the full view')
    } else {
      // The view opens scoped to the selected session's project, which this
      // check's transcript is not in; the whole panel is what is measured.
      await page.locator('[data-testid="token-filter-project"]').selectOption('')
      // A pass may not have finished; ask for one rather than measuring
      // "still counting".
      await page.locator('[data-testid="token-view-refresh"]').click()
      let stats = 0
      for (let i = 0; i < 60 && stats < 2; i++) {
        await sleep(500)
        stats = await page.locator('[data-testid="spend-stat-total"], [data-testid="spend-stat-output"]').count()
      }
      const total = await page.locator('[data-testid="spend-stat-total"]').count()
      const output = await page.locator('[data-testid="spend-stat-output"]').count()
      if (total !== 1 || output !== 1) {
        note('FAIL', 'tokens/view', `expected the total and output cards, saw ${total} and ${output}`)
      } else {
        const bars = await page.locator('[data-testid="spend-trend-bars"] > [role="img"]').count()
        if (bars < 7) note('FAIL', 'tokens/view', `the trend drew ${bars} days`)
        const readout = page.locator('[data-testid="spend-trend-readout"]')
        const before = await readout.innerText()
        await page.locator('[data-testid="spend-metric-output"]').click()
        await sleep(300)
        const pressed = await page.locator('[data-testid="spend-metric-output"]').getAttribute('aria-pressed')
        const after = await readout.innerText()
        if (pressed !== 'true') note('FAIL', 'tokens/view', 'the output toggle did not take')
        if (after === before) {
          note('FAIL', 'tokens/view', `switching to output left the readout at ${JSON.stringify(after)}`)
        }
        await page.locator('[data-testid="spend-metric-total"]').click()
        // One line per range button: 「365\n天」 wrapped in the old toolbar.
        for (const n of [7, 30, 90, 365]) {
          const box = await page.locator(`[data-testid="token-range-${n}"]`).boundingBox()
          if (box && box.height > 34) {
            note('FAIL', 'tokens/view', `the ${n}-day range button wraps (${Math.round(box.height)}px tall)`)
          }
        }
        await probeContrast('tokens-view')
        const overflow = await view.evaluate((el) => el.scrollWidth - el.clientWidth)
        if (overflow > 1) note('FAIL', 'tokens/view', `the view scrolls sideways by ${overflow}px`)
        note('PASS', 'tokens/view', `cards, ${bars} days of trend, toggle ${before} -> ${after}`)
      }
      await page.keyboard.press('Escape')
      await sleep(400)
      if ((await view.count()) !== 0) note('FAIL', 'tokens/view', 'Escape did not close the view')
    }

    // The cache-read switch, through the settings page as a person reaches
    // it: off, the total says it leaves cache reads out and the breakdown
    // says, in words, that they are not in it. Then back on through the API,
    // so nothing later in this run measures the other total.
    await page.locator('[data-testid="settings-open"]').click()
    await sleep(500)
    await page.locator('[data-testid="settings-group-panel"]').click().catch(() => {})
    await sleep(300)
    const cacheSwitch = page.locator('[data-testid="token-count-cache-reads"]')
    if (!(await cacheSwitch.isVisible().catch(() => false))) {
      note('FAIL', 'tokens/cache', 'the panel settings have no cache-read switch')
      await page.keyboard.press('Escape')
      await sleep(400)
    } else {
      if (!(await cacheSwitch.isChecked())) {
        note('FAIL', 'tokens/cache', 'cache reads are not counted by default')
      }
      await cacheSwitch.uncheck()
      await sleep(400)
      const stored = await (await authed('/api/token-usage/settings')).json()
      if (stored.countCacheReads !== false) {
        note('FAIL', 'tokens/cache', `unticking the switch stored ${JSON.stringify(stored)}`)
      }
      await page.keyboard.press('Escape')
      await sleep(400)
      await page.locator('[data-testid="dock-open-tokens"]').click()
      await page.locator('[data-testid="token-filter-project"]').selectOption('').catch(() => {})
      let label = ''
      for (let i = 0; i < 40 && !/缓存|cache/i.test(label); i++) {
        await sleep(250)
        label = await page.locator('[data-testid="spend-stat-total"]').innerText().catch(() => '')
      }
      if (!/缓存|cache/i.test(label)) {
        note('FAIL', 'tokens/cache', `with cache reads off the total card reads ${JSON.stringify(label)}`)
      }
      if ((await page.locator('[data-testid="spend-mix-uncounted"]').count()) !== 1) {
        note('FAIL', 'tokens/cache', 'with cache reads off the breakdown does not say they are left out')
      }
      await page.screenshot({ path: join(SHOTS, 'tokens-no-cache.png') })
      await authed('/api/token-usage/settings', {
        method: 'PUT', body: JSON.stringify({ countCacheReads: true }),
      })
      await page.keyboard.press('Escape')
      await sleep(400)
      note('PASS', 'tokens/cache', `off: ${JSON.stringify(label.split('\n')[0])}`)
    }

    // A panel you resized and then closed has to come back the size you left
    // it, and the size and the closed-ness have to be two stored things.
    //
    // They were one: zero width meant collapsed, so closing the panel wrote 0
    // over the only record of the width, and reopening fell back to the
    // built-in default. Drag the notes panel out to read something, glance at
    // the terminal, open it again, and it is narrow — every time. The comment
    // above the state said the opposite of what the encoding allowed.
    const panelWidth = async () => {
      const box = await rightPanel.boundingBox().catch(() => null)
      return box ? Math.round(box.width) : 0
    }
    const startWidth = await panelWidth()
    const divider = page.locator('[data-testid="panel-resize"]')
    const grip = await divider.boundingBox()
    if (!grip) {
      note('FAIL', 'panel', 'the resize divider is not there to drag')
    } else {
      await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
      await page.mouse.down()
      await page.mouse.move(grip.x - 140, grip.y + grip.height / 2, { steps: 8 })
      await page.mouse.up()
      await sleep(700)
      const chosen = await panelWidth()
      if (chosen <= startWidth + 40) {
        note('WARN', 'panel', `dragging the divider moved the panel from ${startWidth} to ${chosen}; ` +
          'the restore check below cannot tell a remembered width from the default')
      } else {
        await page.locator('[data-testid="panel-collapse"]').click()
        await sleep(700)
        await page.locator('[data-testid="right-show"]').click()
        await sleep(900)
        const reopened = await panelWidth()
        if (Math.abs(reopened - chosen) > 4) {
          note('FAIL', 'panel',
            `a panel dragged to ${chosen}px reopened at ${reopened}px; closing it threw the width away`)
        }
      }
    }

    // Notes: typing must reach the server without a save button, and the
    // status has to say so — "did that save?" is otherwise unanswerable.
    await selectTab(page, 'notes')
    await sleep(700)
    await page.locator('[data-testid="notes"] textarea').fill('remember: NOTE_PERSIST_OK')
    let savedOk = false
    for (let i = 0; i < 25; i++) {
      const st = await page.locator('[data-testid="notes-status"]').getAttribute('data-status')
      if (st === 'saved') { savedOk = true; break }
      await sleep(400)
    }
    if (!savedOk) note('FAIL', 'panel/notes', 'the note never reported itself saved')

    // The same note, but leaving the panel before the debounce has elapsed.
    //
    // The check above waits for 'saved' before doing anything else, so it only
    // ever exercised the patient case. The impatient one lost the text: the
    // panel renders one tab at a time, so clicking Files unmounted Notes, and
    // the unmount cancelled the pending save. Typing and immediately switching
    // tab — one click, entirely ordinary — silently discarded up to 800ms of
    // it. Same for switching project, and for closing the page.
    //
    // Asserted against the server rather than the textarea: the question is
    // whether the write actually landed, and a remounted panel showing the old
    // text would answer a different one.
    await page.locator('[data-testid="notes"] textarea')
      .fill('remember: NOTE_PERSIST_OK\nNOTE_FLUSH_OK')
    await selectTab(page, 'files')
    let flushed = ''
    for (let i = 0; i < 20; i++) {
      await sleep(300)
      const n = await (await authed(`/api/projects/${proj.id}/notes`)).json().catch(() => ({}))
      flushed = n.content ?? ''
      if (flushed.includes('NOTE_FLUSH_OK')) break
    }
    if (!flushed.includes('NOTE_FLUSH_OK')) {
      // Report what the panel thought was happening, not only what the server
      // ended up with. This failed once, intermittently, and the message said
      // nothing about why — which is the difference between a bug and a
      // rumour.
      const status = await page.locator('[data-testid="notes-status"]').getAttribute('data-status')
        .catch(() => '?')
      const complaint = consoleWarnings.filter((w) => w.includes('note could not be saved')).slice(-1)
      note('FAIL', 'panel/notes',
        `leaving the tab mid-edit threw the edit away; the server still has ` +
        `${JSON.stringify(flushed)}, the panel last reported status ${JSON.stringify(status)}` +
        (complaint.length ? `, and it said: ${JSON.stringify(complaint[0])}` : ', and it said nothing'))
    }
    await selectTab(page, 'notes')
    await sleep(600)

    // The other way out: closing the page. That save has to go out with
    // keepalive, because a browser cancels an ordinary fetch from a document
    // that is going away — so this half of the fix is a different mechanism
    // from the one above and fails on its own. Done on a throwaway page, so
    // the check cannot disturb the rest of the run.
    const leaving = await ctx.newPage()
    await leaving.setViewportSize({ width: 1440, height: 900 })
    await leaving.goto(BASE, { waitUntil: 'networkidle' })
    await sleep(2000)
    // On the panel, not on the button — see the guard at the top of this
    // section. `right-show` is a toggle, so asking whether it is visible
    // answers "am I on a wide screen", and clicking it here would close the
    // panel this page was opened to type into.
    if (!(await leaving.locator('[data-testid="right-panel"]').isVisible().catch(() => false))) {
      await leaving.locator('[data-testid="right-show"]').click().catch(() => {})
      await sleep(600)
    }
    await selectTab(leaving, 'notes')
    await sleep(900)
    await leaving.locator('[data-testid="notes"] textarea')
      .fill('remember: NOTE_PERSIST_OK\nNOTE_FLUSH_OK\nNOTE_CLOSE_OK')
    await leaving.close({ runBeforeUnload: true })
    let onClose = ''
    for (let i = 0; i < 20; i++) {
      await sleep(300)
      const n = await (await authed(`/api/projects/${proj.id}/notes`)).json().catch(() => ({}))
      onClose = n.content ?? ''
      if (onClose.includes('NOTE_CLOSE_OK')) break
    }
    if (!onClose.includes('NOTE_CLOSE_OK')) {
      note('FAIL', 'panel/notes',
        `closing the page threw away the edit; the server has ${JSON.stringify(onClose)}`)
    }
    // Let the still-open viewer adopt the new revision before anything else
    // touches the note, so a later save is not refused as a conflict.
    await sleep(1500)

    // The checklist is gone from the panel entirely — 「也不要留下 todo」 — and
    // "gone" has to mean gone rather than hidden. The routes are still there
    // for the wall boards and for an API client; nothing in the panel offers
    // them, and this is what says so.
    await selectTab(page, 'notes')
    await sleep(700)
    for (const id of ['todos', 'todo-input', 'todo-item', 'panel-tab-todos']) {
      if ((await page.locator(`[data-testid="${id}"]`).count()) > 0) {
        note('FAIL', 'panel/notes', `the checklist is still in the panel: [${id}] is on screen`)
      }
    }

    // The notes tab's second scope: press it while it is already on, and it
    // swaps to the note that belongs to no project.
    //
    // Worth its own block because selectTab() above deliberately never
    // presses an active tab, so nothing else here reaches this at all.
    await selectTab(page, 'notes')
    await sleep(500)
    const projectText = await page.locator('[data-testid="notes"] textarea').inputValue()
    await page.locator('[data-testid="panel-tab-notes"]').click()
    await sleep(800)
    await page.locator('[data-testid="notes"] textarea').fill('GLOBAL_NOTE_OK')
    let globalSaved = ''
    for (let i = 0; i < 20; i++) {
      await sleep(300)
      const n = await (await authed('/api/notes')).json().catch(() => ({}))
      globalSaved = n.content ?? ''
      if (globalSaved.includes('GLOBAL_NOTE_OK')) break
    }
    if (!globalSaved.includes('GLOBAL_NOTE_OK')) {
      note('FAIL', 'panel/notes', `the global note did not save; /api/notes has ${JSON.stringify(globalSaved)}`)
    }
    // And the project's note is untouched by it, which is the whole point of
    // there being two.
    const stillThere = await (await authed(`/api/projects/${proj.id}/notes`)).json()
    if (stillThere.content.includes('GLOBAL_NOTE_OK')) {
      note('FAIL', 'panel/notes', 'writing the global note wrote into the project note')
    }
    // Press again: back to the project's, with its text.
    await page.locator('[data-testid="panel-tab-notes"]').click()
    await sleep(800)
    const backTo = await page.locator('[data-testid="notes"] textarea').inputValue()
    if (backTo !== projectText) {
      note('FAIL', 'panel/notes',
        `pressing the tab again did not come back to the project note: ${JSON.stringify(backTo)}`)
    }

    // Two tabs, and the same dock under both. Whichever one you are on, the two
    // things you glance at are in the same place at the same size.
    for (const [tab, top] of [['notes', 'notes'], ['files', 'file-tree']]) {
      await selectTab(page, tab)
      await sleep(900)
      const divider = page.locator(`[data-testid="stack-${tab}-divider"]`)
      if ((await divider.count()) !== 1) {
        note('FAIL', 'panel', `the ${tab} tab is not two panels with a divider`)
        continue
      }
      const topBox = await page.locator(`[data-testid="${top}"]`).boundingBox().catch(() => null)
      const dockBox = await page.locator('[data-testid="panel-dock"]').boundingBox()
        .catch(() => null)
      if (!topBox || !dockBox) {
        note('FAIL', 'panel',
          `the ${tab} tab is missing a half: top=${!!topBox} dock=${!!dockBox}`)
      } else if (dockBox.y <= topBox.y) {
        note('FAIL', 'panel', `the ${tab} tab draws the dock above its own content`)
      }
      for (const b of ['tokens', 'monitor']) {
        if ((await page.locator(`[data-testid="dock-${b}"]`).count()) !== 1) {
          note('FAIL', 'panel', `the ${b} block is not in the dock on the ${tab} tab`)
        }
      }
      // And the divider drags. It is the gesture the whole restructure rests
      // on -- 「可以上下拖动」.
      const before = await page.locator(`[data-testid="stack-${tab}-top"]`).boundingBox()
      const grip = await divider.boundingBox()
      await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
      await page.mouse.down()
      await page.mouse.move(grip.x + grip.width / 2, grip.y - 120, { steps: 10 })
      await sleep(200)
      await page.mouse.up()
      await sleep(400)
      const after = await page.locator(`[data-testid="stack-${tab}-top"]`).boundingBox()
      if (!(before.height - after.height > 60)) {
        note('FAIL', 'panel',
          `the ${tab} divider does not drag (${Math.round(before.height)} -> ${Math.round(after.height)})`)
      }
    }

    // The repository, as a line above the file list rather than as a panel or
    // a tab. The check runs in this repository, so there is one to find.
    await selectTab(page, 'files')
    await sleep(1200)
    const repoLine = page.locator('[data-testid="repo-line"]')
    if ((await repoLine.count()) !== 1) {
      note('FAIL', 'panel/repo', 'the file tree has no repository line above it')
    } else {
      const lineBox = await repoLine.boundingBox()
      const entry = await page.locator('[data-testid="file-entry"]').first().boundingBox()
        .catch(() => null)
      if (entry && lineBox.y >= entry.y) {
        note('FAIL', 'panel/repo', 'the repository line is below the listing it describes')
      }
      // And it opens the whole panel, same gesture as the dock's two blocks.
      await repoLine.click()
      await sleep(600)
      if ((await page.locator('[data-testid="detail-repo"]').count()) !== 1) {
        note('FAIL', 'panel/repo', 'pressing the repository line opens nothing')
      }
      if ((await page.locator('[data-testid="git-panel"]').count()) !== 1) {
        note('FAIL', 'panel/repo', 'the opened repository shows no repository panel')
      }
      await page.keyboard.press('Escape')
      await sleep(500)
      if ((await page.locator('[data-testid="detail-repo"]').count()) !== 0) {
        note('FAIL', 'panel/repo', 'Escape did not close the repository panel')
      }
    }

    // The project's name and its repository, at the foot of the sidebar.
    // 「面板左下角等等地方 都加上GitHub链接和项目名」.
    const mark = page.locator('[data-testid="sidebar-project"]')
    if ((await mark.count()) !== 1) {
      note('FAIL', 'panel/project', 'the sidebar does not say which project you are in')
    } else {
      const link = page.locator('[data-testid="sidebar-project-link"]')
      if ((await link.count()) === 1) {
        const href = await link.getAttribute('href')
        if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(href ?? '')) {
          note('FAIL', 'panel/project',
            `the repository link is not a github.com project URL: ${JSON.stringify(href)}`)
        }
      }

      // ...and it says the same thing whatever is selected.
      //
      // This slot was the *current* project and its remote, so it changed with
      // the selection and carried a link only for projects that happen to be
      // GitHub checkouts -- six of eleven on the machine it was reported from
      // had no origin at all. 「左下角应当始终显示vibepanel的项目信息」: the
      // corner is the panel's own attribution. Which project you are in is
      // already answered by the heading the session sits under and by the
      // header above the terminal; this was the third answer and the only one
      // that could come back empty.
      //
      // Still checked across projects, because the failure being replaced was
      // the opposite one: a value that is meant to be constant has to be shown
      // to be constant somewhere it previously was not.
      const rows = page.locator('[data-testid="session-row"]')
      const n = Math.min(await rows.count(), 5)
      const seen = []
      for (let i = 0; i < n; i++) {
        await rows.nth(i).click()
        await sleep(700)
        seen.push(((await mark.textContent().catch(() => '')) ?? '').trim())
      }
      const other = page.locator('[data-testid="session-row"]', { hasText: 'second-shell' }).first()
      if (await other.isVisible().catch(() => false)) {
        await other.click()
        await sleep(900)
        seen.push(((await mark.textContent().catch(() => '')) ?? '').trim())
      } else {
        note('FAIL', 'panel/project', 'no session in the second project, so nothing crossed a project')
      }
      // Put the selection back where it was found.
      //
      // Everything below this point runs against whatever session is selected,
      // and the loop above ends on one in the *second* project -- so the
      // bottom-terminal check saw an empty strip and the notes check an empty
      // note, and both reported it as the panel's fault. A check that leaves
      // the app in a different state than it found it is a check that breaks
      // the next one.
      await page.locator('[data-testid="session-row"]', { hasText: 'scratchpad' }).first().click()
      await sleep(900)

      const distinct = [...new Set(seen)]
      if (distinct.length !== 1 || !distinct[0].includes('vibepanel')) {
        note('FAIL', 'panel/project',
          `the corner does not always say vibepanel: ${JSON.stringify(distinct)}`)
      } else {
        note('PASS', 'panel/project',
          `the corner says ${JSON.stringify(distinct[0])} for every session, across projects`)
      }
    }

    await selectTab(page, 'notes')
    await sleep(700)

    // The note must survive a reload; it is the panel's only durable prose.
    await page.reload({ waitUntil: 'networkidle' })
    await sleep(2500)
    const kept = await page.locator('[data-testid="notes"] textarea').inputValue().catch(() => '')
    if (!kept.includes('NOTE_PERSIST_OK')) {
      note('FAIL', 'panel/notes', `the note did not survive a reload: ${JSON.stringify(kept)}`)
    }
    await page.screenshot({ path: join(SHOTS, 'right-panel.png') })
  }

  await traceBell('right-panel')

  // ── bottom terminals ─────────────────────────────────────────────────────
  // They belong to the session above them and follow it. A terminal opened
  // while working on one thing must not still be sitting there, pointing at
  // the wrong directory, after switching to another.
  const showBottom = page.locator('[data-testid="bottom-show"]')
  if (await showBottom.isVisible().catch(() => false)) {
    await showBottom.click()
    await sleep(600)
  }
  const bottom = page.locator('[data-testid="bottom-terminals"]')
  if (!(await bottom.isVisible().catch(() => false))) {
    note('FAIL', 'bottom', 'the bottom terminal panel never appeared')
  } else {
    await page.locator('[data-testid="bottom-new"]').click()
    let gotTab = false
    for (let i = 0; i < 30; i++) {
      if ((await page.locator('[data-testid="bottom-tab"]').count()) > 0) { gotTab = true; break }
      await sleep(400)
    }
    if (!gotTab) {
      note('FAIL', 'bottom', 'creating a bottom terminal produced no tab')
    } else {
      // It must be a working terminal, not just a tab.
      const bottomScreen = bottom.locator('.xterm-screen')
      await bottomScreen.click()

      await page.keyboard.type('echo BOTTOM_TERMINAL_OK')
      await page.keyboard.press('Enter')

      // Read this terminal by name, not "whichever has focus".
      //
      // Asking for the focused one made this the flakiest assertion in the
      // file -- red on roughly one run in three. `vibepanelScreen` used to
      // fall back to the first terminal in the map when focus was on none of
      // them, and with a main terminal above and a scratch one below, the
      // frame where focus is between the two answered about the wrong screen.
      // The fallback is gone now, but naming the terminal is what makes this
      // check independent of focus at all: what it is asserting is that a
      // bottom terminal works, not where the caret happens to be.
      //
      // Through the buffer, not the DOM: `.xterm-rows` is empty under the GPU
      // renderer however full the terminal is.
      const bottomID = await page.locator('[data-testid="bottom-tab"]').first()
        .getAttribute('data-session-id')
      if (!bottomID) {
        note('FAIL', 'bottom', 'a bottom tab carries no session id, so its screen cannot be read')
      }
      // Rows joined before matching, because a terminal wraps.
      //
      // Two occurrences are wanted -- the shell's echo of the line, then the
      // command's output -- and the buffer is a grid, so a line longer than the
      // pane is two rows with the marker split across them:
      //
      //     …/agent-adc49cc79424c01b2/web$ echo BO
      //     TTOM_TERMINAL_OK
      //     BOTTOM_TERMINAL_OK
      //
      // One match instead of two, and a check that reported "produced no
      // output" about a terminal that had echoed perfectly. Whether it wrapped
      // depended on how long the *prompt* was, which is how deep the checkout
      // is on whoever's disk -- so this passed in a clone at the top of a home
      // directory and failed in a worktree, for two months, looking like a
      // race. Joining the rows is what the terminal is showing anyway: the
      // wrap is a rendering artefact of the pane's width, not something in the
      // output.
      let echoed = false
      for (let i = 0; i < 40; i++) {
        const txt = (await screenText(page, undefined, { id: bottomID })).replace(/\n/g, '')
        if ((txt.match(/BOTTOM_TERMINAL_OK/g) ?? []).length >= 2) { echoed = true; break }
        await sleep(300)
      }
      if (!echoed) note('FAIL', 'bottom', 'typing into a bottom terminal produced no output')

      // A second terminal, to check the tabs are told apart. They all live in
      // the same directory as the session above them, so a naming rule based
      // on the directory would produce a row of identical tabs.
      await page.locator('[data-testid="bottom-new"]').click()
      await sleep(2500)
      const labels = await page.$$eval('[data-testid="bottom-tab"]', (els) =>
        els.map((el) => el.textContent?.trim() ?? ''),
      )
      if (labels.length < 2) {
        note('WARN', 'bottom', `expected two terminal tabs, saw ${JSON.stringify(labels)}`)
      } else if (new Set(labels).size !== labels.length) {
        note('FAIL', 'bottom', `terminal tabs are indistinguishable: ${JSON.stringify(labels)}`)
      }

      // Tabs must not move when a terminal prints.
      //
      // The strip is a filter over the session list, which is ordered by
      // urgency and recent output — right for the sidebar, wrong for tabs. A
      // terminal that printed jumped to the front, and since the automatic
      // label is positional the tab was renamed as well as moved: the one you
      // had been using was neither where you left it nor called what you had
      // been calling it.
      // By id, not by label. The automatic label is positional — "term 1" is
      // whatever is first — so a reorder leaves the names exactly where they
      // were and swaps the terminals underneath them. Comparing the text
      // cannot see that, which is worse than not checking: the damage is that
      // the tab called "term 2" is now a different terminal.
      const tabIds = () =>
        page.$$eval('[data-testid="bottom-tab"]', (els) =>
          els.map((el) => el.getAttribute('data-session-id') ?? ''),
        )
      const orderBefore = await tabIds()
      // The last tab, deliberately. Printing in the first one cannot move it
      // when the order is by recency — it is already first — so this passed
      // against the unsorted version and proved nothing.
      await page.locator('[data-testid="bottom-tab"]').last().click()
      await sleep(500)
      await bottom.locator('.xterm-screen').last().click()
      await page.keyboard.type('echo SHUFFLE')
      await page.keyboard.press('Enter')
      await sleep(1500)
      // Reload rather than poking the API to force a fresh list.
      //
      // Output alone does not push a new session list — the browser keeps the
      // order it was last sent, so the shuffle appears the next time anything
      // changes state, which is exactly when the user is least expecting the
      // tabs to move. The first version of this forced that by patching a
      // session's state, and the session it happened to pick was the one a
      // later check needed left alone: it turned the bell session to done and
      // broke a check three sections away. A reload asks for the same fresh
      // list and changes nothing.
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.waitForSelector('[data-testid="bottom-tab"]', { timeout: 20000 }).catch(() => {})
      await sleep(2500)
      const orderAfter = await tabIds()
      if (JSON.stringify(orderBefore) !== JSON.stringify(orderAfter)) {
        note('FAIL', 'bottom',
          `printing in a terminal reordered the tabs: ${JSON.stringify(orderBefore)} became ` +
          `${JSON.stringify(orderAfter)}`)
      }

      // A bottom terminal whose process is gone has to say so on its tab.
      //
      // The strip showed a name and a close button and nothing else, so a build
      // that died down there looked exactly like a build still running — and
      // the bottom strip is where builds and tests live, which makes "did it
      // finish" the only question anybody asks of it.
      const lastTab = page.locator('[data-testid="bottom-tab"]').last()
      await lastTab.click()
      await sleep(600)
      await bottom.locator('.xterm-screen').last().click()
      await page.keyboard.type('exit')
      await page.keyboard.press('Enter')
      let marked = false
      for (let i = 0; i < 40; i++) {
        const labelled = await lastTab.locator('svg[role="img"]').count().catch(() => 0)
        if (labelled > 0) { marked = true; break }
        await sleep(400)
      }
      if (!marked) {
        const st = await (await authed('/api/state')).json()
        const kids = (st.sessions ?? [])
          .filter((x) => x.scratch)
          .map((x) => ({ title: x.title, exited: x.exited, status: x.exitStatus, state: x.state }))
        const html = await lastTab.innerHTML().catch(() => '?')
        note('FAIL', 'bottom',
          'a bottom terminal whose shell exited shows nothing on its tab; it is indistinguishable ' +
          `from one still running. The API says ${JSON.stringify(kids)} and the tab is ` +
          `${JSON.stringify(html.slice(0, 200))}`)
      }

      // Switching the main session must NOT swap the strip.
      //
      // 「下方term跟随项目走吧 别跟随session走」. This asserted the opposite for
      // as long as it existed, and it was the behaviour rather than the check
      // that was wrong: the strip holds a build and a `git log` for the
      // repository, and moving between two agents in one project replaced the
      // whole set. htop and the shell are in the same project.
      const before = await page.locator('[data-testid="bottom-tab"]').count()
      const otherRow = page.locator('[data-testid="session-row"]', { hasText: 'htop' }).first()
      if (before > 0 && (await otherRow.isVisible().catch(() => false))) {
        await otherRow.click()
        await sleep(1500)
        const after = await page.locator('[data-testid="bottom-tab"]').count()
        if (after !== before) {
          note('FAIL', 'bottom',
            `switching to another session in the same project changed the strip from ` +
            `${before} tab(s) to ${after}`)
        } else {
          note('PASS', 'bottom', `the strip survived a session switch (${after} tab(s))`)
        }
        // And it is still there on the way back.
        await page.locator('[data-testid="session-row"]', { hasText: 'scratchpad' }).first().click()
        await sleep(1500)
        if ((await page.locator('[data-testid="bottom-tab"]').count()) !== before) {
          note('FAIL', 'bottom', 'the strip changed on the way back to the first session')
        }
      }
    }
    await page.screenshot({ path: join(SHOTS, 'bottom.png') })
  }

  await traceBell('bottom')

  // ── session state ────────────────────────────────────────────────────────
  // The bell has to reach the panel through tmux, the PTY and the detector.
  // tmux's bell-action swallowed it entirely once, silently, so this is worth
  // asserting end to end rather than trusting the unit tests.
  let sawWaiting = false
  for (let i = 0; i < 40; i++) {
    const states = await page.$$eval('[data-testid="state-dot"]', (els) =>
      els.map((el) => el.getAttribute('data-state')),
    )
    if (states.includes('waiting')) { sawWaiting = true; break }
    await sleep(500)
  }
  if (!sawWaiting) {
    const truth = await (await authed('/api/state')).json()
    const summary = truth.sessions
      .map((x) => `${x.title || x.command}=${x.state}/${x.stateSource}`)
      .join(' ')
    const dots = await page.$$eval('[data-testid="state-dot"]', (els) =>
      els.map((el) => el.getAttribute('data-state')),
    )
    note('FAIL', 'state',
      `a session that rang the bell never showed as waiting\n         trace: ${bellTrace.join(' -> ')}\n         server: [${summary}]\n         UI dots: ${JSON.stringify(dots)}`)
  } else {
    // And it must be visible from another tab, which is where the user
    // actually is.
    const title = await page.title()
    if (!/^\(\d+\)/.test(title)) {
      note('FAIL', 'state', `tab title is ${JSON.stringify(title)}; a waiting session should show a count`)
    }

    // Red line 4: shape carries the meaning, not only hue. Two states that
    // differ by colour alone are the same state to a colour-blind reader, and
    // to anyone reading this on a phone in a dark room — which is the moment
    // the panel was built for. Compared here rather than in a unit test
    // because what matters is what the browser actually drew.
    const glyphFor = async (state) => {
      const el = page.locator(`[data-testid="state-dot"][data-state="${state}"] svg`).first()
      if ((await el.count()) === 0) return null
      return el.innerHTML()
    }
    const shapes = []
    for (const st of ['waiting', 'working', 'done']) {
      shapes.push([st, await glyphFor(st)])
    }
    const absent = shapes.filter(([, v]) => v === null).map(([k]) => k)
    if (absent.length) {
      // A setup gap, not a product failure — but said out loud, because a
      // comparison that did not happen reads exactly like one that passed.
      note('WARN', 'a11y',
        `no session was in ${absent.join(', ')} at this moment, so those shapes were not compared`)
    }
    const drawn = shapes.filter(([, v]) => v !== null)
    for (let i = 0; i < drawn.length; i++) {
      for (let j = i + 1; j < drawn.length; j++) {
        if (drawn[i][1] === drawn[j][1]) {
          note('FAIL', 'a11y',
            `"${drawn[i][0]}" and "${drawn[j][0]}" draw an identical shape; only colour ` +
            'tells them apart')
        }
      }
    }

    // Clicking the indicator is how you say "I have dealt with this".
    const waitingDot = page.locator('[data-testid="state-dot"][data-state="waiting"]').first()
    await waitingDot.click()
    let cleared = false
    for (let i = 0; i < 20; i++) {
      const still = await page.locator('[data-testid="state-dot"][data-state="waiting"]').count()
      if (still === 0) { cleared = true; break }
      await sleep(400)
    }
    if (!cleared) {
      note('FAIL', 'state', 'clicking the indicator did not clear the waiting state')
    } else {
      // And the override must survive the poller, or the control is useless.
      await sleep(5000)
      const back = await page.locator('[data-testid="state-dot"][data-state="waiting"]').count()
      if (back > 0) note('FAIL', 'state', 'the manual override was undone by the poller')
    }
  }

  // ── dragging a project reorders it ───────────────────────────────────────
  // Built on Pointer Events precisely so it works on touch as well as mouse,
  // which HTML5 drag-and-drop does not, so it is worth proving it works at all.
  await page.setViewportSize({ width: 1440, height: 900 })
  await sleep(600)
  const projectNames = async () =>
    page.$$eval('[data-testid="project-group"]', (els) =>
      els.map((el) => el.querySelector('span')?.textContent?.trim() ?? ''),
    )
  const beforeDrag = await projectNames()
  if (beforeDrag.length < 2) {
    note('WARN', 'reorder', `expected two projects to drag, saw ${JSON.stringify(beforeDrag)}`)
  } else {
    const groups = page.locator('[data-testid="project-group"]')
    const second = groups.nth(1)
    await second.hover()
    const grip = second.locator('[data-testid="project-grip"]')
    const gripBox = await grip.boundingBox()
    const firstBox = await groups.nth(0).boundingBox()
    if (!gripBox || !firstBox) {
      note('WARN', 'reorder', 'could not locate the drag handle')
    } else {
      await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2)
      await page.mouse.down()
      // Above the first project's midpoint, which is where the gap moves.
      await page.mouse.move(firstBox.x + 40, firstBox.y + firstBox.height / 2 - 8, { steps: 12 })
      await page.mouse.up()
      await sleep(1200)
      const afterDrag = await projectNames()
      if (afterDrag[0] !== beforeDrag[1]) {
        note('FAIL', 'reorder',
          `dragging the second project to the top did nothing: ${JSON.stringify(beforeDrag)} -> ${JSON.stringify(afterDrag)}`)
      }
      // And the panel should now offer a way back to activity ordering.
      const toAuto = page.locator('[data-testid="order-auto"]')
      if (!(await toAuto.isVisible().catch(() => false))) {
        note('FAIL', 'reorder',
          'after a manual reorder there is no control to return to automatic ordering')
      } else {
        // Switching ordering must not throw the arrangement away.
        //
        // It used to: the control ran `UPDATE projects SET sort_index = NULL`,
        // so one click on a clock icon with no confirmation destroyed an
        // arrangement somebody had sat down and made — and then removed
        // itself, because it only renders in manual mode, leaving nothing to
        // click and no way back. Measured before the fix: four projects
        // arranged `delta bravo alpha charlie`, one click, `alpha bravo
        // charlie delta`, unrecoverable.
        const arranged = await projectNames()
        await toAuto.click()
        await sleep(1200)
        const automatic = await projectNames()

        // Asserted against the server, because whether the arrangement still
        // exists does not depend on the two orderings looking different — and
        // in this fixture they often do not, since the project that was
        // dragged to the top is also the one being clicked into.
        const st = await (await authed('/api/state')).json()
        if (st.hasProjectOrder !== true) {
          note('FAIL', 'reorder',
            'switching to activity ordering discarded the arrangement; there is nothing ' +
            'to go back to and the control that did it removes itself')
        }
        const toManual = page.locator('[data-testid="order-manual"]')
        if (!(await toManual.isVisible().catch(() => false))) {
          note('FAIL', 'reorder', 'no control is offered to return to the arrangement')
        } else if (automatic.join(' ') === arranged.join(' ')) {
          note('INFO', 'reorder',
            'the two orderings agree in this fixture; the round trip is covered by the ' +
            'stored-arrangement check above rather than by comparing what is on screen')
        } else {
          await toManual.click()
          await sleep(1200)
          const restored = await projectNames()
          if (restored.join(' ') !== arranged.join(' ')) {
            note('FAIL', 'reorder',
              `going back gave ${JSON.stringify(restored)}, want the arrangement ` +
              `${JSON.stringify(arranged)}; switching ordering discarded it`)
          }
        }
      }
    }
  }

  // ── the narrow-screen drawer must be opaque ──────────────────────────────
  // It floats over the terminal. A translucent one leaves session output
  // showing through the project list, and backdrop-filter cannot be relied on
  // to hide it — headless browsers and prefers-reduced-transparency both skip
  // it entirely.
  await page.setViewportSize({ width: 390, height: 844 })
  await sleep(700)
  // By testid, and loudly. This was `header button[title="Projects"]`, and the
  // title is not "Projects" when something is waiting -- it is "Projects — 2
  // waiting for you" -- so the selector missed and the whole drawer check
  // below it was skipped by the isVisible guard. A check that stops checking
  // looks exactly like a check that passes. It is also now translated, which
  // would have broken the old selector a second way.
  const menu = page.locator('[data-testid="menu-button"]')
  if (!(await menu.isVisible().catch(() => false))) {
    note('FAIL', 'mobile', 'no menu button at 390 wide, so the drawer cannot be opened or checked')
  } else {
    await menu.click()
    await sleep(600)
    const drawer = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="sidebar"][data-overlay="true"]')
      if (!el) return null
      const cs = getComputedStyle(el)
      const m = cs.backgroundColor.match(/rgba?\(([^)]+)\)/)
      const parts = m ? m[1].split(/[\s,/]+/).filter(Boolean).map(Number) : []
      return { bg: cs.backgroundColor, alpha: parts.length > 3 ? parts[3] : 1 }
    })
    if (!drawer) {
      note('WARN', 'layout/drawer', 'the narrow-screen drawer did not open')
    } else if (drawer.alpha < 0.98) {
      note('FAIL', 'layout/drawer',
        `the drawer is translucent (${drawer.bg}); terminal output shows through the project list`)
    }
    // Close through the drawer's own control; the full-screen backdrop sits
    // underneath it and cannot be clicked where the drawer covers it.
    await page
      .locator('[data-testid="sidebar"][data-overlay="true"] header button')
      .first()
      .click({ timeout: 3000 })
      .catch(() => {})
    await sleep(400)
  }

  for (const e of consoleErrors) note('WARN', 'console', e)
  for (const f of failedReqs) note('FAIL', 'net', f)

  // ── horizontal overflow, desktop and phone ───────────────────────────────
  for (const [label, vp] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]]) {
    await page.setViewportSize(vp)
    await sleep(600)
    const over = await page.evaluate(() =>
      document.documentElement.scrollWidth - document.documentElement.clientWidth)
    // The scale check already treats this as a failure, and it is the same
    // defect in both places: a panel that scrolls sideways has lost a column
    // off the edge of somebody's screen.
    if (over > 1) note('FAIL', `layout/${label}`, `page scrolls horizontally by ${over}px`)
    await page.screenshot({ path: join(SHOTS, `${label}.png`) })
  }
  // ── a session started from the picker is the one shown ──────────────────
  // It was selected only when a page handed over a prompt: starting a shell
  // from the picker added a row and left you on the session you were in, on
  // an iPad and on a laptop alike.
  {
    await page.setViewportSize({ width: 1280, height: 800 })
    await sleep(600)
    const before = new Set(((await (await authed('/api/state')).json()).sessions ?? []).map((x) => x.id))
    await page.locator('[data-testid="project-new-shell"]').first().click()
    const offered = await page.waitForSelector('[data-testid="launch-picker"]', { timeout: 5000 }).then(() => true).catch(() => false)
    if (!offered) {
      note('FAIL', 'launch', 'the new-session button offered no launch picker')
    } else {
      await page.locator('[data-testid="launch-option"]', { hasText: 'Shell' }).first().click()
      let made = null
      for (let i = 0; i < 40 && !made; i++) {
        await sleep(250)
        made = ((await (await authed('/api/state')).json()).sessions ?? []).find((x) => !before.has(x.id) && !x.scratch)
      }
      await sleep(1200)
      const shown = await page.locator('[data-testid="session-row"][aria-current="true"]').getAttribute('data-session-id').catch(() => null)
      if (!made) note('FAIL', 'launch', 'picking Shell made no session')
      else if (shown !== made.id) note('FAIL', 'launch', `a session started from the picker was not the one shown (shown ${shown}, made ${made.id})`)
      else note('PASS', 'launch', 'a session started from the picker is the one shown')
      if (made) await authed(`/api/sessions/${made.id}`, { method: 'DELETE' }).catch(() => {})
      await sleep(800)
    }
  }

  // ── a lost connection says so ────────────────────────────────────────────
  // It used to be a 6px dot at the end of the header going hollow, and
  // nothing else: the session states, the terminal and the compose box went
  // on looking live, and on a phone the open drawer covered the dot. Past the
  // grace there is a strip that says it, the states and the terminal are drawn
  // as the last known ones, and the drawer carries the strip itself.
  {
    const ctx = page.context()
    await page.setViewportSize({ width: 1280, height: 800 })
    await sleep(800)
    await ctx.setOffline(true)
    await sleep(1000)
    if (await page.locator('[data-testid="disconnected"]').isVisible().catch(() => false)) {
      note('FAIL', 'disconnect', 'the strip is up within a second; a laptop waking would flash it every time')
    }
    let shown = false
    for (let i = 0; i < 40; i++) {
      if (await page.locator('[data-testid="disconnected"]').first().isVisible().catch(() => false)) { shown = true; break }
      await sleep(250)
    }
    if (!shown) note('FAIL', 'disconnect', 'ten seconds offline and nothing says the panel is not connected')
    if ((await page.locator('[data-disconnected="true"]').count()) < 2) {
      note('FAIL', 'disconnect', 'the terminal and the session list still look live while disconnected')
    }
    await page.setViewportSize({ width: 390, height: 844 })
    await sleep(800)
    const menu = page.locator('[data-testid="menu-button"]')
    if (await menu.isVisible().catch(() => false)) {
      await menu.click()
      await sleep(500)
      if (!(await page.locator('[data-testid="sidebar"] [data-testid="disconnected"]').isVisible().catch(() => false))) {
        note('FAIL', 'disconnect', 'the phone drawer covers the header and says nothing about the connection')
      }
      // The scrim, right of the 288px drawer.
      await page.mouse.click(370, 400).catch(() => {})
      await sleep(400)
    } else {
      note('FAIL', 'disconnect', 'no menu button at phone width to open the drawer with')
    }
    await ctx.setOffline(false)
    let back = false
    for (let i = 0; i < 60; i++) {
      if (!(await page.locator('[data-testid="disconnected"]').first().isVisible().catch(() => false))) { back = true; break }
      await sleep(250)
    }
    if (!back) note('FAIL', 'disconnect', 'the strip stayed up after the connection came back')
    else note('PASS', 'disconnect', 'said after the grace, in the drawer too, and gone on reconnect')
  }

  // ── the keyboard can choose a session ────────────────────────────────────
  // A row was a div with a click handler: no keyboard could choose a session,
  // and from inside a terminal -- which keeps Tab, rightly -- it could not
  // even leave. Ctrl+Shift+Down switches from inside the terminal,
  // Ctrl+Shift+Left leaves it for the list, the arrows move, Enter chooses,
  // F2 renames.
  {
    await page.setViewportSize({ width: 1280, height: 800 })
    await sleep(600)
    const cur = () => page.locator('[data-testid="session-row"][aria-current="true"]').getAttribute('data-session-id').catch(() => null)
    await page.locator('[data-testid="terminal-area"] .xterm').first().click().catch(() => {})
    await sleep(300)
    const start = await cur()
    await page.keyboard.press('Control+Shift+ArrowDown')
    await sleep(800)
    if ((await cur()) === start) note('FAIL', 'keyboard', 'Ctrl+Shift+Down inside a terminal did not move to the next session')
    await page.keyboard.press('Control+Shift+ArrowLeft')
    await sleep(400)
    const left = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))
    if (left !== 'session-row') note('FAIL', 'keyboard', `Ctrl+Shift+Left left the focus on ${left}, not the session list`)
    await page.keyboard.press('ArrowDown')
    await sleep(200)
    const to = await page.evaluate(() => document.activeElement?.getAttribute('data-session-id'))
    await page.keyboard.press('Enter')
    await sleep(600)
    if (!to || (await cur()) !== to) note('FAIL', 'keyboard', 'Enter on a focused session row did not choose it')
    if (to) {
      await page.locator(`[data-testid="session-row"][data-session-id="${to}"]`).focus()
      await page.keyboard.press('F2')
      await sleep(300)
      if ((await page.locator(`[data-testid="session-row"][data-session-id="${to}"] input`).count()) !== 1) {
        note('FAIL', 'keyboard', 'F2 on a focused session row did not start a rename')
      }
      await page.keyboard.press('Escape')
      await sleep(200)
    }
  }

  // ── the ⌥ / Alt keys and their list ─────────────────────────────────────
  // Asked for by name: ⌥↑ ⌥↓ between sessions, ⌥1…⌥9 to one, ⌥/ for the list,
  // ⌥← ⌥→ between projects when the setting says so, and ⌥Tab between the
  // regions on a Mac. Driven from inside a real terminal, which is where they
  // have to get past xterm.
  {
    await page.setViewportSize({ width: 1280, height: 800 })
    await sleep(600)
    const cur = () => page.locator('[data-testid="session-row"][aria-current="true"]').getAttribute('data-session-id').catch(() => null)
    const term = () => page.locator('[data-testid="terminal-area"] .xterm >> visible=true').first().click().catch(() => {})
    const order = await page.locator('[data-testid="session-row"]').evaluateAll((r) => r.map((x) => x.dataset.sessionId))
    await term()
    const s0 = await cur()
    await page.keyboard.press('Alt+ArrowDown')
    await sleep(700)
    if ((await cur()) === s0) note('FAIL', 'alt-keys', '⌥↓ inside a terminal did not move to the next session')
    if (order.length >= 2) {
      await term()
      await page.keyboard.press('Alt+Digit2')
      await sleep(700)
      if ((await cur()) !== order[1]) note('FAIL', 'alt-keys', '⌥2 did not open the second session in the sidebar')
    }
    await term()
    await page.keyboard.press('Alt+Slash')
    await sleep(500)
    if (!(await page.locator('[data-testid="shortcuts"]').isVisible().catch(() => false))) {
      note('FAIL', 'alt-keys', '⌥/ did not open the list of keys')
    } else {
      await page.locator('[data-testid="side-arrows-panel"]').check()
      await page.keyboard.press('Escape')
      await sleep(400)
      const proj = () => page.locator('[data-testid="session-row"][aria-current="true"]').getAttribute('data-project-id').catch(() => null)
      const p0 = await proj()
      await term()
      await page.keyboard.press('Alt+ArrowRight')
      await sleep(700)
      if ((await proj()) === p0) note('FAIL', 'alt-keys', '⌥→ with the setting on did not move to the next project')
      // Back to the default, so nothing later in this run loses its word jumps.
      await page.evaluate(() => localStorage.removeItem('vibepanel.sideArrows'))
    }
    await page.locator('[data-testid="settings-open"]').click()
    await sleep(500)
    await page.locator('[data-testid="settings-group-device"]').click().catch(() => {})
    await openFold(page, 'terminal')
    await sleep(400)
    if (!(await page.locator('[data-testid="shortcuts-open"]').isVisible().catch(() => false))) {
      note('FAIL', 'alt-keys', 'the settings have no way to the list of keys')
    }

    // The renderer switch, through the page rather than localStorage: the
    // comment in renderer.ts promised this for months while nothing on the
    // page wrote the key. DOM is told apart by its row elements, which the
    // GPU renderer does not draw.
    const drawnBy = () =>
      page.evaluate(() => {
        const s = [...document.querySelectorAll('[data-testid="terminal-area"] .xterm-screen')].find((e) => e.offsetParent)
        if (!s) return null
        if (s.querySelector('.xterm-rows')?.children.length) return 'dom'
        return s.querySelector('canvas') ? 'gpu' : null
      })
    const relogin = async () => {
      await page.waitForSelector('[data-testid="sidebar"]', { timeout: 15000 })
      await sleep(2000)
    }
    if (!(await page.locator('[data-testid="renderer-choice"]').isVisible().catch(() => false))) {
      note('FAIL', 'renderer', 'the settings have no renderer choice')
      await page.keyboard.press('Escape')
      await sleep(400)
    } else {
      await page.keyboard.press('Escape')
      await sleep(400)
      const before = await drawnBy()
      await page.locator('[data-testid="settings-open"]').click()
      await sleep(500)
      await page.locator('[data-testid="settings-group-device"]').click().catch(() => {})
      await openFold(page, 'terminal')
      await sleep(400)
      await page.locator('[data-testid="renderer-dom"]').check()
      await sleep(200)
      if (!(await page.locator('[data-testid="renderer-reload"]').isVisible().catch(() => false))) {
        note('FAIL', 'renderer', 'choosing DOM did not say a reload is needed')
      }
      await Promise.all([page.waitForEvent('load'), page.locator('[data-testid="renderer-reload"]').click()])
      await relogin()
      const after = await drawnBy()
      if (after !== 'dom') note('FAIL', 'renderer', `after choosing DOM and reloading the terminal is drawn by ${after}`)
      await page.locator('[data-testid="settings-open"]').click()
      await sleep(500)
      await page.locator('[data-testid="settings-group-device"]').click().catch(() => {})
      await openFold(page, 'terminal')
      await sleep(400)
      if (!(await page.locator('[data-testid="renderer-dom"]').isChecked().catch(() => false))) {
        note('FAIL', 'renderer', 'after a reload the settings no longer show DOM as chosen')
      }
      await page.locator('[data-testid="renderer-auto"]').check()
      await Promise.all([page.waitForEvent('load'), page.locator('[data-testid="renderer-reload"]').click()])
      await relogin()
      const back = await drawnBy()
      // Headless browsers without a GPU fall back to DOM on their own; the
      // way back is only measurable where the GPU drew first.
      if (before === 'gpu' && back !== 'gpu') note('FAIL', 'renderer', `back on auto the terminal is drawn by ${back}`)
      else if (after === 'dom') note('PASS', 'renderer', `the settings switch the terminal to DOM and back (${before} → dom → ${back})`)
    }

    // ⌥Tab, on a Mac. Alt+Tab anywhere else belongs to the window manager.
    const macCtx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } })
    await macCtx.addInitScript(() => Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' }))
    const mac = await macCtx.newPage()
    await mac.goto(BASE, { waitUntil: 'networkidle' })
    await mac.locator('[data-testid="auth-username"]').fill(USERNAME)
    await mac.locator('[data-testid="auth-password"]').fill(PASSWORD)
    await mac.locator('[data-testid="auth-submit"]').click()
    await mac.waitForSelector('[data-testid="sidebar"]', { timeout: 15000 })
    await sleep(2000)
    if (!(await mac.locator('[data-testid="right-panel"]').isVisible().catch(() => false))) {
      await mac.locator('[data-testid="right-show"]').click().catch(() => {})
      await sleep(500)
    }
    await mac.locator('[data-testid="terminal-area"] .xterm >> visible=true').first().click().catch(() => {})
    await mac.keyboard.press('Alt+Tab')
    await sleep(300)
    const region = await mac.evaluate(() => {
      const a = document.activeElement
      for (const id of ['sidebar', 'terminal-area', 'right-panel', 'bottom-terminals']) {
        if (a?.closest(`[data-testid="${id}"]`)) return id
      }
      return a?.tagName ?? null
    })
    if (region !== 'right-panel') note('FAIL', 'alt-keys', `⌥Tab from the terminal went to ${region}, not the side panel`)
    else note('PASS', 'alt-keys', '⌥↑↓, ⌥2, ⌥/, ⌥→ by setting, and ⌥Tab on a Mac')
    await macCtx.close()
  }

  // ── keeping the screen on ───────────────────────────────────────────────
  // Headless Chromium refuses every screen wake lock, so the browser here is
  // given one that grants, and a visibility that the check can turn off and
  // on: the browser drops the lock when the page is hidden, and the module
  // has to ask again when it comes back. What the module believes is read
  // from `<html data-wake-lock>` and from the status line in the settings,
  // never from inside it. The clock is Playwright's, so "15 minutes without
  // a touch" takes a moment.
  {
    const fake = () => {
      const s = { hidden: false, asked: 0, live: [] }
      Object.defineProperty(window, '__vpFakeWake', { value: s })
      Object.defineProperty(document, 'visibilityState', { get: () => (s.hidden ? 'hidden' : 'visible'), configurable: true })
      Object.defineProperty(document, 'hidden', { get: () => s.hidden, configurable: true })
      const wakeLock = {
        request: async (type) => {
          s.asked++
          if (s.hidden) throw new DOMException('page hidden', 'NotAllowedError')
          const fns = []
          const lock = {
            type,
            released: false,
            addEventListener: (_t, f) => fns.push(f),
            release: async () => {
              if (lock.released) return
              lock.released = true
              s.live = s.live.filter((x) => x !== lock)
              fns.forEach((f) => f())
            },
          }
          s.live.push(lock)
          return lock
        },
      }
      Object.defineProperty(navigator, 'wakeLock', { get: () => wakeLock, configurable: true })
      // What a browser does on hiding a page: release, then tell it.
      s.setHidden = (h) => {
        s.hidden = h
        if (h) s.live.slice().forEach((l) => l.release())
        document.dispatchEvent(new Event('visibilitychange'))
      }
    }
    const open = async (ctx) => {
      const p = await ctx.newPage()
      await p.goto(BASE, { waitUntil: 'networkidle' })
      if (await p.locator('[data-testid="auth-submit"]').isVisible().catch(() => false)) {
        await p.locator('[data-testid="auth-username"]').fill(USERNAME)
        await p.locator('[data-testid="auth-password"]').fill(PASSWORD)
        await p.locator('[data-testid="auth-submit"]').click()
      }
      await p.waitForSelector('[data-testid="terminal-area"], [data-testid="sidebar"]', { timeout: 15000 })
      await sleep(1500)
      return p
    }
    const held = (p) => p.evaluate(() => ({ at: document.documentElement.dataset.wakeLock, live: window.__vpFakeWake?.live.length ?? null, asked: window.__vpFakeWake?.asked ?? null }))
    const until2 = async (p, want, ms = 3000) => {
      for (let t = 0; t < ms; t += 100) {
        if ((await held(p)).at === want) return true
        await sleep(100)
      }
      return false
    }
    const fails = []

    // The defaults: a mouse follows the system, a finger keeps the screen on.
    const deskCtx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } })
    await deskCtx.addInitScript(fake)
    await deskCtx.clock.install()
    const desk = await open(deskCtx)
    if ((await held(desk)).at !== 'off') fails.push(`a desktop with nothing chosen is "${(await held(desk)).at}", not off`)

    const touchCtx2 = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    await touchCtx2.addInitScript(fake)
    const phone = await open(touchCtx2)
    if (!(await until2(phone, 'held'))) fails.push(`a phone with nothing chosen is "${(await held(phone)).at}", not held`)
    await touchCtx2.close()

    // Each option, chosen on the page.
    await desk.locator('[data-testid="settings-open"]').click()
    await sleep(500)
    await settingsGroup(desk, 'device')
    const statusOf = () => desk.locator('[data-testid="screen-status"]').getAttribute('data-status').catch(() => null)
    if ((await statusOf()) !== 'off') fails.push(`the setting says ${await statusOf()} while follow-the-system is chosen`)

    await desk.locator('[data-testid="screen-mode-always"]').check()
    if (!(await until2(desk, 'held'))) fails.push(`always on: ${JSON.stringify(await held(desk))}`)
    else if ((await statusOf()) !== 'held') fails.push(`always on is held and the setting says ${await statusOf()}`)

    // Hidden, then back. The lock has to be asked for again.
    await desk.evaluate(() => window.__vpFakeWake.setHidden(true))
    if (!(await until2(desk, 'hidden'))) fails.push(`hidden: ${JSON.stringify(await held(desk))}`)
    const askedBefore = (await held(desk)).asked
    await desk.evaluate(() => window.__vpFakeWake.setHidden(false))
    if (!(await until2(desk, 'held'))) {
      fails.push(`the page came back and the lock did not: ${JSON.stringify(await held(desk))}`)
    } else if ((await held(desk)).asked <= askedBefore || (await held(desk)).live !== 1) {
      fails.push(`back from hidden without asking again: ${JSON.stringify(await held(desk))}`)
    }

    // Fifteen minutes without a touch, then a key.
    await desk.locator('[data-testid="screen-mode-15"]').check()
    if (!(await until2(desk, 'held'))) fails.push(`15 minutes: not held at first: ${JSON.stringify(await held(desk))}`)
    await desk.clock.fastForward('14:00')
    if ((await held(desk)).at !== 'held') fails.push(`15 minutes: let go after 14: ${JSON.stringify(await held(desk))}`)
    await desk.clock.fastForward('01:30')
    if (!(await until2(desk, 'idle'))) fails.push(`15 minutes: still ${JSON.stringify(await held(desk))} after 15½`)
    else if ((await held(desk)).live !== 0) fails.push('idle and still holding a lock')
    await desk.keyboard.press('Shift')
    if (!(await until2(desk, 'held'))) fails.push(`a key after the idle limit did not take the lock back: ${JSON.stringify(await held(desk))}`)

    await desk.locator('[data-testid="screen-mode-system"]').check()
    if (!(await until2(desk, 'off'))) fails.push(`follow the system: ${JSON.stringify(await held(desk))}`)
    else if ((await held(desk)).live !== 0) fails.push('follow the system and a lock is still held')

    // Stored per device: a reload keeps it.
    await desk.locator('[data-testid="screen-mode-5"]').check()
    await desk.reload({ waitUntil: 'networkidle' })
    await sleep(1500)
    if (!(await until2(desk, 'held'))) fails.push(`5 minutes, after a reload: ${JSON.stringify(await held(desk))}`)
    await desk.screenshot({ path: join(SHOTS, 'screen-setting.png') })
    await deskCtx.close()

    // A browser with no wake lock says so, and does not claim to hold one.
    const noneCtx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } })
    await noneCtx.addInitScript(() => {
      delete Navigator.prototype.wakeLock
    })
    const none = await open(noneCtx)
    await none.evaluate(() => localStorage.setItem('vibepanel.screen', 'always'))
    await none.reload({ waitUntil: 'networkidle' })
    await sleep(1500)
    if ((await held(none)).at !== 'unsupported') fails.push(`no wake lock in the browser, and the module says ${(await held(none)).at}`)
    await none.locator('[data-testid="settings-open"]').click()
    await sleep(500)
    await settingsGroup(none, 'device')
    const said = await none.locator('[data-testid="screen-status"]').innerText().catch(() => '')
    if (!said.trim()) fails.push('no wake lock in the browser and the setting says nothing')
    await noneCtx.close()

    if (fails.length) for (const f of fails) note('FAIL', 'wake-lock', f)
    else note('PASS', 'wake-lock', 'off on a desk, on on a phone; always, back from hidden, 15 minutes idle and a key, the system, a reload; a browser without one says so')
  }

  // ── local echo, and its switch ──────────────────────────────────────────
  // A program called `claude` that draws Claude Code's "❯ " and echoes each
  // key 600 ms after it arrives, as a slow link would. Every key is echoed
  // on its own clock rather than one after another: a queue would make the
  // fourth key a round trip late, and the predictor rightly gives up on a
  // server that far behind. Nothing else in this run looks at the layer, so
  // the characters drawn ahead of the server, the row as a person sees it and
  // the settings switch are all only checked here.
  {
    await page.setViewportSize({ width: 1280, height: 800 })
    await sleep(400)
    const dir = join(DATA, 'echo-agent')
    mkdirSync(dir, { recursive: true })
    execSync(`ln -sf "$(command -v python3)" ${JSON.stringify(join(dir, 'claude'))}`)
    writeFileSync(join(dir, 'agent.py'), [
      'import os, select, sys, time, tty',
      'tty.setraw(0)',
      'out = sys.stdout',
      "out.write('\\x1b[2J\\x1b[H\\r\\n\\u276f '); out.flush()",
      'due = []',
      'while True:',
      '    wait = max(0, due[0][0] - time.time()) if due else None',
      '    r, _, _ = select.select([0], [], [], wait)',
      '    if r:',
      "        for ch in os.read(0, 64).decode('utf-8', 'ignore'):",
      '            due.append((time.time() + 0.6, ch))',
      '    while due and due[0][0] <= time.time():',
      '        ch = due.pop(0)[1]',
      "        if ch == '\\x7f': out.write('\\b \\b')",
      "        elif ch in '\\r\\n': out.write('\\r\\n\\u276f ')",
      "        elif ch >= ' ': out.write(ch)",
      '        out.flush()',
      '',
    ].join('\n'))
    const made = await mkSession([join(dir, 'claude'), join(dir, 'agent.py')], 'echo-agent')
    await sleep(1500)
    const id = made.id ?? (await (await authed('/api/state')).json()).sessions.find((x) => x.title === 'echo-agent')?.id
    const layer = () =>
      page.evaluate(() => {
        const s = [...document.querySelectorAll('[data-testid="terminal-area"] .xterm-screen')].find((e) => e.offsetParent)
        const l = s?.querySelector('[data-testid="local-echo"]')
        return l ? { pending: l.dataset.pending ?? '', row: l.dataset.row ?? '' } : null
      })
    const typeIn = async (text) => {
      await page.locator('[data-testid="terminal-area"] .xterm >> visible=true').first().click().catch(() => {})
      await sleep(1200)
      await page.keyboard.type(text, { delay: 20 })
      return layer()
    }
    const panel = async () => {
      await page.locator('[data-testid="settings-open"]').click()
      await sleep(500)
      await page.locator('[data-testid="settings-group-device"]').click().catch(() => {})
      await openFold(page, 'terminal')
      await sleep(400)
    }
    await page.locator(`[data-testid="session-row"][data-session-id="${id}"]`).click().catch(() => {})
    await sleep(1500)
    const ahead = await typeIn('abc')
    await sleep(2000)
    const caught = await layer()
    if (!ahead) note('FAIL', 'local-echo', 'the terminal has no local echo layer')
    else if (ahead.pending !== 'abc') note('FAIL', 'local-echo', `typed "abc" into a slow claude and the layer drew "${ahead.pending}"`)
    else if (!ahead.row.includes('❯ abc')) note('FAIL', 'local-echo', `the row as drawn is "${ahead.row.trimEnd()}", not "❯ abc"`)
    else if (caught?.pending !== '') note('FAIL', 'local-echo', `the server echoed "abc" and the layer still draws "${caught?.pending}"`)

    await panel()
    if (!(await page.locator('[data-testid="local-echo-choice"]').isVisible().catch(() => false))) {
      note('FAIL', 'local-echo', 'the settings have no local echo choice')
      await page.keyboard.press('Escape')
      await sleep(400)
    } else {
      await page.locator('[data-testid="local-echo-off"]').check()
      await page.keyboard.press('Escape')
      await sleep(400)
      // No reload: the terminal already open reads the switch on the next key.
      const off = await typeIn('xyz')
      await sleep(150)
      const offLater = await layer()
      await sleep(2000)
      await panel()
      await page.locator('[data-testid="local-echo-on"]').check()
      await page.keyboard.press('Escape')
      await sleep(400)
      const on = await typeIn('q')
      await sleep(1500)
      if (off?.pending || offLater?.pending) note('FAIL', 'local-echo', `switched off, typing "xyz" still drew "${off?.pending || offLater?.pending}" ahead of the server`)
      else if (on?.pending !== 'q') note('FAIL', 'local-echo', `switched back on, typing "q" drew "${on?.pending}"`)
      else if (ahead?.pending === 'abc' && caught?.pending === '') {
        note('PASS', 'local-echo', 'drawn ahead of a 600 ms echo and taken down when it arrives; off and back on in the settings, no reload')
      }
    }
    await page.evaluate(() => localStorage.removeItem('vibepanel.localEcho'))
    // Gone again: a session named claude with no hooks raises the "guessing"
    // notice, which the step that is about that notice raises on purpose.
    if (id) await authed(`/api/sessions/${id}`, { method: 'DELETE' }).catch(() => {})
    await sleep(800)
  }

  // ── the tablet tier and the phone's way to the side panel ───────────────
  // From 768 up there was one layout, three columns, and an iPad mini in
  // portrait was left a ~215px terminal. Between 768 and 1100 the side panel
  // is a sheet over the terminal, opened from the header toggle; on a phone,
  // where it and the bottom strip had no way in at all, the drawer opens it.
  {
    await page.setViewportSize({ width: 900, height: 800 })
    await sleep(900)
    const columns = await page.locator('[data-testid="right-panel"]').count()
    const term = await page.locator('[data-testid="terminal-area"]').boundingBox().catch(() => null)
    if (columns !== 0) note('FAIL', 'tablet', 'the side panel is a third column at 900px')
    if (!term || term.width < 500) note('FAIL', 'tablet', `the terminal is ${term ? Math.round(term.width) : 0}px wide at 900px`)
    await page.locator('[data-testid="right-show"]').click()
    await sleep(600)
    const placed = await page.getAttribute('[data-testid="right-panel"]', 'data-placement').catch(() => null)
    if (placed !== 'sheet') note('FAIL', 'tablet', `the header toggle opened the side panel as ${placed}, not a sheet`)
    await page.locator('[data-testid="sheet-scrim"]').click({ position: { x: 20, y: 400 } }).catch(() => {})
    await sleep(500)
    if ((await page.locator('[data-testid="right-panel"]').count()) !== 0) note('FAIL', 'tablet', 'the sheet did not close from its scrim')

    await page.setViewportSize({ width: 390, height: 844 })
    await sleep(900)
    for (const [entry, sheet, inner, close] of [
      ['open-panel-sheet', 'panel-sheet', 'right-panel', 'panel-collapse'],
      ['open-terminals-sheet', 'terminals-sheet', 'bottom-terminals', 'bottom-collapse'],
    ]) {
      await page.locator('[data-testid="menu-button"]').click()
      await sleep(500)
      const offered = await page.locator(`[data-testid="${entry}"]`).isVisible().catch(() => false)
      if (!offered) {
        note('FAIL', 'phone-panel', `the drawer has no ${entry}`)
        await page.mouse.click(370, 400).catch(() => {})
        continue
      }
      await page.locator(`[data-testid="${entry}"]`).click()
      await sleep(700)
      if (!(await page.locator(`[data-testid="${sheet}"] [data-testid="${inner}"]`).isVisible().catch(() => false))) {
        note('FAIL', 'phone-panel', `${entry} did not show ${inner}`)
      }
      await page.locator(`[data-testid="${sheet}"] [data-testid="${close}"]`).click().catch(() => {})
      await sleep(500)
      if (await page.locator(`[data-testid="${sheet}"]`).isVisible().catch(() => false)) {
        note('FAIL', 'phone-panel', `${sheet} did not close`)
      }
    }
  }

  // ── a short phone keeps its terminal ─────────────────────────────────────
  // The compose box and two rows of keys were 105-153px whatever the screen,
  // and a phone in landscape or with its keyboard up came out with a 0px
  // terminal. The keys give way now: one row when short, none when a sliver.
  // Chromium shrinks the layout with the viewport, which is what Chrome on
  // Android does under interactive-widget=resizes-content; the iOS half (the
  // layout staying tall under the keyboard) is keyBarFit's unit test.
  // Under 768 wide, because this context has a mouse: a real landscape phone
  // reaches the same narrow layout through (pointer: coarse).
  for (const [w, h, rows] of [[390, 844, 2], [740, 390, 1], [390, 420, 1], [560, 300, 0]]) {
    await page.setViewportSize({ width: w, height: h })
    await sleep(700)
    const term = await page.locator('[data-testid="terminal-area"]').boundingBox().catch(() => null)
    const primary = await page.locator('[data-testid="key-row-primary"]').count()
    const secondary = await page.locator('[data-testid="key-row-secondary"]').count()
    const shown = primary === 0 ? 0 : secondary === 0 ? 1 : 2
    if (!term || term.height < 80) {
      note('FAIL', 'phone-fit', `${w}x${h}: the terminal is ${term ? Math.round(term.height) : 0}px tall`)
    }
    if (shown !== rows) note('FAIL', 'phone-fit', `${w}x${h}: ${shown} rows of keys, expected ${rows}`)
    const over = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)
    if (over > 1) note('FAIL', 'phone-fit', `${w}x${h}: the page is ${over}px taller than the screen`)
  }

  // ── the phone layout ─────────────────────────────────────────────────────
  // Not a squeezed desktop: typing into a raw terminal is unusable with an
  // input method, so input arrives through a compose box and a bar of the keys
  // a phone does not have.
  await page.setViewportSize({ width: 390, height: 844 })
  await sleep(1200)

  // Make sure a shell is selected, not the sleeping session that sorts first.
  const phoneMenu = page.locator('header button[title^="Projects"]')
  if (await phoneMenu.isVisible().catch(() => false)) {
    await phoneMenu.click()
    await sleep(600)
    const shell = page.locator('[data-testid="session-row"]', { hasText: 'scratchpad' }).first()
    if (await shell.isVisible().catch(() => false)) {
      await shell.click()
      await sleep(1500)
    }
  }

  const compose = page.locator('[data-testid="compose-input"]')
  const keyBar = page.locator('[data-testid="key-bar"]')
  if (!(await compose.isVisible().catch(() => false))) {
    note('FAIL', 'mobile', 'no compose box at phone width')
  } else if (!(await keyBar.isVisible().catch(() => false))) {
    note('FAIL', 'mobile', 'no key bar at phone width')
  } else {
    // Tapping the terminal must not raise the software keyboard over the thing
    // being read, so xterm does not take input at this width.
    const takesInput = await page.evaluate(() => {
      const ta = document.querySelector('.xterm-helper-textarea')
      return ta ? !ta.hasAttribute('disabled') && ta.getAttribute('readonly') === null : null
    })
    if (takesInput === true) {
      // Not a warning. This is the guard that keeps an IME away from the raw
      // PTY: with it gone, every composition keystroke reaches the shell and
      // Chinese, Japanese and Korean input produce garbage — the failure the
      // compose box exists to prevent.
      note('FAIL', 'mobile', 'the terminal still accepts direct keystrokes at phone width')
    }

    await compose.fill('echo MOBILE_COMPOSE_OK')
    await page.locator('[data-testid="compose-send"]').click()
    let sent = false
    for (let i = 0; i < 40; i++) {
      const txt = await screenText(page)
      if ((txt.match(/MOBILE_COMPOSE_OK/g) ?? []).length >= 2) { sent = true; break }
      await sleep(300)
    }
    if (!sent) note('FAIL', 'mobile', 'the compose box did not reach the terminal')

    // The box must clear, or the next command is appended to the last one.
    if ((await compose.inputValue()) !== '') {
      note('FAIL', 'mobile', 'the compose box kept its text after sending')
    }

    // ...and must not clear when nothing was sent. It did: typed offline,
    // sent, the box emptied, and after the reconnect the words were in no
    // pane. The socket is closed here by taking the network away, which is
    // what a phone in a lift does.
    {
      const ctx = page.context()
      await ctx.setOffline(true)
      for (let i = 0; i < 40; i++) {
        if ((await page.getAttribute('[data-testid="connection"]', 'data-status').catch(() => 'open')) !== 'open') break
        await sleep(250)
      }
      await compose.fill('echo SENT_WHILE_OFFLINE')
      // Enter rather than the button: past the grace the button is off (see
      // the disconnected step below), and Enter is the road that still tries.
      await compose.press('Enter')
      await sleep(400)
      if ((await compose.inputValue()) !== 'echo SENT_WHILE_OFFLINE') {
        note('FAIL', 'mobile', 'a send made while disconnected cleared the compose box')
      }
      if (!(await page.locator('[data-testid="compose-unsent"]').isVisible().catch(() => false))) {
        note('FAIL', 'mobile', 'a send made while disconnected said nothing')
      }
      await ctx.setOffline(false)
      for (let i = 0; i < 60; i++) {
        if ((await page.getAttribute('[data-testid="connection"]', 'data-status').catch(() => '')) === 'open') break
        await sleep(250)
      }
      // Not resent on its own: whether it still makes sense is the person's
      // call. Cleared here so the steps below start from an empty box.
      await compose.fill('')
      await sleep(300)
    }

    // What is in the box belongs to the session it was typed for.
    //
    // The box is rendered by position rather than keyed, so switching session
    // used to leave the text sitting there while the send handler re-pointed
    // at the new session: compose for one agent, glance at another, tap Send,
    // and it ran in the wrong one. Measured before it was fixed — an echo
    // composed for alpha ran in bravo and never reached alpha. Sending a
    // command to the wrong agent is the expensive mistake in a panel built to
    // run a lot of them at once.
    //
    // The second half matters just as much: switching away must not throw the
    // draft away either, or the fix is just a different way to lose what you
    // typed.
    const openPhoneMenu = async () => {
      await page.locator('header button[title^="Projects"]').click()
      await sleep(700)
    }
    await compose.fill('echo DRAFT_FOR_SCRATCHPAD')
    await sleep(200)
    await openPhoneMenu()
    // By position, not by name: this only needs *a different* session.
    const other = page.locator('[data-testid="session-row"]')
      .filter({ hasNotText: 'scratchpad' }).first()
    if (!(await other.isVisible().catch(() => false))) {
      note('WARN', 'mobile', 'only one session at phone width; draft isolation not exercised')
      await openPhoneMenu()
    } else {
      await other.click()
      await sleep(1800)
      const leaked = await compose.inputValue().catch(() => '')
      if (leaked !== '') {
        note('FAIL', 'mobile',
          `a draft composed for another session is sitting in this one's box: ${JSON.stringify(leaked)}`)
      }
      await compose.fill('echo DRAFT_FOR_OTHER')
      await sleep(200)
      await openPhoneMenu()
      await page.locator('[data-testid="session-row"]', { hasText: 'scratchpad' }).first().click()
      await sleep(1800)
      const back = await compose.inputValue().catch(() => '')
      if (back !== 'echo DRAFT_FOR_SCRATCHPAD') {
        note('FAIL', 'mobile',
          `looking at another session threw this one's draft away; the box holds ${JSON.stringify(back)}`)
      }
      await compose.fill('')
    }

    // A key from the bar has to arrive as the byte a terminal expects.
    await compose.fill('printf KEYBAR')
    const newlineBtn = page.locator('[data-testid="compose-newline"]')
    const newlineWas = await newlineBtn.getAttribute('data-on')
    await newlineBtn.click() // send without Enter
    await page.locator('[data-testid="compose-send"]').click()
    await sleep(800)
    await page.locator('[data-testid="key-enter"]').click()
    let keyed = false
    for (let i = 0; i < 40; i++) {
      const txt = await screenText(page)
      if ((txt.match(/KEYBAR/g) ?? []).length >= 2) { keyed = true; break }
      await sleep(300)
    }
    if (!keyed) note('FAIL', 'mobile', 'the Enter key from the bar did not reach the terminal')

    // A block with line breaks in it is a paste, not typing.
    //
    // Written into the PTY byte by byte it is indistinguishable from somebody
    // pressing Enter after every line: a shell runs each one, and an agent acts
    // on the first sentence of a three-line instruction before it has read the
    // third. That was measured, and fixed, and then nothing exercised the fix:
    // this section filled the box with single-line commands, so onPaste never
    // fired, and the chain behind it -- pasteText, MsgPaste, Manager.Paste --
    // was 0.0% in a -coverpkg run and named by no Go test either.
    //
    // It needs its own session, and the first attempt at this check is why.
    // Pasting into the scratchpad pane and asserting the lines did not run
    // failed, and the failure was the fixture: that pane runs `sh`, dash never
    // asks for bracketed paste, and tmux's `paste-buffer -p` correctly does not
    // bracket for a pane that never asked. The product did exactly what its own
    // comment promises -- "better rather than airtight" -- and the check was
    // asserting a guarantee that does not exist for that shell.
    //
    // So: a pane that does ask, and `cat -v` so the markers are text rather
    // than sequences the terminal swallows. Same fixture internal/tmux uses,
    // for the same reason. This asserts what the client is actually
    // responsible for -- routing a multi-line block down the paste road
    // instead of typing it -- and leaves what the receiving program does about
    // it to the receiving program.
    const pasteSess = await mkSession(
      ['sh', '-c', "stty -echo -icanon min 1 time 0; printf '\\033[?2004h'; exec cat -v"],
      'paste-target',
    )
    await sleep(1200)
    await openPhoneMenu()
    await page.locator('[data-testid="session-row"]', { hasText: 'paste-target' }).first().click()
    await sleep(1600)

    const pasted = ['ONE', 'TWO', 'THREE'].map((n) => `echo ${n}`).join('\n')
    await compose.fill(pasted)
    // What the box is holding, before anything is concluded from what arrived.
    // The routing turns on this value containing a newline, so a fill that did
    // not deliver them would make the terminal's behaviour correct and the
    // fixture wrong -- which is the mistake this check already made once.
    const filledHasNewline = (await compose.inputValue()).includes(String.fromCharCode(10))
    await page.locator('[data-testid="compose-send"]').click()
    await sleep(1800)
    const pasteTxt = await screenText(page)
    const opened = pasteTxt.includes('^[[200~')
    const closed = pasteTxt.includes('^[[201~')
    if (!filledHasNewline) {
      note('WARN', 'mobile', 'the compose box did not hold the newlines; nothing was measured')
    } else if (!pasteTxt.includes('echo ONE')) {
      note('WARN', 'mobile', 'the block never reached the pane; nothing was measured')
    } else if (!opened || !closed) {
      note('FAIL', 'mobile',
        `a three-line block from the compose box arrived without bracketing ` +
        `(open=${opened} close=${closed}), so it was typed rather than pasted: every ` +
        'newline in it is an Enter, and an agent acts on the first line before it has read ' +
        `the third. Screen tail: ${JSON.stringify(pasteTxt.slice(-200))}`)
    } else {
      note('PASS', 'mobile', 'a multi-line block went down the paste road, bracketed')
    }

    await authed(`/api/sessions/${pasteSess.id}`, { method: 'DELETE' }).catch(() => {})
    await sleep(600)
    await openPhoneMenu()
    await page.locator('[data-testid="session-row"]', { hasText: 'scratchpad' }).first().click()
    await sleep(1200)

    // Put the toggle back. It is sticky, not a one-shot, and leaving it off
    // meant every send after this point in the run arrived without an Enter —
    // so commands piled up unexecuted on the input line while the checks that
    // depended on them reported that the feature under test had failed. The
    // cost of a harness leaving a mode behind is paid by whatever is added
    // after it, which is the worst way to distribute it.
    await newlineBtn.click()
    if ((await newlineBtn.getAttribute('data-on')) !== newlineWas) {
      note('FAIL', 'mobile', 'could not restore the compose box Enter toggle')
    }

    // The keys that matter must be on screen without scrolling. A single
    // scrolling row put y, n and Escape off the left edge, which is exactly
    // the set a phone is there for.
    const primary = await page.locator('[data-testid="key-row-primary"]').boundingBox()
    if (!primary) {
      note('FAIL', 'mobile', 'no primary key row')
    } else {
      for (const label of ['^C', 'y', 'n', 'esc', 'tab', 'ctrl', 'alt', 'enter']) {
        const box = await page.locator(`[data-testid="key-${label}"]`).boundingBox()
        if (!box) {
          note('FAIL', 'mobile', `key ${label} is missing`)
        } else if (box.x < 0 || box.x + box.width > primary.x + primary.width + 1) {
          note('FAIL', 'mobile', `key ${label} is off screen without scrolling`)
        }
      }
    }

    // The second row is allowed to scroll — "losing sight of ~ costs far less
    // than losing sight of Escape" — but allowed to scroll and actually
    // scrollable are different things, and the difference is what the row
    // above already got wrong once: eight keys overflowed a 320px phone, the
    // page did not scroll, and ctrl and alt were simply unreachable.
    //
    // So: the arrows must be there without scrolling, because they are what
    // this row is mostly for, and the last key must be reachable with it.
    const secondary = page.locator('[data-testid="key-row-secondary"]')
    const secBox = await secondary.boundingBox()
    if (!secBox) {
      note('FAIL', 'mobile', 'no secondary key row')
    } else {
      for (const label of ['up', 'down', 'left', 'right']) {
        const box = await page.locator(`[data-testid="key-${label}"]`).boundingBox()
        if (!box) {
          note('FAIL', 'mobile', `key ${label} is missing`)
        } else if (box.x < secBox.x - 1 || box.x + box.width > secBox.x + secBox.width + 1) {
          note('FAIL', 'mobile', `arrow key ${label} needs scrolling to reach`)
        }
      }

      const overflow = await secondary.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        overflowX: getComputedStyle(el).overflowX,
      }))
      if (overflow.scrollWidth > overflow.clientWidth + 1) {
        if (overflow.overflowX !== 'auto' && overflow.overflowX !== 'scroll') {
          note('FAIL', 'mobile',
            `the secondary key row overflows by ${overflow.scrollWidth - overflow.clientWidth}px ` +
            `with overflow-x: ${overflow.overflowX} — the keys past the edge cannot be reached`)
        }
        // Scroll it and check the last key really arrives.
        await secondary.evaluate((el) => { el.scrollLeft = el.scrollWidth })
        await sleep(250)
        const last = await page.locator('[data-testid="key-~"]').boundingBox()
        const after = await secondary.boundingBox()
        if (!last || !after) {
          note('FAIL', 'mobile', 'the last key of the secondary row disappeared when scrolled')
        } else if (last.x + last.width > after.x + after.width + 1 || last.x < after.x - 1) {
          note('FAIL', 'mobile',
            'the secondary key row scrolled to its end and the last key is still not in it')
        }
        await secondary.evaluate((el) => { el.scrollLeft = 0 })
        await sleep(250)
      }
    }

    // Sticky modifiers: tap, then tap what they apply to.
    await page.locator('[data-testid="key-ctrl"]').click()
    const ctrlOn = await page.locator('[data-testid="key-ctrl"]').getAttribute('data-active')
    if (ctrlOn !== 'true') note('FAIL', 'mobile', 'ctrl did not latch')
    await page.locator('[data-testid="key-1"]').click()
    await sleep(400)
    if ((await page.locator('[data-testid="key-ctrl"]').getAttribute('data-active')) !== 'false') {
      note('FAIL', 'mobile', 'ctrl stayed latched after the key it applied to')
    }

    // Arming ctrl and then pressing a key it cannot apply to must not consume
    // it. It used to: every raw sequence cleared both modifiers, so arming
    // ctrl and tapping y sent a plain "y" — a yes to whatever the agent was
    // asking — while the user believed they had just interrupted it.
    await page.locator('[data-testid="key-ctrl"]').click()
    await page.locator('[data-testid="key-esc"]').click()
    await sleep(300)
    if ((await page.locator('[data-testid="key-ctrl"]').getAttribute('data-active')) !== 'true') {
      note('FAIL', 'mobile',
        'ctrl was consumed by a key it cannot modify; the modifier silently did nothing')
    }
    await page.locator('[data-testid="key-ctrl"]').click() // put it back

    // What the above does not prove, said out loud every run rather than left
    // to be rediscovered.
    //
    // Ctrl+C, end to end, from the bar.
    //
    // This used to be a WARN explaining why it could not be tested: ctrl folds
    // the top three bits, so it only changes bytes in 0x40-0x5f, and every key
    // the bar could send through the modifier path — 1 2 3 / - | ~ — falls
    // outside that range. The modifier latched, un-latched, and could not
    // alter a single byte. The one thing anybody wants from a phone when a
    // command has run away had no key to apply to, and saying so every run was
    // not the same as fixing it.
    // Start from a clean prompt. The checks above deliberately leave things
    // on the input line — a stray "1" from the modifier test, an Escape from
    // the one before it — and readline treats Escape as a meta prefix, so the
    // command that follows is swallowed rather than run. The first attempt at
    // this test spent its whole budget waiting for a `sleep` that had never
    // been submitted, and reported it as the interrupt failing.
    await page.locator('[data-testid="key-enter"]').click()
    await sleep(600)

    await compose.fill('sleep 120')
    await page.locator('[data-testid="compose-send"]').click()
    await sleep(1200)
    await page.locator('[data-testid="key-^C"]').click()
    await sleep(600)
    // If the interrupt did not land, the shell is still inside sleep and this
    // sits in its input buffer unexecuted until the sleep ends — well past the
    // window below. So the marker appearing is proof the shell came back.
    const backMark = 'AFTER' + '_INTERRUPT'
    await compose.fill(`echo ${backMark.slice(0, 5)}"${backMark.slice(5)}"`)
    await page.locator('[data-testid="compose-send"]').click()
    let interrupted = false
    for (let i = 0; i < 30; i++) {
      const txt = await screenText(page)
      // Once, not twice. The marker is split across a quote in the command so
      // that the shell's echo of the typed line cannot contain it — which is
      // the whole point of writing it that way, and asking for two occurrences
      // made an assertion that could not pass however well the key worked.
      if ((txt.match(new RegExp(backMark, 'g')) ?? []).length >= 1) { interrupted = true; break }
      await sleep(400)
    }
    if (!interrupted) {
      const shown = (await screenRows(page)).filter((t) => t.trim()).slice(-6)
      note('FAIL', 'mobile',
        'the ^C key did not interrupt a running command; the shell never came back. ' +
        `The terminal's last lines are ${JSON.stringify(shown)}`)
      await page.screenshot({ path: join(SHOTS, 'ctrl-c-failed.png') })
    }

    // A session that wants a human has to be visible from the one screen a
    // phone shows, which is not the list. Marked through the API rather than
    // depending on one left waiting by an earlier step.
    const all = await (await authed('/api/state')).json()
    const victim = all.sessions.find((x) => !x.scratch && x.state !== 'waiting')
    if (!victim) {
      note('WARN', 'mobile', 'no session available to mark as waiting')
    } else {
      await authed(`/api/sessions/${victim.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ state: 'waiting' }),
      })
      let badge = false
      for (let i = 0; i < 25; i++) {
        if (await page.locator('[data-testid="waiting-badge"]').isVisible().catch(() => false)) {
          badge = true
          break
        }
        await sleep(400)
      }
      if (!badge) {
        note('FAIL', 'mobile',
          'no waiting badge on the menu button; on a phone nothing else on screen can say a session needs you')
      }
    }

    await page.screenshot({ path: join(SHOTS, 'mobile.png') })

    // Everything above ran in a narrow window with a mouse attached, which is
    // not a phone. Chromium only reports `(hover: none)` and `(pointer:
    // coarse)` when touch is actually emulated, so any bug that hinges on
    // hover not existing is invisible to a viewport resize. This is a separate
    // context because touch emulation is a property of the context.
    const touchCtx = await browser.newContext({
      serviceWorkers: 'block',
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 3,
      permissions: ['clipboard-read', 'clipboard-write'],
    })
    const touch = await touchCtx.newPage()
    await touch.goto(BASE, { waitUntil: 'networkidle' })
    await touch.locator('[data-testid="auth-username"]').fill(USERNAME)
    await touch.locator('[data-testid="auth-password"]').fill(PASSWORD)
    await touch.locator('[data-testid="auth-submit"]').click()
    await touch.waitForSelector('[data-testid="sidebar"], header', { timeout: 15000 })
    await sleep(1500)

    const pointer = await touch.evaluate(() => ({
      hover: matchMedia('(hover: hover)').matches,
      fine: matchMedia('(pointer: fine)').matches,
    }))
    if (pointer.hover || pointer.fine) {
      note('WARN', 'mobile',
        'touch emulation did not take; the reachability check below is measuring a mouse')
    }

    // The drawer arrives rather than appears. Sampled frame by frame from the
    // click, because the end state is the same with and without the motion and
    // a screenshot after the fact cannot tell them apart: the first frame must
    // be off to the left, the last must be at the edge, and the scrim must
    // start transparent. Then again with reduced motion, where the first frame
    // is already the last.
    {
      const sampleDrawer = () =>
        touch.evaluate(async () => {
          const out = []
          document.querySelector('[data-testid="menu-button"]').click()
          await new Promise((resolve) => {
            let n = 0
            const tick = () => {
              const el = document.querySelector('[data-testid="sidebar"][data-overlay="true"]')
              const scrim = document.querySelector('[data-testid="drawer-scrim"]')
              if (el) {
                out.push({
                  left: Math.round(el.getBoundingClientRect().left),
                  scrim: scrim ? Number(getComputedStyle(scrim).opacity) : 1,
                })
              }
              if (++n < 40) requestAnimationFrame(tick)
              else resolve()
            }
            requestAnimationFrame(tick)
          })
          return out
        })
      const closeDrawer = async () => {
        await touch.locator('[data-testid="drawer-scrim"]').click({ position: { x: 370, y: 400 } })
        await touch.waitForSelector('[data-testid="sidebar"][data-overlay="true"]', { state: 'detached', timeout: 3000 })
          .catch(() => {})
        await sleep(300)
      }
      const moving = await sampleDrawer()
      if (moving.length < 5) {
        note('FAIL', 'drawer', `the drawer produced ${moving.length} frames after the menu button`)
      } else {
        const first = moving[0]
        const last = moving[moving.length - 1]
        const ordered = moving.every((s, i) => i === 0 || s.left >= moving[i - 1].left)
        if (first.left > -100) note('FAIL', 'drawer', `the drawer's first frame is at x=${first.left}; it did not slide in`)
        else if (last.left !== 0) note('FAIL', 'drawer', `the drawer ended at x=${last.left}, not at the edge`)
        else if (!ordered) note('FAIL', 'drawer', `the drawer moved backwards: ${moving.map((s) => s.left).join(',')}`)
        else if (first.scrim > 0.5) note('FAIL', 'drawer', `the scrim's first frame is ${first.scrim} opaque; it popped in`)
        else note('PASS', 'drawer', `the drawer slides from x=${first.left} to the edge and the scrim fades in`)
      }
      await closeDrawer()
      await touch.emulateMedia({ reducedMotion: 'reduce' })
      const still = await sampleDrawer()
      if (still.length === 0 || still[0].left !== 0 || still[0].scrim < 0.99) {
        note('FAIL', 'drawer', `with reduced motion the first frame is ${JSON.stringify(still[0])}; it should already be open`)
      } else {
        note('PASS', 'drawer', 'with reduced motion the drawer is open on the first frame')
      }
      await closeDrawer()
      await touch.emulateMedia({ reducedMotion: 'no-preference' })
    }

    await touch.locator('header button[title^="Projects"]').click()
    await sleep(800)
    // The selected row, which is the one a phone draws these on
    // (Sidebar.tsx, rowControls). This said `.first()` and passed because the
    // first row happened to be selected: the old project drag's release
    // clicked whatever row had slid under the pointer, which made the dragged
    // project the most recently used and kept the list in activity order.
    // A drag no longer clicks anything, and the first row is another project's.
    const touchRow = touch
      .locator('[data-testid="sidebar"][data-overlay="true"] [data-testid="session-row"][aria-current="true"]')
      .first()
    // Pin and kill are revealed on hover, and a phone never hovers. "Pin this
    // to the top of the project" is a feature of the panel, not a nicety, and
    // it was a control you had to know the pixel position of.
    for (const control of ['pin-session', 'kill-session']) {
      const btn = touchRow.locator(`[data-testid="${control}"]`)
      if ((await btn.count()) === 0) {
        note('FAIL', 'mobile', `no ${control} control in the session row at all`)
        continue
      }
      const opacity = await btn.evaluate((el) => getComputedStyle(el).opacity)
      if (Number(opacity) < 0.9) {
        note('FAIL', 'mobile',
          `${control} renders at opacity ${opacity} on a touch screen; it is only revealed by ` +
          'a hover that will never happen')
      }

      // Visible is not the same as hittable. These were 16x16 css pixels
      // twenty-four apart — a 12px icon with two pixels of padding — and one of
      // them kills a running agent. A thumb is about nine millimetres across,
      // which is where the 44px floor comes from; missing kill and hitting pin
      // is harmless, missing pin and hitting kill is not.
      const box = await btn.boundingBox()
      if (!box) {
        note('FAIL', 'mobile', `${control} has no box on a touch screen`)
      } else if (box.width < 40 || box.height < 40) {
        note('FAIL', 'mobile',
          `${control} is ${Math.round(box.width)}x${Math.round(box.height)} css px on a touch ` +
          'screen; a thumb needs 44')
      }
    }
    // The project header carries controls too, and they were missed the first
    // time this was measured because the loop above only looks inside a session
    // row. The grip is the worst of them: reordering is a press-and-hold drag,
    // and it was a sixteen-pixel target.
    for (const control of ['project-grip', 'project-new-shell']) {
      const btn = touch.locator(`[data-testid="sidebar"][data-overlay="true"] [data-testid="${control}"]`).first()
      if ((await btn.count()) === 0) {
        note('FAIL', 'mobile', `no ${control} control in the project header`)
        continue
      }
      const box = await btn.boundingBox()
      if (!box) {
        note('FAIL', 'mobile', `${control} has no box on a touch screen`)
      } else if (box.width < 40 || box.height < 40) {
        note('FAIL', 'mobile',
          `${control} is ${Math.round(box.width)}x${Math.round(box.height)} css px on a touch ` +
          'screen; a thumb needs 44')
      }
    }

    // A session whose title is whatever the agent printed.
    //
    // The title comes from OSC 0/2, so its length is decided by the pane. It
    // is bounded now — 200,000 characters used to reach the database and take
    // the state snapshot from 705 bytes to 200,710, broadcast to every viewer
    // — but the bound is 256, and 256 characters in a 260px sidebar is still a
    // layout question that only a browser can answer.
    {
      const second = (await (await authed('/api/state')).json()).projects
        .find((x) => x.name === 'zzz-second')
      if (second) {
        await authed('/api/sessions', {
          method: 'POST',
          body: JSON.stringify({
            projectId: second.id,
            command: ['sh', '-c',
              'printf "\\033]2;"; head -c 5000 /dev/zero | tr "\\0" A; printf "\\007"; exec sleep 300'],
          }),
        })
        // The poller derives titles on its own schedule; this is two ticks.
        await sleep(5000)
        await page.setViewportSize({ width: 1440, height: 900 })
        await sleep(600)

        const overflowing = await page.evaluate(() => {
          const doc = document.documentElement
          const rows = [...document.querySelectorAll('[data-testid="session-row"]')]
          const wide = rows
            .filter((el) => el.scrollWidth > el.clientWidth + 1)
            .map((el) => ({ text: (el.textContent ?? '').slice(0, 30), scroll: el.scrollWidth, client: el.clientWidth }))
          return { page: doc.scrollWidth - doc.clientWidth, wide }
        })
        if (overflowing.page > 0) {
          note('FAIL', 'title', `a long session title pushed the page ${overflowing.page}px wide`)
        } else {
          note('PASS', 'title', 'a title the pane chose does not widen the page')
        }
        if (overflowing.wide.length > 0) {
          note('FAIL', 'title',
            `${overflowing.wide.length} sidebar rows overflow: ${JSON.stringify(overflowing.wide[0])}`)
        }
        // Bounded in the data as well, not only clipped by CSS: what CSS hides
        // is still in every snapshot pushed to every browser.
        const stored = ((await (await authed('/api/state')).json()).sessions ?? [])
          .filter((x) => x.projectId === second.id)
          .map((x) => (x.title ?? '').length)
        const longest = Math.max(0, ...stored)
        if (longest > 300) {
          note('FAIL', 'title', `a title of ${longest} characters reached the snapshot`)
        } else {
          note('PASS', 'title', `the longest stored title is ${longest} characters`)
        }
      }
    }

    // Removing a project from the panel.
    //
    // You add a project by typing a path into a prompt, and a path that is
    // wrong but happens to exist gives you a project. The endpoint, the CLI
    // and the client method were all there; nothing in the panel called any of
    // them, so the sidebar had no way back out.
    //
    // Driven rather than asserted from the API, because the button only exists
    // on hover — a control that is present but unreachable is the shape of
    // defect this harness exists for.
    {
      const listState = async () => (await (await authed('/api/state')).json())
      const listProjects = async () => (await listState()).projects ?? []
      const doomedProject = (await listProjects()).find((x) => x.name === 'zzz-second')
      if (!doomedProject) {
        note('FAIL', 'projects', 'the second project is missing before the remove is tried')
      } else {
        // Give it sessions, including a scratch terminal under one of them.
        // The confirmation counts what will be killed, and a count nobody has
        // ever checked is a person agreeing to something other than what
        // happens. Empty projects were all this had exercised.
        const doomedMain = await (await authed('/api/sessions', {
          method: 'POST',
          body: JSON.stringify({ projectId: doomedProject.id, command: ['sleep', '300'], title: 'doomed-one' }),
        })).json()
        await authed('/api/sessions', {
          method: 'POST',
          body: JSON.stringify({ projectId: doomedProject.id, command: ['sleep', '300'], title: 'doomed-two' }),
        })
        await authed('/api/sessions', {
          method: 'POST',
          body: JSON.stringify({
            projectId: doomedProject.id, scratch: true, nearSessionId: doomedMain.id,
            command: ['sleep', '300'], title: 'doomed-scratch',
          }),
        })
        await sleep(2000)
        const doomedSessions = ((await listState()).sessions ?? [])
          .filter((x) => x.projectId === doomedProject.id)

        // Earlier sections leave the page wherever they finished; the sidebar
        // only lists projects at a desktop width.
        await page.setViewportSize({ width: 1440, height: 900 })
        await sleep(600)
        const onScreen = await page.$$eval('[data-testid="project-group"]', (els) =>
          els.map((el) => el.textContent?.trim() ?? ''))
        const group = page.locator('[data-testid="project-group"]', { hasText: 'zzz-second' }).first()
        if ((await group.count()) === 0) {
          note('FAIL', 'projects', `no sidebar row for the project to remove; saw ${JSON.stringify(onScreen)}`)
          throw new Error('project row missing')
        }
        await group.hover()
        const remove = group.locator('[data-testid="project-remove"]')
        const reachable = await remove.isVisible().catch(() => false)
        if (!reachable) {
          note('FAIL', 'projects', 'no way to remove a project from the sidebar')
        } else {
          // The confirmation counts what goes and promises what stays. Read it
          // rather than blindly accepting: a count that is wrong here is a
          // person agreeing to something other than what happens.
          //
          // The panel's own dialog, not the browser's. This drove
          // `page.once('dialog')` until window.confirm was replaced, and that
          // listener does not fail when there is no longer a dialog to hear --
          // it simply never fires, the click sits on an unanswered modal, and
          // the assertions below read a page that never changed. The same trap
          // the first-run check fell into over the directory picker.
          await remove.click()
          const asked = await page
            .waitForSelector('[data-testid="confirm-dialog"]', { timeout: 5000 })
            .then(() => true)
            .catch(() => false)
          if (!asked) {
            note('FAIL', 'projects', 'removing a project asked nothing before killing its sessions')
            throw new Error('no confirmation')
          }
          const prompt = [
            await page.locator('[data-testid="confirm-title"]').innerText(),
            await page.locator('[data-testid="confirm-body"]').innerText(),
          ].join('\n')
          // The destructive answer is marked as destructive, and it is not the
          // one the keyboard starts on: a dialog that opens with "kill" focused
          // turns the Enter somebody was already pressing into a confirmation.
          if ((await page.getAttribute('[data-testid="confirm-dialog"]', 'data-destructive')) !== 'true') {
            note('FAIL', 'projects', 'the confirmation does not mark itself destructive')
          }
          const focusedOnSafe = await page.evaluate(() =>
            document.activeElement?.getAttribute('data-testid') === 'confirm-no')
          if (!focusedOnSafe) {
            note('FAIL', 'projects', 'the confirmation opens with the focus on the destructive button')
          }
          await page.screenshot({ path: join(SHOTS, 'confirm.png') })
          // Enter presses what has the focus. It used to confirm from
          // anywhere, so Enter on the highlighted Cancel removed the project
          // -- in all three engines.
          await page.keyboard.press('Enter')
          await sleep(600)
          if (await page.locator('[data-testid="confirm-dialog"]').isVisible().catch(() => false)) {
            note('FAIL', 'projects', 'Enter on the focused Cancel left the confirmation open')
          }
          if (!(await listProjects()).some((x) => x.id === doomedProject.id)) {
            note('FAIL', 'projects', 'Enter on the focused Cancel removed the project')
            throw new Error('cancel confirmed')
          }
          await remove.click()
          await page.waitForSelector('[data-testid="confirm-dialog"]', { timeout: 5000 })
          // And on the destructive button, it confirms: the keyboard can still
          // say yes, it just has to aim.
          await page.locator('[data-testid="confirm-yes"]').focus()
          await page.keyboard.press('Enter')
          await sleep(1500)

          const after = await listProjects()
          if (after.some((x) => x.id === doomedProject.id)) {
            note('FAIL', 'projects', 'the project survived being removed')
          } else {
            note('PASS', 'projects', `removed from the sidebar; confirmation said ${JSON.stringify(prompt.split('\n')[0])}`)
          }

          // The number in the confirmation against the number that actually
          // died. Both are worth failing on: a low count understates what the
          // click destroys, a high one is a panel crying wolf about work it is
          // not going to do.
          const claimed = Number((prompt.match(/Its (\d+) session/) ?? [])[1] ?? 0)
          const gone = (await listState()).sessions ?? []
          const survivors = gone.filter((x) => x.projectId === doomedProject.id)
          if (claimed !== doomedSessions.length) {
            note('FAIL', 'projects',
              `the confirmation offered ${claimed} sessions, the project had ${doomedSessions.length}: ` +
              JSON.stringify(doomedSessions.map((x) => x.title)))
          } else {
            note('PASS', 'projects', `the confirmation counted all ${claimed} sessions, scratch terminals included`)
          }
          if (survivors.length > 0) {
            note('FAIL', 'projects',
              `${survivors.length} sessions outlived the project they belonged to`)
          }
          const liveTmux = execSync(`tmux -L ${SOCKET} ls 2>/dev/null || true`, { encoding: 'utf8' })
          for (const x of doomedSessions) {
            if (liveTmux.includes(x.tmuxName)) {
              note('FAIL', 'projects', `tmux session ${x.tmuxName} outlived the project`)
            }
          }
          const stillListed = await page
            .locator('[data-testid="project-group"]', { hasText: 'zzz-second' })
            .count()
          if (stillListed > 0) {
            note('FAIL', 'projects', 'the sidebar still shows a project that is gone')
          }
          // The confirmation promises the directory is left alone. A panel that
          // deleted somebody's working tree because they tidied their sidebar
          // is the worst thing in this file.
          if (!existsSync(DATA)) {
            note('FAIL', 'projects', 'removing a project deleted the directory it pointed at')
          } else {
            note('PASS', 'projects', 'the directory it pointed at is untouched')
          }
        }
      }
    }

    // A session that stops being valid must take its terminals with it.
    //
    // Authorisation happens once, at the handshake, and the socket then lives
    // for hours. Measured before this was fixed: with the session row deleted,
    // the panel still showed everything, the connection dot still said open,
    // and typing still reached the shell. Signing out, an expiry, and the
    // password change two sections below all had that hole — the last one
    // especially, since deleting other browsers' sessions is the entire point
    // of it.
    //
    // Its own context, so the rest of this run keeps its session.
    const doomedCtx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1024, height: 768 } })
    const doomed = await doomedCtx.newPage()
    await doomed.goto(BASE, { waitUntil: 'domcontentloaded' })
    await doomed.locator('[data-testid="auth-username"]').fill(USERNAME)
    await doomed.locator('[data-testid="auth-password"]').fill(PASSWORD)
    await doomed.locator('[data-testid="auth-submit"]').click()
    const doomedIn = await doomed
      .waitForSelector('[data-layout]', { timeout: 20000 })
      .then(() => true)
      .catch(() => false)
    if (!doomedIn) {
      note('FAIL', 'auth', 'could not sign a second browser in to test session revocation')
    } else {
      await sleep(2000)
      // Invalidate it without the page being told, which is what an expiry
      // looks like from the page's point of view.
      await doomed.evaluate(() => fetch('/api/auth/logout', { method: 'POST' }))
      let cut = false
      for (let i = 0; i < 40; i++) {
        await sleep(500)
        const state = await doomed.evaluate(() => ({
          login: !!document.querySelector('[data-testid="auth-password"]'),
          conn: document.querySelector('[data-testid="connection"]')?.getAttribute('data-status'),
        }))
        if (state.login) { cut = true; break }
      }
      if (!cut) {
        const shown = await doomed.evaluate(() => ({
          conn: document.querySelector('[data-testid="connection"]')?.getAttribute('data-status'),
          rows: document.querySelectorAll('[data-testid="session-row"]').length,
        }))
        note('FAIL', 'auth',
          'twenty seconds after its session was destroyed the browser is still in the panel: ' +
          JSON.stringify(shown))
      }
      await doomedCtx.close()
    }

    // Every field a finger can focus must be at least 16px.
    //
    // iOS Safari zooms the page when a focused input's text is smaller than
    // that, and has ignored `user-scalable=no` since iOS 10 — so no meta tag
    // prevents it (index.html no longer tries), and nothing zooms back.
    // Every field here was 12 or 13px, the compose box included, which is the
    // main way to type on a phone.
    await touch.locator('[data-testid="compose-input"]').click().catch(() => {})
    const smallFields = await touch.evaluate(() =>
      [...document.querySelectorAll('input, textarea')]
        .filter((el) => el.offsetParent !== null)
        .map((el) => ({
          id: el.getAttribute('data-testid') ?? el.tagName.toLowerCase(),
          px: Math.round(parseFloat(getComputedStyle(el).fontSize)),
        }))
        .filter((f) => f.px < 16),
    )
    if (smallFields.length > 0) {
      note('FAIL', 'mobile',
        `fields a finger will focus are under 16px, so iOS magnifies the page when they are ` +
        `tapped and does not put it back: ${JSON.stringify(smallFields)}`)
    }

    // Renaming, with a finger.
    //
    // "Double click to rename" is what the label said, and on a narrow screen
    // the list is an overlay that closes when you choose a session — so the
    // first tap of a double tap dismisses the thing being tapped and the
    // second never arrives. Renaming from a phone was not awkward, it was
    // impossible, and the tooltip promising otherwise is only visible with a
    // mouse.
    //
    // Driven through CDP because this is our own gesture: Playwright's tap()
    // helper cannot express "hold still for six hundred milliseconds".
    const nameEl = touch
      .locator('[data-testid="sidebar"][data-overlay="true"] [data-testid="session-row"] [data-testid="inline-name"]')
      .first()
    const nameBox = await nameEl.boundingBox()
    if (!nameBox) {
      note('FAIL', 'mobile', 'no session name to press and hold')
    } else {
      const cdp = await touchCtx.newCDPSession(touch)
      const cx = nameBox.x + nameBox.width / 2
      const cy = nameBox.y + nameBox.height / 2
      const point = { touchPoints: [{ x: cx, y: cy, radiusX: 8, radiusY: 8, force: 1, id: 1 }] }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', ...point })
      await sleep(800)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await sleep(600)
      const editing = await touch
        .locator('[data-testid="sidebar"][data-overlay="true"] input')
        .count()
      if (editing === 0) {
        note('FAIL', 'mobile', 'pressing and holding a session name does not start a rename')
      }
      // And the press must not double as a selection: choosing a session
      // closes the drawer, which would take the input away in the same
      // gesture that opened it.
      const stillOpen = await touch
        .locator('[data-testid="sidebar"][data-overlay="true"]')
        .count()
      if (stillOpen === 0) {
        note('FAIL', 'mobile',
          'the long press also selected the session, so the drawer closed and took the rename ' +
          'input with it')
      }
      await touch.keyboard.press('Escape')
      await sleep(300)
    }

    await scanUnreachable(touch, 'the phone drawer')
    await scanTapTargets(touch, 'the phone drawer', 8)
    await scanFaded(touch, 'the phone drawer')
    await scanNames(touch, 'the phone drawer')
    await touch.screenshot({ path: join(SHOTS, 'mobile-drawer.png') })

    // The settings dialog on a phone.
    //
    // It is reachable here, and the rule the panel holds itself to is that the
    // set of controls does not change with the viewport (components/chrome.ts,
    // and the complaint that produced it). The rail may lie down and scroll
    // sideways at 390px; it may not drop a group, and it may not fold back
    // into one long page, which is the thing this restructure exists to end.
    //
    // The drawer is open from the long-press check above and covers the header
    // the gear is in, so it is closed through its own control first — and
    // opened again at the end, because what follows this expects it open.
    {
      await touch
        .locator('[data-testid="sidebar"][data-overlay="true"] header button')
        .first()
        .click({ timeout: 3000 })
        .catch(() => {})
      await sleep(400)
      await touch.locator('[data-testid="settings-open"]').click()
      await sleep(900)
      if (!(await touch.locator('[data-testid="settings"]').isVisible().catch(() => false))) {
        note('FAIL', 'mobile', 'the settings dialog does not open on a phone')
      } else {
        const tabs = touch.locator('[data-testid="settings-rail"] [role="tab"]')
        const count = await tabs.count()
        if (count !== 7) {
          note('FAIL', 'mobile',
            `the settings rail has ${count} groups on a phone and 7 on a laptop; a control set ` +
            'that changes with the viewport is the complaint chrome.ts exists for')
        }
        // The way to the sharing page is on the rail too, and on a phone the
        // rail is a row: the last thing in it is the one that scrolls off.
        {
          const link = touch.locator('[data-testid="settings-sharing-link"]')
          await link.scrollIntoViewIfNeeded().catch(() => {})
          const box = await link.boundingBox()
          const v = touch.viewportSize()
          if (!box || box.x < -1 || box.x + box.width > v.width + 1) {
            note('FAIL', 'mobile',
              `the sharing link cannot be brought on screen at ${v.width}px: ${JSON.stringify(box)}`)
          }
        }
        const view = touch.viewportSize()
        const ids = []
        for (let i = 0; i < count; i++) {
          const tab = tabs.nth(i)
          ids.push(await tab.getAttribute('data-testid'))
          await tab.scrollIntoViewIfNeeded().catch(() => {})
          const box = await tab.boundingBox()
          const inside =
            box && box.x >= -1 && box.x + box.width <= view.width + 1 &&
            box.y >= -1 && box.y + box.height <= view.height + 1
          if (!inside) {
            note('FAIL', 'mobile',
              `${ids[i]} cannot be brought on screen at ${view.width}px: ${JSON.stringify(box)}`)
          }
        }
        // And pressing one moves the dialog, rather than scrolling a page that
        // has everything on it.
        const last = ids[ids.length - 1]?.replace('settings-group-', '')
        if (last) await settingsGroup(touch, last)
        await touch.screenshot({ path: join(SHOTS, 'mobile-settings.png') })
        await touch.locator('[data-testid="settings-close"]').click()
        await sleep(300)
      }
      await touch.locator('[data-testid="menu-button"]').click()
      await sleep(600)
    }

    // The two phone shapes nothing had ever been measured at.
    //
    // 390x844 is one phone. The checks all ran at that one size, and both of
    // these were broken at sizes just as common.
    for (const shape of [
      // The narrowest phone still in use. Eight keys at the 44px a thumb needs
      // come to 380px, which does not fit here — the row overflowed by 56 and
      // the page does not scroll, so `ctrl` and `alt` could not be pressed at
      // all. Widening the touch targets is what broke it, which is the sort of
      // thing a fix does when it is only ever measured at one width.
      { name: '320 wide', w: 320, h: 568 },
      // A phone held sideways. The layout switch was on width alone, and 844
      // is wide — so rotating the phone produced the *desktop* layout: a 260px
      // sidebar, the right panel, the bottom strip, and a six-line terminal,
      // with no compose box and no key bar. Turning a phone sideways is
      // something people do to see more of a terminal.
      { name: 'landscape', w: 844, h: 390 },
    ]) {
      const ctx2 = await browser.newContext({
      serviceWorkers: 'block',
        viewport: { width: shape.w, height: shape.h },
        hasTouch: true,
        isMobile: true,
      })
      const p2 = await ctx2.newPage()
      await p2.goto(BASE, { waitUntil: 'domcontentloaded' })
      await p2.locator('[data-testid="auth-username"]').fill(USERNAME)
      // PASSWORD, not NEW_PASSWORD: the section that changes it runs later in
      // this file. If that ever moves above here, the assertions below start
      // reporting "the null layout", which is this check saying it never got
      // past the sign-in page rather than anything about the layout.
      await p2.locator('[data-testid="auth-password"]').fill(PASSWORD)
      await p2.locator('[data-testid="auth-submit"]').click()
      const signedIn = await p2
        .waitForSelector('[data-layout]', { timeout: 20000 })
        .then(() => true)
        .catch(() => false)
      if (!signedIn) {
        note('FAIL', 'mobile', `could not sign in at ${shape.name} to measure the layout`)
        await ctx2.close()
        continue
      }
      await sleep(2500)

      const m = await p2.evaluate(() => {
        const row = document.querySelector('[data-testid="key-row-primary"]')
        // How many lines the row actually occupies.
        //
        // Not scrollWidth: the row wraps rather than overflowing, so the
        // overflow measurement below is 0 whether it is on one line or three.
        // That is why a ninth key shipped and put a single `alt` alone on a
        // second line -- 「第二航之后一个alt 就很诡异」 -- with every assertion
        // here green. Distinct offsetTop is the thing that was not being
        // looked at.
        const keys = row ? [...row.children] : []
        // Keys per line, not just how many lines.
        //
        // Wrapping at 320 is deliberate and documented -- eight keys at the
        // 44px a thumb needs come to 380px -- so "more than one line" is the
        // wrong thing to forbid. What is wrong is a line with one key on it,
        // which is what a ninth key produced: eight and then a lone `alt`,
        // read as a broken layout rather than a second row.
        const perLine = {}
        for (const k of keys) perLine[k.offsetTop] = (perLine[k.offsetTop] ?? 0) + 1
        const counts = Object.values(perLine)
        return {
          layout: document.querySelector('[data-layout]')?.getAttribute('data-layout') ?? null,
          hidden: row ? row.scrollWidth - row.clientWidth : null,
          keys: keys.length,
          lines: counts.length,
          orphan: counts.length > 1 && counts.some((n) => n < 2),
          counts,
          compose: !!document.querySelector('[data-testid="compose-input"]'),
          bar: !!document.querySelector('[data-testid="key-bar"]'),
        }
      })
      if (m.layout !== 'narrow') {
        note('FAIL', 'mobile',
          `at ${shape.name} the panel uses the ${m.layout} layout; a touch screen this size has ` +
          'no keyboard and no room for a sidebar and two panels')
      }
      if (!m.compose || !m.bar) {
        note('FAIL', 'mobile',
          `at ${shape.name} there is ${m.compose ? '' : 'no compose box'}${!m.compose && !m.bar ? ' and ' : ''}${m.bar ? '' : 'no key bar'}`)
      }
      if (m.hidden === null) {
        note('FAIL', 'mobile', `at ${shape.name} there is no primary key row`)
      } else if (m.hidden > 0) {
        note('FAIL', 'mobile',
          `at ${shape.name} the primary key row hides ${m.hidden}px of keys, and the page does ` +
          'not scroll, so they cannot be pressed')
      } else if (m.orphan) {
        // Wrapping is not hiding, and it is still wrong. The row is the keys
        // an agent conversation needs; a stray one alone on a second line
        // reads as a broken layout rather than as a design, and every key
        // added to this row costs 44px of a screen that has to show a
        // terminal.
        note('FAIL', 'mobile',
          `at ${shape.name} the primary key row wraps to ${JSON.stringify(m.counts)} keys per line. ` +
          'A line with one key on it reads as a broken layout; move one to the secondary row.')
      } else {
        note('PASS', 'mobile',
          `${m.keys} primary keys at ${shape.name}, ${JSON.stringify(m.counts)} per line`)
      }
      await scanUnreachable(p2, `a ${shape.name} phone`)
      await scanTapTargets(p2, `a ${shape.name} phone`)
      await scanFaded(p2, `a ${shape.name} phone`)
      await p2.screenshot({ path: join(SHOTS, `phone-${shape.w}x${shape.h}.png`) })
      await ctx2.close()
    }

    // A fresh context has no remembered session and lands on whichever is
    // first — which was htop, so the compose box was typing into a TUI.
    // Choose the shell deliberately; selecting also closes the drawer.
    await touch
      .locator('[data-testid="sidebar"][data-overlay="true"] [data-testid="session-row"]',
        { hasText: 'scratchpad' })
      .first()
      .click()
    await sleep(2500)

    // ── copying terminal text with a finger ────────────────────────────────
    // This was asked for by name and had no test at all. It cannot be checked
    // through the browser's own selection: headless Chromium performs no
    // native touch text selection, and a probe using it reports failure over
    // ordinary page text too — so it would have "found" a bug in any
    // implementation, correct or not. The gesture is ours, so it can be driven
    // directly.
    await touch.evaluate(() => {
      const el = document.querySelector('.xterm-helper-textarea')
      if (el instanceof HTMLTextAreaElement) el.blur()
    })
    const marker = 'FINGER' + '_COPY_TARGET'
    // A throwaway line first. The key bar check above leaves a stray "1" at
    // the prompt, and appending to it turned the marker command into
    // "1echo ..." — the sort of thing that reads as a broken feature when it
    // is a dirty prompt.
    await touch.locator('[data-testid="compose-input"]').fill('true')
    await touch.locator('[data-testid="compose-send"]').click()
    await sleep(700)
    await touch.locator('[data-testid="compose-input"]').fill(`echo ${marker.slice(0, 6)}"${marker.slice(6)}"`)
    await touch.locator('[data-testid="compose-send"]').click()
    let markerBox = null
    for (let i = 0; i < 30; i++) {
      // Where the marker is, computed rather than looked up.
      //
      // This used to find the row element and ask it. Under the renderer that
      // ships there is no row element -- the screen is a canvas -- and pinning
      // this one context to the DOM renderer to keep the lookup working meant
      // the phone paths were only ever checked against a renderer nobody runs.
      // That hid a real defect: the touch layer measured `.xterm-rows` too, so
      // dragging scrolled zero rows on every real phone.
      //
      // The screen's box and the row's index in the viewport are enough.
      markerBox = await touch.evaluate((needle) => {
        const rows = window.vibepanelScreen?.() ?? []
        const i = rows.findIndex((r) => r.includes(needle))
        if (i < 0) return null
        const screen = document.querySelector('.xterm-screen')
        if (!screen) return null
        const r = screen.getBoundingClientRect()
        const h = r.height / rows.length
        return { x: r.x, y: r.y + i * h, w: r.width, h }
      }, marker)
      if (markerBox) break
      await sleep(400)
    }
    if (!markerBox) {
      const shown = (await screenRows(touch)).filter((t) => t.trim()).slice(-6)
      note('FAIL', 'mobile',
        `the phone could not send a command through the compose box; the terminal's last ` +
        `lines are ${JSON.stringify(shown)}`)
    } else {
      const cdp = await touchCtx.newCDPSession(touch)
      const y = markerBox.y + markerBox.h / 2
      const at = (x) => ({ touchPoints: [{ x, y, radiusX: 8, radiusY: 8, force: 1, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', ...at(markerBox.x + 2) })
      // Longer than the hold threshold, or this is a scroll.
      await sleep(700)
      // Past the end of the text: dragging off the edge is how anyone selects
      // to the end of a line, and it must clamp rather than throw.
      for (let x = markerBox.x + 2; x < markerBox.x + markerBox.w + 40; x += 12) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', ...at(x) })
        await sleep(25)
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await sleep(500)

      const bar = await touch.locator('[data-testid="selection-bar"]').isVisible().catch(() => false)
      if (!bar) {
        note('FAIL', 'mobile',
          'pressing and holding on terminal text selected nothing; there is no way to copy ' +
          'from a phone')
      } else {
        const selected = await touch.evaluate(() => {
          const el = [...document.querySelectorAll('[data-testid="selection-bar"] span')][0]
          return el?.textContent ?? ''
        })
        if (!/\d+ characters selected/.test(selected)) {
          note('FAIL', 'mobile', `the selection bar reads ${JSON.stringify(selected)}`)
        }
        await touch.screenshot({ path: join(SHOTS, 'touch-selection.png') })
        await touch.locator('[data-testid="selection-copy"]').click()
        await sleep(400)
        const clip = await touch.evaluate(() => navigator.clipboard.readText().catch(() => ''))
        if (!clip.includes(marker)) {
          note('FAIL', 'mobile',
            `the copy button put ${JSON.stringify(clip.slice(0, 60))} on the clipboard, not the ` +
            'selected line')
        }
        // Tapping away has to dismiss it, or the bar sits over the key bar
        // forever.
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          ...at(markerBox.x + 2),
        })
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        await sleep(500)
        if (await touch.locator('[data-testid="selection-bar"]').isVisible().catch(() => false)) {
          note('FAIL', 'mobile', 'a tap elsewhere did not dismiss the selection bar')
        }
      }
    }
    // Scrolling back with a finger.
    //
    // tmux keeps 20,000 lines per session. Until the alternate screen was
    // taken out of the embedded config there was no scrollback to reach at
    // all; now there is, and on a phone nothing could still reach it. xterm's
    // scrollable element listens for wheel events, which a touchscreen never
    // sends, and the panel's own pgup key sends ESC[5~, which a shell ignores.
    // Measured with 269 lines behind the screen: wheel 269 -> 268, drag
    // 268 -> 268, pgup 268 -> 268.
    {
      const shown = await touch.locator('[data-testid="session-title"]').innerText().catch(() => '')
      const sess = ((await (await authed('/api/state')).json()).sessions ?? [])
        .find((x) => (x.title ?? '') === shown.trim())
      if (!sess) {
        note('WARN', 'mobile', `could not tell which session the phone is showing (${JSON.stringify(shown)})`)
      } else {
        execSync(
          `tmux -L ${SOCKET} send-keys -t '=${sess.tmuxName}:' ` +
          `'i=1; while [ $i -le 400 ]; do echo TOUCH_$i; i=$((i+1)); done' Enter`)
        const rowsOf = async () => (await screenRows(touch)).map((r) => r.trim())
        // Wait for the burst to have arrived. Measuring a picture that is still
        // moving is what made the first version of the desktop check pass one
        // run in three.
        let arrived = false
        for (let i = 0; i < 40; i++) {
          if ((await rowsOf()).some((r) => r.includes('TOUCH_400'))) { arrived = true; break }
          await sleep(500)
        }
        if (!arrived) {
          note('WARN', 'mobile', 'the burst never finished arriving; not measuring a moving picture')
        } else {
          await sleep(1200)
          const lineNo = (rows) => {
            const first = rows.find((r) => r)
            return Number((/TOUCH_(\d+)/.exec(first ?? '') ?? [])[1] ?? NaN)
          }
          const before = lineNo(await rowsOf())
          const tbox = await touch.locator('.xterm-screen').boundingBox()
          if (!tbox || !Number.isFinite(before)) {
            note('WARN', 'mobile', 'no terminal box to drag on')
          } else {
            const cdp2 = await touchCtx.newCDPSession(touch)
            const x = tbox.x + tbox.width / 2
            const y0 = tbox.y + 60
            const pt = (y) => ({ touchPoints: [{ x, y, radiusX: 8, radiusY: 8, force: 1, id: 1 }] })
            await cdp2.send('Input.dispatchTouchEvent', { type: 'touchStart', ...pt(y0) })
            // Faster than the hold threshold, or this becomes a selection.
            for (let i = 1; i <= 24; i++) {
              await cdp2.send('Input.dispatchTouchEvent', { type: 'touchMove', ...pt(y0 + i * 20) })
              await sleep(8)
            }
            await cdp2.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
            // Poll rather than read once after a fixed sleep.
            //
            // This failed twice in nine runs on trees where the change under
            // test was nowhere near it, both times reporting the top line as
            // "unreadable" -- lineNo returning NaN because the row it read was
            // mid-repaint, not because the scroll had not happened. A check
            // that fails one run in five teaches people to run it again
            // instead of looking, and the whole argument for these browser
            // checks is that a FAIL here means something.
            //
            // Keeping the last readable value separately matters for the same
            // reason: when this does fail for real, "now TOUCH_368" says the
            // scroll did not move, and "never readable" says something else
            // is wrong. The old message could not tell those apart.
            let after = NaN
            let lastReadable = NaN
            for (let i = 0; i < 20; i++) {
              after = lineNo(await rowsOf())
              if (Number.isFinite(after)) lastReadable = after
              if (Number.isFinite(after) && after < before) break
              await sleep(250)
            }
            if (!Number.isFinite(after) || after >= before) {
              note('FAIL', 'mobile',
                `dragging down did not scroll back within five seconds: top line was ` +
                `TOUCH_${before}, ` +
                `${Number.isFinite(lastReadable) ? `last readable TOUCH_${lastReadable}` : 'never readable'}. ` +
                'tmux keeps the history and a phone cannot reach it.')
            } else {
              note('PASS', 'mobile', `a finger scrolled back from TOUCH_${before} to TOUCH_${after}`)
            }

            // The other half of the same gesture: a full-screen application
            // gets the swipe itself.
            //
            // Everything above drags on a shell, which is the `buffer` path.
            // The path that broke is `wheel`, and it broke by being ordered
            // behind `buffer`: a swipe scrolled the panel's own buffer instead
            // of telling the application, and for a full-screen app that
            // buffer holds half-drawn frames rather than a transcript.
            // 「往上滑直接变成 html」.
            //
            // Proved at the pty, not in the browser. The pane turns on SGR
            // mouse reporting and echoes what it receives through `cat -v`, so
            // a wheel report lands on screen as a readable ^[[<65;...M. If the
            // panel had scrolled its own buffer, nothing would reach the
            // process and nothing would appear.
            {
              execSync(
                `tmux -L ${SOCKET} send-keys -t '=${sess.tmuxName}:' ` +
                `"printf '\\033[?1006h\\033[?1003h'; cat -v" Enter`)
              await sleep(1200)
              // Reload first. The drag above left this view scrolled back, so
              // the live tail -- where `cat -v` is echoing -- is off screen,
              // and the first version of this check read three old TOUCH_ lines
              // and called the feature broken. Terminal.tsx scrolls to the
              // bottom on mount, which is the only handle there is: the debug
              // hook returns rows and deliberately cannot write.
              await touch.reload({ waitUntil: 'networkidle' })
              await sleep(3000)
              const wbox = await touch.locator('.xterm-screen').boundingBox()
              if (!wbox) {
                note('WARN', 'mobile', 'no terminal after reload; the wheel path is unchecked')
              } else {
                const cdp3 = await touchCtx.newCDPSession(touch)
                const wx = wbox.x + wbox.width / 2
                const wy = wbox.y + wbox.height - 80
                const wpt = (y) => ({ touchPoints: [{ x: wx, y, radiusX: 8, radiusY: 8, force: 1, id: 1 }] })
                await cdp3.send('Input.dispatchTouchEvent', { type: 'touchStart', ...wpt(wy) })
                for (let i = 1; i <= 24; i++) {
                  await cdp3.send('Input.dispatchTouchEvent', { type: 'touchMove', ...wpt(wy - i * 12) })
                  await sleep(8)
                }
                await cdp3.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })

                let sawWheel = ''
                for (let i = 0; i < 16; i++) {
                  await sleep(300)
                  const text = (await screenRows(touch)).map((r) => r.trim()).join(' ')
                  // ^[[< then a button number; 64 and 65 are wheel up and down.
                  const hit = /\^\[\[<6[45];\d+;\d+M/.exec(text)
                  if (hit) { sawWheel = hit[0]; break }
                }
                if (sawWheel) {
                  note('PASS', 'mobile', `a swipe reached the application as ${sawWheel}`)
                } else {
                  const tail = (await screenRows(touch)).map((r) => r.trim()).filter((r) => r).slice(-3)
                  note('FAIL', 'mobile',
                    'a swipe over a mouse-reporting pane sent it nothing, so the panel kept ' +
                    'the gesture; for a full-screen app its buffer is half-drawn frames. ' +
                    `Screen tail: ${JSON.stringify(tail.join(' | ').slice(0, 160))}`)
                }
              }
              // Put the pane back, or every check after this is looking at one
              // in raw mode with mouse reporting on.
              execSync(`tmux -L ${SOCKET} send-keys -t '=${sess.tmuxName}:' C-c`)
              await sleep(300)
              execSync(
                `tmux -L ${SOCKET} send-keys -t '=${sess.tmuxName}:' ` +
                `"printf '\\033[?1003l\\033[?1006l'" Enter`)
              await sleep(500)
            }

            // The third road: a full-screen program that never asked for the
            // mouse (issue #19). The swipe reaches it as arrow keys, and only
            // because tmux says the pane is on its alternate screen -- nothing
            // in the stream does -- so this waits for that word to arrive
            // before touching anything. `cat -v` under a tty that echoes shows
            // an arrow as ^[[A or ^[OA; the panel scrolling its own buffer
            // instead puts nothing there.
            {
              execSync(
                `tmux -L ${SOCKET} send-keys -t '=${sess.tmuxName}:' ` +
                `"printf '\\033[?1049h'; cat -v" Enter`)
              const flagged = await touch
                .waitForSelector('[data-fullscreen="true"]', { timeout: 10000 })
                .then(() => true)
                .catch(() => false)
              const abox = await touch.locator('.xterm-screen').boundingBox()
              if (!flagged || !abox) {
                note('WARN', 'mobile',
                  `the pane never reported full screen (${flagged}, ${!!abox}); the arrow path is unchecked`)
              } else {
                const cdp4 = await touchCtx.newCDPSession(touch)
                const ax = abox.x + abox.width / 2
                const ay = abox.y + abox.height - 80
                const apt = (y) => ({ touchPoints: [{ x: ax, y, radiusX: 8, radiusY: 8, force: 1, id: 1 }] })
                await cdp4.send('Input.dispatchTouchEvent', { type: 'touchStart', ...apt(ay) })
                for (let i = 1; i <= 24; i++) {
                  await cdp4.send('Input.dispatchTouchEvent', { type: 'touchMove', ...apt(ay - i * 12) })
                  await sleep(8)
                }
                await cdp4.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
                let sawArrow = ''
                for (let i = 0; i < 16; i++) {
                  await sleep(300)
                  const text = (await screenRows(touch)).map((r) => r.trim()).join(' ')
                  const hit = /\^\[[[O][AB]/.exec(text)
                  if (hit) { sawArrow = hit[0]; break }
                }
                if (sawArrow) {
                  note('PASS', 'mobile', `a swipe reached a full-screen program without the mouse as ${sawArrow}`)
                } else {
                  const tail = (await screenRows(touch)).map((r) => r.trim()).filter((r) => r).slice(-3)
                  note('FAIL', 'mobile',
                    'a swipe over a full-screen program that did not ask for the mouse sent it ' +
                    `nothing. Screen tail: ${JSON.stringify(tail.join(' | ').slice(0, 160))}`)
                }
              }
              execSync(`tmux -L ${SOCKET} send-keys -t '=${sess.tmuxName}:' C-c`)
              await sleep(300)
              execSync(
                `tmux -L ${SOCKET} send-keys -t '=${sess.tmuxName}:' "printf '\\033[?1049l'" Enter`)
              await sleep(500)
            }

            // And the CSS that makes the gesture above work on a real phone,
            // which this check cannot otherwise see.
            //
            // attachTouchSelection waits for the finger to pass a slop
            // threshold before deciding the drag is a scroll and calling
            // preventDefault. A real browser has by then handed the gesture to
            // the compositor: every touchmove after that is cancelable:false,
            // preventDefault does nothing, and the terminal does not move.
            // Synthesised touches go straight to the main thread and stay
            // cancelable forever, so the drag above passes either way. It
            // shipped broken and was found by hand.
            // The host xterm was mounted into, which is the element the
            // touch handlers are attached to.
            const touchAction = await touch
              .evaluate(() => {
                const x = document.querySelector('.xterm')
                const host = x?.parentElement
                return host ? getComputedStyle(host).touchAction : 'no terminal'
              })
              .catch(() => 'unreadable')
            if (touchAction !== 'none') {
              note('FAIL', 'mobile',
                `the terminal declares touch-action: ${touchAction}. It has to be none, or the ` +
                'browser claims the vertical pan before the scroll handler decides and dragging ' +
                'does nothing on a phone -- which this check cannot reproduce with synthetic touches.')
            } else {
              note('PASS', 'mobile', 'the terminal leaves the vertical pan to the scroll handler')
            }
            await touch.screenshot({ path: join(SHOTS, 'touch-scrollback.png') })
          }
        }
      }
    }

    await touchCtx.close()
  }

  // ── what a first-time visitor actually sees ──────────────────────────────
  // ── a browser that cannot run the panel is told so ──────────────────────
  // The boot dot used to spin forever: too old an engine, or a bundle it
  // could not parse, and nothing said why. index.html checks in a classic
  // script and says it in place of the dot.
  {
    const oldCtx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1024, height: 768 } })
    await oldCtx.addInitScript(() => {
      const real = CSS.supports.bind(CSS)
      CSS.supports = (...a) => (String(a[0]).includes('container-type') ? false : real(...a))
    })
    const old = await oldCtx.newPage()
    await old.goto(BASE, { waitUntil: 'load' })
    await sleep(2500)
    const said = await old.locator('[data-testid="boot-unsupported"]').isVisible().catch(() => false)
    const drew = await old.locator('[data-testid="auth-username"], [data-testid="sidebar"]').count()
    if (!said) note('FAIL', 'boot', 'a browser without container queries is not told it is too old')
    if (drew > 0) note('FAIL', 'boot', 'the app started over the too-old message in a browser that cannot lay it out')
    await oldCtx.close()

    const brokenCtx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1024, height: 768 } })
    await brokenCtx.route(/\/assets\/index-[^/]*\.js$/, (r) =>
      r.fulfill({ status: 200, contentType: 'text/javascript', body: 'this is not javascript (' }))
    const broken = await brokenCtx.newPage()
    await broken.goto(BASE, { waitUntil: 'load' })
    await sleep(2500)
    if (!(await broken.locator('[data-testid="boot-failed"] button').isVisible().catch(() => false))) {
      note('FAIL', 'boot', 'a bundle that does not parse leaves the loading dot spinning with nothing said')
    }
    await brokenCtx.close()
    if (said && drew === 0) note('PASS', 'boot', 'too old and failed to start are both said, in place of the dot')
  }

  // Everything above runs in a context that has been clicking panels open for
  // several minutes. A new browser has no localStorage, and that is the state
  // every real user starts in — the one state the harness had never measured.
  const freshCtx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } })
  const first = await freshCtx.newPage()
  await first.goto(BASE, { waitUntil: 'networkidle' })
  await first.locator('[data-testid="auth-username"]').fill(USERNAME)
  await first.locator('[data-testid="auth-password"]').fill(PASSWORD)
  await first.locator('[data-testid="auth-submit"]').click()
  await first.waitForSelector('[data-testid="sidebar"]', { timeout: 15000 })
  await sleep(2500)
  for (const [id, what] of [
    ['right-panel', 'the files and notes tabs, and the dock under both'],
    ['bottom-terminals', 'the terminal strip'],
  ]) {
    if (!(await first.locator(`[data-testid="${id}"]`).isVisible().catch(() => false))) {
      note('FAIL', 'first-run',
        `${what} is not on screen for a visitor with no stored preferences; ` +
        'a remembered size of zero and never having chosen one are being treated alike')
    }
  }
  await first.screenshot({ path: join(SHOTS, 'first-run.png') })
  await freshCtx.close()

  // ── copying inside tmux ──────────────────────────────────────────────────
  // The panel's answer to the shim the old setup used: tmux forwards OSC 52 to
  // its client, the panel pushes it to the system clipboard. That write is not
  // inside a user gesture, and browsers refuse those — so the interesting case
  // is not the happy path but what the user is told when it is refused.
  await page.setViewportSize({ width: 1440, height: 900 })
  await sleep(500)
  const clipText = 'COPIED' + '_INSIDE_TMUX'
  const b64 = Buffer.from(clipText).toString('base64')
  const emitOSC52 = async (target) => {
    execSync(
      `tmux -L ${SOCKET} send-keys -t '=${target}:' ` +
        JSON.stringify(`printf '\\033]52;c;${b64}\\007'`) +
        ' Enter',
    )
  }
  const shellSession = (await (await authed('/api/state')).json()).sessions.find(
    (x) => x.title === 'scratchpad',
  )
  if (!shellSession) {
    note('WARN', 'clipboard', 'no shell session to copy from')
  } else {
    // This context was granted clipboard-write, so the write goes through and
    // nothing should be offered.
    await emitOSC52(shellSession.tmuxName)
    await sleep(2000)
    if (await page.locator('[data-testid="clipboard-offer"]').isVisible().catch(() => false)) {
      note('FAIL', 'clipboard',
        'the panel offered a manual copy even though the clipboard write succeeded')
    }
    const onClip = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''))
    if (!onClip.includes('COPIED')) {
      note('FAIL', 'clipboard',
        `a copy inside tmux did not reach the clipboard; it holds ${JSON.stringify(onClip.slice(0, 60))}`)
    }

    // And a context in the state a real browser starts in: no clipboard
    // permission, so the write is refused. Silently doing nothing here is the
    // bug this checks for.
    const plainCtx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1200, height: 800 } })
    const plain = await plainCtx.newPage()
    await plain.goto(BASE, { waitUntil: 'networkidle' })
    await plain.locator('[data-testid="auth-username"]').fill(USERNAME)
    await plain.locator('[data-testid="auth-password"]').fill(PASSWORD)
    await plain.locator('[data-testid="auth-submit"]').click()
    await plain.waitForSelector('[data-testid="sidebar"]', { timeout: 15000 })
    await plain
      .locator('[data-testid="session-row"]', { hasText: 'scratchpad' })
      .first()
      .click()
    await sleep(2500)
    await emitOSC52(shellSession.tmuxName)
    let offered = false
    for (let i = 0; i < 20; i++) {
      if (await plain.locator('[data-testid="clipboard-offer"]').isVisible().catch(() => false)) {
        offered = true
        break
      }
      await sleep(400)
    }
    if (!offered) {
      note('FAIL', 'clipboard',
        'the browser refused the clipboard write and the panel said nothing; a copy inside ' +
        'tmux vanishes with no indication')
    } else {
      await plain.screenshot({ path: join(SHOTS, 'clipboard-offer.png') })
      await plain.locator('[data-testid="clipboard-offer"]').click()
      await sleep(600)
      if (await plain.locator('[data-testid="clipboard-offer"]').isVisible().catch(() => false)) {
        note('FAIL', 'clipboard', 'the offer stayed on screen after being taken')
      }
    }
    await plainCtx.close()
  }

  // ── A terminal rebuilt by a layout change is shown again ─────────────────
  //
  // The phone sections above change touchSelect, which rebuilds every mounted
  // terminal and subscribes it afresh. Its load state lived in refs that
  // outlived the rebuild, so the new terminal was covered for its replay and
  // never uncovered: invisible, and every click landing on the container. It
  // surfaced here as a click timing out. Asked directly, after the load has
  // had long enough to finish.
  {
    await page.locator('[data-testid="session-row"]', { hasText: 'scratchpad' }).first().click()
    await sleep(4000)
    const covered = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="main-terminal"] .xterm')]
        .filter((x) => x.getClientRects().length > 0)
        .some((x) => getComputedStyle(x.parentElement).opacity === '0'))
    const stuckBar = await page.locator('[data-testid="terminal-load-progress"]:visible').count()
    if (covered || stuckBar > 0) {
      note('FAIL', 'terminal',
        `after the phone layouts, the terminal is ${covered ? 'still covered' : 'shown'} and ` +
        `${stuckBar} load bar(s) are still up; a rebuilt terminal kept the last one's load state`)
    }
  }

  // ── ctrl+V, which the terminal was eating ────────────────────────────────
  //
  // xterm maps ctrl+letter to a control character and cancels the event, so
  // ctrl+V became `\x16`, the browser never fired `paste`, and the only way
  // to get text into a session was the right-click menu. `\x16` then reached
  // the pane, where for Claude Code and Codex ctrl+V means "paste an image
  // from the clipboard" -- so the agent read *the panel host's* clipboard and
  // answered `Failed to paste image: clipboard unavailable: ... X11 server
  // connection timed out`, on a machine that has no X server and whose
  // clipboard was never the one being asked about. 「我按下 ctrl v 是在粘贴图
  // 片，而我实际上是文字剪贴板，只有右键再点击粘贴是粘贴」.
  //
  // A real key press rather than a ClipboardEvent built in the page: what
  // broke was the keydown being cancelled before the browser could act on it,
  // and an event dispatched by hand skips that path entirely -- it would pass
  // against the bug it is here for.
  if (shellSession) {
    const marker = 'PASTED_BY_CTRL_V'
    await page.locator('[data-testid="session-row"]', { hasText: 'scratchpad' }).first().click()
    await sleep(800)
    await page.evaluate((m) => navigator.clipboard.writeText(m), marker)
    await page.locator(MAIN_SCREEN).click()
    await page.keyboard.press('Control+v')
    let pasted = ''
    for (let i = 0; i < 15; i++) {
      pasted = await screenText(page)
      if (pasted.includes(marker)) break
      await sleep(300)
    }
    if (!pasted.includes(marker)) {
      note('FAIL', 'clipboard',
        'ctrl+V put nothing at the prompt, so the keystroke is still going to the pane as ^V ' +
        'rather than being left to the browser -- which is what makes an agent try to read the ' +
        `panel host's clipboard. Screen tail: ` +
        JSON.stringify(pasted.replace(/\s+/g, ' ').trim().slice(-160)))
    } else {
      // Said out loud, because the alternative reading of a silent section is
      // that it did not run: this block is skipped when there is no shell
      // session, and a skip and a pass would look identical in the summary.
      note('PASS', 'clipboard', 'ctrl+V pastes the browser clipboard into the session')
    }
    // Leave the prompt as it was found. ^C rather than Enter: running whatever
    // the clipboard happened to hold is not this check's business, and the
    // sections after it type at this same session.
    await page.keyboard.press('Control+c')
    await sleep(400)
  }

  // ── ctrl+C, which was only ever the interrupt ────────────────────────────
  //
  // The other half of the same mistake, and the more dangerous one to fix.
  // ctrl+C in a browser is copy; ctrl+C in a terminal is SIGINT. The panel
  // copies on select, which taught people that a drag was enough -- and then
  // the keystroke everybody presses after selecting stopped the agent they had
  // selected from. 「现在复制的时候按下 ctrl c 会停止 Claude code」.
  //
  // So the assertion has two halves and the second one matters more: with a
  // selection the key copies and the pane hears nothing, and with the
  // selection gone the interrupt arrives exactly as before. A fix that only
  // did the first half would be a terminal nobody can stop.
  //
  // `^C` on screen is the evidence, which is why this starts by clearing: the
  // ctrl+V block above ends with an interrupt of its own, and its `^C` would
  // answer this block's question for it.
  if (shellSession) {
    const marker = 'SELECT_THIS_LINE'
    await page.locator('[data-testid="session-row"]', { hasText: 'scratchpad' }).first().click()
    await sleep(600)
    await page.locator(MAIN_SCREEN).click()
    await page.keyboard.type('clear')
    await page.keyboard.press('Enter')
    await sleep(600)
    await page.keyboard.type(`echo ${marker}`)
    await page.keyboard.press('Enter')
    await sleep(900)

    // A selection made the way a person makes one. xterm's selection model is
    // driven by the mouse and is not the DOM's, so there is nothing to set
    // from the page: it has to be dragged.
    const box = await page.locator(MAIN_SCREEN).boundingBox()
    await page.mouse.move(box.x + 4, box.y + 3)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * 0.6, box.y + 42, { steps: 12 })
    await page.mouse.up()
    await sleep(400)

    const onSelect = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''))
    if (!onSelect.includes(marker)) {
      // The drag selected nothing, so neither half below would mean anything.
      note('WARN', 'clipboard', 'the drag selected nothing; ctrl+C was not measured')
    } else {
      // Overwritten so that what is read back after the key press can only
      // have been put there by the key press. Copy-on-select has already run
      // by now, and without this it would answer for ctrl+C.
      await page.evaluate(() => navigator.clipboard.writeText('CLEARED_BEFORE_THE_KEY'))
      await page.keyboard.press('Control+c')
      await sleep(700)
      const copied = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''))
      const afterCopy = await screenText(page)
      if (!copied.includes(marker)) {
        note('FAIL', 'clipboard',
          `ctrl+C with a selection did not copy; the clipboard holds ${JSON.stringify(copied.slice(0, 60))}`)
      }
      if (afterCopy.includes('^C')) {
        note('FAIL', 'clipboard',
          'ctrl+C with a selection reached the pane as an interrupt: copying stops whatever ' +
          'the session is running, which is the bug this block exists for')
      }
      // And the half that must not be lost. The selection was cleared by the
      // copy, so this press is an ordinary interrupt -- pressed twice in a
      // row, which is exactly how somebody who has just copied something stops
      // an agent.
      await page.keyboard.press('Control+c')
      await sleep(700)
      const afterInterrupt = await screenText(page)
      if (!afterInterrupt.includes('^C')) {
        note('FAIL', 'clipboard',
          'a second ctrl+C did not interrupt the pane: the selection outlived the copy, so ' +
          'every press after a drag copies again and the session cannot be stopped. Screen ' +
          `tail: ${JSON.stringify(afterInterrupt.replace(/\s+/g, ' ').trim().slice(-160))}`)
      } else if (!afterCopy.includes('^C') && copied.includes(marker)) {
        note('PASS', 'clipboard', 'ctrl+C copies a selection, and interrupts once there is none')
      }
    }
  }

  // ── two viewers, one note ────────────────────────────────────────────────
  // "open it in many places and they stay in sync" was the first thing asked
  // for, and it was true of sessions and false of the notepad: a note written
  // in one window never appeared in the other, and the second window's next
  // save replaced it. Silent loss of the user's own writing.
  // The mobile section left this page at phone width, where the right panel
  // is not rendered at all.
  await page.setViewportSize({ width: 1440, height: 900 })
  await sleep(600)
  // ── the PWA, in the one context that allows a worker ─────────────────────
  //
  // Every other context in this file blocks service workers so that page.route
  // keeps working, which leaves the worker itself driven by nothing. This is
  // the counterweight: registration, and the manifest that decides whether a
  // browser offers to install at all.
  {
    const pwaCtx = await browser.newContext({ viewport: { width: 1200, height: 800 } })
    const pwa = await pwaCtx.newPage()
    await pwa.goto(BASE, { waitUntil: 'networkidle' })
    if (await pwa.locator('[data-testid="auth-submit"]').isVisible().catch(() => false)) {
      await pwa.locator('[data-testid="auth-username"]').fill(USERNAME)
      await pwa.locator('[data-testid="auth-password"]').fill(PASSWORD)
      await pwa.locator('[data-testid="auth-submit"]').click()
    }
    await pwa.waitForSelector('[data-testid="sidebar"]', { timeout: 15000 }).catch(() => {})

    const manifestRes = await pwa.request.get(`${BASE}/manifest.webmanifest`)
    if (!manifestRes.ok()) {
      note('FAIL', 'pwa', `the manifest is not served: ${manifestRes.status()}`)
    } else {
      const m = await manifestRes.json().catch(() => null)
      // The four a browser actually reads before offering to install. A
      // manifest that parses and is missing one of these is a manifest that
      // does nothing, silently.
      const missing = ['name', 'start_url', 'display', 'icons'].filter((k) => !m?.[k])
      if (missing.length) {
        note('FAIL', 'pwa', `the manifest is missing ${missing.join(', ')}, so nothing will offer to install it`)
      }
      const sizes = (m?.icons ?? []).map((i) => i.sizes)
      if (!sizes.some((z) => String(z).includes('512'))) {
        note('FAIL', 'pwa', `no 512px icon in the manifest (${JSON.stringify(sizes)}); Android will not install without one`)
      }
      if (!(m?.icons ?? []).some((i) => String(i.purpose ?? '').includes('maskable'))) {
        note('WARN', 'pwa', 'no maskable icon, so Android will letterbox the app icon')
      }
    }

    const swReady = await pwa.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return 'unsupported'
      try {
        const reg = await Promise.race([
          navigator.serviceWorker.ready,
          new Promise((r) => setTimeout(() => r(null), 8000)),
        ])
        return reg ? 'ready' : 'timeout'
      } catch (e) {
        return `error: ${String(e)}`
      }
    })
    if (swReady !== 'ready') {
      note('FAIL', 'pwa',
        `the service worker never became ready (${swReady}); without one there is no install ` +
        'offer and no notification on Android, where the Notification constructor is refused')
    } else {
      note('PASS', 'pwa', 'the manifest is complete and the service worker registers')

      // A write goes to the network, not through the worker. An upload
      // through it had its progress measured to the worker -- instant -- and
      // every failure, a proxy's 413 included, read as the worker's doing.
      // Asked of a page the worker actually controls, or it proves nothing.
      if (!(await pwa.evaluate(() => navigator.serviceWorker.controller !== null))) {
        await pwa.reload({ waitUntil: 'networkidle' })
      }
      const controlled = await pwa.evaluate(() => navigator.serviceWorker.controller !== null)
      if (!controlled) {
        note('FAIL', 'pwa', 'the service worker never took control of the page, so what it intercepts cannot be checked')
      } else {
        const [write] = await Promise.all([
          pwa.waitForResponse((r) => r.url().includes('/upload?path=') && r.request().method() === 'POST'),
          pwa.evaluate(() => fetch('/api/projects/none/upload?path=', { method: 'POST', body: 'x' }).catch(() => null)),
        ])
        const [read] = await Promise.all([
          pwa.waitForResponse((r) => r.url().endsWith('/api/health')),
          pwa.evaluate(() => fetch('/api/health').catch(() => null)),
        ])
        if (write.fromServiceWorker()) {
          note('FAIL', 'pwa', 'a POST went through the service worker; uploads report progress to it and not to the server')
        }
        if (!read.fromServiceWorker()) {
          note('WARN', 'pwa', 'a GET did not go through the service worker either; its fetch handler is what installability asks for')
        }
      }
    }
    await pwaCtx.close()
  }

  const bCtx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1200, height: 900 } })
  const b = await bCtx.newPage()
  await b.goto(BASE, { waitUntil: 'networkidle' })
  await b.locator('[data-testid="auth-username"]').fill(USERNAME)
  await b.locator('[data-testid="auth-password"]').fill(PASSWORD)
  await b.locator('[data-testid="auth-submit"]').click()
  await b.waitForSelector('[data-testid="sidebar"]', { timeout: 15000 })
  await sleep(2000)
  for (const p of [page, b]) {
    // An earlier section collapses the panel, and a collapsed panel has no
    // tabs to click.
    if (!(await p.locator('[data-testid="right-panel"]').isVisible().catch(() => false))) {
      await p.locator('[data-testid="right-show"]').click().catch(() => {})
      await sleep(500)
    }
    await selectTab(p, 'notes')
    await sleep(500)
  }
  const noteBox = (p) => p.locator('[data-testid="notes"] textarea')
  const noteStatus = (p) => p.locator('[data-testid="notes-status"]')

  await page.bringToFront()
  const written = 'WRITTEN' + '_IN_THE_FIRST_WINDOW'
  await noteBox(page).fill(written)
  let arrived = ''
  for (let i = 0; i < 25; i++) {
    arrived = await noteBox(b).inputValue().catch(() => '')
    if (arrived === written) break
    await sleep(400)
  }
  if (arrived !== written) {
    note('FAIL', 'sync',
      `a note written in one window never reached the other; it shows ${JSON.stringify(arrived)}`)
  }

  // Now the case the timestamp check exists for: the second window is midway
  // through typing when the first one saves. Adopting silently would delete
  // what is being typed; overwriting silently would delete what was saved.
  await b.bringToFront()
  const halfTyped = 'HALF' + '_TYPED_HERE'
  await noteBox(b).fill(halfTyped)
  // Inside the save debounce, so this lands under the pending write.
  await authed(`/api/projects/${proj.id}/notes`, {
    method: 'PUT',
    body: JSON.stringify({ content: 'WROTE_FROM_SOMEWHERE_ELSE' }),
  })
  await sleep(3000)
  const kept = await noteBox(b).inputValue().catch(() => '')
  const noteState = await noteStatus(b).getAttribute('data-status').catch(() => null)
  if (kept !== halfTyped) {
    note('FAIL', 'sync',
      `text being typed was replaced by another window's save: ${JSON.stringify(kept)}`)
  }
  if (noteState !== 'conflict') {
    note('FAIL', 'sync',
      `the note reports status ${JSON.stringify(noteState)} after a rejected save; the user is not ` +
      'being told their text is unsaved')
  }
  const stored = await (await authed(`/api/projects/${proj.id}/notes`)).json()
  if (stored.content !== 'WROTE_FROM_SOMEWHERE_ELSE') {
    note('FAIL', 'sync',
      `a stale window overwrote the stored note: ${JSON.stringify(stored.content)}`)
  }
  await b.screenshot({ path: join(SHOTS, 'note-conflict.png') })
  await bCtx.close()
  await page.bringToFront()
  await selectTab(page, 'files')
  await sleep(400)

  // ── moving files in and out ──────────────────────────────────────────────
  // "even file transfer" was in the brief and nothing had been built. The
  // interesting half is the drop: uploading is only useful if the path ends up
  // at the prompt, because going to look it up afterwards is most of the work.
  await page.setViewportSize({ width: 1440, height: 900 })
  await sleep(600)
  // The first project is rooted at the harness's working directory, not at
  // DATA — that belongs to the second project, whose tab is not open.
  const projRoot = process.cwd()
  writeFileSync(join(projRoot, 'download-me.txt'), 'DOWNLOADED_CONTENT_OK\n')
  // Uploads refuse to overwrite, so a leftover from the last run would make
  // this fail with a 409 that has nothing to do with the code under test.
  rmSync(join(projRoot, 'dropped-note.txt'), { force: true })
  await selectTab(page, 'files')
  await sleep(700)
  // The listing is a snapshot; the file was written after it was taken.
  await page.locator('[data-testid="file-refresh"]').click().catch(() => {})
  await sleep(900)
  const fileRow = page.locator('[data-testid="file-entry"]', { hasText: 'download-me.txt' }).first()
  if ((await fileRow.count()) === 0) {
    note('WARN', 'files', 'the new file did not appear in the tree; skipping the transfer check')
  } else {
    // A size under a kilobyte says its unit, in the tree and in the viewer:
    // a bare `22` beside a name was read as anything but a size.
    const rowText = await fileRow.innerText()
    if (!/\b22 B\b/.test(rowText)) note('FAIL', 'files', `the tree gives a 22-byte file as ${JSON.stringify(rowText)}`)
    await fileRow.locator('[data-testid="file-open"]').click()
    const viewer = page.locator('[role="dialog"][data-testid="file-viewer"]')
    await viewer.waitFor({ timeout: 10000 }).catch(() => {})
    const head = await viewer.locator('header').innerText().catch(() => '')
    if (!/\b22 B\b/.test(head)) note('FAIL', 'files', `the viewer gives a 22-byte file as ${JSON.stringify(head.slice(0, 120))}`)
    else note('PASS', 'files', 'a 22-byte file is "22 B" in the tree and in the viewer')
    await page.keyboard.press('Escape')
    await viewer.waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }).catch(() => null),
      fileRow.locator('[data-testid="file-download"]').click({ force: true }),
    ])
    if (!download) {
      note('FAIL', 'files', 'clicking download produced no download')
    } else {
      const to = join(SHOTS, 'downloaded.txt')
      await download.saveAs(to)
      const got = readFileSync(to, 'utf8')
      if (!got.includes('DOWNLOADED_CONTENT_OK')) {
        note('FAIL', 'files', `the downloaded file contains ${JSON.stringify(got.slice(0, 80))}`)
      }
      if (download.suggestedFilename() !== 'download-me.txt') {
        note('FAIL', 'files',
          `the download is named ${JSON.stringify(download.suggestedFilename())}, not the file's name`)
      }
    }

    // Dropping onto the terminal. DataTransfer has to be built in the page —
    // Playwright cannot hand a real one across the boundary.
    // Where a file handed to the *terminal* goes is a setting, and its
    // default is a directory the panel owns: a screenshot pasted at an
    // agent used to dirty the session's git tree. This block is about the
    // path reaching the prompt, so it pins the setting to the project and
    // looks there. The default is checked on its own further down.
    await authed('/api/settings/paste', {
      method: 'PUT',
      body: JSON.stringify({ dir: 'session', then: 'type' }),
    })

    const dropped = await page.evaluateHandle(() => {
      const dt = new DataTransfer()
      dt.items.add(new File(['DROPPED_FILE_BODY'], 'dropped-note.txt', { type: 'text/plain' }))
      return dt
    })
    const target = page.locator('[data-testid="drop-overlay"]')
    const zone = page.locator(MAIN_SCREEN)
    await zone.dispatchEvent('dragover', { dataTransfer: dropped })
    await sleep(300)
    if (!(await target.isVisible().catch(() => false))) {
      note('FAIL', 'files', 'dragging files over the terminal shows nothing; the drop looks unsupported')
    }
    await zone.dispatchEvent('drop', { dataTransfer: dropped })
    await sleep(2500)

    // The upload is only half of it: the path has to be waiting at the prompt.
    //
    // Named, not focused. A synthetic drop leaves focus on nothing in
    // particular, and this used to read whichever terminal `vibepanelScreen`
    // guessed at -- which was right here and wrong for the bottom terminal
    // check, in the same run.
    const mainID = await zone.locator('xpath=ancestor::*[@data-session-id][1]')
      .getAttribute('data-session-id').catch(() => null)
    let typed = ''
    for (let i = 0; i < 25; i++) {
      typed = await screenText(page, undefined, mainID ? { id: mainID } : undefined)
      if (typed.includes('dropped-note.txt')) break
      await sleep(400)
    }
    if (!typed.includes('dropped-note.txt')) {
      note('FAIL', 'files',
        'a file dropped on the terminal did not put its path at the prompt: ' +
        JSON.stringify(typed.replace(/\s+/g, ' ').trim().slice(-160)))
    }
    const landed = await (await authed(`/api/projects/${proj.id}/files?path=`)).json()
    if (!(landed.entries ?? []).some((e) => e.name === 'dropped-note.txt')) {
      note('FAIL', 'files', 'the dropped file is not in the project directory')
    }

    // A drop the way an archive manager makes one: a path on disk that is gone
    // by the time the page reads it. WinRAR and 7-Zip extract into a staging
    // folder under %TEMP% as the button is released and delete it as soon as
    // the drop returns, before any script has run. On Windows Chrome that took
    // the tab down every time; here the send failed and the panel said it
    // could not be reached. See readIntoMemory in protocol/api.ts.
    //
    // Through CDP rather than a DataTransfer built in the page: the File has to
    // be backed by a path for any of this to happen, and only the browser makes
    // one of those. Every other drop in this file is bytes, so the first half,
    // the same drop with the file still there, was not covered either.
    {
      const cdp = await page.context().newCDPSession(page)
      const box = await zone.boundingBox()
      const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
      const drag = async (file, beforeDrop = () => {}) => {
        const data = { items: [], files: [file], dragOperationsMask: 1 }
        await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', ...at, data })
        await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...at, data })
        // Chromium keeps the paths it read at dragenter and does not look again
        // at the drop, which is what makes deleting here the archiver's case
        // and not a race against the page.
        beforeDrop()
        await cdp.send('Input.dispatchDragEvent', { type: 'drop', ...at, data })
      }
      const stage = mkdtempSync(join(tmpdir(), 'Rar$DRa'))
      let crashed = false
      const onCrash = () => { crashed = true }
      page.on('crash', onCrash)
      try {
        const present = join(projRoot, 'from-disk.txt')
        rmSync(present, { force: true })
        writeFileSync(join(stage, 'from-disk.txt'), 'PATH_BACKED_DROP_OK\n')
        await drag(join(stage, 'from-disk.txt'))
        let got = ''
        for (let i = 0; i < 25 && !got; i++) {
          await sleep(300)
          if (existsSync(present)) got = readFileSync(present, 'utf8')
        }
        if (got !== 'PATH_BACKED_DROP_OK\n') {
          note('FAIL', 'files', `a file dropped from disk landed as ${JSON.stringify(got)}`)
        } else {
          note('PASS', 'files', 'a file dropped from disk lands in the project with its bytes')
        }
        rmSync(present, { force: true })

        writeFileSync(join(stage, 'in-archive.txt'), 'x')
        await drag(join(stage, 'in-archive.txt'), () => rmSync(stage, { recursive: true, force: true }))
        let said = []
        for (let i = 0; i < 25; i++) {
          await sleep(300)
          said = await page.locator('[data-testid="toast"]').allInnerTexts().catch(() => [])
          if (crashed || said.some((s) => s.includes('in-archive.txt'))) break
        }
        if (crashed) {
          note('FAIL', 'files', 'dropping a file that was deleted after dragenter crashed the page')
        } else if (!said.some((s) => s.includes('in-archive.txt') && s.includes('extracted'))) {
          note('FAIL', 'files',
            'a dropped file deleted before it was read did not say which file or what to do: ' +
            JSON.stringify(said))
        } else {
          note('PASS', 'files', 'a file gone before it was read is named, with what to do about it')
        }
      } finally {
        page.off('crash', onCrash)
        rmSync(stage, { recursive: true, force: true })
        await cdp.detach().catch(() => {})
      }
    }
    // A screenshot pasted into the terminal.
    //
    // xterm's paste handling is for text, so an image landed nowhere: ctrl-V
    // did nothing and there was no way to tell whether the panel had ignored it
    // or the clipboard was empty. Dropping a file already worked; this is the
    // same journey for people who took a screenshot rather than saved one,
    // which on every desktop is the faster half.
    // Every name the upload could have chosen, not just the base one.
    // `createUnique` appends -1, -2, so a run that uploaded twice left a
    // pasted-1.png behind that the next run counted -- and the count is the
    // assertion now. A check whose own leftovers fail it is worse than no
    // check: it fails on a clean tree and passes nowhere.
    for (const name of readdirSync(projRoot)) {
      if (/^pasted(-\d+)?\.png$/.test(name)) rmSync(join(projRoot, name), { force: true })
    }

    // And the default, which is the reason any of this is a setting: a file
    // handed to the terminal does not land in the repository. 「粘贴图片不要直
    // 接粘贴到项目根目录啊」 -- it used to go into the session's working
    // directory, which for an agent session is a git tree.
    await authed('/api/settings/paste', {
      method: 'PUT',
      body: JSON.stringify({ dir: 'panel', then: 'type' }),
    })
    await page.evaluate(() => {
      const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const dt = new DataTransfer()
      dt.items.add(new File([bytes], 'kept-out.png', { type: 'image/png' }))
      const target = document.querySelector('[data-testid="main-terminal"]:not(.hidden) .xterm-screen') ?? document.body
      target.dispatchEvent(new ClipboardEvent('paste', {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      }))
    })
    await sleep(3000)
    const afterDefault = await (await authed(`/api/projects/${proj.id}/files?path=`)).json()
    if ((afterDefault.entries ?? []).some((e) => e.name === 'kept-out.png')) {
      note('FAIL', 'files',
        'with the default setting a pasted image still landed in the project directory')
      rmSync(join(projRoot, 'kept-out.png'), { force: true })
    } else {
      note('PASS', 'files', 'a pasted image stays out of the project by default')
    }
    await page.locator(MAIN_SCREEN).click()
    // Built and dispatched inside the page rather than through Playwright's
    // dispatchEvent, which does not carry a DataTransfer across the boundary as
    // `clipboardData`. The first version of this check did, and reported the
    // feature broken while it worked -- a fixture failure wearing a product
    // failure's clothes.
    // Set again here rather than relying on the one above the drop. The
    // precondition belongs next to the assertion that needs it: this section
    // is long, it writes this setting twice, and a check that depends on where
    // it sits in a file is one that breaks when something moves.
    await authed('/api/settings/paste', {
      method: 'PUT',
      body: JSON.stringify({ dir: 'session', then: 'type' }),
    })
    await page.evaluate(() => {
      const bytes = Uint8Array.from(atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      ), (c) => c.charCodeAt(0))
      const dt = new DataTransfer()
      dt.items.add(new File([bytes], 'pasted.png', { type: 'image/png' }))
      const target = document.querySelector('[data-testid="main-terminal"]:not(.hidden) .xterm-screen') ?? document.body
      target.dispatchEvent(new ClipboardEvent('paste', {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      }))
    })
    let pastedPath = ''
    for (let i = 0; i < 25; i++) {
      pastedPath = await screenText(page)
      // Whitespace stripped: the terminal wraps, so the path arrives split as
      // ".../pasted\n.png". The first version of this check missed it and
      // reported a working feature broken.
      if (pastedPath.replace(/\s/g, '').includes('pasted.png')) break
      await sleep(400)
    }
    const pastedLanded = await (await authed(`/api/projects/${proj.id}/files?path=`)).json()
    // Every file the one paste produced, not merely whether the name is
    // present. `createUnique` appends -1, -2, so a screenshot uploaded twice
    // lands as pasted.png *and* pasted-1.png, and `.some()` is satisfied by
    // either -- which is exactly why this check passed for as long as the bug
    // existed. Three handlers listened for one paste and two of them answered
    // it: App's on document and Terminal's on the host with the terminal
    // focused, App's and FileTree's with nothing focused. Reported as one
    // paste producing two images.
    const pastedFiles = (pastedLanded.entries ?? [])
      .map((e) => e.name)
      .filter((n) => /^pasted(-\d+)?\.png$/.test(n))
    if (pastedFiles.length > 1) {
      note('FAIL', 'files',
        `one paste produced ${pastedFiles.length} files: ${JSON.stringify(pastedFiles.sort())} -- ` +
        'more than one handler answered the same paste')
    } else if (!(pastedLanded.entries ?? []).some((e) => e.name === 'pasted.png')) {
      const cfgNow = await (await authed('/api/settings')).json().catch(() => ({}))
      note('FAIL', 'files',
        'an image pasted into the terminal did not reach the project directory ' +
        `(pasteDir=${cfgNow.pasteDir}, entries=${JSON.stringify((pastedLanded.entries ?? []).map((e) => e.name))})`)
    } else if (!pastedPath.replace(/\s/g, '').includes('pasted.png')) {
      note('FAIL', 'files',
        'a pasted image was uploaded and its path never reached the prompt, so the one thing ' +
        `the feature is for -- handing the agent a screenshot -- did not happen: ${JSON.stringify(pastedPath.slice(-160))}`)
    } else {
      note('PASS', 'files', 'a pasted screenshot is uploaded once and its path put at the prompt')
    }
    rmSync(join(projRoot, 'pasted.png'), { force: true })

    // A filename carrying a tab, which is the one control character that can
    // travel the whole way.
    //
    // The finding this comes from said a newline, and a newline cannot get
    // here: the browser escapes LF, CR and the double quote in a multipart
    // filename before the request leaves the page, so a file dropped as
    // "two\nlines.txt" lands on disk as "two%0Alines.txt" -- measured, by an
    // earlier version of this very check finding the encoded name at the
    // prompt. Nor can the rest of them: Go's MIME header parser refuses the
    // Content-Disposition line outright, 400 "malformed MIME header line", for
    // 0x15 and for ESC.
    //
    // Tab is the exception, because textproto treats it as ordinary header
    // whitespace. It arrives, it lands on disk with a raw 0x09 in the name, and
    // at a prompt readline reads it as "complete this", not as a character. So
    // the path the user is invited to press enter on is whatever completion did
    // to it.
    //
    // The assertion is on the bytes rather than on the behaviour, deliberately:
    // what completion does depends on what else is in the directory, and a
    // check whose expected value moves with the fixture is worse than no check.
    // What must hold is that no control byte reached the prompt at all.
    const oddName = 'ZULU\tKILO.txt'
    rmSync(join(projRoot, oddName), { force: true })
    await page.keyboard.press('Control+c')
    await sleep(500)
    const dropped2 = await page.evaluateHandle(() => {
      const dt = new DataTransfer()
      dt.items.add(new File(['TAB_NAME_BODY'], 'ZULU\tKILO.txt', { type: 'text/plain' }))
      return dt
    })
    await zone.dispatchEvent('dragover', { dataTransfer: dropped2 })
    await sleep(200)
    await zone.dispatchEvent('drop', { dataTransfer: dropped2 })
    await sleep(2500)

    let dropText = ''
    for (let i = 0; i < 25; i++) {
      dropText = await screenText(page)
      if (dropText.includes('KILO.txt')) break
      await sleep(400)
    }
    const landed2 = await (await authed(`/api/projects/${proj.id}/files?path=`)).json()
    if (!(landed2.entries ?? []).some((e) => e.name === oddName)) {
      note('WARN', 'files',
        'the tab-named file did not land on disk, so the prompt check below proves nothing')
    } else if (!dropText.replace(/\s/g, '').includes('ZULU\\x09KILO.txt')) {
      // One branch for both failure modes, because they are one failure. With
      // the tab sent raw, readline reads it as "complete this" and what lands
      // at the prompt is whatever completion made of a half-typed path -- which
      // measured as the second half of the name never appearing at all, not as
      // a tab sitting visibly in it. Reporting that as "never reached the
      // prompt" would send the next reader looking at the upload.
      //
      // Whitespace is stripped first: the terminal wraps and innerText reports
      // a space at the wrap, which split "\x09" down the middle and failed this
      // the first time it ran. Stripping cannot hide what it looks for -- a raw
      // tab is whitespace too, so an unquoted name collapses to ZULUKILO.txt
      // and still does not match.
      note('FAIL', 'files',
        'the path at the prompt is not the name of the file that was uploaded. A tab in a ' +
        'filename survives the whole way -- the browser escapes only LF, CR and the quote, ' +
        'and Go accepts a tab in the header -- and readline reads it as completion: ' +
        JSON.stringify(dropText.replace(/\s+/g, ' ').trim().slice(-160)))
    }

    // A filename that renders its own suffix backwards.
    //
    // FileTree sanitises with an inline safeText(e.name), and nothing asserted
    // it -- the browser checks do exercise the rendering path, they locate rows
    // by hasText, but every name in them is plain ASCII, so nothing there
    // touched the sanitising either.
    //
    // A file called "invoice\u202Egnp.pdf" displays as "invoicefdp.png" in any
    // terminal or file list that honours the override. This is the panel's own
    // list, showing whatever an agent last wrote to disk.
    const bidiName = 'invoice\u202Egnp.pdf'
    writeFileSync(join(projRoot, bidiName), 'BIDI_NAME_BODY')
    await page.locator('[data-testid="file-refresh"]').click().catch(() => {})
    await sleep(900)
    const rows = await page.locator('[data-testid="file-entry"]').allInnerTexts().catch(() => [])
    const shown = rows.find((r) => r.includes('gnp.pdf') || r.includes('invoice'))
    if (!shown) {
      note('WARN', 'files', 'the bidi-named file never appeared in the tree; nothing was measured')
    } else if (shown.includes('\u202E')) {
      note('FAIL', 'files',
        `the file tree renders a name containing an override raw: ${JSON.stringify(shown)}. ` +
        'It displays its own suffix backwards, which is how a .pdf reads as a .png.')
    } else {
      note('PASS', 'files', `a bidi filename is neutralised in the tree: ${JSON.stringify(shown.trim())}`)
    }
    rmSync(join(projRoot, bidiName), { force: true })

    await page.screenshot({ path: join(SHOTS, 'file-transfer.png') })
    for (const leftover of ['download-me.txt', 'dropped-note.txt', oddName]) {
      rmSync(join(projRoot, leftover), { force: true })
    }
  }

  // ── a link out of the project is shown, and is not openable ──────────────
  // Readable used to be decided from the file mode alone, so a symlink whose
  // target sat outside the project root read as an ordinary file and clicking
  // it served whatever it pointed at. An agent writes into this directory;
  // creating such a link is one command.
  //
  // Listed rather than hidden, deliberately: the link is a fact about the
  // directory, and a tree that omits it lies about what is there. So this
  // asserts both halves — the row exists, and it offers nothing to click.
  const outsideTarget = join(DATA, 'outside-the-project.txt')
  writeFileSync(outsideTarget, 'SHOULD_NOT_BE_SERVED\n')
  const escapeLink = join(projRoot, 'escape-link.txt')
  rmSync(escapeLink, { force: true })
  symlinkSync(outsideTarget, escapeLink)
  await selectTab(page, 'files')
  await sleep(400)
  await page.locator('[data-testid="file-refresh"]').click().catch(() => {})
  await sleep(900)
  const escRow = page.locator('[data-testid="file-entry"]', { hasText: 'escape-link.txt' }).first()
  if ((await escRow.count()) === 0) {
    note('FAIL', 'files/escape', 'a symlink leaving the project is missing from the tree entirely')
  } else {
    if ((await escRow.locator('[data-testid="file-escapes"]').count()) === 0) {
      note('FAIL', 'files/escape',
        'a symlink pointing outside the project is listed with no sign that it does')
    }
    if ((await escRow.locator('[data-testid="file-download"]').count()) > 0) {
      note('FAIL', 'files/escape',
        'the panel offers to download a symlink whose target is outside the project')
    }
    await page.screenshot({ path: join(SHOTS, 'file-escape.png') })
  }
  // The UI is one half. The endpoint answers on its own, and a URL typed by
  // hand does not go through the tree at all.
  //
  // The control runs first and is not optional. A misremembered path makes
  // every request 404, and a 404 is indistinguishable from a refusal — this
  // check has already been written once against an endpoint that did not
  // exist, and read as a clean pass.
  const control = join(projRoot, 'control-file.txt')
  writeFileSync(control, 'CONTROL_OK\n')
  const ctlResp = await authed(`/api/projects/${proj.id}/download?path=control-file.txt`)
  if (!ctlResp.ok) {
    note('FAIL', 'files/escape',
      `the download endpoint refused an ordinary file (${ctlResp.status}); ` +
      'the escape check below cannot tell a refusal from a wrong URL')
  } else {
    const escResp = await authed(`/api/projects/${proj.id}/download?path=escape-link.txt`)
    if (escResp.ok) {
      const body = await escResp.text()
      note('FAIL', 'files/escape',
        `the download endpoint served a link out of the project (${escResp.status}), ` +
        `returning ${JSON.stringify(body.slice(0, 40))}`)
    }
  }
  rmSync(control, { force: true })
  rmSync(escapeLink, { force: true })
  rmSync(outsideTarget, { force: true })

  // ── a dead process does not look like a finished job ─────────────────────
  // tmux keeps a dead pane on screen, and the panel used to read that as
  // "done" — the same thing it says about an agent that finished the work. A
  // crash at 2am and a successful refactor were the same green check.
  await page.setViewportSize({ width: 1440, height: 900 })
  await sleep(600)
  const flag = join(DATA, 'restart-flag')
  const dieOnce = `test -f ${flag} || { touch ${flag}; echo boom >&2; exit 3; }; sleep 120`
  for (const [title, command] of [
    ['dies', ['bash', '-c', dieOnce]],
    ['quits', ['bash', '-c', 'true']],
  ]) {
    await authed('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ projectId: proj.id, title, command }),
    })
  }

  const rowOf = (title) => page.locator('[data-testid="session-row"]', { hasText: title }).first()
  const glyphOf = async (title) => {
    const svg = rowOf(title).locator('svg[role="img"]').first()
    return {
      label: await svg.getAttribute('aria-label').catch(() => null),
      shape: await svg.innerHTML().catch(() => null),
    }
  }
  let crash = null
  for (let i = 0; i < 40; i++) {
    crash = await glyphOf('dies')
    if (crash.label?.startsWith('Exited')) break
    await sleep(500)
  }
  // Waited for as well. Only the crash was, and the clean exit is a second
  // session the poller reaches on its own schedule: read once straight after
  // the first, it was still the "Working" glyph on a slow tick -- one failure
  // in a full run with nothing in that run touching exits.
  let clean = await glyphOf('quits')
  for (let i = 0; i < 40 && !clean.label?.startsWith('Exited'); i++) {
    await sleep(500)
    clean = await glyphOf('quits')
  }
  const running = await glyphOf('scratchpad')

  if (crash?.label !== 'Exited with status 3') {
    note('FAIL', 'exit',
      `a session whose process died with status 3 is labelled ${JSON.stringify(crash?.label)}; ` +
      'a crash is being reported as an ordinary state')
  }
  if (clean.label !== 'Exited') {
    note('FAIL', 'exit', `a session that exited cleanly is labelled ${JSON.stringify(clean.label)}`)
  }
  // Red line 4: shape, not only hue. Three different situations must not draw
  // the same glyph, or the distinction dies with the first colour-blind user
  // or the first dim screen.
  const shapes = [
    ['crashed', crash?.shape],
    ['exited cleanly', clean.shape],
    ['running', running.shape],
  ]
  for (let i = 0; i < shapes.length; i++) {
    for (let j = i + 1; j < shapes.length; j++) {
      if (shapes[i][1] && shapes[i][1] === shapes[j][1]) {
        note('FAIL', 'exit',
          `"${shapes[i][0]}" and "${shapes[j][0]}" draw an identical glyph, so only colour ` +
          'could tell them apart')
      }
    }
  }
  // The number, in text, next to the shape that cannot carry it.
  const badge = await rowOf('dies').innerText()
  if (!badge.includes('exit 3')) {
    note('FAIL', 'exit', `the crashed row does not show the exit status: ${JSON.stringify(badge)}`)
  }
  await page.screenshot({ path: join(SHOTS, 'exited-sessions.png') })

  // Red line 4, mechanically: state is never carried by colour alone.
  //
  // Here rather than earlier: this is the point in the run where a crashed
  // session and a cleanly exited one are both on screen, and those two are the
  // pair the rule exists for. Run before anything had exited, the check
  // compared working against done and passed against a build where the crash
  // glyph had been replaced by a red copy of the clean one.
  // The sidebar at this point holds several states at once, and each dot is an
  // svg with a <title>. Strip the colours and two dots that mean different
  // things must still look different — a check that would have caught somebody
  // "simplifying" the crashed cross into a red version of the clean square,
  // which is exactly the kind of change that looks tidier in a diff and is
  // invisible to a colourblind reader at 2am.
  const glyphs = await page.evaluate(() => {
    const out = []
    for (const svg of document.querySelectorAll('svg[role="img"]')) {
      const label = (svg.querySelector('title')?.textContent ?? '').trim()
      if (!label) continue
      // Geometry only: element names and their shape attributes. Dashes count
      // as shape, because a dashed outline is visible without colour.
      const shape = [...svg.children]
        .filter((n) => n.tagName !== 'title')
        .map((n) => {
          const attrs = ['d', 'points', 'r', 'cx', 'cy', 'width', 'height', 'x', 'y',
            'stroke-dasharray', 'stroke-width']
            .map((a) => n.getAttribute(a))
            .filter(Boolean)
            .join(',')
          return `${n.tagName}(${attrs})`
        })
        .join('+')
      out.push({ label, shape })
    }
    return out
  })
  // What each label means, by category rather than by first word.
  //
  // The first version took the first word, which made "Exited" and "Exited
  // with status 3" the same meaning — so replacing the crashed cross with a
  // red copy of the clean square passed. Those two are the pair the red line
  // exists for: finished and crashed, told apart at a glance.
  const meaningOf = (label) => {
    if (/^Exited with status/.test(label)) return 'crashed'
    if (/^Exited/.test(label)) return 'exited cleanly'
    if (/^Gone/.test(label)) return 'gone'
    return label.split(/[ —]/)[0].toLowerCase()
  }
  const byShape = new Map()
  for (const g of glyphs) {
    const meaning = meaningOf(g.label)
    const seen = byShape.get(g.shape)
    if (seen && seen !== meaning) {
      note('FAIL', 'ui',
        `"${seen}" and "${meaning}" are drawn with identical geometry, so they differ only by ` +
        'colour')
    }
    byShape.set(g.shape, meaning)
  }
  if (byShape.size < 2) {
    note('WARN', 'ui', `only ${byShape.size} distinct state glyph(s) on screen to compare`)
  }


  // A corpse you can only delete is not much use at 2am.
  const restart = rowOf('dies').locator('[data-testid="restart-session"]')
  if (!(await restart.isVisible().catch(() => false))) {
    note('FAIL', 'exit', 'a dead session offers no way to start it again')
  } else {
    await restart.click()
    let revived = false
    for (let i = 0; i < 30; i++) {
      const g = await glyphOf('dies')
      if (g.label && !g.label.startsWith('Exited')) { revived = true; break }
      await sleep(500)
    }
    if (!revived) {
      note('FAIL', 'exit', 'restarting a dead session left it looking dead')
    }
  }

  // The same way out, from the header of the session you are looking at.
  //
  // Two buttons, two places, and only the sidebar one had ever been pressed.
  // The header one is the one you reach for after reading the stack trace that
  // just scrolled past, which is the whole reason it exists — and an
  // affordance nobody clicks is one a refactor can quietly detach.
  //
  // Its own session and its own flag file: the check above revives `dies`, and
  // a die-once script is what makes "it restarted" distinguishable from "it
  // crashed again immediately".
  const headerFlag = join(DATA, 'header-restart-flag')
  await authed('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({
      projectId: proj.id,
      title: 'header-restart',
      command: ['bash', '-c',
        `test -f ${headerFlag} || { touch ${headerFlag}; echo boom >&2; exit 3; }; sleep 120`],
    }),
  })
  let headerDead = false
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    if ((await rowOf('header-restart').innerText().catch(() => '')).includes('exit 3')) {
      headerDead = true
      break
    }
  }
  if (!headerDead) {
    note('WARN', 'exit', 'the header restart check had no dead session to work with')
  } else {
    await rowOf('header-restart').click()
    await sleep(1200)
    const headerBtn = page.locator('[data-testid="restart-current"]')
    if (!(await headerBtn.isVisible().catch(() => false))) {
      note('FAIL', 'exit',
        'a crashed session offers no way to run it again from the header you are already ' +
        'looking at, which is where you are when you find out')
    } else {
      const tip = await headerBtn.getAttribute('title')
      if (!/status 3/.test(tip ?? '')) {
        note('WARN', 'exit',
          `the restart tooltip does not name the status it is recovering from: ${JSON.stringify(tip)}`)
      }
      await headerBtn.click()
      let back = false
      for (let i = 0; i < 40; i++) {
        await sleep(500)
        if (!(await rowOf('header-restart').innerText().catch(() => '')).includes('exit 3')) {
          back = true
          break
        }
      }
      if (!back) {
        note('FAIL', 'exit',
          'clicking restart in the header left the session showing its old exit status')
      } else if (await headerBtn.isVisible().catch(() => false)) {
        note('FAIL', 'exit',
          'the header still offers restart after a successful one, so it still says the ' +
          'session is dead')
      }
    }
  }

  // ── the panel says when it is guessing ───────────────────────────────────
  // Without state reporting the heuristic has only the terminal bell, and
  // Claude Code does not ring it when it stops for a decision — so the state
  // the panel exists to show would be silently missed. Saying so is the
  // difference between a limitation and a lie.
  await page.setViewportSize({ width: 1440, height: 900 })
  await sleep(600)
  // A link named after the agent, so the pane reports that command. What the
  // program does is irrelevant; the detector keys on its name.
  // Linked to python3 and not to sleep.
  //
  // The whole trick is that `pane_current_command` is the *name it was exec'd
  // as*, so a link called `claude` reads as claude. sleep will not play: a
  // multi-call coreutils build -- which is what this machine has -- looks at
  // argv[0], does not recognise "claude", and exits immediately with
  // `coreutils: unknown program`. The pane then holds a dead process and what
  // tmux reports is whatever is left, which is not the fixture's intent and is
  // not stable either.
  //
  // python3 does not care what it is called and blocks for as long as it is
  // told to, which is all this needs.
  execSync(`ln -sf "$(command -v python3)" ${JSON.stringify(join(DATA, 'claude'))}`)
  await authed('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({
      projectId: proj.id,
      command: [join(DATA, 'claude'), '-c', 'import time; time.sleep(600)'],
    }),
  })

  let sawNotice = false
  for (let i = 0; i < 30; i++) {
    if (await page.locator('[data-testid="state-guessed-notice"]').isVisible().catch(() => false)) {
      sawNotice = true
      break
    }
    await sleep(500)
  }
  if (!sawNotice) {
    const st = await (await authed('/api/state')).json()
    note('FAIL', 'honesty',
      `an agent is running with nothing reporting its state and the panel does not say so; ` +
      `stateGuessed=${st.stateGuessed}, commands=${JSON.stringify(st.sessions.map((x) => x.command))}`)
  } else {
    // It has to lead somewhere, not just complain.
    await page.locator('[data-testid="state-guessed-notice"]').click()
    await sleep(800)
    if (!(await page.locator('[data-testid="settings"]').isVisible().catch(() => false))) {
      note('FAIL', 'honesty', 'the notice does not open the place that fixes it')
    } else {
      // Opening the dialog is not enough. It shows one group at a time, so a
      // notice that lands on any other one has sent somebody to a page about
      // something else and told them it was the fix.
      const onReporting = await page
        .locator('[data-section="reporting"]')
        .isVisible()
        .catch(() => false)
      if (!onReporting) {
        const at = await page.locator('[data-testid="settings-body"]').getAttribute('data-group')
          .catch(() => null)
        note('FAIL', 'honesty',
          `the notice opens the settings dialog on ${at}, not on state reporting`)
      }
      await page.locator('[data-testid="settings-close"]').click()
      await sleep(400)
    }
    await page.screenshot({ path: join(SHOTS, 'guessing.png') })
  }

  // ── passkeys ─────────────────────────────────────────────────────────────
  // Driven through a virtual authenticator, because the only way to know a
  // WebAuthn implementation works is to complete a ceremony with a browser.
  await page.setViewportSize({ width: 1440, height: 900 })
  await sleep(500)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })

  const openSettings = page.locator('[data-testid="settings-open"]')
  if (!(await openSettings.isVisible().catch(() => false))) {
    note('FAIL', 'settings', 'no settings control')
  } else {
    await openSettings.click()
    await sleep(900)

    // ── dialog focus ───────────────────────────────────────────────────────
    //
    // Tab stays inside, Escape closes from anywhere inside, and the keyboard
    // goes back to the control that opened the dialog. All three were missing
    // in every engine: Tab walked into the page behind, and closing left the
    // focus on <body>.
    {
      const inside = (sel) =>
        page.evaluate((q) => document.querySelector(q)?.contains(document.activeElement) === true, sel)
      const onOpener = (testid) =>
        page.evaluate((id) => document.activeElement === document.querySelector(`[data-testid="${id}"]`), testid)
      let escaped = 0
      for (let i = 0; i < 30; i++) {
        await page.keyboard.press('Tab')
        if (!(await inside('[data-testid="settings"]'))) escaped++
      }
      if (escaped) note('FAIL', 'dialog-focus', `Tab left the settings dialog ${escaped} times in 30 presses`)
      // Backwards too, from the first element.
      let escapedBack = 0
      for (let i = 0; i < 30; i++) {
        await page.keyboard.press('Shift+Tab')
        if (!(await inside('[data-testid="settings"]'))) escapedBack++
      }
      if (escapedBack) note('FAIL', 'dialog-focus', `Shift+Tab left the settings dialog ${escapedBack} times in 30 presses`)
      // Escape from inside the body, not from the rail.
      await page.locator('[data-testid="settings-body"] button:visible, [data-testid="settings-body"] input:visible').first().focus()
      await page.keyboard.press('Escape')
      await sleep(400)
      if ((await page.locator('[data-testid="settings"]').count()) !== 0) {
        note('FAIL', 'dialog-focus', 'Escape with the focus inside the settings body did not close it')
      } else if (!(await onOpener('settings-open'))) {
        note('FAIL', 'dialog-focus', 'closing the settings did not return the focus to the gear')
      } else {
        note('PASS', 'dialog-focus', 'settings: Tab contained both ways, Escape closes, focus back on the gear')
      }

      // ── leaving ────────────────────────────────────────────────────────
      //
      // A dialog used to be removed between two frames. Now it plays an exit
      // (Presence.tsx): still in the page for a moment after it is closed,
      // inert and marked leaving, with the focus already back on the gear --
      // and gone once the exit is over. Arriving is a spring, which a
      // computed linear() timing function is the only outside trace of.
      // Under reduced motion there is nothing to wait for.
      {
        const settings = page.locator('[data-testid="settings"]')
        await openSettings.click()
        await sleep(700)
        const timing = await settings.evaluate((el) => getComputedStyle(el).animationTimingFunction).catch(() => '')
        if (!/linear\(/.test(timing)) note('FAIL', 'motion', `the settings dialog arrives on ${timing || 'nothing'}, not a spring`)
        await page.locator('[data-testid="settings-close"]').click()
        const during = await page.evaluate(() => {
          const d = document.querySelector('[data-testid="settings"]')
          return d
            ? {
                leaving: d.closest('[data-vp-leaving]') !== null,
                inert: d.closest('[inert]') !== null,
                exit: d.getAnimations().some((a) => a.animationName?.endsWith('-out')),
                gear: document.activeElement === document.querySelector('[data-testid="settings-open"]'),
              }
            : null
        })
        await sleep(700)
        const left = await settings.count()
        if (!during) note('FAIL', 'motion', 'the settings dialog vanished on close instead of leaving')
        else if (!during.leaving || !during.inert || !during.exit) {
          note('FAIL', 'motion', `closing settings: ${JSON.stringify(during)}`)
        } else if (!during.gear) note('FAIL', 'motion', 'while the settings dialog leaves, the focus is not on the gear')
        else if (left !== 0) note('FAIL', 'motion', 'the settings dialog was still there 700ms after closing')
        else {
          await page.emulateMedia({ reducedMotion: 'reduce' })
          await openSettings.click()
          await sleep(300)
          await page.locator('[data-testid="settings-close"]').click()
          await sleep(60)
          const still = await settings.count()
          await page.emulateMedia({ reducedMotion: null })
          if (still !== 0) note('FAIL', 'motion', 'under reduced motion the settings dialog still waits to leave')
          else note('PASS', 'motion', `settings arrives on a spring, leaves inert with the focus back, gone after; at once under reduced motion`)
        }
      }

      await openSettings.click()
      await sleep(900)

      // The directory picker, from the sidebar's add button.
      const add = page.locator('[data-testid="add-project"]:visible').first()
      if (await add.count()) {
        // The settings dialog is covering the sidebar's button.
        await page.locator('[data-testid="settings-close"]').click()
        await sleep(400)
        await add.focus()
        await add.click()
        await page.waitForSelector('[data-testid="dir-picker"]', { timeout: 5000 }).catch(() => {})
        await sleep(500)
        let out = 0
        for (let i = 0; i < 30; i++) {
          await page.keyboard.press('Tab')
          if (!(await inside('[data-testid="dir-picker"]'))) out++
        }
        if (out) note('FAIL', 'dialog-focus', `Tab left the directory picker ${out} times in 30 presses`)
        await page.keyboard.press('Escape')
        await sleep(400)
        const gone = (await page.locator('[data-testid="dir-picker"]').count()) === 0
        const back = await page.evaluate(
          () => document.activeElement === document.querySelector('[data-testid="add-project"]:not([hidden])') ||
            document.activeElement?.getAttribute('data-testid') === 'add-project',
        )
        if (!gone) note('FAIL', 'dialog-focus', 'Escape did not close the directory picker')
        else if (!back) note('FAIL', 'dialog-focus', 'closing the directory picker did not return the focus to the add button')
        else if (!out) note('PASS', 'dialog-focus', 'directory picker: Tab contained, Escape closes, focus back on the add button')
        await openSettings.click()
        await sleep(900)
      } else {
        note('FAIL', 'dialog-focus', 'no add-project control to open the directory picker from')
      }
    }

    // ── settings ───────────────────────────────────────────────────────────
    //
    // Seven groups on a rail, one on screen, and a link to the sharing page.
    // Every block below says which one it needs; the gear opens on Sessions,
    // and the hooks are under Agents.
    const rail = await page.locator('[data-testid="settings-rail"] [role="tab"]').count()
    if (rail !== 7) {
      note('FAIL', 'settings', `the settings rail has ${rail} groups on it, expected 7`)
    }
    // Sharing is a page now, and the rail still says the word: as a link to
    // the page, not as a fifth tab.
    {
      const link = page.locator('[data-testid="settings-sharing-link"]')
      const href = await link.getAttribute('href').catch(() => null)
      if (href !== '/sharing') {
        note('FAIL', 'settings', `the rail's sharing item points at ${JSON.stringify(href)}, expected /sharing`)
      }
    }
    await page.screenshot({ path: join(SHOTS, 'settings.png') })

    // What it would write has to be readable before agreeing to it, and it
    // has to be valid JSON — a snippet that does not parse is worse than none.
    await settingsGroup(page, 'agents')
    await page.locator('[data-testid="hooks-preview"]').click()
    await sleep(400)
    const snippet = await page.locator('[data-testid="hooks-status"] pre').first().innerText().catch(() => '')
    try {
      JSON.parse(snippet)
    } catch {
      note('FAIL', 'settings', `the hook snippet is not valid JSON: ${JSON.stringify(snippet.slice(0, 200))}`)
    }


    // ── which agents the reporting section offers ──────────────────────────
    //
    // A tick list, and the thing worth driving is that it is the *setting*
    // that decides the rows: the panel knows five agents and offers three
    // until told otherwise. Nothing in this file had ever clicked one of
    // these, so a checkbox that did not save, or saved and did not change the
    // rows, would have gone out green.
    {
      // The block's testid is the row's own: claude's is `hooks`, and the
      // others are `<agent>-hooks`.
      const rowFor = (testid) => page.locator(`[data-testid="${testid}-block"]`)
      const kimiBefore = await rowFor('kimi-hooks').isVisible().catch(() => false)
      const claudeBefore = await rowFor('hooks').isVisible().catch(() => false)
      if (kimiBefore || !claudeBefore) {
        note('FAIL', 'reporting',
          `a panel nobody has configured shows claude=${claudeBefore} kimi=${kimiBefore}; ` +
          'it should offer claude, codex and opencode and no more')
      } else {
        note('PASS', 'reporting', 'the default three agents are offered and the other two are not')
      }

      await page.locator('[data-testid="hook-agent-kimi"]').click()
      await sleep(700)
      if (!(await rowFor('kimi-hooks').isVisible().catch(() => false))) {
        note('FAIL', 'reporting', 'ticking Kimi Code did not put its row on the page')
      } else {
        // And it is the server that remembers, not this tab: the settings
        // dialog is reopened from a fresh load below.
        await page.reload()
        await sleep(1500)
        await page.locator('[data-testid="settings-open"]').click()
        await sleep(900)
        await settingsGroup(page, 'agents')
        const stillThere = await rowFor('kimi-hooks').isVisible().catch(() => false)
        const stillTicked = await page
          .locator('[data-testid="hook-agent-kimi"]')
          .isChecked()
          .catch(() => false)
        if (!stillThere || !stillTicked) {
          note('FAIL', 'reporting',
            `after a reload the Kimi row is ${stillThere ? 'there' : 'gone'} and the tick is ` +
            `${stillTicked ? 'on' : 'off'}; the setting did not reach the server`)
        } else {
          note('PASS', 'reporting', 'a ticked agent survives a reload')
        }
        // Put it back, so the rest of this run sees the panel it expects.
        await page.locator('[data-testid="hook-agent-kimi"]').click()
        await sleep(700)
        if (await rowFor('kimi-hooks').isVisible().catch(() => false)) {
          note('FAIL', 'reporting', 'unticking Kimi Code left its row on the page')
        }
      }
    }

    // ── webhooks ───────────────────────────────────────────────────────────
    //
    // Adding a custom one. It is empty by definition -- choosing the option
    // that says you will type the URL yourself and being handed one is worse
    // than nothing -- and the button used to POST the list the moment it was
    // pressed, so the server answered 400 "a webhook needs a URL" and nothing
    // was ever added. 「点添加自定义web hook会报错」, every time, and nothing
    // here had ever opened this page.
    await page.locator('[data-testid="settings-group-notify"]').click()
    await sleep(700)
    const addButtons = page.locator('[data-testid="webhook-add"]')
    const addCount = await addButtons.count()
    if (addCount === 0) {
      note('FAIL', 'webhooks', 'no way to add a webhook on the notifications group')
    } else {
      const rowsBefore = await page.locator('[data-testid="webhook-row"]').count()
      // The last preset is the custom one: the only one with no URL in it.
      await addButtons.nth(addCount - 1).click()
      await sleep(600)
      const rowsAfter = await page.locator('[data-testid="webhook-row"]').count()
      const toastText = await page
        .locator('[data-testid="toast"]')
        .allInnerTexts()
        .catch(() => [])
      if (rowsAfter !== rowsBefore + 1) {
        note('FAIL', 'webhooks',
          `adding a custom webhook went from ${rowsBefore} rows to ${rowsAfter}` +
          (toastText.length ? `, saying: ${JSON.stringify(toastText.join(' / '))}` : ''))
      } else if (toastText.some((x) => /error|失败|URL|地址/i.test(x))) {
        note('FAIL', 'webhooks',
          `the row was added and it complained anyway: ${JSON.stringify(toastText.join(' / '))}`)
      } else {
        note('PASS', 'webhooks', 'a custom webhook can be added and is not saved empty')
      }
      // And saving it while it is still empty is refused in words, not by a
      // 400 landing on top of the form.
      const saveBtn = page.locator('[data-testid="webhook-save"]')
      if (await saveBtn.isVisible().catch(() => false)) {
        await saveBtn.click()
        await sleep(700)
        const said = await page.locator('[data-testid="toast"]').allInnerTexts().catch(() => [])
        if (said.length === 0) {
          note('FAIL', 'webhooks', 'saving a webhook with no URL said nothing at all')
        } else {
          note('PASS', 'webhooks', `saving an empty one is refused: ${JSON.stringify(said.join(' / '))}`)
        }
      }
    }
    await page.locator('[data-testid="settings-group-agents"]').click()
    const discardWebhook = page.locator('[data-testid="confirm-yes"]')
    if (await discardWebhook.waitFor({ state: 'visible', timeout: 1000 }).then(() => true, () => false)) await discardWebhook.click()
    await sleep(600)

    const installBtn = page.locator('[data-testid="hooks-install"]')
    if (await installBtn.isVisible().catch(() => false)) {
      await installBtn.click()
      let installed = false
      for (let i = 0; i < 25; i++) {
        if (await page.locator('[data-testid="hooks-remove"]').isVisible().catch(() => false)) {
          installed = true
          break
        }
        await sleep(400)
      }
      if (!installed) {
        note('FAIL', 'settings', 'installing the hooks did not change the state')
      } else {
        // Installing hooks does nothing to the sessions already open, because
        // an agent reads them when it starts — and in a panel built for a
        // dozen long-lived agents, that is all of them. Without a word about
        // it the status says installed, every state stays guessed, and there
        // is nothing on screen connecting the two.
        //
        // Claude Code cannot explain it either. Its own instruction, in the
        // binary: "Tell the user to open `/hooks` once (reloads config) or
        // restart — you can't do this yourself".
        const noteShown = await page
          .locator('[data-testid="hooks-restart-note"]')
          .isVisible()
          .catch(() => false)
        if (!noteShown) {
          note('FAIL', 'settings',
            'installing hooks says nothing about the sessions already running, which ' +
            'will keep guessing until each one reloads or restarts')
        }
        const statusText = await page.locator('[data-testid="hooks-status"]').innerText().catch(() => '')
        if (/reporting \d+ events/.test(statusText)) {
          note('FAIL', 'settings',
            'the status claims the hooks are reporting; the panel has read a file and ' +
            'heard from nothing, and for every open session it is not true')
        }

        // Removable, or it is a change to somebody's configuration with no way
        // back.
        await page.locator('[data-testid="hooks-remove"]').click()
        let removed = false
        for (let i = 0; i < 25; i++) {
          if (await page.locator('[data-testid="hooks-install"]').isVisible().catch(() => false)) {
            removed = true
            break
          }
          await sleep(400)
        }
        if (!removed) note('FAIL', 'settings', 'the hooks could not be removed again')
      }
    }

    // The hook install must have landed in the throwaway home, not the real
    // one. Getting this wrong edits the machine's actual agent configuration,
    // which is what happened the first time this check ran.
    const settingsPathShown = await page
      .locator('[data-testid="hooks-status"]')
      .innerText()
      .catch(() => '')
    if (!settingsPathShown.includes(FAKE_HOME)) {
      note('FAIL', 'settings',
        `the hooks target is outside the throwaway home: ${JSON.stringify(settingsPathShown.slice(0, 200))}`)
    }

    await settingsGroup(page, 'panel')
    const status = await page.locator('[data-testid="settings-status"]').innerText().catch(() => '')
    for (const want of ['Version', 'Uptime', 'Sessions', 'tmux socket', 'Listening']) {
      if (!status.includes(want)) {
        note('FAIL', 'settings', `status is missing ${want}: ${JSON.stringify(status.slice(0, 200))}`)
      }
    }
    if (/undefined|NaN/.test(status)) {
      note('FAIL', 'settings', `status rendered a broken value: ${JSON.stringify(status)}`)
    }

    // The status has to keep being true while you are looking at it.
    //
    // Half of what this dialog shows is live — uptime, session count, how many
    // browsers are watching — and it was fetched once when the dialog opened.
    // A settings page for observing the backend that stops observing the
    // moment you open it answers a question about the past.
    const uptimeNow = () =>
      page.locator('[data-testid="settings-status"]').innerText().catch(() => '')
    const statusBefore = await uptimeNow()
    await sleep(6000)
    const statusAfter = await uptimeNow()
    if (statusBefore && statusBefore === statusAfter) {
      note('FAIL', 'settings',
        'the status block is identical six seconds later, so nothing is being refreshed while ' +
        `the dialog is open: ${JSON.stringify(statusBefore.slice(0, 120))}`)
    }

    // ── updates ───────────────────────────────────────────────────────────
    //
    // The section above the status block. What can be checked here without a
    // release to install: the current version is on screen, the automatic
    // check is a setting the server keeps, and pressing the button ends in
    // one of the sentences the panel has for the answer rather than nothing
    // or a raw error. Which sentence depends on the machine -- a dev build
    // that reaches GitHub is told it cannot be compared; an offline runner is
    // told GitHub cannot be reached -- and both are right.
    const updateCurrent = await page.locator('[data-testid="update-current"]').innerText().catch(() => '')
    if (!/dev|\d+\.\d+\.\d+/.test(updateCurrent)) {
      note('FAIL', 'settings', `the update section does not show the running version: ${JSON.stringify(updateCurrent)}`)
    }
    const autoCheck = page.locator('[data-testid="update-auto-check"]')
    if (!(await autoCheck.isChecked().catch(() => false))) {
      note('FAIL', 'settings', 'the automatic update check is off on a fresh panel; it is meant to be on until turned off')
    } else {
      // The setting is the server's: it has to survive leaving the group.
      await autoCheck.click()
      await sleep(500)
      await settingsGroup(page, 'account')
      await settingsGroup(page, 'panel')
      await sleep(800)
      if (await autoCheck.isChecked().catch(() => true)) {
        note('FAIL', 'settings', 'the automatic update check came back on after leaving the group; the setting is not the server\'s')
      }
      await autoCheck.click()
      await sleep(500)
    }
    await page.locator('[data-testid="update-check"]').click()
    let updateSaid = ''
    for (let i = 0; i < 60; i++) {
      await sleep(500)
      updateSaid = await page.locator('[data-testid="update-status"]').innerText().catch(() => '')
      if (updateSaid && !/Checking|正在检查/.test(updateSaid)) break
    }
    const known = [
      'Up to date', 'is available', 'development build', 'No releases', 'no archive',
      'cannot be reached', 'did not answer', 'rate-limited',
    ]
    if (!known.some((k) => updateSaid.includes(k))) {
      note('FAIL', 'settings', `the update check ended in no sentence the panel has: ${JSON.stringify(updateSaid.slice(0, 200))}`)
    }
    if (/undefined|NaN|\[object/.test(updateSaid)) {
      note('FAIL', 'settings', `the update status rendered a broken value: ${JSON.stringify(updateSaid)}`)
    }
    const checkedLine = await page.locator('[data-testid="update-checked"]').innerText().catch(() => '')
    if (!/Last checked|上次检查|Checking|正在检查/.test(checkedLine)) {
      note('FAIL', 'settings', `after a check the section does not say when: ${JSON.stringify(checkedLine)}`)
    }
    await page.screenshot({ path: join(SHOTS, 'settings-update.png') })

    await settingsGroup(page, 'account')
    // The rows say what happened in the reader's language, so the raw event
    // name is looked for where the row keeps it, in its title.
    const signIns = await page.locator('[data-testid="settings-audit"] [title="login"]').count().catch(() => 0)
    if (signIns === 0) {
      note('WARN', 'settings', 'the activity log shows no sign-in')
    }

    // Changing the password, from the page rather than from SQLite.
    //
    // There was no way to do it from anywhere: the wizard set one once and
    // nothing could replace it, so "this leaked" meant stopping the panel and
    // editing the database by hand.
    const wrongFirst = page.locator('[data-testid="password-current"]')
    if ((await wrongFirst.count()) === 0) {
      note('FAIL', 'settings', 'there is no way to change the password')
    } else {
      // The current one is required: a stolen cookie must not be enough to
      // lock the owner out of their own panel.
      await wrongFirst.fill('not the password')
      await page.locator('[data-testid="password-next"]').fill('a brand new long password')
      await page.locator('[data-testid="password-submit"]').click()
      await sleep(1200)
      if (!(await page.locator('[data-testid="password-error"]').isVisible().catch(() => false))) {
        note('FAIL', 'settings', 'a wrong current password was accepted, or reported nothing')
      }

      await wrongFirst.fill(PASSWORD)
      await page.locator('[data-testid="password-next"]').fill(NEW_PASSWORD)
      await page.locator('[data-testid="password-submit"]').click()
      let changed = false
      for (let i = 0; i < 20; i++) {
        if (await page.locator('[data-testid="password-done"]').isVisible().catch(() => false)) {
          changed = true
          break
        }
        await sleep(300)
      }
      if (!changed) {
        const why = await page.locator('[data-testid="password-error"]').innerText().catch(() => '')
        note('FAIL', 'settings', `the password did not change: ${JSON.stringify(why)}`)
      } else {
        // This browser keeps working — being signed out of the page you just
        // used to change your password reads as the change having failed.
        const stillIn = await page.locator('[data-testid="sidebar"]').isVisible().catch(() => false)
        if (!stillIn) {
          note('FAIL', 'settings', 'changing the password signed out the browser that changed it')
        }
        // And the old one is genuinely gone.
        const relog = await fetch(`${BASE}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
        })
        if (relog.ok) {
          note('FAIL', 'settings', 'the old password still signs in after a change')
        }
      }
    }

    // ── sharing ───────────────────────────────────────────────────────────
    //
    // Pages and their links, on a page of their own, with the new-page form
    // open, since that is the widest thing it draws.
    {
      // The rail's link is how somebody who knew sharing as a settings group
      // gets there. Followed rather than typed, so the link is what is
      // tested — and it is a navigation, so the cookie that signed the panel
      // in is what signs the page in: a sign-in form here is the whole
      // feature gone.
      await page.locator('[data-testid="settings-sharing-link"]').click()
      const arrived = await page
        .waitForSelector('[data-testid="sharing"]', { timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      if (!arrived) {
        const askedToSignIn = await page.locator('[data-testid="login-form"]').isVisible().catch(() => false)
        note('FAIL', 'sharing', askedToSignIn
          ? 'the sharing page asked for a sign-in the panel had already done'
          : 'following the rail\'s sharing link did not reach the sharing page')
      }
      if (!page.url().endsWith('/sharing')) {
        note('FAIL', 'sharing', `the sharing page is at ${page.url()}, expected /sharing`)
      }
      // The header keeps the four things the panel's header has. Sign-out
      // here is what makes this a page and not a leak: a page on the panel's
      // cookie with no way out of it is a laptop left signed in.
      for (const id of ['sharing-back', 'sharing-language', 'theme-toggle', 'sign-out']) {
        if (!(await page.locator(`[data-testid="${id}"]`).isVisible().catch(() => false))) {
          note('FAIL', 'sharing', `the sharing page's header has no ${id}`)
        }
      }
      const add = page.locator('[data-testid="page-new"]')
      if ((await add.count()) === 0) {
        note('FAIL', 'sharing', 'the sharing page offers no way to make a share page')
      } else {
        await add.click()
        await sleep(300)
      }

      // Nothing on this page is wider than the page.
      //
      // The overflow scan two hundred lines up does not see this one: the
      // page *is* a scroller, so a row that outgrows it sideways is
      // "reachable" and reported as fine. It was not fine once: a link's row
      // was nine `shrink-0` fields in one line, `overflow-y: auto` computes
      // `overflow-x` to `auto` behind it, and the settings dialog this lived
      // in scrolled sideways.
      //
      // Asked at three widths, because the row that fits a desktop is not the
      // row that fits the phone this panel is read on at 2am.
      for (const [w, h] of [[1440, 900], [1024, 800], [390, 844]]) {
        await page.setViewportSize({ width: w, height: h })
        await sleep(700)
        const over = await page.evaluate(() => {
          const body = document.querySelector('[data-testid="sharing-page"]')
          return body ? body.scrollWidth - body.clientWidth : -1
        })
        if (over < 0) {
          note('FAIL', 'sharing', `the sharing page was not on screen at ${w}px`)
        } else if (over > 1) {
          note('FAIL', 'sharing', `the sharing page is ${over}px wider than the window at ${w}px`)
        } else {
          note('PASS', 'sharing', `the sharing page fits the window at ${w}px`)
        }
      }
      await page.setViewportSize({ width: 1440, height: 900 })
      await sleep(700)
      await page.screenshot({ path: join(SHOTS, 'sharing-page.png') })

      // And the way back is the panel, signed in, with the dialog where the
      // blocks below expect it.
      await page.locator('[data-testid="sharing-back"]').click()
      const home = await page
        .waitForSelector('[data-testid="sidebar"]', { timeout: 15000 })
        .then(() => true)
        .catch(() => false)
      if (!home) {
        note('FAIL', 'sharing', 'the way back from the sharing page did not reach the panel')
      }
      await sleep(600)
      await page.locator('[data-testid="settings-open"]').click()
      await sleep(900)
    }

    // Naming the passkey is the panel's own field now, not window.prompt. The
    // dialog is asked for from inside the settings modal, so this also covers
    // it being drawn above one.
    await settingsGroup(page, 'account')
    await page.locator('[data-testid="passkey-add"]').click()
    const named = await page
      .waitForSelector('[data-testid="confirm-field"]', { timeout: 5000 })
      .then(() => true)
      .catch(() => false)
    if (!named) {
      note('FAIL', 'passkey', 'adding a passkey asked for no name')
    } else {
      await page.locator('[data-testid="confirm-field"]').fill('Virtual key')
      await page.locator('[data-testid="confirm-yes"]').click()
    }
    let registered = false
    for (let i = 0; i < 30; i++) {
      if ((await page.locator('[data-testid="passkey-row"]').count()) > 0) { registered = true; break }
      await sleep(400)
    }
    if (!registered) {
      note('FAIL', 'passkey', 'registering a passkey produced no entry')
    } else {
      // Now the part that matters: signing in with it and no password.
      await page.locator('[data-testid="settings-close"]').click()
      await sleep(400)
      await page.locator('[data-testid="sign-out"]').click()
      await page.waitForSelector('[data-testid="login-form"]', { timeout: 10000 })
        .catch(() => note('FAIL', 'passkey', 'signing out did not return to the sign-in screen'))
      await sleep(600)

      const passkeyButton = page.locator('[data-testid="passkey-signin"]')
      if (!(await passkeyButton.isVisible().catch(() => false))) {
        note('FAIL', 'passkey', 'the sign-in screen offers no passkey option')
      } else {
        await passkeyButton.click()
        const back = await page
          .waitForSelector('[data-testid="sidebar"], [data-testid="sidebar-rail"]', { timeout: 15000 })
          .then(() => true)
          .catch(() => false)
        if (!back) {
          const err = await page.locator('[data-testid="auth-error"]').innerText().catch(() => '')
          note('FAIL', 'passkey', `signing in with a passkey failed: ${JSON.stringify(err)}`)
        }
        await page.screenshot({ path: join(SHOTS, 'passkey.png') })
      }
    }
  }

} catch (e) {
  note('FAIL', 'harness', String(e))
} finally {
  for (const e of [...new Set(pageErrors)]) note('FAIL', 'js', `uncaught: ${e}`)
  await cleanup()
}

const order = { FAIL: 0, WARN: 1, INFO: 2 }
findings.sort((a, b) => order[a.sev] - order[b.sev])
const fails = findings.filter((f) => f.sev === 'FAIL').length
console.log(`\n=== render check: ${fails} FAIL, ${findings.filter(f => f.sev === 'WARN').length} WARN ===`)
for (const f of findings) console.log(`[${f.sev}] ${f.area}: ${f.msg}`)
console.log(`\nscreenshots: ${SHOTS}`)
// Flush before exiting, and then exit deliberately.
//
// Node's stdout is asynchronous when it is a pipe — which it is whenever this
// runs under make, CI, or anything capturing the output — and process.exit()
// abandons whatever has not been flushed. The findings and the verdict are the
// last thing printed and therefore the first thing lost: three runs of the
// scale check in a row produced a different amount of output each time, one of
// them stopping mid-way with no verdict at all, and the missing lines were
// read as the run having crashed.
//
// Setting only process.exitCode would flush, but it also waits for the event
// loop to drain, and one stray handle from a browser or a child process would
// hang the check instead of ending it. Flush, then exit.
await new Promise((resolve) => process.stdout.write('', resolve))
process.exit(fails > 0 ? 1 : 0)
