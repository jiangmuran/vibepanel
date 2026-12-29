import { useEffect, useState } from 'react'
import { Ban, FolderOpen, Inbox, Keyboard, Link2, Lock, SquareTerminal, User, UserPlus, Users } from 'lucide-react'

import { t } from '../../i18n'
import { api, errorText } from '../../protocol/api'
import type { InputGrant, MessageAccept, MessageGraph, MessageReach, SessionState } from '../../protocol/wire'
import { StateDot } from '../StateDot'
import { safeText } from '../text'
import { showToast } from '../toasts'
import { Hears } from './Hears'
import { introBlock, reachOf, type GraphProject, type GraphSession } from './model'
import { SessionPicker } from './SessionPicker'
import { agentName } from './words'

function failed(e: unknown) {
  showToast({ kind: 'error', key: 'collab.failed', detail: errorText(e) })
}

/** A titled block of the column. */
function Block({ title, children, testid }: { title: string; children: React.ReactNode; testid?: string }) {
  return (
    <section data-testid={testid} className="border-t border-hairline px-4 py-4 first:border-t-0">
      <h3 className="mb-2.5 text-vp-xs font-semibold tracking-wide text-ink-3 uppercase">{title}</h3>
      {children}
    </section>
  )
}

/**
 * Options that each need a sentence, as rows rather than a segmented
 * control: what "inbox and prompt" means is the whole decision, and a
 * segment has no room to say it.
 */
