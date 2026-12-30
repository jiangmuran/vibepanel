// Wire protocol, mirroring internal/ws/protocol.go.
//
// Kept by hand rather than generated because it is small and stable; the Go
// side has the same constant names so a mismatch is easy to spot in review.
// If this file and the Go one ever disagree, the Go one is right.

/** Session states. Mirrors internal/session/state.go, the source of truth. */
export type SessionState = 'working' | 'waiting' | 'done'

/** Ordered by urgency, matching State.SortWeight on the server. */
export const STATE_ORDER: SessionState[] = ['waiting', 'working', 'done']

export const FRAME_DATA = 0x00

/**
 * Scrollback sent when a viewer subscribes, tagged so the client can tell it
 * apart from live output.
 *
 * The buffer contains whatever the application sent, capability queries
 * included. A freshly created xterm answers those as it parses them, and the
 * answer goes to the shell, which types it at the prompt — so replaying
 * without suppressing responses injects junk like "[?1;2c" into the session on
 * every page reload.
 */
export const FRAME_REPLAY = 0x01

const BINARY_HEADER_LEN = 5

/** Builds a binary data frame: [type][uint32 ref][payload]. */
export function encodeData(ref: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(BINARY_HEADER_LEN + payload.length)
  out[0] = FRAME_DATA
  new DataView(out.buffer).setUint32(1, ref, false)
  out.set(payload, BINARY_HEADER_LEN)
  return out
}

/** Splits a binary frame. Returns null for anything malformed. */
export function decodeData(
  buf: ArrayBuffer,
): { ref: number; payload: Uint8Array; replay: boolean } | null {
  if (buf.byteLength < BINARY_HEADER_LEN) return null
  const view = new DataView(buf)
  const kind = view.getUint8(0)
  if (kind !== FRAME_DATA && kind !== FRAME_REPLAY) return null
  return {
    ref: view.getUint32(1, false),
    payload: new Uint8Array(buf, BINARY_HEADER_LEN),
    replay: kind === FRAME_REPLAY,
  }
}

export interface ClientMessage {
  t: 'subscribe' | 'unsubscribe' | 'resize' | 'takeControl' | 'ping' | 'paste' | 'scheme' | 'visibility' | 'loadTiming'
  sessionId?: string
  /** MsgLoadTiming only. */
  timing?: LoadTiming
  /**
   * MsgSubscribe only: this terminal already shows `stream` up to offset
   * `since`, so the server need send only what came after.
   */
  stream?: string
  since?: number
  /**
   * MsgSubscribe and MsgVisibility: this terminal is mounted off-screen, kept
   * so that switching back to it is instant. A hidden terminal does not hold
   * the grid.
   */
  hidden?: boolean
  /**
   * MsgSubscribe and MsgVisibility: the browser tab itself is in the
   * background (another tab active, window minimised, or screen locked). Live
   * output keeps arriving when `hidden` is false, but a backgrounded tab does
   * not hold or claim grid control.
   */
  background?: boolean
  cols?: number
  rows?: number
  /** MsgPaste only. Input otherwise travels as binary frames. */
  text?: string
  /** MsgPaste only: send a carriage return once the paste has landed. */
  submit?: boolean
  /**
   * Which way round this viewer's palette is.
   *
   * Sent with every subscribe and again whenever the theme changes. An
   * application in the pane asks the terminal what colour it is -- Codex does,
   * once, at startup -- and draws itself accordingly, so the server needs the
   * answer before the pane has a chance to ask.
   */
  dark?: boolean
}

/**
 * How long one terminal took to load, reported back so it lands in the
 * server's log next to the server's own half of the same subscribe.
 *
 * Milliseconds from the subscribe (or, on a reconnect, from the restart), -1
 * for a mark that never happened. Mirrors ws.LoadTiming.
 */
export interface LoadTiming {
  bytes: number
  subscribedMs: number
  firstByteMs: number
  receivedMs: number
  readyMs: number
  reconnect: boolean
  /** Only the output missed while away was sent, not the whole snapshot. */
  resumed: boolean
  hidden: boolean
}

export interface ServerMessage {
  t:
    | 'subscribed'
    | 'size'
    | 'clipboard'
    | 'title'
    | 'exit'
    | 'dropped'
    | 'error'
    | 'pong'
    | 'state'
    // A project's note or todo list changed in another viewer.
    | 'panel'
    // The memory question changed: `alert` is the new one, or null.
    | 'resources'
    // A session spoke up (`vibepanel me say|notify`): a toast, and a
    // browser notification when the page is not in front.
    | 'notice'
    // Something about sharing a session changed: refetch /api/collab.
    | 'collab'
    // A browser signed in or a token was used from a new address (`event`
    // 'new', with the device), or the list of them changed.
    | 'device'
    // A message between sessions, the owner and programs was sent, refused,
    // read or rejected, or the rules around them changed: refetch. Carries
    // the words only for a message to the owner (docs/messages.md).
    | 'message'
    // A session asked to type into another, or such a request was answered
    // or ran out: refetch /api/input-requests. Never carries the text.
    | 'inputRequest'
  sessionId?: string
  ref?: number
  cols?: number
  rows?: number
  text?: string
  message?: string
  controlling?: boolean
  /** Exact replay size announced before the binary snapshot arrives. */
  replayBytes?: number
  /** Number of replay frames that follow this subscription confirmation. */
  replayChunks?: number
  /**
   * Which attachment the replay is from, and the stream offset of its first
   * byte. Sent back on the next subscribe, with every byte received since
   * added, to resume instead of starting over.
   */
  replayStream?: string
  replayOffset?: number
  /** The replay continues this viewer's terminal: do not clear it. */
  resumed?: boolean
}

// ── REST shapes, mirroring internal/store ──────────────────────────────────

export interface Project {
  id: string
  name: string
  path: string
  sortIndex: number | null
  pinned: boolean
  lastActiveAt: number
  createdAt: number
  /** Always null in PanelState.projects: archived ones are in `archived`. */
  archivedAt: number | null
  archivedAuto: boolean
  /** A throwaway workspace: the panel made the directory and removes it. */
  ephemeral: boolean
}

/**
 * A project that is not in the sidebar. Hidden only: its sessions are still
 * running, and are left out of PanelState.sessions rather than sent and
 * filtered, so no view has to remember to filter them.
 */
export interface ArchivedProject {
  id: string
  name: string
  path: string
  archivedAt: number
  /** Archived by the idle rule rather than by a person. */
  archivedAuto: boolean
  lastActiveAt: number
  /** Its sessions still running. */
  sessions: number
  /** Of those, how many are waiting for a person. */
  waiting: number
}

/**
 * The one exit status that is not a wait status.
 *
 * Mirrors store.ExitStatusVanished. It marks a session whose tmux session
 * simply disappeared — killed from a shell, lost with the server, gone in a
 * reboot — where nothing was around to observe how it ended. Real wait
 * statuses are never negative, so the two cannot be confused.
 *
 * It exists here rather than in a component because three separate places put
 * it in front of a person, and the first version leaked the raw number into
 * all three: a badge reading "exit -1", a tooltip promising "the process
 * exited with status -1", and a project summary that counted it as a crash.
 * A status a person can read as a number has to be a status a process could
 * actually have returned.
 */
export const EXIT_VANISHED = -1

export interface Session {
  id: string
  projectId: string
  tmuxName: string
  title: string
  titleSource: 'auto' | 'manual'
  state: SessionState
  stateSource: 'heuristic' | 'hook' | 'manual'
  stateChangedAt: number
  pinned: boolean
  sortIndex: number | null
  cwd: string
  command: string
  cols: number
  rows: number
  createdAt: number
  archivedAt: number | null
  /** What the session says about itself (`vibepanel me`): a line, 0-100 or -1, a few chips. */
  summary: string
  progress: number
  labels: string[]

  /**
   * The argv this session was created with — the only version of it that can be
   * run again.
   *
   * `command` above is whatever is in the pane right now, rewritten by the
   * poller every couple of seconds: "node" for an agent, "bash" for a shell
   * somebody used. It is a label. This is what a restore executes, and what the
   * restore dialog shows before anything is pressed.
   */
  launchCommand: string[]
  /**
   * False for a row written before the panel recorded commands.
   *
   * Not the same as an empty `launchCommand`, which is a session deliberately
   * created with no command — a login shell, exactly reproducible. This one
   * means nobody knows, and the UI has to say so rather than quietly offering
   * a shell under an agent's name.
   */
  launchRecorded: boolean
  /**
   * The launch profile this session was started with, empty for one started
   * without one.
   *
   * The id rather than a copy of the variables, so a restore rebuilds the
   * environment from whatever the profile says now. A profile deleted since
   * leaves this pointing at nothing, which the restore dialog says out loud
   * rather than implying the session still has it.
   */
  launchProfileId: string
  /**
   * The Claude account this session was started under, empty for ~/.claude.
   * Copied from the profile at creation and kept: a restore brings the session
   * back under this account, or refuses if it has been removed.
   */
  claudeAccountId: string
  /** Rebuild this session at startup without asking, if its tmux session is gone. */
  restoreOnBoot: boolean
  /**
   * When this session was last rebuilt from its row, 0 if never.
   *
   * The process behind a restored session is new: the agent's context did not
   * survive the reboot and nothing can bring it back. The pane carries a banner
   * saying so, and banners scroll; this is what keeps the header able to say it.
   */
  restoredAt: number
  /**
   * When the archived scrollback was captured, 0 if there is none.
   *
   * What makes the restore dialog able to promise the right thing. A session
   * created since the last archive pass has nothing stored, and saying "your
   * scrollback comes back" about it would be a lie.
   */
  scrollbackAt: number

  /**
   * The pane's process is gone; tmux is showing its last screen.
   *
   * Orthogonal to `state`, which describes the task. A crashed agent and an
   * agent that finished are both "done" as far as the heuristic can tell, and
   * telling them apart is the whole reason this exists.
   */
  exited: boolean
  /** The wait status, meaningful only while `exited`. */
  exitStatus: number

  /**
   * Set for a terminal in the project's strip rather than a session in the
   * sidebar.
   *
   * These are ordinary sessions rather than their own kind of thing, so they
   * arrive in the same list and get state, replay and naming without a second
   * implementation of each. They belong to `projectId`: the strip does not
   * change when the selected agent does.
   */
  scratch: boolean
}

