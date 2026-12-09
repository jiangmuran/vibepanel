import { useEffect, useState } from 'react'
import { Plus, Send, Trash2 } from 'lucide-react'

import { api } from '../protocol/api'
import type { Webhook } from '../protocol/wire'
import { t, useLang } from '../i18n'
import { askConfirm } from './ask'
import { useSettingsDirty } from './settings/dirty'
import { showToast } from './toasts'
import { safeText } from './text'

/**
 * Where a "waiting for you" goes when the panel is not open.
 *
 * Presets rather than providers: each one fills in the same three fields, so
 * adding a service is a value in this array and not a branch in the server.
 *
 * Each preset carries what its service *requires* and nothing else. It used to
 * add a `?url={url}` to Bark, and Title and Click headers to ntfy -- neither
 * asked for, both then somebody else's to find and delete. 「不要有自带的参数」.
 * And the custom one is empty, because choosing the option that says you will
 * write it yourself is not an invitation to write half of it for you.
 */
const PRESETS: Array<{ key: string; make: () => Omit<Webhook, 'id'> }> = [
  {
    key: 'wh.presetBark',
    make: () => ({
      name: 'Bark',
      method: 'GET',
      url: 'https://api.day.app/YOUR_KEY/{session}/{state}',
      enabled: true,
    }),
  },
  {
    key: 'wh.presetNtfy',
    make: () => ({
      name: 'ntfy',
      method: 'POST',
      url: 'https://ntfy.sh/YOUR_TOPIC',
      body: '{session} {state}',
      enabled: true,
    }),
  },
  {
    key: 'wh.presetServerChan',
    make: () => ({
      name: 'Server酱',
      method: 'POST',
      url: 'https://sctapi.ftqq.com/YOUR_KEY.send',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'title={session}&desp={state}',
      enabled: true,
    }),
  },
  {
    key: 'wh.presetCustom',
    make: () => ({
      name: '',
      method: 'POST',
      url: '',
      enabled: true,
    }),
  },
]

