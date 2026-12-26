import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Link2, Lock, LogOut, SquareTerminal } from 'lucide-react'

import { useMediaQuery } from '../hooks/useMediaQuery'
import { t, useLang } from '../i18n'
import { api, errorText } from '../protocol/api'
import { PanelSocket } from '../protocol/socket'
import { InputRequestCards } from './messages/InputRequestCards'
import { useInputRequests } from './messages/useInputRequests'
import type { AuthState, Message, MessageGraph } from '../protocol/wire'
import { PANEL_PATH } from '../routes'
import { Mark } from './AuthGate'
import { LanguageSwitch } from './LanguageSwitch'
import { ThemeToggle } from './ThemeToggle'
import { ToastStack } from './ToastStack'
import { safeText } from './text'
import { applyTheme, loadTheme } from './theme'
import type { ThemeChoice } from './theme'
import { Detail } from './messages/Detail'
import { Graph, type Selection } from './messages/Graph'

/**
 * Messages between sessions, the owner and programs (docs/messages.md): who
 * wrote to whom, what was refused, and the rules that decide it.
 *
 * A page rather than a pane, for the reason sharing and chat are: a graph
 * of every project wants the window, and the rules beside it are set by the
 * person on a laptop rather than glanced at beside a terminal.
 *
 * Its own socket, for the one event it listens to: a page that shows who is
 * writing to whom and has to be reloaded to see it is a log.
 */