export interface PanelState {
  projects: Project[]
  sessions: Session[]
  live: string[]
  /** Projects not in the sidebar, most recently archived first. */
  archived: ArchivedProject[]
  /**
   * Sessions with a full-screen program drawing in them.
   *
   * The browser cannot work this out. tmux emulates the alternate screen per
   * pane and composes the result, and the panel keeps tmux's own client out of
   * the alternate screen so that scrollback exists at all — so a TUI's output
   * looks like any other output on the wire.
   */
  fullscreen: string[]
  /** Sessions paused from the resources page or the memory question. */
  frozen: string[]
  /** Rises on every change to the plugins; the page re-reads the list and the theme sheet when it does. */
  pluginsRev: number
  /** 'auto' orders projects by recent activity; 'manual' by explicit position. */
  projectOrder: 'auto' | 'manual'
  /**
   * True when an arrangement is stored, whichever ordering is showing.
   *
   * Which is what makes the way back offerable at all: switching to automatic
   * keeps the positions now, so there is something to return to.
   */
  hasProjectOrder: boolean
  /**
   * True when an agent is running and nothing is reporting its state.
   *
   * The inference does not work for the agent most people run here: Claude
   * Code does not ring the terminal bell when it stops for a decision, and the
   * bell is the only signal the heuristic has. Saying so beats quietly
   * under-reporting the one state the panel exists for.
   */
  stateGuessed: boolean
  /**
   * Whether the reporter is installed, which decides which way out to offer
   * when the state is guessed rather than whether to say anything.
   */
  hooksInstalled: boolean

  /**
   * Why the panel has stopped keeping its records up to date, or '' when it
   * has not.
   *
   * A full disk is the case this exists for. The terminals keep working —
   * they belong to tmux — so nothing else on screen looks wrong while every
   * state change, every derived title and every note is being dropped.
   */
  stale: string
}

/**
 * A pushed state snapshot.
 *
 * The server sends the whole picture rather than a delta. The list is small,
 * and a delta protocol would be a second source of truth that drifts from the
 * first in ways nobody notices until the sidebar is showing a session that was
 * killed ten minutes ago.
 */
export interface StateMessage extends PanelState {
  t: 'state'
}

// ── side panels ────────────────────────────────────────────────────────────

/** What one session's process tree is costing. */
export interface SessionUsage {
  /**
   * A share of the whole machine, not top's convention where 100% is one core.
   *
   * The machine meter is an inch away on the same panel, and a session reading
   * 310% beside a machine reading 31% invites exactly one wrong conclusion.
   */
  cpuPercent: number
  /** Summed resident set across the tree; double-counts shared pages. */
  rss: number
  /** How many processes were found. 1 is a bare shell. */
  procs: number
  /** The tree's busiest processes, sorted by cpuPercent then rss. Absent on
   *  the first sample, same as cpuPercent -- there is nothing to diff yet. */
  top?: ProcUsage[]
}

/** One process inside a session's tree. */
export interface ProcUsage {
  pid: number
  start: number
  name: string
  rss: number
  /** Share of the whole machine, cpuPercent's own convention, not top's. */
  cpuPercent: number
  /**
   * The command line, one line and shortened; for an agent's shell, the
   * command it ran rather than the wrapper. `name` is the kernel's fifteen
   * characters, and every one of those is "bash".
   */
  cmd?: string
  /**
   * It left the pane's tree -- its parent exited -- and was found by the
   * session id in its environment. What a forgotten background job looks like.
   */
  detached?: boolean
}

export interface UsageSample {
  /** False where there is no /proc to walk, which is not "everything is idle". */
  readable: boolean
  cores: number
  /** Keyed by session id. A session whose pane has gone is absent, not zero. */
  sessions: Record<string, SessionUsage>
}

// ── token usage ────────────────────────────────────────────────────────────
//
// Read out of the agents' own transcripts, which is why almost every interface
// here carries a way of saying "unknown". A zero from this API means one of two
// things — nothing was spent, or nothing could be read — and the panel is not
// allowed to render them the same way.

/** Which agent a number came from. Mirrors internal/usage.Tools. */
/**
 * What the preview route says a file is, in `X-Preview-Kind`. The server's
 * list is browse.Kinds, and TestThePreviewKindsMatchTheClient compares the two
 * both ways: a kind the server sends that this does not name is a file the
 * viewer quietly cannot show.
 */
export type PreviewKind = 'text' | 'binary' | 'image' | 'pdf' | 'video' | 'audio' | 'archive' | 'sqlite' | 'slides'

export type UsageTool = 'claude' | 'codex' | 'opencode' | 'hermes' | 'pi' | 'omp' | 'agy'

export interface UsageTotals {
  /** Tokens sent fresh. Cache reads are counted separately, in both agents. */
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** API calls, after duplicates were removed. Zero requests is what tells a
   *  quiet day apart from a day whose transcripts said zero. */
  requests: number
}

// The rows below spell their token columns out rather than extending
// UsageTotals. TestTypeScriptRowsMatchWhatIsSent reads each interface's own
// properties and compares them with the Go struct's flattened json tags, so an
// `extends` would hide exactly the fields it exists to pin.

/** One day, or — in `byMonth` — one month, where `day` is `YYYY-MM`. */
export interface UsageDay {
  day: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  requests: number
}

/** A daily model bucket; its totals add up to that day's usage. */
export interface UsageModelDay {
  day: string
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  requests: number
}

/** One agent's transcript directory as the last pass found it. */
export interface TokenUsageSource {
  tool: string
  root: string
  /**
   * False means this agent contributed nothing *because nothing could be
   * read*. Render the reason, never a zero.
   */
  found: boolean
  problem: string
  /**
   * The agent is not on this machine: no directory, or a database never
   * created. Nothing to count, so nothing to warn about.
   */
  absent: boolean
  files: number
  bytes: number
  /** Records the reader could not use. Non-zero makes every total a lower bound. */
  skipped: number
}

export interface TokenUsageTool {
  tool: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  requests: number
  files: number
  skipped: number
  problems: number
  problem: string
}

export interface TokenUsageModel {
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  requests: number
}

export interface TokenUsageProject {
  /** Empty for the catch-all row: work done outside every known project. */
  id: string
  name: string
  path: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  requests: number
}

export interface TokenUsageSession {
  /** The *agent's* session id, from its own transcript. Not a vibepanel id. */
  session: string
  tool: string
  cwd: string
  models: string
  firstDay: string
  lastDay: string
  days: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  requests: number
  /** Empty when the directory belongs to no project the panel knows about. */
  projectId: string
  projectName: string
}

export interface TokenUsage {
  /** Zero until a pass has finished. Not the same as "nothing was spent". */
  scannedAt: number
  scanning: boolean
  passMs: number
  passError: string
  sources: TokenUsageSource[]

  /** The server's local date. The buckets are local days, so the browser must
   *  not decide for itself which square is today. */
  today: string
  from: string
  to: string
  days: number
  /** The panel's setting: whether a total includes cache reads. Every total on
   *  screen is added up here from the four columns, so it arrives with them. */
  countCacheReads: boolean

  total: UsageTotals
  byDay: UsageDay[]
  byDayModel: UsageModelDay[]
  /** Always the last 371 days, whatever the range control says. */
  heatmap: UsageDay[]
  /** Always every month there has been. */
  byMonth: UsageDay[]
  byTool: TokenUsageTool[]
  /** A row per model, biggest first. The axis that maps onto money: two tools
   *  is not a breakdown, and five models an order of magnitude apart is. */
  byModel: TokenUsageModel[]
  projects: TokenUsageProject[]
  sessions: TokenUsageSession[]
  sessionCount: number
  sessionLimit: number
}

// ─── resources ─────────────────────────────────────────────────────────────
// Mirrors internal/resources. TestTypeScriptRowsMatchWhatIsSent compares every
// interface here with what the server marshals.

export type ResourceMode = 'conservative' | 'balanced' | 'performance' | 'custom'

export interface ResourcePolicy {
  mode: ResourceMode
  poolPercent: number
  askPercent: number
  autoAct: boolean
  graceSeconds: number
  boostUntil?: number
}

export interface ResourceParams {
  mode: ResourceMode
  poolPercent: number
  askPercent: number
  autoAct: boolean
  graceSeconds: number
  boosted: boolean
}

export interface ResourceBounds {
  minPool: number
  maxPool: number
  minAsk: number
  maxAsk: number
  minGrace: number
  maxGrace: number
}

/** internal/resources Reasons; each has a res.why.<code> string. */
export type IsolationReason =
  | 'disabled'
  | 'platform'
  | 'cgroup-v1'
  | 'not-a-service'
  | 'no-server'
  | 'unit-outdated'
  | 'prepare-failed'
  | 'restarting'
  | 'not-delegated'
  | 'failed'

export interface ResourceIsolation {
  state: 'isolated' | 'none'
  reason?: IsolationReason
  scope?: string
  detail?: string
}

export interface ResourceProc {
  pid: number
  start: number
  name: string
  /** Its command line, shortened; an agent's shell shows what it ran. */
  cmd?: string
  rss: number
  /** The pane's own process: ending it ends the session. */
  root?: boolean
}

export interface ResourceSession {
  id: string
  /** Its name, for a session the snapshot does not carry (an archived project's). */
  title: string
  projectId: string
  projectName: string
  /** Its project is archived: hidden from the sidebar, still running. */
  archived: boolean
  /** A temporary session's workspace: ending its last session deletes the directory. */
  temporary: boolean
  /** Unix seconds. */
  createdAt: number
  /** The later of the last input and the last output, unix seconds; 0 when unknown. */
  lastUsedAt: number
  memory: number
  /** What only leaves when a process does; the rest is cache. */
  held: number
  cpuPercent: number
  procs: number
  frozen: boolean
  priority: 'normal' | 'high' | 'low'
  top?: ResourceProc[]
}

export type MachineKind =
  | 'session'
  | 'panel'
  | 'tmux'
  | 'plugin'
  | 'container'
  | 'unit'
  | 'user'
  | 'kernel'
  | 'other'

export interface MachineWhere {
  kind: MachineKind
  /** A container's short id, a unit's name, a plugin's id. */
  label?: string
  sessionId?: string
  sessionTitle?: string
  projectName?: string
}

/** One of the largest processes on the whole machine; read-only. */
export interface MachineProc {
  pid: number
  start: number
  name: string
  cmd?: string
  rss: number
  /** What it has out in swap. */
  swap: number
  user: string
  /** Unix seconds; 0 when unknown. */
  startedAt: number
  where: MachineWhere
}

export interface ResourceAlert {
  id: string
  level: 'warn' | 'critical'
  reason: 'pool' | 'machine' | 'stall'
  /** Absent when no session holds enough to be the cause. */
  sessionId?: string
  /** Its name, for a session the snapshot does not carry (an archived project's). */
  sessionTitle?: string
  proc?: ResourceProc
  poolCurrent: number
  poolMax: number
  available: number
  total: number
  /** When the panel ends `proc` on its own; absent when it will not. */
  autoAt?: number
  canPause?: boolean
  canBoost?: boolean
}

