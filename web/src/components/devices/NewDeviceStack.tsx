import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Loader2, ShieldAlert } from 'lucide-react'

import { api, errorText } from '../../protocol/api'
import type { Device } from '../../protocol/wire'
import { t, useLang } from '../../i18n'
import { safeText } from '../text'
import { DeviceIcon } from './DeviceIcon'
import { deviceMethod, deviceName } from './words'

/**
 * Somebody has just come in: a card on every page already open.
 *
 * Not a toast, which goes away on its own -- this is the one moment the owner
 * can do something about a sign-in that was not theirs, and it stays until it
 * is answered. Not a dialog either: it sits over the corner of the terminal
 * and takes neither the focus nor the keyboard from whatever is being typed.
 *
 * Removing it is one press. The card names the device, the address and how it
 * got in; a second question would be asked of somebody in a hurry for a good
 * reason. What the press did is then said in the same card, in the place the
 * buttons were, before it leaves.
 *
 * `narrow` is a phone: the card spans the top, under the header, where a
 * thumb reaches it and the compose box and the keyboard do not cover it.
 */
export function NewDeviceStack({
  devices,
  gone,
  narrow,
  onDone,
  children,
}: {
  devices: Device[]
  /**
   * Other cards that ask the owner something now, in the same column under
   * these: two stacks in one corner were drawn over each other.
   */
  children?: React.ReactNode
  /** Ids among them that are no longer signed in. */
  gone: ReadonlySet<string>
  narrow: boolean
  onDone: (id: string) => void
}) {
  useLang()
  // A phone shows one at a time. Two cards reach down over the close button
  // of whatever sheet is open under them, and one does not; the rest wait
  // their turn and are counted on the one that is showing.
  const waiting = narrow ? Math.max(0, devices.length - 1) : 0
  // The same array while nothing changed: useDeparting compares by identity,
  // and a fresh slice on every render was a render that never ended.
  const asked = useMemo(() => (narrow ? devices.slice(0, 1) : devices), [devices, narrow])
  const shown = useDeparting(asked)
  if (shown.length === 0 && !children) return null
  return (
    <div
      data-testid="new-devices"
      className={`pointer-events-none fixed z-[60] flex flex-col ${
        narrow ? 'vp-device-stack-narrow right-2 left-2' : 'vp-device-stack right-4 w-80 max-w-[calc(100vw-2rem)]'
      }`}
    >
      {shown.map(({ device, leaving }) => (
        <div key={device.id} className="vp-device-slot" data-vp-leaving={leaving ? '' : undefined} inert={leaving}>
          <div>
            <NewDeviceCard
              device={device}
              gone={gone.has(device.id)}
              narrow={narrow}
              waiting={leaving ? 0 : waiting}
              leaving={leaving}
              onDone={() => onDone(device.id)}
            />
          </div>
        </div>
      ))}
      {children}
    </div>
  )
}

/**
 * A press on the card does not take the focus. The card arrives over a
 * terminal somebody is typing into; answering it with the mouse and then
 * typing into nothing was the cost of being warned. The keyboard still reaches
 * both buttons with Tab.
 */
function keepFocus(e: React.MouseEvent) {
  e.preventDefault()
}

/** How long a card says what was done before it goes. */
const DONE_MS = 1400