export function Webhooks() {
  useLang()
  const [list, setList] = useState<Webhook[]>([])
  const [savedList, setSavedList] = useState<Webhook[]>([])
  const [busy, setBusy] = useState(false)
  useSettingsDirty('webhooks', JSON.stringify(list) !== JSON.stringify(savedList))

  useEffect(() => {
    let cancelled = false
    api.webhooks().then(
      (l) => {
        if (!cancelled) {
          setList(l)
          setSavedList(l)
        }
      },
      () => {},
    )
    return () => {
      cancelled = true
    }
  }, [])

  const save = async (next: Webhook[]) => {
    // Refused here rather than by the server, which answers 400 "a webhook
    // needs a URL" -- true, and it does not say which of five rows, and it
    // arrives as a red toast over a form the person was in the middle of.
    //
    // There is always such a row while somebody is filling one in: the custom
    // preset is empty by definition, because choosing the option that says you
    // will type the URL yourself and being given one is worse than nothing.
    // Before this, pressing "custom" *saved* immediately and so failed
    // immediately, every time, and nothing was added.
    const blank = next.findIndex((w) => w.url.trim() === '')
    if (blank !== -1) {
      showToast({
        kind: 'error',
        key: 'wh.needsUrl',
        detail: next[blank].name.trim() || String(blank + 1),
      })
      return
    }
    setBusy(true)
    try {
      const saved = await api.saveWebhooks(next)
      setList(saved)
      setSavedList(saved)
    } catch (e) {
      showToast({ kind: 'error', key: 'wh.saveFailed', detail: msg(e) })
    } finally {
      setBusy(false)
    }
  }

  const remove = async (index: number) => {
    const target = list[index]
    if (!target) return
    const label = target.name.trim() || target.url.trim() || `#${index + 1}`
    // A completely untouched blank draft row has nothing to lose; anything else
    // asks before throwing away a URL or deleting a live destination.
    const isEmptyDraft =
      !target.id && target.name.trim() === '' && target.url.trim() === '' && (target.body ?? '').trim() === ''
    if (!isEmptyDraft) {
      const yes = await askConfirm({
        title: t('wh.removeTitle', { name: safeText(label) }),
        body: t('wh.removeBody'),
        confirm: t('wh.remove'),
        cancel: t('ask.cancel'),
        destructive: true,
      })
      if (!yes) return
    }
    if (!target.id) {
      setList((cur) => cur.filter((_, j) => j !== index))
      return
    }
    // Delete against `savedList` rather than `list`, so an unrelated blank
    // draft row at the bottom neither blocks deletion nor gets silently saved.
    setBusy(true)
    try {
      const saved = await api.saveWebhooks(savedList.filter((w) => w.id !== target.id))
      setSavedList(saved)
      setList((cur) => cur.filter((_, j) => j !== index))
    } catch (e) {
      showToast({ kind: 'error', key: 'wh.saveFailed', detail: msg(e) })
    } finally {
      setBusy(false)
    }
  }

  const test = async (w: Webhook) => {
    setBusy(true)
    try {
      const res = await api.testWebhook(w)
      showToast(
        res.ok
          ? { kind: 'success', key: 'wh.testOk', detail: res.said }
          : { kind: 'error', key: 'wh.testFailed', detail: res.error ?? res.said },
      )
    } catch (e) {
      showToast({ kind: 'error', key: 'wh.testFailed', detail: msg(e) })
    } finally {
      setBusy(false)
    }
  }

  const patch = (i: number, change: Partial<Webhook>) =>
    setList((l) => l.map((w, j) => (j === i ? { ...w, ...change } : w)))

  return (
    <div data-testid="webhooks">
      <p className="mb-2 text-vp-sm leading-relaxed text-ink-2">{t('wh.why')}</p>

      {list.map((w, i) => (
        <div
          key={w.id || i}
          data-testid="webhook-row"
          className="mb-2 rounded-vp border border-hairline bg-surface-2 p-2"
        >
          <div className="mb-1.5 flex items-center gap-2">
            <input
              value={w.name}
              onChange={(e) => patch(i, { name: e.target.value })}
              placeholder={t('wh.name')}
              aria-label={t('wh.name')}
              data-testid="webhook-name"
              className="min-w-0 flex-1 rounded-vp border border-hairline bg-surface px-2 py-1 text-vp-base text-ink outline-none focus:border-accent"
            />
            <label className="flex shrink-0 items-center gap-1 text-vp-sm text-ink-2">
              <input
                type="checkbox"
                checked={w.enabled}
                onChange={(e) => patch(i, { enabled: e.target.checked })}
                data-testid="webhook-enabled"
              />
              {t('wh.enabled')}
            </label>
            <button
              type="button"
              onClick={() => void test(w)}
              disabled={busy}
              title={t('wh.test')}
              aria-label={t('wh.test')}
              data-testid="webhook-test"
              className="vp-control disabled:opacity-50"
            >
              <Send size={13} />
            </button>
            <button
              type="button"
              onClick={() => void remove(i)}
              disabled={busy}
              title={t('wh.remove')}
              aria-label={t('wh.remove')}
              data-testid="webhook-remove"
              className="vp-control disabled:opacity-50"
            >
              <Trash2 size={13} />
            </button>
          </div>
          <div className="mb-1.5 flex gap-2">
            <select
              value={w.method || 'POST'}
              onChange={(e) => patch(i, { method: e.target.value })}
              aria-label={t('wh.method')}
              data-testid="webhook-method"
              className="shrink-0 rounded-vp border border-hairline bg-surface px-1.5 py-1 text-vp-sm text-ink outline-none"
            >
              <option>GET</option>
              <option>POST</option>
              <option>PUT</option>
            </select>
            <input
              value={w.url}
              onChange={(e) => patch(i, { url: e.target.value })}
              placeholder="https://…"
              aria-label={t('wh.url')}
              data-testid="webhook-url"
              className="min-w-0 flex-1 rounded-vp border border-hairline bg-surface px-2 py-1 font-mono text-vp-sm text-ink outline-none focus:border-accent"
            />
          </div>
          <textarea
            value={w.body ?? ''}
            onChange={(e) => patch(i, { body: e.target.value })}
            placeholder={t('wh.body')}
            aria-label={t('wh.body')}
            rows={2}
            data-testid="webhook-body"
            className="w-full resize-y rounded-vp border border-hairline bg-surface px-2 py-1 font-mono text-vp-sm text-ink outline-none focus:border-accent"
          />
        </div>
      ))}

      <div className="flex flex-wrap items-center gap-2">
        {PRESETS.map((p) => (
          <button
            key={p.key}
            type="button"
            disabled={busy}
            onClick={() => setList((l) => [...l, { ...p.make(), id: '' }])}
            data-testid="webhook-add"
            className="vp-outline text-vp-sm"
          >
            <Plus size={12} />
            {t(p.key as Parameters<typeof t>[0])}
          </button>
        ))}
        {list.length > 0 && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void save(list)}
            data-testid="webhook-save"
            className="vp-primary ml-auto text-vp-sm"
          >
            {t('wh.save')}
          </button>
        )}
      </div>

      {list.some((w) => w.url.includes('YOUR_')) && (
        <p className="mt-2 text-vp-sm text-warn-ink">
          {safeText(t('wh.placeholder'))}
        </p>
      )}
    </div>
  )
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
