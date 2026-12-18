// Many disks and many cores, in a browser.
//
//   npm run build && (cd .. && go build -o vibepanel ./cmd/vibepanel)
//   npm run check:monitor
//
// The machine this is written on has one disk and eighteen cores, which is
// exactly the shape that hid both problems: the corner showed one disk, and
// the per-core view averaged pairs past 32 so a pinned core read as half. So
// the samples here are made up -- /api/system is answered by the check, with
// three disks (the fullest not the data directory's, one with a long mount
// name) on a 64-core, two-socket machine whose one busy core is invisible in
// the total -- and the panel is asked what it draws. Then one disk and eight
// cores, which must look as it always did.
import { chromium } from 'playwright'
import { spawn, execSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assertFreshBuild } from './lib/fresh.mjs'
import { sweepStaleSockets } from './lib/stale.mjs'
import { answerSignIns } from './lib/signins.mjs'
const BIN = process.argv[2] ?? new URL('../../vibepanel', import.meta.url).pathname
assertFreshBuild(BIN, new URL('../../', import.meta.url).pathname)
sweepStaleSockets((msg) => console.log(`==> ${msg}`))
const SHOTS = process.argv[3] ?? join(tmpdir(), 'vpmon-shots')
mkdirSync(SHOTS, { recursive: true })

const PORT = await new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})
const SOCKET = `vpmon-${process.pid}`
const DATA = mkdtempSync(join(tmpdir(), 'vpmon-'))
// Its own home, for the reason archive-check gives.
const FAKE_HOME = mkdtempSync(join(tmpdir(), 'vpmon-home-'))
const BASE = `http://127.0.0.1:${PORT}`
const USERNAME = 'monuser'
const PASSWORD = 'a sufficiently long password'
const GiB = 1024 ** 3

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
    VIBEPANEL_EPHEMERAL_DIR: join(DATA, 'temp'),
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
  if (res.status >= 400) throw new Error(`${init.method ?? 'GET'} ${path} -> ${res.status} ${await res.text()}`)
  return res
}

const disk = (mount, device, totalGiB, usedPct, roles, projects, rates = [null, null]) => ({
  mount,
  device,
  fsType: 'ext4',
  total: totalGiB * GiB,
  free: Math.round(totalGiB * GiB * (1 - usedPct / 100)),
  readRate: rates[0],
  writeRate: rates[1],
  roles,
  projects,
})

/** Three disks, 64 cores on two sockets, core 37 flat out and the total at 4%. */
function busyMachine(real) {
  const cores = Array.from({ length: 64 }, (_, i) => (i === 37 ? 100 : 2))
  return {
    ...real,
    cpuReadable: true,
    cpuPercent: 4,
    cores: 64,
    corePercents: cores,
    corePackages: cores.map((_, i) => (i < 32 ? 0 : 1)),
    diskTotal: 500 * GiB,
    diskFree: 300 * GiB,
    diskPath: '/home/me/.local/share/vibepanel',
    disks: [
      disk('/', '/dev/nvme0n1p2', 500, 40, ['data', 'pasted', 'pages'], 2, [1200, 64000]),
      disk('/mnt/projects', '/dev/sdb1', 2000, 97, ['temp'], 5, [52_000_000, 9_000_000]),
      disk('/mnt/a-rather-long-mount-point-name-for-the-backup-disk', '/dev/sdc1', 4000, 12, [], 1),
    ],
  }
}

/** 128 cores on one socket: the grid, every core a cell, core 99 flat out. */
function wideMachine(real) {
  const m = busyMachine(real)
  const cores = Array.from({ length: 128 }, (_, i) => (i === 99 ? 100 : 3))
  return { ...m, cores: 128, corePercents: cores, corePackages: undefined }
}

/** One disk, eight cores: what most machines are, and what it always looked like. */
function plainMachine(real) {
  const cores = [30, 20, 25, 40, 10, 15, 22, 18]
  return {
    ...real,
    cpuReadable: true,
    cpuPercent: 22,
    cores: 8,
    corePercents: cores,
    corePackages: undefined,
    diskTotal: 500 * GiB,
    diskFree: 200 * GiB,
    diskPath: '/data',
    disks: [disk('/', '/dev/sda1', 500, 60, ['data', 'temp', 'pasted', 'pages'], 3)],
  }
}

