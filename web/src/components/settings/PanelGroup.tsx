import { EnvSettings } from './EnvSettings'
import { TimeZone } from './TimeZone'
import { StorageSettings } from './StorageSettings'
import { RestartPanel } from './RestartPanel'
import type { FleetInfo, SettingsInfo } from '../../protocol/wire'
import { t, useLang } from '../../i18n'
import { safeText } from '../text'
import { formatBytes } from '../bytes'
import { UpdateSection } from '../UpdateSection'
import { Fold, Row, Section } from './parts'

function duration(seconds: number): string {
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (d > 0) return t('dur.dayHour', { d, h })
  if (h > 0) return t('dur.hourMin', { h, m })
  return t('dur.minSec', { m, s: seconds % 60 })
}

/** Two weeks, matching the window the server logs a warning in. */
const CERT_WARN_MS = 14 * 24 * 60 * 60 * 1000

function certLabel(unixSeconds: number): string {
  const at = new Date(unixSeconds * 1000)
  const left = at.getTime() - Date.now()
  if (left <= 0) return t('set.certExpired', { date: at.toLocaleDateString() })
  const days = Math.floor(left / 86_400_000)
  return days === 1
    ? t('set.certLeftOne', { date: at.toLocaleDateString() })
    : t('set.certLeft', { date: at.toLocaleDateString(), n: days })
}

function certTone(unixSeconds: number): 'normal' | 'warn' | 'bad' {
  const left = unixSeconds * 1000 - Date.now()
  if (left <= 0) return 'bad'
  return left < CERT_WARN_MS ? 'warn' : 'normal'
}

/**
 * Facts about this installation, and the one action that changes them.
 *
 * Read-only for anything that lives in a flag: the panel is started by a
 * systemd unit or a compose file, and a setting that could be changed in two
 * places is a setting that disagrees with itself after the next restart.
 *
 * `info` is null until the first poll answers, which is why the status block is
 * conditional and the update block is not — one of them is a view of the
 * server and the other is a button.
 *
 * What is kept in the browser — theme, screen, keys, renderer — moved to its
 * own group (DeviceGroup). The time zone, the environment file and the restart
 * are folded under one heading: each is set once, at install, and the three
 * are one sentence ("these take effect on the next start", then the button).
 */
export function PanelGroup({ info }: { info: SettingsInfo | null }) {
  return (
    <>
      <Section id="update" title={t('upd.title')}>
        <UpdateSection />
      </Section>
      {info && (
        <Section id="status" title={t('set.status')}>
          <div data-testid="settings-status">
            <Row label={t('set.version')} value={`${info.version} (${info.commit})`} />
            <Row label={t('set.uptime')} value={duration(info.uptime)} />
            <Row
              label={t('set.sessions')}
              value={t('set.sessionsValue', { n: info.sessions, v: info.tmuxVersion, m: info.attached })}
            />
            <Row label={t('set.viewers')} value={String(info.viewers)} />
            <Row label={t('set.socket')} value={info.tmuxSocket} />
            {/* The half of an upgrade nothing else can see.
                `vibepanel doctor` reports this too, and nobody runs doctor after a
                `systemctl restart`. This is where a person looks instead, and the
                cost of the remedy is stated with it rather than after they have
                typed it: kill-server ends every session on the socket. */}
            {(info.tmuxConfigStale || info.tmuxConfigUnknown) && (
              <div
                data-testid="tmux-config-stale"
                className="border-t border-hairline py-2 text-vp-base leading-relaxed text-warn-ink"
              >
                <span className="mr-1 text-ink-2">{t('set.tmuxConfigLabel')}</span>
                {info.tmuxConfigStale ? t('set.tmuxConfigStale') : t('set.tmuxConfigUnknown')}
                {info.tmuxConfigStale && (
                  <code className="mt-1 block font-mono text-vp-sm text-ink">
                    tmux -L {safeText(info.tmuxSocket)} kill-server
                  </code>
                )}
              </div>
            )}
            <Row label={t('set.data')} value={`${info.dataDir} · ${formatBytes(info.dbBytes)}`} />
            <Row label={t('set.listening')} value={`${info.addr} → ${info.url}`} />
            <Row
              label={t('set.tls')}
              value={info.tlsMode === 'off' ? t('env.tlsOff') : `${info.tlsMode} · ${info.domain}`}
            />
            {/* A certificate nobody renewed does not announce itself; it simply
                stops working one morning. The panel warns in its log as the date
                approaches, but a log on a machine nobody reads is not where this
                should first be noticed. */}
            {info.certExpiry !== undefined && (
              <Row
                label={t('set.cert')}
                value={certLabel(info.certExpiry)}
                tone={certTone(info.certExpiry)}
              />
            )}
            <Row
              label={t('set.access')}
              value={info.allowAll ? t('set.accessAny') : t('set.accessRestricted')}
            />
            <Row label={t('set.signedIn')} value={info.username} />
          </div>
        </Section>
      )}
      {info?.fleet && <FleetSection fleet={info.fleet} />}
      <StorageSettings />
      <Fold id="startup" title={t('set.foldStartup')} sections={['timezone', 'env', 'restart']}>
        <TimeZone info={info} />
        <EnvSettings />
        <RestartPanel />
      </Fold>
    </>
  )
}

/**
 * What the machine's host gave this panel, when it is one of several on one
 * machine. Read-only: it is decided in the host's profile for this instance,
 * not here, and a control here would be one that disagrees with the host after
 * its next apply.
 */
function FleetSection({ fleet }: { fleet: FleetInfo }) {
  const lang = useLang()
  return (
    <Section id="fleet" title={t('set.fleet')}>
      <div data-testid="settings-fleet">
        <p className="mb-2 text-vp-sm text-ink-2">
          {t('set.fleetWho', { name: safeText(fleet.instance), preset: safeText(fleet.preset) })}
        </p>
        <ul className="m-0 list-none p-0">
          {fleet.lines.map((l) => (
            <li
              key={`${l.kind}:${l.name}`}
              data-kind={l.kind}
              className="border-b border-hairline py-1.5 text-vp-base text-ink last:border-0"
            >
              {safeText(lang === 'zh' ? l.zh : l.en)}
            </li>
          ))}
        </ul>
      </div>
    </Section>
  )
}
