import { useCallback, useEffect, useRef, useState } from 'react'

import { api, errorText } from '../../protocol/api'
import type { Device } from '../../protocol/wire'
import { t, useLang } from '../../i18n'
import { safeText } from '../text'
import { DeviceIcon } from '../devices/DeviceIcon'
import { onDevicesChanged } from '../devices/changed'
import { ACTIVE_WITHIN, deviceMethod, deviceName } from '../devices/words'
import { Section } from './parts'
import { ConfirmPress } from './resources/ConfirmPress'
import { afterCollapse, exactTime, shortAgo } from './resources/time'

/**
 * Everything signed in, and the way to put it out.
 *
 * Browsers, API tokens and the command line in one list, because "who can get
 * in right now" is one question and the answer was in three places, one of
 * them the activity log, which cannot say whether a sign-in is still live.
 *
 * Nothing here opens a dialog. Removing is the button pressed twice, as ending
 * a session is: the row already says what it is, and a dialog asking the same
 * thing again is a second thing to read while somebody else is signed in.
 *
 * Tokens are left out of "sign out the others" unless the box is ticked. A
 * browser signs in again; a token is in an agent's configuration, and the
 * agent stops until somebody puts a new one there.
 */
export function DevicesSection() {
  useLang()
  const [devices, setDevices] = useState<Device[] | null>(null)
  const [now, setNow] = useState(0)
  const [error, setError] = useState('')
  const [withTokens, setWithTokens] = useState(false)
  // Rows on their way out, collapsing before the list is read again.
  const [leaving, setLeaving] = useState<Set<string>>(new Set())
  // What the list held when it was first read. A row that is not in it has
  // arrived while somebody was looking, and says so by how it comes in.
  const known = useRef<Set<string> | null>(null)
  const [arrived, setArrived] = useState<Set<string>>(new Set())

  const load = useCallback(async () => {
    try {
      const list = await api.listDevices()
      if (known.current) {
        const fresh = list.filter((d) => !known.current?.has(d.id)).map((d) => d.id)
        if (fresh.length) setArrived((s) => new Set([...s, ...fresh]))
      }
      known.current = new Set(list.map((d) => d.id))
      setDevices(list)
      setNow(Math.floor(Date.now() / 1000))
      setLeaving(new Set())
      setError('')
    } catch (e) {
      setError(errorText(e))
    }
  }, [])
  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0)
    const off = onDevicesChanged(() => void load())
    return () => {
      window.clearTimeout(first)
      off()
    }
  }, [load])

  const remove = async (d: Device) => {
    setError('')
    try {
      await api.removeDevice(d.id)
    } catch (e) {
      setError(errorText(e))
      throw e
    }
    setLeaving((s) => new Set(s).add(d.id))
    await afterCollapse()
    await load()
  }

  const all = devices ?? []
  const others = all.filter((d) => !d.current)
  const programs = others.filter((d) => d.kind !== 'browser')
  const going = withTokens ? others : others.filter((d) => d.kind === 'browser')

  const removeOthers = async () => {
    setError('')
    try {
      await api.removeOtherDevices(withTokens)
    } catch (e) {
      setError(errorText(e))
      throw e
    }
    setLeaving(new Set(going.map((d) => d.id)))
    setWithTokens(false)
    await afterCollapse()
    await load()
  }

  const browsers = all.filter((d) => d.kind === 'browser')
  const row = (d: Device, i: number) => (
    <DeviceRow
      key={d.id}
      device={d}
      now={now}
      leaving={leaving.has(d.id)}
      arrived={arrived.has(d.id)}
      // Going together, a beat apart: one movement down the list rather than
      // six rows vanishing at once.
      delay={leaving.size > 1 ? i * 35 : 0}
      onRemove={() => remove(d)}
    />
  )

  return (
    <Section id="devices" title={t('dev.title')}>
      {error && (
        <p data-testid="devices-error" className="mb-2 text-vp-base text-state-crashed">
          {safeText(error)}
        </p>
      )}
      {devices === null ? (
        <div aria-hidden="true" className="space-y-2 py-1">
          <div className="vp-skeleton h-10 rounded-vp" />
          <div className="vp-skeleton h-10 rounded-vp" />
        </div>
      ) : (
        <div data-testid="devices">
          {browsers.map(row)}
          {programs.length > 0 && (
            <h4 className="mt-3 mb-0.5 text-vp-xs font-medium tracking-wide text-ink-3 uppercase">{t('dev.programs')}</h4>
          )}
          {all.filter((d) => d.kind !== 'browser').map((d, i) => row(d, browsers.length + i))}
        </div>
      )}
      {devices !== null && (
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          {others.length === 0 ? (
            <p data-testid="devices-alone" className="text-vp-sm text-ink-3">
              {t('dev.alone')}
            </p>
          ) : (
            <>
              <ConfirmPress
                testid="devices-remove-others"
                label={t('dev.outAll')}
                armedLabel={t('dev.againAll')}
                armedShort={t('res.confirm.againShort')}
                runningLabel={t('dev.removing')}
                ariaLabel={t('dev.outAll')}
                disabled={going.length === 0}
                act={removeOthers}
              />
              {programs.length > 0 && (
                <label className="flex min-w-0 cursor-pointer items-center gap-2 text-vp-sm text-ink-2">
                  <input
                    type="checkbox"
                    data-testid="devices-with-tokens"
                    checked={withTokens}
                    onChange={(e) => setWithTokens(e.target.checked)}
                  />
                  <span>{t('dev.withTokens')}</span>
                </label>
              )}
            </>
          )}
        </div>
      )}
      {/* Said only once the box is ticked, where it is a consequence and not a lecture. */}
      {withTokens && (
        <div className="vp-device-note">
          <div>
            <p data-testid="devices-token-note" className="pt-2 text-vp-sm text-state-waiting">
              {t('dev.tokensStop')}
            </p>
          </div>
        </div>
      )}
    </Section>
  )
}