async function signIn(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-testid="login-form"]').waitFor({ timeout: 10000 })
  await page.locator('[data-testid="auth-username"]').fill(USERNAME)
  await page.locator('[data-testid="auth-password"]').fill(PASSWORD)
  await page.locator('[data-testid="auth-submit"]').click()
  await page.locator('[data-testid="add-ephemeral"]').first().waitFor({ timeout: 10000 })
}

/** Nothing inside `sel` may reach past its own right edge or the viewport's. */
async function fits(page, sel, area) {
  const over = await page.evaluate((s) => {
    const root = document.querySelector(s)
    if (!root) return ['(missing)']
    const edge = Math.min(document.documentElement.clientWidth, root.getBoundingClientRect().right)
    const out = []
    for (const el of root.querySelectorAll('*')) {
      const r = el.getBoundingClientRect()
      if (r.width > 0 && r.right > edge + 1) out.push(`${el.tagName.toLowerCase()}[${el.getAttribute('data-testid') ?? ''}] right=${Math.round(r.right)} > ${Math.round(edge)}`)
    }
    return out.slice(0, 5)
  }, sel)
  if (over.length > 0) note('FAIL', area, `${sel} does not fit: ${over.join('; ')}`)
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
  const alpha = await (await api('/api/projects', { method: 'POST', body: JSON.stringify({ path: dir, name: 'alpha' }) })).json()
  await api('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ projectId: alpha.id, command: ['sleep', '600'], title: 'long job' }),
  })

  // The real server's disks first: the list is filled in the background, so
  // within a few seconds of starting it has the data directory's disk.
  let realDisks = []
  for (let i = 0; i < 40 && realDisks.length === 0; i++) {
    realDisks = (await (await api('/api/system')).json()).disks ?? []
    if (realDisks.length === 0) await sleep(250)
  }
  if (!realDisks.some((d) => d.roles.includes('data') && d.total > 0)) {
    note('FAIL', 'server', `the real disk list has no data directory: ${JSON.stringify(realDisks)}`)
  }
  if (!realDisks.some((d) => d.projects >= 1)) {
    note('FAIL', 'server', `the real disk list does not count the project: ${JSON.stringify(realDisks)}`)
  }

  browser = await chromium.launch({ headless: true })

  answerSignIns(browser)

  for (const [shape, make] of [['busy', busyMachine], ['wide', wideMachine], ['plain', plainMachine]]) {
    for (const [w, h, scheme] of [[1440, 900, 'light'], [1100, 800, 'dark']]) {
      const area = `${shape}-${w}-${scheme}`
      const ctx = await browser.newContext({
        serviceWorkers: 'block',
        viewport: { width: w, height: h },
        colorScheme: scheme,
        locale: scheme === 'dark' ? 'zh-CN' : 'en-US',
      })
      const page = await ctx.newPage()
      page.on('pageerror', (e) => pageErrors.push(String(e)))
      await page.route('**/api/system', async (route) => {
        const res = await route.fetch()
        const real = await res.json()
        await route.fulfill({ response: res, body: JSON.stringify(make(real)), contentType: 'application/json' })
      })
      await signIn(page)
      const strip = page.locator('[data-testid="system-strip"]')
      await strip.waitFor({ timeout: 10000 })
      await sleep(800)

      // ── The corner ──────────────────────────────────────────────────────
      const diskRow = await page.locator('[data-testid="system-strip-disk"]').innerText()
      const diskDetail = await page.locator('[data-testid="system-strip-disk-detail"]').innerText()
      const cpuDetail = await page.locator('[data-testid="system-strip-cpu-detail"]').innerText()
      if (shape !== 'plain') {
        if (!diskRow.includes('97%')) note('FAIL', area, `the corner does not show the fullest disk: ${JSON.stringify(diskRow)}`)
        if (!diskDetail.includes('projects')) note('FAIL', area, `the corner does not say which disk: ${JSON.stringify(diskDetail)}`)
        if (!/100%/.test(cpuDetail)) note('FAIL', area, `the corner does not name the pinned core: ${JSON.stringify(cpuDetail)}`)
        const title = await page.locator('[data-testid="system-strip-disk"]').getAttribute('title')
        if (!title || !title.includes('/mnt/projects') || !title.includes('backup')) {
          note('FAIL', area, `the disk row's title does not list every disk: ${JSON.stringify(title)}`)
        }
      } else {
        if (!diskRow.includes('60%')) note('FAIL', area, `one disk shows ${JSON.stringify(diskRow)}`)
        if (/100%|单核|one core/.test(cpuDetail)) note('FAIL', area, `a machine with no pinned core says it has one: ${cpuDetail}`)
        if (!/8/.test(cpuDetail)) note('FAIL', area, `the core count is gone: ${JSON.stringify(cpuDetail)}`)
      }
      // Every row one line: a detail that wraps moves everything under it.
      const heights = await page.$$eval('[data-testid="system-strip"] > div', (els) => els.map((e) => e.getBoundingClientRect().height))
      if (heights.some((x) => x > 24)) note('FAIL', area, `a corner row wrapped: ${heights.join(', ')}`)
      await fits(page, '[data-testid="system-strip"]', area)
      await strip.screenshot({ path: join(SHOTS, `${area}-strip.png`) })

      // ── The full monitor ────────────────────────────────────────────────
      await page.locator('[data-testid="dock-open-monitor"]').click()
      const view = page.locator('[data-testid="monitor-view"]')
      await view.waitFor({ timeout: 5000 })
      await sleep(1500)
      const listed = await page.locator('[data-testid="monitor-disk"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-mount')))
      const cells = await page.locator('[data-testid="monitor-core"]').count()
      if (shape === 'wide') {
        if (cells !== 128) note('FAIL', area, `128 cores drew ${cells} (averaged?)`)
        const label = await page.locator('[data-testid="monitor-cores"]').innerText()
        if (!/#99/.test(label)) note('FAIL', area, `the busiest of 128 is not named: ${JSON.stringify(label)}`)
        const box = await page.locator('[data-testid="monitor-cores"]').boundingBox()
        if (!box || box.height > 140) note('FAIL', area, `128 cores take ${box?.height}px`)
      } else if (shape === 'busy') {
        if (listed.length !== 3 || listed[0] !== '/mnt/projects') {
          note('FAIL', area, `the monitor's disks, fullest first: ${JSON.stringify(listed)}`)
        }
        const text = await page.locator('[data-testid="monitor-disks"]').innerText()
        for (const want of scheme === 'dark' ? ['临时会话', '5 个项目', '数据目录'] : ['temporary sessions', '5 projects', 'data directory']) {
          if (!text.includes(want)) note('FAIL', area, `the disk list does not say ${want}: ${JSON.stringify(text)}`)
        }
        // What is on a disk is how a person tells disks apart; cut to "te…"
        // it says nothing.
        const cut = await page.locator('[data-testid="monitor-disk-what"]').evaluateAll((els) =>
          els.filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent))
        if (cut.length > 0) note('FAIL', area, `what is on a disk is cut off: ${JSON.stringify(cut)}`)
        if (cells !== 64) note('FAIL', area, `the per-core view draws ${cells} cores, not 64 (averaged?)`)
        const label = await page.locator('[data-testid="monitor-cores"]').innerText()
        if (!/#37/.test(label) || !/100%/.test(label)) note('FAIL', area, `the busiest core is not named: ${JSON.stringify(label)}`)
        if (!/CPU 0/.test(label) || !/CPU 1/.test(label)) note('FAIL', area, `the two sockets are not grouped: ${JSON.stringify(label)}`)
      } else {
        if (listed.length !== 0) note('FAIL', area, `one disk is drawn as a list: ${JSON.stringify(listed)}`)
        if (cells !== 8) note('FAIL', area, `eight cores drew ${cells}`)
      }
      await fits(page, '[data-testid="monitor-view"]', area)
      await view.screenshot({ path: join(SHOTS, `${area}-monitor.png`) })
      await ctx.close()
    }
  }
} catch (err) {
  note('FAIL', 'harness', String(err?.stack ?? err))
} finally {
  for (const e of [...new Set(pageErrors)]) note('FAIL', 'js', `uncaught: ${e}`)
  await cleanup()
}

const fails = findings.filter((f) => f.sev === 'FAIL').length
console.log(`\n=== monitor check: ${fails} FAIL, ${findings.filter((f) => f.sev === 'WARN').length} WARN ===`)
for (const f of findings) console.log(`[${f.sev}] ${f.area}: ${f.msg}`)
console.log(`\nscreenshots: ${SHOTS}`)
await new Promise((resolve) => process.stdout.write('', resolve))
process.exit(fails > 0 ? 1 : 0)
