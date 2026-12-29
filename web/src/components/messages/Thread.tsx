import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Ban,
  Check,
  CheckCheck,
  Clock,
  CornerDownLeft,
  File,
  Inbox,
  Loader2,
  Send,
  SquareTerminal,
  Undo2,
  UserPlus,
  X,
} from 'lucide-react'

import { copyText } from '../../clipboard'
import { t, type Key } from '../../i18n'
import { api, CodedError, errorText } from '../../protocol/api'
import type { Message, MessageHears, MessageMode } from '../../protocol/wire'
import { isEnter } from '../enter'
import { Menu, type MenuItem } from '../Menu'
import { exactTime, shortAgo } from '../settings/resources/time'
import { safeBody, safeText } from '../text'
import { showToast } from '../toasts'
import { answered, canNudge, fromKey, stageOf, toKey, type PartyKey, type Stage } from './model'
import { whyWord } from './words'

/** A glyph per stage, so a status reads without its colour (red line 4). */
const STAGE_ICON: Record<Stage, typeof Check> = {
  queued: Clock,
  inbox: Inbox,
  told: Check,
  unread: Inbox,
  read: CheckCheck,
  typed: SquareTerminal,
  answered: CornerDownLeft,
  refused: Ban,
  rejected: X,
}

const STAGE_TONE: Record<Stage, string> = {
  queued: 'text-ink-3',
  inbox: 'text-warn-ink',
  told: 'text-ink-2',
  unread: 'text-ink-2',
  read: 'text-done-ink',
  typed: 'text-done-ink',
  answered: 'text-done-ink',
  refused: 'text-danger-ink',
  rejected: 'text-danger-ink',
}

/** Half-written messages, per recipient, for as long as the page is open. */
const drafts = new Map<PartyKey, string>()

/** What putting it in the inbox does, by whether the recipient hears. */
const INBOX_HELP: Record<MessageHears, Key> = {
  told: 'msg.how.inboxHelp',
  shared: 'msg.how.inboxHelpUnheard',
  silent: 'msg.how.inboxHelpUnheard',
  idle: 'msg.how.inboxHelpIdle',
  never: 'msg.how.inboxHelpDeaf',
}

export interface ThreadParty {
  key: PartyKey
  name: string
}

/**
 * One party's messages, oldest at the top, and a box to write in.
 *
 * Yours on the right, everybody else's on the left with their name over
 * them: the person reading is the one fixed point, so the side a bubble is
 * on never has to be worked out. Under each one, where it is now -- in the
 * inbox and not told, told and how, read, answered, refused and why -- and
 * the one thing that may be done about it from here.
 */
