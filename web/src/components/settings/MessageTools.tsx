import { useEffect, useState } from 'react'
import { api } from '../../protocol/api'
import type { MessageToolsStatus } from '../../protocol/wire'
import { t } from '../../i18n'
import { Section } from './parts'

/**
 * What the panel writes into an agent's home so that sessions can write to
 * each other (docs/messages.md, "Installing"). The hooks already tell each
 * agent who it is and when a message arrives; these are the two things a
 * hook cannot do. Each row names the file it writes, as TuneClaude does,
 * because it is another tool's file.
 */
export function MessageTools() {
  const [st, setSt] = useState<MessageToolsStatus | null>(null)
  const [busy, setBusy] = useState('')
  const [err, setErr] = useState('')

  useEffect(() => {
    api
      .messageTools()
      .then(setSt)
      .catch((e: unknown) => setErr(String(e)))
  }, [])

  const set = (item: 'codex-mcp' | 'claude-own-tools', on: boolean) => {
    setBusy(item)
    setErr('')
    api
      .setMessageTool(item, on)
      .then(setSt)
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(''))
  }

  return (
    <Section id="msgtools" title={t('msgtools.title')}>
      <p className="mb-3 text-vp-sm text-ink-2">{t('msgtools.what')}</p>
      {!st ? (
        <p className="text-vp-sm text-ink-3">{err || t('tune.loading')}</p>
      ) : (
        <ul className="rounded-vp border border-hairline text-vp-sm">
          <Row
            testid="msgtools-codex"
            on={st.codexMcp.installed}
            name={t('msgtools.codex')}
            what={t('msgtools.codexWhat')}
            file={st.codexMcp.path || '~/.codex/config.toml'}
            note={st.codexMcp.stale ? t('msgtools.stale') : st.codexMcp.foreign ? t('msgtools.foreign') : ''}
            busy={busy === 'codex-mcp'}
            onSet={(on) => set('codex-mcp', on)}
            again={st.codexMcp.installed && st.codexMcp.stale}
          />
          <Row
            testid="msgtools-claude"
            on={st.claudeDenied.length === 2}
            name={t('msgtools.claude')}
            what={t('msgtools.claudeWhat')}
            cost={t('msgtools.claudeCost')}
            file={st.claudePath || '~/.claude/settings.json'}
            note={st.claudeError ?? (st.claudeDenied.length > 0 && st.claudeByPanel.length === 0 ? t('msgtools.claudeYours') : '')}
            busy={busy === 'claude-own-tools'}
            onSet={(on) => set('claude-own-tools', on)}
            // Off takes back only what the panel added: with nothing of the
            // panel's there, there is nothing for the button to do.
            offDisabled={st.claudeByPanel.length === 0}
          />
        </ul>
      )}
      {err && st && (
        <p className="mt-2 text-vp-sm text-state-waiting" role="alert">
          {err}
        </p>
      )}
    </Section>
  )
}

function Row({
  testid,
  on,
  name,
  what,
  cost,
  file,
  note,
  busy,
  onSet,
  again,
  offDisabled,
}: {
  testid: string
  on: boolean
  name: string
  what: string
  cost?: string
  file: string
  note: string
  busy: boolean
  onSet: (on: boolean) => void
  again?: boolean
  offDisabled?: boolean
}) {
  return (
    <li className="flex gap-2 border-b border-hairline px-3 py-2 last:border-0" data-testid={testid} data-on={on ? '1' : '0'}>
      {/* Shape as well as colour (red line 4): a tick when it is written. */}
      <span aria-hidden className={`shrink-0 leading-5 ${on ? 'text-state-done' : 'text-ink-3'}`}>
        {on ? '✓' : '○'}
      </span>
      <div className="min-w-0 flex-1">
        {/* The button stays on the name's line at every width: wrapped
            under a long name on a phone it read as belonging to the text
            below it. */}
        <div className="flex items-start justify-between gap-3">
          <span className="min-w-0 font-medium text-ink">{name}</span>
          <span className="flex shrink-0 flex-wrap justify-end gap-2">
            {again && (
              <button type="button" className="vp-press rounded-vp border border-hairline px-2.5 py-1 text-vp-sm text-ink-2 transition-colors duration-200 ease-vp hover:bg-surface-2 hover:text-ink disabled:opacity-50" disabled={busy} onClick={() => onSet(true)} data-testid={`${testid}-again`}>
                {t('msgtools.again')}
              </button>
            )}
            <button
              type="button"
              className={on ? 'vp-press rounded-vp border border-hairline px-2.5 py-1 text-vp-sm text-ink-2 transition-colors duration-200 ease-vp hover:bg-surface-2 hover:text-ink disabled:opacity-50' : 'vp-primary rounded-vp bg-accent px-2.5 py-1 text-vp-sm font-medium text-accent-ink transition-opacity duration-200 ease-vp disabled:opacity-40'}
              disabled={busy || (on && offDisabled)}
              onClick={() => onSet(!on)}
              data-testid={`${testid}-toggle`}
            >
              {busy ? t('msgtools.busy') : on ? t('msgtools.off') : t('msgtools.on')}
            </button>
          </span>
        </div>
        <div className="mt-0.5 text-ink-2">{what}</div>
        {cost && <div className="mt-0.5 text-ink-2">{cost}</div>}
        <code className="mt-0.5 block font-mono text-vp-xs break-all text-ink-3">{file}</code>
        {note && <div className="mt-0.5 text-vp-xs text-state-waiting">{note}</div>}
      </div>
    </li>
  )
}
