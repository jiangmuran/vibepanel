import { Tour } from './components/Tour'
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronUp,
  LogOut,
  Menu,
  PanelRight,
  RotateCcw,
  Settings as SettingsIcon,
} from 'lucide-react'

import { api, errorText, SERVER_FILES, UnauthorizedError } from './protocol/api'
import { PanelSocket } from './protocol/socket'
import type { SocketStatus } from './protocol/socket'
import type {
  ArchivedProject,
  AuthState,
  FileEntry,
  PanelState,
  Project,
  ResourceAlert,
  Session,
  UpdateStatus,
} from './protocol/wire'
import { TerminalView } from './components/Terminal'
import { StateDot } from './components/StateDot'
import { Sidebar } from './components/Sidebar'
import { BottomTerminals } from './components/BottomTerminals'
import { RightPanel } from './components/RightPanel'
import { Settings } from './components/Settings'
import { ResourceAlertBar } from './components/resources/ResourceAlert'
import { NewDeviceStack } from './components/devices/NewDeviceStack'
import { MountsDriver } from './components/mounts/driver'
import { useInputRequests } from './components/messages/useInputRequests'

// Loaded the first time a session asks to type into another: most pages
// never show one, and the main bundle has a size it is held to.
const InputRequestCards = lazy(() => import('./components/messages/InputRequestCards').then((m) => ({ default: m.InputRequestCards })))
import { devicesChanged } from './components/devices/changed'
import { ThemeToggle } from './components/ThemeToggle'
import { SETTINGS_HOME } from './components/settings/groups'
import type { SettingsSection } from './components/settings/groups'
import { SETTINGS_SECTIONS } from './components/settings/groups'
import { TokenUsageView } from './components/TokenUsageView'
import { MonitorView } from './components/MonitorView'
import { MobileKeyBar } from './components/mobile/MobileKeyBar'
import { ComposeInput } from './components/mobile/ComposeInput'
import { DisconnectedBar, useDisconnected } from './components/Disconnected'
import { neighbour, panelShortcut } from './components/shortcuts'
import { onShortcutsRequest, shortcutOptions } from './components/keyprefs'
import { ShortcutsDialog } from './components/ShortcutsDialog'
import { useViewportFit } from './components/mobile/viewport'
import { TouchControls, TouchKeys } from './components/mobile/TouchControls'
import { SelectionCopy } from './components/mobile/SelectionCopy'
import {
  activate,
  defaultLayout,
  layoutStorageKey,
  parseLayout,
  readLayout,
  serialiseLayout,
  type PaneGroup,
  type PaneLayout,
} from './components/panes'
import { disambiguatedLabels, projectLabel, sessionLabel } from './components/label'
import { applyTheme, loadTheme } from './components/theme'
import { PANEL_PATH, pageToOpen, projectToOpen, sessionToOpen } from './routes'
import type { ThemeChoice } from './components/theme'
import { COMPACT_QUERY, NARROW_QUERY, useMediaQuery } from './hooks/useMediaQuery'
import { EXIT_VANISHED } from './protocol/wire'
import { shellQuote } from './shell'
import type { Device, LaunchProfile } from './protocol/wire'
import { safeText } from './components/text'
import { formatBytes } from './components/bytes'
import { DirectoryPicker } from './components/DirectoryPicker'
import { ArchivedProjects } from './components/ArchivedProjects'
import { ToastStack } from './components/ToastStack'
import { ConfirmDialog } from './components/ConfirmDialog'
import { Presence } from './components/Presence'
import { useSwipeDismiss } from './components/swipe'
import { askConfirm } from './components/ask'
import { dismissToast, setToastProgress, showToast } from './components/toasts'
import { focusTerminal } from './components/focus'
import { RestoreDialog } from './components/RestoreDialog'
import { LaunchPicker } from './components/LaunchPicker'
import { TempChip } from './components/TempChip'
import { SessionTitle } from './components/collab/SessionCard'
import { TakeoverPrompt } from './components/collab/TakeoverPrompt'
import { LiveCard, LiveRing, useTabSignal } from './components/collab/LiveMarks'
import { takeKeys } from './components/collab/activity'
import { collabCardOpen, followCollab } from './components/collab/store'
import { filesFrom, uploadErrorText } from './components/upload'
import { copyTextInGesture } from './clipboard'
import { notifyOnArchivedWaiting, notifyOnCollab, notifyOnDevice, notifyOnNotice, notifyOnResourceAlert, notifyOnWaiting } from './notify'
import { readSkipped, shouldNotice, writeSkipped } from './components/updateView'
import { t, useLang } from './i18n'
import { useScreenKeeper } from './wakeLock'
import { MessagesBadge } from './components/messages/MessagesBadge'
import { PluginHeaderItems, usePlugins } from './components/plugins/slots'
import { extTabs as pluginTabs } from './components/plugins/host'
import { onOpen as onPluginOpen } from './components/plugins/open'
import { publishHostState } from './components/plugins/hostRuntime'
import { notePluginsRev } from './components/plugins/rev'
import { withKnown } from './components/panes'
import { PANEL_TABS } from './components/chrome'
import { echoAgent } from './components/localEcho'
import { LazyFileViewer } from './components/viewer/lazy'

/**
 * Safety net only.
 *
 * State arrives pushed over the WebSocket; this exists so that a viewer whose
 * socket dropped a message — or that was asleep in a background tab while the
 * socket reconnected — repairs itself instead of showing a stale list forever.
 */
const STATE_RESYNC_MS = 30_000

/**
 * How long after a new page's agent starts its first line is typed at it.
 *
 * A guess, and said to be one. Claude Code and Codex both take a second or two
 * to put their terminal into the mode that reads a paste; three is the margin.
 * Early, and the line can land in a buffer the agent discards on start; late
 * costs a moment of looking at an empty prompt.
 */
const PAGE_PROMPT_AFTER_MS = 3000

const SELECTED_KEY = 'vibepanel.selected'
const SIDEBAR_KEY = 'vibepanel.sidebar'
const BOTTOM_KEY = 'vibepanel.bottom'
const BOTTOM_OPEN_KEY = 'vibepanel.bottomOpen'
const BOTTOM_DEFAULT_HEIGHT = 220
const RIGHT_KEY = 'vibepanel.right'
const RIGHT_OPEN_KEY = 'vibepanel.rightOpen'
// The key the pane layout replaced. Still read once, so somebody who had
// chosen a tab opens on it rather than on the default; never written again.
//
// There was a second, `vibepanel.rightSplit`, holding the old notes/todo
// preset. Notes and todo are one tab now, so there is no arrangement that key
// could seed; it is left alone in whatever browsers still have it.
const RIGHT_TAB_KEY = 'vibepanel.rightTab'
// The vanished sessions whose restore offer has been dismissed, by id, so
// "later" stays later across reloads. See useState below.
const RESTORE_DISMISSED_KEY = 'vibepanel.restoreDismissed'
const RIGHT_DEFAULT_WIDTH = 280


/**
 * The session the user was last looking at.
 *
 * Without this a reload drops you on whichever session sorts first, and the
 * sort is by recent output — so a session that prints constantly steals your
 * place every time you refresh. The page is meant to be something you can
 * close and reopen without losing anything.
 */
function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

/**
 * A remembered panel size, or the default when nothing was ever chosen.
 *
 * The distinction is the whole function. `Number(null)` is 0 and 0 is the
 * collapsed flag, so reading the raw value as a number meant every first-time
 * visitor was treated as someone who had deliberately closed the right panel
 * and the terminal strip — which is where the files, the system monitor, the
 * notes and the todo list live. They opened to an empty frame and a small
 * button, and the harness never saw it because it opens the panels itself.
 */
