import { Suspense, lazy, useEffect, useState } from 'react'
import { Check, Copy } from 'lucide-react'

import { api } from '../../protocol/api'

// Loaded with the group, not the panel: the main bundle has a size it is
// held to, and this section is read once, when somebody sets it up.
const MessageTools = lazy(() => import('./MessageTools').then((m) => ({ default: m.MessageTools })))
import type { HookAgent, HookStatus } from '../../protocol/wire'
import {
  HOOK_AGENTS,
  hookAgentInstalled,
  hookAgentName,
  visibleHookAgents,
} from '../hookAgents'
import { t } from '../../i18n'
import { copyTextInGesture } from '../../clipboard'
import { LaunchProfiles } from '../LaunchProfiles'
import { ClaudeAccounts } from '../ClaudeAccounts'
import { Section } from './parts'
import { TuneClaude } from './TuneClaude'
import { ShareSkillSettings } from './ShareSkillSettings'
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
 * What the panel writes into the agents' own configuration: the hooks that
 * report state, Claude Code's settings, and the share skill.
 *
 * These were the middle of Sessions, between the launch profiles and the
 * paste setting, and made it four screens long. They are one question —
 * "what is the panel allowed to write into my agent's home directory" — and
 * each row of them names a file outside the panel, which nothing else in
 * Sessions does.
 */
export function AgentsGroup() {
  return (
    <>
      <HooksSection />
      <TuneClaude />
      <ShareSkillSettings />
      <Suspense fallback={null}>
        <MessageTools />
      </Suspense>
    </>
  )
}