export interface ResourceAction {
  at: number
  kind: 'kill' | 'freeze' | 'thaw' | 'boost' | 'boost_ended' | 'oom'
  auto: boolean
  sessionId?: string
  /** The session's name when this happened, for after it has gone. */
  session?: string
  name?: string
  rss?: number
  who?: string
}

export interface ResourcePool {
  current: number
  held: number
  /** memory.max in force; 0 when there is no pool. */
  max: number
  stall: number
}

export interface ResourcesView {
  supported: boolean
  isolation: ResourceIsolation
  policy: ResourcePolicy
  params: ResourceParams
  presets: ResourceParams[]
  bounds: ResourceBounds
  level: 'ok' | 'warn' | 'critical'
  total: number
  available: number
  pool: ResourcePool
  panel: number
  tmux: number
  sessions: ResourceSession[]
  machine: MachineProc[]
  alert: ResourceAlert | null
  actions: ResourceAction[]
  at: number
}

export interface SystemSample {
  at: number
  /** Null on the very first sample: there is nothing to difference against. */
  cpuPercent: number | null
  cpuUser?: number | null
  cpuSystem?: number | null
  cpuIowait?: number | null
  cpuSteal?: number | null
  corePercents?: number[] | null
  /**
   * Whether the counters exist here at all.
   *
   * A null cpuPercent means "no sample yet" or "nothing to sample on this
   * machine", and only one of those is worth saying "sampling…" about.
   */
  cpuReadable: boolean
  cores: number
  load1: number
  load5: number
  load15: number
  memTotal: number
  memAvailable: number
  memFree?: number
  memCached?: number
  swapTotal: number
  swapFree: number
  diskTotal: number
  diskFree: number
  diskPath: string
  /**
   * Every disk the panel has something on (internal/sysmon/disks.go): the
   * data directory, the places in Settings -> Storage, every project. The
   * three fields above stay the data directory's alone. Empty for the first
   * few seconds after the panel starts.
   */
  disks?: SystemDisk[] | null
  /** The physical package of each core, only when there is more than one. */
  corePackages?: number[]
  diskIoReadable?: boolean
  diskReadRate?: number | null
  diskWriteRate?: number | null
  diskReadBytes?: number
  diskWriteBytes?: number
  /**
   * Whether the counters exist here at all -- cpuReadable's story again: no
   * /proc/net/dev means no rate, which is a different fact from a machine
   * sitting at 0 B/s.
   */
  netReadable: boolean
  /** Bytes per second across every interface except loopback, since the
   *  previous sample. Null on the first sample and on nothing to compare yet. */
  netRxRate: number | null
  netTxRate: number | null
  /** The kernel's own running counters: since the interfaces came up, not
   *  since this browser tab opened. */
  netRxBytes: number
  netTxBytes: number
  psiCpu?: number | null
  psiMem?: number | null
  psiIo?: number | null
  uptime: number
}

export interface FileEntry {
  name: string
  /**
   * The symlink points outside the project.
   *
   * Shown rather than hidden — pretending a file is not there is its own kind
   * of lie — but nothing is offered for it. The download resolves symlinks and
   * refuses anything that leaves the project, so a link to /etc/passwd in a
   * project used to render a download button that answered 403.
   */
  escapes: boolean
  /** Relative to the project root, forward slashes. */
  path: string
  isDir: boolean
  size: number
  modTime: number
  symlink: boolean
  readable: boolean
}

export interface FileListing {
  path: string
  parent: string | null
  entries: FileEntry[]
  /** How many items the directory holds, which is not entries.length once the
   * server's cap bites. */
  total: number
  truncated: boolean
}

export interface ResolvedPath {
  kind: 'file' | 'dir' | 'outside_dir' | 'not_regular' | 'missing' | string
  inProject: boolean
  projectId: string
  projectName: string
  path: string
  name: string
  size: number
  modTime: number
  line: number
}

/** A directory listing for the "where should this project live" picker. */
export interface DirListing {
  /** The absolute path the picker is rooted at: the filesystem, so that
   *  nothing on the machine is out of its reach. Still on the wire because
   *  every other path in here is relative to it. */
  root: string
  /**
   * Where the picker opens, and what a typed `~` expands to.
   *
   * A separate field from `root`, which it used to be the same as -- and that
   * is the whole bug: making home the root meant a project anywhere else could
   * not be browsed to at all.
   */
  home: string
  path: string
  parent: string | null
  entries: FileEntry[]
  total: number
  truncated: boolean
}

export interface Note {
  projectId: string
  content: string
  updatedAt: number
  /**
   * Advances on every write. Sent back with a save so the server can refuse
   * one that would land on top of another window's — which `updatedAt` cannot
   * do, being in whole seconds.
   */
  rev: number
}

export interface Todo {
  id: string
  projectId: string
  text: string
  done: boolean
  sortIndex: number
  createdAt: number
  doneAt: number | null
}

export interface AuthState {
  configured: boolean
  authenticated: boolean
  username?: string
  passkeysUsable: boolean
  /** Why the passkey button is disabled; the browser's own error is opaque. */
  passkeyReason?: string
}

export interface Passkey {
  id: string
  name: string
  createdAt: number
  lastUsedAt: number | null
}

export interface SettingsInfo {
  version: string
  commit: string
  built: string
  go: string
  uptime: number
  tmuxVersion: string
  tmuxSocket: string
  /**
   * The running tmux server was started with a different config from the one
   * this binary carries — the half of an upgrade nothing else can see.
   */
  tmuxConfigStale: boolean
  /** The running server predates the stamp, so the question has no answer. */
  tmuxConfigUnknown: boolean
  sessions: number
  attached: number
  viewers: number
  dataDir: string
  dbBytes: number
  addr: string
  url: string
  tlsMode: string
  /** Unix seconds when the served certificate expires; absent if unknown. */
  certExpiry?: number
  domain: string
  allowAll: boolean
  passkeysUsable: boolean
  passkeyReason?: string
  username: string
  /** Whether the first-run tour has been put away. */
  tourDone: boolean
  /** What this machine's host gave this panel; absent outside a fleet. */
  fleet?: FleetInfo
  /** Where a screenshot pasted into a terminal lands: "panel" | "session". */
  pasteDir: string
  /** What happens to its path: "type" | "buffer" | "both". */
  pasteThen: string
  /** Files in the panel's pasted directory are removed after this many days; 0 keeps them. */
  pasteKeepDays: number
  /** Days untouched before a project is archived; 0 is off. */
  archiveIdleDays: number
  /** Throwaway workspaces are disposed of after this many idle hours; 0 is off. */
  ephemeralIdleHours: number
  /** What the panel calls a day. Empty means the machine's own zone. */
  timezone?: string
  timezoneOffset?: number
  panelDay?: string
}

/** One sentence about one resource an instance was given, in both
 *  languages (internal/fleet/words.go). The page draws the words and never
 *  phrases a mode itself, so a mode the host learns is on screen the same day. */
export interface FleetLine {
  kind: string
  name: string
  mode: string
  en: string
  zh: string
}

export interface FleetInfo {
  instance: string
  preset: string
  lines: FleetLine[]
  /** Why the grants file could not be read; its sessions start without the
   *  host's layer until it can. Absent when it was read. */
  error?: string
}

/** Which agent an install request is about. The server accepts exactly these
 *  and refuses anything else; it is not a free-text field because it chooses a
 *  file in the user's home directory to edit. */
export type HookAgent = 'claude' | 'codex' | 'opencode' | 'kimi' | 'zcode' | 'agy' | 'pi' | 'omp'

export interface HookStatus {
  settingsPath: string
  scriptPath: string
  installed: boolean
  // Never null. The server sends [] for "nothing installed", which is every
  // fresh panel; this said `string[] | null` and the one reader guarded with
  // `?? []`, which is the symptom patched at the reader rather than the
  // contract fixed at the source.
  events: string[]
  snippet: string
  codexSnippet: string
  /** Where the Codex hooks go: ~/.codex/hooks.json, or under $CODEX_HOME. */
  codexPath: string
  /** Whether every Codex event has this panel's hook. Separate from
   *  `installed`, which is Claude's: the two agents are configured by different
   *  mechanisms and fail separately, so one flag would describe a machine where
   *  half of them are wired as if it were all of them. */
  codexInstalled: boolean
  codexEvents: string[]
  /** Whether Codex has recorded trusting those hooks (it runs a user hook only
   *  after `/hooks` trusts it): '' when nothing is installed. */
  codexTrust: '' | 'trusted' | 'partial' | 'untrusted'
  /** An older install's notify line is still in config.toml. */
  codexLegacyNotify: boolean
  /** Codex sessions running now, and how many of them a hook has reported for. */
  codexSessions: number
  codexReporting: number
  /** ~/.kimi-code/config.toml: whether every event has a [[hooks]] block of
   *  this panel's in it, which ones, and what would be appended. */
  kimiPath: string
  kimiInstalled: boolean
  kimiEvents: string[]
  kimiSnippet: string
  /** ~/.zcode/cli/config.json: whether every event has a group of this
   *  panel's in it, which ones, and what would be merged. */
  zcodePath: string
  zcodeInstalled: boolean
  zcodeEvents: string[]
  zcodeSnippet: string
  /** Which agents the reporting section offers, as the owner has set it. Not
   *  the same as which rows are drawn: an agent whose hooks are installed
   *  keeps its row whatever this says. */
  agentsShown: HookAgent[]
  /** The plugin file opencode auto-discovers. */
  opencodePath: string
  /** Whether the plugin in place is this build's, not merely that one exists. */
  opencodeInstalled: boolean
  /** ~/.gemini/config/hooks.json: whether every event has a handler of this
   *  panel's in its named hook, which ones, and what would be written. */
  agyPath: string
  agyInstalled: boolean
  agyEvents: string[]
  agySnippet: string
  piPath: string
  piInstalled: boolean
  ompPath: string
  ompInstalled: boolean
}

/** One coding-agent harness that supports the optional vibepanel-share skill/plugin. */
export type ShareSkillAgentId = 'claude' | 'codex' | 'agy' | 'dsh'

