import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Bot, ChevronDown, FileCode2, Radio, TerminalSquare, X } from 'lucide-react'

import { api } from '../../protocol/api'
import type { AgentItem, AgentView, AgentsStatus } from '../../protocol/wire'
import { t, useLang } from '../../i18n'
import { confirmThen } from '../ask'
import { safeBody, safeText } from '../text'
import { useDialogFocus } from '../useDialogFocus'
import { Chip, IconTile } from '../pages/bits'
import { StateGlyph, needsYou, stateWord, tilde, words } from './state'

/**
 * Everything the panel writes into every coding agent, as one list
 * (internal/agentkit, docs/agents.md).
 *
 * Built like the sharing page: a heading with what the page is, a strip of
 * the two paths every entry is measured against, then one card per agent.
 * Agents found on this machine come first; the rest fold under one line, so
 * a machine with two agents reads as two cards and not nine.
 *
 * Every write goes through one review: the exact text and the files it
 * changes, before anything touches them. Turning something off asks once
 * and says that only the panel's part comes out.
 */
export function Agents() {
  useLang()
  const [status, setStatus] = useState<AgentsStatus | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [review, setReview] = useState<{ agent: AgentView; item: AgentItem } | null>(null)
  const [othersOpen, setOthersOpen] = useState(false)

  const load = useCallback(async () => {
    try {
      setStatus(await api.agents())
      setError('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])
  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0)
    return () => window.clearTimeout(first)
  }, [load])

  const apply = async (agent: AgentView, item: AgentItem, on: boolean) => {
    const key = `${agent.id}/${item.kind}`
    setBusy(key)
    setError('')
    try {
      const next = await api.setAgentItem(agent.id, item.kind, on)
      setStatus((cur) => (cur ? { ...cur, agents: cur.agents.map((a) => (a.id === next.id ? next : a)) } : cur))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      void load()
    } finally {
      setBusy('')
    }
  }

  const turnOff = (agent: AgentView, item: AgentItem) =>
    void confirmThen(
      {
        title: t('agents.offTitle', { what: words(item).title, agent: agent.name }),
        body: t('agents.offBody'),
        confirm: t('agents.off'),
        cancel: t('agents.cancel'),
        destructive: true,
      },
      () => apply(agent, item, false),
    )

  const here = status?.agents.filter((a) => a.detected || a.items.some((i) => i.state !== 'off' && i.state !== 'follows')) ?? []
  const others = status?.agents.filter((a) => !here.includes(a)) ?? []

  return (
    <div data-testid="agents" className="@container">
      <header className="mb-4 min-w-0 max-w-2xl">
        <h1 className="text-vp-xl font-semibold tracking-tight text-ink">{t('agents.title')}</h1>
        <p className="mt-1 text-vp-base leading-relaxed text-ink-2">{t('agents.why')}</p>
      </header>

      {status && (
        <div className="mb-4 divide-y divide-hairline rounded-vp border border-hairline bg-surface px-3">
          <PathLine icon={FileCode2} label={t('agents.script')} path={tilde(status.script, status.home)} testid="agents-script" />
          <PathLine icon={TerminalSquare} label={t('agents.binary')} path={tilde(status.binary, status.home)} testid="agents-binary" />
        </div>
      )}

      {error && (
        <p data-testid="agents-error" role="alert" className="mb-3 text-vp-base text-warn-ink">
          {safeText(error)}
        </p>
      )}

      {!status && !error && <div className="h-40" aria-busy="true" />}

      {status && (
        <div className="grid grid-cols-1 gap-3 @4xl:grid-cols-2">
          {here.map((a) => (
            <AgentCard
              key={a.id}
              agent={a}
              home={status.home}
              busy={busy}
              onOn={(item) => setReview({ agent: a, item })}
              onOff={(item) => turnOff(a, item)}
              onView={(item) => setReview({ agent: a, item })}
            />
          ))}
        </div>
      )}

      {others.length > 0 && (
        <div className="mt-4">
          <button
            type="button"
            data-testid="agents-others"
            aria-expanded={othersOpen}
            onClick={() => setOthersOpen((o) => !o)}
            className="vp-control gap-1.5 px-2 text-vp-sm"
          >
            <ChevronDown size={13} className={`shrink-0 transition-transform duration-150 ease-vp ${othersOpen ? '' : '-rotate-90'}`} />
            {t('agents.others', { n: others.length })}
          </button>
          {othersOpen && status && (
            <div className="mt-3 grid grid-cols-1 gap-3 @4xl:grid-cols-2">
              {others.map((a) => (
                <AgentCard
                  key={a.id}
                  agent={a}
                  home={status.home}
                  busy={busy}
                  onOn={(item) => setReview({ agent: a, item })}
                  onOff={(item) => turnOff(a, item)}
                  onView={(item) => setReview({ agent: a, item })}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {review && status && (
        <ReviewDialog
          agent={review.agent}
          item={review.item}
          home={status.home}
          onClose={() => setReview(null)}
          onWrite={async () => {
            await apply(review.agent, review.item, true)
            setReview(null)
          }}
        />
      )}
    </div>
  )
}

function PathLine({ icon: Icon, label, path, testid }: { icon: typeof Bot; label: string; path: string; testid: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2 py-2 text-vp-sm">
      <Icon size={13} className="shrink-0 text-ink-3" />
      <span className="shrink-0 text-ink-2">{label}</span>
      <code data-testid={testid} title={path} className="min-w-0 truncate font-mono text-vp-xs text-ink">
        {path}
      </code>
    </div>
  )
}

/**
 * One agent: whether it is here, whether its hooks have actually reported,
 * and a row per thing the panel can write into it.
 */
function AgentCard({
  agent,
  home,
  busy,
  onOn,
  onOff,
  onView,
}: {
  agent: AgentView
  home: string
  busy: string
  onOn: (i: AgentItem) => void
  onOff: (i: AgentItem) => void
  onView: (i: AgentItem) => void
}) {
  const silent = agent.sessions - agent.reporting
  return (
    <section
      data-testid={`agent-${agent.id}`}
      data-detected={agent.detected}
      className="@container min-w-0 rounded-vp border border-hairline bg-surface"
    >
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-hairline px-3 py-2.5">
        <IconTile icon={Bot} size="sm" />
        <h2 className="min-w-0 truncate text-vp-md font-medium text-ink">{agent.name}</h2>
        {!agent.detected && <Chip>{t('agents.missing')}</Chip>}
        <span
          data-testid={`agent-${agent.id}-proof`}
          data-sessions={agent.sessions}
          data-reporting={agent.reporting}
          className="ml-auto flex min-w-0 items-center gap-1 text-vp-xs text-ink-2"
        >
          {agent.sessions > 0 && (
            <>
              <Radio size={12} className={`shrink-0 ${silent > 0 ? 'text-warn-ink' : 'text-accent'}`} aria-hidden="true" />
              <span className="tabular truncate">
                {silent > 0
                  ? t('agents.silent', { n: agent.sessions, m: silent })
                  : t('agents.sessions', { n: agent.sessions })}
              </span>
            </>
          )}
        </span>
      </header>
      <ul className="divide-y divide-hairline">
        {agent.items.map((item) => (
          <ItemRow
            key={item.kind}
            agent={agent}
            item={item}
            home={home}
            busy={busy === `${agent.id}/${item.kind}`}
            onOn={() => onOn(item)}
            onOff={() => onOff(item)}
            onView={() => onView(item)}
          />
        ))}
      </ul>
    </section>
  )
}

function ItemRow({
  agent,
  item,
  home,
  busy,
  onOn,
  onOff,
  onView,
}: {
  agent: AgentView
  item: AgentItem
  home: string
  busy: boolean
  onOn: () => void
  onOff: () => void
  onView: () => void
}) {
  const w = words(item)
  const on = item.state === 'on' || item.state === 'blocked'
  const testid = `agent-${agent.id}-${item.kind}`
  return (
    <li data-testid={testid} data-state={item.state} className="flex flex-col gap-2 px-3 py-2.5 @md:flex-row @md:items-start @md:gap-3">
      <div className="flex min-w-0 flex-1 gap-2">
        <span className="mt-0.5">
          <StateGlyph state={item.state} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="text-vp-base font-medium text-ink">{w.title}</span>
            <span
              data-testid={`${testid}-state`}
              className={`text-vp-xs ${needsYou(item.state) ? 'text-warn-ink' : 'text-ink-3'}`}
            >
              {stateWord(item.state)}
            </span>
          </p>
          <p className="mt-0.5 text-vp-sm leading-relaxed text-ink-2">{w.what}</p>
          {w.cost && <p className="mt-0.5 text-vp-sm leading-relaxed text-ink-2">{w.cost}</p>}
          {(w.note || item.error) && (
            <p
              data-testid={`${testid}-note`}
              className={`mt-0.5 text-vp-xs ${needsYou(item.state) || item.error ? 'text-warn-ink' : 'text-ink-3'}`}
            >
              {safeText(item.error || w.note || '')}
            </p>
          )}
          {item.files.map((f) => (
            <code key={f} title={f} className="mt-1 block truncate font-mono text-vp-xs text-ink-3">
              {tilde(f, home)}
            </code>
          ))}
        </div>
      </div>
      {!item.switch && (
        <span className="shrink-0 pl-6 text-vp-xs text-ink-3 @md:pl-0 @md:pt-0.5">{t('agents.followsState')}</span>
      )}
      {item.switch && (
        <div className="flex shrink-0 flex-wrap gap-1.5 pl-6 @md:pl-0">
          {item.state === 'off' && (
            <button type="button" data-testid={`${testid}-on`} disabled={busy} onClick={onOn} className="vp-primary text-vp-sm">
              {item.oneWay ? t('agents.apply') : t('agents.on')}
            </button>
          )}
          {item.state === 'stale' && (
            <button type="button" data-testid={`${testid}-on`} disabled={busy} onClick={onOn} className="vp-primary text-vp-sm">
              {t('agents.update')}
            </button>
          )}
          {on && (
            <button type="button" data-testid={`${testid}-view`} onClick={onView} className="vp-outline text-vp-sm">
              {t('agents.view')}
            </button>
          )}
          {(on || item.state === 'stale') && !item.oneWay && (
            <button type="button" data-testid={`${testid}-off`} disabled={busy} onClick={onOff} className="vp-outline text-vp-sm">
              {t('agents.off')}
            </button>
          )}
        </div>
      )}
    </li>
  )
}

/**
 * What a write would put where, before it does. The same dialog shows what
 * an entry that is already on wrote, with no write button.
 */
function ReviewDialog({
  agent,
  item,
  home,
  onClose,
  onWrite,
}: {
  agent: AgentView
  item: AgentItem
  home: string
  onClose: () => void
  onWrite: () => Promise<void>
}) {
  const ref = useRef<HTMLDivElement>(null)
  useDialogFocus(ref, onClose)
  const [preview, setPreview] = useState<{ text: string; files: string[] } | null>(null)
  const [error, setError] = useState('')
  const [writing, setWriting] = useState(false)
  useEffect(() => {
    let ignore = false
    api
      .agentPreview(agent.id, item.kind)
      .then((p) => {
        if (!ignore) setPreview(p)
      })
      .catch((e: unknown) => {
        if (!ignore) setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      ignore = true
    }
  }, [agent.id, item.kind])
  const w = words(item)
  const writes = item.state === 'off' || item.state === 'stale'
  const title = writes ? t('agents.review', { what: w.title, agent: agent.name }) : `${agent.name} · ${w.title}`

  return createPortal(
    <div
      className="vp-backdrop vp-scrim fixed inset-0 z-40 flex items-center justify-center p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={ref}
        data-vp-modal="agent-review"
        data-testid="agent-review"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="vp-panel-in flex max-h-full w-full max-w-2xl flex-col overflow-hidden rounded-vp-lg border border-hairline bg-surface shadow-xl"
      >
        <header className="flex items-center gap-2 border-b border-hairline px-4 py-2.5">
          <h2 className="min-w-0 flex-1 truncate text-vp-md font-medium text-ink">{title}</h2>
          <button type="button" onClick={onClose} aria-label={t('agents.cancel')} className="vp-control">
            <X size={14} />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          <p className="mb-2 text-vp-xs font-semibold tracking-wide text-ink-3 uppercase">{t('agents.reviewFiles')}</p>
          <ul className="mb-3">
            {(preview?.files ?? item.files).map((f) => (
              <li key={f}>
                <code data-testid="agent-review-file" title={f} className="block truncate font-mono text-vp-xs text-ink">
                  {tilde(f, home)}
                </code>
              </li>
            ))}
          </ul>
          {w.cost && <p className="mb-3 text-vp-sm text-warn-ink">{w.cost}</p>}
          {error && <p className="mb-3 text-vp-sm text-warn-ink">{error}</p>}
          <pre
            data-testid="agent-review-text"
            className="max-h-[50vh] overflow-auto rounded-md border border-hairline bg-bg p-2.5 font-mono text-vp-xs leading-relaxed whitespace-pre text-ink"
          >
            {preview ? safeBody(preview.text) : ' '}
          </pre>
        </div>
        {writes && (
          <footer className="flex flex-wrap items-center gap-2 border-t border-hairline px-4 py-2.5">
            <span className="min-w-0 flex-1 text-vp-xs text-ink-2">{t('agents.reviewBackup')}</span>
            <button type="button" onClick={onClose} className="vp-outline text-vp-sm">
              {t('agents.cancel')}
            </button>
            <button
              type="button"
              data-testid="agent-review-write"
              disabled={writing || !preview}
              onClick={() => {
                setWriting(true)
                void onWrite().finally(() => setWriting(false))
              }}
              className="vp-primary text-vp-sm"
            >
              {item.oneWay ? t('agents.apply') : t('agents.write')}
            </button>
          </footer>
        )}
      </div>
    </div>,
    document.body,
  )
}
