import { useEffect, useState } from 'react'
import { ArrowRight, File, Inbox, Loader2, Radio, Send, SquareTerminal } from 'lucide-react'

import { api, errorText } from '../../protocol/api'
import type { InputGrant, Message, MessageAccept, MessageGraph, MessageMode } from '../../protocol/wire'
import { t } from '../../i18n'
import { safeBody, safeText } from '../text'
import { isEnter } from '../enter'
import { exactTime, shortAgo } from '../settings/resources/time'
import type { Selection } from './Graph'
import { STATUS_GLYPH, modeWord, partyName, senderKey, statusWord, whyWord } from './words'

const MODE_ICON: Record<MessageMode, typeof Inbox> = { inbox: Inbox, context: SquareTerminal, file: File, stream: Radio }

/**
 * What the selection is about: a party's conversation and its rules, a
 * pair's conversation, or a project's reach and links. The rules are set
 * here and nowhere else in the UI; an agent cannot set them at all.
 */
export function Detail({
  graph,
  selected,
  messages,
  onChanged,
  onSelect,
}: {
  graph: MessageGraph
  selected: Selection
  messages: Message[] | null
  onChanged: () => void
  onSelect: (s: Selection) => void
}) {
  const [error, setError] = useState('')
  const act = async (fn: () => Promise<unknown>) => {
    setError('')
    try {
      await fn()
      onChanged()
    } catch (e) {
      setError(errorText(e))
    }
  }
  const projectName = (id: string) => graph.projects.find((p) => p.id === id)?.name ?? ''
  const sessionOf = (key: string) => graph.sessions.find((s) => `s:${s.id}` === key)

  let head: React.ReactNode
  let rules: React.ReactNode = null
  let composeTo: { id: string; name: string } | null = null
  // Who a block made from a row in this list is held by: the reader.
  let holder = ''

  if (selected.kind === 'project') {
    const p = graph.projects.find((x) => x.id === selected.id)
    if (!p) return null
    const linked = new Set(graph.links.flatMap((l) => (l.a === p.id ? [l.b] : l.b === p.id ? [l.a] : [])))
    head = <Heading title={safeText(p.name)} sub={t('msg.project')} />
    rules = (
      <>
        <Rule label={t('msg.reach.title')}>
          <Segmented
            testid="msg-reach"
            value={p.reach}
            options={[
              ['project', t('msg.reach.project')],
              ['closed', t('msg.reach.closed')],
            ]}
            onChange={(v) => void act(() => api.setProjectReach(p.id, v as 'project' | 'closed'))}
          />
          <p className="mt-1.5 text-vp-sm text-ink-3">{t(p.reach === 'closed' ? 'msg.reach.closedHelp' : 'msg.reach.projectHelp')}</p>
        </Rule>
        <Rule label={t('msg.links')}>
          {graph.projects.length < 2 ? (
            <p className="text-vp-sm text-ink-3">{t('msg.links.alone')}</p>
          ) : (
            <ul className="space-y-1" data-testid="msg-links">
              {graph.projects
                .filter((o) => o.id !== p.id)
                .map((o) => (
                  <li key={o.id}>
                    <label className="flex min-w-0 cursor-pointer items-center gap-2 text-vp-base text-ink">
                      <input
                        type="checkbox"
                        data-testid="msg-link-toggle"
                        data-project={o.id}
                        checked={linked.has(o.id)}
                        onChange={(e) => void act(() => api.setMessageLink(p.id, o.id, e.target.checked))}
                      />
                      <span className="truncate">{safeText(o.name)}</span>
                    </label>
                  </li>
                ))}
            </ul>
          )}
          <p className="mt-1.5 text-vp-sm text-ink-3">{t('msg.links.help')}</p>
        </Rule>
      </>
    )
  } else if (selected.kind === 'party') {
    const key = selected.key
    if (key === 'owner') {
      head = <Heading title={t('msg.you')} sub={t('msg.toYou')} />
      holder = 'owner'
    } else if (key.startsWith('program:')) {
      const label = graph.edges.find((e) => `program:${e.fromId}` === key)?.fromLabel ?? ''
      head = <Heading title={safeText(label)} sub={t('msg.program')} />
    } else {
      const s = sessionOf(key)
      if (!s) return null
      holder = s.id
      composeTo = { id: s.id, name: s.title }
      head = <Heading title={safeText(s.title) || t('msg.untitled')} sub={safeText(projectName(s.projectId))} />
      rules = (
        <Rule label={t('msg.accept.title')}>
          <Segmented
            testid="msg-accept"
            value={s.accept}
            options={[
              ['inbox', t('msg.accept.inbox')],
              ['context', t('msg.accept.context')],
              ['closed', t('msg.accept.closed')],
            ]}
            onChange={(v) => void act(() => api.setSessionAccept(s.id, v as MessageAccept))}
          />
          <p data-testid="msg-accept-help" className={`mt-1.5 text-vp-sm ${s.accept === 'context' ? 'text-state-waiting' : 'text-ink-3'}`}>
            {t(`msg.accept.${s.accept}Help` as 'msg.accept.inboxHelp')}
          </p>
          {s.accept === 'context' && s.stateSource !== 'hook' && (
            <p className="mt-1 text-vp-sm text-ink-3">{t('msg.accept.noHook')}</p>
          )}
        </Rule>
      )
      rules = (
        <>
          {rules}
          <Introductions key={s.id} graph={graph} session={s.id} projectName={projectName} onAct={act} />
          <TypingGrants key={`g${s.id}`} graph={graph} session={s.id} onAct={act} />
        </>
      )
    }
    const blocks = graph.blocks.filter((b) => b.holder === holder)
    if (holder && blocks.length > 0) {
      rules = (
        <>
          {rules}
          <Rule label={t('msg.blocks')}>
            <ul className="space-y-1" data-testid="msg-blocks">
              {blocks.map((b) => {
                const name = b.blocked.startsWith('p:')
                  ? `${t('msg.project')} ${safeText(projectName(b.blocked.slice(2)))}`
                  : safeText(sessionOf(b.blocked)?.title ?? b.blocked.slice(2))
                return (
                  <li key={b.blocked} className="flex min-w-0 items-center gap-2 text-vp-base">
                    <span aria-hidden="true">⊘</span>
                    <span className="min-w-0 flex-1 truncate">{name}</span>
                    <button
                      type="button"
                      data-testid="msg-unblock"
                      className="vp-outline text-vp-sm"
                      onClick={() => void act(() => api.setMessageBlock(holder, b.blocked, false))}
                    >
                      {t('msg.unblock')}
                    </button>
                  </li>
                )
              })}
            </ul>
          </Rule>
        </>
      )
    }
  } else {
    const name = (key: string) => {
      if (key === 'owner') return t('msg.you')
      const s = sessionOf(key)
      if (s) return safeText(s.title)
      return safeText(graph.edges.find((e) => `program:${e.fromId}` === key)?.fromLabel ?? key)
    }
    head = (
      <div className="flex min-w-0 items-center gap-1.5 text-vp-md font-semibold text-ink">
        <span className="truncate">{name(selected.from)}</span>
        <ArrowRight size={14} aria-hidden="true" className="shrink-0 text-ink-3" />
        <span className="truncate">{name(selected.to)}</span>
      </div>
    )
    holder = selected.to === 'owner' ? 'owner' : selected.to.startsWith('s:') ? selected.to.slice(2) : ''
    if (selected.to.startsWith('s:')) {
      const s = sessionOf(selected.to)
      if (s) composeTo = { id: s.id, name: s.title }
    }
  }

  return (
    <div data-testid="msg-detail" className="flex min-h-0 flex-col gap-4">
      {head}
      {error && (
        <p role="status" data-testid="msg-error" className="text-vp-sm text-state-crashed">
          {safeText(error)}
        </p>
      )}
      {rules}
      {selected.kind !== 'project' && (
        <Conversation
          messages={messages}
          holder={holder}
          holderName={holder === 'owner' ? t('msg.you') : safeText(sessionOf(`s:${holder}`)?.title ?? '')}
          blocked={new Set(graph.blocks.filter((b) => b.holder === holder).map((b) => b.blocked))}
          onAct={act}
          onReply={(sessionId) => onSelect({ kind: 'party', key: `s:${sessionId}` })}
        />
      )}
      {composeTo && <Compose key={composeTo.id} to={composeTo} onSent={onChanged} />}
    </div>
  )
}

