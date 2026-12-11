import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Terminal as Xterm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebglAddon } from '@xterm/addon-webgl'
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronUp,
  Clock,
  CornerDownLeft,
  Link2Off,
  Lock,
  Maximize2,
  Minimize2,
  Power,
  ScreenShare,
  Send,
  Square,
  Unplug,
  X,
} from 'lucide-react'

import { StateDot } from '../../StateDot'
import type { EchoAgent } from '../../localEcho'
import { attachLocalEcho, type LocalEcho } from '../../localEchoLayer'
import { rendererPreference } from '../../renderer'
import { isEnter } from '../../enter'
import { safeText } from '../../text'
import { pageIsDark, terminalMinContrast, terminalTheme } from '../../theme'
import { t, useLang } from '../../../i18n'
import type { Key } from '../../../i18n'
import { STATE_ORDER } from '../../../protocol/wire'
import type { SessionState } from '../../../protocol/wire'
import type { Level } from '../store'
import { LEVEL_ICON } from '../words'
import { Credit, Logo, ThemeButton, Wallpaper, Wordmark } from './chrome'
import { useThemeTick } from './themeTick'
import { isReply } from './reply'
import { GuestError } from './transport'
import type { Ended, GuestTransport, InviteInfo, Link, ProposalView, Refusal, ScreenLink, SeatStatus, Takeover } from './transport'

/**
 * What the other person sees: the guest page of docs/collab.md.
 *
 * Not the panel with parts switched off. It is a separate root -- its own
 * entry in the build, served at /c/ -- so nothing here can open the panel's
 * socket, fetch its API or show its sign-in page. Everything it knows comes
 * through a GuestTransport: the real one in production, a recorded one in
 * the harness, so the page that is looked at is the page that ships.
 */

const GUEST_HINT: Record<Level, Key> = {
  view: 'collab.g.hint.view',
  keys: 'collab.g.hint.keys',
  propose: 'collab.g.hint.propose',
  drive: 'collab.g.hint.drive',
}

const LEVEL_CHIP: Record<Level, Key> = {
  view: 'collab.g.view',
  keys: 'collab.g.keys',
  propose: 'collab.g.propose',
  drive: 'collab.g.drive',
}

function stateOf(s: string): SessionState {
  return (STATE_ORDER as string[]).includes(s) ? (s as SessionState) : 'done'
}

type Phase =
  | { kind: 'loading' }
  | { kind: 'invite'; token: string }
  | { kind: 'seat'; seat: string }
  | { kind: 'ended'; why: Ended }

export function GuestApp({ transport }: { transport: GuestTransport }) {
  useLang()
  const [phase, setPhase] = useState<Phase>(() => {
    const b = transport.boot()
    if (!b) return { kind: 'ended', why: 'gone' }
    return 'invite' in b ? { kind: 'invite', token: b.invite } : { kind: 'seat', seat: b.seat }
  })
  // Stable, because the pages' effects depend on them: a fresh function on
  // every render (a language switch is one) reopened the screen socket and
  // asked the server about the invite again.
  const onSeat = useCallback((seat: string) => setPhase({ kind: 'seat', seat }), [])
  const onGone = useCallback(() => setPhase({ kind: 'ended', why: 'gone' }), [])
  const onEnded = useCallback((why: Ended) => setPhase({ kind: 'ended', why }), [])
  if (phase.kind === 'invite') {
    return <InvitePage transport={transport} token={phase.token} onSeat={onSeat} onGone={onGone} />
  }
  if (phase.kind === 'seat') {
    return <SeatPage transport={transport} seat={phase.seat} onEnded={onEnded} />
  }
  if (phase.kind === 'ended') return <EndedPage why={phase.why} />
  return null
}

/** One sentence and nothing to do: there is nowhere to go from here. The
 *  page is still the panel's, with its name and where it comes from. */
function EndedPage({ why }: { why: Ended }) {
  const title = why === 'revoked' ? 'collab.g.revoked' : why === 'expired' ? 'collab.g.expired' : why === 'ended' ? 'collab.g.exited' : 'collab.g.gone'
  const Icon = why === 'revoked' ? Lock : why === 'expired' ? Clock : why === 'ended' ? Power : Link2Off
  return (
    <Page testid="guest-ended" why={why}>
      <main className="relative z-10 flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <div className="vp-guest-rise relative mb-5 flex size-16 items-center justify-center">
          <span className="vp-guest-ripple" />
          <span className="vp-guest-ripple" style={{ animationDelay: '1.2s' }} />
          <span className="relative flex size-16 items-center justify-center rounded-full border border-hairline bg-surface shadow-sm">
            <Icon size={22} className="text-ink-2" aria-hidden="true" />
          </span>
        </div>
        <p className="vp-guest-rise text-vp-lg font-semibold tracking-tight text-ink" style={{ animationDelay: '90ms' }}>
          {t(title)}
        </p>
        <p className="vp-guest-rise text-vp-sm text-ink-3" style={{ animationDelay: '160ms' }}>
          {t(why === 'gone' ? 'collab.g.goneWhy' : 'collab.g.closeTab')}
        </p>
      </main>
    </Page>
  )
}

/**
 * A whole guest page that is not the seat: the wallpaper, the mark and the
 * theme at the top, the credit at the foot, and what the page is about in
 * between.
 */
function Page({ children, testid, why }: { children: React.ReactNode; testid: string; why?: string }) {
  return (
    <div data-testid={testid} data-why={why} className="relative flex min-h-dvh flex-col">
      <Wallpaper />
      <header className="relative z-10 flex items-center justify-between px-4 pt-[max(env(safe-area-inset-top),0.75rem)] sm:px-6 sm:pt-4">
        <Wordmark />
        <ThemeButton />
      </header>
      {children}
      <footer className="relative z-10 flex justify-center px-4 pt-2 pb-[max(env(safe-area-inset-bottom),1rem)]">
        <Credit />
      </footer>
    </div>
  )
}

/**
 * Waiting for the first answer: the shape of the window that is coming, with
 * its rows shimmering, rather than a word in a grey field. A failure says so
 * under it and offers to try again.
 */
