import { useEffect, useState } from 'react'
import { Copy, GripVertical, Pencil, Plus, RotateCcw, Sliders, Trash2, Wand2 } from 'lucide-react'

import { useDragList } from '../hooks/useDragList'

import type { ClaudeAccount, LaunchEnvVar, LaunchProfile } from '../protocol/wire'
import { api } from '../protocol/api'
import { envCount, envTemplateFor, looksSecret, profileLabel } from './profiles'
import { joinArgv, splitArgv } from '../shell'
import { safeText } from './text'
import { askConfirm } from './ask'
import { useSettingsDirty } from './settings/dirty'
import { t, useLang } from '../i18n'

/** What the editor holds while it is open. A profile, before it is a profile. */
interface Draft {
  /** Empty for one that does not exist yet. */
  id: string
  name: string
  command: string
  env: LaunchEnvVar[]
  claudeAccountId: string
}

function draftOf(p: LaunchProfile, id: string, name: string): Draft {
  return {
    id,
    name,
    command: joinArgv(p.command),
    // The values of secrets are not here, because they were never sent. An
    // empty one on the way back means "keep the stored value", which is what
    // stops renaming a profile from wiping every key in it.
    env: p.env.map((v) => ({ ...v })),
    claudeAccountId: p.claudeAccountId ?? '',
  }
}

const EMPTY: Draft = { id: '', name: '', command: '', env: [], claudeAccountId: '' }

/**
 * Making and editing launch profiles.
 *
 * Built-ins are listed with the rest and can now be dragged, edited and taken
 * out, which they could not be: 「自带的几个 agent 没法删啊现在」, and a list you
 * cannot remove anything from is one you are arranging clutter in.
 *
 * They are still Go constants, so their names exist in both languages and a
 * release can correct one. Editing writes a row at the built-in's own id and
 * the row is marked as an override; removing hides it. Both are undone by one
 * button, which is what makes a one-click delete of something you did not
 * create reasonable to offer.
 *
 * Duplicating is still there and is still the better move when what you want
 * is a second configuration rather than a changed one: the copy arrives with
 * the agent's command and the names of the variables it reads already filled
 * in, and empty values, which are not passed to the process at all.
 */
