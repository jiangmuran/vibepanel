import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Check, ChevronLeft, LogOut, Settings2 } from 'lucide-react'

import { useMediaQuery } from '../hooks/useMediaQuery'
import { t, useLang } from '../i18n'
import { api, errorText } from '../protocol/api'
import { PanelSocket } from '../protocol/socket'
import type { AuthState, Message, MessageGraph } from '../protocol/wire'
import { MESSAGES_PATH, PANEL_PATH } from '../routes'
import { Mark } from './AuthGate'
import { LanguageSwitch } from './LanguageSwitch'
import { ThemeToggle } from './ThemeToggle'
import { ToastStack } from './ToastStack'
import { safeText } from './text'
import { showToast } from './toasts'
import { applyTheme, loadTheme } from './theme'
import type { ThemeChoice } from './theme'
import { Count, Directory } from './messages/Directory'
import { OwnerDetails, ProjectDetails, ProjectOverview, SessionDetails } from './messages/Details'
import { Hears } from './messages/Hears'
import { InputRequestCards } from './messages/InputRequestCards'
import { apiParty, fromKey, threadsFor, type PartyKey, type Selection } from './messages/model'
import { Thread } from './messages/Thread'
import { useInputRequests } from './messages/useInputRequests'

/** Which of the three columns a narrow window shows. */
type View = 'list' | 'thread' | 'details'

/** `?s=<session id>` opens on that session: the title card links here. */
function initialSelection(): Selection {
  const s = new URLSearchParams(location.search).get('s')
  return s && /^[0-9a-f]{16}$/.test(s) ? { kind: 'party', key: `s:${s}` } : { kind: 'party', key: 'owner' }
}

/**
 * Messages between sessions, you and programs (docs/messages.md).
 *
 * Laid out like any chat, because that is what it is: who there is on the
 * left, grouped by project; what was said in the middle, with where each
 * message is now under it; on the right, the selected session's settings --
 * whether its agent is told at all, how it takes messages, who can reach it
 * and the introductions that let somebody else. A window too narrow for
 * three columns shows two, then one, and the header moves between them.
 *
 * The first version was a graph of every arrow between every session and a
 * column of cards, each with its own row of buttons, and an introduction
 * was a <select> of every session in the panel. It was not used, and it
 * could not have been.
 *
 * Its own socket, for the one event it listens to: a page that shows who is
 * writing to whom and has to be reloaded to see it is a log.
 */