export function MessagesPage({ auth, onSignOut }: { auth: AuthState; onSignOut: () => void }) {
  useLang()
  const narrow = useMediaQuery('(max-width: 639px)')
  const [theme, setThemeState] = useState<ThemeChoice>(loadTheme)
  const setTheme = useCallback((next: ThemeChoice) => {
    applyTheme(next)
    setThemeState(next)
  }, [])
  useEffect(() => {
    document.title = `${t('grp.messages')} · vibepanel`
  })

  const [graph, setGraph] = useState<MessageGraph | null>(null)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<Selection>({ kind: 'party', key: 'owner' })
  const [messages, setMessages] = useState<Message[] | null>(null)

  const loadGraph = useCallback(async () => {
    try {
      setGraph(await api.messageGraph())
      setError('')
    } catch (e) {
      setError(errorText(e))
    }
  }, [])

  const selRef = useRef(selected)
  useEffect(() => {
    selRef.current = selected
  }, [selected])
  const loadMessages = useCallback(async () => {
    const s = selRef.current
    if (s.kind === 'project') return
    const id = (key: string) => (key === 'owner' ? 'owner' : key.startsWith('s:') ? key.slice(2) : key)
    try {
      const list = s.kind === 'party' ? await api.listMessages(id(s.key)) : await api.listMessages(id(s.from), id(s.to))
      if (selRef.current === s) setMessages(list)
    } catch (e) {
      setError(errorText(e))
    }
  }, [])

  const reload = useCallback(() => {
    void loadGraph()
    void loadMessages()
  }, [loadGraph, loadMessages])

  useEffect(() => {
    const first = window.setTimeout(() => void loadGraph(), 0)
    return () => window.clearTimeout(first)
  }, [loadGraph])
  useEffect(() => {
    const first = window.setTimeout(() => {
      setMessages(null)
      void loadMessages()
    }, 0)
    return () => window.clearTimeout(first)
  }, [selected, loadMessages])

  // Several events arrive together when a pipe is running: one refetch for
  // the lot.
  const inputs = useInputRequests()
  const refreshInputs = inputs.refresh
  useEffect(() => {
    const socket = new PanelSocket()
    const offInputs = socket.onInputRequest(refreshInputs)
    let timer = 0
    const off = socket.onMessage(() => {
      window.clearTimeout(timer)
      timer = window.setTimeout(reload, 250)
    })
    socket.connect()
    return () => {
      off()
      offInputs()
      window.clearTimeout(timer)
      socket.close()
    }
  }, [reload, refreshInputs])

  // The graph is laid out for the width it has.
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(720)
  const loaded = graph !== null
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(Math.floor(el.clientWidth)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [loaded])

  // What is drawn: traffic with a session that has since ended is not, so
  // it is not counted either.
  const total = useMemo(() => {
    if (!graph) return 0
    const live = new Set(graph.sessions.map((s) => s.id))
    const drawn = (kind: string, id: string) => kind !== 'session' || live.has(id)
    return graph.edges.reduce(
      (n, e) => (drawn(e.fromKind, e.fromId) && drawn(e.toKind, e.toId) ? n + e.delivered + e.refused + e.rejected + e.queued : n),
      0,
    )
  }, [graph])

  // A selected session that ended, or a project archived, is gone from the
  // graph: back to the person's inbox rather than a blank side.
  useEffect(() => {
    if (!graph) return
    const gone =
      (selected.kind === 'party' && selected.key.startsWith('s:') && !graph.sessions.some((s) => `s:${s.id}` === selected.key)) ||
      (selected.kind === 'project' && !graph.projects.some((p) => p.id === selected.id))
    if (gone) {
      const id = window.setTimeout(() => setSelected({ kind: 'party', key: 'owner' }), 0)
      return () => window.clearTimeout(id)
    }
  }, [graph, selected])

  return (
    <div data-testid="messages-page" className="h-full w-full overflow-y-auto bg-bg text-ink">
      <header className="vp-blur vp-safe-pad-top sticky top-0 z-10 border-b border-hairline">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center gap-2 px-4 py-2 sm:px-6">
          <a href={PANEL_PATH} data-testid="messages-back" title={t('sharing.back')} className="vp-control vp-press gap-1.5 pr-2">
            <ArrowLeft size={15} />
            <Mark small />
          </a>
          <span className="flex min-w-0 items-center gap-1.5 text-vp-md">
            <span className="font-semibold tracking-tight text-ink">vibepanel</span>
            <span className="text-ink-3" aria-hidden="true">
              /
            </span>
            <span className="truncate text-ink-2">{t('grp.messages')}</span>
          </span>
          <div className="ml-auto flex items-center gap-1.5">
            <LanguageSwitch testid="messages" />
            <ThemeToggle theme={theme} onChange={setTheme} />
            <button
              type="button"
              data-testid="sign-out"
              onClick={onSignOut}
              title={t('app.signedInAs', { user: safeText(auth.username ?? '?') })}
              className="vp-control"
            >
              <LogOut size={15} />
            </button>
          </div>
        </div>
      </header>

      <main className="vp-safe-bottom mx-auto max-w-[1600px] px-4 py-4 @container sm:px-6">
        {error && (
          <p role="status" data-testid="messages-error" className="mb-3 text-vp-sm text-state-crashed">
            {safeText(error)}
          </p>
        )}
        {graph === null ? (
          <div aria-hidden="true" className="vp-skeleton h-64 rounded-vp" />
        ) : (
          <div className="grid items-start gap-4 @4xl:grid-cols-[minmax(0,1fr)_26rem]">
            <section className="min-w-0 rounded-vp border border-hairline bg-surface">
              <div ref={box} className="overflow-x-auto p-2">
                <Graph graph={graph} width={Math.max(width - 16, 260)} selected={selected} onSelect={setSelected} />
                {graph.projects.length === 0 && (
                  <p data-testid="msg-no-projects" className="px-3 pb-3 text-center text-vp-sm text-ink-3">
                    {t('msg.noProjects')}
                  </p>
                )}
              </div>
              <footer className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-hairline px-3 py-2 text-vp-sm text-ink-3">
                <span data-testid="msg-total">{total > 0 ? t('msg.inDay', { n: total }) : t('msg.quietDay')}</span>
                <Legend />
                <span className="ml-auto">
                  <code className="font-mono">vibepanel me msg</code> · <code className="font-mono">vibepanel me mcp</code>
                </span>
              </footer>
            </section>
            <aside className="min-w-0 rounded-vp border border-hairline bg-surface p-4 @4xl:sticky @4xl:top-16 @4xl:max-h-[calc(100dvh-5rem)] @4xl:overflow-y-auto">
              <Detail graph={graph} selected={selected} messages={messages} onChanged={reload} onSelect={setSelected} />
            </aside>
          </div>
        )}
      </main>
      <ToastStack narrow={narrow} />
      {inputs.requests.length > 0 && (
        <div
          data-testid="input-requests"
          className={`pointer-events-none fixed z-[60] flex flex-col ${
            narrow ? 'vp-device-stack-narrow right-2 left-2' : 'vp-device-stack right-4 w-80 max-w-[calc(100vw-2rem)]'
          }`}
        >
          <InputRequestCards requests={inputs.requests} gone={inputs.gone} narrow={narrow} onDone={inputs.done} />
        </div>
      )}
    </div>
  )
}

/** The shapes, once, in words. */
function Legend() {
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="msg-legend">
      <span className="inline-flex items-center gap-1">
        <svg width="22" height="8" aria-hidden="true">
          <path d="M1 4 H21" stroke="currentColor" strokeWidth="1.5" />
        </svg>
        {t('msg.status.delivered')}
      </span>
      <span className="inline-flex items-center gap-1">
        <svg width="22" height="8" aria-hidden="true">
          <path d="M1 4 H21" stroke="currentColor" strokeWidth="1.5" strokeDasharray="4 3" />
        </svg>
        ⊘ {t('msg.status.refused')}
      </span>
      <span>✕ {t('msg.status.rejected')}</span>
      <span>◷ {t('msg.status.queued')}</span>
      <span className="inline-flex items-center gap-1">
        <SquareTerminal size={12} aria-hidden="true" />
        {t('msg.legend.prompt')}
      </span>
      <span className="inline-flex items-center gap-1">
        <Lock size={12} aria-hidden="true" />
        {t('msg.legend.closed')}
      </span>
      <span className="inline-flex items-center gap-1">
        <Link2 size={12} aria-hidden="true" />
        {t('msg.links')}
      </span>
    </span>
  )
}
