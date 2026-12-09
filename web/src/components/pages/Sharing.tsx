import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import {
  BookOpen,
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileUp,
  FolderCog,
  FolderOpen,
  GitFork,
  Globe,
  History,
  KeyRound,
  PanelsTopLeft,
  Plus,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  TriangleAlert,
  Upload,
  UserX,
} from 'lucide-react'

import { api, CodedError } from '../../protocol/api'
import type {
  Project,
  Session,
  ShareLink,
  ShareOriginCheck,
  SharePage,
  SharePageCatalogue,
  SharePageDetail,
  SharePageRow,
  SharePagesRoot,
  ShareSkillAgentId,
  ShareSkillStatus,
  SharingSettings,
} from '../../protocol/wire'
import { getLang, t, useLang, type Key, type Lang } from '../../i18n'
import { copyTextInGesture } from '../../clipboard'
import { confirmThen } from '../ask'
import { safeText } from '../text'
import { Menu } from '../Menu'
import { ManageDialog } from './ManageDialog'
import { PageLinks } from './PageLinks'
import { BlockTitle, Chip, Empty, Field, INPUT, IconTile } from './bits'
import { isEnter } from '../enter'

/**
 * Sharing, as one list: pages, and under each page the links that show it.
 *
 * A page is a directory an agent writes (under the data directory, as a
 * `page-…` project) and a history of published versions. A link is an address
 * for one screen that shows a page. There is nothing else to share: a link
 * cannot exist without a page, so a link is made on the page it shows.
 */

/** How often pages and links are re-read while this is on screen: for the
 *  viewer counts, which are true for a few seconds each, and for a draft an
 *  agent is changing. */
const LIST_MS = 5000

const TEMPLATE_LABEL: Record<string, Key> = {
  blank: 'page.tpl.blank',
  wall: 'page.tpl.wall',
  spend: 'page.tpl.spend',
  built: 'page.tpl.built',
  glance: 'page.tpl.glance',
  kiosk: 'page.tpl.kiosk',
}

/** Everything a page can do beyond reading, and what keeps it from the panel. */
const ARCHITECTURE_URL = 'https://github.com/jiangmuran/vibepanel/blob/main/docs/page-backend.md'

/** The long-form docs, in the reader's language. */
function docsURL(lang: Lang): string {
  return lang === 'zh'
    ? 'https://github.com/jiangmuran/vibepanel/blob/main/docs/features.zh-CN.md#给别人看的屏幕'
    : 'https://github.com/jiangmuran/vibepanel/blob/main/docs/features.md#screens-for-other-people'
}

/** The directory name the server makes of a page name (httpapi dirName), for
 *  the placeholder: letters and digits of any script, the rest a dash. */
