import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronLeft,
  Download,
  ExternalLink,
  File,
  Folder,
  FolderPlus,
  RefreshCw,
  Settings2,
  Upload,
  X,
} from 'lucide-react'
import { safeText } from '../text'

import { api } from '../../protocol/api'
import type { FileEntry, FileListing } from '../../protocol/wire'
import { t, useLang } from '../../i18n'
import type { PanelDensity } from '../chrome'
import { filesFrom, uploadFiles } from '../upload'
import { LazyFileViewer } from '../viewer/lazy'
import { Presence } from '../Presence'
import { RepoLine } from './RepoLine'
import { copyTextInGesture } from '../../clipboard'
import { formatAgo } from './ago'
import { formatBytes } from './preview'
import { filterEntries, moveRow, treeAction } from './treeKeys'
import { crumbs } from '../viewer/nav'

/**
 * A one-directory-at-a-time browser rather than an expanding tree.
 *
 * A tree in a narrow column spends most of its width on indentation, and the
 * question this panel answers is "what is in here", not "show me the whole
 * repository at once".
 *
 * It is also the way files go *in*. Dropping a screenshot on the terminal has
 * always worked, but that route puts the file next to the session and types
 * the path at the prompt — it is a way of handing something to an agent, not a
 * way of putting a file somewhere. This one puts it in the directory you are
 * looking at, which is the other half of the question, and the two share
 * everything but that last step (see components/upload.ts).
 */
// Its own chunk: the section, its dialogs and the copy walker are drawn
// only in the files panel, and the main bundle has a budget.
const MountsSection = lazy(() => import('../mounts/Mounts').then((m) => ({ default: m.MountsSection })))

