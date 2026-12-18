// The README's pictures, made from the real panel.
//
//   node scripts/readme-shots.mjs [binary] [outdir]     (default: docs/images)
//
// Not a check. It boots the panel on a throwaway socket, home and data
// directory, stages one believable working day (three projects, sessions in
// every state, a scratch shell, two weeks of token usage), photographs it in
// both themes, and puts each photograph on nothing but rounded corners.
//
// It is committed because the previous set was made by a script that was not,
// and when the themes changed nobody could make the pictures again: the README
// went on showing four themes the panel no longer had. A picture with no
// recipe is a picture that is wrong after the next change.
//
// Nothing here reaches outside the throwaway setup: the tmux socket is its own
// (red line 1), and HOME points at a temporary directory, so no agent's real
// configuration is read or written.
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'

const ROOT = new URL('../..', import.meta.url).pathname
const BIN = process.argv[2] ?? join(ROOT, 'vibepanel')
const OUT = process.argv[3] ?? join(ROOT, 'docs', 'images')
mkdirSync(OUT, { recursive: true })

const PORT = await new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})
const SOCKET = `vpreadme-${process.pid}`
const DATA = mkdtempSync(join(tmpdir(), 'vpreadme-'))
const HOME = mkdtempSync(join(tmpdir(), 'vpreadme-home-'))
const RAW = mkdtempSync(join(tmpdir(), 'vpreadme-raw-'))
const PASSWORD = 'a sufficiently long password'
const BASE = `http://localhost:${PORT}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── Two weeks of usage, so the spend block and the dashboard have a shape ──
{
  const day = (back) => {
    const d = new Date()
    d.setDate(d.getDate() - back)
    return d.toISOString().slice(0, 10)
  }
  const busy = [0.9, 1.5, 0.6, 1.2, 1.7, 0.25, 0.4, 1.1, 1.3, 0.8, 1.9, 0.3, 0.5, 1.4]
  for (const [tool, dir, weight, model] of [
    ['claude', join(HOME, '.claude', 'projects', 'vibepanel'), 1, 'claude-opus-5-5'],
    ['claude', join(HOME, '.claude', 'projects', 'gateway-core'), 0.5, 'claude-sonnet-5-5'],
    ['codex', join(HOME, '.codex', 'sessions', 'vibepanel'), 0.06, 'gpt-5-codex'],
  ]) {
    mkdirSync(dir, { recursive: true })
    const lines = []
    for (let back = 29; back >= 0; back--) {
      for (let n = 0; n < 4; n++) {
        const scale = weight * busy[back % busy.length] * (0.6 + n * 0.3)
        lines.push(JSON.stringify({
          type: 'assistant',
          timestamp: `${day(back)}T${String(8 + n * 3).padStart(2, '0')}:12:00.000Z`,
          sessionId: `${tool}-${dir}-${back}`,
          cwd: join(HOME, 'src', dir.endsWith('gateway-core') ? 'gateway-core' : 'vibepanel'),
          requestId: `req-${tool}-${dir.length}-${back}-${n}`,
          message: {
            id: `msg-${tool}-${dir.length}-${back}-${n}`,
            model,
            usage: {
              input_tokens: Math.round(11000 * scale),
              output_tokens: Math.round(31000 * scale),
              cache_read_input_tokens: Math.round(2100000 * scale),
              cache_creation_input_tokens: Math.round(140000 * scale),
            },
          },
        }))
      }
    }
    writeFileSync(join(dir, 'readme.jsonl'), lines.join('\n') + '\n')
  }
}

const server = spawn(BIN, ['serve'], {
  env: {
    ...process.env,
    HOME,
    VIBEPANEL_DATA_DIR: DATA,
    VIBEPANEL_TMUX_SOCKET: SOCKET,
    VIBEPANEL_ADDR: `127.0.0.1:${PORT}`,
    VIBEPANEL_DOMAIN: 'localhost',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let log = ''
server.stdout.on('data', (d) => (log += d))
server.stderr.on('data', (d) => (log += d))
let browser
let cookie = ''

// A seed that fails silently photographs an empty application.
const api = async (path, init = {}) => {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(init.headers ?? {}) },
  })
  if (!res.ok) throw new Error(`seeding ${init.method ?? 'GET'} ${path}: ${res.status} ${(await res.text()).slice(0, 200)}`)
  return res.status === 204 ? null : res.json().catch(() => null)
}

async function cleanup() {
  try { await browser?.close() } catch { /* gone */ }
  server.kill('SIGTERM')
  await sleep(400)
  try { spawn('tmux', ['-L', SOCKET, 'kill-server']).unref() } catch { /* none */ }
  for (const d of process.env.KEEP_RAW ? [DATA, HOME] : [DATA, HOME, RAW]) {
    try { rmSync(d, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}
process.on('exit', () => { server.kill('SIGKILL') })

// ── The transcripts ────────────────────────────────────────────────────────
const e = String.fromCharCode(27)
const B = `${e}[1m`, D = `${e}[2m`, R = `${e}[0m`
const G = `${e}[32m`, Y = `${e}[33m`, C = `${e}[36m`, RED = `${e}[31m`
const TRANSCRIPTS = {
  cgroup: [
    `${B}❯ isolate session memory in its own systemd scope and verify live reload${R}`,
    ``,
    `  ${G}●${R} Read ${C}internal/cgroup/scope.go${R} ${D}(318 lines)${R}`,
    `  ${G}●${R} Read ${C}internal/resources/budget.go${R} ${D}(246 lines)${R}`,
    `  ${G}●${R} Bash ${C}go test -race ./internal/cgroup/... ./internal/resources/...${R}`,
    `    ${D}ok  github.com/jiangmuran/vibepanel/internal/cgroup      0.084s${R}`,
    `    ${D}ok  github.com/jiangmuran/vibepanel/internal/resources   0.412s${R}`,
    ``,
    `  Sessions now spawn inside ${C}vibepanel-sessions.scope${R} rather than the panel's`,
    `  own unit cgroup, so a runaway build or test OOM never evicts the console.`,
    ``,
    `  ${D}── internal/resources/budget.go ─────────────────────────────────────${R}`,
    `  ${RED}-  target := unitCgroupPath(selfPID)${R}`,
    `  ${G}+  target, err := cgroup.EnsureSessionsScope(ctx, cfg.ScopeName, cfg.MemoryMax)${R}`,
    `  ${G}+  if err != nil { return fmt.Errorf("sessions scope: %w", err) }${R}`,
    ``,
    `  ${Y}▲ Apply MemoryHigh=20G and MemoryMax=24G to vibepanel-sessions.scope? [y/n]${R}`,
    ``,
  ].join('\n'),
  viewer: [
    `${B}❯ replace the viewer's textarea with CodeMirror, keep CRLF and BOM on save${R}`,
    ``,
    `  ${G}●${R} Read ${C}web/src/components/viewer/FileEditor.tsx${R}`,
    `  ${G}●${R} Edit ${C}web/src/components/viewer/FileEditor.tsx${R} ${D}+212 -94${R}`,
    `  ${G}●${R} Bash ${C}npx vitest run src/components/viewer${R}`,
    `    ${D}✓ 41 tests  1.8s${R}`,
    ``,
    `  ${D}… writing the round-trip test for a file that starts with a BOM${R}`,
  ].join('\n'),
  shell: [
    `${G}jmr@dev-box${R}:${C}~/vibepanel${R}$ git status -sb && make check`,
    `## main...origin/main`,
    ` M Makefile`,
    `${G}✓${R} go test -race ./...   ${G}✓${R} vitest 110 files (1,397 tests · 2.98s)`,
  ].join('\n'),
  bench: [
    `${B}❯ run the eval suite against the new prompt and write the report${R}`,
    ``,
    `  ${G}●${R} 214 / 214 cases   ${G}pass 201${R}   ${RED}fail 13${R}   ${D}12m 40s${R}`,
    `  ${G}●${R} Wrote ${C}reports/2026-12-06.md${R}`,
    ``,
    `  ${G}✓${R} Done. Pass rate 93.9% (+2.3 points on the last run).`,
  ].join('\n'),
  redis: `${RED}panic: dial tcp 10.0.4.12:6379: connect: connection refused${R}\n`,
  acme: [
    `${B}❯ reload certificates without dropping connections${R}`,
    ``,
    `  ${G}●${R} Read ${C}internal/tls/reload.go${R}`,
    `  ${G}●${R} Bash ${C}go test ./internal/tls -run Reload -count 20${R}`,
    `  ${D}… 14 / 20${R}`,
  ].join('\n'),
  http2: [
    `${B}❯ pool http2 frame buffers${R}`,
    ``,
    `  ${G}✓${R} allocs/op 412 → 37, p99 latency −18%. Benchmarks in BENCH.md.`,
  ].join('\n'),
}

try {
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(BASE + '/api/health')).ok) break } catch { /* not up */ }
    await sleep(150)
  }
  const token = /one-time setup token:\s*\n\s*\n\s*(\S+)/.exec(log)?.[1]
  if (!token) throw new Error(`no setup token:\n${log}`)
  const setup = await fetch(BASE + '/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, username: 'jmr', password: PASSWORD }),
  })
  cookie = (setup.headers.get('set-cookie') ?? '').split(';')[0]
  await api('/api/settings/tour', { method: 'POST' })

  // ── The workspace ────────────────────────────────────────────────────────
  const dirFor = (name) => {
    const d = join(HOME, 'src', name)
    mkdirSync(d, { recursive: true })
    return d
  }
  const tx = join(HOME, '.transcripts')
  mkdirSync(tx, { recursive: true })
  const show = (key) => {
    const f = join(tx, key)
    writeFileSync(f, TRANSCRIPTS[key])
    return f
  }
  const project = (name, path) => api('/api/projects', { method: 'POST', body: JSON.stringify({ path, name }) })
  const session = (projectId, cmd, title, extra = {}) =>
    api('/api/sessions', { method: 'POST', body: JSON.stringify({ projectId, command: cmd, title, ...extra }) })
  // A state the way an agent's hook reports it: with the session's own token.
  const report = async (s, state) => {
    const tok = execFileSync('tmux', ['-L', SOCKET, 'show-environment', '-t', `=${s.tmuxName}`, 'VIBEPANEL_TOKEN'])
      .toString().trim().replace(/^VIBEPANEL_TOKEN=/, '')
    const res = await fetch(`${BASE}/api/hook/state?sessionId=${s.id}&state=${state}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}` },
    })
    if (res.status !== 204) throw new Error(`reporting ${state}: ${res.status}`)
  }
  const hold = (key) => ['sh', '-c', `cat ${show(key)}; exec sleep 7200`]

  const evalRunner = await project('eval-runner', dirFor('eval-runner'))
  const bench = await session(evalRunner.id, hold('bench'), 'benchmark-suite')
  await session(evalRunner.id, ['sh', '-c', `cat ${show('redis')}; exit 1`], 'redis-importer')
  // A small repository of its own rather than this checkout: the file tree
  // and the branch line are in every picture, and a working tree photographs
  // whatever happens to be in it -- an audit directory, a stray `~`, a
  // feature branch with a hundred files changed.
  const repo = dirFor('vibepanel')
  {
    for (const d of ['cmd/vibepanel', 'deploy', 'docs', 'internal/cgroup', 'internal/resources', 'scripts', 'web/src']) {
      mkdirSync(join(repo, d), { recursive: true })
    }
    const files = {
      '.gitignore': '/vibepanel\n/dist\nnode_modules\n',
      'AGENTS.md': readFileSync(join(ROOT, 'AGENTS.md'), 'utf8'),
      'Makefile': 'build:\n\tgo build ./cmd/vibepanel\n',
      'README.md': '# vibepanel\n',
      'go.mod': 'module github.com/jiangmuran/vibepanel\n\ngo 1.25\n',
      'LICENSE': 'MIT\n',
      'cmd/vibepanel/main.go': 'package main\n',
      'internal/cgroup/scope.go': 'package cgroup\n',
      'internal/resources/budget.go': 'package resources\n',
    }
    for (const [f, body] of Object.entries(files)) writeFileSync(join(repo, f), body)
    // A deck to open in the viewer: the preview fixture's own, less the two
    // slides that exist to test failure (a picture no browser draws, a hidden
    // slide) and with a title a person would give it. Edited here rather than
    // kept as a second binary, so it cannot drift from the fixture.
    execFileSync('python3', ['-I', '-c', `
import re, sys, zipfile
import { answerSignIns } from './lib/signins.mjs'
src, dst = sys.argv[1], sys.argv[2]
zin = zipfile.ZipFile(src)
pres = zin.read('ppt/presentation.xml').decode()
rels = zin.read('ppt/_rels/presentation.xml.rels').decode()
drop = set()
for n in ('slide4.xml', 'slide7.xml'):
    m = re.search(r'Id="(rId\\d+)"[^>]*Target="slides/' + n + '"', rels)
    drop.add(m.group(1))
pres = re.sub(r'<p:sldId [^>]*r:id="(rId\\d+)"/>', lambda m: '' if m.group(1) in drop else m.group(0), pres)
with zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED) as z:
    for i in zin.infolist():
        b = zin.read(i.filename)
        if i.filename == 'ppt/presentation.xml':
            b = pres.encode()
        elif i.filename == 'ppt/slides/slide1.xml':
            b = b.decode().replace('Quarterly fixture deck', 'Quarterly review').replace('Drawn from the file, nothing fetched', 'Platform team, Q4').encode()
        z.writestr(i, b)
`, join(ROOT, 'web', 'scripts', 'fixtures', 'preview', 'files', 'slides', 'deck.pptx'), join(repo, 'quarterly-review.pptx')])
    const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=dev', '-c', 'user.email=dev@example.invalid', ...a])
    git('init', '-q', '-b', 'main')
    git('add', '-A')
    git('commit', '-q', '-m', 'initial')
    // Three uncommitted, the change the session on screen is making.
    writeFileSync(join(repo, 'Makefile'), files.Makefile + '\ncheck:\n\tgo test ./...\n')
    writeFileSync(join(repo, 'internal/resources/budget.go'), 'package resources\n\n// EnsureSessionsScope\n')
    writeFileSync(join(repo, 'internal/cgroup/scope.go'), 'package cgroup\n\n// MemoryHigh\n')
  }
  const vp = await project('vibepanel', repo)
  const cg = await session(vp.id, hold('cgroup'), 'cgroup-isolation')
  const viewer = await session(vp.id, hold('viewer'), 'viewer-codemirror')
  // gateway-core is the repository the recorded Claude Code session worked in
  // (docs/images/capture, made by scripts/readme-capture.sh): the bucket
  // committed, the two files the agent wrote left uncommitted as it left them.
  const CAP = join(ROOT, 'docs', 'images', 'capture')
  const gwDir = dirFor('gateway-core')
  {
    const src = join(CAP, 'gateway-core')
    mkdirSync(join(gwDir, 'ratelimit'), { recursive: true })
    writeFileSync(join(gwDir, 'go.mod'), readFileSync(join(src, 'go.mod')))
    writeFileSync(join(gwDir, 'ratelimit', 'bucket.go'), readFileSync(join(src, 'ratelimit', 'bucket.go')))
    const git = (...a) => execFileSync('git', ['-C', gwDir, '-c', 'user.name=dev', '-c', 'user.email=dev@example.invalid', ...a])
    git('init', '-q', '-b', 'main')
    git('add', '-A')
    git('commit', '-q', '-m', 'ratelimit: token bucket')
    for (const f of ['limiter.go', 'limiter_test.go']) {
      writeFileSync(join(gwDir, 'ratelimit', f), readFileSync(join(src, 'ratelimit', f)))
    }
  }
  // The deck the viewer opens is in the files of the project on screen.
  writeFileSync(join(gwDir, 'quarterly-review.pptx'), readFileSync(join(repo, 'quarterly-review.pptx')))
  const gw = await project('gateway-core', gwDir)
  // The session every picture opens on: a real Claude Code run, recorded with
  // its colours and re-opened with --resume in a light and a dark pane, so
  // both themes show the same conversation (scripts/readme-capture.sh), played
  // by scripts/readme-player.py at the pane's width in the picture's theme.
  const themeFile = join(tx, 'theme')
  writeFileSync(themeFile, 'light')
  const limiter = await session(gw.id, ['python3', '-I', join(ROOT, 'scripts', 'readme-player.py'), CAP, themeFile], 'limiter-ttl')
  const acme = await session(gw.id, hold('acme'), 'acme-cert-reload')
  // The shell under it runs the real commands in the real repository: what
  // git and the race detector say about what the agent left, not a transcript.
  {
    const goBin = execFileSync('sh', ['-c', 'command -v go']).toString().trim()
    const goCache = execFileSync(goBin, ['env', 'GOCACHE']).toString().trim()
    const prompt = "printf '\\033[32mdev@gateway\\033[0m:\\033[34m~/gateway-core\\033[0m$ %s\\n'"
    const script = [
      `${prompt} 'git status -sb'`, 'git status -sb',
      `${prompt} 'go test -race ./...'`, `GOCACHE='${goCache}' '${goBin}' test -race ./...`,
      `exec env PS1='dev@gateway:~/gateway-core$ ' sh`,
    ].join('; ')
    await session(gw.id, ['sh', '-c', script], 'shell', { scratch: true, nearSessionId: limiter.id })
  }
  const http2 = await session(gw.id, hold('http2'), 'http2-frame-pool')
  await session(vp.id, ['sh', '-c', `cat ${show('shell')}; exec sh`], 'shell', { scratch: true, nearSessionId: cg.id })
  await session(vp.id, ['sh', '-c', 'exec sleep 7200'], 'test-watch', { scratch: true, nearSessionId: cg.id })
  await sleep(1500)
  for (const [s, st] of [[bench, 'done'], [cg, 'waiting'], [viewer, 'working'], [limiter, 'done'], [acme, 'working'], [http2, 'done']]) {
    await report(s, st)
  }
  // The terminal is most of every picture: if the transcript is not in the
  // pane, stop rather than photograph an empty one.
  {
    const pane = execFileSync('tmux', ['-L', SOCKET, 'capture-pane', '-p', '-t', `=${cg.tmuxName}:`]).toString()
    if (!pane.includes('vibepanel-sessions.scope')) throw new Error(`the cgroup-isolation pane is not showing its transcript:\n${pane}`)
  }
  await api(`/api/projects/${vp.id}/notes`, {
    method: 'PUT',
    body: JSON.stringify({ content: '# Today\n\n- sessions scope: MemoryHigh 20G\n- viewer: CRLF round-trip\n- ship v1.23 after verify' }),
  })
  await sleep(2500)

  // ── Photographs ──────────────────────────────────────────────────────────
  browser = await chromium.launch({ headless: true })
  answerSignIns(browser)
  const shot = async (page, name) => {
    await sleep(600)
    const path = join(RAW, `${name}.png`)
    await page.screenshot({ path })
    return path
  }
  const open = async (opts, theme, locale = 'en-US') => {
    // Notifications granted, or the settings photograph a warning that the
    // browser refused them.
    const ctx = await browser.newContext({ colorScheme: theme, locale, deviceScaleFactor: 2, permissions: ['notifications'], ...opts })
    writeFileSync(themeFile, theme)
    const page = await ctx.newPage()
    await page.addInitScript((t) => {
      try { localStorage.setItem('vibepanel.theme', t) } catch { /* private mode */ }
      // The DOM renderer: headless Chromium's WebGL draws the terminal at the
      // wrong scale at a device scale of 2 -- nothing at all, or the bottom
      // left quarter at twice the size -- and these pictures are taken at 2
      // and 3. Same cells, same colours, same font.
      localStorage.setItem('vibepanel.renderer', 'dom')
    }, theme)
    await page.goto(BASE, { waitUntil: 'networkidle' })
    if (await page.locator('[data-testid="auth-submit"]').isVisible().catch(() => false)) {
      await page.locator('[data-testid="auth-username"]').fill('jmr')
      await page.locator('[data-testid="auth-password"]').fill(PASSWORD)
      await page.locator('[data-testid="auth-submit"]').click()
    }
    await page.waitForSelector('.xterm-screen', { timeout: 15000 })
    const row = page.locator(`[data-testid="session-row"][data-session-id="${limiter.id}"]`)
    if ((await row.getAttribute('aria-current').catch(() => null)) !== 'true') {
      // On a phone the list is in the drawer. Without this the phones were
      // photographed on whichever session the panel chose for them -- the
      // most urgent, which is not the one with the recording.
      if (!(await row.isVisible().catch(() => false))) {
        await page.locator('[data-testid="menu-button"]').click()
        await page.locator('[data-testid="sidebar"][data-overlay="true"]').waitFor({ timeout: 5000 })
        await sleep(500)
      }
      await row.click()
      await sleep(800)
    }
    // Every client sizes the pane only once it takes control, and the last one
    // to have taken it was the other theme's phone.
    await page.locator('[data-testid="take-control"]').click({ timeout: 2000 }).catch(() => {})
    // The player redraws for this client's size; the hook's word is reported
    // after that, since output is newer evidence than a report before it.
    await sleep(1500)
    const width = Number(execFileSync('tmux', ['-L', SOCKET, 'display-message', '-p', '-t', `=${limiter.tmuxName}:`, '#{pane_width}']).toString().trim())
    const pane = execFileSync('tmux', ['-L', SOCKET, 'capture-pane', '-p', '-t', `=${limiter.tmuxName}:`]).toString()
    if (pane.includes('no recording at')) throw new Error(`no recording for a ${width}-column pane: run scripts/readme-capture.sh with that width`)
    // And it is playing: a player that died leaves tmux's "Pane is dead", and
    // one run photographed a Python traceback as the hero.
    if (!pane.includes('Limiter')) throw new Error(`the limiter-ttl pane is not playing its recording:\n${pane}`)
    await report(limiter, 'done')
    // The scratch strip on the shell, whichever tab was last left open.
    // Checked, not assumed: one run's Chinese desktop came out on the empty
    // test-watch tab because the click landed while the strip was re-ordering.
    const shellTab = page.locator('[data-testid="bottom-tab"]').filter({ hasText: /^shell$/ })
    for (let i = 0; i < 5 && (await shellTab.getAttribute('data-active').catch(() => null)) !== 'true'; i++) {
      await shellTab.click({ timeout: 2000 }).catch(() => {})
      await sleep(400)
    }
    // Off the tab, or the picture has its hover-only close button on it.
    await page.mouse.move(700, 300)
    await sleep(3000)
    return { ctx, page }
  }
  const raw = {}
  for (const theme of ['light', 'dark']) {
    for (const locale of ['en-US', 'zh-CN']) {
      const lang = locale.slice(0, 2)
      // The workbench.
      const { ctx, page } = await open({ viewport: { width: 1440, height: 860 } }, theme, locale)
      raw[`desk-${theme}-${lang}`] = await shot(page, `desk-${theme}-${lang}`)
      await ctx.close()
      if (lang === 'en') {
        const { ctx, page } = await open({ viewport: { width: 1440, height: 860 } }, theme, locale)
        // A deck open in the viewer, on its chart.
        await page.locator('[data-testid="panel-tab-files"]').click().catch(() => {})
        await page.locator('[data-testid="file-entry"]').filter({ hasText: 'quarterly-review.pptx' }).first().click()
        await page.locator('[data-testid="slide-stage"]').waitFor({ timeout: 10000 })
        await page.locator('[data-testid="slide-thumb"]').nth(4).click()
        await sleep(1200)
        // The rail scrolled so the chosen thumbnail is in view, which left the
        // one above it cut through its middle at the top edge. A whole
        // thumbnail at the top instead.
        await page.evaluate(() => {
          const rail = document.querySelector('[data-testid="slide-rail"]')
          const thumbs = rail?.querySelectorAll('[data-testid="slide-thumb"]')
          if (rail && thumbs?.[1]) rail.scrollTop += thumbs[1].getBoundingClientRect().top - rail.getBoundingClientRect().top - 8
        })
        await sleep(600)
        raw[`slides-${theme}`] = await shot(page, `slides-${theme}`)
        await page.keyboard.press('Escape')
        await sleep(800)
        // The token dashboard.
        await page.locator('[data-testid="dock-open-tokens"]').click()
        await sleep(1800)
        raw[`usage-${theme}`] = await shot(page, `usage-${theme}`)
        await ctx.close()
      }
    }
  }
  // A phone: the terminal with its keys, the panel sheet, the drawer. The
  // player shows the recording made at the phone's width; tmux re-wrapping
  // the desktop's instead opened the phone on the tail of a cut line.
  const phone = { viewport: { width: 390, height: 780 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true }
  for (const theme of ['light', 'dark']) {
    {
      const { ctx, page } = await open(phone, theme, 'zh-CN')
      raw[`phone-term-${theme}`] = await shot(page, `phone-term-${theme}`)
      await page.locator('[data-testid="menu-button"]').click()
      await page.locator('[data-testid="open-panel-sheet"]').click()
      await page.locator('[data-testid="panel-sheet"]').waitFor({ timeout: 5000 })
      await sleep(900)
      raw[`phone-sheet-${theme}`] = await shot(page, `phone-sheet-${theme}`)
      await page.locator('[data-testid="sheet-scrim"]').click({ position: { x: 20, y: 20 } })
      await sleep(700)
      await page.locator('[data-testid="menu-button"]').click()
      await page.locator('[data-testid="sidebar"][data-overlay="true"]').waitFor({ timeout: 5000 })
      await sleep(900)
      raw[`phone-drawer-${theme}`] = await shot(page, `phone-drawer-${theme}`)
      await ctx.close()
    }
  }

  // ── Layout ───────────────────────────────────────────────────────────────
  // Each picture is the panel's own pixels, corner to corner, with rounded
  // corners and a hairline, on a transparent ground. The first set put every
  // screenshot inside a drawn browser window on a gradient, which on GitHub
  // read as a white margin round a grey box round the picture, and the theme
  // comparison was two windows cut on a diagonal that did not meet
  // (「图片有白边 切的位置不对齐」). Nothing here is drawn that the panel did
  // not draw, except the corner and the line that says where the picture ends.
  const url = (p) => `data:image/png;base64,${readFileSync(p).toString('base64')}`
  const icon = readFileSync(join(ROOT, 'web', 'public', 'icon.svg'), 'utf8')
  const FONT = `font-family: Inter, 'Inter Variable', -apple-system, 'Segoe UI', 'PingFang SC', 'Noto Sans CJK SC', sans-serif;`
  const RING = { light: 'rgb(20 20 15 / .14)', dark: 'rgb(255 255 255 / .14)' }
  const framed = (theme, src, radius) =>
    `<div style="border-radius:${radius}px;overflow:hidden;box-shadow:0 0 0 1px ${RING[theme]};line-height:0"><img src="${url(src)}" style="display:block;width:100%"></div>`
  const css = `*{box-sizing:border-box;margin:0}html,body{background:transparent}body{${FONT}}`
  // CSS pixels in, twice as many device pixels out. One pixel of padding all
  // round so the hairline, which is drawn outside the box, is in the picture.
  const render = async (name, w, h, body, scale = 2) => {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: scale })
    const page = await ctx.newPage()
    await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body>${body}</body></html>`)
    await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode().catch(() => {}))))
    // The picture is the first element's box, not the viewport: what is not
    // drawn is not in the picture, so there is no margin to be uneven.
    await page.locator('body > *').first().screenshot({ path: join(OUT, `${name}.png`), omitBackground: true })
    await ctx.close()
    console.log(`  ${name}.png`)
  }
  // The hero: one window, the same moment photographed in both themes and
  // laid exactly on top of each other, light cut away on a diagonal. The
  // first diagonal was two separate windows on a gradient whose cut did not
  // meet; here the two photographs are the same pixels' worth of the same
  // screen, so every line crosses the cut where it should. The ring is a
  // neutral grey because one picture serves GitHub's light and dark pages.
  for (const lang of ['en', 'zh']) {
    const w = 1200, h = Math.round((1200 * 860) / 1440)
    // The cut, as percentages across the top and bottom edges: through the
    // middle of the transcript, which ends about 60% across, so that both
    // themes show text and not one of them an empty terminal.
    const top = 46, bottom = 30
    await render(lang === 'en' ? 'hero' : 'hero-zh', w + 2, h + 2, `
      <div style="padding:1px;width:${w + 2}px">
        <div style="position:relative;width:${w}px;height:${h}px;border-radius:12px;overflow:hidden;box-shadow:0 0 0 1px rgb(128 128 128 / .3)">
          <img src="${url(raw[`desk-dark-${lang}`])}" style="position:absolute;inset:0;width:100%;height:100%">
          <img src="${url(raw[`desk-light-${lang}`])}" style="position:absolute;inset:0;width:100%;height:100%;clip-path:polygon(0 0,${top}% 0,${bottom}% 100%,0 100%)">
          <svg viewBox="0 0 ${w} ${h}" style="position:absolute;inset:0;width:100%;height:100%">
            <line x1="${(w * top) / 100}" y1="0" x2="${(w * bottom) / 100}" y2="${h}" stroke="rgb(255 255 255 / .7)" stroke-width="1.5"/>
          </svg>
        </div>
      </div>`)
  }

  // A desktop picture: the 1440x860 window at 1200 wide.
  const DESK = { w: 1200, h: Math.round((1200 * 860) / 1440) }
  for (const theme of ['light', 'dark']) {
    for (const [name, src] of [['slides', `slides-${theme}`], ['usage', `usage-${theme}`]]) {
      await render(`${name}-${theme}`, DESK.w + 2, DESK.h + 2,
        `<div style="padding:1px;width:${DESK.w + 2}px">${framed(theme, raw[src], 12)}</div>`)
    }
    // Three phones, the same size, tops level, even gaps, no device drawn.
    const pw = 360, gap = 60
    const ph = Math.round((pw * 780) / 390)
    await render(`mobile-${theme}`, pw * 3 + gap * 2 + 2, ph + 2, `
      <div style="padding:1px;display:flex;gap:${gap}px;align-items:flex-start">
        ${['term', 'sheet', 'drawer'].map((k) => `<div style="width:${pw}px">${framed(theme, raw[`phone-${k}-${theme}`], 28)}</div>`).join('')}
      </div>`)
  }

  // The architecture, drawn rather than photographed.
  const ARCH = {
    en: {
      v: ['Viewers · any device', 'Browsers, phones, chat apps', ['Web / WSS', 'Passkey & TLS', 'Telegram / Feishu / WeChat', 'Share pages'], 'The page is a window, not the state. Close it, switch devices, or reload mid-build.'],
      wire: ['HTTPS / WSS', 'No telemetry'],
      c: ['Control plane · one binary', 'vibepanel', '(CGO_ENABLED=0)', ['Embedded SQLite', 'Verified upgrade', 'Viewer & editor', 'API & CLI'], 'Never owns a session PTY: restarting or upgrading the panel leaves every agent untouched.'],
      link: ['tmux -L vibepanel', 'Outlives the panel'],
      s: ['vibepanel-sessions.scope · its own pool', 'Agent processes under tmux', 'Its own memory ceiling: a runaway build is stopped there, and the panel keeps answering.'],
    },
    zh: {
      v: ['查看端 · 任意设备', '浏览器 · 手机 · 聊天软件', ['Web / WSS', 'Passkey 与 TLS', 'Telegram / 飞书 / 微信', '分享页'], '页面只是一扇窗，不保存状态。关掉、换设备、构建中途刷新都可以。'],
      wire: ['HTTPS / WSS', '不上报任何数据'],
      c: ['控制面 · 单个二进制', 'vibepanel', '(CGO_ENABLED=0)', ['内置 SQLite', '校验后升级', '查看器与编辑器', 'API 与 CLI'], '从不持有会话的 PTY：重启或升级面板，所有 agent 都不受影响。'],
      link: ['tmux -L vibepanel', '比面板活得久'],
      s: ['vibepanel-sessions.scope · 独立资源池', 'tmux 托管的 agent 进程', '独立的内存上限：失控的构建在这里被拦下，面板照常响应。'],
    },
  }
  const PALETTE = {
    light: { ground: '#f4f3ef', card: '#ffffff', line: 'rgb(20 20 15 / .09)', ink: '#1a1a17', ink2: '#5b5a55', chip: '#f1f0ec', accent: '#12694b', accentBg: '#e7f1ec', accentLine: 'rgb(18 105 75 / .28)', warn: '#c2560f', work: '#2d5be3' },
    dark: { ground: '#1b1b19', card: '#252523', line: 'rgb(255 255 255 / .08)', ink: '#f2f0ec', ink2: '#a19f99', chip: '#2a2927', accent: '#ff8a5b', accentBg: '#2a1f1a', accentLine: 'rgb(255 138 91 / .32)', warn: '#ffb35c', work: '#7f9cff' },
  }
  for (const lang of ['en', 'zh']) {
    for (const theme of ['light', 'dark']) {
      const t = ARCH[lang], p = PALETTE[theme]
      const chips = (xs) => xs.map((x) => `<span style="background:${p.chip};border:1px solid ${p.line};border-radius:7px;padding:3px 9px;font-size:11.5px;color:${p.ink}">${x}</span>`).join('')
      const card = (inner, extra = '') => `<div style="flex:1;background:${p.card};border:1px solid ${p.line};border-radius:14px;padding:20px 18px;display:flex;flex-direction:column;gap:9px;${extra}">${inner}</div>`
      // Not upper-cased when it names something: a systemd unit is spelt one way.
      const eyebrow = (x, c = p.ink2, upper = true) => `<div style="font-size:10.5px;letter-spacing:${upper ? '.07em' : '0'};${upper ? 'text-transform:uppercase;' : ''}font-weight:600;color:${c}">${x}</div>`
      const title = (x, small = '') => `<div style="font-size:15px;font-weight:650;letter-spacing:-.01em;white-space:nowrap;color:${p.ink}">${x} <span style="font-weight:400;font-size:12.5px;color:${p.ink2}">${small}</span></div>`
      const body = (x) => `<div style="font-size:12.5px;line-height:1.55;color:${p.ink2}">${x}</div>`
      const conn = ([a, b], dashed) => `<div style="width:136px;flex:none;align-self:center;display:flex;flex-direction:column;align-items:center;gap:6px">
          <code style="font:11.5px ui-monospace,Menlo,monospace;color:${p.ink}">${a}</code>
          <div style="width:100%;border-top:1.5px ${dashed ? 'dashed' : 'solid'} ${dashed ? p.accent : p.line}"></div>
          <div style="font-size:11px;color:${dashed ? p.accent : p.ink2};font-weight:${dashed ? 600 : 400}">${b}</div></div>`
      const agents = [['▲', p.warn, 'claude'], ['●', p.work, 'codex'], ['✓', p.accent, 'opencode']]
        .map(([g, c, n]) => `<span style="background:${p.card};border:1px solid ${p.line};border-radius:7px;padding:3px 9px;font-size:11.5px;color:${p.ink}"><b style="color:${c}">${g}</b> ${n}</span>`).join('')
      // On nothing, like the photographs: the cards are the picture.
      // Three cards the same height, edges level: a short card centred
      // between two tall ones read as a layout that slipped.
      await render(`arch-${lang}-${theme}`, 1125, 400, `
        <div style="width:1125px;display:flex;align-items:stretch;padding:1px">
          ${card(eyebrow(t.v[0]) + title(t.v[1]) + `<div style="display:flex;flex-wrap:wrap;gap:6px">${chips(t.v[2])}</div>` + body(t.v[3]))}
          ${conn(t.wire, false)}
          ${card(eyebrow(t.c[0]) + title(t.c[1], t.c[2]) + `<div style="display:flex;flex-wrap:wrap;gap:6px">${chips(t.c[3])}</div>` + body(t.c[4]))}
          ${conn(t.link, true)}
          ${card(eyebrow(t.s[0], p.accent, false) + title(t.s[1]) + `<div style="display:flex;flex-wrap:wrap;gap:6px">${agents}</div>` + body(t.s[2]), `background:${p.accentBg};border-color:${p.accentLine}`)}
        </div>`)
    }
  }

  // The icon, as the README's header shows it.
  await render('icon', 192, 192, `<div style="width:192px;height:192px">${icon.replace('<svg', '<svg width="192" height="192"')}</div>`)

  console.log(`\nwrote to ${OUT}${process.env.KEEP_RAW ? ` (raw in ${RAW})` : ''}`)
} catch (err) {
  console.error(err?.stack ?? err)
  console.error(log.slice(-2000))
  process.exitCode = 1
} finally {
  await cleanup()
}
