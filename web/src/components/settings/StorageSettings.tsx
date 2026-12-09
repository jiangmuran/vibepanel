import { useEffect, useState } from 'react'

import { api, errorText } from '../../protocol/api'
import type { DiskInfo, StorageRoot, StorageView } from '../../protocol/wire'
import { t, useLang } from '../../i18n'
import { isEnter } from '../enter'
import { formatBytes } from '../bytes'
import { safeText } from '../text'
import { INPUT } from '../pages/bits'
import { useSettingsDirty } from './dirty'
import { Section } from './parts'

/**
 * Every place the panel writes, and the disk each is on.
 *
 * Two of them can be moved from here, the two that grow: temporary sessions
 * and pasted files. The data directory is a flag (the database is open while
 * the panel runs) and share pages are moved on the Sharing page, where the
 * pages are; both are listed so the section answers "what is on which disk"
 * whole. The server refuses a directory with somebody's files in it
 * (storage.go says why), so the error under the field is the panel's
 * sentence, not a guess made here.
 */
export function StorageSettings() {
  useLang()
  const [view, setView] = useState<StorageView | null>(null)
  const [err, setErr] = useState('')

  useEffect(() => {
    let live = true
    api
      .storage()
      .then((v) => live && setView(v))
      .catch((e: unknown) => live && setErr(String(e)))
    return () => {
      live = false
    }
  }, [])

  return (
    <Section id="storage" title={t('storage.title')}>
      <p className="mb-2 text-vp-base leading-relaxed text-ink-2">{t('storage.hint')}</p>
      {err && <p className="mb-2 text-vp-sm text-danger-ink">{err}</p>}
      {view && <OneDisk view={view} />}
      {view && (
        <div data-testid="storage" data-one-disk={oneDisk(view) ? 'true' : 'false'} className="divide-y divide-hairline">
          <Place
            kind="data"
            label={t('storage.data')}
            dir={view.data.dir}
            fs={view.data.fs}
            note={t('storage.dataNote')}
            showDisk={!oneDisk(view)}
          />
          <Movable root={view.temp} label={t('storage.temp')} onChanged={setView} showDisk={!oneDisk(view)} />
          <Movable root={view.pasted} label={t('storage.pasted')} onChanged={setView} showDisk={!oneDisk(view)} />
          <Place
            kind="pages"
            label={t('storage.pages')}
            dir={view.pages.dir}
            fs={view.pages.fs}
            note={t('storage.pagesNote')}
            showDisk={!oneDisk(view)}
          />
        </div>
      )}
    </Section>
  )
}

const disks = (v: StorageView) => [v.data.fs, v.temp.fs, v.pasted.fs, v.pages.fs]

/**
 * Whether every place is on one disk, which is the usual machine: then the
 * disk is said once, above the list, rather than four identical lines under
 * it. Rows carry a disk line only when there is a difference to read.
 */
function oneDisk(v: StorageView): boolean {
  const all = disks(v)
  return all.every((fs) => fs !== null && fs.mount === all[0]?.mount)
}

function OneDisk({ view }: { view: StorageView }) {
  if (!oneDisk(view)) return null
  return (
    <p className="mb-2 text-vp-sm text-ink-3" data-testid="storage-one-disk">
      {t('storage.allOn')} <DiskLine fs={view.data.fs} bare />
    </p>
  )
}

/** The disk line: "/ · /dev/sda1 · 195.8 GiB free of 725 GiB". */
function DiskLine({ fs, bare = false }: { fs: DiskInfo | null; bare?: boolean }) {
  if (!fs) return <span>{t('storage.noDisk')}</span>
  return (
    <span className="tabular">
      {bare ? safeText(fs.mount) : t('storage.on', { mount: safeText(fs.mount) })}
      {fs.device && fs.device !== fs.mount && <> · {safeText(fs.device)}</>}
      {' · '}
      {t('storage.free', { free: formatBytes(fs.free), total: formatBytes(fs.total) })}
    </span>
  )
}

function Place({
  kind,
  label,
  dir,
  fs,
  note,
  source,
  children,
  showDisk = true,
}: {
  kind: string
  label: string
  dir: string
  fs: DiskInfo | null
  note?: string
  source?: string
  children?: React.ReactNode
  showDisk?: boolean
}) {
  return (
    <div data-testid={`storage-${kind}`} className="py-2 first:pt-0 last:pb-0">
      <div className="flex items-baseline gap-2">
        <span className="text-vp-base font-medium text-ink">{label}</span>
        {source && <span className="text-vp-sm text-ink-3">{source}</span>}
      </div>
      <code className="block truncate font-mono text-vp-sm text-ink-2" title={dir} data-testid={`storage-${kind}-dir`}>
        {safeText(dir)}
      </code>
      {showDisk && (
        <div className="text-vp-sm text-ink-3" data-testid={`storage-${kind}-disk`}>
          <DiskLine fs={fs} />
        </div>
      )}
      {note && <p className="text-vp-sm text-ink-3">{note}</p>}
      {children}
    </div>
  )
}

function Movable({
  root,
  label,
  onChanged,
  showDisk,
}: {
  root: StorageRoot
  label: string
  onChanged: (v: StorageView) => void
  showDisk: boolean
}) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  useSettingsDirty(`storage-${root.kind}`, editing && value !== root.setting)

  const save = async (dir: string) => {
    setBusy(true)
    setErr('')
    try {
      onChanged(await api.saveStorage(root.kind, dir))
      setEditing(false)
    } catch (e) {
      setErr(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Place
      kind={root.kind}
      label={label}
      dir={root.dir}
      fs={root.fs}
      showDisk={showDisk}
      source={root.source === 'setting' ? t('page.rootSetting') : t('page.rootDefault')}
    >
      {root.problem && (
        <p className="text-vp-sm" style={{ color: 'var(--vp-state-waiting)' }} data-testid={`storage-${root.kind}-problem`}>
          {t('page.rootProblem', { why: safeText(root.problem) })}
        </p>
      )}
      {!editing ? (
        <button
          type="button"
          data-testid={`storage-${root.kind}-change`}
          onClick={() => {
            setValue(root.setting)
            setErr('')
            setEditing(true)
          }}
          className="vp-outline mt-1 text-vp-sm"
        >
          {t('page.rootChange')}
        </button>
      ) : (
        <>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <input
              data-testid={`storage-${root.kind}-input`}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (isEnter(e)) void save(value.trim())
              }}
              placeholder={t('storage.placeholder')}
              aria-label={label}
              className={`${INPUT} min-w-0 flex-1 font-mono`}
            />
            <button
              type="button"
              disabled={busy}
              data-testid={`storage-${root.kind}-save`}
              onClick={() => void save(value.trim())}
              className="vp-primary text-vp-sm"
            >
              {t('page.rootSave')}
            </button>
            {root.setting !== '' && (
              <button
                type="button"
                disabled={busy}
                data-testid={`storage-${root.kind}-reset`}
                onClick={() => void save('')}
                className="vp-outline text-vp-sm"
              >
                {t('page.rootReset')}
              </button>
            )}
            <button type="button" onClick={() => setEditing(false)} className="vp-outline text-vp-sm">
              {t('share.cancel')}
            </button>
          </div>
          <p className="mt-1 text-vp-sm text-ink-3">{t('storage.rule')}</p>
          {err && (
            <p className="mt-1 text-vp-sm text-danger-ink" data-testid={`storage-${root.kind}-error`}>
              {safeText(err)}
            </p>
          )}
        </>
      )}
    </Place>
  )
}