function DeviceRow({
  device: d,
  now,
  leaving,
  arrived,
  delay,
  onRemove,
}: {
  device: Device
  now: number
  leaving: boolean
  arrived: boolean
  delay: number
  onRemove: () => Promise<unknown>
}) {
  const browser = d.kind === 'browser'
  const active = d.current || (d.lastSeenAt > 0 && now - d.lastSeenAt <= ACTIVE_WITHIN)
  const name = deviceName(d)
  return (
    <div
      className="vp-collapse vp-device-row"
      data-leaving={leaving}
      data-arrived={arrived || undefined}
      inert={leaving}
      style={delay ? { transitionDelay: `${delay}ms` } : undefined}
    >
      <div>
        <div
          data-testid="device-row"
          data-device={d.id}
          data-kind={d.kind}
          data-current={d.current}
          className="vp-device-line flex items-center gap-2.5 py-2 text-vp-base"
        >
          <DeviceIcon device={d} />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <span data-testid="device-name" className="truncate text-vp-md font-medium text-ink" title={safeText(d.client)}>
                {name}
              </span>
              {d.current && (
                <span data-testid="device-current" className="vp-device-badge shrink-0">
                  {t('dev.this')}
                </span>
              )}
            </div>
            {/* Wraps rather than truncates: the address is what somebody is
                reading this row for, and an IPv6 one is long. */}
            <div className="flex flex-wrap items-center gap-x-2.5 text-vp-sm text-ink-2">
              <span className="tabular break-all" data-testid="device-ip">
                {d.ip || t('dev.noAddress')}
              </span>
              <span data-testid="device-method">{deviceMethod(d)}</span>
              {active ? (
                <span data-testid="device-active" className="inline-flex items-center gap-1 text-state-done">
                  <span aria-hidden="true" className="vp-device-live" />
                  {t('dev.active')}
                </span>
              ) : (
                <span className="tabular text-ink-3" title={exactTime(d.lastSeenAt)}>
                  {d.lastSeenAt ? shortAgo(d.lastSeenAt, now) : t('tok.neverUsed')}
                </span>
              )}
            </div>
          </div>
          {!d.current && (
            <ConfirmPress
              testid="device-remove"
              label={t(browser ? 'dev.out' : 'tok.revoke')}
              armedLabel={t(browser ? 'dev.again' : 'dev.againRevoke')}
              armedShort={t('res.confirm.againShort')}
              runningLabel={t('dev.removing')}
              ariaLabel={`${t(browser ? 'dev.out' : 'tok.revoke')} ${name}`}
              act={onRemove}
            />
          )}
        </div>
      </div>
    </div>
  )
}