function storedSize(key: string, fallback: number): number {
  const raw = readStored(key)
  if (raw === null || raw.trim() === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

/**
 * A panel's remembered size and whether it is open, which have to be two
 * things rather than one.
 *
 * They used to be one: zero meant collapsed, and the comment above the state
 * said "reopening restores the size the user last chose rather than a
 * default". It could not. Collapsing wrote 0 over the only copy of the chosen
 * size, so reopening had nothing to restore and the code two hundred lines
 * away reached for the default — which is exactly what a person dragging the
 * notes panel out to read something, glancing at the terminal, and opening it
 * again did not want.
 *
 * A stored size of 0 is the old encoding meaning collapsed. Honour that once,
 * and hand back the default when it is reopened; 0 is never written again.
 */
function panelState(sizeKey: string, openKey: string, fallback: number) {
  const stored = storedSize(sizeKey, fallback)
  return {
    size: stored > 0 ? stored : fallback,
    open: readStored(openKey) !== 'closed' && stored !== 0,
  }
}

/**
 * The pane layout for this screen, or the nearest thing to one.
 *
 * A screen that has never been arranged does not get the flat default: it gets
 * the tab you were last on, out of the key the pane layout replaced. Otherwise
 * the day this shipped, everybody's panel forgot where they were.
 *
 * The other seed used to be `RIGHT_SPLIT_KEY` — "notes and todo, stacked" —
 * and it is gone because that arrangement is the notes tab now: the two are
 * stacked inside one tab and there is nothing to turn on. The key is left
 * unread rather than migrated, because there is no layout it could produce
 * that this build can express.
 *
 * Everything goes out through parseLayout even when it was built here, because
 * `RIGHT_TAB_KEY` is a string out of localStorage like any other and "we wrote
 * it ourselves" was true of the value in that key too — and it can now name a
 * tab that no longer exists, which parseLayout answers by falling back to the
 * group's own first tab.
 */
function seedLayout(key: string): PaneLayout {
  const stored = readStored(key)
  if (stored !== null) return readLayout(stored)
  const base = defaultLayout()
  const want = readStored(RIGHT_TAB_KEY)
  return parseLayout({
    version: base.version,
    groups: base.groups.map((g: PaneGroup) => ({ ...g, active: want ?? g.active })),
  })
}

function writeStored(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    /* private mode: the choice simply does not persist */
  }
}

/**
 * Which session the panel shows, once a snapshot has landed.
 *
 * Only the sessions the sidebar offers. Scratch terminals arrive in the same
 * list with a parent set, and the server's ordering has no parent predicate in
 * it, so `sessions[0]` is a scratch terminal whenever one sorts first — a
 * bottom pane that rang the bell is `waiting` and sorts ahead of everything, and
 * in a browser with nothing remembered that is the very first thing selected.
 * The panel draws `mainSessions.find(...)`, which can never match a child, so
 * the header and the terminal area both say "no session" while the sidebar
 * lists everything. It sticks, too: the id is a real session, so every later
 * snapshot keeps it, and it is written to localStorage for the next visit.
 *
 * `wanted` is a session this page just started and asked to show. It wins as
 * soon as a snapshot carries it; until then it is ignored, because a snapshot
 * taken before the create can still arrive after the reply to it, and without
 * the hold that snapshot sent the selection back to whatever sorted first --
 * the new session appeared in the list and the old one stayed on screen.
 */
export function nextSelection(sessions: Session[], cur: string | null, wanted: string | null = null): string | null {
  const mains = sessions.filter((s) => !s.scratch)
  if (wanted && mains.some((s) => s.id === wanted)) return wanted
  if (cur && mains.some((s) => s.id === cur)) return cur
  return mains[0]?.id ?? null
}

/**
 * The terminals in the strip, for one project.
 *
 * 「下方term跟随项目走吧 别跟随session走」. These hold a build, a `git log` and a
 * tail of the same repository, and scoping them to the selected session swapped
 * the whole strip every time you moved between two agents in one project.
 *
 * A function rather than a filter inlined in the component, for the same reason
 * `scrollAction` is one: a predicate buried in a `useMemo` can be changed back
 * without a single test noticing. The project id is passed rather than the
 * session so that the signature itself says what the strip is keyed on.
 *
 * Creation order never changes, which is the only property a tab strip needs.
 * Ties by id so the result is total.
 */
export function stripFor(sessions: Session[], projectId: string | null): Session[] {
  if (!projectId) return []
  return sessions
    .filter((s) => s.scratch && s.projectId === projectId)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}

/** How many recently viewed main terminals stay mounted. */
const KEEP_TERMINALS = 3

export function App({ auth, onSignOut }: { auth: AuthState; onSignOut: () => void }) {
  useLang()
  // Signed in and looking at the console: the only time the screen is worth
  // keeping on. Not on the sign-in page, and not on a share page.
  useScreenKeeper()
  const socket = useMemo(() => new PanelSocket(), [])
  const disconnected = useDisconnected(socket)
  const narrow = useMediaQuery(NARROW_QUERY)
  const compact = useMediaQuery(COMPACT_QUERY) && !narrow
  // Which sheet is over the terminal, in the layouts that use sheets. Per
  // visit and starting closed, like the drawer: a tablet opens on the
  // terminal. Read through `sheetShown`, so widening the window past the
  // tier puts the column back without a stale sheet waiting behind it.
  const [sheet, setSheet] = useState<'panel' | 'terminals' | null>(null)
  // Pulled down from its header, either sheet closes (swipe.ts).
  const { ref: panelSheetRef, handlers: panelSheetPull } = useSwipeDismiss('y', 1, () => setSheet(null))
  const { ref: termSheetRef, handlers: termSheetPull } = useSwipeDismiss('y', 1, () => setSheet(null))
  const sheetLayout = narrow || compact
  // On compact (!narrow), BottomTerminals is already rendered inline under main;
  // keeping sheetShown === 'terminals' across a narrow -> compact rotation would
  // mount two BottomTerminals for the same scratch session id simultaneously.
  const sheetShown = sheetLayout ? (sheet === 'terminals' && !narrow ? 'panel' : sheet) : null
  const keyFit = useViewportFit(narrow)
  // Width decides the layout; the pointer decides the gestures. A tablet in
  // landscape is not narrow and still has nothing but fingers, so keying
  // press-and-hold selection to the layout breakpoint would leave it with no
  // way to copy at all.
  const coarsePointer = useMediaQuery('(pointer: coarse)')
  // Off until asked for. A tablet often has a real keyboard attached, and
  // eighteen soft keys permanently across the bottom of a screen that does not
  // need them is worse than the missing Escape was.
  const [touchKeys, setTouchKeys] = useState(false)
  const [mobileKeysHidden, setMobileKeysHidden] = useState(false)

  const [status, setStatus] = useState<SocketStatus>('closed')
  const [state, setState] = useState<PanelState>({
    projects: [],
    sessions: [],
    live: [],
    archived: [],
    fullscreen: [],
    frozen: [],
    projectOrder: 'auto',
    stale: '',
    hasProjectOrder: false,
    stateGuessed: false,
    hooksInstalled: false,
    pluginsRev: 0,
  })
  const [selected, setSelected] = useState<string | null>(() => readStored(SELECTED_KEY))
  // A session this page started and wants shown once a snapshot carries it.
  // See nextSelection.
  const wantSelected = useRef<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [theme, setThemeState] = useState<ThemeChoice>(loadTheme)

  // Two separate ideas that were briefly one, to their cost.
  //
  // `docked` is the wide-layout preference: whether the sidebar takes a column
  // or collapses to a rail. It is remembered across visits.
  //
  // `drawerOpen` is the narrow-layout overlay. It is per-visit and starts
  // closed, because a phone should open on the terminal. Sharing one flag
  // meant the remembered desktop preference opened the drawer over the whole
  // phone screen on first load — with the menu button that closes it
  // underneath the drawer.
  const [docked, setDocked] = useState(() => readStored(SIDEBAR_KEY) !== 'collapsed')
  const [drawerOpen, setDrawerOpen] = useState(false)
  // The list of keys: ⌥/ or the settings opens it.
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  useEffect(() => onShortcutsRequest(() => setShortcutsOpen(true)), [])

  // The chosen height and whether the strip is showing are stored apart, so
  // that closing it does not erase the height. `bottomHeight` stays the single
  // value the layout reads, with 0 still meaning hidden.
  const [bottomSize, setBottomSize] = useState(
    () => panelState(BOTTOM_KEY, BOTTOM_OPEN_KEY, BOTTOM_DEFAULT_HEIGHT).size,
  )
  const [bottomOpen, setBottomOpen] = useState(
    () => panelState(BOTTOM_KEY, BOTTOM_OPEN_KEY, BOTTOM_DEFAULT_HEIGHT).open,
  )
  const bottomHeight = bottomOpen ? bottomSize : 0

  // Same shape as the bottom strip, for the same reason.
  const [rightSize, setRightSize] = useState(
    () => panelState(RIGHT_KEY, RIGHT_OPEN_KEY, RIGHT_DEFAULT_WIDTH).size,
  )
  const [rightOpen, setRightOpen] = useState(
    () => panelState(RIGHT_KEY, RIGHT_OPEN_KEY, RIGHT_DEFAULT_WIDTH).open,
  )
  const rightWidth = rightOpen ? rightSize : 0
  const [selectionBySession, setSelectionBySession] = useState<{ sessionId: string; text: string }>({
    sessionId: '',
    text: '',
  })

  // How the side panel is divided, and which screen that arrangement belongs
  // to. Both live in localStorage and neither is ever sent anywhere: a layout
  // that followed you from a 4K monitor to a laptop, or from a laptop to a
  // phone, is the failure this is keyed to avoid. See panes.ts.
  const [layoutKey, setLayoutKey] = useState(() =>
    layoutStorageKey(window.innerWidth, window.innerHeight, narrow),
  )
  const [storedLayout, setPaneLayoutState] = useState<PaneLayout>(() =>
    seedLayout(layoutStorageKey(window.innerWidth, window.innerHeight, narrow)),
  )
  // The panes plugins add (docs/plugins.md §5). The layout is re-read
  // against the installed set whenever it changes, so a plugin installed in
  // another tab gets its pane here on the next poll and a removed one goes.
  const plugins = usePlugins()
  const extTabs = pluginTabs(plugins)
  const knownKey = extTabs.map((x) => x.id).join('|')
  // Derived rather than written back: the stored layout is what the person
  // arranged, and the installed set is laid over it at render. withKnown
  // returns the same object when nothing needs doing, so this memo is the
  // identity the panel's own effects key on.
  const paneLayout = useMemo(
    () => withKnown(storedLayout, [...PANEL_TABS, ...extTabs.map((x) => x.id)]),
    // knownKey is the list's identity; the array is rebuilt every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [storedLayout, knownKey],
  )
  const setPaneLayout = setPaneLayoutState
  // Which block of the settings dialog is open, and null for closed.
  //
  // A section rather than a boolean, because two things open this dialog and
  // one of them is pointing at something: the sidebar's "states are being
  // guessed" notice has to arrive at state reporting. Callers name what they
  // want to see and settings/groups.ts decides which rail item that is, so a
  // section moving between groups cannot leave a link pointing at the wrong
  // one.
  const [settingsAt, setSettingsAt] = useState<SettingsSection | null>(null)
  const [tokensOpen, setTokensOpen] = useState(false)
  const [monitorOpen, setMonitorOpen] = useState(false)
  const [restoreOpen, setRestoreOpen] = useState(false)
  // Which vanished sessions the restore offer has been dismissed for, by id.
  //
  // Dismissing used to be per visit: a reload brought the whole offer back, so
  // that a permanent dismissal could not lose a day's sessions silently. But
  // the banner then returned after every refresh for sessions already decided
  // about, which is its own kind of nagging -- 「我关了就关了」. Remembered by id
  // instead: a session dismissed stays dismissed across reloads, while a
  // *newly* vanished one still raises the offer, so nothing new is missed. The
  // sessions are not lost either way -- each gone row keeps its own restart
  // button; this only silences the strip at the top.
  const [restoreDismissed, setRestoreDismissed] = useState<Set<string>>(() => {
    try {
      const raw = readStored(RESTORE_DISMISSED_KEY)
      return new Set(raw ? (JSON.parse(raw) as string[]) : [])
    } catch {
      return new Set()
    }
  })

  // The attribute is written synchronously here rather than from an effect.
  //
  // React runs a child's effects before its parent's, so an effect in App
  // would set data-theme *after* TerminalView has already re-read the CSS
  // custom properties to rebuild the xterm palette — leaving the terminal, the
  // largest surface on the page, one theme behind on every switch.
  const setTheme = useCallback(
    (next: ThemeChoice) => {
      applyTheme(next)
      setThemeState(next)
      // After applyTheme, which stamps data-theme: the socket reads the palette
      // back off the document, so it has to be the new one by the time it asks.
      socket.reportScheme()
    },
    [socket],
  )

  useEffect(() => {
    socket.connect()
    const off = socket.onStatus(setStatus)
    return () => {
      off()
      socket.close()
    }
  }, [socket])

  // How many snapshots have arrived; see the hand-over effect below.
  //
  // State, not a ref, on purpose. A ref is bumped the moment the snapshot
  // arrives, and the first one arrives in the same tick the socket reports
  // open: an effect keyed on the status then ran with the count already at
  // one and the render's `state` still the empty initial one, and sent every
  // hand-over to the launch picker because no session was running in a list
  // that had nothing in it. As state it is set in the same call as the
  // snapshot, so the render that sees the count sees the sessions.
  const [snapshots, setSnapshots] = useState(0)
  const applyState = useCallback((next: PanelState) => {
    // For rung-4 modules' host.state.subscribe (docs/plugins.md §7).
    publishHostState(next)
    notePluginsRev(next.pluginsRev)
    setSnapshots((n) => n + 1)
    setState(next)
    // Every snapshot, because the transition it looks for is only visible by
    // comparing this one with the last. It was written, tested, documented in
    // both READMEs, and called from nowhere: the settings toggle asked for
    // permission, stored a boolean, and promised a notification that could
    // never arrive. Found by checking the README's claims against the code.
    //
    // document.hasFocus() rather than a piece of React state: what matters is
    // whether this window is the one being looked at, and only the browser
    // knows that.
    notifyOnWaiting(next.sessions, document.hasFocus())
    notifyOnArchivedWaiting(next.archived, document.hasFocus())
    const wanted = wantSelected.current
    if (wanted && next.sessions.some((s) => s.id === wanted)) wantSelected.current = null
    setSelected((cur) => nextSelection(next.sessions, cur, wanted))
  }, [])

  // Pushed updates are the primary path.
  useEffect(() => socket.onState(applyState), [socket, applyState])


  // The memory question. Asked for once on mount, so a page opened while one is
  // already standing shows it, and then kept current by the socket.
  const [resourceAlert, setResourceAlert] = useState<ResourceAlert | null>(null)
  const [dismissedAlert, setDismissedAlert] = useState('')
  const [focusSession, setFocusSession] = useState<string | undefined>(undefined)
  // For naming a session in a push that arrives on the socket's own schedule.
  const sessionsRef = useRef<Session[]>([])
  useEffect(() => {
    sessionsRef.current = state.sessions
  }, [state.sessions])
  useEffect(() => {
    let gone = false
    api
      .resourceAlert()
      .then((v) => {
        if (!gone) setResourceAlert(v.alert)
      })
      .catch(() => {})
    return () => {
      gone = true
    }
  }, [])
  useEffect(
    () =>
      socket.onResourceAlert((alert, acted) => {
        setResourceAlert(alert)
        // The panel ended something on its own. The question it was asking
        // goes away at the same moment, and without this nothing on screen
        // said why.
        if (acted?.auto && acted.kind === 'kill') {
          showToast({
            kind: 'info',
            key: 'res.acted',
            params: { proc: safeText(acted.name ?? ''), n: formatBytes(acted.rss ?? 0) },
          })
        }
        if (acted?.kind === 'oom') {
          const s = sessionsRef.current.find((x) => x.id === acted.sessionId)
          showToast({ kind: 'error', key: 'res.actedOom', params: { session: s ? sessionLabel(s) : '' } })
        }
      }),
    [socket],
  )
  // Devices that have appeared since this page opened and not been answered.
  // The newest three: a page left open for a week is not a place to read a
  // history, and the settings list has all of them.
  const [newDevices, setNewDevices] = useState<Device[]>([])
  // Those among them that are no longer signed in: removed here, on another
  // page, or by a password change. The card says so and then leaves; taken
  // away at once, it was a question that vanished while being read.
  const [goneDevices, setGoneDevices] = useState<ReadonlySet<string>>(new Set())
  const newDevicesRef = useRef<Device[]>([])
  useEffect(() => {
    newDevicesRef.current = newDevices
  }, [newDevices])
  useEffect(
    () =>
      socket.onDevice((d) => {
        devicesChanged()
        if (d) notifyOnDevice(d, document.hasFocus())
        if (d) setNewDevices((list) => [d, ...list.filter((x) => x.id !== d.id)].slice(0, 3))
        else void api.listDevices().then((all) => setGoneDevices(new Set(newDevicesRef.current.filter((x) => !all.some((a) => a.id === x.id)).map((x) => x.id)))).catch(() => {})
      }),
    [socket],
  )
  const inputs = useInputRequests()
  const refreshInputs = inputs.refresh
  useEffect(() => socket.onInputRequest(refreshInputs), [socket, refreshInputs])
  // Deduplicated by the question's id inside, so the sessions changing under
  // a standing question does not notify twice.
  useEffect(
    () => notifyOnResourceAlert(resourceAlert, state.sessions, document.hasFocus()),
    [resourceAlert, state.sessions],
  )
  // A session speaking up (`vibepanel me say|notify`): a toast naming it,
  // with its words as detail, and a notification when the page is not in
  // front. The words are a session's: detail, never the key's params.
  useEffect(
    () =>
      socket.onNotice((n) => {
        const name = n.title || n.sessionId
        const key =
          n.level === 'say' ? 'notice.say' : n.level === 'warn' ? 'notice.warn' : n.level === 'ask' ? 'notice.ask' : n.level === 'file' ? 'notice.file' : 'notice.info'
        showToast({ kind: n.level === 'warn' ? 'error' : 'info', key, params: { name: safeText(name) }, detail: n.text })
        notifyOnNotice(n, document.hasFocus())
      }),
    [socket],
  )

  // A session wrote to the person (docs/messages.md): said where they are
  // looking, with the words, which a toast shows as text it did not write.
  useEffect(
    () =>
      socket.onMessage((m) => {
        if (m.toKind !== 'owner' || m.status !== 'delivered' || !m.id) return
        showToast({ kind: 'info', key: 'msg.toast', params: { from: safeText(m.fromLabel) || t('msg.untitled') }, detail: m.text })
      }),
    [socket],
  )

  // A session shared with somebody (docs/collab.md): the list follows the
  // socket, and what a guest did is said where the owner is looking. A guest
  // opening the invite and a guest typing are news; a suggestion is a
  // question, so it also notifies a page that is not in front. The guest's
  // words are detail, never a key's params.
  useEffect(() => followCollab(socket), [socket])
  useEffect(
    () =>
      socket.onCollab((e) => {
        if (e.kind === 'changed') return
        // A guest's keys are drawn where they happen -- the row, the title,
        // the ring, the corner card -- not said in a toast (LiveMarks.tsx).
        // Only Stop is also news for a page in the background.
        if (e.kind === 'keys') {
          takeKeys(e)
          if (/(^|\n)(\^C|Stop)$/.test(e.text)) {
            const s = sessionsRef.current.find((x) => x.id === e.sessionId)
            // What was typed before the Stop stays off the lock screen.
            notifyOnCollab('collab.notifyStop', { ...e, text: '' }, s ? sessionLabel(s) : '', document.hasFocus())
          }
          return
        }
        // The keys say it better, and say it every time, not every two
        // minutes; the event is still the audit log's.
        if (e.kind === 'typing') return
        // The card for this session is open in front of the owner and shows
        // this news itself -- who is here, what is waiting -- and a toast
        // would cover it on a phone. Only that news: a line typed or a guest
        // starting to type is on no card, and suppressing those said nothing.
        const onCard = e.kind === 'joined' || e.kind === 'proposal'
        if (onCard && collabCardOpen() === e.sessionId && document.hasFocus()) return
        const s = sessionsRef.current.find((x) => x.id === e.sessionId)
        const name = safeText(e.label || t('collab.someone'))
        // A takeover request is answered in its own prompt, which a toast
        // would only repeat; a page in the background hears of it too.
        if (e.kind === 'takeover') {
          notifyOnCollab('collab.notifyTakeover', e, s ? sessionLabel(s) : '', document.hasFocus())
          return
        }
        const key =
          e.kind === 'joined'
            ? 'collab.toast.joined'
            : e.kind === 'proposal'
              ? 'collab.toast.proposal'
              : 'collab.toast.sent'
        showToast({ kind: 'info', key, params: { name }, detail: e.text || (s ? sessionLabel(s) : undefined) })
        if (e.kind === 'proposal') notifyOnCollab('collab.notifyProposal', e, s ? sessionLabel(s) : '', document.hasFocus())
      }),
    [socket],
  )

  // What the server says went wrong, said to the person it happened to.
  //
  // Every one of these frames used to be dropped on the floor -- there was no
  // case for them in the socket's switch at all -- and three of the six senders
  // are `write failed` twice and `paste failed`. So a write that failed
  // server-side looked exactly like a network problem: you type, nothing
  // appears, and the panel is serene about it.
  //
  // Carries a sequence number rather than being keyed by the message, because
  // the same failure twice in a row is the common case and setting identical
  // state would not restart the timer below.
  const [socketError, setSocketError] = useState<{ message: string; seq: number } | null>(null)
  useEffect(
    () =>
      socket.onError((_sessionId, message) => {
        setSocketError((prev) => ({ message, seq: (prev?.seq ?? 0) + 1 }))
      }),
    [socket],
  )
  useEffect(() => {
    if (!socketError) return
    // Transient: these describe one request that failed, not a condition. The
    // stale banner below is the opposite and stays until the condition clears.
    const timer = window.setTimeout(() => setSocketError(null), 8000)
    return () => clearTimeout(timer)
  }, [socketError])

  // The first-run tour, from the same payload the settings page reads.
  //
  // Asked once, on mount, rather than kept in sync: this is a fact about the
  // account that changes exactly once, and a tour that could reappear because
  // a poll raced a dismissal is worse than a tour that needs a reload to show
  // up on a second browser.
  const [showTour, setShowTour] = useState(false)
  const [paste, setPaste] = useState({ dir: 'panel', then: 'type' })
  useEffect(() => {
    let gone = false
    api
      .settings()
      .then((s) => {
        if (gone) return
        setShowTour(!s.tourDone)
        setPaste({ dir: s.pasteDir, then: s.pasteThen })
      })
      // A settings read that fails is a panel with bigger problems than a
      // missing tour, and every one of them is already reported elsewhere.
      .catch(() => {})
    return () => {
      gone = true
    }
  }, [])

  const refresh = useCallback(async () => {
    try {
      applyState(await api.state())
      setError(null)
    } catch (e) {
      if (e instanceof UnauthorizedError) {
        onSignOut()
        return
      }
      setError(null)
    }
    // onSignOut is stable — the gate memoises it — so this does not restart
    // the resync loop on every render.
  }, [applyState, onSignOut])

  useEffect(() => {
    // Self-scheduling rather than setInterval: a slow response must not let
    // requests pile up, which is what an interval does the moment the server
    // is busy.
    let cancelled = false
    let timer = 0
    const tick = async () => {
      await refresh()
      if (!cancelled) timer = window.setTimeout(() => void tick(), STATE_RESYNC_MS)
    }
    void tick()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [refresh])

  // How many sessions are asking for something, in the tab title.
  //
  // The panel is usually not the tab you are looking at, and the whole point of
  // the waiting state is that noticing it late costs you. A number in the title
  // is the one place a browser will show it to you from another tab.
  // Archived projects' sessions included: hiding a project is not asking to
  // miss the agent in it that stopped for a decision.
  const waiting =
    state.sessions.filter((s) => s.state === 'waiting').length +
    state.archived.reduce((n, p) => n + p.waiting, 0)
  // A guest in one of the sessions while this tab is behind another one says
  // so first: the reason to come back is what somebody else is doing in it.
  const guestTab = useTabSignal((id) => {
    const s = state.sessions.find((x) => x.id === id)
    return s ? sessionLabel(s) : ''
  })
  useEffect(() => {
    const base = waiting > 0 ? `(${waiting}) vibepanel` : 'vibepanel'
    document.title = guestTab ? `${guestTab} · ${base}` : base
  }, [waiting, guestTab])

  useEffect(() => writeStored(SELECTED_KEY, selected), [selected])
  useEffect(() => writeStored(SIDEBAR_KEY, docked ? 'open' : 'collapsed'), [docked])
  // The size, never the collapsed state: that is the whole point of the split.
  useEffect(() => writeStored(BOTTOM_KEY, String(bottomSize)), [bottomSize])
  useEffect(() => writeStored(BOTTOM_OPEN_KEY, bottomOpen ? 'open' : 'closed'), [bottomOpen])
  useEffect(() => writeStored(RIGHT_KEY, String(rightSize)), [rightSize])
  useEffect(() => writeStored(RIGHT_OPEN_KEY, rightOpen ? 'open' : 'closed'), [rightOpen])
  useEffect(() => writeStored(layoutKey, serialiseLayout(paneLayout)), [layoutKey, paneLayout])

  // A window moved to another display, or resized across a band, gets that
  // screen's own arrangement rather than carrying this one over — which is the
  // whole point of the key including the band. Both pieces of state are set
  // from the same event so React applies them together; the write effect above
  // would otherwise fire once with the new key and the old layout and stamp
  // one screen's arrangement onto another's key.
  const layoutKeyRef = useRef(layoutKey)
  useEffect(() => {
    // `narrow` is a dependency because it changes what counts as a screen:
    // re-checked on re-subscribe so crossing the narrow boundary applies the
    // new rule without waiting for one more resize.
    const check = () => {
      const key = layoutStorageKey(window.innerWidth, window.innerHeight, narrow)
      if (key === layoutKeyRef.current) return
      layoutKeyRef.current = key
      setLayoutKey(key)
      setPaneLayout(seedLayout(key))
    }
    check()
    window.addEventListener('resize', check)
    return () => window.removeEventListener('resize', check)
  }, [narrow])

  // The xterm palette is rebuilt when this changes. It has to react to the
  // system preference as well as the toggle, or a laptop switching to dark at
  // sunset leaves the terminal on the light palette.
  const systemDark = useMediaQuery('(prefers-color-scheme: dark)')
  const themeKey = `${theme}:${systemDark}`

  // Scratch terminals are ordinary sessions carrying a flag, so they arrive in
  // the same list and are separated here rather than by a second query.
  const mainSessions = useMemo(
    () => state.sessions.filter((s) => !s.scratch),
    [state.sessions],
  )
  const current = mainSessions.find((s) => s.id === selected) ?? null

  // Switching used to tear down xterm and replay the whole ring buffer. Keep a
  // small recency window mounted so returning to a session is a visibility
  // change, not a network round trip and a cold terminal parse.
  // A phone has less CPU and, unlike a desktop, usually only shows one pane;
  // keeping three hidden xterms alive there makes the first visible paint
  // compete with two off-screen renderers. One is enough on the narrow path.
  const keepTerminals = narrow ? 1 : KEEP_TERMINALS
  const [recent, setRecent] = useState<string[]>([])
  const [seenSelected, setSeenSelected] = useState<string | null>(null)
  if (selected !== seenSelected) {
    setSeenSelected(selected)
    setRecent((prev) => {
      const live = prev.filter((id) => mainSessions.some((s) => s.id === id))
      if (!selected) return live
      return [selected, ...live.filter((id) => id !== selected)].slice(0, keepTerminals)
    })
  }
  // Stable DOM order keeps WebGL canvases in place. Reordering live canvases
  // can lose a context and present as an intermittent blank terminal.
  const mounted = useMemo(
    () => recent.slice(0, keepTerminals).filter((id) => mainSessions.some((s) => s.id === id)).sort(),
    [recent, keepTerminals, mainSessions],
  )
  const labels = useMemo(() => disambiguatedLabels(mainSessions), [mainSessions])

  // Sessions whose tmux session is gone, which after a reboot is all of them.
  //
  // Derived from the snapshot rather than fetched: the state push already
  // carries every fact the restore dialog needs — the argv, the directory, the
  // project, whether there is archived scrollback — so a second endpoint would
  // be a second answer that can disagree with the list on screen.
  //
  // Scratch terminals are left out. They are tabs under a session, they hold a
  // shell somebody opened for a minute, and offering to rebuild two dozen of
  // them alongside the agents would bury the choice that matters.
  const restorable = useMemo(
    () => mainSessions.filter((s) => s.exited && s.exitStatus === EXIT_VANISHED),
    [mainSessions],
  )
  // Forget a dismissal once its session leaves the vanished set -- restored or
  // deleted -- so the same session vanishing a second time (restored, then
  // lost in the next reboot) raises the offer again rather than being silently
  // held back, and the stored set cannot grow without bound. Pruned during
  // render, the React way to adjust state from changing inputs: an effect that
  // called setState would double-render and is lint-refused. `seenRestorable`
  // is the guard that stops it looping; it tracks the id set it last pruned
  // against.
  const restorableIds = restorable.map((x) => x.id).join(',')
  const [seenRestorable, setSeenRestorable] = useState(restorableIds)
  if (restorableIds !== seenRestorable) {
    setSeenRestorable(restorableIds)
    if (restoreDismissed.size > 0) {
      const live = restorable.filter((x) => restoreDismissed.has(x.id)).map((x) => x.id)
      if (live.length !== restoreDismissed.size) setRestoreDismissed(new Set(live))
    }
  }
  // Persisted whenever it changes, by effect rather than at every call site, so
  // the prune above and the dismiss below each only touch the state.
  useEffect(() => {
    writeStored(RESTORE_DISMISSED_KEY, JSON.stringify([...restoreDismissed]))
  }, [restoreDismissed])
  // The offer is about the vanished sessions not already dismissed.
  const pendingRestorable = useMemo(
    () => restorable.filter((x) => !restoreDismissed.has(x.id)),
    [restorable, restoreDismissed],
  )
  // Dismiss every session the offer is currently about: remember them so the
  // strip does not return for them on the next load.
  const dismissRestore = useCallback(() => {
    setRestoreDismissed(new Set(restorable.map((x) => x.id)))
  }, [restorable])
  const labelOf = (s: Session) => labels.get(s.id) ?? sessionLabel(s)
  // Sorted by age, not by the order they arrive in.
  //
  // The session list is ordered by urgency and recent output, which is right
  // for the sidebar and wrong for a row of tabs: a terminal that printed
  // something jumped to the front, so the tab under the pointer moved. Worse,
  // the automatic label is positional — "term 2" became "term 1" — so the tab
  // was renamed as well as moved, and the one you had been using was neither
  // where you left it nor called what you called it.
  //
  // Creation order never changes, which is the only property a tab strip
  // needs. Ties by id so the result is total.
  // The dependency is `current?.projectId`, not `current`: selecting a
  // different agent in the same project must not rebuild this array, or the
  // tab strip flickers for a change that did not happen.
  const bottomTerminals = useMemo(
    () => stripFor(state.sessions, current?.projectId ?? null),
    [state.sessions, current?.projectId],
  )

  // Has the panel underneath this tab been replaced?
  //
  // Restarting the panel is safe by design -- the tmux server outlives the Go
  // process, which is the whole premise -- and `install.sh` restarts on
  // upgrade. What survives that restart on *this* side is a tab still running
  // the frontend it downloaded before, talking to a binary that may have
  // changed the wire underneath it. Nothing said so: the socket reconnects,
  // the terminals come back, and a protocol difference then shows up as
  // something subtler and much harder to place.
  //
  // Checked on reconnect rather than on a timer, because a reconnect is
  // exactly when a restart has happened, and a panel that polls its own
  // version every minute is spending a request on a question whose answer
  // almost never changes.
  //
  // Offered, not forced. Reloading out from under somebody mid-command is a
  // worse failure than showing an old interface for another minute.
  const bootBuild = useRef<string | null>(null)
  const [upgraded, setUpgraded] = useState(false)

  // Whether a release is waiting, from the server's memory of its last check.
  //
  // Asked when the socket opens and every half hour after, and that question
  // is what makes the automatic check happen at all: the server asks GitHub
  // only when a page has asked it and its answer is old (see update.go). A
  // panel nobody has open never asks. Skipping is per browser, in
  // localStorage, and per version.
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null)
  const [skippedUpdate, setSkippedUpdate] = useState<string | null>(() => readSkipped())
  const refreshUpdate = useCallback(() => {
    void api
      .updateStatus()
      .then(setUpdateStatus)
      .catch(() => {})
  }, [])
  useEffect(() => {
    if (status !== 'open') return
    refreshUpdate()
    const timer = window.setInterval(refreshUpdate, 30 * 60_000)
    return () => clearInterval(timer)
  }, [status, refreshUpdate])
  const updateAvailable = shouldNotice(updateStatus, skippedUpdate) ? (updateStatus?.version ?? null) : null
  useEffect(() => {
    if (status !== 'open') return
    let cancelled = false
    void api
      .health()
      .then((h) => {
        if (cancelled) return
        const build = `${h.version}@${h.commit}`
        if (bootBuild.current === null) {
          bootBuild.current = build
          return
        }
        if (build !== bootBuild.current) setUpgraded(true)
      })
      .catch(() => {
        // Unreachable is not upgraded. The socket's own reconnection is what
        // handles that, and guessing here would show the banner every time the
        // wifi hiccupped.
      })
    return () => {
      cancelled = true
    }
  }, [status])

  // A connection that stays down might mean the session ended.
  //
  // A browser cannot see the HTTP status of a failed WebSocket handshake, so a
  // socket refused with 401 looks exactly like one refused by a flaky network.
  // The panel therefore went on showing the session list and the last frame of
  // a terminal, with only the connection dot to say otherwise, until some
  // unrelated fetch happened to get a 401 — about twenty seconds, measured.
  //
  // So: after a few seconds down, ask. If the answer is that we are signed
  // out, say so. Asking first matters — signing out on a dropped connection
  // would turn a bad wifi moment into a logout.
  useEffect(() => {
    if (status !== 'closed') return
    const timer = window.setTimeout(() => {
      void api
        .authState()
        .then((state) => {
          if (!state.authenticated) onSignOut()
        })
        .catch(() => {
          // The panel is unreachable rather than refusing us. Leave it to the
          // socket's own reconnection.
        })
    }, 4000)
    return () => clearTimeout(timer)
  }, [status, onSignOut])

  // On a phone the terminal is a display: input arrives from the compose box
  // and the key bar, so tapping it must not raise the software keyboard over
  // the thing being read.
  const sendToCurrent = useCallback(
    (text: string): boolean => (current ? socket.writeText(current.id, text) : false),
    [socket, current],
  )
  const pasteToCurrent = useCallback(
    (text: string, submit: boolean): boolean => (current ? socket.pasteText(current.id, text, submit) : false),
    [socket, current],
  )
  // By id rather than "the current one": a share page's Preview names the
  // session it resolved, so a selection that changes between the pick and the
  // paste cannot send the line to a different terminal.
  const pasteToSession = useCallback(
    (sessionId: string, text: string, submit: boolean) => socket.pasteText(sessionId, text, submit),
    [socket],
  )
  const currentProject = current
    ? (state.projects.find((p) => p.id === current.projectId) ?? null)
    : null

  // Dropping files onto the terminal uploads them next to the session and
  // types the paths at the prompt. That last part is the point: the reason to
  // put a screenshot on the server is to hand it to the agent, and going to
  // find the path afterwards is most of the work.
  // Text the pane copied that the browser refused to accept. Kept so it can
  // be offered behind a click, which is the activation the write needs.
  const [blockedClip, setBlockedClip] = useState('')
  const [dropping, setDropping] = useState(false)
  const uploadInto = useCallback(
    async (files: File[]) => {
      if (!current || !currentProject || files.length === 0) return
      // The API takes a path relative to the project root; the session's cwd
      // is absolute and may have wandered outside it, in which case the root
      // is the only place we are allowed to write.
      const root = currentProject.path.replace(/\/+$/, '')
      const cwd = current.cwd || root
      const rel = cwd === root ? '' : cwd.startsWith(root + '/') ? cwd.slice(root.length + 1) : ''
      // The stack, not a note pinned to the corner of the terminal. The note
      // was one string in one place, so a second upload overwrote the first
      // one's result, and every one of its three sentences was English on a
      // Chinese page -- it had no way to reach the dictionary at all.
      const progress = showToast({
        kind: 'info',
        key: files.length === 1 ? 'toast.uploadingOne' : 'toast.uploadingMany',
        params: { n: files.length },
        progress: 0,
      })
      try {
        // Where it lands, and what happens to the path, are read now rather
        // than held from startup: they are changed in a dialog this component
        // does not re-render for, and a setting that needs a reload to take
        // effect is a setting people believe is broken. One small GET before an
        // upload of an actual file costs nothing worth measuring.
        const cfg = await api.settings().catch(() => null)
        const dir = cfg?.pasteDir ?? paste.dir
        const then = cfg?.pasteThen ?? paste.then
        const dest = dir === 'session' ? undefined : ('panel' as const)
        const { paths } = await api.upload(currentProject.id, rel, files, dest, (f) =>
          setToastProgress(progress, f),
        )
        // Quoted only when it needs to be: a shell-quoted path that did not
        // need quoting is noise at the prompt, and an unquoted one with a
        // space in it is a bug the user finds after pressing enter.
        //
        // The safe set and the '\'' escape are shlex.quote's, and \w is ASCII
        // in a regex without the u flag exactly as it is under re.ASCII, so a
        // non-Latin filename gets quoted rather than passed through. Injection
        // is covered.
        //
        // Quoting is in shell.ts, with the measurements. The short version:
        // a tab in a filename survives the browser, the MIME parser and the
        // upload, and readline reads it as completion rather than as part of
        // the path -- so half the name never reaches the prompt. A name that
        // reaches the *screen* goes through safeText for the same reason; this
        // was the one place a filename's bytes reached a shell unexamined.
        const typed = paths.map(shellQuote).join(' ')
        if (then !== 'buffer') {
          sendToCurrent(typed + ' ')
        }
        if (then !== 'type') {
          // The tmux paste buffer, so whatever is in the pane can take the
          // path when it wants it rather than finding it already typed.
          // Failing is not worth a toast on top of the success one: the file
          // is uploaded either way and its path is in the message below.
          void api.setClipboard(paths.join(' ')).catch(() => {})
        }
        // Taken back rather than left to expire: "uploading…" sitting above
        // "uploaded" for another three seconds is the panel disagreeing with
        // itself about something that has already finished.
        dismissToast(progress)
        showToast({
          kind: 'success',
          key: paths.length === 1 ? 'toast.uploadedOne' : 'toast.uploadedMany',
          params: { n: paths.length },
        })
      } catch (err) {
        dismissToast(progress)
        // The server's own words, which name the file often enough that
        // dropping them would leave "the upload failed" and nothing to act on.
        showToast({
          kind: 'error',
          key: 'toast.uploadFailed',
          detail: uploadErrorText(err),
        })
      }
    },
    [current, currentProject, sendToCurrent, paste],
  )

  // Pasting a file anywhere in the panel uploads it into the current session.
  //
  // The terminal already listened for this, on its own host element, and that
  // is only half the story: a paste event is delivered to whatever holds the
  // keyboard, and the moment focus is on a sidebar row, a panel tab or nothing
  // at all -- which is where it is after almost every click -- the event never
  // reaches the terminal and the image goes nowhere. Reported as "无法原生粘贴
  // 图片", and it was not the extraction that was broken.
  //
  // On `document`, in the capture phase, and only for pastes that carry files:
  // a text paste is somebody's clipboard going into a text field and must be
  // left entirely alone.
  //
  // **This is the only file-paste listener in the panel, and that is the fix
  // for the second bug rather than a tidy-up.** The terminal kept one of its
  // own, on its host element, also in the capture phase -- and capture
  // descends, so `document` ran first, uploaded, and then the event carried on
  // down to the host and uploaded the same screenshot again. `preventDefault`
  // does not stop propagation, and both paths ended in this same `uploadInto`.
  // One paste, two files, every time the terminal happened to hold focus,
  // which is most of the time. Two handlers for one gesture cannot be made
  // safe by ordering them; there is one now.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      // Both places, through one reader. A *pasted* screenshot on Chromium
      // lives only in `items`; a *dropped* file lives only in `files`, and the
      // two handlers in this file each read one of them and were blind to the
      // other's case.
      const files = filesFrom(e.clipboardData)
      if (files.length === 0) return
      // A field that can take a file itself gets to keep it: pasting into the
      // file panel's own drop target should not be intercepted from here.
      const target = e.target as HTMLElement | null
      if (target?.closest('[data-vp-paste-own]')) return
      e.preventDefault()
      // And stop it reaching xterm, which listens for `paste` on its own
      // textarea. There is no text in a screenshot, so xterm would read `''`
      // and send the pane an empty bracketed paste -- `\x1b[200~\x1b[201~`
      // typed at an agent for every picture. It never showed while ctrl+V was
      // being eaten as a keystroke; now that the browser delivers the paste,
      // this is the ordinary path for pasting a screenshot.
      e.stopPropagation()
      void uploadInto(files)
    }
    document.addEventListener('paste', onPaste, true)
    return () => document.removeEventListener('paste', onPaste, true)
  }, [uploadInto])


  // Resolves to whether it worked, for a caller that drew the result before
  // asking (the sidebar's drop) and has to take it back on a refusal.
  const guard = async (fn: () => Promise<unknown>): Promise<boolean> => {
    try {
      await fn()
      setError(null)
      return true
    } catch (e) {
      // A session that expired while a tab was asleep should return to the
      // sign-in screen, not paint a permission error inside a panel that no
      // longer works.
      if (e instanceof UnauthorizedError) {
        onSignOut()
        return false
      }
      setError(errorText(e))
      return false
    }
  }

  // A picker, not a prompt. window.prompt asks you to know the answer already,
  // spells nothing, and cannot tell you the path is missing until the server
  // says so afterwards.
  const [picking, setPicking] = useState(false)
  const addProject = () => setPicking(true)

  // The launch profiles, fetched once rather than carried in the state
  // snapshot: the snapshot is broadcast to every viewer on every change, and
  // this list changes when somebody edits it in settings and at no other time.
  // Reloaded when the settings dialog closes, which is the only place it can
  // have changed.
  const [profiles, setProfiles] = useState<LaunchProfile[]>([])
  const loadProfiles = () => {
    api.launchProfiles().then(setProfiles, () => {
      // A picker with nothing in it is a dead button, and "new session" is the
      // most-used control in the panel. So a failed fetch leaves the one entry
      // the button used to be: the server resolves this id whatever else has
      // gone wrong, and if it cannot, the create fails where somebody sees it
      // rather than the picker silently offering nothing.
      setProfiles([
        {
          id: 'builtin:shell',
          name: 'Shell',
          builtin: true,
          command: [],
          env: [],
          claudeAccountId: '',
          createdAt: 0,
          updatedAt: 0,
        },
      ])
    })
  }
  useEffect(loadProfiles, [])

  // Which project the picker is open for, null when it is closed.
  const [launchFor, setLaunchFor] = useState<Project | null>(null)
  // The picker opened from the sidebar's temporary-session button rather than
  // a project: the picked agent starts in a directory made for it.
  const [launchTemp, setLaunchTemp] = useState(false)
  const newSession = (project: Project) => setLaunchFor(project)

  // Opening a share page from the sharing page: the server makes sure its directory
  // is there (writing the published version back if it has gone) and that a
  // `page-…` project points at it. Then the Preview opens beside it, and an
  // agent is started when the page is new or nothing is running in it -- with
  // a first line at its prompt, typed, not sent. The launch picker is the
  // ordinary one: which agent writes the page is the same choice as which
  // agent does anything else.
  const pagePrompt = useRef<{ projectId: string; text: string } | null>(null)
  const [previewAsk, setPreviewAsk] = useState(0)
  const [revealDir, setRevealDir] = useState<{ projectId: string; path: string; seq: number } | null>(null)
  const [linkedFile, setLinkedFile] = useState<{
    projectId: string
    projectName: string
    entry: FileEntry
    initialLine?: number
    seq: number
  } | null>(null)

  const openProjectDir = (projectId: string, dirPath: string) => {
    setLinkedFile(null)
    if (current?.projectId !== projectId) {
      const match = state.sessions.find((s) => s.projectId === projectId && !s.scratch)
      if (match) setSelected(match.id)
    }
    setPaneLayout((cur) => activate(cur, 'files'))
    if (sheetLayout) {
      setDrawerOpen(false)
      setSheet('panel')
    } else {
      setRightOpen(true)
    }
    setRevealDir((prev) => ({ projectId, path: dirPath, seq: (prev?.seq ?? 0) + 1 }))
  }

  const openTerminalPath = async (sessionId: string, target: string, fallback?: string) => {
    try {
      const sess = state.sessions.find((s) => s.id === sessionId) ?? current
      const pid = sess?.projectId ?? currentProject?.id ?? ''
      const resolved = await api.resolvePath({
        target,
        fallback,
        sessionId,
        projectId: pid,
      })
      if (resolved.kind === 'file') {
        const inProj = resolved.inProject && resolved.projectId !== ''
        const proj = inProj ? state.projects.find((p) => p.id === resolved.projectId) : null
        setLinkedFile((prev) => ({
          projectId: inProj ? resolved.projectId : SERVER_FILES,
          projectName: proj ? projectLabel(proj) : resolved.projectName || '/',
          entry: {
            name: resolved.name,
            path: resolved.path,
            isDir: false,
            size: resolved.size,
            modTime: resolved.modTime,
            symlink: false,
            readable: true,
            escapes: false,
          },
          initialLine: resolved.line > 0 ? resolved.line : undefined,
          seq: (prev?.seq ?? 0) + 1,
        }))
        return
      }
      if (resolved.kind === 'dir' && resolved.inProject && resolved.projectId) {
        openProjectDir(resolved.projectId, resolved.path)
        return
      }
      if (resolved.kind === 'outside_dir') {
        showToast({ kind: 'info', key: 'term.dirOutside' })
        return
      }
      if (resolved.kind === 'not_regular') {
        showToast({ kind: 'info', key: 'term.notRegular' })
        return
      }
      showToast({ kind: 'info', key: 'term.linkMissing' })
    } catch (e) {
      if (e instanceof UnauthorizedError) {
        onSignOut()
        return
      }
      setError(e instanceof Error ? e.message : String(e))
    }
  }
  const openPage = async (pageId: string, fresh: boolean) => {
    try {
      const opened = await api.openPage(pageId)
      const project =
        state.projects.find((p) => p.id === opened.projectId) ??
        (await api.state()).projects.find((p) => p.id === opened.projectId)
      if (!project) throw new Error(t('page.openFailed'))
      if (!narrow) {
        setRightOpen(true)
        setPreviewAsk((n) => n + 1)
      }
      const running = state.sessions.find((s) => s.projectId === project.id && !s.scratch)
      if (running && !fresh && opened.restored === 0) {
        selectSession(running.id)
      } else {
        pagePrompt.current = {
          projectId: project.id,
          text: t(opened.restored !== 0 ? 'page.restoredPrompt' : 'page.firstPrompt'),
        }
        setLaunchFor(project)
      }
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }


  const newBottomTerminal = () => {
    if (!current) return
    if (!bottomOpen) setBottomOpen(true)
    // scratch says which list it lands in; nearSessionId only says where it
    // starts. They were one field, and they stopped being one question when
    // the strip became the project's.
    void guard(async () => {
      const made = await api.createSession(current.projectId, [], {
        scratch: true,
        nearSessionId: current.id,
      })
      const row: Session = {
        ...made,
        launchCommand: made.launchCommand ?? [],
        labels: made.labels ?? [],
        progress: typeof made.progress === 'number' ? made.progress : -1,
      }
      setState((prev) =>
        prev.sessions.some((s) => s.id === row.id)
          ? prev
          : { ...prev, sessions: [...prev.sessions, row] },
      )
    })
  }

  // Removing a project kills every session in it, which is the part nobody
  // expects from a control that looks like "take this off the list". So the
  // confirmation counts them, and says what survives: the directory.
  const removeProject = async (p: Project) => {
    const running = state.sessions.filter((s) => s.projectId === p.id).length
    // Singular and plural are separate lines of the dictionary rather than a
    // conditional 's' in the caller: the caller that appends one has already
    // decided the sentence is English.
    const body =
      running === 0
        ? t('ask.removeProjectNone')
        : running === 1
          ? t('ask.removeProjectOne')
          : t('ask.removeProjectMany', { n: running })
    const yes = await askConfirm({
      title: t('ask.removeProjectTitle', { name: projectLabel(p) }),
      body,
      confirm: t('ask.remove'),
      cancel: t('ask.cancel'),
      destructive: true,
    })
    if (!yes) return
    void guard(() => api.deleteProject(p.id))
  }

  // Archiving asks nothing: it ends nothing, and the way back is the line that
  // appears under the last project the moment it is done.
  const archiveProject = (p: Project) => {
    void guard(async () => {
      await api.archiveProject(p.id)
      showToast({ kind: 'success', key: 'archive.done', params: { name: projectLabel(p) } })
    })
  }

  const [archivedOpen, setArchivedOpen] = useState(false)

  const restoreArchived = async (p: ArchivedProject) => {
    await guard(async () => {
      await api.restoreProject(p.id)
      showToast({ kind: 'success', key: 'archive.restored', params: { name: p.name } })
    })
  }

  // The same question removeProject asks, counted from the archived list:
  // this project's sessions are not in state.sessions, and a confirmation
  // saying "no sessions" over three running agents is the one it must not be.
  const removeArchived = async (p: ArchivedProject) => {
    const body =
      p.sessions === 0
        ? t('ask.removeProjectNone')
        : p.sessions === 1
          ? t('ask.removeProjectOne')
          : t('ask.removeProjectMany', { n: p.sessions })
    const yes = await askConfirm({
      title: t('ask.removeProjectTitle', { name: p.name }),
      body,
      confirm: t('ask.remove'),
      cancel: t('ask.cancel'),
      destructive: true,
    })
    if (!yes) return
    await guard(() => api.deleteProject(p.id))
  }

  // The same confirm for a temporary session as for any other: ending one
  // deletes nothing. Its directory stays for the kept hours, drawn as an
  // ended row in the sidebar (markEnded in ephemeral.go).
  const killSession = async (s: Session) => {
    const yes = await askConfirm({
      title: t('ask.killTitle', { name: labelOf(s) }),
      body: t('ask.killBody'),
      confirm: t('ask.kill'),
      cancel: t('ask.cancel'),
      destructive: true,
    })
    if (!yes) return
    void guard(() => api.deleteSession(s.id))
  }

  // How long an ended temporary session is kept, for the rows that say when
  // they go. Read again whenever the settings dialog closes, which is the one
  // place it changes.
  const [tempKeepHours, setTempKeepHours] = useState<number | null>(null)
  useEffect(() => {
    if (settingsAt !== null) return
    let live = true
    api
      .settings()
      .then((cfg) => live && setTempKeepHours(cfg.ephemeralIdleHours))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [settingsAt])

  const keepTemp = (p: Project) =>
    void guard(async () => {
      const kept = await api.keepEphemeral(p.id)
      showToast({ kind: 'success', key: 'temp.kept', params: { name: kept.name } })
    })

  // The one delete in the temporary flow, so the one confirm: it names the
  // directory, because that is what goes.
  // From the header it is a running session, and its agent ends with the
  // directory, so the confirm says that too.
  const deleteTemp = async (p: Project, running = false) => {
    const yes = await askConfirm({
      title: t('temp.deleteTitle', { name: projectLabel({ ...p, ephemeral: false }) }),
      body: t(running ? 'temp.deleteRunningBody' : 'temp.deleteBody', { path: p.path }),
      confirm: t('temp.delete'),
      cancel: t('ask.cancel'),
      destructive: true,
    })
    if (!yes) return
    void guard(() => api.disposeEphemeral(p.id))
  }

  // No confirmation: unlike killing, restarting a dead session destroys
  // nothing — the pane and its scrollback stay, so the crash is still there to
  // read next to the new prompt.
  const restartSession = (s: Session) => {
    void guard(() => api.restartSession(s.id))
  }

  const selectSession = (id: string) => {
    setSelected(id)
    // On a narrow screen the list is an overlay covering the terminal; leaving
    // it up after a choice hides the thing that was just chosen.
    if (narrow) setDrawerOpen(false)
    // And the keyboard follows the choice. Picking a session and then having to
    // click the terminal before you can type is a step nobody asked for -- see
    // focusTerminal for when it declines to do this, which is the half that
    // matters.
    focusTerminal(id)
  }

  // ⌥Tab: the sidebar, the terminal, the side panel and the bottom strip, in
  // the order they sit, skipping whichever is not on screen. Each is entered
  // where it is useful -- the chosen session's row, the terminal's input, the
  // first control of the panel -- rather than at its top-left corner.
  const cycleRegion = (dir: 1 | -1) => {
    const first = (root: Element | null) =>
      root?.querySelector<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), textarea, select, [tabindex]:not([tabindex="-1"])',
      ) ?? null
    const regions = [
      {
        el: document.querySelector('[data-testid="sidebar"]'),
        enter: () =>
          document.querySelector<HTMLElement>('[data-testid="session-row"][aria-current="true"]')?.focus() ??
          document.querySelector<HTMLElement>('[data-testid="session-row"]')?.focus(),
      },
      { el: document.querySelector('[data-testid="terminal-area"]'), enter: () => current && focusTerminal(current.id) },
      { el: document.querySelector('[data-testid="right-panel"]'), enter: () => first(document.querySelector('[data-testid="right-panel"]'))?.focus() },
      {
        el: document.querySelector('[data-testid="bottom-terminals"]'),
        enter: () => {
          const strip = document.querySelector('[data-testid="bottom-terminals"]')
          ;(strip?.querySelector<HTMLElement>('.xterm-helper-textarea') ?? first(strip))?.focus()
        },
      },
    ].filter((r) => r.el)
    if (regions.length === 0) return
    const at = regions.findIndex((r) => r.el?.contains(document.activeElement))
    const to = at < 0 ? (dir > 0 ? 0 : regions.length - 1) : (at + dir + regions.length) % regions.length
    regions[to].enter()
  }

  // The panel's keys (shortcuts.ts), on the window so they work from inside a
  // terminal too: xterm lets them past. In the order the sidebar draws, which
  // is the order the person sees, read off the rows rather than recomputed.
  //
  // The handler is refreshed on every render through a ref, and the listener
  // is added once: it reads `selected`, `narrow` and `selectSession`, all of
  // which change, and re-adding a window listener on every render to keep up
  // with them was harmless and pointless.
  const onShortcut = useRef<(e: KeyboardEvent) => void>(() => {})
  useEffect(() => {
    onShortcut.current = (e: KeyboardEvent) => {
      const hit = panelShortcut(e, shortcutOptions())
      if (!hit) return
      e.preventDefault()
      const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="session-row"]')]
      const order = rows.map((r) => r.dataset.sessionId ?? '').filter(Boolean)
      switch (hit.act) {
        case 'leave': {
          if (narrow) setDrawerOpen(true)
          // After the drawer has had a frame to mount its rows.
          window.requestAnimationFrame(() => {
            const here =
              document.querySelector<HTMLElement>('[data-testid="session-row"][aria-current="true"]') ??
              document.querySelector<HTMLElement>('[data-testid="session-row"]')
            here?.focus()
          })
          return
        }
        case 'prev':
        case 'next': {
          const next = neighbour(order, selected, hit.act)
          if (next) selectSession(next)
          return
        }
        case 'goto': {
          // The N-th row as the sidebar draws it, which is the number a
          // person counts on screen.
          const id = order[(hit.n ?? 1) - 1]
          if (id) selectSession(id)
          return
        }
        case 'prevProject':
        case 'nextProject': {
          const projects = [...new Set(rows.map((r) => r.dataset.projectId ?? '').filter(Boolean))]
          const here = rows.find((r) => r.dataset.sessionId === selected)?.dataset.projectId ?? null
          const to = neighbour(projects, here, hit.act === 'nextProject' ? 'next' : 'prev')
          const first = rows.find((r) => r.dataset.projectId === to)?.dataset.sessionId
          if (first) selectSession(first)
          return
        }
        case 'regionNext':
        case 'regionPrev':
          cycleRegion(hit.act === 'regionNext' ? 1 : -1)
          return
        case 'help':
          setShortcutsOpen(true)
          return
      }
    }
  })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => onShortcut.current(e)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // A page the sharing page handed over on the address (routes.ts). Opened
  // once the first snapshot is here rather than on mount, because opening
  // reads the projects and sessions and the empty initial state would send
  // every hand-over to the launch picker. Read once, into a ref, and the
  // query is taken off the address bar in the same step: a reload must not
  // open it again, and a bookmark of the panel must not carry a page in it.
  const handedOver = useRef(pageToOpen(location.search))
  useEffect(() => {
    if (status !== 'open' || snapshots === 0) return
    const pending = handedOver.current
    if (!pending) return
    handedOver.current = null
    history.replaceState(null, '', PANEL_PATH)
    void openPage(pending.id, pending.fresh)
    // openPage is not in the deps on purpose: it is a fresh closure every
    // render and the effect is meant to fire once, on the first open snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, snapshots])

  // A new plugin's project, handed over from the plugins page the same way
  // (docs/plugins.md §9): the launch picker opens for it with the plugin's
  // first line typed. Read once and taken off the address for the same
  // reasons as a page.
  const openProject = async (id: string) => {
    // The project was made a moment ago by another page, so the first
    // snapshot may predate it: ask the server before saying it is gone.
    const project =
      state.projects.find((p) => p.id === id) ?? (await api.state()).projects.find((p) => p.id === id)
    if (!project) {
      setError(t('plg.projectGone'))
      return
    }
    if (!narrow) setRightOpen(true)
    pagePrompt.current = { projectId: project.id, text: t('plg.firstPrompt') }
    setLaunchFor(project)
  }
  const handedProject = useRef(projectToOpen(location.search))
  useEffect(() => {
    if (status !== 'open' || snapshots === 0) return
    const id = handedProject.current
    if (!id) return
    handedProject.current = null
    history.replaceState(null, '', PANEL_PATH)
    void openProject(id)
    // openProject is a fresh closure every render; the effect fires once, on
    // the first open snapshot, like a page's hand-over.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, snapshots])

  // A frame asking the panel to open something (docs/plugins.md §5): a
  // handle, resolved against what the panel is showing by asking the server
  // for the same handle of every candidate would be a round trip per row, so
  // the frame's handles are matched against the ones the panel already asked
  // for -- the selected session and project -- and otherwise the settings
  // dialog is opened by name. A handle the panel cannot match opens nothing.
  useEffect(() => {
    return onPluginOpen((req) => {
      if (req.settings) {
        const section = req.settings as SettingsSection
        if ((SETTINGS_SECTIONS as readonly string[]).includes(section)) setSettingsAt(section)
        return
      }
      void (async () => {
        try {
          const rows = req.session ? state.sessions.filter((x) => !x.scratch) : state.projects
          for (const row of rows) {
            const h = await api.pluginHandles(req.plugin, req.session ? row.id : undefined, req.session ? undefined : row.id)
            if ((req.session && h.session === req.session) || (req.project && h.project === req.project)) {
              if (req.session) selectSession(row.id)
              else {
                const first = state.sessions.find((x) => x.projectId === row.id && !x.scratch)
                if (first) selectSession(first.id)
              }
              return
            }
          }
        } catch {
          /* transient API failure while resolving plugin handle */
        }
      })()
    })
    // selectSession and state are read at the time of the request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.sessions, state.projects])

  // A session a chat card linked to (routes.ts). Same shape as the page
  // hand-over: read once, opened on the first snapshot, taken off the
  // address so a reload does not reselect it.
  const sessionHandedOver = useRef(sessionToOpen(location.search))
  useEffect(() => {
    if (status !== 'open' || snapshots === 0) return
    const id = sessionHandedOver.current
    if (!id) return
    sessionHandedOver.current = null
    history.replaceState(null, '', PANEL_PATH)
    if (state.sessions.some((s) => s.id === id && !s.scratch)) setSelected(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, snapshots])

  // A notification click from the service worker (sw.js) asks an already-open
  // console tab to switch straight to the session that raised it.
  useEffect(() => {
    const sw = navigator.serviceWorker
    if (!sw) return
    const onMessage = (e: MessageEvent) => {
      const data = e.data as { t?: unknown; sessionId?: unknown } | null
      if (data?.t !== 'focus-session' || typeof data.sessionId !== 'string' || !data.sessionId) return
      const id = data.sessionId
      wantSelected.current = id
      if (state.sessions.some((s) => s.id === id && !s.scratch)) {
        selectSession(id)
        focusTerminal(id)
      }
    }
    sw.addEventListener('message', onMessage)
    return () => sw.removeEventListener('message', onMessage)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.sessions])

  const selection = current && selectionBySession.sessionId === current.id ? selectionBySession.text : ''

  const showOverlay = narrow && drawerOpen
  const showSidebar = narrow ? drawerOpen : true

  return (
    <div
      className="relative flex h-full w-full overflow-hidden bg-bg text-ink"
      // Which layout is in force, for the render check to assert on. Layout
      // bugs here are invisible to a screenshot diff but obvious as a wrong
      // mode, and chasing one without this took longer than it should have.
      data-layout={narrow ? 'narrow' : 'wide'}
    >
      <Presence show={showSidebar}>
        {showSidebar && (
          <Sidebar
            projects={state.projects}
            sessions={mainSessions}
            labels={labels}
            live={state.live}
            frozen={state.frozen}
            selected={selected}
            expanded={narrow ? true : docked}
            overlay={showOverlay}
            touch={coarsePointer}
            onToggle={() => (narrow ? setDrawerOpen(false) : setDocked((v) => !v))}
            onSelect={selectSession}
            onNewEphemeral={() => {
              setLaunchFor(null)
              setLaunchTemp(true)
              // The drawer covers the screen a phone's picker opens on.
              if (narrow) setDrawerOpen(false)
            }}
            tempKeepHours={tempKeepHours}
            onReopenTemp={(p) => {
              // The ordinary picker for that workspace: a session started in
              // it is an ordinary session, and the workspace is running again.
              setLaunchTemp(false)
              setLaunchFor(p)
              if (narrow) setDrawerOpen(false)
            }}
            onKeepTemp={keepTemp}
            onDeleteTemp={(p) => void deleteTemp(p)}
            onAddProject={addProject}
            onNewSession={newSession}
            onRenameProject={(p, name) => void guard(() => api.patchProject(p.id, { name }))}
            onRemoveProject={(p) => void removeProject(p)}
            onArchiveProject={archiveProject}
            archived={state.archived}
            onOpenArchived={() => {
              setArchivedOpen(true)
              if (narrow) setDrawerOpen(false)
            }}
            onRenameSession={(s, title) => void guard(() => api.patchSession(s.id, { title }))}
            onPinSession={(s, pinned) => void guard(() => api.patchSession(s.id, { pinned }))}
            onSetSessionState={(s, st) => void guard(() => api.patchSession(s.id, { state: st }))}
            onKillSession={(s) => void killSession(s)}
            onRestartSession={restartSession}
            projectOrder={state.projectOrder}
            onReorderProjects={(ids) => guard(() => api.reorderProjects(ids))}
            onMoveSession={(s, p) => guard(() => api.patchSession(s.id, { projectId: p.id }))}
            onAutoOrderProjects={() => void guard(() => api.autoOrderProjects())}
            hasProjectOrder={state.hasProjectOrder}
            onRestoreProjectOrder={() => void guard(() => api.restoreProjectOrder())}
            disconnected={disconnected}
            onOpenSheet={
              narrow
                ? (which) => {
                    setDrawerOpen(false)
                    setSheet(which)
                  }
                : undefined
            }
            stateGuessed={state.stateGuessed}
            hooksInstalled={state.hooksInstalled}
            onOpenSettings={() => {
              setSettingsAt('reporting')
              if (narrow) setDrawerOpen(false)
            }}
            updateAvailable={updateAvailable}
            onOpenUpdate={() => {
              setSettingsAt('update')
              if (narrow) setDrawerOpen(false)
            }}
            onSkipUpdate={() => {
              const v = updateStatus?.version ?? null
              writeSkipped(v)
              setSkippedUpdate(v)
            }}
          />
        )}
      </Presence>

      <Presence show={showOverlay}>
        {showOverlay && (
          <button
            type="button"
            aria-label={t('app.closeProjects')}
            onClick={() => setDrawerOpen(false)}
            data-testid="drawer-scrim"
            // Above the terminal's own z-20 controls (the take-control pill),
            // which otherwise drew on top of the drawer and its scrim on a phone.
            className="vp-scrim-in absolute inset-0 z-[25] vp-scrim"
          />
        )}
      </Presence>

      {/* On a wide screen the column with the work in it is the card that
          floats; the panels either side sit on the ground (styles.css,
          .vp-card). */}
      <main className={`flex min-w-0 flex-1 flex-col ${narrow ? '' : 'vp-card'}`}>
        <header className="vp-chrome gap-2 border-b border-hairline px-3 vp-blur vp-safe-top">
          {narrow && (
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              title={
                waiting > 0
                  ? t('app.projectsWaiting', { n: String(waiting) })
                  : t('app.projects')
              }
              aria-label={
                waiting > 0
                  ? t('app.projectsWaiting', { n: String(waiting) })
                  : t('app.projects')
              }
              data-testid="menu-button"
              className="vp-control relative"
            >
              <Menu size={16} />
              {/* The count belongs where the list is, because on a phone the
                  list is hidden and this is the only thing on screen that can
                  say something needs you. */}
              {waiting > 0 && (
                <span
                  data-testid="waiting-badge"
                  className="tabular absolute top-0 right-0 flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-1 text-vp-xs font-semibold"
                  style={{ background: 'var(--vp-state-waiting)', color: 'var(--ui-badge-ink)' }}
                >
                  {waiting}
                </span>
              )}
            </button>
          )}
          {current ? (
            <>
              <StateDot
                state={current.state}
                exited={current.exited}
                exitStatus={current.exitStatus}
                onToggle={(st) => void guard(() => api.patchSession(current.id, { state: st }))}
              />
              <SessionTitle session={current} label={labelOf(current)} narrow={narrow} />
              {/* A temporary session's project is not a project, so where the
                  project's name would be it has its marker instead, on a
                  phone too. */}
              {currentProject?.ephemeral ? (
                <TempChip
                  key={currentProject.id}
                  project={currentProject}
                  narrow={narrow}
                  keepHours={tempKeepHours}
                  onKeep={() => keepTemp(currentProject)}
                  // "The session ends" only when one is still running: the
                  // ended row of a temporary session is selectable too.
                  onDelete={() =>
                    void deleteTemp(
                      currentProject,
                      state.sessions.some((s) => s.projectId === currentProject.id && !s.exited),
                    )
                  }
                />
              ) : !narrow && currentProject && (
                <>
                  <span className="text-ink-3" aria-hidden="true">/</span>
                  <span className="truncate text-vp-sm text-ink-2">
                    {projectLabel(currentProject)}
                  </span>
                </>
              )}
              {current.exited && (
                <button
                  type="button"
                  data-testid="restart-current"
                  onClick={() => restartSession(current)}
                  className="vp-outline ml-1 h-6 shrink-0 px-2 text-vp-xs"
                  title={
                    current.exitStatus === EXIT_VANISHED
                      ? t('restore.gone')
                      : t('app.restartHintStatus', { n: current.exitStatus })
                  }
                >
                  <RotateCcw size={11} />
                  {t('app.restart')}
                </button>
              )}
              {current.restoredAt > 0 && !current.exited && (
                <span
                  data-testid="restored-badge"
                  title={t('restore.badgeWhy', {
                    when: new Date(current.restoredAt * 1000).toLocaleString(),
                  })}
                  className="shrink-0 rounded-md bg-surface-2 px-1.5 py-0.5 text-vp-xs text-ink-2"
                >
                  {t('restore.badge')}
                </span>
              )}
            </>
          ) : (
            <span className="text-vp-base text-ink-2">{t('app.noSessionShort')}</span>
          )}
          <span className="vp-divider ml-auto" aria-hidden="true" />
          <div className="ml-0.5 flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              data-testid="right-show"
              onClick={() =>
                sheetLayout
                  ? setSheet((v) => (v ? null : 'panel'))
                  : setRightOpen(rightWidth === 0)
              }
              aria-pressed={sheetLayout ? sheetShown !== null : rightWidth > 0}
              title={(sheetLayout ? sheetShown === null : rightWidth === 0) ? t('app.showPanelShort') : t('app.hidePanel')}
              aria-label={(sheetLayout ? sheetShown === null : rightWidth === 0) ? t('app.showPanelShort') : t('app.hidePanel')}
              className="vp-control"
            >
              <PanelRight size={15} />
            </button>
            {/* A touchscreen that is not a phone gets the two things the
                desktop layout assumes a keyboard and a mouse provide. */}
            {!narrow && coarsePointer && (
              <TouchControls
                open={touchKeys}
                onToggle={() => setTouchKeys((v) => !v)}
                onFiles={(files) => void uploadInto(files)}
              />
            )}
            <MessagesBadge socket={socket} />
            <PluginHeaderItems />
            <span data-host-slot="header.item" className="contents" />
            <button
              type="button"
              data-testid="settings-open"
              onClick={() => setSettingsAt(SETTINGS_HOME)}
              title={t('app.settings')}
              aria-label={t('app.settings')}
              className="vp-control"
            >
              <SettingsIcon size={15} />
            </button>
            <ThemeToggle theme={theme} onChange={setTheme} />
            <button
              type="button"
              data-testid="sign-out"
              onClick={onSignOut}
              title={t('app.signedInAs', { user: safeText(auth.username ?? '?') })}
              aria-label={t('app.signedInAs', { user: safeText(auth.username ?? '?') })}
              className="vp-control"
            >
              <LogOut size={15} />
            </button>
            <ConnectionDot status={status} />
          </div>
        </header>

        {disconnected && <DisconnectedBar />}

        {/* safeText, because a server error message is a name-carrying channel
            nobody funnels. Several of them echo a filename back: `base + " already
            exists"` on an upload conflict, `"writing " + base + ": "`, `abs + " is
            not a directory"`. safeText is applied to fields the frontend knows are
            names, and an error is not one -- so a file whose name carries a
            directional override reverses the text around it, in the banner, at the
            moment you are deciding whether to rename and retry. */}
        <Presence show={archivedOpen}>
          {archivedOpen && (
            <ArchivedProjects
              archived={state.archived}
              onRestore={restoreArchived}
              onRemove={removeArchived}
              onClose={() => setArchivedOpen(false)}
            />
          )}
        </Presence>

        <Presence show={picking}>
          {picking && (
            <DirectoryPicker
              onClose={() => setPicking(false)}
              archived={state.archived}
              onRestore={async (p) => {
                // Straight to the endpoint, not through guard(), for the reason
                // onPick gives below: the picker keeps a rejection to show it.
                try {
                  await api.restoreProject(p.id)
                } catch (e) {
                  if (e instanceof UnauthorizedError) {
                    onSignOut()
                    return
                  }
                  throw e
                }
                showToast({ kind: 'success', key: 'archive.restored', params: { name: p.name } })
                setPicking(false)
                setError(null)
              }}
              onPick={async (path) => {
                // Not through guard(): the picker wants the rejection so it can
                // stay open and say why, and guard() swallows it into a banner
                // behind a modal that has already closed.
                try {
                  await api.createProject(path)
                } catch (e) {
                  // The one error that is not about the directory. A session that
                  // expired while the tab was asleep belongs on the sign-in
                  // screen, not inside a modal about paths.
                  if (e instanceof UnauthorizedError) {
                    onSignOut()
                    return
                  }
                  throw e
                }
                setPicking(false)
                setError(null)
              }}
            />
          )}
        </Presence>

        {error && (
          <div
            className="border-b border-hairline px-4 py-2 text-vp-base text-warn-ink"
          >
            {safeText(error)}
          </div>
        )}

        {upgraded && (
          <div
            data-testid="upgrade-notice"
            className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-hairline bg-surface-2 px-4 py-2 text-vp-base"
          >
            <span className="font-semibold text-ink">{t('upgrade.title')}</span>
            <span className="min-w-0 flex-1 text-ink-2">{t('upgrade.body')}</span>
            <button
              type="button"
              data-testid="upgrade-reload"
              onClick={() => window.location.reload()}
              className="vp-primary shrink-0 text-vp-sm"
            >
              {t('upgrade.reload')}
            </button>
            <button
              type="button"
              onClick={() => setUpgraded(false)}
              className="vp-outline shrink-0 text-vp-sm"
            >
              {t('upgrade.later')}
            </button>
          </div>
        )}

        {socketError && (
          <div
            data-testid="socket-error"
            className="border-b border-hairline px-4 py-2 text-vp-base text-danger-ink"
          >
            {safeText(socketError.message)}
          </div>
        )}

        {resourceAlert && resourceAlert.id !== dismissedAlert && (
          <ResourceAlertBar
            alert={resourceAlert}
            sessions={state.sessions}
            frozen={state.frozen}
            onDetails={(id) => {
              setFocusSession(id)
              setSettingsAt('usage')
            }}
            onDismiss={() => setDismissedAlert(resourceAlert.id)}
          />
        )}

        {state.stale && (
          <div
            data-testid="stale-notice"
            className="border-b border-hairline px-4 py-2 text-vp-base text-warn-ink"
          >
            {t('app.stale')} {safeText(state.stale)}
          </div>
        )}

        {pendingRestorable.length > 0 && (
          <div
            data-testid="restore-notice"
            className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-hairline bg-surface-2 px-4 py-2 text-vp-base"
          >
            <span className="font-semibold text-ink">{t('restore.title')}</span>
            <span className="min-w-0 flex-1 text-ink-2">
              {t('restore.body', { n: String(pendingRestorable.length) })}
            </span>
            <button
              type="button"
              data-testid="restore-open"
              onClick={() => setRestoreOpen(true)}
              className="vp-primary shrink-0 text-vp-sm"
            >
              {t('restore.open')}
            </button>
            <button
              type="button"
              onClick={dismissRestore}
              className="vp-outline shrink-0 text-vp-sm"
            >
              {t('restore.later')}
            </button>
          </div>
        )}

        {/* Seamless full-bleed terminal canvas: no outer m-2 double-border
            trench against the sidebar, header or bottom strip, and full screen
            width for terminal columns on a phone. */}
        <div
          data-testid="terminal-area"
          className={`vp-well relative flex-1 overflow-hidden ${narrow ? 'min-h-22' : 'min-h-0'} ${
            disconnected ? 'vp-disconnected' : ''
          }`}
          data-disconnected={disconnected}
          // Read by .vp-well, which rings the terminal in the themes that
          // have a ring. Not while the process is gone: nothing is waiting.
          data-waiting={current?.state === 'waiting' && !current.exited}
          onDragOver={(e) => {
            // Both handlers, and both preventDefault: without dragover the
            // drop never fires, and the browser navigates to the file instead.
            if (!current) return
            e.preventDefault()
            e.dataTransfer.dropEffect = 'copy'
            setDropping(true)
          }}
          onDragLeave={(e) => {
            // Only when the pointer actually left the container. Dragging over
            // a child fires dragleave for the parent, which made the overlay
            // flicker on every row of the terminal.
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false)
          }}
          onDrop={(e) => {
            if (!current) return
            e.preventDefault()
            setDropping(false)
            void uploadInto(filesFrom(e.dataTransfer))
          }}
        >
          {dropping && (
            <div
              data-testid="drop-overlay"
              className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-vp border-2 border-dashed text-vp-md"
              style={{ borderColor: 'var(--vp-accent)', color: 'var(--vp-accent)' }}
            >
              {t('upload.dropHere', { dir: safeText(current?.cwd || currentProject?.path || '') })}
            </div>
          )}
          {blockedClip && (
            // Inside a click, so the write is allowed -- which is the whole
            // reason this button exists. See clipboard.ts for why the
            // deprecated path is the one that works here.
            <button
              type="button"
              data-testid="clipboard-offer"
              onClick={() => {
                // On the result, not on having tried.
                //
                // This said "copied" unconditionally, with a comment claiming
                // the button vanishing was what reported success. It was
                // reporting that a function had been called -- and the
                // function was failing, so the panel cheerfully confirmed a
                // copy that never happened. A message about an outcome has to
                // come from the outcome.
                copyTextInGesture(blockedClip, (ok) => {
                  showToast(
                    ok
                      ? { kind: 'success', key: 'toast.copied' }
                      : { kind: 'error', key: 'toast.copyFailed' },
                  )
                })
                setBlockedClip('')
              }}
              className="absolute top-2 left-1/2 z-10 -translate-x-1/2 rounded-vp border border-hairline px-3 py-1.5 text-vp-sm vp-solid hover:text-ink"
              title={t('app.clipboardRefused')}
            >
              {t('app.clipboardOffer', { n: blockedClip.length })}
            </button>
          )}
          {current && <LiveRing sessionId={current.id} />}
          {current ? (
            mounted.map((id) => (
              <div
                key={id}
                data-testid="main-terminal"
                // Not data-session-id: the terminal inside already carries that,
                // and a second element answering to it would make every check
                // that looks a terminal up by session ambiguous.
                data-main-session={id}
                className={id === current.id ? 'h-full w-full' : 'hidden'}
              >
                <TerminalView
                  socket={socket}
                  sessionId={id}
                  hidden={id !== current.id}
                  themeKey={themeKey}
                  readOnly={narrow}
                  touchSelect={narrow || coarsePointer}
                  fullscreen={state.fullscreen.includes(id)}
                  // Not excluded when full-screen: Claude Code and opencode
                  // draw on the alternate screen and are still exactly where
                  // their cursor says. The predictor checks the cursor instead.
                  predictEcho={echoAgent(state.sessions.find((x) => x.id === id))}
                  onSelectionChange={(sel) => {
                    if (id === current.id) setSelectionBySession({ sessionId: id, text: sel })
                  }}
                  onOpenPath={(target, fallback) => void openTerminalPath(id, target, fallback)}
                  onClipboard={(text, ok) => setBlockedClip(ok ? '' : text)}
                  className="h-full w-full py-2 pr-1 pl-2"
                />
              </div>
            ))
          ) : (
            <div className="flex h-full items-center justify-center px-6 text-center text-vp-md text-ink-2">
              {state.projects.length === 0
                ? t('app.noProjects')
                : t('app.noSession')}
            </div>
          )}
        </div>

        {/* Before the phone's compose box and key bar, and after the terminal:
            on a narrow screen the stack anchors itself here. See ToastStack. */}
        <ToastStack narrow={narrow} />
        {/* Serves this browser's folders from whichever page is open. */}
        <MountsDriver />
        <NewDeviceStack
          devices={newDevices}
          gone={goneDevices}
          narrow={narrow}
          onDone={(id) => setNewDevices((list) => list.filter((x) => x.id !== id))}
        >
          {inputs.requests.length > 0 && (
            <Suspense fallback={null}>
              <InputRequestCards requests={inputs.requests} gone={inputs.gone} narrow={narrow} onDone={inputs.done} />
            </Suspense>
          )}
        </NewDeviceStack>
        <LiveCard
          current={current?.id ?? null}
          narrow={narrow}
          sessionName={(id) => {
            const s = state.sessions.find((x) => x.id === id)
            return s ? labelOf(s) : ''
          }}
          onOpen={(id) => {
            selectSession(id)
            focusTerminal(id)
          }}
        />
        <TakeoverPrompt
          sessionName={(id) => {
            const s = state.sessions.find((x) => x.id === id)
            return s ? labelOf(s) : ''
          }}
        />

        {current && narrow && (
          <>
            <SelectionCopy selection={selection} />
            <ComposeInput
              sessionId={current.id}
              disconnected={disconnected}
              onPaste={pasteToCurrent}
              onFiles={(files) => void uploadInto(files)}
              keysShown={keyFit !== 'none' && !mobileKeysHidden}
              onToggleKeys={keyFit !== 'none' ? () => setMobileKeysHidden((v) => !v) : undefined}
            />
            {keyFit !== 'none' && !mobileKeysHidden && (
              <MobileKeyBar onSend={sendToCurrent} onPaste={pasteToCurrent} oneRow={keyFit === 'one'} />
            )}
          </>
        )}

        {/* The keys themselves, under the terminal, only while they are on.
            The toggle that opens them lives in the header: two buttons in a
            cluster that already exists, rather than a row of their own. */}
        {current && !narrow && coarsePointer && touchKeys && (
          <TouchKeys onSend={sendToCurrent} onPaste={pasteToCurrent} />
        )}

        {current && !narrow && bottomHeight > 0 && (
          <BottomTerminals
            // Remount per *project*, not per session. It was per session, to
            // stop a switch carrying the previous one's active tab across --
            // and once the strip became the project's, that remount was the
            // one thing still throwing it away on every switch.
            key={current.projectId}
            socket={socket}
            near={current}
            touchSelect={narrow || coarsePointer}
            fullscreen={state.fullscreen}
            terminals={bottomTerminals}
            themeKey={themeKey}
            height={bottomHeight}
            onHeightChange={setBottomSize}
            onCollapse={() => setBottomOpen(false)}
            onNew={newBottomTerminal}
            onClose={(t) => void guard(() => api.deleteSession(t.id))}
            onRename={(t, title) => void guard(() => api.patchSession(t.id, { title }))}
            onOpenPath={(sid, target, fallback) => void openTerminalPath(sid, target, fallback)}
          />
        )}

        {current && !narrow && bottomHeight === 0 && (
          // What the strip collapses to, in the place the strip was, on the
          // same height grid as everything else in the frame. It was a 24px
          // bar with a lowercase English word in the middle of it — the one
          // thing in the window that belonged to no scale at all.
          <button
            type="button"
            data-testid="bottom-show"
            onClick={() => setBottomOpen(true)}
            title={t('app.showTerminals')}
            className="vp-edge-in-bottom vp-press flex h-7 shrink-0 items-center justify-center gap-1.5 border-t border-hairline text-vp-sm text-ink-2 transition-colors duration-200 ease-vp hover:bg-surface-2 hover:text-ink vp-blur"
          >
            <ChevronUp size={12} />
            {t('bottom.label')}
            {bottomTerminals.length > 0 && (
              <span className="tabular text-ink-3">{bottomTerminals.length}</span>
            )}
          </button>
        )}
      </main>

      {/* Hidden on a narrow screen: a 280px column beside a terminal on a
          phone leaves neither usable.
          
          This used to end "the panels reach mobile in their own layout rather
          than by being squeezed into this one", which was not true of anything
          that exists. There is no mobile route to the file tree, the monitor,
          the notes or the todo list — the narrow layout is the terminal, the
          compose box and the key bar, and that is what the plan scoped. Saying
          otherwise made a gap read as a decision that had already been carried
          out. */}
      {/* Before the settings dialog in the tree so it stacks above one, which
          only happens if somebody opens settings from the tour. */}
      <Presence show={showTour}>
        {showTour && <Tour onDone={() => setShowTour(false)} onOpenSettings={setSettingsAt} />}
      </Presence>

      <Presence show={settingsAt !== null}>
        {settingsAt && (
          <Settings
            openAt={settingsAt}
            sessions={state.sessions}
            focusSession={focusSession}
            theme={theme}
            onThemeChange={setTheme}
            onClose={() => {
              setSettingsAt(null)
              setFocusSession(undefined)
              loadProfiles()
              // The section may have checked, or started an install; the
              // notice in the sidebar should agree with it.
              refreshUpdate()
            }}
          />
        )}
      </Presence>

      <Presence show={!!(launchFor || launchTemp)}>
        {(launchFor || launchTemp) && (
          <LaunchPicker
            profiles={profiles}
            temp={launchTemp}
            onClose={() => {
              setLaunchFor(null)
              setLaunchTemp(false)
              pagePrompt.current = null
            }}
            onPick={(launchProfileId) => {
              const project = launchTemp ? null : launchFor
              setLaunchFor(null)
              setLaunchTemp(false)
              const prompt =
                project && pagePrompt.current?.projectId === project.id
                  ? pagePrompt.current.text
                  : null
              pagePrompt.current = null
              void guard(async () => {
                // A temporary session makes its workspace first and starts in
                // it; the session itself is the ordinary kind, on the ordinary
                // path. A start that fails takes the empty workspace back with
                // it rather than leaving a directory no row will ever show.
                const target = project ?? (await api.createEphemeral())
                let made: Awaited<ReturnType<typeof api.createSession>>
                try {
                  made = await api.createSession(target.id, [], { launchProfileId })
                } catch (e) {
                  if (!project) await api.disposeEphemeral(target.id).catch(() => {})
                  throw e
                }
                const row: Session = {
                  ...made,
                  launchCommand: made.launchCommand ?? [],
                  labels: made.labels ?? [],
                  progress: typeof made.progress === 'number' ? made.progress : -1,
                }
                // Insert optimistically before selecting: POST /api/sessions returns
                // before Hub.Notify's 60 ms coalesce window pushes `state`. Selecting
                // an id missing from `state.sessions` made `current` flash null,
                // unmounting every cached terminal and stalling up to 30 s when WS
                // was reconnecting.
                setState((prev) =>
                  prev.sessions.some((s) => s.id === row.id)
                    ? prev
                    : { ...prev, sessions: [row, ...prev.sessions] },
                )
                // Shown as soon as it exists. It was selected only when a page
                // handed over a prompt, so starting an agent from the picker
                // added a row and left you on the session you were in.
                wantSelected.current = made.id
                selectSession(made.id)
                if (!prompt) return
                // After the agent has had a moment to start. A paste that
                // arrives before it has set up its terminal lands in a buffer
                // it may throw away, and nothing says so.
                window.setTimeout(() => socket.pasteText(made.id, prompt, false), PAGE_PROMPT_AFTER_MS)
              })
            }}
          />
        )}
      </Presence>

      {/* Full width, because a 53-week year grid and a six-column session
          table do not go in a 280-pixel panel. The panel holds the glance and
          this holds the reading. */}
      <Presence show={tokensOpen}>
        {tokensOpen && (
          <TokenUsageView
            projects={state.projects}
            projectId={currentProject?.id ?? null}
            onClose={() => setTokensOpen(false)}
          />
        )}
      </Presence>

      <Presence show={monitorOpen}>
        {monitorOpen && (
          <MonitorView
            sessions={state.sessions}
            projects={state.projects}
            onClose={() => setMonitorOpen(false)}
            onManage={(id) => {
              setMonitorOpen(false)
              setFocusSession(id)
              setSettingsAt(id ? 'usage' : 'allocation')
            }}
            onSelectSession={(id) => {
              selectSession(id)
              focusTerminal(id)
            }}
          />
        )}
      </Presence>

      <Presence show={restoreOpen && pendingRestorable.length > 0}>
        {restoreOpen && pendingRestorable.length > 0 && (
          <RestoreDialog
            sessions={pendingRestorable}
            projects={state.projects}
            profiles={profiles}
            labels={labels}
            onClose={() => setRestoreOpen(false)}
            onDone={() => setRestoreOpen(false)}
          />
        )}
      </Presence>

      {!narrow && !compact && rightWidth > 0 && (
        <RightPanel
          placement="column"
          project={currentProject}
          sessions={state.sessions}
          socket={socket}
          layout={paneLayout}
          onLayout={setPaneLayout}
          extTabs={extTabs}
          onRefocus={() => {
            if (current) focusTerminal(current.id)
          }}
          width={rightWidth}
          onWidthChange={setRightSize}
          onCollapse={() => (sheetLayout ? setSheet(null) : setRightOpen(false))}
          onOpenTokens={() => setTokensOpen(true)}
          onOpenMonitor={() => setMonitorOpen(true)}
          currentSession={current}
          onPaste={pasteToSession}
          previewAsk={previewAsk}
          revealDir={revealDir}
        />
      )}

      {/* The tablet tier and the phone reach the same panel as a sheet over
          the terminal: from the header toggle at tablet width, from the
          drawer on a phone, where there used to be no way to it at all. */}
      <Presence show={sheetShown !== null}>
        {sheetShown && (
          <button
            type="button"
            aria-label={t('app.closeSheet')}
            data-testid="sheet-scrim"
            onClick={() => setSheet(null)}
            className="vp-backdrop absolute inset-0 z-20 vp-scrim"
          />
        )}
      </Presence>
      <Presence show={sheetShown === 'panel'}>
        {sheetShown === 'panel' && (
          <div
            ref={narrow ? panelSheetRef : undefined}
            data-testid="panel-sheet"
            className={
              narrow
                ? 'vp-sheet-up vp-safe-bottom absolute inset-x-0 top-10 bottom-0 z-30 flex flex-col overflow-hidden border-t border-hairline-strong bg-surface shadow-2xl'
                : 'contents'
            }
          >
            {narrow && (
              <div
                {...panelSheetPull}
                className="flex shrink-0 touch-none flex-col border-b border-hairline px-3 pt-2 pb-2"
              >
                <span aria-hidden="true" className="mx-auto mb-2 h-1 w-9 rounded-full bg-hairline-strong" />
                <div role="tablist" className="vp-segmented vp-segmented-fill">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={true}
                    className="vp-tab text-vp-sm"
                    onClick={() => setSheet('panel')}
                  >
                    {t('app.panelSheet')}
                  </button>
                  {current && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={false}
                      className="vp-tab text-vp-sm"
                      onClick={() => setSheet('terminals')}
                    >
                      {t('app.terminalsSheet')}
                    </button>
                  )}
                </div>
              </div>
            )}
            <RightPanel
              placement={narrow ? 'fill' : 'sheet'}
              project={currentProject}
              sessions={state.sessions}
              socket={socket}
              layout={paneLayout}
              onLayout={setPaneLayout}
              extTabs={extTabs}
              onRefocus={() => {
                if (current) focusTerminal(current.id)
              }}
              width={rightWidth}
              onWidthChange={setRightSize}
              onCollapse={() => (sheetLayout ? setSheet(null) : setRightOpen(false))}
              onOpenTokens={() => setTokensOpen(true)}
              onOpenMonitor={() => setMonitorOpen(true)}
              currentSession={current}
              onPaste={pasteToSession}
              previewAsk={previewAsk}
              revealDir={revealDir}
            />
          </div>
        )}
      </Presence>
      <Presence show={sheetShown === 'terminals' && !!current}>
        {sheetShown === 'terminals' && current && (
          <div
            ref={termSheetRef}
            data-testid="terminals-sheet"
            className="vp-sheet-up vp-safe-bottom absolute inset-x-0 top-10 bottom-0 z-30 flex flex-col overflow-hidden border-t border-hairline-strong bg-surface shadow-2xl"
          >
            <div
              {...termSheetPull}
              className="flex shrink-0 touch-none flex-col border-b border-hairline px-3 pt-2 pb-2"
            >
              <span aria-hidden="true" className="mx-auto mb-2 h-1 w-9 rounded-full bg-hairline-strong" />
              <div role="tablist" className="vp-segmented vp-segmented-fill">
                <button
                  type="button"
                  role="tab"
                  aria-selected={false}
                  className="vp-tab text-vp-sm"
                  onClick={() => setSheet('panel')}
                >
                  {t('app.panelSheet')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={true}
                  className="vp-tab text-vp-sm"
                  onClick={() => setSheet('terminals')}
                >
                  {t('app.terminalsSheet')}
                </button>
              </div>
            </div>
            <BottomTerminals
              fill
              key={current.projectId}
              socket={socket}
              near={current}
              touchSelect
              fullscreen={state.fullscreen}
              terminals={bottomTerminals}
              themeKey={themeKey}
              height={0}
              onHeightChange={() => {}}
              onCollapse={() => setSheet(null)}
              onNew={newBottomTerminal}
              onClose={(t) => void guard(() => api.deleteSession(t.id))}
              onRename={(t, title) => void guard(() => api.patchSession(t.id, { title }))}
              onOpenPath={(sid, target, fallback) => void openTerminalPath(sid, target, fallback)}
            />
          </div>
        )}
      </Presence>

      <Presence show={shortcutsOpen}>
        {shortcutsOpen && <ShortcutsDialog onClose={() => setShortcutsOpen(false)} />}
      </Presence>

      <Presence show={linkedFile !== null}>
        {linkedFile && (
          <Suspense fallback={null}>
            <LazyFileViewer
              key={linkedFile.seq}
              projectId={linkedFile.projectId}
              projectName={linkedFile.projectName}
              entry={linkedFile.entry}
              initialLine={linkedFile.initialLine}
              files={[]}
              onOpen={(entry) =>
                setLinkedFile((prev) =>
                  prev ? { ...prev, entry, initialLine: undefined, seq: prev.seq + 1 } : null,
                )
              }
              onReveal={(dir) => {
                if (linkedFile.projectId !== SERVER_FILES) openProjectDir(linkedFile.projectId, dir)
              }}
              onClose={() => setLinkedFile(null)}
            />
          </Suspense>
        )}
      </Presence>

      {/* A portal on <body> when a question is asked, so it is over whatever
          dialog asked it: the settings, the file viewer. */}
      <ConfirmDialog />
    </div>
  )
}

function ConnectionDot({ status }: { status: SocketStatus }) {
  const colour =
    status === 'open'
      ? 'var(--vp-state-done)'
      : status === 'connecting'
        ? 'var(--vp-state-waiting)'
        : 'var(--vp-state-dead)'
  // Shape as well as hue (red line 4): open is a filled dot, connecting is a
  // ring being closed, closed is a hollow one. Three colours a millimetre
  // across is not something anybody reads in a dark room.
  return (
    <span
      data-testid="connection"
      data-status={status}
      title={t('app.connection', { status: t(`conn.${status}`) })}
      className={`ml-1 inline-block h-1.5 w-1.5 shrink-0 rounded-full ${
        status === 'connecting' ? 'vp-breathe' : ''
      }`}
      style={status === 'open' ? { background: colour } : { border: `1.5px solid ${colour}` }}
    />
  )
}
