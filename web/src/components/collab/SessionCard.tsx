import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, ChevronRight, Eye, Hand, Keyboard, Lock, MessagesSquare, ScreenShare, UserPlus, X } from 'lucide-react'

import { t, useLang } from '../../i18n'
import type { Session } from '../../protocol/wire'
import { MESSAGES_PATH } from '../../routes'
import { Presence } from '../Presence'
import { Menu } from '../Menu'
import { safeBody, safeText } from '../text'
import { useNow } from '../pages/usePages'
import { showToast } from '../toasts'
import { ShareDialog } from './ShareDialog'
import { LiveKeys } from './LiveMarks'
import { presenceOf, type KeysBurst } from './activity'
import { LEVELS, collab, forSession, refreshCollab, setCollabCardOpen, useCollab } from './store'
import type { Proposal, Seat } from './store'
import { LEVEL_ICON, LEVEL_LABEL, seatName, sinceText, untilText } from './words'

const POP = 'vp-pop-in 570ms var(--motion-bouncy) both'

interface At {
  top: number
  left: number
  width: number
}

/** Says what went wrong with an action on the card, in a toast. */
function failed(err: unknown) {
  showToast({ kind: 'error', key: 'collab.failed', detail: err instanceof Error ? err.message : String(err) })
}

/**
 * The session's title in the header, and the card behind it.
 *
 * The header has no room for another button (docs/collab.md), so the title
 * itself is the way in: what this session is, where it runs, and who else can
 * see it. Unshared, the header looks exactly as it did; shared, the title
 * gains an eye and a count -- a keyboard instead when somebody can type -- and
 * a number in the waiting colour while a proposal is waiting for you.
 */
