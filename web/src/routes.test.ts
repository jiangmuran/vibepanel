import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  CHAT_PATH,
  PANEL_PATH,
  PEEK_PREFIX,
  peekPath,
  PLUGINS_PATH,
  pluginPageOf,
  pluginPagePath,
  SHARING_PATH,
  pageToOpen,
  panelOpeningPage,
  panelOpeningProject,
  panelOpeningSession,
  projectToOpen,
  routeFor,
  sessionToOpen,
} from './routes'

/**
 * Which root the address bar builds, and how the two hand over to each other.
 *
 * The quiet failure here is a link that is a string: the sharing page is
 * reached by links, and a link keeps compiling after the route is renamed.
 * What breaks is a button that lands on the panel with no error anywhere. So
 * the string is pinned to the route in one place, and the hand-over from the
 * sharing page back to the panel is a round trip through two functions rather
 * than a query somebody spells at each end.
 */
describe('what the address bar decides', () => {
  it('builds the panel for the root and for anything it does not know', () => {
    expect(routeFor(PANEL_PATH)).toEqual({ kind: 'panel' })
    expect(routeFor('/sessions')).toEqual({ kind: 'panel' })
    expect(routeFor('/share')).toEqual({ kind: 'panel' })
    expect(routeFor('/share/abcdefghijklmnopqrstuvwx')).toEqual({ kind: 'panel' })
  })

  it('builds the sharing page for its path, with or without a slash', () => {
    expect(routeFor(SHARING_PATH)).toEqual({ kind: 'sharing' })
    expect(routeFor(`${SHARING_PATH}/`)).toEqual({ kind: 'sharing' })
  })

  it("builds a link's peek under the sharing page, and nothing else there", () => {
    expect(routeFor(peekPath('a1B2-c_3'))).toEqual({ kind: 'peek', linkId: 'a1B2-c_3' })
    expect(routeFor(`${peekPath('a1B2-c_3')}/`)).toEqual({ kind: 'peek', linkId: 'a1B2-c_3' })
    expect(routeFor(PEEK_PREFIX)).toEqual({ kind: 'panel' })
    expect(routeFor(`${PEEK_PREFIX}a/b`)).toEqual({ kind: 'panel' })
    expect(routeFor(`${SHARING_PATH}/peekx`)).toEqual({ kind: 'panel' })
  })

  it('builds the chat page for its path and not by prefix', () => {
    expect(routeFor(CHAT_PATH)).toEqual({ kind: 'chat' })
    expect(routeFor(`${CHAT_PATH}/`)).toEqual({ kind: 'chat' })
    expect(routeFor(`${CHAT_PATH}x`)).toEqual({ kind: 'panel' })
    expect(routeFor(`${CHAT_PATH}/abc`)).toEqual({ kind: 'panel' })
  })

  it('builds the plugins page for its path and not by prefix', () => {
    expect(routeFor(PLUGINS_PATH)).toEqual({ kind: 'plugins' })
    expect(routeFor(`${PLUGINS_PATH}/`)).toEqual({ kind: 'plugins' })
    expect(routeFor(`${PLUGINS_PATH}x`)).toEqual({ kind: 'panel' })
    expect(routeFor(`${PLUGINS_PATH}/abc`)).toEqual({ kind: 'panel' })
  })

  it("builds a plugin's page under its prefix and refuses anything else there", () => {
    expect(routeFor(pluginPagePath('standup'))).toEqual({ kind: 'plugin-page', path: 'standup' })
    expect(routeFor(`${pluginPagePath('standup')}/`)).toEqual({ kind: 'plugin-page', path: 'standup' })
    expect(routeFor('/x/')).toEqual({ kind: 'panel' })
    expect(routeFor('/x/Stand Up')).toEqual({ kind: 'panel' })
    expect(routeFor('/x/a/b')).toEqual({ kind: 'panel' })
    expect(pluginPageOf('/xray')).toBeNull()
  })

  it('does not match the sharing page by prefix', () => {
    // `/sharing` and `/share/<token>` share five letters, and `/sharingx` is
    // nothing at all; a prefix match would build the wrong root for both.
    expect(routeFor(`${SHARING_PATH}/abcdefghijklmnopqrstuvwx`)).toEqual({ kind: 'panel' })
    expect(routeFor(`${SHARING_PATH}x`)).toEqual({ kind: 'panel' })
  })
})