export function Thread({
  messages,
  nameOf,
  hearsOf,
  showRoute,
  writeTo,
  composeNote,
  canPrompt,
  onChanged,
  onBlock,
}: {
  messages: Message[] | null
  nameOf: (key: PartyKey) => string
  hearsOf: (key: PartyKey) => MessageHears | undefined
  /** Name both ends over a bubble: a view with more than one conversation. */
  showRoute: boolean
  /** Who the box writes to, or null for no box. */
  writeTo: ThreadParty | null
  /** What the box says under it about who it is writing to. */
  composeNote?: React.ReactNode
  /** Whether typing into its prompt is offered. */
  canPrompt: boolean
  onChanged: () => void
  onBlock: (sender: PartyKey, holder: PartyKey) => void
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const stuck = useRef(true)
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  useEffect(() => {
    const id = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000)
    return () => window.clearInterval(id)
  }, [])

  // At the bottom when it opens and when something arrives, unless the
  // person has scrolled up to read: pulling the page out from under a
  // reader is the thing a chat must not do.
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stuck.current) el.scrollTop = el.scrollHeight
  }, [messages])

  const replied = messages ? answered(messages) : new Set<string>()
  const introsShown = new Set<string>()
  // One "point it out" per recipient, on its newest unread message: the
  // line typed names how to read the inbox, which reads all of them, so a
  // button under every message would be the same button many times.
  const nudgeOn = new Set<string>()
  if (messages) {
    const seen = new Set<string>()
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      const to = toKey(m)
      if (m.introOf || seen.has(to) || !canNudge(m, hearsOf(to), now)) continue
      seen.add(to)
      nudgeOn.add(m.id)
    }
  }
  const act = (fn: () => Promise<unknown>, ok?: Parameters<typeof showToast>[0]) =>
    fn()
      .then(() => {
        if (ok) showToast(ok)
        onChanged()
      })
      .catch((e: unknown) => {
        if (e instanceof CodedError && e.code === 'busy') showToast({ kind: 'info', key: 'msg.nudgeBusy' })
        else showToast({ kind: 'error', key: 'collab.failed', detail: errorText(e) })
      })

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scroller}
        data-testid="msg-thread"
        onScroll={(e) => {
          const el = e.currentTarget
          stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
        }}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-4"
      >
        {messages === null ? (
          <div className="flex justify-center py-10 text-ink-3" aria-busy="true">
            <Loader2 size={16} className="animate-spin" />
          </div>
        ) : messages.length === 0 ? (
          <p data-testid="msg-thread-empty" className="py-10 text-center text-vp-base text-ink-3">
            {writeTo ? t('msg.threadEmpty') : t('msg.threadEmptyYou')}
          </p>
        ) : (
          <ol className="mx-auto flex max-w-3xl flex-col gap-3">
            {messages.map((m, i) => {
              const prev = messages[i - 1]
              const from = fromKey(m)
              const to = toKey(m)
              const mine = from === 'owner'
              // The name once per run of messages from the same sender.
              const head = showRoute || !prev || fromKey(prev) !== from || toKey(prev) !== to
              const stage = stageOf(m, replied)
              const withdrawn = mine && m.status === 'rejected'
              const items: MenuItem[] = []
              // The words as they were sent: a copy is for pasting, not for reading here.
              const copy = () => void copyText(m.text)
              if (m.text) items.push({ label: t('msg.copy'), onSelect: copy })
              if ((m.status === 'delivered' || m.status === 'queued') && !mine)
                items.push({ label: t('msg.reject'), icon: Undo2, testid: 'msg-reject', onSelect: () => void act(() => api.rejectMessage(m.id)) })
              // Yours, not yet typed in: taken back before it is.
              if (m.status === 'queued' && mine)
                items.push({ label: t('msg.withdraw'), icon: Undo2, testid: 'msg-withdraw', onSelect: () => void act(() => api.rejectMessage(m.id)) })
              if (from.startsWith('s:'))
                items.push({
                  label: t('msg.blockSender', { name: nameOf(from) }),
                  icon: Ban,
                  destructive: true,
                  testid: 'msg-block',
                  onSelect: () => onBlock(from, to),
                })
              const nudge = nudgeOn.has(m.id)
              if (m.introOf) {
                // An introduction is two messages, one to each side; where
                // both are in view (yours) it is said once.
                const pair = [m.toId, m.introOf].sort().join('|')
                if (introsShown.has(pair)) return null
                introsShown.add(pair)
                return <IntroRow key={m.id} m={m} stage={stage} to={nameOf(to)} other={nameOf(`s:${m.introOf}`)} now={now} />
              }
              return (
                <li
                  key={m.id}
                  data-testid="msg-item"
                  data-id={m.id}
                  data-stage={stage}
                  className={`group flex flex-col ${mine ? 'items-end' : 'items-start'}`}
                >
                  {head && (
                    <span className="mb-1 flex max-w-full items-center gap-1 px-1 text-vp-xs text-ink-3">
                      <span className="truncate font-medium text-ink-2">{nameOf(from)}</span>
                      {(showRoute || mine) && (
                        <>
                          <span aria-hidden="true">→</span>
                          <span className="truncate">{nameOf(to)}</span>
                        </>
                      )}
                    </span>
                  )}
                  <div className={`flex max-w-[min(36rem,92%)] items-end gap-1 ${mine ? 'flex-row-reverse' : ''}`}>
                    <div
                      className={`min-w-0 rounded-vp-lg border px-3 py-2 text-vp-base leading-relaxed ${
                        m.status === 'refused' || m.status === 'rejected'
                          ? 'border-dashed border-hairline-strong bg-transparent text-ink-2'
                          : mine
                            ? 'border-transparent bg-accent text-accent-ink'
                            : 'border-hairline bg-surface text-ink'
                      }`}
                    >
                      {m.mode === 'context' && m.status !== 'refused' && (
                        <span className={`mb-0.5 flex items-center gap-1 text-vp-xs ${mine ? 'opacity-80' : 'text-ink-3'}`}>
                          <SquareTerminal size={11} aria-hidden="true" />
                          {t('msg.how.prompt')}
                        </span>
                      )}
                      {m.fileName && (
                        <span className="mb-1 flex items-center gap-1.5 font-mono text-vp-sm">
                          <File size={13} aria-hidden="true" />
                          <span className="truncate">{safeText(m.fileName)}</span>
                        </span>
                      )}
                      {m.text ? (
                        <p className="break-words whitespace-pre-wrap">{safeBody(m.text)}</p>
                      ) : (
                        m.status === 'refused' && <p className="text-vp-sm italic">{whyWord(m.why)}</p>
                      )}
                    </div>
                    {items.length > 0 && (
                      <div className="shrink-0 text-ink-3">
                        <Menu items={items} label={t('msg.more')} testid="msg-item-menu" />
                      </div>
                    )}
                  </div>
                  <span
                    data-testid="msg-stage"
                    className={`mt-1 flex max-w-full flex-wrap items-center gap-x-1.5 gap-y-1 px-1 text-vp-xs ${mine ? 'justify-end' : ''}`}
                  >
                    <span className="tabular text-ink-3" title={exactTime(m.createdAt)}>
                      {shortAgo(m.createdAt, now)}
                    </span>
                    {withdrawn ? (
                      <span className="inline-flex items-center gap-1 text-ink-3">
                        <Undo2 size={12} aria-hidden="true" />
                        {t('msg.stage.withdrawn')}
                      </span>
                    ) : (
                      <StageLine m={m} stage={stage} />
                    )}
                    {nudge && (
                      <button
                        type="button"
                        data-testid="msg-nudge"
                        title={t('msg.nudgeHint')}
                        onClick={() => void act(() => api.nudgeMessage(m.id), { kind: 'success', key: 'msg.nudged' })}
                        className="vp-outline inline-flex h-6 items-center gap-1 px-2 text-vp-xs"
                      >
                        <SquareTerminal size={11} aria-hidden="true" />
                        {t('msg.nudge')}
                      </button>
                    )}
                  </span>
                </li>
              )
            })}
          </ol>
        )}
      </div>
      {writeTo && (
        <Composer
          key={writeTo.key}
          to={writeTo}
          note={composeNote}
          canPrompt={canPrompt}
          hears={hearsOf(writeTo.key)}
          onSent={() => {
            // What you just sent is what you want to see.
            stuck.current = true
            onChanged()
          }}
        />
      )}
    </div>
  )
}

