import type { FleetInfo } from '../../protocol/wire'
import { t, useLang } from '../../i18n'
import { safeText } from '../text'
import { Section } from './parts'

/**
 * What the machine's host gave this panel, when it is one of several on one
 * machine. Read-only: it is decided in the host's profile for this instance,
 * not here, and a control here would be one that disagrees with the host after
 * its next apply.
 */
export function FleetSection({ fleet }: { fleet: FleetInfo }) {
  const lang = useLang()
  return (
    <Section id="fleet" title={t('set.fleet')}>
      <div data-testid="settings-fleet">
        {fleet.error ? (
          // Said, rather than the section left out: an unreadable grants
          // file looked exactly like a panel outside a fleet, while its
          // sessions started without the host's accounts and proxy.
          <p className="mb-2 text-vp-sm text-danger-ink" data-testid="settings-fleet-error">
            {t('set.fleetError', { why: safeText(fleet.error) })}
          </p>
        ) : (
          <p className="mb-2 text-vp-sm text-ink-2">
            {t('set.fleetWho', { name: safeText(fleet.instance), preset: safeText(fleet.preset) })}
          </p>
        )}
        <ul className="m-0 list-none p-0">
          {fleet.lines.map((l, i) => (
            <li
              // Two lines may share a kind and a name (an account's use and
              // its note); the index keeps their keys apart.
              key={`${i}:${l.kind}:${l.name}`}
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