export function SessionTitle({ session, label, narrow }: { session: Session; label: string; narrow: boolean }) {
  useLang()
  const mine = forSession(useCollab(), session.id)
  // Open for one session: a different session on screen is a different
  // card, and this closes it without an effect that sets state.
  const [openFor, setOpenFor] = useState<string | null>(null)
  const open = openFor === session.id
  const [at, setAt] = useState<At | null>(null)
  const [sharing, setSharing] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const card = useRef<HTMLDivElement>(null)

  const place = useCallback((): At | null => {
    const box = trigger.current?.getBoundingClientRect()
    if (!box) return null
    const width = Math.min(360, window.innerWidth - 16)
    const left = Math.max(8, Math.min(box.left - 8, window.innerWidth - width - 8))
    return { top: box.bottom + 6, left, width }
  }, [])

  const close = useCallback(() => setOpenFor(null), [setOpenFor])

  // Into the card when it opens, so Escape closes it without a Tab first,
  // and with it on screen when the window changes under it.
  useEffect(() => {
    if (!open) return
    setCollabCardOpen(session.id)
    const raf = requestAnimationFrame(() => card.current?.focus({ preventScroll: true }))
    const onResize = () => setAt(place())
    window.addEventListener('resize', onResize)
    return () => {
      setCollabCardOpen(null)
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', onResize)
    }
  }, [open, place, session.id])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !card.current?.contains(document.activeElement)) return
      e.stopPropagation()
      close()
      trigger.current?.focus()
    }
    const onDown = (e: PointerEvent) => {
      const el = e.target as Element
      if (card.current?.contains(el) || trigger.current?.contains(el)) return
      // The dialog and a row's menu are portals of their own.
      if (el.closest?.('[data-vp-modal="share"], [role="menu"]')) return
      close()
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointerdown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointerdown', onDown, true)
    }
  }, [open, close])

  // Who can see it now: an invite nobody has opened is not somebody
  // watching, and a seat past its time is not either, whatever the last
  // fetch said. Invites alone still mark the title, without a number.
  const now = useNow(30_000)
  const live = mine.seats.filter((s) => s.expiresAt > now)
  const seats = live.filter((s) => s.claimedAt > 0).length
  const invited = live.length > 0
  const waiting = mine.proposals.length
  const typing = live.some((s) => s.level === 'drive' && s.claimedAt > 0)
  const SharedIcon = typing ? Keyboard : Eye
  // Somebody has it open now: the mark is the live one the sidebar wears,
  // and the guest's keys rise from it (LiveMarks.tsx).
  const presence = presenceOf(mine.seats, now)
  const here = presence !== null && presence.mode !== 'invited' ? presence : null
  const LiveIcon = here?.mode === 'control' ? Hand : here?.mode === 'type' ? Keyboard : Eye
  const pill = useRef<HTMLSpanElement>(null)
  const onBurst = useCallback((b: KeysBurst) => {
    const el = pill.current
    if (!el || !b.action || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    el.classList.remove('vp-live-bounce')
    void el.offsetWidth
    el.classList.add('vp-live-bounce')
  }, [])

  const body = (
    <CardBody
      session={session}
      label={label}
      narrow={narrow}
      seats={mine.seats}
      proposals={mine.proposals}
      onClose={() => {
        close()
        trigger.current?.focus()
      }}
      onShare={() => setSharing(true)}
    />
  )

  return (
    <>
      <button
        ref={trigger}
        type="button"
        data-testid="session-title"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (!open) setAt(place())
          setOpenFor(open ? null : session.id)
        }}
        className={`vp-press -mx-1.5 flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 transition-colors duration-200 ease-vp hover:bg-surface-2 ${
          open ? 'bg-surface-2' : ''
        }`}
      >
        <span className="min-w-0 truncate text-vp-base font-semibold tracking-tight text-ink">{label}</span>
        {here && (
          <span
            ref={pill}
            data-testid="session-shared"
            data-mode={here.mode}
            title={
              here.mode === 'control'
                ? t('collab.live.control', { name: seatName(here.name) })
                : t(here.mode === 'type' ? 'collab.live.type' : 'collab.live.watch', { n: here.n })
            }
            className="vp-live-pill relative h-5 gap-1 text-vp-sm"
          >
            <LiveKeys sessionId={session.id} onBurst={onBurst} />
            <LiveIcon size={13} aria-hidden="true" className="shrink-0" />
            {here.mode === 'control' ? (
              <span className="max-w-40 truncate">{t('collab.live.inControl', { name: seatName(here.name) })}</span>
            ) : (
              here.n
            )}
          </span>
        )}
        {invited && !here && (
          <span
            data-testid="session-shared"
            title={seats > 0 ? t(typing ? 'collab.typing' : 'collab.watching', { n: seats }) : t('collab.invitedOnly')}
            className={`flex shrink-0 items-center gap-0.5 text-vp-xs font-medium tabular ${seats > 0 ? 'text-ink-2' : 'text-ink-3'}`}
          >
            <SharedIcon size={13} aria-hidden="true" />
            {seats > 0 && seats}
          </span>
        )}
        {waiting > 0 && (
          <span
            key={waiting}
            data-testid="session-pending"
            title={t('collab.pending')}
            className="tabular flex h-3.5 min-w-3.5 shrink-0 items-center justify-center rounded-full px-1 text-vp-xs font-semibold"
            style={{
              background: 'var(--vp-state-waiting)',
              color: 'var(--ui-badge-ink)',
              // Keyed on the count, so a new proposal lands with the same
              // give a dialog has rather than just changing a digit.
              animation: POP,
            }}
          >
            {waiting}
          </span>
        )}
      </button>
      {createPortal(
        narrow ? (
          <>
            <Presence show={open}>
              {open && (
                <button
                  type="button"
                  aria-label={t('temp.close')}
                  onClick={close}
                  className="vp-backdrop fixed inset-0 z-40 vp-scrim"
                />
              )}
            </Presence>
            <Presence show={open}>
              {open && (
                <div
                  ref={card}
                  role="dialog"
                  aria-label={label}
                  tabIndex={-1}
                  data-testid="session-card"
                  className="vp-sheet-up vp-safe-bottom fixed inset-x-0 bottom-0 z-40 flex max-h-[85%] flex-col overflow-hidden border-t border-hairline-strong bg-surface shadow-2xl focus:outline-none"
                >
                  <span aria-hidden="true" className="mx-auto mt-2 mb-1 h-1 w-9 shrink-0 rounded-full bg-hairline-strong" />
                  <div className="min-h-0 overflow-y-auto px-4 pt-1 pb-4">{body}</div>
                </div>
              )}
            </Presence>
          </>
        ) : (
          <Presence show={open && at !== null}>
            {open && at !== null && (
              <div
                ref={card}
                role="dialog"
                aria-label={label}
                tabIndex={-1}
                data-testid="session-card"
                style={{ top: at.top, left: at.left, width: at.width }}
                className="vp-panel-in fixed z-40 flex max-h-[calc(100dvh-5rem)] flex-col overflow-y-auto rounded-vp border border-hairline bg-surface p-3 text-vp-sm text-ink-2 shadow-xl focus:outline-none"
              >
                {body}
              </div>
            )}
          </Presence>
        ),
        document.body,
      )}
      <ShareDialog
        open={sharing}
        sessionId={session.id}
        sessionLabel={label}
        narrow={narrow}
        onClose={() => setSharing(false)}
      />
    </>
  )
}

