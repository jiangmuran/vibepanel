// Screenshots of the real thing, for looking at.
//
//   node scripts/shots.mjs [binary] [outdir]
//
// Not a check: nothing here passes or fails. It boots the panel exactly as
// render-check does, fills it with a plausible amount of work, and photographs
// every surface in both themes and at three widths.
//
// It exists because "the UI is ugly" is not actionable from source. Reading the
// JSX tells you what the classes are; it does not tell you that the right panel
// wastes a third of its width, that two greys are one grey apart, or that the
// sidebar's rows are 4px too tall to fit a phone. Those are visible and only
// visible.
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'

const BIN = process.argv[2] ?? new URL('../../vibepanel', import.meta.url).pathname
const OUT = process.argv[3] ?? join(tmpdir(), 'vpshots')
mkdirSync(OUT, { recursive: true })

const PORT = await new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})
const SOCKET = `vpshots-${process.pid}`
const DATA = mkdtempSync(join(tmpdir(), 'vpshots-'))
const HOME = mkdtempSync(join(tmpdir(), 'vpshots-home-'))

// Transcripts, so the spend block has figures rather than four zeros.
//
// It reads the agents' own files out of $HOME, and a throwaway home has none —
// so every screenshot ever taken showed a panel that had never counted
// anything, next to a terminal full of work. Fourteen days of plausible days,
// two agents, so the block shows a hero, a week, a project and a trend that
// has a shape.
//
// `id` and `requestId` matter: the reader deduplicates on the pair, because one
// API response is written as one line per content block carrying the same
// usage. Lines without them collapse into one record.
{
  const day = (back) => {
    const d = new Date()
    d.setDate(d.getDate() - back)
    return d.toISOString().slice(0, 10)
  }
  for (const [tool, dir, weight] of [
    ['claude', join(HOME, '.claude', 'projects', 'vibepanel'), 1],
    ['codex', join(HOME, '.codex', 'sessions', 'vibepanel'), 0.14],
  ]) {
    mkdirSync(dir, { recursive: true })
    const lines = []
    for (let back = 13; back >= 0; back--) {
      // A working week that is not a flat line: some days are quiet.
      const busy = [0.9, 1.4, 0.7, 1.1, 1.6, 0.2, 0.35][back % 7]
      for (let n = 0; n < 3; n++) {
        const scale = weight * busy * (1 + n)
        lines.push(JSON.stringify({
          type: 'assistant',
          timestamp: `${day(back)}T${String(9 + n * 4).padStart(2, '0')}:12:00.000Z`,
          sessionId: `${tool}-${back}`,
          cwd: process.cwd(),
          requestId: `req-${tool}-${back}-${n}`,
          message: {
            id: `msg-${tool}-${back}-${n}`,
            model: tool === 'claude' ? 'claude-opus-5' : 'gpt-5-codex',
            usage: {
              input_tokens: Math.round(9000 * scale),
              output_tokens: Math.round(24000 * scale),
              cache_read_input_tokens: Math.round(1900000 * scale),
              cache_creation_input_tokens: Math.round(120000 * scale),
            },
          },
        }))
      }
    }
    writeFileSync(join(dir, 'shots.jsonl'), lines.join('\n') + '\n')
  }
}
const PASSWORD = 'a sufficiently long password'
const BASE = `http://localhost:${PORT}`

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let browser
let cookie = ''

// Every seeding call goes through here, and a non-2xx is fatal.
//
// It used to return the response and nobody looked. The note this seeds stopped
// arriving at some point -- the panel was photographed with an empty notes tab
// and its placeholder showing -- and the screenshots looked like a feature that
// did not work rather than a fixture that had not run. A seed that fails
// silently produces pictures of an empty application, which is the same failure
// as a check that stops checking.
const authed = async (path, init = {}) => {
  const res = await fetch(BASE + path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(init.headers ?? {}),
    },
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`seeding ${init.method ?? 'GET'} ${path}: ${res.status} ${body.slice(0, 200)}`)
  }
  return res
}