export interface ShareSkillAgent {
  id: ShareSkillAgentId
  name: string
  /** Directory or primary file written for this harness. */
  path: string
  /** 'plugin' for manifest-backed bundles (Claude Code, agy) or 'skill' for SKILL.md dirs. */
  kind: 'plugin' | 'skill'
  /** True only when every file on disk matches this build's embedded copy. */
  installed: boolean
  /** An older copy is on disk and can be updated. */
  stale: boolean
  /** Binary or home directory found on this machine. Advisory only. */
  detected: boolean
  /** Something the panel did not write is at `path`; install and remove refuse it. */
  foreign: boolean
  /** Set when the path could not be worked out (no home directory); `path` is then empty. */
  error?: string
}

export interface ShareSkillStatus {
  skillName: string
  content: string
  agents: ShareSkillAgent[]
}

/** A credential a program uses instead of the session cookie. */
export interface ApiToken {
  id: string
  /** The first characters of the token, kept so a row can be named. The rest is
   *  only ever readable in the response that created it. */
  prefix: string
  name: string
  createdAt: number
  lastUsedAt: number
  /** Where it was last used from; empty until used since this was recorded. */
  lastIp: string
  lastUserAgent: string
}

/** Messages between sessions, the owner and programs (docs/messages.md). */
export type MessageParty = 'session' | 'owner' | 'program'
export type MessageMode = 'inbox' | 'context' | 'file' | 'stream'
export type MessageStatus = 'queued' | 'delivered' | 'read' | 'refused' | 'rejected'

export interface Message {
  seq: number
  id: string
  createdAt: number
  fromKind: MessageParty
  fromId: string
  fromLabel: string
  fromProject: string
  toKind: MessageParty
  toId: string
  toLabel: string
  toProject: string
  replyTo: string
  mode: MessageMode
  /** Empty on a refused message: its words were never kept. */
  text: string
  fileName: string
  fileBytes: number
  status: MessageStatus
  /** Why it was refused, or where it went instead of where it was sent. */
  why: string
  statusAt: number
  /** When its recipient agent was told it was there; 0 while nobody has. */
  toldAt: number
  /** How: brief, notice, stop, typed, nudge, or read (unprompted). */
  toldHow: MessageToldHow | ''
  /** On one of an introduction's two messages: the session it introduces. */
  introOf: string
  /** The person's own line with the introduction. */
  introNote: string
  /** The file's path on the server; for its recipient and the owner. */
  file?: string
}

export type MessageToldHow = 'brief' | 'notice' | 'stop' | 'typed' | 'nudge' | 'wake' | 'read'

/**
 * Whether a session's agent is told of a message (internal/httpapi/hearing.go):
 * told, shared (a Codex on the shared daemon: its hooks speak as another
 * session), silent (hooks that would be answered, never heard from), never
 * (a program the panel cannot tell).
 */
export type MessageHears = 'told' | 'shared' | 'silent' | 'idle' | 'never'

/** inbox | context (typed into its prompt after a turn) | closed */
export type MessageAccept = 'inbox' | 'context' | 'closed'
export type MessageReach = 'project' | 'closed'

export interface MessageGraph {
  projects: { id: string; name: string; reach: MessageReach }[]
  sessions: {
    id: string
    title: string
    projectId: string
    state: string
    stateSource: string
    accept: MessageAccept
    unread: number
    hears: MessageHears
    /** claude, codex, agy, pi, omp, opencode, or '' for anything else. */
    agent: string
  }[]
  links: { a: string; b: string; createdAt: number }[]
  /** Two sessions the owner gave each other's contact: session ids. */
  intros: { a: string; b: string; createdAt: number }[]
  /** holder: a session id or 'owner'; blocked: 's:<id>' or 'p:<project>'. */
  blocks: { holder: string; blocked: string; by: string; createdAt: number }[]
  edges: {
    fromKind: MessageParty
    fromId: string
    fromLabel: string
    toKind: MessageParty
    toId: string
    delivered: number
    refused: number
    rejected: number
    queued: number
    last: number
  }[]
  unread: number
  since: number
}

/** What the socket says when a message moves. */
export interface MessageEvent {
  id: string
  fromKind: string
  fromLabel: string
  toKind: string
  status: string
  /** Only for a message to the owner. */
  text: string
}

/**
 * A session asking to type into another's terminal; the owner answers
 * (docs/messages.md, "Typing into another session"). The titles and the
 * text are agents' words: drawn through safeText and safeBody.
 */
export interface InputRequest {
  id: string
  from: string
  fromTitle: string
  fromProject: string
  to: string
  toTitle: string
  toProject: string
  text: string
  enter: boolean
  createdAt: number
  expiresAt: number
  status: 'pending' | 'done' | 'denied' | 'expired' | 'failed'
  why?: string
}

/** A pair the owner said yes to for a while: from types into to without asking. */
export interface InputGrant {
  from: string
  fromTitle: string
  to: string
  toTitle: string
  until: number
}

/** One way in: a signed-in browser, an API token, or the command line. */
export interface Device {
  id: string
  kind: 'browser' | 'api' | 'cli'
  /** A browser and system, or a token's name. */
  label: string
  /** What the program called itself: the raw user agent. */
  client: string
  ip: string
  /** password | passkey | setup | token, or '' when it was not recorded. */
  method: string
  prefix?: string
  createdAt: number
  lastSeenAt: number
  current: boolean
}

export interface AuditEntry {
  at: number
  event: string
  username: string
  ip: string
  detail: string
}

/**
 * Why sudo did not run the upgrade, from `POST /api/update` with 403.
 *
 * `wrongPassword` comes with `askedFor`, the account whose password sudo
 * wanted: root under rootpw or targetpw, otherwise the user. `needPassword`
 * answers an attempt with nothing typed. `notAllowed` and `needsTty` cannot be
 * fixed by typing anything: sudoers does not let this account run it, or only
 * lets it from a terminal. Nor is `cannotElevate`: the panel runs with
 * no_new_privs, and no sudoers rule gets past that.
 */
export type ElevateRefusal = 'wrongPassword' | 'needPassword' | 'notAllowed' | 'needsTty' | 'cannotElevate' | 'failed'

/**
 * Why `POST /api/update` did not start, with 409. `busy` means one is already
 * running and the answer carries it; `changed` means the newest release is no
 * longer the one the page showed when the button was pressed, so what was
 * confirmed is not what would be installed.
 */
export type UpdateRefusal = ElevateRefusal | 'busy' | 'changed'

/** Where the one apply in progress is. Mirrors updateJob in update.go. */
export type UpdateStage = 'downloading' | 'installing' | 'restarting' | 'installed' | 'failed'

/** Which step of a failed job failed; the page says a sentence for each. */
export type UpdateFailure = 'checksum' | 'verify' | 'network' | 'install' | 'restart' | 'installer'

/**
 * The apply in progress, or the last one, as both GETs report it.
 *
 * It lives on the server rather than in this tab: the download used to run on
 * the request, and a phone that put the tab to sleep cancelled it. A page
 * reloaded mid-update reads this and picks up where it was.
 */
export interface UpdateJob {
  stage: UpdateStage
  version: string
  startedAt: number
  endedAt?: number
  /** Bytes of the archive so far, and the total; -1 when the server did not say. */
  done: number
  total: number
  /**
   * The upgrade went through sudo and is running as the installer outside the
   * panel: there is no progress to draw and no version to name, only the
   * restart to wait for.
   */
  elevated?: boolean
  /** Where the old binary was moved to, once installed. */
  previous?: string
  restarting: boolean
  /** Why the panel is not restarting itself, when it is not. */
  restartWhy?: string
  error?: string
  reason?: UpdateFailure
}

/** What `GET /api/update` and `GET /api/update/status` answer. */
export interface UpdateStatus {
  current: string
  /** GOOS/GOARCH, for the sentence about a release that has no archive for it. */
  platform: string
  /** The automatic check: on unless somebody turned it off. */
  autoCheck: boolean
  /** A check is in flight right now. */
  checking: boolean
  /** When GitHub was last asked, unix seconds; absent when never. */
  checkedAt?: number
  /** The newest release's tag, absent when the repository has none or nothing has been asked yet. */
  version?: string
  /** Whether that tag is ahead of what is running -- against the running version, always. */
  newer: boolean
  url?: string
  notes?: string
  /** When the release was cut, RFC 3339. */
  publishedAt?: string
  /** Empty when the release has no archive for this platform. */
  asset?: string
  /**
   * Why GitHub could not be reached, and what kind of reason that was. An
   * air-gapped panel is a normal state, not a broken one, so this arrives
   * with 200 rather than as an error.
   */
  unreachable?: string
  unreachableKind?: 'offline' | 'timeout' | 'rateLimited' | 'http' | ''
  /**
   * Set when this panel cannot replace its own binary — a system install owns
   * it as root — and carries the command that can. Present means the update
   * button must not be offered: it would download and then fail.
   */
  byHand?: string
  /**
   * Whether the page may offer to ask for the credential rather than only
   * printing the command from `byHand`.
   *
   * Only that the helper program exists on the machine. Whether this account
   * may use it, and whether what was typed is right, are that program's
   * questions and it answers them a moment later.
   */
  elevate?: boolean
  /**
   * Whether sudo would run the upgrade with no password at all -- a NOPASSWD
   * rule, for everything or for the upgrade command alone. The page offers a
   * button instead of a field: sudo would not read what was typed.
   *
   * Answered by `sudo -k -n -l` for exactly the upgrade command, which reads
   * nothing and runs nothing. If sudo turns out to want one after all, the
   * apply answers `needPassword` and the page asks.
   */
  elevateNoPassword?: boolean
  /**
   * This process can never become root through sudo: it runs with
   * no_new_privs, which a unit installed before NoNewPrivileges was removed
   * still sets. `elevate` is false with it, and the shell command in `byHand`
   * is the way through -- its installer rewrites the unit.
   */
  cannotElevate?: boolean
  /**
   * The machine account whose password sudo will ask for. Not the panel
   * account: the field used to say "this account's password", which reads as
   * the one you are signed into the page with.
   */
  elevateAs?: string
  job?: UpdateJob
}

/**
 * What `POST /api/update` answers when it starts something: the job, and
 * `elevated` when the upgrade was handed to sudo rather than run here.
 */
export interface UpdateStarted {
  job?: UpdateJob
  elevated?: boolean
  restarting?: boolean
}

// ── read-only share links ──────────────────────────────────────────────────

/**
 * How much a share link is allowed to say. Mirrors store.ShareDetail.
 *
 * 'counts' is shapes and numbers and no text at all; 'names' adds session
 * titles and project names. Neither ever carries a path, a command line or a
 * real id — that is not a mode, it is the shape of the payload.
 */
export type ShareDetail = 'counts' | 'names'

/** A link as the settings page lists it. The token is never in here. */
export type ShareAccessMode = 'none' | 'shared' | 'custom'