function Heading({ title, sub }: { title: string; sub: string }) {
  return (
    <div className="min-w-0">
      <h2 data-testid="msg-detail-title" className="truncate text-vp-md font-semibold text-ink">
        {title}
      </h2>
      {sub && <p className="truncate text-vp-sm text-ink-3">{sub}</p>}
    </div>
  )
}

function Rule({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="mb-1.5 text-vp-xs font-medium tracking-wide text-ink-3 uppercase">{label}</h3>
      {children}
    </section>
  )
}

function Segmented({
  testid,
  value,
  options,
  onChange,
}: {
  testid: string
  value: string
  options: [string, string][]
  onChange: (v: string) => void
}) {
  return (
    <div role="group" className="vp-segmented w-fit max-w-full" data-testid={testid}>
      {options.map(([v, label]) => (
        <button
          key={v}
          type="button"
          data-testid={`${testid}-${v}`}
          aria-pressed={value === v}
          data-active={value === v}
          onClick={() => value !== v && onChange(v)}
          className="vp-tab px-3 text-vp-base whitespace-nowrap"
        >
          {label}
        </button>
      ))}
    </div>
  )
}

function Conversation({
  messages,
  holder,
  holderName,
  blocked,
  onAct,
  onReply,
}: {
  messages: Message[] | null
  holder: string
  holderName: string
  blocked: Set<string>
  onAct: (fn: () => Promise<unknown>) => Promise<void>
  onReply: (sessionId: string) => void
}) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000)
    return () => window.clearInterval(timer)
  }, [])
  if (messages === null) {
    return (
      <div aria-hidden="true" className="space-y-2">
        <div className="vp-skeleton h-12 rounded-vp" />
        <div className="vp-skeleton h-12 rounded-vp" />
      </div>
    )
  }
  if (messages.length === 0) {
    return (
      <p data-testid="msg-empty" className="text-vp-sm text-ink-3">
        {t('msg.empty')}
      </p>
    )
  }
  const unreadToOwner = holder === 'owner' ? messages.filter((m) => m.toKind === 'owner' && m.status === 'delivered') : []
  return (
    <section className="min-h-0">
      {unreadToOwner.length > 0 && (
        <button
          type="button"
          data-testid="msg-mark-read"
          className="vp-outline mb-2 text-vp-sm"
          onClick={() => void onAct(() => api.readOwnerMessages(unreadToOwner.map((m) => m.id)))}
        >
          {t('msg.markRead', { n: unreadToOwner.length })}
        </button>
      )}
      <ol className="space-y-2" data-testid="msg-list">
        {[...messages].reverse().map((m) => {
          const Icon = MODE_ICON[m.mode] ?? Inbox
          const toHolder = holder !== '' && ((holder === 'owner' && m.toKind === 'owner') || m.toId === holder)
          const sender = senderKey(m)
          return (
            <li
              key={m.id}
              data-testid="msg-row"
              data-id={m.id}
              data-status={m.status}
              className="rounded-vp border border-hairline bg-surface px-3 py-2"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-vp-sm text-ink-2">
                <span className="truncate font-medium text-ink">{partyName(m.fromKind, m.fromLabel)}</span>
                <ArrowRight size={12} aria-hidden="true" className="shrink-0 text-ink-3" />
                <span className="truncate">{partyName(m.toKind, m.toLabel)}</span>
                <span className="inline-flex shrink-0 items-center gap-1 text-ink-3" title={modeWord(m.mode)}>
                  <Icon size={12} aria-hidden="true" />
                  <span className="sr-only">{modeWord(m.mode)}</span>
                </span>
                <span
                  data-testid="msg-status"
                  className={`ml-auto inline-flex shrink-0 items-center gap-1 ${
                    m.status === 'refused' || m.status === 'rejected' ? 'text-state-crashed' : m.status === 'queued' ? 'text-state-waiting' : 'text-ink-3'
                  }`}
                >
                  <span aria-hidden="true">{STATUS_GLYPH[m.status] ?? ''}</span>
                  {statusWord(m.status)}
                </span>
                <span className="tabular shrink-0 text-ink-3" title={exactTime(m.createdAt)}>
                  {shortAgo(m.createdAt, now)}
                </span>
              </div>
              {m.text && <p className="mt-1 text-vp-base break-words whitespace-pre-wrap text-ink">{safeBody(m.text)}</p>}
              {m.fileName && (
                <p className="mt-1 flex min-w-0 items-center gap-1 text-vp-sm text-ink-2">
                  <File size={12} aria-hidden="true" className="shrink-0" />
                  <span className="truncate" title={m.file ? safeText(m.file) : undefined}>
                    {safeText(m.fileName)}
                  </span>
                </p>
              )}
              {m.why && (
                <p data-testid="msg-why" className="mt-1 text-vp-sm text-ink-3">
                  {whyWord(m.why)}
                </p>
              )}
              {toHolder && (m.status === 'delivered' || m.status === 'read' || m.status === 'queued' || sender) && (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {holder === 'owner' && m.fromKind === 'session' && (
                    <button type="button" data-testid="msg-reply" className="vp-outline text-vp-sm" onClick={() => onReply(m.fromId)}>
                      {t('msg.reply')}
                    </button>
                  )}
                  {(m.status === 'delivered' || m.status === 'read' || m.status === 'queued') && (
                    <button type="button" data-testid="msg-reject" className="vp-outline text-vp-sm" onClick={() => void onAct(() => api.rejectMessage(m.id))}>
                      {t('msg.reject')}
                    </button>
                  )}
                  {sender &&
                    (blocked.has(sender) ? (
                      <button
                        type="button"
                        data-testid="msg-unblock-row"
                        className="vp-outline text-vp-sm"
                        onClick={() => void onAct(() => api.setMessageBlock(holder, sender, false))}
                      >
                        <span aria-hidden="true">⊘ </span>
                        {t('msg.unblock')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        data-testid="msg-block"
                        title={t('msg.blockFor', { name: holderName || t('msg.untitled') })}
                        className="vp-outline vp-device-danger text-vp-sm"
                        onClick={() => void onAct(() => api.setMessageBlock(holder, sender, true))}
                      >
                        {t('msg.block')}
                      </button>
                    ))}
                </div>
              )}
            </li>
          )
        })}
      </ol>
    </section>
  )
}