describe('a chat card opening a session', () => {
  it('round-trips the id and refuses what is not one', () => {
    const to = panelOpeningSession('abc123')
    expect(to.startsWith(PANEL_PATH)).toBe(true)
    expect(sessionToOpen(new URL(to, 'http://x').search)).toBe('abc123')
    expect(sessionToOpen('')).toBeNull()
    expect(sessionToOpen('?session=')).toBeNull()
    expect(sessionToOpen('?session=../x')).toBeNull()
  })
})

describe('handing a new plugin project over to the panel', () => {
  it('round-trips the project id and refuses what is not one', () => {
    const to = panelOpeningProject('pr_abc-DEF_1')
    expect(to.startsWith(PANEL_PATH)).toBe(true)
    expect(projectToOpen(new URL(to, 'http://x').search)).toBe('pr_abc-DEF_1')
    expect(projectToOpen('')).toBeNull()
    expect(projectToOpen('?project=')).toBeNull()
    expect(projectToOpen('?project=../x')).toBeNull()
  })
})

describe('handing a page over to the panel', () => {
  it('round-trips the id and whether an agent should start', () => {
    const to = panelOpeningPage('pg_abc-DEF_123', true)
    expect(to.startsWith(PANEL_PATH)).toBe(true)
    expect(pageToOpen(new URL(to, 'http://x').search)).toEqual({ id: 'pg_abc-DEF_123', fresh: true })
    expect(pageToOpen(new URL(panelOpeningPage('pg_1', false), 'http://x').search)).toEqual({
      id: 'pg_1',
      fresh: false,
    })
  })

  it('opens nothing for a plain visit, an empty id or one that is not an id', () => {
    expect(pageToOpen('')).toBeNull()
    expect(pageToOpen('?page=')).toBeNull()
    expect(pageToOpen('?page=../x')).toBeNull()
    expect(pageToOpen('?fresh=1')).toBeNull()
  })
})

/**
 * Every link to the sharing page imports the path.
 *
 * The rail item in settings and the way back from the page are both links,
 * and a link written as `'/sharing'` keeps compiling after the route is
 * renamed; what breaks is a button that lands on the panel with no error
 * anywhere. So the literal may appear in exactly one file.
 */
describe('who spells the sharing path', () => {
  const SRC = new URL('./', import.meta.url).pathname

  function sources(dir: string): string[] {
    const out: string[] = []
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) out.push(...sources(p))
      else if (/\.tsx?$/.test(name) && !name.endsWith('.test.ts')) out.push(p)
    }
    return out
  }

  it('is routes.ts and nobody else', () => {
    const spelt = sources(SRC).filter((p) => {
      const text = readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      return text.includes(`'${SHARING_PATH}'`) || text.includes(`"${SHARING_PATH}"`)
    })
    expect(spelt.map((p) => p.slice(SRC.length))).toEqual(['routes.ts'])
  })

  it('is pointed at from somewhere', () => {
    // A route nothing links to is a page only a bookmark can reach.
    const linking = sources(SRC).filter((p) => readFileSync(p, 'utf8').includes('href={SHARING_PATH}'))
    expect(linking.length).toBeGreaterThan(0)
  })

  it('is what the panel is handed a page through', () => {
    // Both ends of the hand-over go through routes.ts: the page navigates
    // with panelOpeningPage and the panel reads with pageToOpen. One end
    // spelling the query by hand is the drift this exists to refuse.
    const text = (f: string) => readFileSync(join(SRC, f), 'utf8')
    expect(text('components/SharingPage.tsx')).toContain('panelOpeningPage(')
    expect(text('App.tsx')).toContain('pageToOpen(')
  })
})