function Connecting({ error, onRetry }: { error?: Key | null; onRetry?: () => void }) {
  return (
    <Page testid="guest-loading">
      <main className="relative z-10 flex flex-1 flex-col items-center justify-center gap-4 px-6">
        <div className="vp-guest-rise vp-guest-card w-full max-w-sm overflow-hidden rounded-vp-lg" aria-hidden="true">
          <div className="flex flex-col gap-3 p-6">
            {[72, 46, 88, 60, 34].map((w, n) => (
              <span key={n} className="vp-skeleton h-2.5 rounded-full" style={{ width: `${w}%`, animationDelay: `${n * 90}ms` }} />
            ))}
          </div>
        </div>
        <p className="vp-guest-rise text-center text-vp-sm text-ink-3" style={{ animationDelay: '120ms' }} role="status">
          {error ? t(error) : t('collab.g.connecting')}
        </p>
        {error && onRetry && (
          <button type="button" data-testid="guest-retry" onClick={onRetry} className="vp-outline h-10 px-4 text-vp-sm">
            {t('collab.g.retry')}
          </button>
        )}
      </main>
    </Page>
  )
}

/** The server saying no, as opposed to the network or the server failing. */
function isRefusal(err: unknown): boolean {
  return err instanceof GuestError && (err.code === 'gone' || err.status === 410 || err.status === 401)
}