/**
 * One of an introduction's two messages, said as what happened: the agent
 * is given a sentence written for it, with ids and a command, and that is
 * not what the person who made the introduction needs to read again.
 */
function IntroRow({ m, stage, to, other, now }: { m: Message; stage: Stage; to: string; other: string; now: number }) {
  const [open, setOpen] = useState(false)
  return (
    <li data-testid="msg-item" data-id={m.id} data-stage={stage} data-intro className="flex flex-col items-center gap-1 py-1 text-center">
      <span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-hairline bg-surface px-3 py-1 text-vp-sm text-ink-2">
        <UserPlus size={13} aria-hidden="true" className="shrink-0 text-ink-3" />
        <span className="min-w-0">{t('msg.introRow', { to, other })}</span>
      </span>
      {m.introNote && <span className="max-w-[min(32rem,92%)] text-vp-sm break-words whitespace-pre-wrap text-ink-2">“{safeBody(m.introNote)}”</span>}
      <span className="flex flex-wrap items-center justify-center gap-x-1.5 text-vp-xs">
        <span className="tabular text-ink-3" title={exactTime(m.createdAt)}>
          {shortAgo(m.createdAt, now)}
        </span>
        <StageLine m={m} stage={stage} />
        {m.text && (
          <button type="button" data-testid="msg-intro-text" aria-expanded={open} onClick={() => setOpen(!open)} className="text-ink-3 underline-offset-2 hover:text-ink hover:underline">
            {t(open ? 'msg.introHide' : 'msg.introShow')}
          </button>
        )}
      </span>
      {open && (
        <p className="max-w-[min(36rem,92%)] rounded-vp border border-dashed border-hairline-strong px-3 py-2 text-left font-mono text-vp-xs break-words whitespace-pre-wrap text-ink-2">
          {safeBody(m.text)}
        </p>
      )}
    </li>
  )
}

function StageLine({ m, stage }: { m: Message; stage: Stage }) {
  const Icon = STAGE_ICON[stage]
  let words = t(`msg.stage.${stage}`)
  if (stage === 'told' && m.toldHow) words += ` · ${t(`msg.told.${m.toldHow}`)}`
  // "Waiting for its turn to end" is the queued stage's own words.
  if ((stage === 'refused' || stage === 'queued') && m.why && m.text && m.why !== 'until-done') words += ` · ${whyWord(m.why)}`
  if (stage === 'inbox' && m.why) words += ` · ${whyWord(m.why)}`
  return (
    <span className={`inline-flex min-w-0 items-center gap-1 ${STAGE_TONE[stage]}`}>
      <Icon size={12} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0">{words}</span>
    </span>
  )
}