export interface ShareLink {
  id: string
  /** The first characters, kept so a row can be named on the way to revoking
   *  it. The rest is only ever readable in the response that created it. */
  prefix: string
  name: string
  detail: string
  /** Unix seconds, or 0 for a link that does not expire. */
  expiresAt: number
  createdAt: number
  lastUsedAt: number
  /** '', 'project' or 'session'. The real id it points at is never sent. */
  scope: string
  /** What the scoped project or session is called, resolved on every listing
   *  rather than stored: it can be renamed, and it can be deleted. */
  scopeName: string
  /** The owner's own label for the screen: which room, which audience. Shown
   *  to viewers under both detail modes — it is the owner's sentence to them,
   *  not one of the panel's own words. */
  remark: string
  /** What the link draws is fixed: its page, pin, parameters and trials are
   *  refused by the server until it is unlocked. A guard, not a hint. */
  locked: boolean
  /** How many screens had this open a moment ago, counted from their polls.
   *  Not stored: it is true for about two seconds and must be 0 again after a
   *  restart. */
  viewers: number
  /** Visitors may run this page's declared visitor actions through it.
   *  Off by default; see docs/page-backend.md §6. */
  interactive: boolean
  /** The address can be shown again. False for a link made before tokens were
   *  kept encrypted; such a link can only be given a new address. */
  copyable: boolean
  /** Visitor actions run through this link since the panel's local midnight. */
  actionsToday: number
  /** Password protection mode for this link: 'none', 'shared' or 'custom'. */
  accessMode: ShareAccessMode
  /** True when a custom-password link has a sealed copy the owner can view. */
  passwordViewable: boolean
  /** Distinct visitor IPs recorded for this link. */
  uniqueIps: number
  /** Total page visits recorded for this link. */
  visitCount: number
  /** Total failed password unlock attempts recorded for this link. */
  unlockFailCount: number
  /** Most recently seen visitor IP, or '' if never accessed. */
  lastAccessIp: string
  /** The largest live viewer's screen, or 0 when nothing is looking. What the
   *  owner is composing for when they cannot see it. */
  viewportWidth: number
  viewportHeight: number
  /** The share page this link draws. */
  pageId: string
  /** Holds the link on one version of its page; 0 follows the published one.
   *  With `pinUntil` in the future it is a trial, which ends by itself. */
  pinVersion: number
  pinUntil: number
  /** The owner's values for the page's parameters, as stored. */
  params: Record<string, ShareParamValue>
}

// ── share pages ────────────────────────────────────────────────────────────
//
// HTML the owner wrote, drawn on a share link through the SDK. The page itself
// reads a different, published contract (internal/pages/sdk/vibepanel.d.ts);
// these are the settings page's view of pages, and pinned against the server
// by TestTypeScriptRowsMatchWhatIsSent like everything else here.

export type ShareParamValue = string | number | boolean

export interface SharePage {
  id: string
  name: string
  /** The directory the draft lives in, on the panel's machine. */
  sourceDir: string
  /** 0 for a page never published, which no handed-out link may draw. */
  publishedVersion: number
  createdAt: number
  updatedAt: number
}

// Written out rather than `extends SharePage`: the test that holds this file to
// the server reads one interface body at a time, and a field that arrives by
// inheritance is a field it cannot see.
export interface SharePageRow {
  id: string
  name: string
  sourceDir: string
  publishedVersion: number
  createdAt: number
  updatedAt: number
  /** How many handed-out links draw it. */
  links: number
  sourceExists: boolean
}

export interface SharePageVersion {
  version: number
  manifest: SharePageManifest
  note: string
  bytes: number
  files: number
  commitSha: string
  dirty: boolean
  /** Frozen for a trial on one screen and not kept yet. */
  candidate: boolean
  createdAt: number
}

export interface SharePageDetail {
  page: SharePage
  sourceExists: boolean
  versions: SharePageVersion[]
  links: ShareLink[]
  capabilities: SharePageCapabilities
}

/** What the published version of a page declares beyond drawing a snapshot. */
export interface SharePageCapabilities {
  data: boolean
  admin: boolean
  sources: boolean
  server: boolean
  actions: boolean
  /** At least one action a visitor may run. */
  visitorActions: boolean
}

export interface SharePageManifest {
  sdk: number
  name: string
  sections: string[]
  spend?: { days?: number; months?: boolean; heatmap?: boolean; split?: string[] }
  repo?: { days?: number; prs?: boolean }
  flow?: { by?: string; days?: number }
  params?: SharePageParam[]
  scriptHosts?: string[]
  viewports?: string[]
  data?: Record<string, SharePageDataSpec>
  admin?: { entry: string }
  sources?: SharePageSourceSpec[]
  server?: { entry: string; every?: string }
  actions?: Record<string, SharePageActionSpec>
}

export type SharePageDataType =
  | 'text'
  | 'number'
  | 'bool'
  | 'enum'
  | 'color'
  | 'list'
  | 'object'
  | 'json'
  | 'counter'
  | 'log'

/** One declared key of a page's data. docs/page-backend.md §2. */
export interface SharePageDataSpec {
  type: SharePageDataType
  label?: string
  min?: number
  max?: number
  values?: string[]
  maxBytes?: number
  item?: SharePageDataSpec
  fields?: Record<string, SharePageDataSpec>
  default?: unknown
  visibility?: 'public' | 'admin'
}

export interface SharePageSourceSpec {
  key: string
  url: string
  every: string
  headers?: Record<string, string>
  maxBytes?: number
  timeout?: string
  parse?: 'json' | 'text'
}

export interface SharePageActionSpec {
  who: 'visitor' | 'admin' | 'both'
  effect: { increment: string } | { append: string } | { set: string } | 'server'
  input?: Record<string, SharePageDataSpec>
  rate?: string
  label?: string
  /** Data keys a "server" effect may set from a visitor action. */
  writes?: string[]
}

export type SharePageDataNamespace = 'live' | 'draft'

/** A page's data as settings reads it: both visibilities. */
export interface SharePageData {
  schema: Record<string, SharePageDataSpec>
  values: Record<string, unknown>
  updatedAt: Record<string, number>
  bytes: number
  limit: number
}

/** One declared source and how its last fetch went. */
export interface SharePageSource {
  key: string
  url: string
  host: string
  approved: boolean
  every: string
  ok: boolean
  fetchedAt: number
  status: number
  error: string
  secrets: { name: string; set: boolean }[]
}

export interface SharePageSecret {
  name: string
  setAt: number
}

export interface SharePageServerLogLine {
  at: number
  level: 'info' | 'warn' | 'error'
  text: string
}

/** Panel-wide sharing settings. */
export interface SharingSettings {
  visitorWrites: boolean
  /** Optional dedicated origin (scheme://host[:port]) for handed-out share links; '' uses the panel's own address. */
  shareOrigin: string
  /** Whether a panel-wide shared password is configured (new links use it by default). */
  sharedPasswordSet: boolean
  /** Whether the shared password has a sealed copy the signed-in owner can view/copy. */
  sharedPasswordViewable: boolean
  /** Number of handed-out links currently public (accessMode === 'none'). */
  publicLinkCount: number
  /** True when recent share visits arrived exclusively from 127.0.0.1 / ::1. */
  loopbackOnlyWarning: boolean
}

export interface ShareAccessIP {
  ip: string
  firstSeenAt: number
  lastSeenAt: number
  visitCount: number
  unlockOkCount: number
  unlockFailCount: number
  lastUa: string
  lastEvent: string
}

export interface ShareAccessEvent {
  id: number
  at: number
  ip: string
  event: string
  ua: string
  detail: string
}

export interface ShareAccessStats {
  linkId: string
  uniqueIps: number
  totalVisits: number
  totalUnlockOk: number
  totalUnlockFail: number
  loopbackOnly: boolean
  ips: ShareAccessIP[]
  events: ShareAccessEvent[]
}

/** Whether automatic HTTPS provisioning is available for a candidate share origin. */
export interface ShareOriginProvisionInfo {
  mode: string
  canProvision: boolean
  reason: string
  nginxListen: string
  snippet: string
}

/** Live DNS, reverse-proxy and HTTPS diagnostic report for a candidate share origin. */
export interface ShareOriginCheck {
  origin: string
  hostname: string
  ready: boolean
  /** 'ready' | 'needs_dns' | 'not_public' | 'needs_https' | 'needs_proxy' | 'host_mismatch' | 'unreachable' */
  status: string
  dnsOk: boolean
  dnsIps: string[]
  hostIps: string[]
  dnsMatchesHost: boolean
  dnsError: string
  reachable: boolean
  hostForwarded: boolean
  seenHost: string
  reachError: string
  tlsRequired: boolean
  tlsOk: boolean
  tlsIssuer: string
  tlsNotAfter: number
  tlsError: string
  httpPortOpen: boolean
  provision: ShareOriginProvisionInfo
}

/** Result of one-click HTTPS provisioning for a dedicated share origin. */
export interface ShareOriginProvisionResult {
  origin: string
  mode: string
  /** The setting after the attempt: equal to `origin` only when the check passed and it was saved. */
  shareOrigin: string
  check: ShareOriginCheck
}

export interface SharePageParam {
  key: string
  type: 'text' | 'color' | 'number' | 'enum' | 'bool'
  label?: string
  min?: number
  max?: number
  values?: string[]
  default?: ShareParamValue
}

export interface SharePageViewport {
  name: string
  width: number
  height: number
}

export interface SharePageTemplate {
  id: string
  sections: string[]
}

/** Where new pages go, and why there. Unset, nothing is stored and pages go
 *  under the data directory; a directory that stops working falls back, and
 *  `problem` says which rung was skipped. */
export interface SharePagesRoot {
  dir: string
  /** What the owner chose, '' for the default. */
  setting: string
  source: 'setting' | 'default' | 'fallback'
  problem: string
}

/** One disk in the monitor's list. */
export interface SystemDisk extends DiskInfo {
  /** Bytes per second; null before two readings, or with no block device. */
  readRate: number | null
  writeRate: number | null
  /** The panel's places on it: 'data', 'temp', 'pasted', 'pages'. */
  roles: string[]
  /** How many project directories are on it. */
  projects: number
}

/** A disk, as sysmon.Filesystem sends it. */
export interface DiskInfo {
  /** Mount point; the path itself where there is no mount table. */
  mount: string
  device: string
  fsType: string
  total: number
  free: number
}

/** Where one movable kind of thing goes (internal/httpapi/storage.go). */
export interface StorageRoot {
  kind: 'temp' | 'pasted'
  dir: string
  setting: string
  default: string
  source: 'setting' | 'default'
  problem: string
  fs: DiskInfo | null
}