function Choice<V extends string>({
  name,
  value,
  options,
  onChange,
  testid,
}: {
  name: string
  value: V
  options: { value: V; icon: typeof Inbox; label: string; help: string; warn?: boolean }[]
  onChange: (v: V) => void
  testid: string
}) {
  return (
    <div role="radiogroup" aria-label={name} data-testid={testid} className="flex flex-col gap-1.5">
      {options.map((o) => {
        const on = o.value === value
        const Icon = o.icon
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            data-testid={`${testid}-${o.value}`}
            onClick={() => !on && onChange(o.value)}
            className={`flex w-full items-start gap-2.5 rounded-vp border px-3 py-2 text-left transition-colors duration-100 ease-vp ${
              on ? 'border-accent bg-accent/5' : 'border-hairline hover:border-hairline-strong'
            }`}
          >
            <span
              aria-hidden="true"
              className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${on ? 'border-accent' : 'border-hairline-strong'}`}
            >
              {on && <span className="h-2 w-2 rounded-full bg-accent" />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5 text-vp-base text-ink">
                <Icon size={13} aria-hidden="true" className="shrink-0 text-ink-3" />
                {o.label}
              </span>
              <span className={`mt-0.5 block text-vp-sm leading-relaxed ${on && o.warn ? 'text-warn-ink' : 'text-ink-3'}`}>{o.help}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}

function Row({ icon: Icon, children, action }: { icon: typeof Inbox; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <li className="flex min-h-9 items-center gap-2.5 text-vp-base text-ink-2">
      <Icon size={14} aria-hidden="true" className="shrink-0 text-ink-3" />
      <span className="min-w-0 flex-1 py-1 break-words">{children}</span>
      {action}
    </li>
  )
}

const small = 'vp-outline h-7 shrink-0 px-2.5 text-vp-xs'

/** One session's settings: whether it hears, how it takes messages, who reaches it. */
export function SessionDetails({ graph, s, onChanged }: { graph: MessageGraph; s: GraphSession; onChanged: () => void }) {
  const [picking, setPicking] = useState(false)
  const project = graph.projects.find((p) => p.id === s.projectId)
  const reach = reachOf(graph, s)
  const name = safeText(s.title) || t('msg.untitled')
  const nameOf = (id: string) => {
    const o = graph.sessions.find((x) => x.id === id)
    return o ? safeText(o.title) || t('msg.untitled') : t('msg.ended')
  }
  const blocks = graph.blocks.filter((b) => b.holder === s.id)
  const run = (fn: () => Promise<unknown>) => fn().then(onChanged).catch(failed)
  const why = (o: GraphSession) => {
    const b = introBlock(graph, s, o)
    return b === null ? null : t(`msg.intro.${b}`)
  }
  return (
    <div data-testid="msg-details" data-session={s.id} className="flex flex-col">
      <header className="flex items-start gap-2.5 px-4 pt-4 pb-3">
        <span className="mt-1.5">
          <StateDot state={s.state as SessionState} size={10} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-vp-md font-semibold text-ink">{name}</h2>
          <p className="truncate text-vp-sm text-ink-3">
            {safeText(project?.name ?? '')}
            {s.agent && ` · ${agentName(s.agent)}`}
          </p>
        </div>
      </header>
      <div className="px-4 pb-4">
        <Hears hears={s.hears} agent={s.agent} />
      </div>

      <Block title={t('msg.inputTitle')}>
        <Choice<MessageAccept>
          name={t('msg.inputTitle')}
          testid="msg-accept"
          value={s.accept}
          onChange={(v) => run(() => api.setSessionAccept(s.id, v))}
          options={[
            { value: 'inbox', icon: Inbox, label: t('msg.accept.inbox'), help: t(s.hears === 'never' ? 'msg.accept.inboxHelpDeaf' : 'msg.accept.inboxHelp') },
            { value: 'context', icon: SquareTerminal, label: t('msg.accept.context'), help: t('msg.accept.contextHelp'), warn: true },
            { value: 'closed', icon: Lock, label: t('msg.accept.closed'), help: t('msg.accept.closedHelp') },
          ]}
        />
        {s.accept === 'context' && s.stateSource !== 'hook' && <p className="mt-2 text-vp-sm text-warn-ink">{t('msg.accept.noHook')}</p>}
      </Block>

      <Block title={t('msg.who')} testid="msg-who">
        <ul className="flex flex-col">
          <Row icon={User}>{t('msg.who.you')}</Row>
          {project?.reach === 'closed' ? (
            <Row icon={Lock}>{t('msg.who.closedProject')}</Row>
          ) : (
            <>
              <Row icon={Users}>
                {reach.sameProject.length === 1 ? t('msg.who.sameProjectOne') : reach.sameProject.length > 0 ? t('msg.who.sameProject', { n: reach.sameProject.length }) : t('msg.who.sameProjectNone')}
              </Row>
              {reach.linkedProjects.map((p) => (
                <Row key={p.id} icon={Link2}>
                  {t('msg.who.linked', { name: safeText(p.name) })}
                </Row>
              ))}
            </>
          )}
          {reach.introduced.map((o) => (
            <Row
              key={o.id}
              icon={UserPlus}
              action={
                <button
                  type="button"
                  data-testid="msg-intro-remove"
                  onClick={() => run(() => api.introduceSessions(s.id, o.id, false))}
                  className={small}
                >
                  {t('msg.takeBack')}
                </button>
              }
            >
              <span data-testid="msg-introduced">{nameOf(o.id)}</span>
              <span className="text-ink-3"> · {safeText(graph.projects.find((p) => p.id === o.projectId)?.name ?? '')}</span>
              {graph.blocks.some((b) => (b.holder === s.id && b.blocked === o.id) || (b.holder === o.id && b.blocked === s.id)) && (
                <span data-testid="msg-intro-blocked" className="block text-vp-xs text-danger-ink">
                  <Ban size={11} aria-hidden="true" className="mr-1 inline" />
                  {t('msg.introBlocked')}
                </span>
              )}
            </Row>
          ))}
        </ul>
        <button type="button" data-testid="msg-introduce" onClick={() => setPicking(true)} className="vp-outline mt-2 inline-flex h-8 items-center gap-1.5 px-3 text-vp-sm">
          <UserPlus size={14} aria-hidden="true" />
          {t('msg.introduce')}
        </button>
      </Block>

      <Block title={t('msg.blockedHere')} testid="msg-blocks">
        <BlockList graph={graph} holder={s.id} blocks={blocks} onChanged={onChanged} />
      </Block>

      <TypingGrants graph={graph} session={s.id} />

      <Block title={t('msg.howAgents')}>
        <HowAgents />
      </Block>

      <SessionPicker
        open={picking}
        graph={graph}
        title={t('msg.introduceTitle', { name })}
        lead={t('msg.introduceLead')}
        firstProject={s.projectId}
        blockedWhy={why}
        noteLabel={t('msg.introduceNote')}
        confirm={t('msg.introduceGo')}
        onClose={() => setPicking(false)}
        onPick={async (o, note) => {
          // No toast: the introduction appears in the list above, where a
          // toast on a phone would cover its Take back.
          await api.introduceSessions(s.id, o.id, true, note)
          onChanged()
        }}
      />
    </div>
  )
}

function BlockList({
  graph,
  holder,
  blocks,
  onChanged,
}: {
  graph: MessageGraph
  holder: string
  blocks: MessageGraph['blocks']
  onChanged: () => void
}) {
  if (blocks.length === 0) return <p className="text-vp-sm text-ink-3">{t('msg.blockedNone')}</p>
  const label = (who: string) => {
    if (who.startsWith('p:')) {
      const p = graph.projects.find((x) => x.id === who.slice(2))
      return t('msg.projectTitle', { name: safeText(p?.name ?? '') })
    }
    const s = graph.sessions.find((x) => `s:${x.id}` === who)
    return s ? safeText(s.title) || t('msg.untitled') : t('msg.ended')
  }
  const apiWho = (who: string) => (who.startsWith('p:') ? `project:${who.slice(2)}` : who.slice(2))
  return (
    <ul className="flex flex-col">
      {blocks.map((b) => (
        <Row
          key={b.blocked}
          icon={Ban}
          action={
            <button
              type="button"
              data-testid="msg-unblock"
              onClick={() => api.setMessageBlock(holder, apiWho(b.blocked), false).then(onChanged).catch(failed)}
              className={small}
            >
              {t('msg.unblock')}
            </button>
          }
        >
          {label(b.blocked)}
        </Row>
      ))}
    </ul>
  )
}

/** What you have blocked. Your own messages need no settings beyond that. */
export function OwnerDetails({ graph, onChanged }: { graph: MessageGraph; onChanged: () => void }) {
  return (
    <div data-testid="msg-details" data-party="owner" className="flex flex-col">
      <header className="flex items-center gap-2.5 px-4 pt-4 pb-3">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent text-accent-ink">
          <User size={13} aria-hidden="true" />
        </span>
        <h2 className="text-vp-md font-semibold text-ink">{t('msg.you')}</h2>
      </header>
      <Block title={t('msg.blockedYou')} testid="msg-blocks">
        <BlockList graph={graph} holder="owner" blocks={graph.blocks.filter((b) => b.holder === 'owner')} onChanged={onChanged} />
      </Block>
      <Block title={t('msg.howAgents')}>
        <HowAgents />
      </Block>
    </div>
  )
}

/** A project's door: open within it or closed, and which projects it is linked with. */
export function ProjectDetails({ graph, p, onChanged }: { graph: MessageGraph; p: GraphProject; onChanged: () => void }) {
  const others = graph.projects.filter((o) => o.id !== p.id)
  const linked = new Set(graph.links.flatMap((l) => (l.a === p.id ? [l.b] : l.b === p.id ? [l.a] : [])))
  const count = graph.sessions.filter((s) => s.projectId === p.id).length
  const run = (fn: () => Promise<unknown>) => fn().then(onChanged).catch(failed)
  return (
    <div data-testid="msg-details" data-project={p.id} className="flex flex-col">
      <header className="flex items-start gap-2.5 px-4 pt-4 pb-3">
        <FolderOpen size={16} aria-hidden="true" className="mt-1 shrink-0 text-ink-3" />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-vp-md font-semibold text-ink">{safeText(p.name)}</h2>
          <p className="text-vp-sm text-ink-3">{t('msg.projectSessions', { n: count })}</p>
        </div>
      </header>
      <Block title={t('msg.reach.title')}>
        <Choice<MessageReach>
          name={t('msg.reach.title')}
          testid="msg-reach"
          value={p.reach}
          onChange={(v) => run(() => api.setProjectReach(p.id, v))}
          options={[
            { value: 'project', icon: Users, label: t('msg.reach.project'), help: t('msg.reach.projectHelp') },
            { value: 'closed', icon: Lock, label: t('msg.reach.closed'), help: t('msg.reach.closedHelp') },
          ]}
        />
      </Block>
      <Block title={t('msg.links')} testid="msg-links">
        <p className="mb-2 text-vp-sm leading-relaxed text-ink-3">{t('msg.linkLead')}</p>
        {others.length === 0 ? (
          <p className="text-vp-sm text-ink-3">{t('msg.projectsNone')}</p>
        ) : (
          <ul className="flex flex-col">
            {others.map((o) => {
              const on = linked.has(o.id)
              return (
                <Row
                  key={o.id}
                  icon={on ? Link2 : FolderOpen}
                  action={
                    <button
                      type="button"
                      data-testid="msg-link-toggle"
                      data-project={o.id}
                      aria-pressed={on}
                      onClick={() => run(() => api.setMessageLink(p.id, o.id, !on))}
                      className={small}
                    >
                      {on ? t('msg.unlink') : t('msg.link')}
                    </button>
                  }
                >
                  <span className={on ? 'text-ink' : ''}>{safeText(o.name)}</span>
                  {on && <span className="text-done-ink"> · {t('msg.linked')}</span>}
                </Row>
              )
            })}
          </ul>
        )}
      </Block>
    </div>
  )
}

/**
 * A project's sessions in the middle column, each with whether its agent
 * hears: the question to ask before introducing one or writing to it.
 */
export function ProjectOverview({ graph, projectId, onOpen }: { graph: MessageGraph; projectId: string; onOpen: (id: string) => void }) {
  const p = graph.projects.find((x) => x.id === projectId)
  const sessions = graph.sessions.filter((s) => s.projectId === projectId)
  return (
    <div data-testid="msg-project-overview" className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
      <div className="mx-auto max-w-3xl">
        <h2 className="mb-1 hidden text-vp-md font-semibold text-ink @6xl:block">{safeText(p?.name ?? '')}</h2>
        <p className="mb-4 text-vp-sm text-ink-3">{sessions.length === 1 ? t('msg.projectSessionsOne') : t('msg.projectSessions', { n: sessions.length })}</p>
        {sessions.length === 0 ? (
          <p className="text-vp-sm text-ink-3">{t('msg.noSessions')}</p>
        ) : (
          <ul className="divide-y divide-hairline overflow-hidden rounded-vp border border-hairline bg-surface">
            {sessions.map((s) => (
              <li key={s.id}>
                <button type="button" data-testid="msg-overview-row" data-session={s.id} onClick={() => onOpen(s.id)} className="vp-press flex w-full min-w-0 items-center gap-3 px-3 py-2.5 text-left hover:bg-surface-2">
                  <StateDot state={s.state as SessionState} size={9} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-vp-base text-ink">
                      {safeText(s.title) || t('msg.untitled')}
                      {s.agent && <span className="text-ink-3"> · {agentName(s.agent)}</span>}
                    </span>
                    <Hears hears={s.hears} agent={s.agent} compact />
                  </span>
                  {s.unread > 0 && <span className="shrink-0 text-vp-xs text-ink-3">{t('msg.sessionCardUnread', { n: s.unread })}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

/** The three commands, each on a line of its own and selectable. */
function HowAgents() {
  const rows: [string, string][] = [
    [t('msg.howPeers'), 'vibepanel me msg peers'],
    [t('msg.howSend'), 'vibepanel me msg send <id> "…"'],
    [t('msg.howInbox'), 'vibepanel me msg inbox'],
  ]
  return (
    <div className="flex flex-col gap-1.5">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1">
        {rows.map(([what, cmd]) => (
          <div key={cmd} className="contents">
            <dt className="text-vp-xs text-ink-3">{what}</dt>
            <dd className="min-w-0 font-mono text-vp-xs break-all text-ink-2 select-text">{cmd}</dd>
          </div>
        ))}
      </dl>
      <p className="text-vp-xs text-ink-3">{t('msg.howAgentsBody', { agents: 'Claude Code, Codex, agy, pi, omp' })}</p>
    </div>
  )
}

/**
 * The sessions this one may type into without asking, because the person
 * said yes for thirty minutes on a request's card. Listed so a yes is never
 * invisible, and taken back here.
 */
function TypingGrants({ graph, session }: { graph: MessageGraph; session: string }) {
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
    <Block title={t('inp.grants')} testid="input-grants">
      <ul className="flex flex-col">
        {grants.map((g) => (
          <Row
            key={g.to}
            icon={Keyboard}
            action={
              <button
                type="button"
                data-testid="input-grant-revoke"
                className={small}
                onClick={() =>
                  void api
                    .revokeInputGrant(g.from, g.to)
                    .then(() => setTick((n) => n + 1))
                    .catch(failed)
                }
              >
                {t('inp.revoke')}
              </button>
            }
          >
            {t('inp.grantUntil', {
              to: safeText(g.toTitle) || t('msg.untitled'),
              time: new Date(g.until * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            })}
          </Row>
        ))}
      </ul>
    </Block>
  )
}