export function MessagesPage({ auth, onSignOut }: { auth: AuthState; onSignOut: () => void }) {
  useLang()
  const narrow = useMediaQuery('(max-width: 639px)')
  // The thread column is on screen beside the list from 48rem (@3xl).
  const twoColumns = useMediaQuery('(min-width: 768px)')
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState === 'visible')
  useEffect(() => {
    const on = () => setPageVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', on)
    return () => document.removeEventListener('visibilitychange', on)
  }, [])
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
  const [selected, setSelected] = useState<Selection>(initialSelection)
  const [view, setView] = useState<View>(() => (initialSelection().kind === 'party' && new URLSearchParams(location.search).has('s') ? 'thread' : 'list'))
  const [messages, setMessages] = useState<Message[] | null>(null)
  const [peer, setPeer] = useState<PartyKey | null>(null)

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
  // Two loads in flight for one selection land in the order they were
  // asked, not the order they answer.
  const loadSeq = useRef(0)
  const loadMessages = useCallback(async () => {
    const s = selRef.current
    if (s.kind !== 'party') return
    const seq = ++loadSeq.current
    try {
      const list = await api.listMessages(apiParty(s.key))
      if (selRef.current === s && seq === loadSeq.current) setMessages(list)
    } catch (e) {
      setError(errorText(e))
      // An empty thread with the error above it, not a spinner forever.
      if (selRef.current === s && seq === loadSeq.current) setMessages((m) => m ?? [])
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
      setPeer(null)
      void loadMessages()
    }, 0)
    // The address says what is open, so a reload or a copied link lands
    // on the same session.
    const url = selected.kind === 'party' && selected.key.startsWith('s:') ? `${MESSAGES_PATH}?s=${selected.key.slice(2)}` : MESSAGES_PATH
    if (location.pathname + location.search !== url) history.replaceState(history.state, '', url)
    return () => window.clearTimeout(first)
  }, [selected, loadMessages])

  const inputs = useInputRequests()
  const refreshInputs = inputs.refresh
  useEffect(() => {
    const socket = new PanelSocket()
    const offInputs = socket.onInputRequest(refreshInputs)
    let timer = 0
    const soon = (ms: number) => {
      window.clearTimeout(timer)
      timer = window.setTimeout(reload, ms)
    }
    const off = socket.onMessage(() => soon(250))
    // Sessions start, end, are renamed and change state; whether an agent
    // hears is learnt from its hooks. All of it is in the graph, which the
    // panel's state snapshots say has moved. Coalesced: a busy panel sends
    // several a second.
    let lastGraph = 0
    const offState = socket.onState(() => {
      const now = Date.now()
      if (now - lastGraph < 2000) return
      lastGraph = now
      soon(400)
    })
    // What happened while the socket was down was not pushed to anybody.
    let wasOpen = false
    const offStatus = socket.onStatus((st) => {
      if (st === 'open' && wasOpen) soon(0)
      if (st === 'open') wasOpen = true
    })
    socket.connect()
    return () => {
      off()
      offState()
      offStatus()
      offInputs()
      window.clearTimeout(timer)
      socket.close()
    }
  }, [reload, refreshInputs])

  // A selection whose session ended or project went falls back to you.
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

  // What was written to you is read once it is on your screen.
  const threadOnScreen = pageVisible && (view === 'thread' || twoColumns)
  useEffect(() => {
    if (!threadOnScreen || selected.kind !== 'party' || selected.key !== 'owner' || !messages) return
    const ids = messages.filter((m) => m.toKind === 'owner' && m.status === 'delivered').map((m) => m.id)
    if (ids.length === 0) return
    const id = window.setTimeout(() => {
      api.readOwnerMessages(ids).then(reload).catch(() => {})
    }, 1200)
    return () => window.clearTimeout(id)
  }, [threadOnScreen, selected, messages, reload])

  const labels = useMemo(() => {
    const out = new Map<PartyKey, string>()
    for (const m of messages ?? []) {
      out.set(fromKey(m), m.fromLabel)
      out.set(m.toKind === 'owner' ? 'owner' : m.toKind === 'program' ? `program:${m.toId}` : `s:${m.toId}`, m.toLabel)
    }
    return out
  }, [messages])
  const nameOf = useCallback(
    (key: PartyKey) => {
      if (key === 'owner') return t('msg.you')
      const s = key.startsWith('s:') ? graph?.sessions.find((x) => x.id === key.slice(2)) : undefined
      if (s) return safeText(s.title) || t('msg.untitled')
      return safeText(labels.get(key) ?? '') || (key.startsWith('program:') ? t('msg.program') : t('msg.ended'))
    },
    [graph, labels],
  )
  const hearsOf = useCallback((key: PartyKey) => graph?.sessions.find((x) => `s:${x.id}` === key)?.hears, [graph])

  // On a phone each view is a step forward, so the system's Back goes
  // back a view rather than out of the page.
  const go = useCallback(
    (v: View) => {
      setView(v)
      if (!twoColumns && v !== 'list') history.pushState({ ...(history.state ?? {}), vpMsgView: v }, '')
    },
    [twoColumns],
  )
  useEffect(() => {
    const onPop = (e: PopStateEvent) => setView(((e.state as { vpMsgView?: View } | null)?.vpMsgView) ?? 'list')
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  const back = (to: View) => {
    if (!twoColumns && (history.state as { vpMsgView?: View } | null)?.vpMsgView) history.back()
    else setView(to)
  }

  const select = (s: Selection) => {
    setSelected(s)
    go('thread')
  }

  const onBlock = (sender: PartyKey, holder: PartyKey) => {
    const holderId = holder === 'owner' ? 'owner' : apiParty(holder)
    api
      .setMessageBlock(holderId, apiParty(sender), true)
      .then(() => {
        showToast({ kind: 'success', key: 'msg.blockedDone', params: { holder: nameOf(holder), name: nameOf(sender) } })
        reload()
      })
      .catch((e: unknown) => showToast({ kind: 'error', key: 'collab.failed', detail: errorText(e) }))
  }

  const session = selected.kind === 'party' && selected.key.startsWith('s:') ? graph?.sessions.find((s) => `s:${s.id}` === selected.key) : undefined
  const project = selected.kind === 'project' ? graph?.projects.find((p) => p.id === selected.id) : undefined
  const self: PartyKey | null = selected.kind === 'party' ? selected.key : null
  const threads = self && messages ? threadsFor(self, messages) : []
  const shown = messages && peer ? (threads.find((th) => th.peer === peer)?.messages ?? []) : messages
  // You write to the session that is open, or to the one a conversation of
  // yours is with.
  // With one conversation it is that one; with several, the chip picked.
  const replyPeer = peer ?? (threads.length === 1 ? threads[0].peer : null)
  const writeKey: PartyKey | null = session ? `s:${session.id}` : self === 'owner' && replyPeer?.startsWith('s:') && hearsOf(replyPeer) ? replyPeer : null
  const pickToReply = self === 'owner' && !writeKey && threads.length > 1 && peer === null

  const listCls = view === 'list' ? 'flex' : 'hidden @3xl:flex'
  const threadCls = view === 'thread' ? 'flex' : view === 'list' ? 'hidden @3xl:flex' : 'hidden @6xl:flex'
  const detailsCls = view === 'details' ? 'flex' : 'hidden @6xl:flex'

  return (
    <div data-testid="messages-page" className="flex h-full w-full flex-col bg-bg text-ink">
      <header className="vp-blur vp-safe-pad-top z-10 shrink-0 border-b border-hairline">
        <div className="flex items-center gap-2 px-4 py-2 sm:px-6">
          <a href={PANEL_PATH} data-testid="messages-back" title={t('sharing.back')} className="vp-control vp-press gap-1.5 pr-2">
            <ArrowLeft size={15} />
            <Mark small />
          </a>
          <span className="flex min-w-0 items-center gap-1.5 text-vp-md">
            {!narrow && (
              <>
                <span className="font-semibold tracking-tight text-ink">vibepanel</span>
                <span className="text-ink-3" aria-hidden="true">
                  /
                </span>
              </>
            )}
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

      {error && (
        <p role="status" data-testid="messages-error" className="shrink-0 border-b border-hairline px-4 py-2 text-vp-sm text-danger-ink sm:px-6">
          {safeText(error)}
        </p>
      )}

      <main className="vp-safe-bottom @container min-h-0 flex-1">
        {graph === null ? (
          <div aria-hidden="true" className="vp-skeleton m-4 h-64 rounded-vp" />
        ) : (
          <div className="grid h-full min-h-0 grid-cols-1 @3xl:grid-cols-[17rem_minmax(0,1fr)] @6xl:grid-cols-[17rem_minmax(0,1fr)_21rem]">
            <aside className={`${listCls} min-h-0 flex-col border-hairline @3xl:border-r`}>
              <Directory graph={graph} selected={selected} ownerUnread={graph.unread} onSelect={select} />
            </aside>

            <section data-testid="msg-main" className={`${threadCls} min-h-0 min-w-0 flex-col`}>
              {self ? (
                <>
                  <header className="flex shrink-0 flex-col gap-2 border-b border-hairline px-4 py-2.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <button type="button" data-testid="msg-back" onClick={() => back('list')} aria-label={t('msg.back')} className="vp-control -ml-1.5 @3xl:hidden">
                        <ChevronLeft size={16} />
                      </button>
                      <div className="min-w-0 flex-1">
                        <h2 data-testid="msg-title" className="truncate text-vp-md font-semibold text-ink">
                          {nameOf(self)}
                        </h2>
                        {session ? (
                          <Hears hears={session.hears} agent={session.agent} compact />
                        ) : (
                          <p className="truncate text-vp-xs text-ink-3">{self === 'owner' ? t('msg.yourInbox') : t('msg.program')}</p>
                        )}
                      </div>
                      {(session || self === 'owner') && (
                        <button
                          type="button"
                          data-testid="msg-open-details"
                          onClick={() => go('details')}
                          aria-label={t('msg.details')}
                          title={t('msg.details')}
                          className="vp-control @6xl:hidden"
                        >
                          <Settings2 size={15} />
                        </button>
                      )}
                    </div>
                    {threads.length > 1 && (
                      <div role="tablist" aria-label={t('msg.conversation')} data-testid="msg-peers" className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-0.5">
                        <PeerChip on={peer === null} onClick={() => setPeer(null)} label={t('msg.all')} n={0} />
                        {threads.map((th) => (
                          <PeerChip key={th.peer} on={peer === th.peer} onClick={() => setPeer(th.peer)} label={nameOf(th.peer)} n={th.unread} quiet={self !== 'owner'} testid={th.peer} />
                        ))}
                      </div>
                    )}
                  </header>
                  <Thread
                    key={`${self}|${peer ?? ''}`}
                    messages={shown}
                    nameOf={nameOf}
                    hearsOf={hearsOf}
                    showRoute={peer === null && threads.length > 1}
                    writeTo={writeKey ? { key: writeKey, name: nameOf(writeKey) } : null}
                    canPrompt={writeKey !== null}
                    onChanged={reload}
                    onBlock={onBlock}
                  />
                  {pickToReply && (
                    <p data-testid="msg-pick-to-reply" className="shrink-0 border-t border-hairline bg-surface px-4 py-3 text-center text-vp-sm text-ink-3">
                      {t('msg.pickToReply')}
                    </p>
                  )}
                </>
              ) : project ? (
                <>
                  <header className="flex shrink-0 items-center gap-2 border-b border-hairline px-4 py-2.5 @6xl:hidden">
                    <button type="button" data-testid="msg-back" onClick={() => back('list')} aria-label={t('msg.back')} className="vp-control -ml-1.5 @3xl:hidden">
                      <ChevronLeft size={16} />
                    </button>
                    <h2 className="min-w-0 flex-1 truncate text-vp-md font-semibold text-ink">{safeText(project.name)}</h2>
                    <button
                      type="button"
                      data-testid="msg-open-details"
                      onClick={() => go('details')}
                      aria-label={t('msg.details')}
                      title={t('msg.details')}
                      className="vp-control"
                    >
                      <Settings2 size={15} />
                    </button>
                  </header>
                  <ProjectOverview graph={graph} projectId={project.id} onOpen={(id) => select({ kind: 'party', key: `s:${id}` })} />
                </>
              ) : (
                <p className="m-auto px-6 text-center text-vp-base text-ink-3">{t('msg.pickOne')}</p>
              )}
            </section>

            <aside data-testid="msg-side" className={`${detailsCls} min-h-0 flex-col border-hairline @6xl:border-l`}>
              <div className="flex shrink-0 items-center gap-1 border-b border-hairline px-2 py-1.5 @6xl:hidden">
                <button
                  type="button"
                  data-testid="msg-details-back"
                  onClick={() => back('thread')}
                  className="vp-control gap-1 px-1.5 text-vp-sm"
                >
                  <ChevronLeft size={16} />
                  {selected.kind === 'project' ? t('msg.projectBack') : t('msg.conversation')}
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto">
                {session ? (
                  <SessionDetails graph={graph} s={session} onChanged={reload} />
                ) : project ? (
                  <ProjectDetails graph={graph} p={project} onChanged={reload} />
                ) : self === 'owner' ? (
                  <OwnerDetails graph={graph} onChanged={reload} />
                ) : null}
              </div>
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

function PeerChip({ on, onClick, label, n, quiet, testid }: { on: boolean; onClick: () => void; label: string; n: number; quiet?: boolean; testid?: string }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={on}
      data-testid="msg-peer"
      data-peer={testid}
      onClick={onClick}
      className={`inline-flex h-7 max-w-[14rem] shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-vp-sm transition-colors duration-100 ease-vp ${
        on ? 'border-accent bg-accent/10 text-ink' : 'border-hairline text-ink-2 hover:text-ink'
      }`}
    >
      {on && <Check size={12} aria-hidden="true" className="-ml-0.5 shrink-0" />}
      <span className="truncate">{label}</span>
      <Count n={n} quiet={quiet} />
    </button>
  )
}