function NewDeviceCard({
  device: d,
  gone,
  narrow,
  waiting,
  leaving,
  onDone,
}: {
  device: Device
  gone: boolean
  narrow: boolean
  /** How many more are behind this one, on a phone. */
  waiting: number
  leaving: boolean
  onDone: () => void
}) {
  const [pressed, setPhase] = useState<'ask' | 'busy' | 'done'>('ask')
  // Out, whoever did it: this card's own press, the list in Settings, or
  // another page. The card says the same thing for all three.
  const phase = gone ? 'done' : pressed
  const [error, setError] = useState('')
  const browser = d.kind === 'browser'
  const title = t(browser ? 'dev.newBrowser' : 'dev.newToken')
  const done = useRef(onDone)
  useEffect(() => {
    done.current = onDone
  })
  useEffect(() => {
    if (phase !== 'done') return
    const timer = window.setTimeout(() => done.current(), DONE_MS)
    return () => window.clearTimeout(timer)
  }, [phase])

  const remove = async () => {
    setPhase('busy')
    setError('')
    try {
      await api.removeDevice(d.id)
      setPhase('done')
    } catch (e) {
      setError(errorText(e))
      setPhase('ask')
    }
  }

  const heading = (
    // The title is what is announced, once; the rest is read on arrival.
    <header role="alert" className="flex min-w-0 items-center gap-1.5 text-vp-sm font-semibold text-state-waiting">
      <ShieldAlert size={14} aria-hidden="true" className="shrink-0" />
      <span className="truncate">{title}</span>
      {waiting > 0 && (
        <span data-testid="new-device-waiting" className="tabular shrink-0 rounded-full bg-surface-2 px-1.5 text-vp-xs font-medium text-ink-2">
          {t('dev.more', { n: waiting })}
        </span>
      )}
    </header>
  )
  const who = (
    <>
      <div data-testid="new-device-name" className="truncate text-vp-md font-semibold text-ink" title={safeText(d.client)}>
        {deviceName(d)}
      </div>
      <div className={`flex gap-x-2.5 text-vp-sm text-ink-2 ${narrow ? 'min-w-0' : 'flex-wrap'}`}>
        <span className={`tabular ${narrow ? 'truncate' : 'break-all'}`} data-testid="new-device-ip" title={d.ip}>
          {d.ip}
        </span>
        <span className="shrink-0" data-testid="new-device-method">
          {deviceMethod(d)}
        </span>
      </div>
    </>
  )
  const said = (
    <p data-testid="new-device-done" role="status" className="vp-device-said flex h-[var(--vp-control-h)] items-center gap-1.5 text-vp-sm font-medium whitespace-nowrap text-state-done">
      <Check size={14} aria-hidden="true" />
      {t(browser ? 'dev.outDone' : 'dev.revokeDone')}
    </p>
  )
  const answers = (
    <>
      <button
        type="button"
        data-testid="new-device-ok"
        disabled={phase === 'busy'}
        onMouseDown={keepFocus}
        onClick={onDone}
        className="vp-outline text-vp-sm"
      >
        {t('dev.mine')}
      </button>
      <button
        type="button"
        data-testid="new-device-remove"
        disabled={phase === 'busy'}
        onMouseDown={keepFocus}
        onClick={() => void remove()}
        className="vp-outline vp-device-danger text-vp-sm"
      >
        {phase === 'busy' && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
        {t(browser ? 'dev.out' : 'tok.revoke')}
      </button>
    </>
  )
  const failed = error && (
    <p data-testid="new-device-error" className="mt-2 text-vp-sm text-state-crashed">
      {safeText(error)}
    </p>
  )
  const frame = {
    'data-testid': leaving ? 'new-device-leaving' : 'new-device',
    'data-device': d.id,
    'data-kind': d.kind,
    'data-phase': phase,
    'aria-label': title,
  }

  // A phone: one row, the answers beside the device rather than under it.
  // Short enough to stop above the close button of a sheet opened under it.
  if (narrow) {
    return (
      <section {...frame} className="vp-device-card pointer-events-auto vp-solid rounded-vp-lg px-2.5 py-1.5 text-vp-base">
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            {heading}
            {who}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">{phase === 'done' ? said : answers}</div>
        </div>
        {failed}
      </section>
    )
  }
  return (
    <section {...frame} className="vp-device-card pointer-events-auto vp-solid rounded-vp-lg p-3 text-vp-base">
      {heading}
      <div className="mt-2 flex items-center gap-2.5">
        <DeviceIcon device={d} size={32} />
        <div className="min-w-0 flex-1">{who}</div>
      </div>
      <div className="mt-3">
        {phase === 'done' ? said : <div className="flex items-center justify-end gap-1.5">{answers}</div>}
        {failed}
      </div>
    </section>
  )
}

/** Longer than the exit in styles.css (.vp-device-slot). */
const LEAVE_MS = 260

/**
 * The cards to draw: the ones asked for, and for the length of its exit any
 * that has just been answered. The same arrangement ToastStack has, for the
 * same reason -- a thing that vanishes between two frames has no weight.
 */
function useDeparting(devices: Device[]): { device: Device; leaving: boolean }[] {
  const [kept, setKept] = useState<{ device: Device; leaving: boolean }[]>([])
  const [seen, setSeen] = useState(devices)
  if (seen !== devices) {
    setSeen(devices)
    const live = new Set(devices.map((d) => d.id))
    const gone = kept.filter((k) => !live.has(k.device.id)).map((k) => ({ device: k.device, leaving: true }))
    // In the order asked for, with each departing card where it was.
    const next = devices.map((device) => ({ device, leaving: false }))
    for (const g of gone) {
      const at = kept.findIndex((k) => k.device.id === g.device.id)
      next.splice(Math.min(at, next.length), 0, g)
    }
    setKept(next)
  }
  const anyLeaving = kept.some((k) => k.leaving)
  useEffect(() => {
    if (!anyLeaving) return
    const timer = window.setTimeout(() => setKept((list) => list.filter((k) => !k.leaving)), LEAVE_MS)
    return () => window.clearTimeout(timer)
  }, [anyLeaving, kept])
  return kept
}