function HooksSection() {
  const [status, setStatus] = useState<HookStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showSnippet, setShowSnippet] = useState(false)

  useEffect(() => {
    let ignore = false
    api
      .hookStatus()
      .then((h) => {
        if (!ignore) setStatus(h)
      })
      .catch((e: unknown) => {
        if (!ignore) setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      ignore = true
    }
  }, [])

  // Sessions that were already running when this changed are the reason for
  // the notice below. See it for why.
  const [justChanged, setJustChanged] = useState(false)

  /**
   * Tick an agent on or off.
   *
   * Optimistic, and every write through a functional update. Both halves are
   * bugs that were here: the tick did nothing visible until the round trip
   * finished, so a second tick was computed from the list the first one had
   * not yet changed and the first agent was silently dropped; and spreading
   * the `status` this render captured put back a snapshot taken before the
   * request -- pressing Install while a tick was in flight ended with the row
   * saying "not installed" over a file the panel had just written.
   */
  const setAgents = (next: HookAgent[]) => {
    setStatus((cur) => (cur ? { ...cur, agentsShown: next } : cur))
    api
      .setHookAgents(next)
      .then((r) => setStatus((cur) => (cur ? { ...cur, agentsShown: r.agentsShown } : cur)))
      .catch((e: unknown) => {
        setError(e instanceof Error ? e.message : String(e))
        // The optimistic list is now a claim nothing backs. Ask rather than
        // guess which way to put it back.
        api.hookStatus().then(setStatus).catch(() => {})
      })
  }

  const act = async (fn: () => Promise<HookStatus>) => {
    setBusy(true)
    setError(null)
    try {
      setStatus(await fn())
      setJustChanged(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Section id="reporting" title={t('set.reporting')}>
      <p className="mb-3 text-vp-base leading-relaxed text-ink-2">
        {t('set.reportingWhy')}
      </p>

      {error && (
        <p className="mb-2 text-vp-base text-warn-ink">
          {error}
        </p>
      )}

      {status && (
        <div data-testid="hooks-status">
          <div className="overflow-hidden rounded-vp border border-hairline bg-bg/40">
            {visibleHookAgents(status).map((id) => {
              const row = agentRow(id, status)
              return (
                <AgentHooks
                  key={id}
                  label={hookAgentName(id)}
                  value={row.value}
                  file={row.file}
                  installed={row.installed}
                note={row.note}
                busy={busy}
                testid={row.testid}
                onInstall={() => void act(() => api.installHooks(id))}
                onRemove={() => void act(() => api.removeHooks(id))}
              />
            )
          })}
          </div>

          <AgentsShown
            shown={status.agentsShown}
            status={status}
            onChange={setAgents}
          />

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setShowSnippet((v) => !v)}
              data-testid="hooks-preview"
              className="vp-outline text-vp-sm"
            >
              {showSnippet ? t('set.hide') : t('set.showWrites')}
            </button>
          </div>

          {/* An agent reads its hooks when it starts, so changing them does
              nothing to the sessions already open — which, in a panel built
              for a dozen long-lived agents, is all of them. Without this the
              status says "installed", every state stays guessed, and there is
              nothing on screen connecting the two.

              Claude Code's own instruction to itself, in the binary: "Tell the
              user to open `/hooks` once (reloads config) or restart — you
              can't do this yourself; `/hooks` is a user UI menu and opening it
              ends this turn." So the agent will not even be able to explain
              it. */}
          {justChanged && (
            <p data-testid="hooks-restart-note" className="mt-3 text-vp-base leading-relaxed text-ink-2">
              {t('set.hooksRestartBefore')}
              <code className="font-mono">/hooks</code>
              {t('set.hooksRestartAfter')}
            </p>
          )}

          {/* Shown before agreeing, not after. It edits a file that is theirs
              and usually has other things in it — the existing contents are
              merged, every entry is tagged so removing them cannot take
              anyone else's with it, and a backup is written first. */}
          {showSnippet && (
            <div className="mt-3">
              {visibleHookAgents(status).map((id) => {
                const text = agentRow(id, status).snippet
                // opencode has none: the panel writes it a plugin file of its
                // own rather than a block inside a file that is theirs, so
                // there is nothing to read before agreeing to it.
                return text ? <Snippet key={id} label={hookAgentName(id)} text={text} /> : null
              })}
            </div>
          )}
        </div>
      )}
    </Section>
  )
}

/**
 * What one agent's row says: the state, the file it is in, and the text of the
 * snippet if that agent has one.
 *
 * Each of these differs in a way that matters to somebody reading the page --
 * Codex has a trust step, opencode has a whole file rather than a block -- and
 * they used to differ by being five hand-written blocks of JSX. This is the
 * same information with one shape, so a row cannot quietly lose its note.
 */
function agentRow(
  id: HookAgent,
  status: HookStatus,
): { value: string; file: string; installed: boolean; testid: string; note?: string; snippet?: string } {
  switch (id) {
    case 'claude':
      return {
        // "installed", not "reporting". The panel has read a file; it has not
        // heard from anything. Saying "reporting 4 events" the instant the file
        // is written is a claim about behaviour that nothing has checked, and
        // it is wrong for every session that was already running — see the
        // notice below.
        value: status.installed
          ? t('set.installedEvents', { n: status.events.length })
          : t('set.notInstalled'),
        file: status.settingsPath,
        installed: status.installed,
        testid: 'hooks',
        snippet: status.snippet,
      }
    case 'codex':
      return {
        value: status.codexInstalled
          ? t('set.installedHooks', { n: status.codexEvents.length })
          : t('set.notInstalled'),
        file: status.codexPath,
        installed: status.codexInstalled,
        testid: 'codex-hooks',
        // Codex needs one more step than the others: it runs a hook from the
        // user's own hooks.json only after `/hooks` has trusted it. The note is
        // that step until Codex has recorded a decision, and then the count
        // that proves it -- reports arriving is the only thing a file read
        // cannot fake.
        note: codexNote(status),
        snippet: status.codexSnippet,
      }
    // Kimi Code and zcode need no extra step: their hooks run from the
    // user-level file with no trust review.
    case 'kimi':
      return {
        value: status.kimiInstalled
          ? t('set.installedHooks', { n: status.kimiEvents.length })
          : t('set.notInstalled'),
        file: status.kimiPath,
        installed: status.kimiInstalled,
        testid: 'kimi-hooks',
        snippet: status.kimiSnippet,
      }
    case 'zcode':
      return {
        value: status.zcodeInstalled
          ? t('set.installedHooks', { n: status.zcodeEvents.length })
          : t('set.notInstalled'),
        file: status.zcodePath,
        installed: status.zcodeInstalled,
        testid: 'zcode-hooks',
        snippet: status.zcodeSnippet,
      }
    case 'opencode':
      // The one that needs no edit to anybody's config: it auto-discovers
      // every file in its plugin directory, so installing writes a file that
      // did not exist and removing deletes it.
      return {
        value: status.opencodeInstalled ? t('set.installedPlugin') : t('set.notInstalled'),
        file: status.opencodePath,
        installed: status.opencodeInstalled,
        testid: 'opencode-hooks',
      }
    case 'agy':
      // A named hook in ~/.gemini/config/hooks.json: the panel owns one key,
      // so removing it cannot take anybody else's hook with it. agy has no
      // permission-request event, so it reports working and done and the
      // panel reads waiting off the screen.
      return {
        value: status.agyInstalled
          ? t('set.installedHooks', { n: status.agyEvents.length })
          : t('set.notInstalled'),
        file: status.agyPath,
        installed: status.agyInstalled,
        testid: 'agy-hooks',
        snippet: status.agySnippet,
      }
    // pi and omp load every file in their extensions directory, like
    // opencode's plugins: one file of ours, written and deleted whole. Without
    // it the panel reads pi's screen and omp's title.
    case 'pi':
      return {
        value: status.piInstalled ? t('set.installedExtension') : t('set.notInstalled'),
        file: status.piPath,
        installed: status.piInstalled,
        testid: 'pi-hooks',
      }
    case 'omp':
      return {
        value: status.ompInstalled ? t('set.installedExtension') : t('set.notInstalled'),
        file: status.ompPath,
        installed: status.ompInstalled,
        testid: 'omp-hooks',
      }
  }
}

/**
 * Which agents this panel offers.
 *
 * Reported as 「设置里面可以隐藏/配置」: a panel running one agent had five
 * rows of install buttons for other people's tools. Ticks rather than
 * detection, because "is Kimi Code installed on this machine" is a question
 * about a binary that may not be on the panel's PATH at all, and a page that
 * guesses wrong hides the button somebody came here to press.
 *
 * An agent whose hooks are installed keeps its row whatever the tick says, so
 * this cannot be used to lose track of a file the panel has written.
 */
function AgentsShown({
  shown,
  status,
  onChange,
}: {
  shown: HookAgent[]
  status: HookStatus
  onChange: (next: HookAgent[]) => void
}) {
  return (
    <fieldset className="mt-4 border-t border-hairline pt-3" data-testid="hook-agents">
      <legend className="mb-1 text-vp-sm text-ink-2">{t('set.agentsShown')}</legend>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {HOOK_AGENTS.map((a) => {
          const on = shown.includes(a.id)
          return (
            <label key={a.id} className="vp-choice flex items-center gap-1.5 text-vp-base text-ink">
              <input
                type="checkbox"
                checked={on}
                data-testid={`hook-agent-${a.id}`}
                onChange={() => onChange(on ? shown.filter((x) => x !== a.id) : [...shown, a.id])}
              />
              <span>{hookAgentName(a.id)}</span>
              {/* An installed agent is on screen whether or not it is ticked,
                  and saying so is cheaper than leaving somebody to wonder why
                  unticking it changed nothing. */}
              {!on && hookAgentInstalled(status, a.id) && (
                <span className="text-vp-sm text-ink-3">{t('set.agentInstalledAnyway')}</span>
              )}
            </label>
          )
        })}
      </div>
    </fieldset>
  )
}

/** What the Codex row says under its status, in order of what to do next. */
function codexNote(status: HookStatus): string | undefined {
  if (!status.codexInstalled) {
    return status.codexLegacyNotify ? t('set.codexLegacyNotify') : undefined
  }
  const lines: string[] = []
  lines.push(status.codexTrust === 'trusted' ? t('set.codexTrusted') : t('set.codexTrust'))
  if (status.codexSessions > 0) {
    lines.push(t('set.codexReports', { n: status.codexSessions, m: status.codexReporting }))
  }
  return lines.join(' · ')
}

/** One agent's row: what is installed, which file, and the button for it. */
function AgentHooks({
  label,
  value,
  file,
  installed,
  busy,
  testid,
  note,
  onInstall,
  onRemove,
}: {
  label: string
  value: string
  file: string
  installed: boolean
  busy: boolean
  testid: string
  note?: string
  onInstall: () => void
  onRemove: () => void
}) {
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline px-3.5 py-2.5 last:border-b-0"
      data-testid={`${testid}-block`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-vp-base font-medium text-ink">{label}</span>
          <span
            className={`rounded-md px-1.5 py-0.5 text-vp-xs ${
              installed ? 'bg-surface-2 text-done-ink' : 'bg-surface-2 text-ink-2'
            }`}
          >
            {value}
          </span>
        </div>
        <div className="mt-0.5 truncate font-mono text-vp-xs text-ink-3" title={file}>
          {file}
        </div>
        {note && <p className="mt-1 text-vp-sm leading-relaxed text-ink-2">{note}</p>}
      </div>
      <div className="shrink-0">
        {installed ? (
          <button
            type="button"
            disabled={busy}
            data-testid={`${testid}-remove`}
            onClick={onRemove}
            className="vp-outline text-vp-sm"
          >
            {t('set.remove')}
          </button>
        ) : (
          <button
            type="button"
            disabled={busy}
            data-testid={`${testid}-install`}
            onClick={onInstall}
            className="vp-primary text-vp-sm"
          >
            {busy ? t('set.working') : t('set.install')}
          </button>
        )}
      </div>
    </div>
  )
}

function Snippet({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="mb-3">
      <div className="mb-1 flex items-center gap-2">
        <span className="text-vp-sm text-ink-2">{label}</span>
        <button
          type="button"
          onClick={() => {
            copyTextInGesture(text, setCopied)
          }}
          className="vp-control"
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
          <span className="text-vp-xs">{copied ? t('set.copied') : t('set.copy')}</span>
        </button>
      </div>
      <pre className="max-h-56 overflow-auto rounded-vp border border-hairline bg-bg p-2 font-mono text-vp-sm leading-relaxed text-ink">
        {text}
      </pre>
    </div>
  )
}