/**
 * Who this session has been introduced to, and a way to introduce it to one
 * more: the other session is given this one's contact. Across projects it is
 * the narrow way, two sessions and not two projects.
 */
function Introductions({
  graph,
  session,
  projectName,
  onAct,
}: {
  graph: MessageGraph
  session: string
  projectName: (id: string) => string
  onAct: (fn: () => Promise<unknown>) => Promise<void>
}) {
  const [to, setTo] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const intros = graph.intros.filter((i) => i.a === session || i.b === session).map((i) => (i.a === session ? i.b : i.a))
  const others = graph.sessions.filter((o) => o.id !== session && !intros.includes(o.id))
  const label = (id: string) => {
    const o = graph.sessions.find((x) => x.id === id)
    return o ? `${safeText(o.title) || t('msg.untitled')} · ${safeText(projectName(o.projectId))}` : id
  }
  const introduce = async () => {
    if (!to) return
    setBusy(true)
    await onAct(() => api.introduceSessions(session, to, true, note.trim()))
    setBusy(false)
    setTo('')
    setNote('')
  }
  return (
    <Rule label={t('msg.intros')}>
      {intros.length > 0 && (
        <ul className="mb-2 space-y-1" data-testid="msg-intros">
          {intros.map((id) => (
            <li key={id} className="flex min-w-0 items-center gap-2 text-vp-base">
              <span aria-hidden="true">↔</span>
              <span className="min-w-0 flex-1 truncate">{label(id)}</span>
              <button
                type="button"
                data-testid="msg-intro-remove"
                className="vp-outline text-vp-sm"
                onClick={() => void onAct(() => api.introduceSessions(session, id, false))}
              >
                {t('msg.intro.remove')}
              </button>
            </li>
          ))}
        </ul>
      )}
      {others.length > 0 && (
        <form
          className="space-y-1.5"
          data-testid="msg-intro"
          onSubmit={(e) => {
            e.preventDefault()
            void introduce()
          }}
        >
          <label className="flex min-w-0 items-center gap-2 text-vp-sm text-ink-2">
            <span className="shrink-0">{t('msg.intro.pick')}</span>
            <select
              data-testid="msg-intro-to"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              className="min-w-0 flex-1 rounded-vp border border-hairline bg-surface px-2 py-1 text-vp-base text-ink"
            >
              <option value="">{t('msg.intro.none')}</option>
              {others.map((o) => (
                <option key={o.id} value={o.id}>
                  {label(o.id)}
                </option>
              ))}
            </select>
          </label>
          <div className="flex min-w-0 items-center gap-2">
            <input
              data-testid="msg-intro-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={2000}
              aria-label={t('msg.intro.note')}
              placeholder={t('msg.intro.note')}
              className="min-w-0 flex-1 rounded-vp border border-hairline bg-surface px-2 py-1 text-vp-base text-ink outline-none focus:border-accent"
            />
            <button type="submit" data-testid="msg-intro-send" disabled={!to || busy} className="vp-outline shrink-0 text-vp-sm">
              {t('msg.intro.send')}
            </button>
          </div>
        </form>
      )}
      <p className="mt-1.5 text-vp-sm text-ink-3">{t('msg.intro.help')}</p>
    </Rule>
  )
}