function slugOf(name: string): string {
  return [...name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')]
    .slice(0, 40)
    .join('')
    .replace(/-+$/, '')
}

export function Sharing({
  onOpenPage,
}: {
  /** Opens a page's project, with its Preview, starting an agent when
   *  `fresh` or when nothing is running in it. */
  onOpenPage?: (page: SharePage, fresh: boolean) => void
}) {
  const lang = useLang()
  const [pages, setPages] = useState<SharePageRow[] | null>(null)
  const [notice, setNotice] = useState('')
  const importInput = useRef<HTMLInputElement>(null)
  const [links, setLinks] = useState<ShareLink[]>([])
  const [details, setDetails] = useState<Record<string, SharePageDetail>>({})
  const [catalogue, setCatalogue] = useState<SharePageCatalogue | null>(null)
  const [projects, setProjects] = useState<Project[]>([])
  const [sessions, setSessions] = useState<Session[]>([])
  const [creating, setCreating] = useState(false)
  const [sharing, setSharing] = useState<SharingSettings | null>(null)
  const [shareSkill, setShareSkill] = useState<ShareSkillStatus | null>(null)
  const [error, setError] = useState('')

  const fail = useCallback((e: unknown) => setError(e instanceof Error ? e.message : String(e)), [])

  const refresh = useCallback(async () => {
    try {
      const [p, l, s] = await Promise.all([api.listPages(), api.listShares(), api.sharingSettings().catch(() => null)])
      setPages(p)
      setLinks(l)
      if (s) setSharing(s)
      setError('')
      const read = await Promise.all(p.map((row) => api.page(row.id).catch(() => null)))
      setDetails(Object.fromEntries(read.filter((d) => d !== null).map((d) => [d.page.id, d])))
    } catch (e) {
      fail(e)
    }
  }, [fail])

  useEffect(() => {
    let cancelled = false
    const tick = () => {
      if (!cancelled && !document.hidden) void refresh()
    }
    // Through a timer of zero rather than a call in the effect body, which the
    // hooks lint reads as a setState during the effect.
    const first = window.setTimeout(tick, 0)
    const timer = window.setInterval(tick, LIST_MS)
    api.pageCatalogue().then(
      (c) => {
        if (!cancelled) setCatalogue(c)
      },
      () => {},
    )
    api.sharingSettings().then(
      (v) => {
        if (!cancelled) setSharing(v)
      },
      () => {},
    )
    api.shareSkillStatus().then(
      (v) => {
        if (!cancelled) setShareSkill(v)
      },
      () => {},
    )
    // For the scope picker. A form that cannot fill it still works: the whole
    // panel needs no list.
    api.state().then(
      (s) => {
        if (cancelled) return
        setProjects(s.projects)
        setSessions(s.sessions)
      },
      () => {},
    )
    return () => {
      cancelled = true
      clearTimeout(first)
      clearInterval(timer)
    }
  }, [refresh])

  const importZip = async (file: File) => {
    try {
      const made = await api.importPage(file)
      setError('')
      setNotice(t('page.imported', { name: made.page.name }))
      await refresh()
    } catch (e) {
      setNotice('')
      fail(e)
    }
  }

  return (
    <div data-testid="sharing" className="@container">
      {/* The name of this page, what it is for, and the two things you start
          from -- on one line at any width with room for it. The title was
          drawn by the frame while the description was drawn here, which is
          why the two of them used to sit apart with the buttons stranded
          between them. */}
      <header className="mb-4 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 max-w-2xl">
          <h1 className="text-vp-xl font-semibold tracking-tight text-ink">{t('page.title')}</h1>
          <p className="mt-1 text-vp-base leading-relaxed text-ink-2">
            {t('page.why')}{' '}
            <a
              href={docsURL(lang)}
              target="_blank"
              rel="noreferrer noopener"
              data-testid="sharing-docs"
              className="inline-flex items-center gap-1 whitespace-nowrap text-accent hover:underline"
            >
              <BookOpen size={12} />
              {t('page.docs')}
            </a>{' '}
            <a
              href={ARCHITECTURE_URL}
              target="_blank"
              rel="noreferrer noopener"
              data-testid="sharing-architecture"
              className="inline-flex items-center gap-1 whitespace-nowrap text-accent hover:underline"
            >
              <ShieldCheck size={12} />
              {t('page.architecture')}
            </a>
          </p>
        </div>
        <span className="flex shrink-0 items-center gap-2">
          <input
            ref={importInput}
            type="file"
            accept=".zip,application/zip"
            hidden
            aria-label={t('page.import')}
            data-testid="page-import-file"
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (file) void importZip(file)
            }}
          />
          <button
            type="button"
            data-testid="page-import"
            onClick={() => importInput.current?.click()}
            title={t('page.importWhy')}
            className="vp-outline text-vp-base"
          >
            <FileUp size={13} />
            {t('page.import')}
          </button>
          <button
              type="button"
              data-testid="page-new"
              disabled={creating}
              onClick={() => setCreating(true)}
              className="vp-primary text-vp-sm"
            >
              <Plus size={13} />
              {t('page.create')}
            </button>
        </span>
      </header>

      {(catalogue?.pagesRootInfo || sharing || shareSkill) && (
        <div className="mb-4 divide-y divide-hairline rounded-vp border border-hairline bg-surface px-3">
          {(catalogue?.pagesRootInfo || sharing) && (
            <div className="flex flex-col gap-2 py-2 @2xl:flex-row @2xl:items-center @2xl:gap-4">
              <PagesRootLine
                root={catalogue?.pagesRootInfo ?? null}
                onChanged={(next) => setCatalogue((c) => (c ? { ...c, pagesRoot: next.dir, pagesRootInfo: next } : c))}
                onError={fail}
              />
              {catalogue?.pagesRootInfo && sharing && (
                <span className="hidden h-4 w-px shrink-0 bg-hairline @2xl:block" aria-hidden="true" />
              )}
              <VisitorWritesLine settings={sharing} onChanged={setSharing} onError={fail} />
            </div>
          )}
          {sharing && (
            <div className="py-2">
              <ShareOriginLine settings={sharing} onChanged={setSharing} onError={fail} />
            </div>
          )}
          {sharing && (
            <div className="py-2">
              <SharePasswordLine
                settings={sharing}
                onChanged={setSharing}
                onNotice={(m) => {
                  setError('')
                  setNotice(m)
                }}
                onRefresh={() => void refresh()}
                onError={fail}
              />
            </div>
          )}
          {sharing?.loopbackOnlyWarning && (
            <div
              data-testid="sharing-loopback-warning"
              className="flex items-start gap-2 py-2 text-vp-xs text-warn-ink"
            >
              <TriangleAlert size={13} className="mt-0.5 shrink-0" />
              <span>{t('sharing.loopbackWarning')}</span>
            </div>
          )}
          {shareSkill && (
            <div className="py-2">
              <ShareSkillLine status={shareSkill} onChanged={setShareSkill} onError={fail} />
            </div>
          )}
        </div>
      )}

      {notice && (
        <p className="mb-2 text-vp-base text-ink-2" data-testid="sharing-notice">
          {safeText(notice)}
        </p>
      )}

      {error && (
        <p className="mb-2 text-vp-base" style={{ color: 'var(--vp-state-crashed)' }} data-testid="sharing-error">
          {safeText(error)}
        </p>
      )}

      {creating && (
        <NewPage
          catalogue={catalogue}
          onCancel={() => setCreating(false)}
          onMade={(page, startAgent) => {
            setCreating(false)
            setError('')
            void refresh()
            if (startAgent) onOpenPage?.(page, true)
          }}
          onError={fail}
        />
      )}

      {pages === null ? null : pages.length === 0 && !creating ? (
        <Empty icon={PanelsTopLeft} testid="pages-empty">{t('page.none')}</Empty>
      ) : (
        // One card per page, with its links inside it. Cards rather than
        // rows separated by a rule, because this is a page on the panel's
        // ground now rather than a list inside a dialog, and a page with a
        // form and three links unfolded under it needs an edge that says
        // where it ends and the next one begins.
        <div className="grid gap-3">
          {pages.map((page) => (
            <PageCard
              key={page.id}
              page={page}
              detail={details[page.id] ?? null}
              links={links.filter((l) => l.pageId === page.id)}
              projects={projects}
              sessions={sessions}
              visitorWrites={sharing?.visitorWrites ?? true}
              sharedPasswordSet={sharing?.sharedPasswordSet ?? false}
              onOpen={() => onOpenPage?.(page, false)}
              onChanged={() => {
                setError('')
                void refresh()
              }}
            />
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * One-line summary and inline toggles for the optional vibepanel-share
 * agent plugin/skill across Claude Code, Codex, Antigravity, and DeepSeek Harness.
 */
function ShareSkillLine({
  status,
  onChanged,
  onError,
}: {
  status: ShareSkillStatus
  onChanged: (next: ShareSkillStatus) => void
  onError: (e: unknown) => void
}) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<ShareSkillAgentId | ''>('')
  const enabledCount = status.agents.filter((a) => a.installed).length

  const toggle = async (id: ShareSkillAgentId, installed: boolean) => {
    setBusy(id)
    try {
      const next = installed ? await api.removeShareSkill(id) : await api.installShareSkill(id)
      onChanged(next)
    } catch (e) {
      onError(e)
    } finally {
      setBusy('')
    }
  }

  return (
    <div data-testid="sharing-share-skill" className="text-vp-sm text-ink-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Sparkles size={12} className="shrink-0" />
        <span>{t('shareSkill.title')}</span>
        <span className="text-ink-2" data-testid="sharing-share-skill-summary">
          {enabledCount > 0
            ? t('shareSkill.summaryOn', { n: enabledCount, total: status.agents.length })
            : t('shareSkill.summaryOff')}
        </span>
        <button
          type="button"
          data-testid="sharing-share-skill-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="vp-press rounded-vp px-1.5 py-0.5 text-ink-2 hover:text-ink"
        >
          {open ? t('shareSkill.hide') : t('shareSkill.manage')}
        </button>
      </div>
      {open && (
        <div className="mt-2 flex flex-col gap-2">
          <p className="text-vp-xs text-ink-3">{t('shareSkill.why')}</p>
          <div className="overflow-hidden rounded-vp border border-hairline bg-bg/40">
            {status.agents.map((a) => (
              <div
                key={a.id}
                data-testid={`sharing-share-skill-${a.id}`}
                className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3 py-2 last:border-b-0"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-vp-sm font-medium text-ink">{a.name}</span>
                    <span
                      className={`rounded-md px-1.5 py-0.5 text-vp-xs ${
                        a.installed ? 'bg-surface-2 text-done-ink' : 'bg-surface-2 text-ink-2'
                      }`}
                    >
                      {a.installed
                        ? a.kind === 'plugin'
                          ? t('shareSkill.enabledPlugin')
                          : t('shareSkill.enabledSkill')
                        : a.stale
                          ? t('shareSkill.stale')
                          : t('set.notInstalled')}
                    </span>
                    {a.detected && (
                      <span className="rounded-md bg-surface-2 px-1.5 py-0.5 text-vp-xs text-ink-3">
                        {t('shareSkill.detected')}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-vp-xs text-ink-3" title={a.path}>
                    {a.path}
                  </div>
                  {a.foreign && (
                    <p className="mt-1 text-vp-xs text-warn-ink" data-testid={`sharing-share-skill-${a.id}-foreign`}>
                      {t('shareSkill.foreign')}
                    </p>
                  )}
                  {a.error && (
                    <p className="mt-1 text-vp-xs text-warn-ink" title={a.error}>
                      {t('shareSkill.unavailable')}
                    </p>
                  )}
                </div>
                {!a.foreign && !a.error && (
                  <button
                    type="button"
                    disabled={busy !== ''}
                    data-testid={`sharing-share-skill-${a.id}-btn`}
                    onClick={() => void toggle(a.id, a.installed)}
                    className={a.installed ? 'vp-outline text-vp-xs' : 'vp-primary text-vp-xs'}
                  >
                    {busy === a.id
                      ? t('set.working')
                      : a.installed
                        ? t('set.remove')
                        : a.stale
                          ? t('shareSkill.update')
                          : t('set.install')}
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * Where new pages go, in one line, and the way to change it.
 *
 * Collapsed to a sentence because most people never need it: unset, pages go
 * under the panel's data directory and nothing is stored. When the directory
 * someone chose stops working, the line says so without being opened.
 */
function PagesRootLine({
  root,
  onChanged,
  onError,
}: {
  root: SharePagesRoot | null
  onChanged: (next: SharePagesRoot) => void
  onError: (e: unknown) => void
}) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  if (!root) return null

  const save = async (dir: string) => {
    setBusy(true)
    try {
      onChanged(await api.setPagesRoot(dir))
      setEditing(false)
    } catch (e) {
      onError(e)
    } finally {
      setBusy(false)
    }
  }

  const sourceLabel =
    root.source === 'setting' ? t('page.rootSetting') : root.source === 'default' ? t('page.rootDefault') : t('page.rootFallback')

  return (
    <div data-testid="pages-root" className="min-w-0 flex-1 text-vp-sm text-ink-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <FolderCog size={12} className="shrink-0" />
        <span>{t('page.root')}</span>
        <code className="min-w-0 truncate font-mono text-ink-2" data-testid="pages-root-dir">
          {safeText(root.dir)}
        </code>
        <span data-testid="pages-root-source" data-source={root.source}>
          {sourceLabel}
        </span>
        {!editing && (
          <button
            type="button"
            data-testid="pages-root-change"
            onClick={() => {
              setValue(root.setting)
              setEditing(true)
            }}
            className="vp-press rounded-vp px-1.5 py-0.5 text-ink-2 hover:text-ink"
          >
            {t('page.rootChange')}
          </button>
        )}
      </div>
      {root.problem && (
        <p className="mt-1" style={{ color: 'var(--vp-state-waiting)' }} data-testid="pages-root-problem">
          {t('page.rootProblem', { why: safeText(root.problem) })}
        </p>
      )}
      {editing && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <input
            data-testid="pages-root-input"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (isEnter(e)) void save(value.trim())
            }}
            placeholder={t('page.rootPlaceholder')}
            aria-label={t('page.root')}
            className={`${INPUT} min-w-0 flex-1 font-mono @md:max-w-xl`}
          />
          <button
            type="button"
            disabled={busy}
            data-testid="pages-root-save"
            onClick={() => void save(value.trim())}
            className="vp-primary text-vp-sm"
          >
            {t('page.rootSave')}
          </button>
          {root.setting !== '' && (
            <button
              type="button"
              disabled={busy}
              data-testid="pages-root-reset"
              onClick={() => void save('')}
              className="vp-outline text-vp-sm"
            >
              {t('page.rootReset')}
            </button>
          )}
          <button
            type="button"
            onClick={() => setEditing(false)}
            className="vp-outline text-vp-sm"
          >
            {t('share.cancel')}
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * The panel-wide switch for visitor actions, in one line.
 *
 * Off refuses every action on every link at once, whatever each link says:
 * the answer to "something is writing to a wall and I do not know which".
 */
function VisitorWritesLine({
  settings,
  onChanged,
  onError,
}: {
  settings: SharingSettings | null
  onChanged: (next: SharingSettings) => void
  onError: (e: unknown) => void
}) {
  const [busy, setBusy] = useState(false)
  if (!settings) return null
  const toggle = async (on: boolean) => {
    setBusy(true)
    try {
      onChanged(await api.setSharingSettings({ visitorWrites: on }))
    } catch (e) {
      onError(e)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div
      data-testid="visitor-writes"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 text-vp-sm text-ink-3"
    >
      <label className="flex items-center gap-1.5 text-ink-2" title={t('sharing.visitorWritesWhy')}>
        <input
          type="checkbox"
          role="switch"
          data-testid="visitor-writes-toggle"
          disabled={busy}
          checked={settings.visitorWrites}
          aria-checked={settings.visitorWrites}
          onChange={(e) => void toggle(e.target.checked)}
        />
        {t('sharing.visitorWrites')}
      </label>
      <span data-testid="visitor-writes-state" data-on={settings.visitorWrites}>
        {settings.visitorWrites ? t('sharing.visitorWritesOn') : t('sharing.visitorWritesOff')}
      </span>
    </div>
  )
}

/**
 * Optional dedicated origin for handed-out share links, with live DNS/proxy/TLS
 * verification and one-click HTTPS provisioning (ACME or nginx + certbot).
 */
function ShareOriginLine({
  settings,
  onChanged,
  onError,
}: {
  settings: SharingSettings
  onChanged: (next: SharingSettings) => void
  onError: (e: unknown) => void
}) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [checking, setChecking] = useState(false)
  const [provisioning, setProvisioning] = useState(false)
  const [check, setCheck] = useState<ShareOriginCheck | null>(null)
  const [doneMsg, setDoneMsg] = useState('')
  const [notSaved, setNotSaved] = useState(false)
  const [copiedSnippet, setCopiedSnippet] = useState(false)

  const normalizeInput = (raw: string) => {
    const s = raw.trim()
    if (!s) return ''
    return s.includes('://') ? s : `https://${s}`
  }

  const save = async (raw: string) => {
    const shareOrigin = normalizeInput(raw)
    setBusy(true)
    setDoneMsg('')
    setNotSaved(false)
    try {
      onChanged(await api.setSharingSettings({ shareOrigin }))
      setEditing(false)
      setCheck(null)
    } catch (e) {
      onError(e)
    } finally {
      setBusy(false)
    }
  }

  const runCheck = async (raw: string) => {
    const origin = normalizeInput(raw)
    if (!origin) return
    setValue(origin)
    setChecking(true)
    setDoneMsg('')
    setNotSaved(false)
    try {
      const res = await api.checkShareOrigin(origin)
      setCheck(res)
    } catch (e) {
      setCheck(null)
      onError(e)
    } finally {
      setChecking(false)
    }
  }

  const runProvision = async (raw: string) => {
    const origin = normalizeInput(raw)
    if (!origin) return
    setValue(origin)
    setProvisioning(true)
    setDoneMsg('')
    setNotSaved(false)
    try {
      const res = await api.provisionShareOrigin(origin)
      setCheck(res.check)
      onChanged({ ...settings, shareOrigin: res.shareOrigin })
      // The panel saves the origin only when the check that follows passes;
      // shareOrigin is then the one asked for. Otherwise the report below
      // says what is missing and nothing here claims it worked.
      setDoneMsg(res.shareOrigin === res.origin ? t('sharing.originProvisioned') : '')
      setNotSaved(res.shareOrigin !== res.origin)
    } catch (e) {
      onError(e)
    } finally {
      setProvisioning(false)
    }
  }

  const statusText = (c: ShareOriginCheck): string => {
    switch (c.status) {
      case 'ready':
        return t('sharing.originReady')
      case 'needs_dns':
        return t('sharing.originNeedsDns')
      case 'needs_https':
        return t('sharing.originNeedsHttps')
      case 'needs_proxy':
        return t('sharing.originNeedsProxy')
      case 'host_mismatch':
        return t('sharing.originHostMismatch', { host: safeText(c.seenHost || '?') })
      case 'not_public':
        return t('sharing.originNotPublic')
      default:
        return t('sharing.originUnreachable')
    }
  }

  const anyBusy = busy || checking || provisioning

  return (
    <div data-testid="share-origin" className="min-w-0 text-vp-sm text-ink-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Globe size={12} className="shrink-0" />
        <span>{t('sharing.origin')}</span>
        {settings.shareOrigin ? (
          <>
            <code className="min-w-0 truncate font-mono text-ink-2" data-testid="share-origin-value">
              {safeText(settings.shareOrigin)}
            </code>
            <span data-testid="share-origin-mode" data-custom="true">
              {t('sharing.originCustom')}
            </span>
          </>
        ) : (
          <span data-testid="share-origin-mode" data-custom="false">
            {t('sharing.originSameAsPanel')}
          </span>
        )}
        {!editing && (
          <button
            type="button"
            data-testid="share-origin-change"
            onClick={() => {
              setValue(settings.shareOrigin)
              setCheck(null)
              setDoneMsg('')
              setNotSaved(false)
              setEditing(true)
            }}
            className="vp-press rounded-vp px-1.5 py-0.5 text-ink-2 hover:text-ink"
          >
            {t('sharing.originChange')}
          </button>
        )}
      </div>
      {editing && (
        <div className="mt-2 flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <input
              data-testid="share-origin-input"
              value={value}
              onChange={(e) => {
                setValue(e.target.value)
                setCheck(null)
                setDoneMsg('')
                setNotSaved(false)
              }}
              onKeyDown={(e) => {
                if (isEnter(e)) void save(value)
              }}
              placeholder={t('sharing.originPlaceholder')}
              aria-label={t('sharing.origin')}
              className={`${INPUT} min-w-52 flex-1 font-mono @md:max-w-xl`}
            />
            <button
              type="button"
              disabled={anyBusy || value.trim() === ''}
              data-testid="share-origin-check"
              onClick={() => void runCheck(value)}
              className="vp-outline text-vp-sm"
            >
              {checking ? t('sharing.originChecking') : t('sharing.originCheck')}
            </button>
            <button
              type="button"
              disabled={anyBusy}
              data-testid="share-origin-save"
              onClick={() => void save(value)}
              className="vp-primary text-vp-sm"
            >
              {t('sharing.originSave')}
            </button>
            {settings.shareOrigin !== '' && (
              <button
                type="button"
                disabled={anyBusy}
                data-testid="share-origin-reset"
                onClick={() => void save('')}
                className="vp-outline text-vp-sm"
              >
                {t('sharing.originReset')}
              </button>
            )}
            <button
              type="button"
              disabled={anyBusy}
              onClick={() => {
                setEditing(false)
                setCheck(null)
                setDoneMsg('')
                setNotSaved(false)
              }}
              className="vp-outline text-vp-sm"
            >
              {t('share.cancel')}
            </button>
          </div>
          <p className="text-vp-xs text-ink-3">{t('sharing.originWhy')}</p>

          {doneMsg && (
            <p className="flex items-center gap-1.5 text-vp-xs font-medium" style={{ color: 'var(--vp-state-done)' }} data-testid="share-origin-provisioned">
              <Check size={12} className="shrink-0" />
              {doneMsg}
            </p>
          )}

          {notSaved && (
            <p className="flex items-center gap-1.5 text-vp-xs font-medium" style={{ color: 'var(--vp-state-waiting)' }} data-testid="share-origin-not-saved">
              <TriangleAlert size={12} className="shrink-0" />
              {t('sharing.originNotSaved')}
            </p>
          )}

          {check && (
            <div
              data-testid="share-origin-report"
              data-status={check.status}
              className="flex flex-col gap-2 rounded-vp border border-hairline bg-surface-2 px-3 py-2.5 text-vp-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span
                  className="flex items-center gap-1.5 font-medium"
                  style={{ color: check.ready ? 'var(--vp-state-done)' : 'var(--vp-state-waiting)' }}
                >
                  {check.ready ? <Check size={13} className="shrink-0" /> : <TriangleAlert size={13} className="shrink-0" />}
                  {statusText(check)}
                </span>
                {!check.ready && check.provision.canProvision && (
                  <button
                    type="button"
                    disabled={anyBusy || !check.dnsOk}
                    data-testid="share-origin-provision"
                    onClick={() => void runProvision(check.origin)}
                    className="vp-primary text-vp-xs"
                  >
                    <Sparkles size={12} />
                    {provisioning ? t('sharing.originProvisioning') : t('sharing.originProvision')}
                  </button>
                )}
              </div>

              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-ink-2">
                <dt className="font-medium text-ink-3">{t('sharing.originDnsLabel')}</dt>
                <dd className="min-w-0 break-all">
                  {check.dnsOk
                    ? t('sharing.originDnsOk', { ips: check.dnsIps.join(', ') })
                    : safeText(check.dnsError || t('sharing.originNeedsDns'))}
                  {!check.dnsMatchesHost && check.hostIps.length > 0 && (
                    <span className="ml-1.5 text-ink-3">
                      ({t('sharing.originDnsPointTo', { ips: check.hostIps.join(', ') })})
                    </span>
                  )}
                </dd>

                {check.dnsOk && (
                  <>
                    <dt className="font-medium text-ink-3">{t('sharing.originProxyLabel')}</dt>
                    <dd className="min-w-0 break-all">
                      {check.reachable && check.hostForwarded
                        ? t('sharing.originProxyOk')
                        : safeText(check.reachError || t('sharing.originNeedsProxy'))}
                    </dd>
                  </>
                )}

                {check.dnsOk && check.tlsRequired && (
                  <>
                    <dt className="font-medium text-ink-3">{t('sharing.originTlsLabel')}</dt>
                    <dd className="min-w-0 break-all">
                      {check.tlsOk
                        ? t('sharing.originTlsOk', {
                            date: new Date(check.tlsNotAfter * 1000).toISOString().slice(0, 10),
                          })
                        : safeText(check.tlsError || t('sharing.originNeedsHttps'))}
                    </dd>
                  </>
                )}
              </dl>

              {!check.ready && !check.provision.canProvision && check.provision.snippet && (
                <div className="mt-1 flex flex-col gap-1.5 border-t border-hairline pt-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-ink-3">
                    <span>
                      {t('sharing.originManualHint')}
                      {check.provision.reason ? ` (${safeText(check.provision.reason)})` : ''}
                    </span>
                    <button
                      type="button"
                      data-testid="share-origin-copy-snippet"
                      onClick={() => copyTextInGesture(check.provision.snippet, setCopiedSnippet)}
                      className="vp-outline text-vp-xs"
                    >
                      <Copy size={11} />
                      {copiedSnippet ? t('sharing.originCopiedSnippet') : t('sharing.originCopySnippet')}
                    </button>
                  </div>
                  <pre className="max-h-40 overflow-auto rounded-vp border border-hairline bg-surface p-2 font-mono text-vp-xs leading-relaxed text-ink-2">
                    {check.provision.snippet}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function randomPasscode(len = 10): string {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789ABCDEFGHJKMNPQRSTUVWXYZ'
  const buf = new Uint8Array(len)
  crypto.getRandomValues(buf)
  let out = ''
  for (let i = 0; i < len; i++) out += chars[buf[i] % chars.length]
  return out
}

/**
 * Panel-wide shared password for share links, with one-click protection of
 * existing public links and instant session revocation.
 */
function SharePasswordLine({
  settings,
  onChanged,
  onNotice,
  onRefresh,
  onError,
}: {
  settings: SharingSettings
  onChanged: (next: SharingSettings) => void
  onNotice: (msg: string) => void
  onRefresh: () => void
  onError: (e: unknown) => void
}) {
  const [editing, setEditing] = useState(false)
  const [pw, setPw] = useState('')
  const [showInput, setShowInput] = useState(false)
  const [inputArmed, setInputArmed] = useState(false)
  const [revealed, setRevealed] = useState('')
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)

  const save = async (nextPassword: string) => {
    setBusy(true)
    try {
      const next = await api.setSharedSharePassword(nextPassword)
      onChanged(next)
      setEditing(false)
      setPw('')
      setRevealed('')
      onRefresh()
    } catch (e) {
      onError(e)
    } finally {
      setBusy(false)
    }
  }

  const reveal = async () => {
    if (revealed) {
      setRevealed('')
      return
    }
    setBusy(true)
    try {
      const got = await api.sharedSharePassword()
      setRevealed(got.password)
      setCopied(false)
    } catch (e) {
      onError(e)
    } finally {
      setBusy(false)
    }
  }

  const applyAll = () =>
    confirmThen(
      {
        title: t('sharing.passwordApplyAllTitle', { n: settings.publicLinkCount }),
        body: t('sharing.passwordApplyAllBody'),
        confirm: t('sharing.passwordApplyAll', { n: settings.publicLinkCount }),
        cancel: t('ask.cancel'),
      },
      async () => {
        setBusy(true)
        try {
          const res = await api.applySharedPasswordAll()
          onChanged(res.settings)
          onNotice(t('sharing.passwordApplied', { n: res.updated }))
          onRefresh()
        } catch (e) {
          onError(e)
        } finally {
          setBusy(false)
        }
      },
    )

  const revokeAll = () =>
    confirmThen(
      {
        title: t('sharing.revokeSessionsTitle'),
        body: t('sharing.revokeSessionsBody'),
        confirm: t('sharing.revokeSessions'),
        cancel: t('ask.cancel'),
        destructive: true,
      },
      async () => {
        setBusy(true)
        try {
          await api.revokeSharedSessions()
          onNotice(t('sharing.sessionsRevoked'))
        } catch (e) {
          onError(e)
        } finally {
          setBusy(false)
        }
      },
    )

  return (
    <div data-testid="share-password" className="min-w-0 text-vp-sm text-ink-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <KeyRound size={12} className="shrink-0" />
        <span>{t('sharing.password')}</span>
        <span
          data-testid="share-password-state"
          data-set={settings.sharedPasswordSet}
          className={settings.sharedPasswordSet ? 'text-ink-2' : 'text-ink-3'}
        >
          {settings.sharedPasswordSet ? t('sharing.passwordSet') : t('sharing.passwordUnset')}
        </span>
        {!editing && (
          <>
            {settings.sharedPasswordSet && settings.sharedPasswordViewable && (
              <button
                type="button"
                disabled={busy}
                data-testid="share-password-reveal"
                onClick={() => void reveal()}
                className="vp-outline text-vp-xs"
              >
                {revealed ? t('sharing.passwordHide') : t('sharing.passwordView')}
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              data-testid="share-password-change"
              onClick={() => {
                setPw('')
                setShowInput(false)
                setInputArmed(false)
                setEditing(true)
              }}
              className="vp-outline text-vp-xs"
            >
              {settings.sharedPasswordSet ? t('sharing.passwordChange') : t('sharing.passwordSetup')}
            </button>
            {settings.sharedPasswordSet && settings.publicLinkCount > 0 && (
              <button
                type="button"
                disabled={busy}
                data-testid="share-password-apply-all"
                onClick={() => void applyAll()}
                className="vp-outline text-vp-xs"
              >
                <ShieldCheck size={11} />
                {t('sharing.passwordApplyAll', { n: settings.publicLinkCount })}
              </button>
            )}
            {settings.sharedPasswordSet && (
              <button
                type="button"
                disabled={busy}
                data-testid="share-password-revoke-sessions"
                onClick={() => void revokeAll()}
                className="vp-outline text-vp-xs"
              >
                <UserX size={11} />
                {t('sharing.revokeSessions')}
              </button>
            )}
          </>
        )}
      </div>

      {revealed && !editing && (
        <div
          data-testid="share-password-revealed"
          className="mt-2 flex flex-wrap items-center gap-2 rounded-vp border border-hairline bg-surface-2 px-2.5 py-1.5"
        >
          <code className="font-mono text-vp-sm text-ink">{revealed}</code>
          <button
            type="button"
            data-testid="share-password-copy"
            onClick={() => copyTextInGesture(revealed, setCopied)}
            className="vp-outline text-vp-xs"
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            {copied ? t('sharing.passwordCopied') : t('sharing.passwordCopy')}
          </button>
        </div>
      )}

      {editing && (
        <div className="mt-2 flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex min-w-48 flex-1 items-center gap-1 @md:max-w-sm">
              {/* readOnly until user interaction + no -webkit-text-security on
                  empty values keeps Chrome Password Manager from treating this
                  setting as the panel's own login form. */}
              <input
                name="share_global_code"
                type="text"
                readOnly={!inputArmed}
                onFocus={() => setInputArmed(true)}
                onPointerDown={() => setInputArmed(true)}
                autoComplete="off"
                spellCheck={false}
                data-1p-ignore="true"
                data-lpignore="true"
                data-testid="share-password-input"
                value={pw}
                onChange={(e) => setPw(e.target.value)}
                onKeyDown={(e) => {
                  if (isEnter(e) && pw.length >= 8) void save(pw)
                }}
                placeholder={t('sharing.passwordPlaceholder')}
                aria-label={t('sharing.password')}
                style={showInput || pw === '' ? undefined : ({ WebkitTextSecurity: 'disc' } as CSSProperties)}
                className={`${INPUT} font-mono`}
              />
              <button
                type="button"
                onClick={() => setShowInput((v) => !v)}
                title={showInput ? t('sharing.passwordHide') : t('sharing.passwordView')}
                aria-label={showInput ? t('sharing.passwordHide') : t('sharing.passwordView')}
                className="vp-control vp-tap"
              >
                {showInput ? <EyeOff size={13} /> : <Eye size={13} />}
              </button>
            </div>
            <button
              type="button"
              disabled={busy}
              data-testid="share-password-generate"
              onClick={() => {
                setInputArmed(true)
                setPw(randomPasscode())
                setShowInput(true)
              }}
              className="vp-outline text-vp-sm"
            >
              <Sparkles size={12} />
              {t('sharing.passwordGenerate')}
            </button>
            <button
              type="button"
              disabled={busy || pw.length < 8}
              data-testid="share-password-save"
              onClick={() => void save(pw)}
              className="vp-primary text-vp-sm"
            >
              {t('sharing.passwordSave')}
            </button>
            {settings.sharedPasswordSet && (
              <button
                type="button"
                disabled={busy}
                data-testid="share-password-clear"
                onClick={() => void save('')}
                className="vp-outline text-vp-sm"
              >
                {t('sharing.passwordClear')}
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setEditing(false)
                setPw('')
              }}
              className="vp-outline text-vp-sm"
            >
              {t('share.cancel')}
            </button>
          </div>
          <p className="text-vp-xs text-ink-3">{t('sharing.passwordWhy')}</p>
        </div>
      )}
    </div>
  )
}

function NewPage({
  catalogue,
  onCancel,
  onMade,
  onError,
}: {
  catalogue: SharePageCatalogue | null
  onCancel: () => void
  onMade: (page: SharePage, startAgent: boolean) => void
  onError: (e: unknown) => void
}) {
  const [name, setName] = useState('')
  const [template, setTemplate] = useState('blank')
  const [dir, setDir] = useState('')
  const [startAgent, setStartAgent] = useState(true)
  const [busy, setBusy] = useState(false)
  // `page-page` is what an empty name used to produce here, which reads as a
  // defect rather than as a placeholder.
  const where = catalogue?.pagesRoot ? `${catalogue.pagesRoot}/page-${slugOf(name) || '…'}` : ''

  const create = async () => {
    const trimmed = name.trim()
    if (!trimmed) return
    setBusy(true)
    try {
      const page = await api.createPage({ name: trimmed, template, sourceDir: dir.trim() })
      onMade(page, startAgent)
    } catch (e) {
      onError(e)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      data-testid="page-form"
      className="vp-panel-in mb-3 rounded-vp-lg border border-accent/40 bg-surface p-4 shadow-sm"
    >
      <div className="mb-3 flex items-center gap-2">
        <Plus size={14} className="shrink-0 text-ink-3" />
        <h3 className="text-vp-md font-medium text-ink">{t('page.create')}</h3>
      </div>
      <div className="mb-3 grid grid-cols-1 gap-x-3 gap-y-2 @md:grid-cols-2">
        <Field label={t('page.nameLabel')} htmlFor="page-name">
          <input
            id="page-name"
            data-testid="page-new-name"
            value={name}
            maxLength={64}
            autoFocus
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (isEnter(e)) void create()
            }}
            placeholder={t('page.namePlaceholder')}
            className={INPUT}
          />
        </Field>
        <Field label={t('page.template')} htmlFor="page-template">
          <select
            id="page-template"
            data-testid="page-new-template"
            value={template}
            onChange={(e) => setTemplate(e.target.value)}
            className={INPUT}
          >
            {(catalogue?.templates ?? [{ id: 'blank', sections: [] }]).map((tpl) => (
              <option key={tpl.id} value={tpl.id}>
                {TEMPLATE_LABEL[tpl.id] ? t(TEMPLATE_LABEL[tpl.id]) : tpl.id}
              </option>
            ))}
            <option value="">{t('page.adopt')}</option>
          </select>
        </Field>
        <div className="@md:col-span-2">
          <Field label={t('page.dir')} htmlFor="page-dir">
            <input
              id="page-dir"
              data-testid="page-new-dir"
              value={dir}
              onChange={(e) => setDir(e.target.value)}
              placeholder={template === '' ? t('page.dirExisting') : where}
              className={`${INPUT} font-mono`}
            />
          </Field>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-3">
        <label className="flex items-center gap-2 text-vp-sm text-ink-2">
          <input
            type="checkbox"
            data-testid="page-new-agent"
            checked={startAgent}
            onChange={(e) => setStartAgent(e.target.checked)}
          />
          {t('page.startAgent')}
        </label>
        <span className="flex items-center gap-2">
          <button type="button" onClick={onCancel} className="vp-outline text-vp-sm">
            {t('share.cancel')}
          </button>
          <button
            type="button"
            data-testid="page-create"
            disabled={busy || name.trim() === '' || (template === '' && dir.trim() === '')}
            onClick={() => void create()}
            className="vp-primary text-vp-sm"
          >
            {t('page.create')}
          </button>
        </span>
      </div>
    </div>
  )
}

function PageCard({
  page,
  detail,
  links,
  projects,
  sessions,
  visitorWrites,
  sharedPasswordSet,
  onOpen,
  onChanged,
}: {
  page: SharePageRow
  detail: SharePageDetail | null
  links: ShareLink[]
  projects: Project[]
  sessions: Session[]
  visitorWrites: boolean
  sharedPasswordSet: boolean
  onOpen: () => void
  onChanged: () => void
}) {
  const [versions, setVersions] = useState(false)
  const [busy, setBusy] = useState(false)
  const [managing, setManaging] = useState(false)
  const caps = detail?.capabilities
  const manageable = caps !== undefined && (caps.data || caps.admin || caps.sources || caps.server)

  // What went wrong with something done on this card, said on this card.
  //
  // It used to go to the page's one error line, above the whole list. A card
  // far down that list -- the twentieth page -- asked "delete this?", took
  // yes, got a refusal, and printed it a screen above where anybody was
  // looking: the confirmation appeared to do nothing at all.
  const [cardError, setCardError] = useState('')
  const fail = (e: unknown) => {
    if (e instanceof CodedError && e.code === 'page_has_links') {
      setCardError(t('page.deleteLinksChanged'))
      // The list the question was asked from is stale; the next one is not.
      onChanged()
      return
    }
    setCardError(e instanceof Error ? e.message : String(e))
  }

  // Asked in the panel's own dialog: an inline second step cannot live in a
  // menu, and this is the one action here that cannot be undone.
  //
  // A page that links still draw is deleted with them, and the question says
  // so by name, because the alternative -- refusing, and leaving the person to
  // revoke each link first -- was a "yes" that did nothing. The ids sent are
  // the ones on screen when the question was asked: a link an agent mints
  // while the dialog is open is refused by the server, not revoked unseen.
  const remove = () => {
    const named = links
    const sep = getLang() === 'zh' ? '、' : ', '
    const names = named.map((l) => `${safeText(l.name)} (${l.prefix}…)`).join(sep)
    return confirmThen(
      {
        title: t('page.deleteTitle', { name: safeText(page.name) }),
        body:
          named.length === 0
            ? t('page.deleteBody')
            : [t('page.deleteBodyLinks', { n: named.length, names }), t('page.deleteBody')].join(
                getLang() === 'zh' ? '' : ' ',
              ),
        confirm: named.length === 0 ? t('page.delete') : t('page.deleteWithLinks'),
        cancel: t('ask.cancel'),
        destructive: true,
      },
      () => act(() => api.deletePage(page.id, named.map((l) => l.id))),
    )
  }

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setCardError('')
    try {
      await fn()
      onChanged()
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  return (
    // One card per page: a header that says which page and what to do with
    // it, then the links that show it. It was a row of a name, a status, two
    // buttons and five glyphs, all at one weight, with the links indented
    // underneath -- which is why nothing on it said what to press.
    <article
      data-testid="page-row"
      data-page={page.id}
      // A container, so the queries inside it measure the card rather than the
      // window -- the reason the Conventions section gives for `@container`
      // holds one level down too.
      className="@container rounded-vp-lg border border-hairline bg-surface text-vp-base shadow-sm"
    >
      <header className="flex flex-wrap items-start gap-x-3 gap-y-2 p-3 @md:p-4">
        <IconTile icon={PanelsTopLeft} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 truncate text-vp-md font-medium text-ink">{safeText(page.name)}</h2>
            {/* Published or not, as a chip beside the name rather than as a
                word at the far end of the row: it is the first thing somebody
                needs, because an unpublished page has no links yet. */}
            <Chip tone={page.publishedVersion > 0 ? 'accent' : 'warn'} testid="page-status">
              {page.publishedVersion > 0
                ? t('page.published', { v: page.publishedVersion })
                : t('page.unpublished')}
            </Chip>
          </div>
          <code className="mt-0.5 block truncate font-mono text-vp-xs text-ink-3" data-testid="page-dir">
            {safeText(page.sourceDir)}
          </code>
          {!page.sourceExists && (
            <p className="mt-0.5 text-vp-xs" style={{ color: 'var(--vp-state-waiting)' }} data-testid="page-dir-gone">
              {page.publishedVersion > 0
                ? t('page.dirGoneRestore', { v: page.publishedVersion })
                : t('page.dirGone')}
            </p>
          )}
        </div>
        {/* What somebody does every day, in words; the rest behind one button.
            Its own line in a narrow card, so the page's name is never the
            thing that gives way to the buttons. */}
        <div className="flex w-full shrink-0 flex-wrap items-center justify-end gap-1.5 @xl:w-auto">
          <button
            type="button"
            data-testid="page-open"
            disabled={busy}
            onClick={onOpen}
            title={page.sourceExists ? t('page.openWhy') : t('page.restoreWhy')}
            // The one verb on this card somebody presses every day, so it
            // carries the accent while the rest are plain outlines.
            className="vp-outline text-vp-sm"
            style={{ borderColor: 'color-mix(in srgb, var(--vp-accent) 50%, transparent)', color: 'var(--vp-accent)' }}
          >
            <FolderOpen size={12} />
            {page.sourceExists ? t('page.open') : t('page.restore')}
          </button>
          <button
            type="button"
            data-testid="page-publish"
            disabled={busy || !page.sourceExists}
            onClick={() => void act(() => api.publishPage(page.id, ''))}
            title={t('page.publishWhy')}
            className="vp-outline text-vp-sm"
          >
            <Upload size={12} />
            {t('page.publish')}
          </button>
          {manageable && (
            <button
              type="button"
              data-testid="page-manage-open"
              onClick={() => setManaging(true)}
              title={t('manage.why')}
              className="vp-outline text-vp-sm"
            >
              <SlidersHorizontal size={12} />
              {t('manage.open')}
            </button>
          )}
          <Menu
            testid="page-more"
            label={t('menu.moreFor', { name: safeText(page.name) })}
            items={[
              {
                label: t('page.history'),
                icon: History,
                testid: 'page-history',
                checked: versions,
                onSelect: () => setVersions(!versions),
              },
              {
                label: t('page.fork'),
                icon: GitFork,
                testid: 'page-fork',
                disabled: busy || !page.sourceExists,
                onSelect: () => void act(() => api.forkPage(page.id, '')),
              },
              {
                label: t('page.export'),
                icon: Download,
                testid: 'page-export',
                href: api.exportPageURL(page.id),
                download: true,
              },
              {
                label: t('page.delete'),
                icon: Trash2,
                testid: 'page-delete',
                destructive: true,
                onSelect: () => void remove(),
              },
            ]}
          />
        </div>
      </header>

      {cardError && (
        <p
          role="alert"
          data-testid="page-error"
          className="flex items-start gap-1.5 px-3 pb-3 text-vp-sm @md:px-4"
          style={{ color: 'var(--vp-state-crashed)' }}
        >
          {/* Red line 4: the glyph says "error" where the red does not arrive. */}
          <TriangleAlert size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0">{safeText(cardError)}</span>
        </p>
      )}

      {versions && detail && (
        <div className="border-t border-hairline px-3 py-3 @md:px-4">
          <BlockTitle count={detail.versions.filter((v) => !v.candidate).length}>{t('page.history')}</BlockTitle>
          <ul data-testid="page-versions" className="mt-2 flex flex-col gap-1 text-vp-sm">
            {detail.versions.filter((v) => !v.candidate).length === 0 && (
              <li className="text-ink-3">{t('page.noVersions')}</li>
            )}
            {detail.versions
              .filter((v) => !v.candidate)
              .map((v) => (
                <li
                  key={v.version}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-vp border border-hairline bg-surface-2 px-2 py-1.5"
                >
                  <span className="tabular shrink-0 font-medium text-ink">v{v.version}</span>
                  <span className="shrink-0 text-vp-xs text-ink-3">
                    {new Date(v.createdAt * 1000).toLocaleString()}
                  </span>
                  {v.commitSha && (
                    <code className="shrink-0 font-mono text-vp-xs text-ink-3">
                      {v.commitSha.slice(0, 8)}
                      {v.dirty ? '*' : ''}
                    </code>
                  )}
                  {/* The server fills an empty note with the version, so a
                      row read "v1 … v1" until this dropped the echo. */}
                  <span className="min-w-0 flex-1 truncate text-ink-2">
                    {v.note === `v${v.version}` ? '' : safeText(v.note)}
                  </span>
                  {v.version === detail.page.publishedVersion ? (
                    <Chip tone="accent">{t('page.current')}</Chip>
                  ) : (
                    <button
                      type="button"
                      data-testid="page-rollback"
                      onClick={() => void act(() => api.rollbackPage(page.id, v.version))}
                      className="vp-outline shrink-0 text-vp-xs"
                    >
                      {t('page.rollback')}
                    </button>
                  )}
                </li>
              ))}
          </ul>
        </div>
      )}

      {managing && caps && <ManageDialog page={page} capabilities={caps} onClose={() => setManaging(false)} />}

      <PageLinks
        page={page}
        detail={detail}
        links={links}
        projects={projects}
        sessions={sessions}
        visitorWrites={visitorWrites}
        sharedPasswordSet={sharedPasswordSet}
        onChanged={onChanged}
        onError={(m) => setCardError(m)}
      />
    </article>
  )
}