function when(at: number): string {
  return new Date(at * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function InvitePage({
  transport,
  token,
  onSeat,
  onGone,
}: {
  transport: GuestTransport
  token: string
  onSeat: (seat: string) => void
  onGone: () => void
}) {
  const [info, setInfo] = useState<InviteInfo | null>(null)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Key | null>(null)
  const [attempt, setAttempt] = useState(0)

  // The token is out of the address bar by now, so a failure that is not
  // the server saying "no" must leave a way to try again from here: a phone
  // on a bad connection otherwise met a dead-link page for a live link.
  useEffect(() => {
    let gone = false
    transport
      .invite(token)
      .then((i) => {
        if (!gone) setInfo(i)
      })
      .catch((err: unknown) => {
        if (gone) return
        if (isRefusal(err)) onGone()
        else setError(err instanceof GuestError && err.code === 'slow' ? 'collab.g.slow' : 'collab.g.loadFailed')
      })
    return () => {
      gone = true
    }
  }, [transport, token, onGone, attempt])

  const join = () => {
    setBusy(true)
    setError(null)
    // A code typed wrong once makes the next try wait half a second, and a
    // second paste lands inside that. Waiting it out here is what a person
    // would do anyway; "too many tries" after one mistake is not true.
    const claim = (): Promise<string> =>
      transport.claim(token, code.trim()).catch((err: unknown) => {
        if (err instanceof GuestError && err.code === 'slow' && err.retryAfter > 0 && err.retryAfter <= 3) {
          return new Promise<void>((r) => setTimeout(r, err.retryAfter * 1000)).then(() => transport.claim(token, code.trim()))
        }
        throw err
      })
    claim()
      .then(onSeat)
      .catch((err: unknown) => {
        const c = err instanceof GuestError ? err.code : ''
        if (c === 'code') setError('collab.g.codeWrong')
        else if (c === 'slow') setError('collab.g.slow')
        else if (isRefusal(err)) onGone()
        else setError('collab.g.loadFailed')
      })
      .finally(() => setBusy(false))
  }

  if (!info) {
    return (
      <Connecting
        error={error}
        onRetry={() => {
          setError(null)
          setAttempt((n) => n + 1)
        }}
      />
    )
  }
  const Icon = LEVEL_ICON[info.level]
  return (
    <Page testid="guest-invite-page">
      <main className="relative z-10 flex flex-1 items-center justify-center px-4 pb-8">
        <form
          data-testid="guest-invite"
          onSubmit={(e) => {
            e.preventDefault()
            if (!busy) join()
          }}
          className="vp-guest-rise vp-guest-card flex w-full max-w-[23rem] flex-col gap-6 rounded-vp-lg p-7"
        >
          <div className="flex flex-col items-center gap-4 text-center">
            <span className="vp-guest-rise flex" style={{ animationDelay: '80ms' }} aria-hidden="true">
              <Logo size={52} />
            </span>
            <div className="flex flex-col gap-1.5">
              <p className="text-vp-sm text-ink-3">{t('collab.g.invited')}</p>
              <h1 className="text-vp-2xl font-semibold tracking-tight break-words text-ink">{safeText(info.session)}</h1>
            </div>
          </div>
          <div className="flex items-center gap-3 rounded-vp border border-hairline bg-bg px-3.5 py-3">
            <span className="vp-guest-badge size-9" aria-hidden="true">
              <Icon size={17} />
            </span>
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-vp-base font-semibold text-ink">{t(LEVEL_CHIP[info.level])}</span>
              <span className="text-vp-sm text-ink-2">{t(GUEST_HINT[info.level])}</span>
            </div>
          </div>
          {info.hasCode && (
            <input
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              placeholder={t('collab.code')}
              aria-label={t('collab.code')}
              data-testid="guest-code"
              className="h-12 w-full rounded-vp border border-hairline-strong bg-bg px-3 text-center font-mono text-vp-xl tracking-[0.4em] text-ink outline-none placeholder:tracking-normal focus:border-accent"
            />
          )}
          {error && (
            <p role="alert" className="text-center text-vp-sm text-danger-ink" data-testid="guest-error">
              {t(error)}
            </p>
          )}
          <div className="flex flex-col gap-3">
            <button
              type="submit"
              disabled={busy || (info.hasCode && code.length !== 6)}
              data-testid="guest-join"
              className="vp-primary flex h-12 items-center justify-center gap-2 text-vp-md disabled:opacity-50"
            >
              {busy && <span aria-hidden="true" className="size-3.5 animate-spin rounded-full border-2 border-current border-r-transparent" />}
              {t('collab.g.join')}
            </button>
            <p className="text-center text-vp-xs text-ink-3">
              {t('collab.g.until', { time: when(info.expiresAt) })} · {t('collab.g.oneDevice')}
            </p>
          </div>
        </form>
      </main>
    </Page>
  )
}

function SeatPage({ transport, seat, onEnded }: { transport: GuestTransport; seat: string; onEnded: (why: Ended) => void }) {
  const [status, setStatus] = useState<SeatStatus | null>(null)
  const [link, setLink] = useState<Link>('connecting')
  const [grid, setGrid] = useState<{ cols: number; rows: number } | null>(null)
  // Here rather than in the box: the box goes when the owner drops the seat
  // to keys or view, and a draft is the guest's, not the level's.
  const [draft, setDraft] = useState('')
  const [takeover, setTakeover] = useState<Takeover>('none')
  const [controlling, setControlling] = useState(false)
  const [flash, setFlash] = useNote()
  const linkRef = useRef<ScreenLink | null>(null)
  const term = useRef<Xterm | null>(null)
  // Everything since the last reset, so a terminal made after the bytes
  // arrived draws them: the replay beats React to the first render, and
  // StrictMode builds the terminal twice. Bounded, because a session that
  // never resets would otherwise be kept whole in this tab; past the bound
  // a new terminal starts from what comes next.
  const earlyRef = useRef<Replay>({ chunks: [], bytes: 0 })
  const echoRef = useRef<LocalEcho | null>(null)

  useEffect(() => {
    let gone = false
    transport.hello(seat).then(
      (s) => {
        if (!gone) setStatus(s)
      },
      (err: unknown) => {
        if (!gone && err instanceof GuestError && err.code === 'gone') onEnded('gone')
      },
    )
    const link = transport.screen(seat, {
      onStatus: (s) => setStatus(s),
      onReset: (cols, rows) => {
        earlyRef.current = { chunks: [], bytes: 0 }
        setGrid({ cols, rows })
        const x = term.current
        if (x) {
          echoRef.current?.reset()
          x.reset()
          x.resize(cols, rows)
        }
      },
      onSize: (cols, rows, mine) => {
        setGrid({ cols, rows })
        setControlling(mine)
        echoRef.current?.reset()
        term.current?.resize(cols, rows)
      },
      onData: (b) => {
        term.current?.write(b)
        const r = earlyRef.current
        r.bytes += b.length
        if (r.bytes > REPLAY_MAX) earlyRef.current = { chunks: [], bytes: 0 }
        else r.chunks.push(b)
      },
      onEnded,
      onLink: setLink,
      onTakeover: (st) => {
        setTakeover(st === 'on' || st === 'asked' ? st : 'none')
        if (st !== 'on') setControlling(false)
        if (st === 'denied' || st === 'taken' || st === 'away') setFlash(TAKEOVER_NOTE[st])
      },
      onRefused: (why) => setFlash(REFUSED_NOTE[why]),
    })
    linkRef.current = link
    return () => {
      gone = true
      linkRef.current = null
      link.close()
    }
    // setFlash is a fresh function each render and only sets state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transport, seat, onEnded])

  // A request nobody answered lapses on the server after a minute; the
  // page stops saying it is waiting at the same time.
  useEffect(() => {
    if (takeover !== 'asked') return
    const timer = window.setTimeout(() => setTakeover('none'), 60_000)
    return () => clearTimeout(timer)
  }, [takeover])

  // A drive seat says which theme this page is in, so that when the grid is
  // its own the agent in the pane draws for this page and not the owner's:
  // the server hands the palette over with the grid, as between two of the
  // owner's own windows. Again on every connection, because the server's
  // record goes with the socket, and on every theme change. Never from
  // another seat: the server closes any other seat's socket on its first
  // frame.
  const themeTick = useThemeTick()
  const driveSeat = status?.level === 'drive'
  useEffect(() => {
    if (driveSeat && link === 'open') linkRef.current?.scheme(pageIsDark())
  }, [driveSeat, link, themeTick])

  // The tab says what it is, so a guest with several open can tell them apart.
  useEffect(() => {
    if (status) document.title = safeText(status.session)
  }, [status])

  if (!status) return <Connecting />
  const level = status.level
  const RoleIcon = LEVEL_ICON[level]
  const state = stateOf(status.state)
  const drive = level === 'drive'
  const away = status.onlyOnline && !status.ownerHere
  // Typing goes nowhere while any of these hold, so the terminal does not
  // take it: the server would drop it and say so a second later.
  const canType = drive && link === 'open' && !status.exited && !away
  const touch = coarse()
  const ask = () => {
    const box = document.querySelector<HTMLElement>('[data-testid="guest-pan"]')
    // A first guess at this window in cells, so the grid is near right the
    // moment the owner allows it; the terminal measures exactly after.
    if (box) linkRef.current?.size(Math.max(20, Math.floor(box.clientWidth / 7.8)), Math.max(5, Math.floor(box.clientHeight / 15.6)))
    linkRef.current?.takeover()
  }

  return (
    <div className="relative flex h-dvh flex-col" data-testid="guest-seat" data-level={level}>
      <Wallpaper />
      <header className="relative z-10 flex shrink-0 items-center gap-3 px-3 pt-[env(safe-area-inset-top,0px)] max-sm:border-b max-sm:border-hairline sm:px-6">
        <div className="flex h-14 min-w-0 flex-1 items-center gap-3">
          <Wordmark name={false} size={26} />
          <div className="flex min-w-0 flex-col gap-0.5 leading-none">
            <span className="flex min-w-0 items-center gap-2">
              <span className="flex shrink-0">
                <StateDot state={state} exited={status.exited} />
              </span>
              <span className="truncate text-vp-md font-semibold tracking-tight text-ink" data-testid="guest-session">
                {safeText(status.session)}
              </span>
            </span>
            {link === 'open' ? (
              <span className="flex items-center gap-1.5 text-vp-xs text-ink-3" data-testid="guest-owner" data-here={status.ownerHere}>
                {/* Whether anybody is there to approve, stop or answer: filled
                    or a ring, never only a hue. */}
                <span
                  aria-hidden="true"
                  className={`mx-0.5 size-1.5 shrink-0 rounded-full ${status.ownerHere ? 'vp-guest-ping' : ''}`}
                  style={status.ownerHere ? HERE : AWAY}
                />
                {t(status.ownerHere ? 'collab.g.ownerHere' : 'collab.g.ownerAway')}
              </span>
            ) : (
              <span className="flex items-center gap-1.5 text-vp-xs" style={{ color: 'var(--ui-warn-ink)' }} data-testid="guest-link" data-link={link}>
                <Unplug size={11} aria-hidden="true" />
                {t(link === 'connecting' ? 'collab.g.connecting' : link === 'full' ? 'collab.g.full' : 'collab.g.reconnecting')}
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {drive && link === 'open' && !status.exited && (
            <TakeoverControl
              state={takeover}
              controlling={controlling}
              ownerHere={status.ownerHere}
              onAsk={ask}
              onRelease={() => linkRef.current?.release()}
            />
          )}
          <span
            className={`h-7 shrink-0 items-center gap-1.5 rounded-full bg-surface-2 px-2.5 text-vp-xs font-medium text-ink-2 sm:inline-flex ${drive ? 'hidden' : 'inline-flex'}`}
            data-testid="guest-level"
          >
            <RoleIcon size={12} aria-hidden="true" />
            {t(LEVEL_CHIP[level])}
          </span>
          <ThemeButton />
        </div>
      </header>

      <Screen
        termRef={term}
        earlyRef={earlyRef}
        grid={grid}
        exited={status.exited && level === 'view'}
        dim={link !== 'open'}
        note={flash}
        echoRef={echoRef}
        typing={drive ? { enabled: canType, echo: echoAgentOf(status.echo), send: (d) => linkRef.current?.type(d) ?? false } : null}
        controlling={controlling}
        onFit={(cols, rows) => linkRef.current?.size(cols, rows)}
        waiting={state === 'waiting' && !status.exited}
        dockH={level === 'view' ? 0 : level === 'propose' ? 210 : 110}
      >
        {level !== 'view' && (
          <Dock tone={state === 'waiting' ? 'waiting' : undefined}>
            {drive && !touch ? (
              <DriveBar transport={transport} seat={seat} state={state} exited={status.exited} away={away} />
            ) : (
              <Keys
                transport={transport}
                seat={seat}
                state={state}
                exited={status.exited}
                raw={drive ? (d) => (canType ? (linkRef.current?.type(d) ?? false) : false) : undefined}
              />
            )}
            {(level === 'propose' || (drive && touch)) && (
              <Compose
                transport={transport}
                seat={seat}
                drive={drive}
                text={draft}
                setText={setDraft}
                shut={status.exited ? 'collab.g.exited' : drive && away ? 'collab.g.away' : null}
                proposals={status.proposals}
              />
            )}
          </Dock>
        )}
      </Screen>
      <footer className="relative z-10 hidden shrink-0 justify-center pb-3 sm:flex">
        <Credit />
      </footer>
    </div>
  )
}

interface Replay {
  chunks: Uint8Array[]
  bytes: number
}

const REPLAY_MAX = 4 << 20

/** collab.MaxText: the longest line the server takes, in characters. */
const MAX_TEXT = 2000

const TAKEOVER_NOTE: Record<'denied' | 'taken' | 'away', Key> = {
  denied: 'collab.g.to.denied',
  taken: 'collab.g.to.taken',
  away: 'collab.g.to.away',
}

const REFUSED_NOTE: Record<Refusal, Key> = {
  away: 'collab.g.refused.away',
  slow: 'collab.g.refused.slow',
  level: 'collab.g.refused.level',
}

/**
 * The header's takeover control, for a drive seat: ask, wait, hold, give
 * back. Asking needs somebody to say yes, so it is off while the owner is
 * away, with the reason in its title.
 */
function TakeoverControl({
  state,
  controlling,
  ownerHere,
  onAsk,
  onRelease,
}: {
  state: Takeover
  controlling: boolean
  ownerHere: boolean
  onAsk: () => void
  onRelease: () => void
}) {
  if (state === 'on' || controlling) {
    return (
      <span className="vp-panel-in flex shrink-0 items-center gap-1.5" data-testid="guest-takeover" data-state="on">
        <span className="inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-vp-xs font-medium" style={ON_CHIP}>
          <ScreenShare size={12} aria-hidden="true" />
          {t('collab.g.inControl')}
        </span>
        <button type="button" onClick={onRelease} data-testid="guest-giveback" className="vp-outline h-7 px-2.5 text-vp-xs">
          {t('collab.g.giveBack')}
        </button>
      </span>
    )
  }
  if (state === 'asked') {
    return (
      <span className="vp-panel-in flex shrink-0 items-center gap-1" data-testid="guest-takeover" data-state="asked">
        <span className="inline-flex h-7 items-center gap-1.5 px-1 text-vp-xs text-ink-2" role="status">
          <span aria-hidden="true" className="size-1.5 animate-pulse rounded-full motion-reduce:animate-none" style={{ background: 'var(--ui-warn-ink)' }} />
          {t('collab.g.asked')}
        </span>
        <button
          type="button"
          onClick={onRelease}
          aria-label={t('collab.g.withdraw')}
          title={t('collab.g.withdraw')}
          data-testid="guest-withdraw"
          className="vp-control size-7 [@media(pointer:coarse)]:size-10"
        >
          <X size={13} />
        </button>
      </span>
    )
  }
  return (
    <button
      type="button"
      onClick={onAsk}
      disabled={!ownerHere}
      title={t(ownerHere ? 'collab.g.takeoverWhy' : 'collab.g.ownerAway')}
      data-testid="guest-takeover"
      data-state="none"
      className="vp-outline inline-flex h-7 shrink-0 items-center gap-1.5 px-2.5 text-vp-xs disabled:opacity-50 [@media(pointer:coarse)]:h-9"
    >
      <ScreenShare size={12} aria-hidden="true" />
      {t('collab.g.takeover')}
    </button>
  )
}

/**
 * A drive seat at a keyboard: the terminal takes the keys, so the dock is
 * where things stand and Stop, and nothing to type into.
 */
function DriveBar({
  transport,
  seat,
  state,
  exited,
  away,
}: {
  transport: GuestTransport
  seat: string
  state: SessionState
  exited: boolean
  away: boolean
}) {
  const [note, say] = useNote()
  return (
    <div className="flex items-center gap-2 px-0.5" data-testid="guest-drivebar">
      <span className="flex min-w-0 items-center gap-1.5 text-vp-sm text-ink-2">
        <StateDot state={exited ? 'done' : state} exited={exited} size={9} />
        <span className="truncate">
          {note
            ? t(note)
            : t(
                exited
                  ? 'collab.g.exited'
                  : away
                    ? 'collab.g.away'
                    : state === 'waiting'
                      ? 'collab.g.waiting'
                      : state === 'working'
                        ? 'collab.g.running'
                        : 'collab.g.idle',
              )}
        </span>
        {!exited && !away && !note && <span className="hidden truncate text-ink-3 md:inline">· {t('collab.g.typeHint')}</span>}
      </span>
      <button
        type="button"
        data-testid="guest-stop"
        disabled={exited}
        onClick={() => transport.key(seat, 'stop').catch((err: unknown) => say(refusal(err)))}
        className="vp-keycap ml-auto flex h-8 shrink-0 items-center gap-2 px-3 text-vp-sm leading-none font-medium text-danger-ink disabled:opacity-50"
      >
        <Square size={11} aria-hidden="true" className="fill-current" />
        <span className="leading-none">{t('collab.g.stop')}</span>
      </button>
    </div>
  )
}

const ON_CHIP = { background: 'var(--vp-accent)', color: 'var(--vp-accent-ink)' }

const HERE = { background: 'var(--vp-state-done)', color: 'var(--vp-state-done)' }
const AWAY = { boxShadow: 'inset 0 0 0 1px var(--vp-ink-3)' }

/**
 * The owner's screen at the owner's grid, and whatever the guest may do to it
 * attached underneath, as one window.
 *
 * On a desktop the window is as wide as the owner's columns and no wider,
 * centred: stretched to the page it left a strip of text against the left
 * edge and two thousand pixels of nothing, and a control card floating apart
 * from it read as a form. On a phone the screen is full-bleed at a size that
 * can be read and pans sideways; it sits on the controls rather than under
 * the header, because the latest line is the one being answered. The corner
 * button shrinks it to the width instead.
 *
 * The guest never resizes the grid: that would reflow the owner's screen
 * under them. The server says what it is (reset, size) and this follows.
 */
function Screen({
  termRef,
  earlyRef,
  echoRef,
  grid,
  exited,
  dim,
  note,
  typing,
  controlling,
  onFit,
  waiting,
  dockH,
  children,
}: {
  termRef: React.RefObject<Xterm | null>
  earlyRef: React.RefObject<Replay>
  /** The typing drawn ahead of the round trip; reset with the screen. */
  echoRef: React.RefObject<LocalEcho | null>
  grid: { cols: number; rows: number } | null
  exited: boolean
  dim: boolean
  /** A passing word over the screen: a takeover's answer, dropped keys. */
  note: Key | null
  /** A drive seat's keyboard, or null for a seat that only looks. */
  typing: { enabled: boolean; echo: EchoAgent | null; send: (data: string) => boolean } | null
  /** The grid is this window's: fill it, and say its size in cells. */
  controlling: boolean
  onFit: (cols: number, rows: number) => void
  /** The agent is asking: the window's edge breathes. */
  waiting: boolean
  /** The height the controls under the screen will take, kept for them. */
  dockH: number
  children?: React.ReactNode
}) {
  const themeTick = useThemeTick()
  const box = useRef<HTMLDivElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const pan = useRef<HTMLDivElement>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const [width, setWidth] = useState(0)
  const [height, setHeight] = useState(0)
  const [fitted, setFitted] = useState(false)
  const cols = grid?.cols ?? 80
  const phone = width > 0 && width < 640
  const rows = grid?.rows ?? 24
  // 0.6em is the mono advance of the panel's font, near enough. On a desktop
  // the window is as large as the page lets it be, by width and by height:
  // the page is the terminal, and a small window in a large field is the
  // thing this replaced. What is taken off the height is the dock, the
  // window's own padding and the gaps around them.
  const fitW = (width - (phone ? 16 : 112)) / (cols * 0.6)
  const fitH = (height - 96 - dockH) / (rows * 1.2)
  const fit = Math.floor((phone ? fitW : Math.min(fitW, fitH)) * 2) / 2
  // Holding the grid, the window decides the cells, so the font stays put
  // and the grid follows; watching, the grid is somebody else's and the
  // font shrinks to show all of it.
  const size = controlling ? (phone ? 12 : 13) : phone && !fitted ? 11 : Math.max(phone ? 5 : 9, Math.min(phone ? 13 : 15, fit || 13))

  // Read by the terminal's handlers, which are made once.
  const typingRef = useRef(typing)
  const onFitRef = useRef(onFit)
  useLayoutEffect(() => {
    typingRef.current = typing
    onFitRef.current = onFit
  })

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => {
      setWidth(el.clientWidth)
      setHeight(el.clientHeight)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const el = host.current
    if (!el) return
    // The owner's terminal, option for option where it is about drawing
    // (Terminal.tsx says why each): the guest's screen was the same
    // session on a slower terminal, and on a busy agent it showed.
    const x = new Xterm({
      allowProposedApi: true,
      cols: grid?.cols ?? 80,
      rows: grid?.rows ?? 24,
      customGlyphs: true,
      rescaleOverlappingGlyphs: true,
      disableStdin: true,
      cursorBlink: false,
      cursorStyle: 'bar',
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim(),
      fontSize: 13,
      lineHeight: 1.0,
      scrollback: 2000,
      theme: terminalTheme(),
      minimumContrastRatio: terminalMinContrast(),
    })
    const fitter = new FitAddon()
    x.loadAddon(fitter)
    const unicode = new Unicode11Addon()
    x.loadAddon(unicode)
    x.unicode.activeVersion = '11'
    x.open(el)
    // The GPU renderer, as the owner's terminal draws: xterm's DOM renderer
    // is a span per cell, and an agent redrawing its screen many times a
    // second kept a laptop's main thread busy here while the owner's tab,
    // on WebGL, was idle. A lost context falls back to the DOM renderer.
    if (rendererPreference() !== 'dom') {
      try {
        const webgl = new WebglAddon()
        webgl.onContextLoss(() => webgl.dispose())
        x.loadAddon(webgl)
      } catch {
        // No WebGL here: the DOM renderer is already in place.
      }
    }
    const echo = attachLocalEcho(x, () => typingRef.current?.echo ?? null)
    echoRef.current = echo
    termRef.current = x
    fitRef.current = fitter
    for (const b of earlyRef.current.chunks) x.write(b)

    // What the terminal emits is sent only when a person just did something
    // to it. A terminal also answers the program's questions on its own --
    // what kind it is, where the cursor is, what colour it is -- as it
    // draws, and those answers would go to the owner's pane as typing: a
    // replay after every reconnect types "[?1;2c" at the prompt. The panel's
    // own terminal knows which bytes are a replay; this one knows when the
    // person last touched it, which is the same line drawn from the side
    // that can see it.
    let touched = 0
    const touch = () => {
      touched = performance.now()
    }
    const events = ['keydown', 'mousedown', 'mouseup', 'mousemove', 'wheel', 'paste', 'compositionend', 'input', 'touchend'] as const
    for (const e of events) el.addEventListener(e, touch, { capture: true, passive: true })
    // Binary input is bytes, not characters: sent, never drawn ahead, as
    // the owner's terminal does.
    const forward = (data: string, predict: boolean) => {
      const ty = typingRef.current
      if (!ty?.enabled || performance.now() - touched > 1000 || isReply(data)) return
      if (ty.send(data) && predict) echo.input(data)
      else echo.reset()
    }
    const dataSub = x.onData((d) => forward(d, true))
    const binarySub = x.onBinary((d) => forward(d, false))
    return () => {
      for (const e of events) el.removeEventListener(e, touch, { capture: true })
      dataSub.dispose()
      binarySub.dispose()
      echo.dispose()
      echoRef.current = null
      x.dispose()
      termRef.current = null
      fitRef.current = null
    }
    // Once: the grid follows through resize, not through a new terminal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [termRef, earlyRef, echoRef])

  useEffect(() => {
    if (termRef.current) termRef.current.options.fontSize = size
  }, [size, termRef])

  // The terminal reads its colours once; a theme switched here or by the
  // system at sunset would otherwise leave a dark grid on a light page.
  useEffect(() => {
    const x = termRef.current
    if (!x || themeTick === 0) return
    x.options.theme = terminalTheme()
    x.options.minimumContrastRatio = terminalMinContrast()
  }, [themeTick, termRef])

  const enabled = typing?.enabled === true
  useEffect(() => {
    const x = termRef.current
    if (!x) return
    x.options.disableStdin = !enabled
    x.options.cursorBlink = enabled
    if (!enabled) x.blur()
  }, [enabled, termRef])

  // Holding the grid: measure this window in cells and say so whenever it
  // changes. The server applies it; the size that comes back resizes the
  // terminal, so what is drawn is always the session's, never a guess.
  useEffect(() => {
    if (!controlling) return
    const el = pan.current
    if (!el) return
    let frame = 0
    let last = ''
    const measure = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const dims = fitRef.current?.proposeDimensions()
        if (!dims || !(dims.cols > 0) || !(dims.rows > 0)) return
        const key = `${dims.cols}x${dims.rows}`
        if (key === last) return
        last = key
        onFitRef.current(dims.cols, dims.rows)
      })
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => {
      cancelAnimationFrame(frame)
      ro.disconnect()
    }
  }, [controlling, size])

  const bg = terminalTheme().background
  const stage = !phone && !controlling
  const desk = !phone
  // One tree for every shape, so the terminal is never re-mounted when a
  // window crosses the width or the grid changes hands: only the classes
  // around it change.
  return (
    <div ref={box} className="flex min-h-0 flex-1 flex-col">
      {phone && !controlling && (
        /* What the screen is, and the one control that is about it, in a
           strip of its own: floating over the output it covered the line
           being read. */
        <div className="relative z-[1] flex h-10 shrink-0 items-center justify-between border-b border-hairline px-3" style={{ background: bg }}>
          <span className="font-mono text-vp-xs text-ink-3 tabular-nums" data-testid="guest-grid">
            {grid ? `${grid.cols}×${grid.rows}` : ''}
          </span>
          <button
            type="button"
            onClick={() => setFitted(!fitted)}
            aria-pressed={fitted}
            className="vp-press -mr-2 flex h-10 items-center gap-1.5 px-2 text-vp-xs font-medium text-ink-2"
          >
            {fitted ? <Maximize2 size={13} aria-hidden="true" /> : <Minimize2 size={13} aria-hidden="true" />}
            {t(fitted ? 'collab.g.actual' : 'collab.g.fit')}
          </button>
        </div>
      )}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={pan}
          data-testid="guest-pan"
          data-controlling={controlling}
          className={`relative z-[1] min-h-0 flex-1 transition-[filter,opacity] duration-300 ease-vp ${controlling ? 'overflow-hidden' : 'overflow-auto'} ${
            desk ? 'flex flex-col items-center px-6 py-3' : ''
          } ${dim ? 'opacity-60 grayscale' : ''}`}
          style={desk ? undefined : { background: bg }}
          onMouseDown={() => {
            if (enabled) termRef.current?.focus()
          }}
        >
          <div className={stage ? 'my-auto flex w-max max-w-full shrink-0 flex-col gap-3' : controlling ? 'my-auto h-full w-full' : 'w-max min-w-full'}>
            <div
              className={
                controlling
                  ? desk
                    ? 'vp-guest-window flex h-full w-full flex-col overflow-hidden rounded-vp-lg border border-hairline p-3'
                    : 'flex h-full w-full flex-col p-2'
                  : phone
                    ? 'flex w-max flex-col px-2 py-2'
                    : 'vp-guest-rise vp-guest-window w-max overflow-hidden rounded-vp-lg border border-hairline'
              }
              style={desk ? { background: bg } : undefined}
              data-testid="guest-window"
              data-waiting={waiting}
            >
              <div
                className={controlling ? 'min-h-0 flex-1' : phone ? '' : 'px-5 py-4'}
                data-testid="guest-screen"
                data-typing={enabled}
              >
                <div ref={host} className={controlling ? 'h-full w-full' : ''} />
              </div>
            </div>
            {stage && children}
          </div>
        </div>
        {(exited || note) && (
          <div className="pointer-events-none absolute inset-x-0 top-3 z-10 flex justify-center px-4">
            <span
              key={note ?? 'exited'}
              data-testid={note ? 'guest-flash' : 'guest-exited'}
              role="status"
              className="vp-panel-in rounded-full border border-hairline bg-surface/90 px-3 py-1 text-center text-vp-sm text-ink-2 shadow-sm vp-blur"
            >
              {t(note ?? 'collab.g.exited')}
            </span>
          </div>
        )}
      </div>
      {!stage && <div className={`relative z-[1] ${desk ? 'px-6 pb-3' : ''}`}>{children}</div>}
    </div>
  )
}

/**
 * The strip under the screen: a card of its own under the window on a
 * desktop, the foot of the page on a phone. A waiting agent colours its top edge, which is the
 * edge that touches the question.
 */
function Dock({ children, tone }: { children: React.ReactNode; tone?: 'waiting' }) {
  return (
    <div
      data-testid="guest-dock"
      className="vp-guest-rise flex shrink-0 flex-col gap-2 border-t px-3 py-2.5 transition-[border-color] duration-300 ease-vp [--vp-safe-pad:0.625rem] vp-blur vp-safe-bottom sm:w-0 sm:min-w-full sm:rounded-vp-lg sm:border sm:bg-surface sm:px-4 sm:py-3 sm:shadow-sm"
      style={{ borderColor: tone === 'waiting' ? 'var(--vp-state-waiting)' : 'var(--vp-hairline)' }}
    >
      {children}
    </div>
  )
}

const REFUSAL: Record<string, Key> = {
  busy: 'collab.g.busy',
  queue: 'collab.g.queue',
  text: 'collab.g.badText',
  long: 'collab.g.tooLong',
  slow: 'collab.g.slow',
  away: 'collab.g.away',
  exited: 'collab.g.exited',
}

function refusal(err: unknown): Key {
  const c = err instanceof GuestError ? err.code : ''
  return REFUSAL[c] ?? (c === 'network' ? 'collab.g.reconnecting' : 'collab.g.notSent')
}

/** What a drive seat's keys type: the bytes a keyboard sends for them. */
const RAW_KEYS: Record<string, string> = {
  esc: '\x1b',
  tab: '\t',
  up: '\x1b[A',
  down: '\x1b[B',
  enter: '\r',
  '1': '1',
  '2': '2',
  '3': '3',
  y: 'y',
  n: 'n',
}

/** Whether the main pointer is a finger. */
function coarse(): boolean {
  return window.matchMedia?.('(pointer: coarse)').matches ?? false
}

/** A line of feedback that goes away by itself. */
function useNote(): [Key | null, (k: Key) => void] {
  const [note, setNote] = useState<Key | null>(null)
  const timer = useRef(0)
  useEffect(() => () => clearTimeout(timer.current), [])
  return [
    note,
    (k) => {
      setNote(k)
      clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setNote(null), 3000)
    },
  ]
}

/**
 * The keys an agent's menu takes, and Stop.
 *
 * Agent-agnostic on purpose: the menu is the agent's own, drawn on the screen
 * above, and these are the keys every one of them answers to. They exist only
 * while the session is waiting, because an arrow and a return at an idle
 * prompt re-send the last message; the rest of the time the dock is one line
 * and Stop. Stop always works. The server holds the same rule; this only
 * keeps the page from offering what would be refused.
 */
function Keys({
  transport,
  seat,
  state,
  exited,
  raw,
}: {
  transport: GuestTransport
  seat: string
  state: SessionState
  exited: boolean
  /** A drive seat's keyboard: the keys are typed, at any time. */
  raw?: (data: string) => boolean
}) {
  const [note, say] = useNote()
  const waiting = state === 'waiting' && !exited
  // A drive seat can type anything at any time, so its keys are always out;
  // the menu rule is for the seats whose keys are all they have.
  const open = raw ? !exited : waiting
  const press = (k: string) => {
    if (raw && k in RAW_KEYS) {
      if (!raw(RAW_KEYS[k])) say('collab.g.notSent')
      return
    }
    transport.key(seat, k).catch((err: unknown) => say(refusal(err)))
  }
  const key = (label: React.ReactNode, name: string, wide = false) => (
    <button
      type="button"
      key={name}
      aria-label={name}
      tabIndex={open ? 0 : -1}
      data-testid={`guest-key-${name}`}
      onClick={() => press(name)}
      className={`vp-keycap flex h-11 min-w-0 items-center justify-center font-mono text-vp-sm font-medium text-ink sm:h-9 sm:max-w-12 sm:flex-1 ${wide ? 'col-span-3 sm:col-span-1' : ''}`}
    >
      {label}
    </button>
  )
  return (
    <div>
      <div className="flex items-center gap-2 px-0.5">
        {note ? (
          <span className="min-w-0 truncate text-vp-sm text-ink-2" role="status" data-testid="guest-note">
            {t(note)}
          </span>
        ) : waiting ? (
          <span className="flex min-w-0 items-center gap-1.5 text-vp-sm font-medium" style={{ color: 'var(--ui-warn-ink)' }}>
            <StateDot state="waiting" size={9} />
            {t('collab.g.waiting')}
          </span>
        ) : (
          <span className="flex min-w-0 items-center gap-1.5 text-vp-sm text-ink-2">
            <StateDot state={state === 'working' && !exited ? 'working' : 'done'} exited={exited} size={9} />
            {t(exited ? 'collab.g.exited' : state === 'working' ? 'collab.g.running' : 'collab.g.idle')}
          </span>
        )}
        <button
          type="button"
          data-testid="guest-stop"
          disabled={exited}
          onClick={() => press('stop')}
          className="vp-keycap ml-auto flex h-10 shrink-0 items-center gap-2 px-3 text-vp-sm leading-none font-medium text-danger-ink disabled:opacity-50 sm:h-8"
        >
          {/* No key name: Stop is the agent's own interrupt key, Escape for
              most and Ctrl-C for a shell, and the guest need not know which. */}
          <Square size={11} aria-hidden="true" className="fill-current" />
          <span className="leading-none">{t('collab.g.stop')}</span>
        </button>
      </div>
      <div className="vp-fold" data-open={open} aria-hidden={!open} data-testid="guest-keys">
        <div className="vp-fold-inner">
          {/* A phone gets two rows, moving and answering, so no key is
              narrower than a finger; a wider screen gets one. */}
          <div className="grid grid-cols-5 gap-1.5 pt-2 sm:flex sm:items-center">
            {raw && key('esc', 'esc')}
            {raw && key('tab', 'tab')}
            {key(<ArrowUp size={15} />, 'up')}
            {key(<ArrowDown size={15} />, 'down')}
            {key(<CornerDownLeft size={15} />, 'enter', !raw)}
            <span className="mx-0.5 hidden h-5 w-px shrink-0 bg-hairline sm:block" />
            {key('1', '1')}
            {key('2', '2')}
            {key('3', '3')}
            {key('y', 'y')}
            {key('n', 'n')}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * What the guest writes. For propose: what became of the last line, the
 * ones before it on request, and the box. For drive: the box, and the last
 * line sent; while the owner is away and the seat is "only while I am
 * here", the box says so and takes nothing.
 */
function Compose({
  transport,
  seat,
  drive,
  shut,
  proposals,
  text,
  setText,
}: {
  transport: GuestTransport
  seat: string
  drive: boolean
  text: string
  setText: (v: string) => void
  /** Why the box takes nothing now, or null: the session ended, or a
   *  co-drive seat's owner is away. */
  shut: Key | null
  proposals: ProposalView[]
}) {
  const away = shut !== null
  const [busy, setBusy] = useState(false)
  const [all, setAll] = useState(false)
  const field = useRef<HTMLTextAreaElement>(null)
  // As tall as what is in it, up to five lines: a suggestion can be more
  // than one line, and a box that hid the second was one that flattened it.
  const grow = useCallback(() => {
    const el = field.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 5 * 22 + 12)}px`
  }, [])
  useLayoutEffect(grow, [grow, text])
  // The box is first laid out before the window above it has its width, so
  // a placeholder measured then wraps to five lines and stays five lines.
  useEffect(() => {
    const el = field.current
    if (!el) return
    let w = el.clientWidth
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === w) return
      w = el.clientWidth
      grow()
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [grow])
  const [note, say] = useNote()
  const [last, setLast] = useState('')
  const send = () => {
    const v = text.trim()
    if (!v || busy || away) return
    setBusy(true)
    ;(drive ? transport.send(seat, v) : transport.propose(seat, v))
      .then(() => {
        setText('')
        if (drive) setLast(v)
      })
      .catch((err: unknown) => say(refusal(err)))
      .finally(() => setBusy(false))
  }
  const recent = proposals.slice(-3)
  const latest = recent[recent.length - 1]
  const earlier = recent.slice(0, -1)
  return (
    <div className="flex flex-col">
      {/* What happened to what you wrote: the last one, and the two before it
          on request. A transcript would be a second screen beside the real one. */}
      {!drive && earlier.length > 0 && (
        <div className="vp-fold" data-open={all}>
          <div className="vp-fold-inner">
            <ul className="flex flex-col gap-1 pb-1">
              {earlier.map((m) => (
                <MineRow key={m.id} m={m} />
              ))}
            </ul>
          </div>
        </div>
      )}
      {!drive && latest && (
        <div className="flex items-center gap-2 pb-2">
          <ul className="min-w-0 flex-1">
            <MineRow key={latest.id} m={latest} />
          </ul>
          {earlier.length > 0 && (
            <button
              type="button"
              aria-expanded={all}
              onClick={() => setAll(!all)}
              className="vp-press flex shrink-0 items-center gap-0.5 rounded-md px-1 text-vp-xs text-ink-3 hover:text-ink-2"
            >
              {t('collab.g.earlier', { n: earlier.length })}
              <ChevronUp size={12} aria-hidden="true" className={`transition-transform duration-200 ease-vp ${all ? '' : 'rotate-180'}`} />
            </button>
          )}
        </div>
      )}
      {drive && last && !note && (
        <p className="truncate pb-2 text-vp-sm text-ink-3" data-testid="guest-typed">
          {t('collab.g.typed', { text: safeText(last) })}
        </p>
      )}
      {!note && text.length > MAX_TEXT - 200 && (
        <p className="tabular pb-2 text-right text-vp-xs text-ink-3" data-testid="guest-count">
          {text.length} / {MAX_TEXT}
        </p>
      )}
      {note && (
        <p className="pb-2 text-vp-sm text-danger-ink" role="alert" data-testid="guest-compose-note">
          {t(note)}
        </p>
      )}
      <div
        className={`flex min-h-10 items-end gap-1 rounded-vp-lg border border-hairline-strong bg-bg py-0.5 pr-0.5 pl-3.5 transition-colors duration-150 ease-vp focus-within:border-accent ${
          away ? 'opacity-60' : ''
        }`}
      >
        <textarea
          ref={field}
          value={text}
          rows={1}
          onChange={(ev) => setText(ev.target.value)}
          onKeyDown={(ev) => {
            // Enter sends where there is a Shift key to make a new line with;
            // under a finger Enter is the new line, and the button sends.
            if (isEnter(ev) && !ev.shiftKey && !coarse()) {
              ev.preventDefault()
              send()
            }
          }}
          disabled={away}
          maxLength={MAX_TEXT}
          data-testid="guest-input"
          placeholder={t(shut ?? (drive ? 'collab.g.drivePlaceholder' : 'collab.g.placeholder'))}
          className="vp-compose-field min-w-0 flex-1 resize-none self-center border-0 bg-transparent py-2 text-vp-md leading-[22px] text-ink outline-none placeholder:text-ink-3"
        />
        <button
          type="button"
          onClick={send}
          disabled={!text.trim() || busy || away}
          aria-label={t('collab.send')}
          data-testid="guest-send"
          className="vp-primary size-8 shrink-0 rounded-full px-0 disabled:opacity-40 [@media(pointer:coarse)]:size-11"
        >
          <Send size={14} />
        </button>
      </div>
    </div>
  )
}

function MineRow({ m }: { m: ProposalView }) {
  return (
    <li className="flex min-w-0 items-center gap-2 text-vp-sm" data-testid="guest-proposal" data-state={m.state}>
      <span className={`min-w-0 flex-1 truncate ${m.state === 'rejected' ? 'text-ink-3 line-through decoration-ink-3/50' : 'text-ink-2'}`}>
        {safeText(m.text)}
      </span>
      <span
        className="flex shrink-0 items-center gap-1 text-vp-xs"
        style={{
          color: m.state === 'pending' ? 'var(--ui-warn-ink)' : m.state === 'sent' ? 'var(--ui-done-ink)' : 'var(--vp-ink-3)',
        }}
      >
        {m.state === 'pending' ? <Clock size={12} /> : m.state === 'sent' ? <Check size={12} /> : <X size={12} />}
        {t(m.state === 'pending' ? 'collab.g.pending' : m.state === 'sent' ? 'collab.g.sent' : 'collab.g.rejected')}
      </span>
    </li>
  )
}

/** The status's agent, if it is one the page knows how to draw ahead for. */
function echoAgentOf(v: string | undefined): EchoAgent | null {
  return v === 'claude' || v === 'codex' || v === 'opencode' || v === 'agy' || v === 'omp' ? v : null
}