export function LaunchProfiles() {
  useLang()
  const [profiles, setProfiles] = useState<LaunchProfile[]>([])
  const [draft, setDraft] = useState<Draft | null>(null)
  const [error, setError] = useState('')
  useSettingsDirty('profiles', draft !== null)
  // For the account picker and the tag on a row. Fetched again whenever the
  // editor opens: the accounts section above is where one is made, a moment
  // before somebody comes down here to use it.
  const [accounts, setAccounts] = useState<ClaudeAccount[]>([])

  const reload = async () => {
    setProfiles(await api.launchProfiles())
  }

  const loadAccounts = () => {
    api.claudeAccounts().then(setAccounts, () => setAccounts([]))
  }
  useEffect(loadAccounts, [])
  const openEditor = (d: Draft) => {
    loadAccounts()
    setDraft(d)
  }

  const reorderIds = (ids: string[]) => {
    // Redrawn before the request, because the alternative is a list that snaps
    // back to the old order for as long as the round trip takes.
    setProfiles((cur) => ids.map((id) => cur.find((p) => p.id === id)!).filter(Boolean))
    void api.reorderLaunchProfiles(ids).catch((e: unknown) => {
      setError(e instanceof Error ? e.message : String(e))
      void reload()
    })
  }

  // The order is the owner's, and it covers built-ins too -- which is why it
  // is one list of ids rather than a sort_index: half the rows have no row.
  const drag = useDragList(
    profiles.map((p) => p.id),
    reorderIds,
  )

  const moveByKey = (index: number, delta: -1 | 1) => {
    const to = index + delta
    if (to < 0 || to >= profiles.length) return
    const ids = profiles.map((p) => p.id)
    const [moved] = ids.splice(index, 1)
    ids.splice(to, 0, moved)
    reorderIds(ids)
  }

  useEffect(() => {
    let cancelled = false
    api.launchProfiles().then(
      (list) => {
        if (!cancelled) setProfiles(list)
      },
      (e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      },
    )
    return () => {
      cancelled = true
    }
  }, [])

  const save = async () => {
    if (!draft) return
    const body = {
      name: draft.name,
      command: splitArgv(draft.command),
      env: draft.env,
      claudeAccountId: draft.claudeAccountId,
    }
    try {
      if (draft.id) await api.updateLaunchProfile(draft.id, body)
      else await api.createLaunchProfile(body)
      setDraft(null)
      setError('')
      await reload()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const restore = async () => {
    const yes = await askConfirm({
      title: t('profile.restoreTitle'),
      body: t('profile.restoreBody'),
      confirm: t('profile.restore'),
      cancel: t('profile.cancel'),
      destructive: false,
    })
    if (!yes) return
    try {
      await api.restoreLaunchProfiles()
      setError('')
      await reload()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const remove = async (p: LaunchProfile) => {
    const yes = await askConfirm({
      title: t('profile.removeTitle', { name: profileLabel(p) }),
      body: t('profile.removeBody'),
      confirm: t('profile.remove'),
      cancel: t('profile.cancel'),
      destructive: true,
    })
    if (!yes) return
    try {
      await api.deleteLaunchProfile(p.id)
      setError('')
      await reload()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <div data-testid="launch-profiles">
      <p className="mb-2 text-vp-base leading-relaxed text-ink-2">{t('profile.why')}</p>

      {error && (
        <p
          className="mb-2 text-vp-base"
          data-testid="profile-error"
          style={{ color: 'var(--vp-state-crashed)' }}
        >
          {safeText(error)}
        </p>
      )}

      {profiles.map((p, index) => (
        <div
          key={p.id}
          ref={(el) => drag.register(p.id, el)}
          data-testid="profile-row"
          data-profile={p.id}
          onKeyDown={(e) => {
            if (!e.altKey || !e.shiftKey) return
            if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
            e.preventDefault()
            moveByKey(index, e.key === 'ArrowUp' ? -1 : 1)
          }}
          className={`relative flex items-center gap-2 border-t border-hairline py-2 text-vp-base first:border-t-0 transition-opacity duration-200 ease-vp ${
            drag.draggingId === p.id ? 'opacity-40' : ''
          }`}
        >
          {/* The gap it would land in, drawn the same way the sidebar draws
              it: where it goes matters, where your finger is does not.

              Absolute against this row, which is `relative` for that reason.
              Without it the bar's containing block was the dialog, and an
              absolute child of a flex row with no offsets sits at its static
              position: vertically centred in the row by `items-center`, then
              nudged up 8px. So the bar sat across the grip of the row it was
              meant to be above, a short blue slab a third of the way across,
              and nothing at all was drawn for a drop below the last row. */}
          {drag.overIndex === index && drag.draggingId !== null && (
            <div
              data-testid="profile-drop-mark"
              className="pointer-events-none absolute inset-x-2 top-0 h-0.5 -translate-y-1/2 rounded-full bg-accent"
            />
          )}
          <span
            {...drag.handleProps(p.id)}
            role="button"
            tabIndex={0}
            aria-label={t('profile.reorder')}
            data-testid="profile-grip"
            title={t('profile.reorder')}
            className="vp-tap -ml-1 shrink-0 cursor-grab rounded-md p-0.5 text-ink-2 active:cursor-grabbing"
          >
            <GripVertical size={12} />
          </span>
          <Sliders size={13} className="shrink-0 text-ink-2" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-ink">{safeText(profileLabel(p))}</span>
            {p.command.length > 0 && (
              <span className="block truncate font-mono text-vp-sm text-ink-2">
                {safeText(joinArgv(p.command))}
              </span>
            )}
          </span>
          {envCount(p) > 0 && (
            <span className="tabular shrink-0 text-vp-sm text-ink-2">
              {envCount(p) === 1 ? t('profile.envSetOne') : t('profile.envSet', { n: envCount(p) })}
            </span>
          )}
          {/* An edited built-in says so. The objection to allowing the edit at
              all was that the catalogue a release ships would quietly stop
              being the catalogue people have; this is the part that stops it
              being quiet. */}
          {p.claudeAccountId && (
            <span className="shrink-0 truncate text-vp-sm text-ink-2" data-testid="profile-account">
              {safeText(accounts.find((a) => a.id === p.claudeAccountId)?.name ?? t('acct.gone'))}
            </span>
          )}
          {p.overridden && (
            <span className="shrink-0 text-vp-sm text-ink-3">{t('profile.overriddenTag')}</span>
          )}
          {p.builtin && !p.overridden && (
            <span className="shrink-0 text-vp-sm text-ink-3">{t('profile.builtinTag')}</span>
          )}
          <button
            type="button"
            onClick={() => openEditor(draftOf(p, '', t('profile.copySuffix', { name: profileLabel(p) })))}
            title={t('profile.duplicate')}
            aria-label={t('profile.duplicate')}
            data-testid="profile-duplicate"
            className="vp-control vp-press"
          >
            <Copy size={13} />
          </button>
          <button
            type="button"
            onClick={() => openEditor(draftOf(p, p.id, profileLabel(p)))}
            title={t('profile.edit')}
            aria-label={t('profile.edit')}
            data-testid="profile-edit"
            className="vp-control vp-press"
          >
            <Pencil size={13} />
          </button>
          <button
            type="button"
            onClick={() => void remove(p)}
            title={t('profile.remove')}
            aria-label={t('profile.remove')}
            data-testid="profile-remove"
            className="vp-control vp-press"
          >
            <Trash2 size={13} />
          </button>
        </div>
      ))}
      {/* Below the last row, the one gap no row owns. */}
      {drag.overIndex === profiles.length && drag.draggingId !== null && (
        <div data-testid="profile-drop-mark" className="mx-2 h-0.5 rounded-full bg-accent" />
      )}

      {!draft && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => openEditor({ ...EMPTY })}
            data-testid="profile-new"
            className="vp-primary text-vp-sm"
          >
            <Plus size={13} />
            {t('profile.new')}
          </button>
          <button
            type="button"
            onClick={() => void restore()}
            data-testid="profile-restore"
            className="vp-outline text-vp-sm"
          >
            <RotateCcw size={13} />
            {t('profile.restore')}
          </button>
        </div>
      )}

      {draft && (
        <Editor
          // A fresh editor per profile. It remembers which rows the person has
          // decided about themselves, and that is about *these* rows; without
          // the key, opening a second profile applies the first one's answers
          // to variables at the same positions.
          key={draft.id || 'new'}
          draft={draft}
          catalogue={profiles}
          accounts={accounts}
          onChange={setDraft}
          onSave={() => void save()}
          onCancel={() => setDraft(null)}
        />
      )}
    </div>
  )
}

function Editor({
  draft,
  onChange,
  onSave,
  onCancel,
  catalogue,
  accounts,
}: {
  draft: Draft
  onChange: (d: Draft) => void
  onSave: () => void
  onCancel: () => void
  /** What the server offers, which is where the variable names come from. */
  catalogue: LaunchProfile[]
  accounts: ClaudeAccount[]
}) {
  useLang()
  // Recomputed as the command is typed, so it appears the moment somebody
  // writes `claude` and goes away again if they change their mind.
  const known = envTemplateFor(splitArgv(draft.command), catalogue)
  const template = known.filter((v) => !draft.env.some((have) => have.name === v.name))
  // Which rows the person has decided about themselves. The checkbox ticks
  // itself for a name that looks like a credential, and a guess that keeps
  // re-applying itself over an explicit answer is worse than no guess.
  const [decided, setDecided] = useState<Set<number>>(new Set())
  const field =
    'min-w-0 flex-1 rounded-vp border border-hairline bg-surface-2 px-2 py-1.5 text-vp-md text-ink outline-none focus:border-accent'

  const setVar = (i: number, patch: Partial<LaunchEnvVar>) => {
    const env = draft.env.map((v, j) => (i === j ? { ...v, ...patch } : v))
    onChange({ ...draft, env })
  }

  const setName = (i: number, name: string) => {
    const patch: Partial<LaunchEnvVar> = { name }
    if (!decided.has(i)) patch.secret = looksSecret(name)
    setVar(i, patch)
  }

  const setSecret = (i: number, secret: boolean) => {
    setDecided((prev) => new Set(prev).add(i))
    setVar(i, { secret })
  }

  // `decided` is a set of positions, so removing a row has to move the ones
  // after it. Otherwise deleting the first variable makes the second inherit
  // its answer and stop guessing.
  const removeVar = (i: number) => {
    setDecided((prev) => {
      const next = new Set<number>()
      for (const j of prev) {
        if (j < i) next.add(j)
        else if (j > i) next.add(j - 1)
      }
      return next
    })
    onChange({ ...draft, env: draft.env.filter((_, j) => j !== i) })
  }

  return (
    <div
      data-testid="profile-editor"
      className="mt-3 rounded-vp border border-hairline bg-surface-2 p-3"
    >
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <input
          value={draft.name}
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
          placeholder={t('profile.name')}
          aria-label={t('profile.name')}
          data-testid="profile-name"
          className={field}
        />
      </div>
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <input
          value={draft.command}
          onChange={(e) => onChange({ ...draft, command: e.target.value })}
          placeholder={t('profile.command')}
          aria-label={t('profile.command')}
          data-testid="profile-command"
          className={`${field} font-mono`}
        />
      </div>
      <p className="mb-3 text-vp-sm text-ink-3">{t('profile.commandHint')}</p>

      {/* Only where it means something: a command that runs claude, or a
          profile that already has an account, so one set earlier and a
          command changed since does not become invisible and stay applied. */}
      {(runsClaude(draft.command) || draft.claudeAccountId !== '') && (
        <label className="mb-3 flex flex-wrap items-center gap-2 text-vp-base text-ink-2">
          {t('acct.pick')}
          <select
            value={draft.claudeAccountId}
            onChange={(e) => onChange({ ...draft, claudeAccountId: e.target.value })}
            data-testid="profile-account-select"
            className="min-w-0 rounded-vp border border-hairline bg-surface-2 px-2 py-1 text-vp-base text-ink"
          >
            <option value="">{t('acct.none')}</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
            {draft.claudeAccountId !== '' && !accounts.some((a) => a.id === draft.claudeAccountId) && (
              <option value={draft.claudeAccountId}>{t('acct.gone')}</option>
            )}
          </select>
        </label>
      )}

      <p className="mb-1 text-vp-sm font-semibold tracking-wide text-ink-2 uppercase">
        {t('profile.env')}
      </p>
      {draft.env.map((v, i) => (
        <div key={i} data-testid="profile-env-row" className="mb-1.5 flex flex-wrap items-center gap-2">
          <input
            value={v.name}
            onChange={(e) => setName(i, e.target.value)}
            placeholder={t('profile.envName')}
            aria-label={t('profile.envName')}
            data-testid="profile-env-name"
            className={`${field} font-mono`}
          />
          <input
            value={v.value}
            type={v.secret ? 'password' : 'text'}
            onChange={(e) => setVar(i, { value: e.target.value })}
            placeholder={v.secret && v.hasValue ? t('profile.secretKept') : t('profile.envValue')}
            aria-label={t('profile.envValue')}
            data-testid="profile-env-value"
            className={`${field} font-mono`}
          />
          <label className="flex shrink-0 items-center gap-1 text-vp-sm text-ink-2">
            <input
              type="checkbox"
              checked={v.secret}
              data-testid="profile-env-secret"
              onChange={(e) => setSecret(i, e.target.checked)}
            />
            {t('profile.secret')}
          </label>
          <button
            type="button"
            onClick={() => removeVar(i)}
            title={t('profile.envRemove')}
            aria-label={t('profile.envRemove')}
            data-testid="profile-env-remove"
            className="vp-control vp-press"
          >
            <Trash2 size={13} />
          </button>
        </div>
      ))}
      <button
        type="button"
        onClick={() =>
          onChange({
            ...draft,
            env: [...draft.env, { name: '', value: '', secret: false, hasValue: false }],
          })
        }
        data-testid="profile-env-add"
        className="vp-press mt-1 flex items-center gap-1.5 rounded-vp border border-hairline px-2 py-1 text-vp-sm text-ink-2 hover:text-ink"
      >
        <Plus size={12} />
        {t('profile.envAdd')}
      </button>
      {/* The variables this agent reads, filled in by name.
          
          Offered rather than applied: opening the editor and finding three
          rows you did not add is the panel deciding something. It appears only
          when the command names an agent whose variables the catalogue knows
          and none of them are already in the form, so it stops being there the
          moment it has been used, and it never appears at all for a shell or
          for an agent nothing here can name variables for. */}
      {template.length > 0 && (
        <button
          type="button"
          onClick={() => onChange({ ...draft, env: [...draft.env, ...template] })}
          data-testid="profile-env-template"
          className="vp-press mt-1 ml-2 inline-flex items-center gap-1.5 rounded-vp border border-hairline px-2 py-1 text-vp-sm text-ink-2 hover:text-ink"
        >
          <Wand2 size={12} />
          {t('profile.envTemplate', { names: template.map((v) => v.name).join(', ') })}
        </button>
      )}

      {draft.env.some((v) => v.secret) && (
        <>
          <p className="mt-2 text-vp-sm text-ink-3">{t('profile.plaintext')}</p>
          {draft.env.some((v) => v.secret && v.hasValue) && (
            <p className="text-vp-sm text-ink-3">{t('profile.secretRenamed')}</p>
          )}
        </>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={onSave}
          data-testid="profile-save"
          className="vp-primary shrink-0 text-vp-sm"
        >
          {t('profile.save')}
        </button>
        <button
          type="button"
          onClick={onCancel}
          data-testid="profile-cancel"
          className="vp-outline shrink-0 text-vp-sm"
        >
          {t('profile.cancel')}
        </button>
      </div>
    </div>
  )
}

/** Whether a typed command starts Claude Code, by the program's name. */
function runsClaude(command: string): boolean {
  const first = splitArgv(command)[0] ?? ''
  return first.slice(first.lastIndexOf('/') + 1) === 'claude'
}