function CardBody({
  session,
  label,
  narrow,
  seats,
  proposals,
  onClose,
  onShare,
}: {
  session: Session
  label: string
  narrow: boolean
  seats: Seat[]
  proposals: Proposal[]
  onClose: () => void
  onShare: () => void
}) {
  const [more, setMore] = useState(false)
  const command = session.launchCommand.length > 0 ? session.launchCommand.join(' ') : session.command
  const empty = seats.length === 0 && proposals.length === 0
  return (
    <div className="flex flex-col text-vp-sm text-ink-2">
      <div className="flex items-center gap-1">
        <span className="min-w-0 flex-1 truncate font-semibold text-ink">{label}</span>
        <button
          type="button"
          data-testid="share-open"
          onClick={onShare}
          className={`vp-control gap-1.5 px-2 text-vp-sm font-medium text-ink ${narrow ? 'h-10' : 'h-7'}`}
        >
          <UserPlus size={14} aria-hidden="true" />
          {t('collab.invite')}
        </button>
        <button
          type="button"
          onClick={onClose}
          title={t('temp.close')}
          aria-label={t('temp.close')}
          className={`vp-control -mr-1.5 ${narrow ? 'size-10' : ''}`}
        >
          <X size={14} />
        </button>
      </div>

      {empty && <p className="py-3 text-vp-sm text-ink-3">{t('collab.none')}</p>}

      {proposals.length > 0 && (
        <section className="mt-2" data-testid="proposals">
          <h3 className="mb-1 text-vp-xs font-medium" style={{ color: 'var(--ui-warn-ink)' }}>
            {t('collab.pendingN', { n: proposals.length })}
          </h3>
          <ul className="flex flex-col">
            {proposals.map((p) => (
              <ProposalRow key={p.id} p={p} narrow={narrow} />
            ))}
          </ul>
        </section>
      )}

      {seats.length > 0 && (
        <ul data-testid="people" className={`flex flex-col ${proposals.length > 0 ? 'mt-2 border-t border-hairline pt-2' : 'mt-1'}`}>
          {seats.map((s) => (
            <PersonRow key={s.id} seat={s} narrow={narrow} />
          ))}
        </ul>
      )}

      {/* Its messages: who wrote to it and whether it hears, one page away.
          A link and not a fetch, so the card costs nothing it did not cost. */}
      <a
        href={`${MESSAGES_PATH}?s=${session.id}`}
        data-testid="session-messages"
        className={`vp-press -mx-1 mt-2 flex items-center gap-1.5 rounded-md border-t border-hairline px-1 pt-2 text-vp-sm text-ink-2 hover:text-ink ${narrow ? 'min-h-10' : 'min-h-7'}`}
      >
        <MessagesSquare size={14} aria-hidden="true" className="shrink-0 text-ink-3" />
        <span className="min-w-0 flex-1">{t('msg.sessionCard')}</span>
        <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-ink-3" />
      </a>

      {/* What the session is, folded: it is what you came to the panel for,
          not what you opened this card for. */}
      <div className="mt-2 border-t border-hairline pt-2">
        <button
          type="button"
          aria-expanded={more}
          data-testid="session-meta"
          onClick={() => setMore(!more)}
          className={`vp-press -mx-1 flex w-[calc(100%+0.5rem)] items-center gap-1.5 rounded-md px-1 text-left text-vp-xs text-ink-3 hover:text-ink-2 ${
            narrow ? 'h-10' : 'h-6'
          }`}
        >
          <span data-testid="grid-size" className="min-w-0 flex-1 truncate font-mono">
            {safeText(session.cwd)} · {session.cols}×{session.rows}
          </span>
          <ChevronDown
            size={13}
            aria-hidden="true"
            className={`shrink-0 transition-transform duration-200 ease-vp ${more ? 'rotate-180' : ''}`}
          />
        </button>
        <div className="vp-fold" data-open={more}>
          <div className="vp-fold-inner">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 pt-1 text-vp-xs">
              <dt className="text-ink-3">{t('collab.dir')}</dt>
              <dd className="min-w-0 font-mono break-all text-ink-2 select-text">{safeText(session.cwd)}</dd>
              <dt className="text-ink-3">{t('collab.cmd')}</dt>
              <dd className="min-w-0 font-mono break-all text-ink-2 select-text">{safeText(command)}</dd>
            </dl>
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * Folds a row away, then runs the action. A failure unfolds it again and
 * says why: a row that vanished for a request that did not happen would be
 * a lie about who can still see the session.
 */
function useLeaving(act: () => Promise<unknown>): [boolean, () => void] {
  const [leaving, setLeaving] = useState(false)
  return [
    leaving,
    () => {
      setLeaving(true)
      act().catch((err) => {
        setLeaving(false)
        failed(err)
        // "Already answered" means the list is behind, not that nothing
        // happened: read it again rather than leave the stale row.
        void refreshCollab()
      })
    },
  ]
}

function ProposalRow({ p, narrow }: { p: Proposal; narrow: boolean }) {
  const [rejecting, reject] = useLeaving(() => collab.reject(p.id))
  const [sending, send] = useLeaving(() => collab.approve(p.id))
  const size = narrow ? 'size-10' : 'size-7'
  const busy = rejecting || sending
  return (
    <li className="vp-collapse" data-leaving={busy} data-testid={`proposal-${p.id}`}>
      <div className="flex items-center gap-2 py-1">
        <div className="min-w-0 flex-1">
          {/* Whole, not clamped: what you approve is what is typed, and a
              line you cannot read to the end is one you approve blind. */}
          <p className="text-vp-sm leading-snug break-words whitespace-pre-wrap text-ink select-text">{safeBody(p.text)}</p>
          <p className="text-vp-xs text-ink-3">{seatName(p.label)}</p>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={reject}
          title={t('collab.reject')}
          aria-label={`${t('collab.reject')}: ${safeText(p.text)}`}
          data-testid={`reject-${p.id}`}
          className={`vp-control shrink-0 ${size}`}
        >
          <X size={15} />
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={send}
          title={t('collab.send')}
          aria-label={`${t('collab.send')}: ${safeText(p.text)}`}
          data-testid={`approve-${p.id}`}
          className={`vp-outline shrink-0 px-0 text-accent ${size}`}
        >
          <Check size={15} />
        </button>
      </div>
    </li>
  )
}

function PersonRow({ seat, narrow }: { seat: Seat; narrow: boolean }) {
  const [asking, setAsking] = useState(false)
  const [leaving, leave] = useLeaving(() => collab.revoke(seat.id))
  const Icon = LEVEL_ICON[seat.level]
  const opened = seat.claimedAt > 0
  const name = seatName(seat.label)
  const now = useNow(30_000)
  const when = !opened ? t('collab.notOpened') : seat.here ? t('collab.online') : sinceText(seat.lastSeenAt, now)
  const btn = narrow ? 'h-10 px-3' : 'h-7 px-2.5'
  const change = (p: Promise<unknown>) => p.catch(failed)
  return (
    <li className="vp-collapse" data-leaving={leaving} data-testid={`person-${seat.id}`}>
      <div className="group flex min-h-11 items-center gap-2.5 py-1">
        {/* Filled when they have the screen open, a ring when they do not,
            dashed while the invite is unopened: shapes, not only colours
            (red line 4). */}
        <span
          aria-hidden="true"
          className="relative flex size-7 shrink-0 items-center justify-center rounded-full bg-surface-2 text-vp-xs font-semibold text-ink-2"
          style={opened ? undefined : DASHED}
        >
          {seat.label ? safeText(seat.label).slice(0, 1) : <Icon size={13} />}
          {opened && (
            <span
              data-here={seat.here}
              className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2"
              style={seat.here ? HERE : AWAY}
            />
          )}
        </span>
        {asking ? (
          <>
            <span className="min-w-0 flex-1 truncate text-vp-sm text-ink">{t('collab.removeAsk', { name })}</span>
            <button type="button" onClick={() => setAsking(false)} className={`vp-press rounded-vp text-vp-sm text-ink-2 hover:bg-surface-2 ${btn}`}>
              {t('collab.cancel')}
            </button>
            <button
              type="button"
              data-testid={`remove-${seat.id}`}
              onClick={leave}
              className={`vp-outline text-vp-sm text-danger-ink ${btn}`}
            >
              {t('collab.remove')}
            </button>
          </>
        ) : (
          <>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-vp-sm text-ink">{name}</span>
                <span className="flex shrink-0 items-center gap-1 text-vp-xs text-ink-3" data-testid={`level-${seat.id}`}>
                  <Icon size={12} aria-hidden="true" />
                  {t(LEVEL_LABEL[seat.level])}
                </span>
                {seat.hasCode && !opened && <Lock size={11} aria-label={t('collab.withPassword')} className="shrink-0 text-ink-3" />}
                {seat.driving && (
                  <span
                    data-testid={`driving-${seat.id}`}
                    className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-1.5 text-vp-xs font-medium"
                    style={{ background: 'var(--vp-accent)', color: 'var(--vp-accent-ink)' }}
                  >
                    <ScreenShare size={10} aria-hidden="true" />
                    {t('collab.driving')}
                  </span>
                )}
                {seat.asking && !seat.driving && (
                  <span data-testid={`asking-${seat.id}`} className="shrink-0 text-vp-xs font-medium" style={{ color: 'var(--ui-warn-ink)' }}>
                    {t('collab.asking')}
                  </span>
                )}
              </div>
              <div className="truncate text-vp-xs text-ink-3">
                {[seat.device, when, untilText(seat.expiresAt, now)].filter(Boolean).join(' · ')}
              </div>
            </div>
            {/* Always there while it holds: taking the session back is not
                something to hunt for in a menu. */}
            {seat.driving && (
              <button
                type="button"
                data-testid={`take-back-${seat.id}`}
                onClick={() => void change(collab.takeover(seat.id, 'end'))}
                className={`vp-outline shrink-0 text-vp-sm ${btn}`}
              >
                {t('collab.takeBack')}
              </button>
            )}
            {/* Out of the way until the row is pointed at, on a screen that can
                point; always there under a finger. */}
            <span className="shrink-0 transition-opacity duration-150 ease-vp group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:hover)]:opacity-0">
              <Menu
                label={`${t('collab.more')}: ${name}`}
                testid={`person-menu-${seat.id}`}
                items={[
                  ...LEVELS.map((l) => ({
                    label: t(LEVEL_LABEL[l]),
                    icon: LEVEL_ICON[l],
                    checked: l === seat.level,
                    testid: `set-level-${seat.id}-${l}`,
                    onSelect: () => {
                      if (l !== seat.level) void change(collab.setLevel(seat.id, l))
                    },
                  })),
                  ...(seat.level === 'drive'
                    ? [
                        {
                          label: t('collab.onlyOnline'),
                          checked: seat.onlyOnline,
                          testid: `only-online-${seat.id}`,
                          onSelect: () => void change(collab.setOnlyOnline(seat.id, !seat.onlyOnline)),
                        },
                      ]
                    : []),
                  { label: t('collab.remove'), destructive: true, testid: `ask-remove-${seat.id}`, onSelect: () => setAsking(true) },
                ]}
              />
            </span>
          </>
        )}
      </div>
    </li>
  )
}

const HERE = { background: 'var(--vp-state-done)', borderColor: 'var(--vp-surface)' }
const AWAY = { background: 'var(--vp-surface)', borderColor: 'var(--vp-ink-3)' }
const DASHED = { outline: '1px dashed var(--vp-hairline-strong)', outlineOffset: '-1px', background: 'transparent' }