/**
 * The pairs this session may type into without asking, because the owner
 * said yes for thirty minutes on a request's card. Listed so a yes is
 * never invisible, and taken back here.
 */
function TypingGrants({ graph, session, onAct }: { graph: MessageGraph; session: string; onAct: (fn: () => Promise<unknown>) => Promise<void> }) {
  const [grants, setGrants] = useState<InputGrant[]>([])
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let live = true
    api
      .listInputRequests()
      .then((l) => live && setGrants(l.grants.filter((g) => g.from === session)))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [graph, session, tick])
  if (grants.length === 0) return null
  return (
    <Rule label={t('inp.grants')}>
      <ul className="space-y-1" data-testid="input-grants">
        {grants.map((g) => (
          <li key={g.to} className="flex min-w-0 items-center gap-2 text-vp-base">
            <span aria-hidden="true">⌨</span>
            <span className="min-w-0 flex-1 truncate">
              {t('inp.grantUntil', {
                to: safeText(g.toTitle) || t('msg.untitled'),
                time: new Date(g.until * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
              })}
            </span>
            <button
              type="button"
              data-testid="input-grant-revoke"
              className="vp-outline text-vp-sm"
              onClick={() =>
                void onAct(async () => {
                  await api.revokeInputGrant(g.from, g.to)
                  setTick((n) => n + 1)
                })
              }
            >
              {t('inp.revoke')}
            </button>
          </li>
        ))}
      </ul>
    </Rule>
  )
}

