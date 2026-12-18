import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { answerSignIns } from './lib/signins.mjs'

const BIN = '/home/jmr/projects/vibepanel/vibepanel'
const PAGE_SRC = '/tmp/claude-1000/-home-jmr-projects-vibepanel/8515d59d-97ac-4f51-afe7-41f55582a79d/scratchpad/testpage'
const OUT = '/tmp/claude-1000/-home-jmr-projects-vibepanel/8515d59d-97ac-4f51-afe7-41f55582a79d/scratchpad/shots'

const PORT = await new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})
const SOCKET = `vpcheck-${process.pid}`
const DATA = mkdtempSync(join(tmpdir(), 'vpcheck-'))
const HOME = mkdtempSync(join(tmpdir(), 'vpcheck-home-'))
const PASSWORD = 'a sufficiently long password'
const BASE = `http://localhost:${PORT}`

const server = spawn(BIN, ['serve'], {
  env: { ...process.env, HOME, VIBEPANEL_DATA_DIR: DATA, VIBEPANEL_TMUX_SOCKET: SOCKET,
    VIBEPANEL_ADDR: `127.0.0.1:${PORT}`, VIBEPANEL_DOMAIN: 'localhost' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let log = ''
server.stdout.on('data', (d) => (log += d))
server.stderr.on('data', (d) => (log += d))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let cookie = ''
const authed = async (path, init = {}) => {
  const res = await fetch(BASE + path, { ...init, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(init.headers ?? {}) } })
  if (!res.ok) { const body = await res.text().catch(() => ''); throw new Error(`${init.method ?? 'GET'} ${path}: ${res.status} ${body.slice(0,300)}`) }
  return res
}

process.on('exit', () => { server.kill('SIGKILL') })

try {
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(BASE + '/api/health')).ok) break } catch {}
    await sleep(150)
  }
  const token = /one-time setup token:\s*\n\s*\n\s*(\S+)/.exec(log)?.[1]
  if (!token) throw new Error(`no setup token:\n${log}`)
  const setup = await fetch(BASE + '/api/auth/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, username: 'jmr', password: PASSWORD }) })
  cookie = (setup.headers.get('set-cookie') ?? '').split(';')[0]
  await authed('/api/settings/tour', { method: 'POST' })

  const SRC_DIR = join(tmpdir(), `vpcheck-page-${process.pid}`)
  const page = await (await authed('/api/settings/pages', { method: 'POST', body: JSON.stringify({ name: '测试页面', template: 'blank', sourceDir: SRC_DIR }) })).json()
  console.log('created page', page.id, SRC_DIR)
  // Overwrite the scaffold on disk with our manifest that declares all four
  // capabilities (admin+data+sources+server), the way an agent editing the
  // page's directory by hand would.
  const { cpSync, mkdirSync } = await import('node:fs')
  mkdirSync(join(SRC_DIR, 'admin'), { recursive: true })
  cpSync(PAGE_SRC, SRC_DIR, { recursive: true })
  const pub = await authed(`/api/settings/pages/${page.id}/publish`, { method: 'POST', body: JSON.stringify({ note: 'v1' }) })
  console.log('published', pub.status)
  const detail = await (await authed(`/api/settings/pages/${page.id}`)).json()
  console.log('capabilities', JSON.stringify(detail.capabilities))

  const browser = await chromium.launch({ headless: true })

  answerSignIns(browser)
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark', locale: 'en-US', deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  const bp = await ctx.newPage()
  await bp.addInitScript(() => { try { localStorage.setItem('vibepanel.theme', 'dark'); localStorage.setItem('vibepanel.lang', 'en') } catch {} })
  await bp.goto(BASE, { waitUntil: 'networkidle' })
  await bp.evaluate((c) => { document.cookie = c }, cookie)
  await bp.goto(`${BASE}/sharing`, { waitUntil: 'networkidle' })
  await sleep(700)
  await bp.screenshot({ path: join(OUT, 'zz-debug-sharing.png') })

  await bp.locator('[data-testid="page-manage-open"]').first().click()
  await sleep(500)
  await bp.screenshot({ path: join(OUT, 'zz-manage-phone-en.png') })

  const measured = await bp.evaluate(() => {
    const header = document.querySelector('[data-vp-modal="page-manage"] header')
    const h2 = document.querySelector('[data-vp-modal="page-manage"] header h2')
    const seg = document.querySelector('[data-vp-modal="page-manage"] header [role="tablist"]')
    const close = document.querySelector('[data-vp-modal="page-manage"] header [data-testid="page-manage-close"]')
    const r = (el) => el ? el.getBoundingClientRect() : null
    return {
      headerRect: r(header), titleRect: r(h2), segRect: r(seg), closeRect: r(close),
      titleText: h2 ? h2.textContent : null,
      titleScrollWidth: h2 ? h2.scrollWidth : null,
      titleClientWidth: h2 ? h2.clientWidth : null,
      tabs: [...document.querySelectorAll('[data-vp-modal="page-manage"] header [role="tab"]')].map(t => ({
        text: t.textContent, rect: r(t),
      })),
    }
  })
  console.log('MEASURED', JSON.stringify(measured, null, 2))

  await browser.close()
} catch (e) {
  console.error('ERROR', e)
} finally {
  server.kill('SIGTERM')
  await sleep(300)
  spawn('tmux', ['-L', SOCKET, 'kill-server']).unref()
  for (const d of [DATA, HOME]) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
}