export function FileTree({
  projectId,
  projectName,
  density = 'narrow',
  onOpenRepo,
  pageLine,
  revealDir,
}: {
  projectId: string
  /** The viewer's breadcrumb starts here rather than at a bare `/`. */
  projectName: string
  density?: PanelDensity
  /** Opens the repository panel from the status line above the listing. */
  onOpenRepo?: () => void
  /** The share page's line, when this directory is a page's draft. */
  pageLine?: React.ReactNode
  /** Navigates the tree when a folder link in the terminal is clicked. */
  revealDir?: { path: string; seq: number } | null
}) {
  useLang()
  // The caller keys this component by project, so switching projects gives a
  // fresh instance starting at the root. Resetting state from an effect
  // instead would render one frame against the wrong project's path.
  const [path, setPath] = useState(() => revealDir?.path ?? '')
  const [listing, setListing] = useState<FileListing | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Bumped to refetch the same directory. The listing is a snapshot of a
  // directory that agents are actively writing into, and without this the only
  // way to see a file one just produced is to leave the panel and come back.
  const [reloads, setReloads] = useState(0)
  const [dropping, setDropping] = useState(false)
  const [note, setNote] = useState('')
  // Fraction of the running upload, null when none is. The note says what is
  // happening; this says how far it has got.
  const [uploadProgress, setUploadProgress] = useState<number | null>(null)
  // How many uploads are in flight. Only the last one out turns the bar off.
  const running = useRef(0)
  const [making, setMaking] = useState(false)
  // Closed on every path change, or the menu for one directory stays open over
  // the next one and the link it makes is not the directory on screen.
  const [previewMenu, setPreviewMenu] = useState(false)
  // The advanced form, or null. Held here rather than in the menu so that
  // closing the menu to open it does not take the form with it.
  const [previewForm, setPreviewForm] = useState<null | {
    address: string
    expiresIn: number
    allowExternal: boolean
  }>(null)
  const [newName, setNewName] = useState('')
  const [previewing, setPreviewing] = useState<FileEntry | null>(null)
  const [revealSeen, setRevealSeen] = useState(revealDir?.seq ?? 0)
  if ((revealDir?.seq ?? 0) !== revealSeen) {
    setRevealSeen(revealDir?.seq ?? 0)
    if (revealDir) {
      setPreviewing(null)
      setPath(revealDir.path)
      setReloads((n) => n + 1)
    }
  }
  // One clock for the whole listing, set when the listing lands. A Date.now()
  // in the body is a value that changes without the component being told —
  // React's purity rule refuses it — and one clock means forty rows cannot
  // disagree about what time it is. Same reason GitPanel keeps one.
  const [readAt, setReadAt] = useState(() => Math.floor(Date.now() / 1000))
  const rootRef = useRef<HTMLDivElement | null>(null)
  const chooserRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    // The documented shape for fetching in an effect: the state update happens
    // in a callback, and a flag stops a response that arrives after the
    // directory changed from overwriting the newer one.
    let ignore = false
    api
      .files(projectId, path)
      .then((l) => {
        if (ignore) return
        setListing(l)
        setReadAt(Math.floor(Date.now() / 1000))
        setError(null)
      })
      .catch((e: unknown) => {
        if (!ignore) setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      ignore = true
    }
  }, [projectId, path, reloads])

  const take = useCallback(
    (files: File[]) => {
      if (files.length === 0) return
      // Counted, because a second drop while the first is still going used to
      // end with the first one's `finally` clearing the second one's bar: it
      // uploaded with nothing on screen saying so.
      running.current += 1
      setUploadProgress(0)
      void uploadFiles(projectId, path, files, setNote, setUploadProgress)
        .then((paths) => {
          // Reread rather than splice the new names in. The upload is not the
          // only thing writing here — that is the whole premise of the panel —
          // so the honest picture is the one the server has.
          if (paths.length > 0) setReloads((n) => n + 1)
        })
        .finally(() => {
          running.current -= 1
          if (running.current === 0) setUploadProgress(null)
        })
    },
    [projectId, path],
  )

  /**
   * A screenshot on the clipboard, which is the case this exists for.
   *
   * On window rather than on the panel, because a div cannot receive a paste
   * unless it holds focus, and a listener that needs a click on the file list
   * first would never fire. So the element cannot select the event and the
   * guard below has to.
   *
   * It takes the paste only when the target is inside this panel, and the
   * panel is marked `data-vp-paste-own` so that App's handler stands down for
   * exactly the same events. Two handlers, one predicate, opposite answers.
   *
   * `|| target === document.body` used to be part of that condition, and it is
   * the bug this shape exists to prevent. Nothing focused means `e.target` is
   * the body, which is where focus sits after almost every click — and it is
   * also the precise case App's document handler was added for. So a paste
   * with nothing focused was claimed by both and uploaded twice, once beside
   * the session and once into the browsed directory. Reported as one paste
   * producing two images.
   *
   * A paste aimed at nothing belongs to the session, not to whichever panel
   * happens to be open: the session is what the person was working in.
   */
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const root = rootRef.current
      const target = e.target as Node | null
      if (!root || !target) return
      if (!root.contains(target)) return
      const files = filesFrom(e.clipboardData)
      if (files.length === 0) return
      // Only now: preventing the default for a text paste would break the
      // ordinary case in order to serve the rare one.
      e.preventDefault()
      take(files)
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [take])

  const here = listing ? listing.path || '/' : path || '/'

  // The keyboard's place in the listing (docs/file-preview.md, "Keys"): one
  // row is in the tab order and marked current, the arrows move it, typing
  // filters by name. Both start over in every directory; coming back up lands
  // on the directory just left, so up and back in is not a walk from the top.
  const [filter, setFilter] = useState('')
  const [active, setActive] = useState(0)
  const [cameFrom, setCameFrom] = useState<string | null>(null)
  const [shownPath, setShownPath] = useState<string | null>(null)
  const shownEntries = useMemo(() => filterEntries(listing?.entries ?? [], filter), [listing, filter])
  if (listing && listing.path !== shownPath) {
    // A new directory arrived: adjusted while rendering, as React has it for
    // state that follows a value.
    setShownPath(listing.path)
    setFilter('')
    const back = cameFrom === null ? -1 : listing.entries.findIndex((x) => x.path === cameFrom)
    setActive(Math.max(0, back))
  }
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([])
  // Whether the keyboard moved the row, so the focus follows it; a click or a
  // listing arriving moves the row without taking the focus from wherever it is.
  const keyMoved = useRef(false)
  // The directory the focus is waiting to land in. Moving between
  // directories replaces every row, the focused one included, and the new
  // listing arrives a request later: focusing on the next render put it on
  // a row that was about to go, and the focus fell to the page with it.
  const focusIn = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (focusIn.current !== null && listing?.path === focusIn.current) {
      focusIn.current = null
      rowRefs.current[active]?.focus()
      return
    }
    if (!keyMoved.current) return
    keyMoved.current = false
    rowRefs.current[active]?.focus()
  })
  const goParent = () => {
    if (listing?.parent == null) return
    setCameFrom(listing.path)
    focusIn.current = listing.parent
    setPath(listing.parent)
  }
  const onListKey = (ev: React.KeyboardEvent) => {
    // Not from a field: the new folder's name and the link form are typing.
    if (ev.target instanceof HTMLInputElement || ev.target instanceof HTMLTextAreaElement) return
    const a = treeAction(ev.nativeEvent, filter !== '')
    if (!a) return
    ev.preventDefault()
    switch (a.t) {
      case 'parent':
        goParent()
        return
      case 'type':
        setFilter((f) => f + a.char)
        setActive(0)
        keyMoved.current = true
        return
      case 'backspaceFilter':
        setFilter((f) => [...f].slice(0, -1).join(''))
        setActive(0)
        keyMoved.current = true
        return
      case 'clearFilter':
        setFilter('')
        keyMoved.current = true
        return
      default:
        keyMoved.current = true
        setActive((i) => moveRow(i, shownEntries.length, a))
    }
  }

  const open = (e: FileEntry) => {
    if (e.isDir) {
      setCameFrom(null)
      // Into a directory by the keyboard, the focus goes with it.
      if (document.activeElement?.closest('[data-testid="file-entry"]')) focusIn.current = e.path
      setPath(e.path)
    } else setPreviewing(e)
  }

  // Lifted out of the button because two menu items run it. The only
  // difference between them is the flag, which is the point: everything about
  // making the link -- the expiry, the name, the clipboard fallback -- is one
  // decision made once.
  const makePreview = (opts: { expiresIn: number; address?: string; allowExternal?: boolean }) =>
    api
      .createPreview({
        projectId,
        path,
        name: path.split('/').pop() || 'preview',
        ...opts,
      })
      .then((made) => {
        const url = `${window.location.origin}/preview/${made.token}/`
        // Through clipboard.ts, which is the only module allowed to touch
        // navigator.clipboard -- there is a test for that, and it caught this
        // line written the other way.
        copyTextInGesture(url, (ok) => {
          if (ok) {
            setNote(t('files.previewCopied'))
            return
          }
          // A clipboard the browser refused. The link is useless if it only
          // ever existed inside a toast, so it opens instead.
          window.open(url, '_blank', 'noopener,noreferrer')
        })
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))

  return (
    <div
      ref={rootRef}
      data-vp-paste-own=""
      data-testid="file-tree"
      // Focusable so a keyboard can reach the panel and paste into it, and
      // min-h-full so the drop target is the whole column rather than only the
      // rows — dropping a file into the space under a short listing is the
      // gesture people actually make.
      tabIndex={0}
      aria-label={t('files.panel')}
      className="relative min-h-full py-1"
      onDragOver={(e) => {
        // Both handlers, and both preventDefault: without dragover the drop
        // never fires, and the browser navigates to the file instead.
        if (!e.dataTransfer) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        setDropping(true)
      }}
      onDragLeave={(e) => {
        // Only when the pointer has left the panel itself. dragleave fires for
        // every child it crosses, and acting on those flickers the overlay all
        // the way down the list.
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false)
      }}
      onDrop={(e) => {
        if (!e.dataTransfer) return
        e.preventDefault()
        setDropping(false)
        take(filesFrom(e.dataTransfer))
      }}
    >
      {/* The repository, as one line above the listing rather than as a panel
          below it or a tab beside it. It is a fact about the directory this
          list is showing, so it belongs against the path it is about — and the
          rest of it (the changed files, the commits, the pull requests) is one
          press away rather than permanently taking a third of the column. */}
      {onOpenRepo && <RepoLine projectId={projectId} onOpen={onOpenRepo} />}
      {pageLine}

      <div className="flex items-center gap-1 px-2 py-1">
        {listing?.parent != null && (
          <button
            type="button"
            onClick={goParent}
            title={t('files.up')}
            aria-label={t('files.up')}
            className="vp-control"
          >
            <ChevronLeft size={13} />
          </button>
        )}
        {/* Where this is, from the project's name: each directory a place to go
            back to. The root was a bare `/`, which says nothing about which
            project this is. */}
        <nav
          aria-label={t('files.where')}
          data-testid="file-crumbs"
          className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden text-vp-sm text-ink-2"
          title={safeText(here)}
        >
          {crumbs(`${listing?.path ?? path}/.`, projectName).map((c, i, all) =>
            i === all.length - 1 ? (
              <span key={c.path} aria-current="page" className="min-w-0 truncate text-ink">
                {safeText(c.name)}
              </span>
            ) : (
              <span key={c.path} className="flex min-w-0 shrink items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => setPath(c.path)}
                  data-testid="file-crumb"
                  className="min-w-0 truncate rounded-md px-0.5 hover:bg-surface-2 hover:text-ink"
                >
                  {safeText(c.name)}
                </button>
                <span aria-hidden="true">/</span>
              </span>
            ),
          )}
        </nav>
        {/* How many things are in here, which the server has always sent as
            `total` and the panel only ever read when it was capped. A count
            beside the path is the difference between "this directory is empty"
            and "this listing has not arrived", and it is one number in space
            that was blank. */}
        {listing && listing.entries.length > 0 && (
          <span data-testid="file-count" className="tabular shrink-0 text-vp-xs text-ink-2">
            {t('files.count', { n: listing.total.toLocaleString() })}
          </span>
        )}
        {/* The third way in, after dropping and pasting. It is the only one
            that works on a phone, where there is nothing to drag from and no
            clipboard with a file on it. */}
        <button
          type="button"
          data-testid="file-upload"
          onClick={() => chooserRef.current?.click()}
          title={t('files.choose')}
          className="vp-control"
        >
          <Upload size={13} />
        </button>
        <input
          ref={chooserRef}
          type="file"
          multiple
          data-testid="file-chooser"
          className="hidden"
          onChange={(e) => {
            take([...(e.target.files ?? [])])
            // Cleared so that choosing the same file twice fires change twice.
            // Without it, an upload that failed on a name clash cannot be
            // retried after the clash is dealt with.
            e.target.value = ''
          }}
        />
        {/* Making a directory, which the tree could not do and the directory
            picker has been able to do since it existed -- against the home
            directory, not against the project you are looking at.
            
            An inline field rather than window.prompt: the browser's dialogs are
            the operating system's chrome in the operating system's language,
            and no-raw-dialogs.test.ts is what says so. */}
        <button
          type="button"
          data-testid="file-mkdir"
          onClick={() => setMaking((v) => !v)}
          aria-pressed={making}
          title={t('files.newFolder')}
          className="vp-control"
        >
          <FolderPlus size={13} />
        </button>
        {/* This directory, as a page.

            The one control that produces a URL rather than changing something,
            so it copies the link and says so rather than navigating: a preview
            is usually wanted on the *other* screen -- a phone, a second
            monitor -- and a panel that took over this tab would be the wrong
            answer to 「方便我去预览」.

            A day's expiry, not forever. The token is the authority (see
            docs/api.md), so a link that never expires is a capability with no
            end, made with one press, for a directory somebody has since
            forgotten about.

            Two items rather than one press, and the second one is why. The
            policy a preview is served under forbids every outbound request,
            which is what makes a link safe to hand out -- and it is also why a
            page an agent just wrote renders blank: three.js off a CDN, a font
            off Google, and a console full of refusals. 「预览的时候好像会报错
            好多」. The choice is on the link because it is a real trade, and it
            is a menu rather than a modifier key because a preview is opened on
            a phone as often as on a desktop. */}
        <div className="relative">
          <button
            type="button"
            data-testid="file-preview"
            aria-haspopup="menu"
            aria-expanded={previewMenu}
            onClick={() => setPreviewMenu((v) => !v)}
            title={t('files.preview')}
            className="vp-control"
          >
            <ExternalLink size={13} />
          </button>
          {previewMenu && (
            <div
              role="menu"
              data-testid="file-preview-menu"
              className="vp-panel-in absolute top-8 right-0 z-30 min-w-56 rounded-vp border border-hairline p-1 vp-solid"
            >
              {([false, true] as const).map((external) => (
                <button
                  key={String(external)}
                  type="button"
                  role="menuitem"
                  data-testid={external ? 'file-preview-external' : 'file-preview-sealed'}
                  onClick={() => {
                    setPreviewMenu(false)
                    void makePreview({ expiresIn: 86400, allowExternal: external })
                  }}
                  className="vp-press flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left text-vp-base text-ink-2 transition-colors duration-200 ease-vp hover:bg-surface-2 hover:text-ink"
                >
                  <span className="truncate">
                    {external ? t('files.previewExternal') : t('files.previewSealed')}
                  </span>
                  <span className="text-vp-sm text-ink-3">
                    {external ? t('files.previewExternalWhy') : t('files.previewSealedWhy')}
                  </span>
                </button>
              ))}
              <button
                type="button"
                role="menuitem"
                data-testid="file-preview-advanced"
                onClick={() => {
                  setPreviewMenu(false)
                  setPreviewForm({ address: '', expiresIn: 86400, allowExternal: false })
                }}
                className="vp-press flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-vp-base text-ink-2 transition-colors duration-200 ease-vp hover:bg-surface-2 hover:text-ink"
              >
                <Settings2 size={13} className="shrink-0" />
                <span className="truncate">{t('files.previewAdvanced')}</span>
              </button>
            </div>
          )}
        </div>
        <button
          type="button"
          data-testid="file-refresh"
          onClick={() => setReloads((n) => n + 1)}
          title={t('files.reread')}
          className="vp-control"
        >
          <RefreshCw size={13} />
        </button>
      </div>

      {making && (
        <form
          className="flex items-center gap-1 px-3 py-1"
          onSubmit={(e) => {
            e.preventDefault()
            const trimmed = newName.trim()
            if (trimmed === '') return
            api
              .projectMkdir(projectId, path, trimmed)
              .then(() => {
                setNote('')
                setNewName('')
                setMaking(false)
                setReloads((n) => n + 1)
              })
              // The server's message, which tells "already exists" from "that
              // is not a name" -- the two a person can act on.
              .catch((err: unknown) => setNote(err instanceof Error ? err.message : String(err)))
          }}
        >
          <input
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setMaking(false)
                setNewName('')
              }
            }}
            placeholder={t('files.newFolder')}
            data-testid="file-mkdir-name"
            spellCheck={false}
            className="min-w-0 flex-1 rounded-vp border border-hairline bg-surface-2 px-2 py-1 text-vp-sm text-ink outline-none focus:border-accent"
          />
        </form>
      )}

      {/* The advanced form.
          
          Three fields and no more, because there are only three things about a
          preview that anybody can choose. What is *not* here is a "who can see
          it" list with "only me" on it: a preview cannot require a session --
          the sandbox gives it an opaque origin and an opaque origin does not
          send the cookie -- so the address is the visibility, and the field
          says that in as many words rather than offering a control that would
          have to lie. */}
      {previewForm && (
        <form
          data-testid="file-preview-form"
          onSubmit={(e) => {
            e.preventDefault()
            const f = previewForm
            setPreviewForm(null)
            void makePreview({
              expiresIn: f.expiresIn,
              address: f.address.trim(),
              allowExternal: f.allowExternal,
            })
          }}
          className="flex flex-col gap-2 border-b border-hairline px-3 py-2"
        >
          <label className="flex flex-col gap-1">
            <span className="text-vp-sm text-ink-2">{t('files.previewAddress')}</span>
            <input
              value={previewForm.address}
              onChange={(e) => setPreviewForm({ ...previewForm, address: e.target.value })}
              placeholder={t('files.previewAddressAuto')}
              data-testid="file-preview-address"
              className="rounded-vp border border-hairline bg-surface-2 px-2 py-1 text-vp-sm text-ink outline-none focus:border-accent"
            />
            <span className="text-vp-sm text-ink-3">{t('files.previewAddressWhy')}</span>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-vp-sm text-ink-2">{t('files.previewExpiry')}</span>
            <select
              value={previewForm.expiresIn}
              onChange={(e) =>
                setPreviewForm({ ...previewForm, expiresIn: Number(e.target.value) })
              }
              data-testid="file-preview-expiry"
              className="rounded-vp border border-hairline bg-surface-2 px-2 py-1 text-vp-sm text-ink outline-none focus:border-accent"
            >
              <option value={3600}>{t('files.previewHour')}</option>
              <option value={86400}>{t('files.previewDay')}</option>
              <option value={604800}>{t('files.previewWeek')}</option>
              <option value={0}>{t('files.previewNever')}</option>
            </select>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={previewForm.allowExternal}
              onChange={(e) =>
                setPreviewForm({ ...previewForm, allowExternal: e.target.checked })
              }
              data-testid="file-preview-allow-external"
              className="mt-0.5"
            />
            <span className="min-w-0">
              <span className="block text-vp-sm text-ink-2">{t('files.previewExternal')}</span>
              <span className="block text-vp-sm text-ink-3">{t('files.previewExternalWhy')}</span>
            </span>
          </label>
          <div className="flex gap-2">
            <button
              type="submit"
              data-testid="file-preview-create"
              className="vp-primary text-vp-sm"
            >
              {t('files.previewCreate')}
            </button>
            <button
              type="button"
              onClick={() => setPreviewForm(null)}
              className="vp-outline text-vp-sm"
            >
              {t('files.previewCancel')}
            </button>
          </div>
        </form>
      )}

      {note && (
        <p data-testid="file-note" className="px-3 py-1 text-vp-sm text-ink-2">
          {/* Carries the server's message on a failure — "shot.png already
              exists" — which is a filename and so goes through safeText. */}
          {safeText(note)}
          {uploadProgress !== null && (
            <span
              data-testid="file-upload-progress"
              role="progressbar"
              aria-label={t('upload.progress')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(uploadProgress * 100)}
              className="mt-1 block h-1 overflow-hidden rounded-full bg-surface-2"
            >
              <span
                className="block h-full rounded-full transition-[width] duration-150 ease-vp"
                style={{
                  width: `${Math.round(uploadProgress * 100)}%`,
                  background: 'var(--vp-accent)',
                }}
              />
            </span>
          )}
        </p>
      )}

      {filter !== '' && (
        <div data-testid="file-filter" className="mx-2 my-1 flex items-center gap-2 rounded-md bg-surface-2 px-2 py-1 text-vp-sm">
          <span className="min-w-0 flex-1 truncate font-mono text-ink">{safeText(filter)}</span>
          <span className="tabular shrink-0 text-vp-xs text-ink-2" data-testid="file-filter-count">
            {t('files.filtered', { n: shownEntries.length.toLocaleString(), total: (listing?.entries.length ?? 0).toLocaleString() })}
          </span>
          <button
            type="button"
            onClick={() => setFilter('')}
            aria-label={t('files.clearFilter')}
            title={t('files.clearFilter')}
            className="vp-control"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {error && (
        <p className="px-3 py-4 text-vp-base" style={{ color: 'var(--vp-state-waiting)' }}>
          {safeText(error)}
        </p>
      )}
      {!error && !listing && <p className="px-3 py-4 text-vp-base text-ink-2">{t('files.reading')}</p>}

      {listing && listing.entries.length === 0 && (
        <p className="px-3 py-3 text-vp-base text-ink-2">{t('files.empty')}</p>
      )}

      {/* A partial listing has to say so. The server caps a directory at two
          thousand entries, and without this line the panel shows the first two
          thousand of a hundred thousand files as though that were the
          directory — a file browser that quietly stops is worse than one that
          admits its limit. */}
      {listing?.truncated && (
        <p data-testid="file-truncated" className="px-3 py-2 text-vp-sm text-ink-2">
          {t('files.truncated', {
            shown: listing.entries.length.toLocaleString(),
            total: listing.total.toLocaleString(),
          })}
        </p>
      )}

      {/* Folders from the browser's machine, at the project's root where
          .client is: the one place they live. */}
      {path === '' && (
        <Suspense fallback={null}>
          <MountsSection
          projectId={projectId}
            onOpen={(p) => {
              setPreviewing(null)
              setPath(p)
            }}
          />
        </Suspense>
      )}
      <div role="list" onKeyDown={onListKey} data-testid="file-list">
        {shownEntries.map((e, i) => {
          // A symlink out of the project is shown but does nothing: every
          // endpoint behind these rows resolves symlinks and refuses what leaves
          // the root, so descending or previewing one answers 403. The badge
          // beside it is the explanation.
          const reachable = !e.escapes && (e.isDir || e.readable)
          return (
            <div
              key={e.path}
              role="listitem"
              data-testid="file-entry"
              aria-current={i === active ? 'true' : undefined}
              className={`group flex items-center gap-2 rounded-md px-2 py-1 text-vp-base hover:bg-surface-2 ${
                i === active ? 'bg-surface-2/60' : ''
              }`}
              title={safeText(e.path)}
            >
              {/* The name is the button, not the row. A row that is a button
                  cannot contain the download link — nested interactive elements
                  are invalid and a keyboard cannot reach the inner one — and
                  before this the row was a div with a click handler, which no
                  keyboard could reach at all. */}
              <button
                type="button"
                data-testid="file-open"
                disabled={!reachable}
                ref={(el) => {
                  rowRefs.current[i] = el
                }}
                // One row in the tab order: Tab leaves the listing in one step,
                // and the arrows move within it.
                tabIndex={i === active ? 0 : -1}
                onFocus={() => setActive(i)}
                onClick={() => open(e)}
                title={
                  e.isDir
                    ? t('preview.enter', { name: safeText(e.name) })
                    : t('preview.open', { name: safeText(e.name) })
                }
                className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left disabled:cursor-default"
              >
                {e.isDir ? (
                  <Folder size={13} className="shrink-0 text-ink-2" />
                ) : (
                  <File size={13} className="shrink-0 text-ink-2" />
                )}
                <span className={`min-w-0 flex-1 truncate ${e.isDir ? 'text-ink' : 'text-ink-2'}`}>
                  {/* A filename is whatever an agent wrote to disk, and a
                      directional override in it renders the extension backwards
                      right next to the download link. See safeText. */}
                  {safeText(e.name)}
                  {e.symlink && <span className="text-ink-2"> ↗</span>}
                </span>
              </button>
              {/* Say why this one has nothing to click. Without it a file with no
                  download among files that have one reads as the panel failing,
                  rather than as the file being out of bounds. */}
              {e.escapes && (
                <span
                  data-testid="file-escapes"
                  title={t('files.escapeLink')}
                  className="shrink-0 text-vp-xs text-ink-2"
                >
                  {t('files.escapes')}
                </span>
              )}
              {/* `modTime` is in every listing the server has ever sent and was
                  thrown away in every one of them. In a directory agents are
                  writing into, which file changed last is most of what the
                  listing is being read for — and it is the fact a `ls` in the
                  terminal above would have given for free.

                  Only above 380px: at the narrow end the name is already
                  truncating and a second column would take from it. */}
              {density === 'wide' && e.modTime > 0 && (
                <span
                  data-testid="file-modified"
                  className="tabular w-16 shrink-0 text-right text-vp-xs text-ink-2"
                  title={t('files.modified')}
                >
                  {formatAgo(e.modTime, readAt)}
                </span>
              )}
              {!e.isDir && <span className="tabular shrink-0 text-vp-xs text-ink-2">{formatBytes(e.size)}</span>}
              {!e.isDir && e.readable && !e.escapes && (
                // A link, not a fetch-and-blob: the browser's own download machinery
                // handles the progress, the resume and the save dialog, and a blob
                // would hold the whole file in memory first.
                <a
                  href={api.downloadURL(projectId, e.path)}
                  download={e.name}
                  data-testid="file-download"
                  onClick={(ev) => ev.stopPropagation()}
                  title={t('files.downloadOne', { name: safeText(e.name) })}
                  // Out of the tab order with the rows: the viewer's `d` and the
                  // pointer reach it, and Tab leaves the listing in one step.
                  tabIndex={-1}
                  className="vp-control vp-reveal"
                >
                  <Download size={13} />
                </a>
              )}
            </div>
          )
        })}
      </div>

      {dropping && (
        // pointer-events-none, or the overlay becomes the drop target and the
        // dragleave that hides it never fires.
        <div
          data-testid="file-drop-overlay"
          className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-vp border-2 border-dashed border-accent bg-surface/85 px-3 text-center text-vp-sm text-ink"
        >
          {t('upload.dropHere', { dir: safeText(here) })}
        </div>
      )}

      <Presence show={previewing !== null}>
        {previewing && (
          // No fallback: the chunk is local and arrives within a frame or two,
          // and a spinner flashed for that long is noise.
          <Suspense fallback={null}>
            {/* Not keyed by path: the viewer keys its own content, and keying
                the dialog as well would remount it on every next file and
                lose where the focus goes back to. */}
            <LazyFileViewer
              projectId={projectId}
              projectName={projectName}
              entry={previewing}
              files={listing?.entries.filter((e) => !e.isDir) ?? []}
              onOpen={setPreviewing}
              onReveal={(dir) => {
                setPreviewing(null)
                setPath(dir)
              }}
              onClose={() => setPreviewing(null)}
            />
          </Suspense>
        )}
      </Presence>
    </div>
  )
}
