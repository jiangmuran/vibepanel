import { useEffect, useState } from 'react'
import { ArrowUpRight } from 'lucide-react'

import { api } from '../../protocol/api'
import type { AgentsStatus } from '../../protocol/wire'
import { t } from '../../i18n'
import { AGENTS_PATH } from '../../routes'
import { LaunchProfiles } from '../LaunchProfiles'
import { ClaudeAccounts } from '../ClaudeAccounts'
import { StateGlyph, needsYou, stateWord, words } from '../agents/state'
import { Section } from './parts'
import { PasteSettings } from './PasteSettings'
import { ArchiveSettings } from './ArchiveSettings'
import { EphemeralSettings } from './EphemeralSettings'

/**
 * What a session is started with, and what happens around it: the profiles
 * and accounts it launches from, where a pasted image goes, and when an idle
 * project or an ended temporary session is put away.
 */
export function SessionsGroup() {
  return (
    <>
      <Section id="accounts" title={t('acct.title')}>
        <ClaudeAccounts />
      </Section>
      <Section id="profiles" title={t('profile.title')}>
        <LaunchProfiles />
      </Section>
      <PasteSettings />
      <ArchiveSettings />
      <EphemeralSettings />
    </>
  )
}

/**
 * What the panel writes into the agents' own configuration, as one line and
 * the way to the page that holds it (components/agents, docs/agents.md).
 *
 * This was four sections -- the state hooks, Claude Code's settings, the
 * share skill, the two message tools -- each with its own words for
 * "installed". They are one list now, on a page wide enough for it; the
 * section keeps its id so the links that land here ("states are being
 * guessed", the tour) still land on something.
 */
export function AgentsGroup() {
  const [status, setStatus] = useState<AgentsStatus | null>(null)
  useEffect(() => {
    let ignore = false
    api
      .agents()
      .then((s) => {
        if (!ignore) setStatus(s)
      })
      .catch(() => {})
    return () => {
      ignore = true
    }
  }, [])
  const shown = status?.agents.filter((a) => a.detected || a.items.some((i) => i.state !== 'off' && i.state !== 'follows')) ?? []
  const items = shown.flatMap((a) => a.items.filter((i) => i.switch))
  const on = items.filter((i) => i.state === 'on' || i.state === 'blocked').length
  const needs = items.filter((i) => needsYou(i.state)).length
  return (
    <Section id="reporting" title={t('agents.title')}>
      <p className="mb-3 text-vp-base leading-relaxed text-ink-2">{t('agents.why')}</p>
      {status && (
        <ul data-testid="agents-overview" className="mb-3 divide-y divide-hairline rounded-vp border border-hairline">
          {shown.map((a) => (
            <li key={a.id} className="flex min-w-0 items-center gap-2 px-3 py-2">
              <span className="min-w-0 flex-1 truncate text-vp-base text-ink">{a.name}</span>
              <span className="flex shrink-0 items-center gap-1" aria-label={a.items.map((i) => `${words(i).title}: ${stateWord(i.state)}`).join(', ')}>
                {a.items.map((i) => (
                  <span key={i.kind} title={`${words(i).title}: ${stateWord(i.state)}`}>
                    <StateGlyph state={i.state} size={13} />
                  </span>
                ))}
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <a href={AGENTS_PATH} data-testid="agents-open" className="vp-primary text-vp-sm">
          {t('agents.open')}
          <ArrowUpRight size={13} />
        </a>
        {status && (
          <span className="text-vp-sm text-ink-2">
            {t('agents.overview', { n: shown.length, on })}
            {needs > 0 && <span className="text-warn-ink"> · {t('agents.overviewNeeds', { n: needs })}</span>}
          </span>
        )}
      </div>
    </Section>
  )
}