async function cleanup() {
  try { await browser?.close() } catch { /* gone */ }
  server.kill('SIGTERM')
  await sleep(400)
  try { spawn('tmux', ['-L', SOCKET, 'kill-server']).unref() } catch { /* none */ }
  for (const d of [DATA, HOME]) {
    try { rmSync(d, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}
process.on('exit', () => { server.kill('SIGKILL') })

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

  // These are pictures of the panel at work, and the first-run tour is a modal
  // over the whole of it. See the note in render-check.mjs.
  await authed('/api/settings/tour', { method: 'POST' })

  // Enough work on screen that the layout has to cope with something.
  const proj = await (await authed('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ path: process.cwd(), name: 'vibepanel' }),
  })).json()
  const other = await (await authed('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ path: HOME, name: 'dotfiles' }),
  })).json()

  const mk = (projectId, cmd, title) =>
    authed('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ projectId, command: cmd, title }),
    }).then((r) => r.json())

  // One that looks like an agent waiting on you, one working, one done, one
  // dead. The sidebar's whole job is telling these apart.
  //
  // The transcript below is long on purpose. A terminal photographed with four
  // lines in it is a photograph of the background colour: the line gap, the
  // wrapping, the dim-vs-bold contrast and the whole palette are invisible
  // until something is actually on the screen. Every line-height and colour
  // problem found so far was found in a full terminal, none in an empty one.
  //
  // It is written to a file and `cat`-ed rather than printf-ed, because the
  // command crosses JS, JSON, Go's argv and sh on its way to the pane, and
  // every quote in it would otherwise have to survive all four.
  const e = String.fromCharCode(27)
  const B = `${e}[1m`, D = `${e}[2m`, R = `${e}[0m`
  const G = `${e}[32m`, Y = `${e}[33m`, C = `${e}[36m`
  const transcript = [
    `${B}> make a token and a cookie take the same path in${R}`,
    `${B}  currentUser, and keep the token ahead of the cookie${R}`,
    ``,
    `  ${G}OK${R} read ${C}internal/httpapi/auth.go${R} ${D}214 lines${R}`,
    `  ${G}OK${R} read ${C}internal/store/auth.go${R} ${D}331 lines${R}`,
    `  ${G}OK${R} grep ${C}currentUser${R} ${D}11 matches across 4 files${R}`,
    ``,
    `  Both credentials answer one question, so they should meet before the`,
    `  handler rather than inside each one. Token first: a request carrying`,
    `  both is a program, and the program meant the token.`,
    ``,
    `  ${D}internal/httpapi/auth.go${R}`,
    `  ${D}@@ -140,6 +140,10 @@ func (h *Handler) currentUser(${R}`,
    `  ${G}+  if tok := bearerToken(r); tok != "" {${R}`,
    `  ${G}+    return h.store.UserByAPIToken(r.Context(), tok)${R}`,
    `  ${G}+  }${R}`,
    `     c, err := r.Cookie(sessionCookie)`,
    `     if err != nil {`,
    `       return nil, false`,
    ``,
    `  ${G}OK${R} go build ./...              ${D}1.9s${R}`,
    `  ${G}OK${R} go test ./internal/httpapi  ${D}ok  0.42s${R}`,
    ``,
    // Box drawing and block characters, because they are where a renderer
    // shows its seams. On xterm's DOM renderer these join up only when the
    // cell size lands on whole pixels, and the hairlines of background that
    // show through the rest of the time are the "cracks" that made the panel
    // look broken.
    `  ${D}╭────────────────────────────────────────────╮${R}`,
    `  ${D}│${R}  ${G}████████████████████${R}${D}░░░░░░░░░░${R}  73%   ${D}│${R}`,
    `  ${D}│${R}  ▁▂▃▄▅▆▇█▇▆▅▄▃▂▁  ▛▀▜ ▙▄▟ ▚▞ ▐▌ ▄▀       ${D}│${R}`,
    `  ${D}╰────────────────────────────────────────────╯${R}`,
    ``,
    `  ${Y}?${R} Apply this change to ${C}internal/httpapi/auth.go${R}?`,
    `    ${D}1${R} yes   ${D}2${R} yes, and stop asking   ${D}3${R} no, tell me why`,
    ``,
    `  ${B}> 1${R}`,
    ``,
    `  ${G}OK${R} edit ${C}internal/httpapi/auth.go${R} ${D}+4 -0${R}`,
    `  ${G}OK${R} go build ./...              ${D}2.1s${R}`,
    `  ${G}OK${R} go test ./internal/httpapi  ${D}ok  0.44s${R}`,
    ``,
    `  Now the test that says so. It has to fail when the order is put back,`,
    `  or it is a test that a cookie still works.`,
    ``,
    `  ${D}internal/httpapi/auth_test.go${R}`,
    `  ${G}+func TestATokenBeatsACookieOnTheSameRequest(t *testing.T) {${R}`,
    `  ${G}+  req := signedIn(t, ts, alice)${R}`,
    `  ${G}+  req.Header.Set("Authorization", "Bearer "+bobToken)${R}`,
    `  ${G}+  if got := whoami(t, ts, req); got != "bob" {${R}`,
    `  ${G}+    t.Errorf("both credentials, answered as %q", got)${R}`,
    ``,
    `  ${G}OK${R} go test ./internal/httpapi  ${D}ok  0.51s${R}`,
    `  ${Y}!!${R} mutation: cookie read first ${D}->${R} ${G}test fails, as it should${R}`,
    ``,
    `  ${D}Four files, +38 -6. The doc check wants the new behaviour${R}`,
    `  ${D}written down before it will pass:${R}`,
    `  ${D}  docs/api.md: \`Authorization\` outranks the session cookie${R}`,
    ``,
    `  ${Y}?${R} Write that line and run ${C}make check${R}?`,
    `    ${D}1${R} yes   ${D}2${R} yes, and stop asking   ${D}3${R} no, tell me why`,
    ``,
    `  ${Y}>${R} `,
  ].join('\n')
  const scriptDir = join(HOME, 'shots')
  mkdirSync(scriptDir, { recursive: true })
  const transcriptFile = join(scriptDir, 'transcript')
  writeFileSync(transcriptFile, transcript)
  const logFile = join(scriptDir, 'log')
  writeFileSync(logFile, [
    `${D}12:04:31${R} serve  listening on 127.0.0.1:18443 ${D}tls=off${R}`,
    `${D}12:04:31${R} tmux   socket vibepanel ${D}3.6${R}  ${G}6 sessions adopted${R}`,
    `${D}12:07:02${R} ws     client attached ${D}session=vp_a3f1 130x46${R}`,
    `${D}12:07:19${R} hook   ${C}vp_a3f1${R} -> ${Y}waiting${R}`,
    `${D}12:09:44${R} git    ${C}vibepanel${R} ${D}main${R}  ${G}3 uncommitted${R}  ${D}+38 -6${R}`,
    `${D}12:11:02${R} usage  read 2 transcripts ${D}claude 42 requests${R}  ${G}11.1M today${R}`,
    `${D}12:12:30${R} hook   ${C}vp_7b0e${R} -> ${G}done${R}  ${D}after 4m 12s${R}`,
    ``,
  ].join('\n'))

  const waiting = await mk(proj.id, ['sh', '-c',
    // The bell is what makes this one `waiting` without a hook installed.
    `cat ${transcriptFile}; printf '\\a'; exec sleep 3000`], 'claude \u00b7 auth')
  await mk(proj.id, ['sh', '-c',
    `printf '${B}> add the directory picker${R}\\n\\n'; ` +
    `printf '  ${C}...${R} writing web/src/components/DirectoryPicker.tsx\\n'; ` +
    'exec sleep 3000'], 'claude \u00b7 picker')
  await mk(proj.id, ['sh', '-c', `printf 'go test ./...\\n${G}ok${R}  all packages\\n'; exec sh`], 'tests')
  await mk(other.id, ['sh', '-c', 'exec sh'], 'shell')
  await mk(proj.id, ['sh', '-c', "echo 'panic: nil map'; exit 2"], 'build')
  // A scratch terminal under the first session, so the bottom strip is real.
  await mk(proj.id, ['sh', '-c', 'exec sh'], 'logs').then(() => {})
  await authed('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ projectId: proj.id, scratch: true, nearSessionId: waiting.id, command: ['sh', '-c', `cat ${logFile}; exec sleep 3000`], title: 'logs' }),
  })
  await authed(`/api/projects/${proj.id}/notes`, {
    method: 'PUT',
    // No baseRev: an unconditional write is what a seeder wants. It sent
    // `rev: 0`, which is the *response* field name, and the server rejected the
    // unknown field -- so every screenshot since had an empty notes tab.
    body: JSON.stringify({ content: '# 今天\n\n- 目录选择器做完了\n- 终端行距 1.2 → 1.0\n- 还差 PWA 通知' }),
  })
  // Todos are seeded even though the panel no longer shows them: a share page
  // can still count them, and one photographed with an empty checklist
  // photographs the wrong thing.
  for (const t of ['把右栏排版重做', '简体中文', 'PWA 通知']) {
    await authed(`/api/projects/${proj.id}/todos`, { method: 'POST', body: JSON.stringify({ text: t }) })
  }

  // Share pages with links under them, so the sharing page is photographed
  // with rows in it: two templates, published, with three links of which one
  // has a long name, because one short row fits anything.
  const walls = []
  // The wall page's project, with a shell in it, so the Preview can be opened
  // beside a terminal and photographed large.
  let wallSession = null
  {
    const made = []
    for (const [name, template] of [['走廊电视墙', 'wall'], ['本月 token', 'spend']]) {
      const page = await (await authed('/api/settings/pages', {
        method: 'POST',
        body: JSON.stringify({ name, template, sourceDir: '' }),
      })).json()
      await authed(`/api/settings/pages/${page.id}/publish`, { method: 'POST', body: JSON.stringify({ note: 'v1' }) })
      made.push(page)
    }
    const links = [
      { page: made[0], name: '走廊电视', remark: '三楼靠窗那台', detail: 'names', expiresIn: 0, scope: '', scopeId: '', params: { title: '三楼' } },
      { page: made[0], name: '一个长得过分的名字，用来看它会不会把这一行挤爆', remark: '', detail: 'counts', expiresIn: 2592000, scope: '', scopeId: '', params: {} },
      { page: made[1], name: '给客户看的那块', remark: '会议室', detail: 'names', expiresIn: 604800, scope: 'project', scopeId: proj.id, params: {} },
    ]
    const opened = await (await authed(`/api/settings/pages/${made[0].id}/open`, { method: 'POST' })).json()
    wallSession = await mk(opened.projectId, ['sh', '-c',
      "printf '\\033[1m> \\033[0m把会话墙改成三列，等待中的放最上面\\n\\n  - 读了 AGENTS.md 和 vibepanel.d.ts\\n  - 改了 index.html 的网格\\n  - vibepanel page shot --viewport tv-1080,phone\\n\\n  两个尺寸都没有溢出，等你看一眼预览。\\n'; exec sleep 3000"], '走廊电视墙')
    for (const { page, ...link } of links) {
      const res = await (await authed('/api/settings/shares', {
        method: 'POST',
        body: JSON.stringify({ ...link, pageId: page.id, locked: false }),
      })).json()
      walls.push(res.token)
    }
  }
  // The chat bridge with something in it.
  //
  // Photographed empty, the Chat page is six tabs of placeholder: a card per
  // adapter with nothing saved, a rule table with no rules, a log with no
  // lines. Every layout question it raises — what a saved channel's health
  // line does to the card, whether a rule row fits a phone — needs a channel
  // and a rule to exist.
  await authed('/api/chat/consent', { method: 'POST', body: JSON.stringify({ accept: true }) })
  await authed('/api/chat/channels/telegram', {
    method: 'PUT',
    body: JSON.stringify({ enabled: true, values: { token: '123456:not-a-real-token' } }),
  }).catch(() => {})
  {
    // Read, add, write. The rule's shape is the server's (`match`, not
    // `when`), and a seed that guesses it fails silently: the first version
    // of this photographed a rules tab with no rules in it and the pictures
    // looked like a feature nobody had built.
    const now = await (await authed('/api/chat')).json()
    const rule = (name, states, kinds, extra) => ({
      id: '', name, enabled: true,
      match: { states, kinds, tools: [], projects: [] },
      to: ['*'], screenshot: 'auto', coalesceSeconds: 3, quietHours: '', body: true,
      ...extra,
    })
    await authed('/api/chat/routes', {
      method: 'PUT',
      body: JSON.stringify({
        rules: [
          rule('等我回答的', ['waiting'], ['prompt', 'question'], { screenshot: 'always' }),
          rule('半夜别吵', ['done'], [], { screenshot: 'never', quietHours: '23:00-08:00', to: [] }),
        ],
        default: now.routes.default,
      }),
    })
  }
  await authed('/api/chat/alerts', {
    method: 'PUT',
    body: JSON.stringify({ enabled: true, cpuPercent: 85, cpuMinutes: 15, memPercent: 90, diskPercent: 90, to: ['*'] }),
  }).catch(() => {})

  await sleep(2500)

  browser = await chromium.launch({ headless: true })

  const shoot = async (page, name) => {
    await sleep(500)
    await page.screenshot({ path: join(OUT, `${name}.png`) })
    console.log(`  ${name}.png`)
  }

  const login = async (page) => {
    await page.goto(BASE, { waitUntil: 'networkidle' })
    if (await page.locator('[data-testid="auth-submit"]').isVisible().catch(() => false)) {
      await page.locator('[data-testid="auth-username"]').fill('jmr')
      await page.locator('[data-testid="auth-password"]').fill(PASSWORD)
      await page.locator('[data-testid="auth-submit"]').click()
    }
    // The sidebar is a drawer on a phone, so waiting for it there waits
    // forever. The terminal is on every layout.
    await page.waitForSelector('[data-testid="sidebar"], .xterm-screen, [data-testid="compose"]', {
      timeout: 15000,
    })
    await sleep(2500)
  }

  for (const [theme, locale] of [['dark', 'zh-CN'], ['light', 'zh-CN'], ['dark', 'en-US']]) {
    const ctx = await browser.newContext({
      viewport: { width: 1600, height: 1000 },
      colorScheme: theme,
      // The language is detected from the browser, so photographing one locale
      // photographs one half of the product.
      locale,
      deviceScaleFactor: 2,
    })
    const page = await ctx.newPage()
    await page.addInitScript((t) => {
      try { localStorage.setItem('vibepanel.theme', t) } catch { /* private mode */ }
    }, theme)
    await login(page)
    const tag = `${theme}-${locale.slice(0, 2)}`
    await shoot(page, `desktop-${tag}`)

    // The right panel: both tabs, then each dock block opened out. Five
    // pictures where there used to be five, and the same coverage — the two
    // that were tabs are blocks now.
    for (const tab of ['files', 'notes']) {
      await page.locator(`[data-testid="panel-tab-${tab}"]`).click().catch(() => {})
      await shoot(page, `panel-${tab}-${tag}`)
    }
    for (const block of ['tokens', 'monitor']) {
      await page.locator(`[data-testid="dock-open-${block}"]`).click().catch(() => {})
      await sleep(600)
      await shoot(page, `panel-${block}-${tag}`)
      await page.keyboard.press('Escape').catch(() => {})
      await sleep(400)
    }

    // Sharing, which is a page of its own. In every theme and language,
    // because it is the one surface with its own chrome: a header that goes
    // white-on-white in one theme is not visible from the other. Twice: pages
    // with their links, then one link's editor unfolded.
    await page.goto(`${BASE}/sharing`, { waitUntil: 'networkidle' })
    await sleep(1500)
    await shoot(page, `sharing-${tag}`)
    await page.locator('[data-testid="share-edit"]').first().click().catch(() => {})
    await sleep(1200)
    await shoot(page, `sharing-editing-${tag}`)
    await page.locator('[data-testid="share-edit-close"]').click().catch(() => {})
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle' })
    await sleep(600)

    if (theme === 'dark' && locale === 'zh-CN') {
      await page.locator('[data-testid="settings-open"]').click().catch(() => {})
      await shoot(page, 'settings')
      await page.locator('[data-testid="settings-close"]').click().catch(() => {})
      await sleep(400)
      // The picker. By testid, because the three guesses this used to make were
      // a testid that does not exist, a title that is translated, and English
      // button text -- so it silently photographed nothing and printed a line
      // nobody read.
      await page.locator('[data-testid="add-project"]').first().click().catch(() => {})
      await sleep(700)
      if (await page.locator('[data-testid="dir-picker"]').isVisible().catch(() => false)) {
        await shoot(page, 'dir-picker')
        await page.locator('[data-testid="dir-cancel"]').click().catch(() => {})
      } else {
        console.log('  (could not open the directory picker; button not found)')
      }

      // The Preview beside the page's terminal, then opened large.
      if (wallSession) {
        await page.locator(`[data-testid="session-row"][data-session-id="${wallSession.id}"]`).click().catch(() => {})
        await sleep(1500)
        await page.locator('[data-testid="panel-tab-files"]').click().catch(() => {})
        await sleep(800)
        await page.locator('[data-testid="page-line"]').click().catch(() => {})
        await sleep(4000)
        await shoot(page, 'share-preview')
        await page.locator('[data-testid="page-zoom-open"]').first().click().catch(() => {})
        await page.locator('[data-testid="page-zoom-screens"] button', { hasText: 'tv-1080' }).click().catch(() => {})
        await sleep(4000)
        await shoot(page, 'share-zoom')
        await page.keyboard.press('Escape').catch(() => {})
        await sleep(400)
      }

      // What a link shows, on the screen it is for, as a stranger sees it.
      const tv = await browser.newContext({ viewport: { width: 1920, height: 1080 }, colorScheme: 'dark' })
      for (const [i, name] of [[0, 'share-wall'], [2, 'share-spend']]) {
        const wall = await tv.newPage()
        await wall.goto(`${BASE}/share/${walls[i]}/`, { waitUntil: 'load' }).catch(() => {})
        await sleep(3500)
        await shoot(wall, name)
        await wall.close()
      }
      await tv.close()
    }
    await ctx.close()
  }

  // A phone.
  for (const [name, w, h] of [['phone', 390, 844], ['phone-small', 320, 720]]) {
    const ctx = await browser.newContext({
      viewport: { width: w, height: h },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      locale: 'zh-CN',
      colorScheme: 'dark',
    })
    const page = await ctx.newPage()
    await login(page)
    await shoot(page, name)
    // And the sharing page on a phone, which is where its form was worst: five
    // controls wrapping one per line with nothing but a truncated placeholder
    // saying what any of them set.
    await page.goto(`${BASE}/sharing`, { waitUntil: 'networkidle' })
    await sleep(900)
    await shoot(page, `${name}-sharing`)
    await ctx.close()
  }

  // ── The surfaces that arrived after this script was written ─────────────
  //
  // The pass above photographs the console, the sharing page and one settings
  // dialog. Since it was written the panel grew a Chat page with six tabs, a
  // settings dialog with five groups behind a rail, and a monitor that opens
  // out — none of which any picture showed. A surface nobody photographs is a
  // surface whose layout nobody has looked at, and the newest ones are exactly
  // where that costs the most.
  //
  // The widths are the ones this thing is actually held at. The pass above
  // visits 1600 and two phones; between them sits every tablet, which is where
  // a `lg:` written inside a dialog fires a thousand pixels early (AGENTS.md,
  // "Conventions"), and where the settings rail changes from a column to a row.
  const SIZES = [
    ['desktop', 1600, 1000, false],
    ['laptop', 1280, 800, false],
    ['tablet', 1024, 768, true],
    ['tablet-portrait', 768, 1024, true],
    ['phone', 390, 844, true],
    ['phone-landscape', 844, 390, true],
  ]

  // Which surface is worth which width. Everything at every size is 150
  // pictures and nobody looks at 150 pictures; these are the pairs where the
  // layout actually has a decision to make.
  const WHERE = {
    settings: ['desktop', 'tablet-portrait', 'phone'],
    chat: ['desktop', 'tablet', 'tablet-portrait', 'phone'],
    sharing: ['tablet', 'tablet-portrait'],
    panel: ['laptop', 'tablet', 'tablet-portrait', 'phone-landscape'],
    monitor: ['desktop', 'phone'],
  }
  const wants = (surface, size) => WHERE[surface].includes(size)

  for (const [size, w, h, touch] of SIZES) {
    for (const theme of ['dark', 'light']) {
      // Light only at the one width that shows the most, because a theme bug is
      // a colour pair and not a layout, and it is visible wherever it happens.
      if (theme === 'light' && size !== 'desktop') continue
      const ctx = await browser.newContext({
        viewport: { width: w, height: h },
        colorScheme: theme,
        locale: 'zh-CN',
        deviceScaleFactor: touch ? 2 : 2,
        isMobile: touch && w < 500,
        hasTouch: touch,
      })
      const page = await ctx.newPage()
      await page.addInitScript((t) => {
        try { localStorage.setItem('vibepanel.theme', t) } catch { /* private mode */ }
      }, theme)
      await login(page)
      const tag = theme === 'dark' ? size : `${size}-light`

      if (wants('panel', size)) await shoot(page, `x-panel-${tag}`)

      if (wants('monitor', size)) {
        // The monitor, opened out: the block in the dock, then the detail.
        await page.locator('[data-testid="dock-open-monitor"]').click().catch(() => {})
        await sleep(900)
        await shoot(page, `x-monitor-${tag}`)
        await page.keyboard.press('Escape').catch(() => {})
        await sleep(400)
      }

      if (wants('settings', size)) {
        await page.locator('[data-testid="settings-open"]').first().click().catch(() => {})
        await sleep(800)
        for (const group of ['sessions', 'agents', 'notify', 'account', 'resources', 'device', 'panel']) {
          await page.locator(`[data-testid="settings-group-${group}"]`).click().catch(() => {})
          await sleep(700)
          await shoot(page, `x-settings-${group}-${tag}`)
          // The long groups are a scroll, and the top of a scroll is not the
          // whole page: the first settings picture ever taken stopped at
          // "状态上报" and the four blocks under it were never looked at.
          const more = await page.evaluate(() => {
            const el = document.querySelector('[data-testid="settings-body"]')
            if (!el) return false
            const can = el.scrollHeight > el.clientHeight + 40
            if (can) el.scrollTop = el.scrollHeight
            return can
          }).catch(() => false)
          if (more) {
            await sleep(600)
            await shoot(page, `x-settings-${group}-${tag}-end`)
          }
        }
        await page.locator('[data-testid="settings-close"]').click().catch(() => {})
        await sleep(400)
      }

      if (wants('chat', size)) {
        await page.goto(`${BASE}/chat`, { waitUntil: 'networkidle' })
        await sleep(1500)
        for (const tab of ['channels', 'peers', 'routes', 'alerts', 'assistant', 'log']) {
          await page.locator(`[data-testid="chat-tab-${tab}"]`).click().catch(() => {})
          await sleep(700)
          await shoot(page, `x-chat-${tab}-${tag}`)
        }
      }

      if (wants('sharing', size)) {
        await page.goto(`${BASE}/sharing`, { waitUntil: 'networkidle' })
        await sleep(1200)
        await shoot(page, `x-sharing-${tag}`)
        await page.locator('[data-testid="share-edit"]').first().click().catch(() => {})
        await sleep(1200)
        await shoot(page, `x-sharing-editing-${tag}`)
      }

      await ctx.close()
    }
  }

  console.log(`\nwrote to ${OUT}`)
} catch (err) {
  console.error(err?.stack ?? err)
  process.exitCode = 1
} finally {
  await cleanup()
}