function Compose({ to, onSent }: { to: { id: string; name: string }; onSent: () => void }) {
  const [text, setText] = useState('')
  const [mode, setMode] = useState<MessageMode>('inbox')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const send = async () => {
    if (!text.trim()) return
    setBusy(true)
    setError('')
    try {
      await api.sendMessage(to.id, text, mode)
      setText('')
      onSent()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form
      data-testid="msg-compose"
      className="space-y-2 border-t border-hairline pt-3"
      onSubmit={(e) => {
        e.preventDefault()
        void send()
      }}
    >
      <textarea
        data-testid="msg-compose-text"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (isEnter(e) && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            void send()
          }
        }}
        rows={3}
        maxLength={8000}
        placeholder={t('msg.compose', { name: safeText(to.name) || t('msg.untitled') })}
        className="w-full resize-y rounded-vp border border-hairline bg-surface px-2.5 py-1.5 text-vp-base text-ink outline-none focus:border-accent"
      />
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          testid="msg-compose-mode"
          value={mode}
          options={[
            ['inbox', t('msg.mode.inbox')],
            ['context', t('msg.mode.context')],
          ]}
          onChange={(v) => setMode(v as MessageMode)}
        />
        <button type="submit" data-testid="msg-send" disabled={busy || !text.trim()} className="vp-primary ml-auto inline-flex h-8 items-center gap-1.5 px-3 text-vp-base">
          {busy ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Send size={13} aria-hidden="true" />}
          {t('msg.send')}
        </button>
      </div>
      {mode === 'context' && <p className="text-vp-sm text-ink-3">{t('msg.compose.contextHelp')}</p>}
      {error && (
        <p role="status" className="text-vp-sm text-state-crashed">
          {safeText(error)}
        </p>
      )}
    </form>
  )
}