/** GET /api/settings/storage: every place the panel writes. */
export interface StorageView {
  data: { dir: string; fs: DiskInfo | null }
  temp: StorageRoot
  pasted: StorageRoot
  pages: SharePagesRoot & { fs: DiskInfo | null }
}

export interface SharePageCatalogue {
  templates: SharePageTemplate[]
  sections: string[]
  viewports: SharePageViewport[]
  fixtures: string[]
  scriptHosts: string[]
  /** Where a new page's directory goes when none is given. */
  pagesRoot: string
  pagesRootInfo: SharePagesRoot
  sdk: number
  maxFiles: number
  maxBytes: number
}

export interface SharePageFile {
  path: string
  contentType: string
  size: number
  sha256: string
}

export interface SharePageIgnored {
  path: string
  reason: string
}

export interface SharePageProblem {
  file: string
  line: number
  severity: 'error' | 'warning'
  code: string
  message: string
  fix: string
}

export interface SharePageChanges {
  /** The published version these are against, 0 for none. */
  against: number
  added: string[]
  removed: string[]
  modified: string[]
  manifest: boolean
}

export interface SharePageDraft {
  fingerprint: string
  /** False when the directory cannot be read as a page at all; `error` says why. */
  ok: boolean
  error: string
  manifest: SharePageManifest | null
  files: SharePageFile[]
  ignored: SharePageIgnored[]
  problems: SharePageProblem[]
  bytes: number
  changes: SharePageChanges
  sdkCurrent: boolean
  commit: string
  dirty: boolean
}

/**
 * The machine, with the path taken out.
 *
 * Not SystemSample: that carries `diskPath`, which is the panel's data
 * directory and so names a user account and a filesystem layout. The server
 * restates the fields deliberately so each one is a decision somebody made.
 */
export interface ShareMachine {
  cpuReadable: boolean
  cpuPercent: number | null
  cores: number
  load1: number
  load5: number
  load15: number
  memTotal: number
  memAvailable: number
  swapTotal: number
  swapFree: number
  diskTotal: number
  diskFree: number
  netReadable: boolean
  netRxRate: number | null
  netTxRate: number | null
  netRxBytes: number
  netTxBytes: number
  uptime: number
}

export interface ShareCounts {
  projects: number
  sessions: number
  waiting: number
  working: number
  done: number
  exited: number
  crashed: number
  /** How many sessions reached "done" since the server's local midnight. What
   *  came out today, as opposed to what is finished. */
  doneToday: number
  /** When the session that has waited longest entered that state, or 0.
   *  Sent as a count rather than derived from the rows, because a page that
   *  is one number carries no rows to derive it from. */
  longestWaitAt: number
}

export interface ShareProject {
  /** Pseudonymous and stable for the life of one link; not the panel's id. */
  id: string
  /** Empty under 'counts'. A page numbers the groups instead. */
  name: string
  waiting: number
  working: number
  done: number
  total: number
}

export interface ShareSession {
  id: string
  projectId: string
  /** Empty under 'counts'. */
  name: string
  state: SessionState
  /** 'agent' | 'shell' | 'other' — a summary of the pane's foreground process,
   *  never the command line. Widened to string because the server owns the set
   *  and an unknown value has to render as something rather than crash. */
  kind: string
  stateChangedAt: number
  exited: boolean
  exitStatus: number
  /** A usage reading was found. A session whose pane has gone is absent from
   *  the sampler rather than zero, and zero is a real reading. */
  measured: boolean
  cpuPercent: number
  rss: number
  procs: number
}

/** How many transitions of each kind happened in a span. */
export interface ShareFlowTotals {
  started: number
  waited: number
  finished: number
  /** The dwell of every wait that *ended* in the span, and how many ended. Two
   *  numbers rather than an average, so an empty span is empty rather than a
   *  zero-second wait. */
  waitSeconds: number
  waitEnded: number
}

/** One interval of the flow series. Carries no id of any kind.
 *
 *  Written out flat rather than `extends ShareFlowTotals`, because the Go side
 *  embeds the totals struct and the wire test compares the *flattened* keys
 *  against one interface block. An `extends` here declares the same shape and
 *  is invisible to the thing that checks the two have not drifted. */
export interface ShareFlowBucket {
  at: number
  started: number
  waited: number
  finished: number
  waitSeconds: number
  waitEnded: number
}

/** The session-event log, bucketed. Transitions, never a census — see the Go
 *  side for why a flow log cannot honestly draw a queue depth. */
export interface ShareFlow {
  /** Bucket width in seconds, so the axis can be labelled rather than guessed
   *  from the gaps. */
  every: number
  since: number
  windowDays: number
  today: ShareFlowTotals
  window: ShareFlowTotals
  buckets: ShareFlowBucket[]
}

/** One thing that happened. Exactly the fields a session row already carries,
 *  in the order they happened — no new fact reaches the wire because a page
 *  asked for a feed. */
export interface ShareFeedEntry {
  at: number
  sessionId: string
  projectId: string
  /** Empty under 'counts', and also empty for a session that has since been
   *  deleted: the log outlives the row on purpose. */
  name: string
  from: SessionState
  to: SessionState
  forSeconds: number
}

export interface ShareFeed {
  entries: ShareFeedEntry[]
}

/** Production, counted. Added and removed are two numbers and never a net one:
 *  +1200/−800 is a different day from +400/−0. */
export interface ShareRepoTotals {
  commits: number
  added: number
  removed: number
  files: number
}

/** One local day of it, labelled '2026-08-27' on the server's clock.
 *
 *  Flat rather than `extends`, for the reason ShareFlowBucket gives. */
export interface ShareRepoDay {
  label: string
  commits: number
  added: number
  removed: number
  files: number
}

/** One project's production, renamed for this link. */
export interface ShareRepoProject {
  id: string
  name: string
  /** False for a project directory that is not a working tree. Sent rather
   *  than omitted so the widget can say so — it has to look deliberate. */
  repo: boolean
  today: ShareRepoTotals
  window: ShareRepoTotals
  /** Counts only. A branch *name* is a feature name and often a ticket or a
   *  customer, so it is refused at both detail settings. */
  ahead: number
  behind: number
  dirty: number
}

/** A repository's pull requests, as counts. No title, number, author, branch
 *  or URL: a count says how much is in flight, a title says what somebody is
 *  building for whom. */
export interface ShareRepoPRs {
  /** False until the first fetch has finished, or with no token in the
   *  panel's environment. Different from "nothing is open". */
  readable: boolean
  /** How old the answer is. On screen, because there is no poller behind it. */
  ageSeconds: number
  open: number
  draft: number
  green: number
  red: number
  pending: number
  approved: number
  changesRequested: number
  mergedToday: number
  /** The merge count is a floor: every recent merge examined was today. */
  mergedPartial: boolean
}

/** What the working trees say. No path, filename, branch name, commit subject,
 *  sha or author — `git log --shortstat` is what produces it, and that is the
 *  disclosure decision rather than a parsing convenience. */
export interface ShareRepo {
  readable: boolean
  ageSeconds: number
  repos: number
  projects: number
  windowDays: number
  today: ShareRepoTotals
  window: ShareRepoTotals
  days: ShareRepoDay[]
  byProject: ShareRepoProject[]
  prs: ShareRepoPRs | null
}

/** One reading of the machine and the running token total. */
export interface ShareTrendPoint {
  at: number
  /** Whole-machine percent, or null where /proc could not be read. Null rather
   *  than 0, because 0 is a real and very different reading. */
  cpu: number | null
  /** Fractions in use, 0..1. */
  memory: number
  load: number
  /** Bytes per second, or null where /proc could not be read -- cpu's
   *  convention above. */
  netRx: number | null
  netTx: number | null
  /** The running total for the server's local day, within this link's scope.
   *  A rate is drawn from the differences; the total is what survives a
   *  dropped sample. */
  tokens: number
}

/**
 * The last few minutes, for the widgets that draw a line rather than a number.
 *
 * A wall of still numbers cannot be told from a wall that has frozen, and a
 * line that moves is the cheapest honest proof the screen is alive.
 */
export interface ShareTrend {
  /** The sampling interval in seconds, so the axis means something without
   *  being guessed from the gaps. */
  every: number
  /** Oldest first. Short after a restart: the ring is in memory on purpose. */
  points: ShareTrendPoint[]
}

// ── token spend on a share page ─────────────────────────────────────────────────

/** Tokens, never money: prices differ per model, per tier and over time. */
export interface ShareSpendTotals {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  requests: number
  total: number
}

/** One labelled column: `label` is "2026-08-23" or "2026-08", never formatted
 *  text — the browser knows the reader's language and the server does not. */
