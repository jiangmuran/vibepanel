import { useEffect, useState } from 'react'

import { api, errorText } from '../../protocol/api'
import type { AuditEntry, SettingsInfo } from '../../protocol/wire'
import { safeText } from '../text'
import { t, tKey, useLang } from '../../i18n'
import { ApiTokens } from '../ApiTokens'
import { useSettingsDirty } from './dirty'
import { DevicesSection } from './Devices'
import { PasskeysSection } from './Passkeys'
import { Section } from './parts'

function auditEventLabel(ev: string): string {
  const exact = tKey(`audit.ev.${ev}`)
  if (exact) return exact
  const dot = ev.indexOf('.')
  if (dot > 0) {
    const pfx = tKey(`audit.pfx.${ev.slice(0, dot)}`)
    if (pfx) return `${pfx} · ${safeText(ev.slice(dot + 1).replaceAll('_', ' '))}`
  }
  return safeText(ev)
}

/**
 * The ways in, and who has come in.
 *
 * Password, passkeys and API tokens are one kind of thing — a credential you
 * make deliberately and revoke one at a time — and reading them together is
 * how somebody notices that one of them opens a terminal and the others open a
 * page. The activity log is under the same name because the question it
 * answers is "has anybody else been in here", which is the question you are
 * already asking when you came to change a password.
 */
export function AccountGroup({ info }: { info: SettingsInfo | null }) {
  return (
    <>
      <PasswordSection />
      {/* Always rendered, usable or not.
        *
        * It used to be `{passkeysUsable && ...}`, so a panel with no domain
        * configured had no passkey section at all and nothing saying why —
        * which is a feature somebody goes looking for, does not find, and
        * reports as missing. The reason is one line and it names the setting. */}
      <PasskeysSection blocker={info?.passkeyReason ?? ''} rpID={info?.domain ?? ''} />
      <DevicesSection />
      <Section id="tokens" title={t('tok.title')}>
        <ApiTokens />
      </Section>
      <AuditSection />
    </>
  )
}

/**
 * Changing the password, which had no way to happen from anywhere.
 *
 * The wizard set one once and nothing could replace it, so the answer to "this
 * leaked" was to stop the panel and edit SQLite by hand.
 *
 * The current password is required, and the server enforces that — a stolen
 * session cookie must not be enough to lock the owner out of their own panel.
 * Every other browser is signed out, because the reason to change a password is
 * that somebody else might have the old one.
 */
function PasswordSection() {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  useSettingsDirty('password', current !== '' || next !== '')

  const submit = async () => {
    setBusy(true)
    setError(null)
    setDone(false)
    try {
      await api.changePassword(current, next)
      setCurrent('')
      setNext('')
      setDone(true)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Section id="password" title={t('set.password')}>
      <p className="mb-2 text-vp-base text-ink-2">
        {t('set.passwordWhy')}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="password"
          data-testid="password-current"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          placeholder={t('set.currentPassword')}
          aria-label={t('set.currentPassword')}
          autoComplete="current-password"
          className="min-w-48 flex-1 rounded-vp border border-hairline bg-surface px-2 py-1.5 text-vp-base text-ink outline-none focus:border-accent"
        />
        <input
          type="password"
          data-testid="password-next"
          value={next}
          onChange={(e) => setNext(e.target.value)}
          placeholder={t('set.newPassword')}
          aria-label={t('set.newPassword')}
          autoComplete="new-password"
          className="min-w-48 flex-1 rounded-vp border border-hairline bg-surface px-2 py-1.5 text-vp-base text-ink outline-none focus:border-accent"
        />
        <button
          type="button"
          data-testid="password-submit"
          disabled={busy || !current || !next}
          onClick={() => void submit()}
          className="vp-primary rounded-vp bg-accent px-3 py-1.5 text-vp-base font-medium text-accent-ink transition-opacity duration-200 ease-vp disabled:opacity-40"
        >
          {busy ? t('set.working') : t('set.change')}
        </button>
      </div>
      {error && (
        <p data-testid="password-error" className="mt-2 text-vp-base text-state-crashed">
          {error}
        </p>
      )}
      {done && (
        <p data-testid="password-done" className="mt-2 text-vp-base text-state-done">
          {t('settings.passwordChanged')}
        </p>
      )}
    </Section>
  )
}

function AuditSection() {
  useLang()
  const [entries, setEntries] = useState<AuditEntry[]>([])

  useEffect(() => {
    let ignore = false
    api
      .audit()
      .then((a) => {
        if (!ignore) setEntries(a)
      })
      .catch(() => {
        /* the section simply stays empty */
      })
    return () => {
      ignore = true
    }
  }, [])

  if (entries.length === 0) return null

  return (
    <Section id="activity" title={t('set.activity')}>
      {/* overflow-y-auto is enough, and that is not obvious.

          The rows were 408px of fixed columns in a dialog about 256 wide on a
          320px phone, and they were still reachable: CSS computes
          `overflow-x: visible` to `auto` when the other axis is not visible,
          so asking for vertical scrolling quietly granted horizontal scrolling
          too. They fold to two lines on a narrow section now, so nothing
          should need it; the note stays because a scan for boxes whose
          content does not fit flagged this once, and spelling out
          `overflow-auto` would have changed nothing. */}
      <div data-testid="settings-audit" className="max-h-56 overflow-y-auto">
        {/* Two lines per entry until the section is wide enough for one: as
            four fixed columns on a phone the address and detail were past the
            right edge, so the one part that says *where from* was the part
            nobody saw. */}
        {entries.map((e, i) => (
          <div
            key={i}
            className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 border-b border-hairline py-1.5 text-vp-sm last:border-0 @lg:flex @lg:items-baseline @lg:gap-2 @lg:border-0 @lg:py-0.5"
          >
            <span className="tabular order-2 text-right text-ink-2 @lg:order-none @lg:w-32 @lg:shrink-0 @lg:text-left">
              {new Date(e.at * 1000).toLocaleString()}
            </span>
            <span className="order-1 truncate text-ink @lg:order-none @lg:w-40 @lg:shrink-0" title={safeText(e.event)}>
              {auditEventLabel(e.event)}
            </span>
            <span className="order-3 truncate text-ink-2 @lg:order-none @lg:w-24 @lg:shrink-0">{e.username || '—'}</span>
            {/* safeText: a memory row carries a process name, which anything
                running in a session chooses, bidi characters included. */}
            <span className="order-4 min-w-0 truncate text-ink-2 @lg:order-none @lg:flex-1" title={safeText(e.detail)}>
              {e.ip} {safeText(e.detail)}
            </span>
          </div>
        ))}
      </div>
    </Section>
  )
}
