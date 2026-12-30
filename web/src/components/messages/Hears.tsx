import { t } from '../../i18n'
import type { MessageHears } from '../../protocol/wire'
import { AGENTS_PATH } from '../../routes'
import { HEARS_ICON, HEARS_TONE, agentName } from './words'

/**
 * Whether this session's agent is told when a message arrives, said before
 * anybody writes to it. The question the first version never answered: it
 * showed "delivered" for a message sitting in the inbox of an agent nothing
 * was ever going to tell.
 */
export function Hears({
  hears,
  agent,
  compact,
}: {
  hears: MessageHears
  agent: string
  compact?: boolean
}) {
  const Icon = HEARS_ICON[hears]
  const name = agentName(agent) || t('msg.untitled')
  if (compact) {
    return (
      <span data-testid="msg-hears" data-hears={hears} className={`inline-flex min-w-0 items-center gap-1 text-vp-xs ${HEARS_TONE[hears]}`}>
        <Icon size={12} aria-hidden="true" className="shrink-0" />
        <span className="truncate">{t(`msg.hears.${hears}`, { agent: name })}</span>
      </span>
    )
  }
  return (
    <div
      data-testid="msg-hears"
      data-hears={hears}
      className={`flex items-start gap-2.5 rounded-vp border px-3 py-2.5 ${hears === 'told' ? 'border-hairline bg-surface' : 'border-hairline-strong bg-surface-2'}`}
    >
      <Icon size={16} aria-hidden="true" className={`mt-0.5 shrink-0 ${HEARS_TONE[hears]}`} />
      <div className="min-w-0 flex-1">
        <p className="text-vp-base font-medium text-ink">{t(`msg.hears.${hears}`, { agent: name })}</p>
        <p className="mt-0.5 text-vp-sm leading-relaxed text-ink-2">{t(`msg.hears.${hears}Help`, { agent: name })}</p>
        {hears === 'silent' && (
          <a href={AGENTS_PATH} data-testid="msg-hears-agents" className="vp-outline mt-2 inline-flex h-8 items-center px-3 text-vp-sm">
            {t('msg.hears.agents')}
          </a>
        )}
      </div>
    </div>
  )
}