export interface ShareSpendBucket {
  label: string
  total: number
  requests: number
  /** The four columns behind `total`, so a bar can be stacked. The same tokens
   *  the totals already disclose, cut the same way: a day that is nine tenths
   *  cache reads and one that is nine tenths output are the same number and
   *  different afternoons. */
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** One bar of a by-tool or by-project breakdown. `id` is empty for the row that
 *  collects work done outside every project. */
export interface ShareSpendGroup {
  id: string
  name: string
  total: number
  requests: number
}

export interface ShareSpend {
  /** False until a pass over the transcripts has finished. Different from
   *  "nothing was spent", and a zero rendered for the first is the failure this
   *  flag exists to prevent. */
  readable: boolean
  scannedAt: number
  /** How far into the server's local day it is, so a rate can be "so far
   *  today". The browser does not know the server's timezone. */
  hoursToday: number
  /** The server's local day. The buckets are local days, so a phone in another
   *  timezone must not decide for itself which square is today. */
  date: string
  windowDays: number
  /** Whether every total here includes cache reads: the panel owner's setting. */
  countsCacheReads: boolean
  today: ShareSpendTotals
  /** What makes `today` and `month` mean anything: a total says what, a
   *  comparison says whether that is a lot. */
  yesterday: ShareSpendTotals
  month: ShareSpendTotals
  lastMonth: ShareSpendTotals
  window: ShareSpendTotals
  /** Every token this panel has recorded within this scope. The only figure
   *  here that only ever goes up, which is what an odometer needs. */
  allTime: ShareSpendTotals
  /** Empty unless the page asks for them. */
  days: ShareSpendBucket[]
  months: ShareSpendBucket[]
  heatmap: ShareSpendBucket[]
  tools: ShareSpendGroup[]
  models: ShareSpendGroup[]
  projects: ShareSpendGroup[]
}

/**
 * How much of each project's checklist is finished.
 *
 * Counts, and only counts. A todo line says what somebody is about to do about
 * a customer, a bug or a deadline; neither detail mode offers it.
 */
export interface ShareTodos {
  open: number
  done: number
  closedToday: number
  projects: ShareTodosProject[]
}

export interface ShareTodosProject {
  id: string
  name: string
  open: number
  done: number
  closedToday: number
}

/**
 * One variable a launch profile sets.
 *
 * `value` is always empty for a secret, whatever is stored — the server never
 * sends one back, so the settings page, a screenshot of it and an unlocked
 * phone disclose the name and nothing else. `hasValue` is the only thing this
 * side can learn about a secret, and sending a secret back with an empty
 * `value` means "keep the one that is already there".
 */
export interface LaunchEnvVar {
  name: string
  value: string
  secret: boolean
  hasValue: boolean
}

/**
 * A named way to start a session: an argv, and the environment to start it in.
 *
 * `builtin` profiles are Go constants rather than rows, so their names live in
 * the dictionary in both languages and a release can correct one. They cannot
 * be edited or removed; the settings page duplicates them into a row instead.
 * Their variables carry names and no values, which is what makes duplicating
 * one a form with the right variable names already spelled correctly — an
 * empty value is not passed to the process at all.
 */
export interface LaunchProfile {
  id: string
  name: string
  builtin: boolean
  /**
   * A built-in that has been edited. The row is what you see, the catalogue
   * entry is what it came from, and one action puts the original back --
   * saying so is what keeps an override from being the silent drift that
   * editing a built-in was refused over.
   */
  overridden?: boolean
  command: string[]
  env: LaunchEnvVar[]
  /** Start under this Claude account instead of ~/.claude. Empty for none. */
  claudeAccountId: string
  createdAt: number
  updatedAt: number
}

/**
 * A Claude Code login the panel keeps beside ~/.claude.
 *
 * Its directory links everything that is a habit -- settings and hooks,
 * CLAUDE.md, skills, conversations -- back to ~/.claude and keeps the login
 * and .claude.json to itself. internal/claudeaccount says what and why.
 */
export interface ClaudeAccount {
  id: string
  name: string
  /** Conversations, prompt history and memory kept apart. Fixed at creation. */
  isolated: boolean
  /** `CLAUDE_CONFIG_DIR=<dir> claude` uses it from any terminal. */
  dir: string
  /** Names of the launch profiles that start with it. */
  profiles: string[]
  /** Sessions under it whose tmux session exists. */
  running: number
  createdAt: number
  updatedAt: number
}

/** One shared entry in an account directory, as the last launch left it. */
export interface ClaudeAccountLink {
  name: string
  /**
   * linked: shared with ~/.claude. private: an isolated account's own.
   * blocked: something else is there and was left alone.
   */
  state: 'linked' | 'private' | 'blocked'
}

/** What `claude auth status` says, and how the directory looks. */
export interface ClaudeAccountStatus {
  status: {
    loggedIn: boolean
    authMethod: string
    email?: string
    orgName?: string
    subscriptionType?: string
    configDirectory?: string
  } | null
  /** Why Claude Code could not be asked, when it could not. */
  error?: string
  links: ClaudeAccountLink[]
}

/** One outbound notification destination. */
export interface Webhook {
  id: string
  name: string
  method: string
  url: string
  headers?: Record<string, string>
  body?: string
  /** Which transitions fire it. Empty means waiting only. */
  states?: string[]
  enabled: boolean
}

/** What a test send answers with. */
export interface WebhookTest {
  ok: boolean
  /** What the destination replied, bounded. */
  said: string
  error?: string
}

/** One path the working tree has something to say about. */
export interface GitChange {
  path: string
  /** staged, unstaged, untracked or conflict. */
  kind: string
  /** Where the file came from, empty when it did not move. */
  renamed: string
}

/**
 * One working tree, right now.
 *
 * `repo` false is an ordinary answer: plenty of project directories are not
 * repositories, and the tab says so in a line rather than showing an error.
 */
export interface GitStatus {
  repo: boolean
  branch: string
  detached: boolean
  head: string
  upstream: string
  ahead: number
  behind: number
  staged: number
  unstaged: number
  untracked: number
  conflicted: number
  changes: GitChange[]
  /** The list above is a prefix; the counts are still exact. */
  changesTruncated: boolean
}

export interface GitCommit {
  sha: string
  subject: string
  author: string
  /** Unix seconds. */
  when: number
}

/** Where origin points, once it has been recognised. */
export interface GitRemote {
  url: string
  host: string
  owner: string
  name: string
}

/**
 * A session sitting on a different commit than the project root.
 *
 * Only those are listed. Six agents in one directory are six identical rows;
 * six agents in six worktrees are the thing the tab exists for.
 */
export interface GitSession {
  sessionId: string
  branch: string
  detached: boolean
  head: string
  ahead: number
  behind: number
  staged: number
  unstaged: number
  untracked: number
  conflicted: number
}

/** Everything the local half of the git tab knows. Nothing here is a request
 *  to another machine. */
export interface GitInfo {
  status: GitStatus
  commits: GitCommit[]
  remote: GitRemote | null
  /** The remote is one the network half could query. */
  github: boolean
  /** The panel was started with a token, so the button can do something. */
  tokenSet: boolean
  sessions: GitSession[]
  sessionsTruncated: boolean
}

/** One open pull request, reduced to what a person watching agents needs. */
export interface GitPR {
  number: number
  title: string
  /** The head branch, which is what joins this to a session's branch. */
  branch: string
  base: string
  draft: boolean
  author: string
  url: string
  updatedAt: number
  /** approved, changes_requested, review_required, or empty. */
  review: string
  /** success, failure, pending, error, expected, or empty. */
  checks: string
}

/** One press of the button that asks GitHub. */
export interface GitHubResult {
  total: number
  prs: GitPR[]
  /** When this answer was fetched. There is no poller behind it, so the age
   *  is part of the answer. */
  checkedAt: number
}

/**
 * One setting the panel offers to change in Claude Code's own settings.json.
 *
 * `what` and `whatZh` arrive from the server rather than being looked up in
 * i18n.ts. They live beside the keys they describe in internal/hooks, for the
 * reason recorded there: a description that drifts from the key it names is a
 * summary reporting something other than what was written, and this list is
 * the whole of what somebody agrees to.
 */
export interface TuneRow {
  key: string
  what: string
  whatZh: string
  have: unknown
  want: unknown
  same: boolean
}

export interface TuneStatus {
  path: string
  exists: boolean
  changes: number
  rows: TuneRow[]
}

export interface RestartResult {
  ok: boolean
  supervisor?: string
  reason?: string
}

/** The service's environment file, as the settings page edits it. */
export interface EnvSettings {
  path: string
  /** The editable keys, in the order to draw them. From the server so the page
   *  and the PUT cannot disagree about what is accepted. */
  keys: string[]
  values: Record<string, string>
  /** What this process is running with, which is not the same as the file. */
  live: Record<string, string>
  /** Reported, never editable: red line 1. */
  socket: string
  /** Which write-only settings have a value. Never the value itself. */
  secrets?: string[]
  secretSet?: Record<string, boolean>
}

// ─── chat ──────────────────────────────────────────────────────────────────

/** One adapter this build has, and the form it needs. */
export interface ChatFactory {
  kind: string
  label: string
  fields: ChatField[]
  /** Signs in by scanning a QR code rather than by a token. */
  login: boolean
  /** The IM calls the panel back, so it needs the panel's URL. */
  webhook: boolean
}

export interface ChatField {
  name: string
  label: string
  secret: boolean
  hint?: string
  /** The same hint in Chinese; the page picks by its language. */
  hintZh?: string
}

export interface ChatHealth {
  kind: string
  running: boolean
  lastOk: number
  lastError: string
  lastErrorAt: number
  lastInbound: number
  received: number
  sent: number
  failed: number
  /** Requests waiting, now, on people this IM cannot speak to until they
   *  say something (微信's context token), and who those people are. */
  needsHello: number
  waitingOn: string[] | null
}

export interface ChatChannel {
  kind: string
  enabled: boolean
  configured: boolean
  /** Non-secret values only. */
  values: Record<string, string>
  /** Which secret fields hold something. Never the value. */
  secretSet: Record<string, boolean>
  health: ChatHealth
  webhookUrl?: string
  updatedAt: number
}

export type ChatPeerStatus = 'pending' | 'paired' | 'blocked'
export type ChatPeerMode = 'normal' | 'advanced'

export interface ChatPeer {
  channel: string
  peerId: string
  display: string
  status: ChatPeerStatus
  pairingCode: string
  mode: ChatPeerMode
  focusSession: string
  createdAt: number
  lastSeenAt: number
}

export interface ChatMatch {
  projects: string[] | null
  sessions: string[] | null
  tools: string[] | null
  states: string[] | null
  kinds: string[] | null
}

export type ChatShot = 'auto' | 'always' | 'never'

export interface ChatRule {
  id: string
  name: string
  enabled: boolean
  match: ChatMatch
  /** "channel:peer" entries, or "*" for everyone paired. Empty silences. */
  to: string[] | null
  screenshot: ChatShot | ''
  coalesceSeconds: number
  quietHours: string
  body: boolean
}

export interface ChatRoutes {
  rules: ChatRule[]
  default: ChatRule
}

export interface ChatToolProfile {
  approve: string[] | null
  deny: string[] | null
  interrupt: string[] | null
  submit: string[] | null
}

export interface ChatAssistantConfig {
  enabled: boolean
  harness: 'claude' | 'codex'
  model: string
  profileId: string
  maxTurns: number
  budgetUsd: number
  timeoutSeconds: number
}

export interface ChatSessionRow {
  id: string
  handle: number
  title: string
  project: string
  state: SessionState
  tool: string
}

/** Everything the Chat page shows: GET /api/chat. */
export interface ChatSettings {
  available: boolean
  factories: ChatFactory[]
  channels: ChatChannel[]
  peers: ChatPeer[]
  routes: ChatRoutes
  tools: Record<string, ChatToolProfile>
  assistant: ChatAssistantConfig
  assistantAvailable: boolean
  lang: 'zh' | 'en'
  dropped: number
  sessions: ChatSessionRow[]
  projects: Project[]
  spendToday: number
  callsToday: number
  /** When the owner accepted that chat sends session content to outside
   *  services; 0 until then. */
  consentAt: number
  alerts: ChatAlerts
  monitorAvailable: boolean
}

export interface ChatAlerts {
  enabled: boolean
  cpuPercent: number
  cpuMinutes: number
  memPercent: number
  diskPercent: number
  /** "*" or "channel:peer", as in the routing rules. */
  to: string[] | null
}

export interface ChatLogin {
  id: string
  qrUrl: string
  status: 'waiting' | 'scanned' | 'needCode' | 'done' | 'expired' | 'failed'
  error?: string
}

export interface ChatTestResult {
  sent: number
  error?: string
}

export interface ChatRoutePreview {
  /** The same decision for a permission request from this session. */
  request: ChatRoutePreview['decision']
  requestPeers: string[] | null
  decision: {
    send: boolean
    to: string[] | null
    screenshot: string
    /** Nanoseconds, as Go marshals a Duration. */
    coalesce: number
    hold: boolean
    body: boolean
    rule: string
  }
  change: { sessionId: string; projectId: string; tool: string; state: string; kind: string }
  /** Who would be told, as "channel:peer", after pairing and mutes. */
  peers: string[]
}

// ─── plugins (docs/plugins.md) ───────────────────────────────────────────
//
// Pinned field by field against the Go structs by TestTypeScriptRowsMatchWhatIsSent,
// like every row above: an interface here that declares a field the server
// stopped sending type-checks and is `undefined` at runtime.

/** A string in both languages a plugin hands the panel to draw. */
export interface PluginText {
  en: string
  'zh-CN'?: string
}

export type PluginRung = 'theme' | 'panel' | 'service' | 'process' | 'unsandboxed'

export interface PluginRungs {
  theme: boolean
  panel: boolean
  service: boolean
  process: boolean
  unsandboxed: boolean
}

/** One template `New plugin` offers, with the rungs it climbs (GET /api/settings/plugin-templates). */
export interface PluginTemplate {
  id: string
  rungs: PluginRungs
}

/** What POST /api/settings/plugin-new answers: the plugin, in dev mode, and the project at its directory. */
export interface NewPluginResult {
  plugin: PluginDetail
  projectId: string
  dir: string
}

export interface PluginThemeRow {
  plugin: string
  /** The data-theme value: ext-<id>. */
  attr: string
  name: PluginText
  scheme: string
}

export interface PluginSecretRow {
  name: string
  set: boolean
}

/** A plugin as the list shows it. */
export interface PluginRow {
  id: string
  enabled: boolean
  /** The version that runs; 0 is one that has not been through the install screen. */
  installedVersion: number
  sourceDir: string
  dev: boolean
  createdAt: number
  updatedAt: number
  name: PluginText
  version: string
  description?: PluginText
  author?: string
  rungs: PluginRungs
  /** The owner's decision, and what the manifest asks for. */
  granted: string[]
  wanted: string[]
  secrets: PluginSecretRow[]
  latestVersion: number
  /** Sentences for the card, in both languages; empty is nothing to say. */
  problems: PluginText[]
  theme?: PluginThemeRow
  /** Where the plugin's frames mount, from the manifest that runs. */
  panels: PluginPanelSpec[]
}

export interface PluginVersion {
  version: number
  manifest: unknown
  note: string
  bytes: number
  files: number
  hash: string
  createdAt: number
}

/** One line of the install screen. internal/plugins/describe.go. */
export interface PluginLine {
  kind: 'what' | 'rung' | 'cap' | 'host' | 'runs' | 'keeps' | 'danger'
  tone: 'plain' | 'amber' | 'red' | 'enforced'
  text: PluginText
  code?: string
  granted?: boolean
  checkable?: boolean
}

export interface PluginScreen {
  lines: PluginLine[]
  confirm: 'install' | 'grant' | 'run'
  refused?: PluginLine
}

export interface PluginFieldSpec {
  key: string
  type: 'text' | 'number' | 'bool' | 'enum' | 'color' | 'list' | 'secret'
  label: PluginText
  hint?: PluginText
  default?: unknown
  min?: number
  max?: number
  values?: string[]
}

export interface PluginSettings {
  fields: PluginFieldSpec[]
  values: Record<string, unknown>
}

export interface PluginPanelSpec {
  slot: string
  entry: string
  title: PluginText
  icon?: string
  group?: string
  path?: string
}

export interface PluginManifest {
  plugin: number
  id: string
  name: PluginText
  version: string
  panel?: string
  description?: PluginText
  author?: string
  homepage?: string
  theme?: { file: string; name: PluginText; scheme?: string }
  panels?: PluginPanelSpec[]
  capabilities?: string[]
  settings?: { group?: string; fields: PluginFieldSpec[] }
  data?: Record<string, unknown>
  sources?: unknown[]
  server?: { entry: string; every?: string; on?: string[]; routes?: Record<string, string> }
  inbound?: { path: string; secret: string }
  process?: { command: string[]; restart?: string; capabilities?: string[]; env?: string[]; hosts?: string[] }
  unsandboxed?: { entry: string; tested: string; hosts?: string[] }
  /** Declared downloads: what the panel fetches, verifies and unpacks for the plugin (docs/plugins.md §5). */
  downloads?: PluginDownloadSpec[]
}

/** One plugin with everything the page draws: the row, flat, plus the rest. */
export interface PluginDetail {
  id: string
  enabled: boolean
  installedVersion: number
  sourceDir: string
  dev: boolean
  createdAt: number
  updatedAt: number
  name: PluginText
  version: string
  description?: PluginText
  author?: string
  rungs: PluginRungs
  granted: string[]
  wanted: string[]
  secrets: PluginSecretRow[]
  latestVersion: number
  problems: PluginText[]
  theme?: PluginThemeRow
  panels: PluginPanelSpec[]
  manifest: PluginManifest
  versions: PluginVersion[]
  screen: PluginScreen
  /** What this build no longer reads from the stored manifest. */
  dropped: string[]
  settings: PluginSettings
}

/** A plugin's source as the owner sees it: never a secret value. */
export interface PluginSourceRow {
  key: string
  url: string
  host: string
  granted: boolean
  every: string
  ok: boolean
  fetchedAt: number
  status: number
  error: string
}

/** A plugin's supervised process, as the card shows it. */
export interface PluginProcessStatus {
  declared: boolean
  running: boolean
  pid: number
  since: number
  restarts: number
  stopped: boolean
  stopWhy: string
  lastExit: string
  exitedAt: number
  /** The last 64 KiB of what it printed. */
  output: string
  command: string
  onPath: boolean
  /** The path on the panel's port when the manifest mounts the process there, else ''. */
  mount: string
  /** Who may call the mount: 'owner' | 'token' | 'hmac'; '' when there is no mount. */
  auth: string
  /** Whether the process has opened its socket. */
  socketUp: boolean
  /** Required downloads not on disk yet; the process is not started until they are. */
  waitingFor: string[]
}

/** A declared download as the manifest writes it. */
export interface PluginDownloadSpec {
  name: string
  optional?: boolean
  label: PluginText
  url: string
  sha256: string
  size: number
  unpack?: string
}

/** A session speaking up (ws `notice`): what the page shows as a toast and a notification. */
export interface SessionNotice {
  t: 'notice'
  sessionId: string
  title: string
  project: string
  /** 'say' | 'info' | 'warn' | 'ask' | 'file' */
  level: string
  text: string
  choices: string[]
  /** For a file: where the signed-in owner downloads it; '' otherwise. */
  url: string
}

/** A file a session sent (GET /api/sessions/{id}/attachments). */
export interface SessionAttachment {
  name: string
  bytes: number
  size: string
  url: string
  at: number
  contacts: number
}

/** One declared download (docs/plugins.md §5): what the card shows, with the job's progress while one runs. */
export interface PluginDownloadRow {
  name: string
  label: PluginText
  optional: boolean
  size: number
  host: string
  sha256: string
  unpack: string
  ready: boolean
  readyAt: number
  /** '' | 'downloading' | 'verifying' | 'unpacking' | 'failed' */
  status: string
  received: number
  error: string
  dir: string
}

/** A plugin access token: the owner's credential for one plugin's mount, named, revocable. The token itself is shown once. */
export interface PluginAccessToken {
  id: string
  pluginId: string
  name: string
  createdAt: number
  lastUsedAt: number
  revokedAt: number
}

/** A rung-4 module the panel's page loads (docs/plugins.md §7). */
export interface PluginModule {
  plugin: string
  url: string
  name: PluginText
  tested: string
  within: boolean
}

/** What a `collab` event says: see internal/httpapi/collab.go. */
/**
 * What a collab event can say happened. The socket drops any other kind, so
 * this list is the one the server's must match: collabKind in
 * internal/httpapi/collab.go, compared by TestCollabKindsMatchTheClient.
 */
export const COLLAB_KINDS = ['changed', 'joined', 'proposal', 'sent', 'typing', 'takeover', 'keys'] as const

export interface CollabEvent {
  kind: (typeof COLLAB_KINDS)[number]
  sessionId: string
  label: string
  text: string
}

/** One thing the panel writes into an agent (internal/agentkit). */
export type AgentKind = 'state' | 'talk' | 'mcp' | 'skill' | 'tune' | 'deny'
/** Its status, in the one vocabulary every surface draws. */
export type AgentItemState = 'on' | 'off' | 'stale' | 'foreign' | 'blocked' | 'follows' | 'broken'

export interface AgentItem {
  kind: AgentKind
  title: string
  titleZh: string
  what: string
  whatZh: string
  cost?: string
  costZh?: string
  state: AgentItemState
  files: string[]
  note?: string
  noteZh?: string
  error?: string
  switch: boolean
  oneWay: boolean
}

export interface AgentView {
  id: string
  name: string
  detected: boolean
  /** Running sessions of this agent, and how many a hook has reported for. */
  sessions: number
  reporting: number
  items: AgentItem[]
}

/** GET /api/settings/agents. */
export interface AgentsStatus {
  script: string
  binary: string
  home: string
  agents: AgentView[]
}

// ─── Folders from the browser's machine (internal/mount) ───────────────────

export type MountMode = 'ro' | 'rw'
export type MountKind = 'live' | 'snapshot'
export type MountState = 'connecting' | 'live' | 'stalled' | 'ended'

export interface MountView {
  id: string
  projectId: string
  name: string
  mode: MountMode
  kind: MountKind
  dir: string
  user: string
  created: string
  state: MountState
  reason?: string
  since: string
  tabs: number
  reads: number
  bytesRead: number
  writes: number
  bytesWritten: number
  refused: number
  lastOp: string
  mine: boolean
}

export interface MountsStatus {
  live: boolean
  why?: string
  mounts: MountView[]
}

export interface MountChange {
  at: string
  op: string
  path: string
  to?: string
  n?: number
  err?: string
}

export interface MountChanges {
  log: MountChange[]
  changed?: { path: string; change: 'added' | 'changed' | 'removed' }[]
}