/**
 * The box at the bottom. Enter sends on a keyboard, as every chat does;
 * on a phone Enter is a new line and the button sends, because a phone's
 * Enter is where the line break is.
 */
function Composer({
  to,
  note,
  canPrompt,
  hears,
  onSent,
}: {
  to: ThreadParty
  note?: React.ReactNode
  canPrompt: boolean
  hears: MessageHears | undefined
  onSent: () => void
}) {
  const [text, setTextState] = useState(() => drafts.get(to.key) ?? '')
  const setText = (v: string) => {
    setTextState(v)
    if (v) drafts.set(to.key, v)
    else drafts.delete(to.key)
  }
  // The person writing to an agent is its user talking: typed in as a
  // prompt by default, the way they would type it themselves. A pane at a
  // shell takes nothing typed, and the server answers that at once, with
  // the reason, rather than queueing it (whyAtShell).
  const [mode, setMode] = useState<MessageMode>('context')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const box = useRef<HTMLTextAreaElement>(null)
  const touch = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches
  const how: MessageMode = canPrompt ? mode : 'inbox'

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`
  }, [text])

  // The component is keyed by recipient, so an answer that comes back
  // after the person moved on lands nowhere but the draft it was for.
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const send = () => {
    const body = text.trim()
    if (!body || busy || !to.key.startsWith('s:')) return
    const key = to.key
    setBusy(true)
    setError('')
    api
      .sendMessage(key.slice(2), body, how)
      .then(() => {
        if (drafts.get(key)?.trim() === body) drafts.delete(key)
        if (!alive.current) return
        setText('')
        onSent()
      })
      .catch((e: unknown) => {
        if (alive.current) setError(errorText(e))
      })
      .finally(() => {
        if (!alive.current) return
        setBusy(false)
        box.current?.focus()
      })
  }

  return (
    <div data-testid="msg-compose" className="border-t border-hairline bg-surface px-4 pt-3 pb-3">
      <div className="mx-auto max-w-3xl">
        {canPrompt && (
          <div role="radiogroup" aria-label={t('msg.inputTitle')} className="mb-2 flex flex-wrap items-center gap-1.5">
            {(['context', 'inbox'] as const).map((v) => {
              const Icon = v === 'inbox' ? Inbox : SquareTerminal
              return (
                <button
                  key={v}
                  type="button"
                  role="radio"
                  aria-checked={how === v}
                  data-testid={`msg-how-${v}`}
                  onClick={() => setMode(v)}
                  className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-vp-sm transition-colors duration-100 ease-vp ${
                    how === v ? 'border-accent bg-accent/10 text-ink' : 'border-hairline text-ink-2 hover:text-ink'
                  }`}
                >
                  {how === v ? <Check size={13} aria-hidden="true" /> : <Icon size={13} aria-hidden="true" />}
                  {t(v === 'inbox' ? 'msg.how.inbox' : 'msg.how.prompt')}
                </button>
              )
            })}
          </div>
        )}
        <div className="vp-compose-pill flex items-end gap-2 rounded-vp border border-hairline-strong bg-bg px-2.5 py-1.5">
          <textarea
            ref={box}
            data-testid="msg-compose-text"
            rows={1}
            value={text}
            maxLength={8000}
            placeholder={t('msg.writeTo', { name: to.name })}
            aria-label={t('msg.writeTo', { name: to.name })}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (!touch && isEnter(e) && !e.shiftKey) {
                e.preventDefault()
                send()
              }
            }}
            className="vp-compose-field max-h-[200px] min-h-[1.75rem] w-full resize-none bg-transparent py-1 text-vp-base text-ink outline-none placeholder:text-ink-3"
          />
          <button
            type="button"
            data-testid="msg-compose-send"
            disabled={busy || text.trim() === ''}
            onClick={send}
            aria-label={t('msg.send')}
            title={t('msg.send')}
            className="vp-primary inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full p-0 disabled:opacity-40"
          >
            {busy ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} aria-hidden="true" />}
          </button>
        </div>
        <p data-testid="msg-compose-help" className="mt-1.5 px-0.5 text-vp-xs leading-relaxed text-ink-3">
          {how === 'context' ? t('msg.how.promptHelp') : t(INBOX_HELP[hears ?? 'never'])}
          <span className="block">{touch ? t('msg.composeHintTouch') : t('msg.composeHint')}</span>
        </p>
        {note}
        {error && (
          <p role="alert" className="mt-1 text-vp-sm text-danger-ink">
            {error}
          </p>
        )}
      </div>
    </div>
  )
}

