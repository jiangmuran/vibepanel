import { t, tKey, type Key as I18nKey } from '../i18n'
import { readArchiveListing, readDBListing, type ArchiveListing, type DBListing } from './listings'
import type {
  Device,
  InputGrant,
  InputRequest,
  Message,
  MessageAccept,
  MessageGraph,
  MessageMode,
  MessageReach,
  ApiToken,
  AuditEntry,
  DirListing,
  AuthState,
  FileListing,
  GitHubResult,
  GitInfo,
  HookAgent,
  HookStatus,
  LaunchProfile,
  ClaudeAccount,
  ClaudeAccountStatus,
  SettingsInfo,
  Note,
  PanelState,
  Passkey,
  Project,
  ResolvedPath,
  Session,
  SessionState,
  ShareAccessMode,
  ShareAccessStats,
  ShareDetail,
  ShareLink,
  SharePage,
  SharePageCatalogue,
  SharePageDetail,
  SharePageDraft,
  SharePageRow,
  SharePagesRoot,
  StorageView,
  SharePageData,
  SharePageDataNamespace,
  SharePageSecret,
  SharePageServerLogLine,
  SharePageSource,
  SharingSettings,
  ShareOriginCheck,
  ShareOriginProvisionResult,
  ShareParamValue,
  ShareSkillAgentId,
  ShareSkillStatus,
  SystemSample,
  TokenUsage,
  UsageSample,
  UpdateStatus,
  UpdateStarted,
  UpdateRefusal,
  Webhook,
  WebhookTest,
  TuneStatus,
  AgentKind,
  AgentsStatus,
  MountChanges,
  MountMode,
  MountsStatus,
  MountView,
  AgentView,
  RestartResult,
  EnvSettings,
  ChatAlerts,
  ChatSettings,
  ChatLogin,
  ChatTestResult,
  ChatPeer,
  ChatPeerMode,
  ChatPeerStatus,
  ChatRoutes,
  ChatRoutePreview,
  ChatToolProfile,
  ChatAssistantConfig,
  ResourceAction,
  ResourceAlert,
  ResourcePolicy,
  ResourcesView,
  PluginDetail,
  PluginModule,
  PluginProcessStatus,
  PluginRow,
  PluginSettings,
  PluginSourceRow,
  PluginThemeRow,
  PluginTemplate,
  PluginAccessToken,
  PluginDownloadRow,
  NewPluginResult,
} from './wire'

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    })
  } catch (e) {
    // A request that never reached the panel rejects with the browser's own
    // words -- "Failed to fetch", "NetworkError when attempting to fetch
    // resource.", "Load failed" -- and every caller that shows an error showed
    // those, in English, in the Chinese panel. An abort is the caller's own
    // doing and keeps its identity.
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    throw new NetworkError()
  }
  if (!res.ok) {
    // The server always sends {"error": "..."} on failure, but a proxy or a
    // crash can produce something else; fall back to the status rather than
    // throwing a parse error that hides what actually happened.
    let message = `${res.status} ${res.statusText}`
    let setupRequired = false
    let needsTrust = ''
    let answersTo: string[] = []
    let code = ''
    let retryAfter = 0
    try {
      const body = (await res.json()) as {
        error?: string
        setupRequired?: boolean
        originNeedsTrust?: string
        panelAnswersTo?: string[]
        code?: string
        retryAfter?: number
      }
      if (body.error) message = body.error
      code = body.code ?? ''
      retryAfter = body.retryAfter ?? 0
      setupRequired = body.setupRequired === true
      needsTrust = body.originNeedsTrust ?? ''
      answersTo = body.panelAnswersTo ?? []
    } catch {
      /* non-JSON error body */
    }
    // Distinguished so the shell can return to the sign-in screen rather than
    // showing a permission error inside a panel the user cannot use.
    if (res.status === 401) throw new UnauthorizedError(message, setupRequired, code)
    // Distinguished for the same reason: it is a question, not a failure, and
    // the only thing that can answer it is the person at the wizard.
    if (needsTrust) throw new OriginNotTrustedError(message, needsTrust, answersTo)
    if (code) throw new CodedError(message, code, retryAfter)
    throw new Error(message)
  }
  if (res.status === 204) {
    // Drain it even though there is nothing there. A Response whose body is
    // never read is reported by Chromium as an aborted request, which turns
    // every successful delete into a network error in the devtools log and in
    // anything watching for them.
    await res.arrayBuffer()
    return undefined as T
  }
  return (await res.json()) as T
}

/**
 * Turns a failed response into the error to throw.
 *
 * The calls below that cannot go through `request` -- an upload is multipart, a
 * note save needs `keepalive`, a preview needs the response headers -- each
 * grew their own copy of this, and the copies had already started to differ:
 * `request` reads `setupRequired` and the copies did not, so the same expired
 * session sent you to the sign-in screen or left a permission error inside a
 * panel you could no longer use, depending on which button you had pressed.
 */
/** A listing's GET, with a fetch that never reached the panel in our words. */
async function listing(url: string): Promise<Response> {
  try {
    return await fetch(url)
  } catch {
    throw new NetworkError()
  }
}

/** The sentence in a refusal's `{"error": ...}`, or its status. */
async function reasonOf(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown }
    if (typeof body.error === 'string' && body.error !== '') return body.error
  } catch {
    /* not JSON */
  }
  return `${res.status}`
}

async function failure(res: Response): Promise<Error> {
  // The server always sends {"error": "..."} on failure, but a proxy or a
  // crash can produce something else; fall back to the status rather than
  // throwing a parse error that hides what actually happened.
  let message = `${res.status} ${res.statusText}`
  let setupRequired = false
  try {
    const body = (await res.json()) as { error?: string; setupRequired?: boolean }
    if (body.error) message = body.error
    setupRequired = body.setupRequired === true
  } catch {
    /* non-JSON error body */
  }
  if (res.status === 401) return new UnauthorizedError(message, setupRequired)
  return new Error(message)
}

/**
 * A preview of one file, or the reason there is not one.
 *
 * `tooBig` and `none` are answers rather than failures -- there is a file, the
 * panel can still hand it to you, and it is saying it will not pretend to show
 * it -- so they come back as values while a 403 or a 500 throws.
 */
export type FilePreview =
  | {
      kind: 'text'
      text: string
      truncated: boolean
      markup: Markup | null
      /** What the file was before the server decoded it; null for UTF-8. */
      encoding: string | null
      /**
       * The version a save sends back in If-Match: the server's ETag, sent
       * only for a file it sent whole. Null for a cut file, which cannot be
       * saved back as its first two megabytes.
       */
      etag: string | null
      /**
       * The file starts with a UTF-8 byte order mark. The text has none --
       * decoding drops it -- so a save puts it back, or saving a file
       * unchanged would change it.
       */
      bom: boolean
    }
  /** The first bytes of a file that is none of the others, for the hex view. */
  | { kind: 'binary'; bytes: Uint8Array; truncated: boolean }
  /** A medium: streamed from the inline route, so only its type comes back here. */
  | { kind: 'image' | 'pdf' | 'video' | 'audio'; mime: string }
  /** Read from its own listing route, so only its kind comes back here. */
  | { kind: 'archive' | 'sqlite' }
  /** A deck: the viewer reads the file and draws it, so only its kind comes back here. */
  | { kind: 'slides' }
  | { kind: 'tooBig' }
  | { kind: 'none' }

/**
 * Whether a second endpoint would draw this file as a document.
 *
 * The text response is unchanged by it — still an attachment, still
 * octet-stream, still nothing a browser renders. This only says the choice
 * exists, so the panel can offer it.
 */
export type Markup = 'html' | 'svg'

/** A value this build understands, or nothing. An older tab against a newer
 *  server must not offer to render a kind it has no isolation story for. */
function markupOf(header: string | null): Markup | null {
  return header === 'html' || header === 'svg' ? header : null
}

/**
 * The encodings the server decodes (browse.Decode), and nothing else: the
 * footer draws this, and a header is a string anything could have put there.
 */
const ENCODINGS = ['UTF-16 LE', 'UTF-16 BE', 'Latin-1'] as const
function encodingOf(header: string | null): string | null {
  return ENCODINGS.find((e) => e === header) ?? null
}

/** A strong ETag of a SHA-256, the only shape the file route sends. */
const ETAG = /^"[0-9a-f]{64}"$/
function etagOf(header: string | null): string | null {
  return header !== null && ETAG.test(header) ? header : null
}

/** saveFile's refusals, by status, as the viewer says them. */
const SAVE_REFUSALS: Partial<Record<number, I18nKey>> = {
  400: 'edit.notUtf8',
  403: 'edit.outside',
  404: 'edit.gone',
  413: 'edit.tooBig',
  415: 'edit.notText',
}

/**
 * Thrown by saveFile when the file changed after it was opened: 412, the
 * If-Match no longer what is on disk. The file is untouched.
 */
export class FileChangedError extends Error {
  constructor() {
    super(t('edit.changed'))
    this.name = 'FileChangedError'
  }
}


/**
 * Thrown when a write would have landed on top of somebody else's.
 *
 * Carries what the server currently holds so the caller can show both without
 * a second round trip.
 */
/** The request never reached the panel: offline, or the panel is down. */
export class NetworkError extends Error {
  constructor() {
    super(t('net.unreachable'))
    this.name = 'NetworkError'
  }
}

export class ConflictError extends Error {
  readonly current: Note
  constructor(message: string, current: Note) {
    super(message)
    this.name = 'ConflictError'
    this.current = current
  }
}

/** Thrown when the server says the caller is not signed in. */
/**
 * Finishing setup would leave this browser unable to write anything.
 *
 * The panel sees a different name than the one in the URL bar -- nginx's
 * default `proxy_pass` sets Host to the upstream -- so the origin check would
 * refuse the first write after signing in. The server refuses the setup
 * instead, while the person is still holding the one-time token, and names
 * both sides so they can decide.
 */
export class OriginNotTrustedError extends Error {
  readonly origin: string
  readonly answersTo: string[]
  constructor(message: string, origin: string, answersTo: string[]) {
    super(message)
    this.name = 'OriginNotTrustedError'
    this.origin = origin
    this.answersTo = answersTo
  }
}

/**
 * sudo did not run the upgrade, and said why.
 *
 * Its own class because the page does something different for each reason --
 * asks for a password, asks for somebody else's, or stops asking -- and a
 * plain Error would leave it one sentence to show for all of them.
 */
export class UpdateRefusedError extends Error {
  readonly reason: UpdateRefusal
  readonly askedFor: string
  constructor(message: string, reason: UpdateRefusal, askedFor: string) {
    super(message)
    this.name = 'UpdateRefusedError'
    this.reason = reason
    this.askedFor = askedFor
  }
}

/**
 * The upload did not reach the server, or did not come back.
 *
 * A kind rather than a message, because this layer has no dictionary -- and
 * the message of whatever is thrown here is shown to the person who dropped
 * the file. `detail` on a toast is documented as "text the panel did not
 * write: a server error, a filename", and `network error` in the middle of a
 * Chinese page is the panel writing English into that slot. The caller turns
 * the kind into a sentence; see uploadErrorText.
 */
export class UploadTransportError extends Error {
  readonly kind: UploadFailure
  constructor(kind: UploadFailure) {
    super(kind)
    this.name = 'UploadTransportError'
    this.kind = kind
  }
}

/**
 * How an upload failed before the panel could say why. `tooLarge` is a 413
 * that is not the panel's: a proxy in front of it with a smaller body limit
 * than the panel's 256 MiB. nginx's default is 1 MB, and its answer is an HTML
 * page, so what reached the person was "413 " and nothing else.
 */
export type UploadFailure = 'network' | 'aborted' | 'timeout' | 'tooLarge'

/** A 413 the panel did not send: no JSON reason in the body. */
export function refusedByProxy(status: number, body: { error?: string } | null): boolean {
  return status === 413 && body?.error === undefined
}

/**
 * A dropped or pasted file whose bytes could not be read, named so the person
 * knows which one. Not an UploadTransportError: nothing was sent, and the
 * sentence for it needs the name.
 */
export class UnreadableFileError extends Error {
  readonly file: string
  constructor(file: string) {
    super(`cannot read ${file}`)
    this.name = 'UnreadableFileError'
    this.file = file
  }
}

/**
 * The bytes of every file, read by the page before anything is sent.
 *
 * A dropped file is a path, not bytes. Put into a FormData as it is, it goes
 * out as a path that the browser process opens when the request is sent, long
 * after the drop. Dragged out of WinRAR or 7-Zip, that path is under a staging
 * folder in %TEMP% (`Rar$DRa…`, `7zE…`): the archiver extracts into it as the
 * button is released and deletes it as soon as the drop returns, before any
 * script has run. Chromium also hands the page the paths it read at dragenter,
 * and 7-Zip answers that early read with the empty staging directory itself.
 * So the page held a File for something that no longer existed, or was never a
 * file. On Windows Chrome that crashed the tab, every time ("dragging a file
 * out of WinRAR crashes the page"); on Linux Chromium the same three shapes
 * fail the request with ERR_FILE_NOT_FOUND or ERR_ACCESS_DENIED, which the
 * panel reported as "the panel could not be reached".
 *
 * Reading here makes that an exception the page catches, and the copy is what
 * goes into the request, so the path is never handed to the browser to reopen.
 * Measured in Chromium with the file deleted after the drop, with a directory,
 * and with a path that never existed: `arrayBuffer()` rejects for all three,
 * while `size` reads 0 and `slice(0, 1)` resolves for all three, so neither of
 * those is a check.
 *
 * In memory, so the size is checked first: the server's 256 MiB cap refuses
 * a bigger request, but only after the page has sent it, and by then a 4 GB
 * drop would already have been read into the tab -- the crash this exists to
 * prevent, from the other direction. A file that is gone reads as size 0, so
 * the check never hides the unreadable case.
 */
export const MAX_UPLOAD_BYTES = 256 << 20

export class UploadTooLargeError extends Error {
  readonly bytes: number
  constructor(bytes: number) {
    super(`upload of ${bytes} bytes is over the limit`)
    this.name = 'UploadTooLargeError'
    this.bytes = bytes
  }
}

export async function readIntoMemory(files: File[]): Promise<File[]> {
  const total = files.reduce((n, f) => n + f.size, 0)
  if (total > MAX_UPLOAD_BYTES) throw new UploadTooLargeError(total)
  return Promise.all(
    files.map(async (f) => {
      let bytes: ArrayBuffer
      try {
        bytes = await f.arrayBuffer()
      } catch {
        throw new UnreadableFileError(f.name)
      }
      return new File([bytes], f.name, { type: f.type, lastModified: f.lastModified })
    }),
  )
}

export class UnauthorizedError extends Error {
  readonly setupRequired: boolean
  readonly code: string
  constructor(message: string, setupRequired: boolean, code = '') {
    super(message)
    this.name = 'UnauthorizedError'
    this.setupRequired = setupRequired
    this.code = code
  }
}

/**
 * A refusal the server gave a stable code for (internal/httpapi/auth.go, Code*).
 *
 * The sentence in `message` is English and is the server's; the code is what
 * this page translates. See errorText.
 */
export class CodedError extends Error {
  readonly code: string
  readonly retryAfter: number
  constructor(message: string, code: string, retryAfter = 0) {
    super(message)
    this.name = 'CodedError'
    this.code = code
    this.retryAfter = retryAfter
  }
}

/**
 * What to show a person for a failed request: their language when the server
 * sent a code this build has words for, the server's sentence otherwise.
 *
 * Prose is never matched. A reworded error would stop matching and fall back
 * to English silently, which is the bug this replaced.
 */
export function errorText(err: unknown): string {
  if (err instanceof CodedError || err instanceof UnauthorizedError) {
    const retry = err instanceof CodedError ? err.retryAfter : 0
    const own = err.code ? tKey(`auth.err.${err.code}`, { n: retry }) : null
    if (own) return own
  }
  return err instanceof Error ? err.message : String(err)
}

/**
 * The project id that means "the note that belongs to no project".
 *
 * A sentinel rather than `null`, because the editor keys its state by this
 * value and `null` is indistinguishable from "no project selected" -- which is
 * the state the global note is most often opened from. Matches
 * store.GlobalNoteID on the server.
 */
export const GLOBAL_NOTE = '@global'

/** Sentinel projectId for server-wide files opened from terminal links. */
export const SERVER_FILES = '@fs'

/** Where a note lives. The global one is not under /projects/. */
function notePath(projectId: string): string {
  return projectId === GLOBAL_NOTE ? '/api/notes' : `/api/projects/${projectId}/notes`
}

/** Where a file route lives: under /fs for server-wide files, /projects/{id} otherwise. */
function filePath(projectId: string, leaf: string): `/${string}` {
  return projectId === SERVER_FILES ? `/api/fs/${leaf}` : `/api/projects/${projectId}/${leaf}`
}

export const api = {
  authState: () => request<AuthState>('/api/auth/state'),

  // trustOrigin ratifies the origin this request is sent from, and carries no
  // value: the server reads it from the Origin header. See handleSetup.
  setup: (token: string, username: string, password: string, trustOrigin = false) =>
    request<AuthState>('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ token, username, password, trustOrigin }),
    }),

  login: (username: string, password: string) =>
    request<AuthState>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),

  logout: () => request<void>('/api/auth/logout', { method: 'POST' }),

  changePassword: (current: string, next: string) =>
    request<void>('/api/auth/password', {
      method: 'POST',
      body: JSON.stringify({ current, next }),
    }),

  passkeyLoginBegin: () => request<unknown>('/api/auth/passkey/login/begin', { method: 'POST' }),

  passkeyLoginFinish: (assertion: unknown) =>
    request<AuthState>('/api/auth/passkey/login/finish', {
      method: 'POST',
      body: JSON.stringify(assertion),
    }),

  passkeyRegisterBegin: () =>
    request<unknown>('/api/auth/passkey/register/begin', { method: 'POST' }),

  passkeyRegisterFinish: (name: string, attestation: unknown) =>
    request<{ name: string }>(
      `/api/auth/passkey/register/finish?name=${encodeURIComponent(name)}`,
      { method: 'POST', body: JSON.stringify(attestation) },
    ),

  passkeys: () => request<Passkey[]>('/api/auth/passkeys'),

  deletePasskey: (id: string) => request<void>(`/api/auth/passkeys/${id}`, { method: 'DELETE' }),

  settings: () => request<SettingsInfo>('/api/settings'),

  // ─── plugins (docs/plugins.md) ─────────────────────────────────────────
  listPlugins: () => request<PluginRow[]>('/api/settings/plugins'),
  /** The list with every card's detail, in one request: the plugins page's poll. */
  listPluginDetails: () => request<PluginDetail[]>('/api/settings/plugins?detail=1'),
  plugin: (id: string) => request<PluginDetail>(`/api/settings/plugins/${encodeURIComponent(id)}`),
  pluginThemes: () => request<PluginThemeRow[]>('/api/settings/plugin-themes'),
  pluginTemplates: () => request<PluginTemplate[]>('/api/settings/plugin-templates'),
  /** Scaffold a plugin from a template, in dev mode, with a project at it (docs/plugins.md §9). */
  newPlugin: (req: { name: string; template: string; path: string }) =>
    request<NewPluginResult>('/api/settings/plugin-new', { method: 'POST', body: JSON.stringify(req) }),
  /** A zip becomes a stored version; nothing runs until it is installed. */
  addPluginZip: (file: Blob) =>
    request<{ plugin: PluginDetail; ignored: { path: string; reason: string }[]; created: boolean }>(
      '/api/settings/plugins',
      { method: 'POST', body: file, headers: { 'Content-Type': 'application/zip' } },
    ),
  /** The same from a directory on the panel's machine, which is also recorded as the draft. */
  addPluginDir: (path: string) =>
    request<{ plugin: PluginDetail; ignored: { path: string; reason: string }[]; created: boolean }>(
      '/api/settings/plugins',
      { method: 'POST', body: JSON.stringify({ path }) },
    ),
  /** The confirmation: the boxes as ticked, and the version to run. */
  installPlugin: (id: string, caps: string[], version = 0) =>
    request<{ plugin: PluginDetail; needsSecrets: string[] }>(
      `/api/settings/plugins/${encodeURIComponent(id)}/install`,
      { method: 'POST', body: JSON.stringify({ caps, version }) },
    ),
  enablePlugin: (id: string) =>
    request<PluginDetail>(`/api/settings/plugins/${encodeURIComponent(id)}/enable`, { method: 'POST', body: '{}' }),
  disablePlugin: (id: string) =>
    request<PluginDetail>(`/api/settings/plugins/${encodeURIComponent(id)}/disable`, { method: 'POST', body: '{}' }),
  deletePlugin: (id: string) =>
    request<void>(`/api/settings/plugins/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  setPluginCaps: (id: string, caps: string[]) =>
    request<PluginDetail>(`/api/settings/plugins/${encodeURIComponent(id)}/caps`, {
      method: 'PUT',
      body: JSON.stringify({ caps }),
    }),
  pluginSettings: (id: string) =>
    request<PluginSettings>(`/api/settings/plugins/${encodeURIComponent(id)}/settings`),
  setPluginSetting: (id: string, key: string, value: unknown) =>
    request<{ value: unknown }>(
      `/api/settings/plugins/${encodeURIComponent(id)}/settings/${encodeURIComponent(key)}`,
      { method: 'PUT', body: JSON.stringify({ value }) },
    ),
  resetPluginSetting: (id: string, key: string) =>
    request<void>(`/api/settings/plugins/${encodeURIComponent(id)}/settings/${encodeURIComponent(key)}`, {
      method: 'DELETE',
    }),
  setPluginSecret: (id: string, name: string, value: string) =>
    request<void>(`/api/settings/plugins/${encodeURIComponent(id)}/secrets/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify({ value }),
    }),
  deletePluginSecret: (id: string, name: string) =>
    request<void>(`/api/settings/plugins/${encodeURIComponent(id)}/secrets/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    }),
  /** The installed version as a zip. A plain GET, so an <a download> works. */
  exportPluginURL: (id: string): `/${string}` => `/api/settings/plugins/${encodeURIComponent(id)}/export`,
  /** A grant for the owner's session, for a frame: the cookie only. */
  mintPluginGrant: (id: string) =>
    request<{ grant: string; base: string; api: string; expiresAt: number; dev: boolean }>(
      `/api/settings/plugins/${encodeURIComponent(id)}/grant`,
      { method: 'POST', body: '{}' },
    ),
  /** The plugin's handles for a session and a project, to name them to a frame. */
  pluginHandles: (id: string, session?: string, project?: string) => {
    const q = new URLSearchParams()
    if (session) q.set('session', session)
    if (project) q.set('project', project)
    return request<{ session?: string; project?: string }>(
      `/api/settings/plugins/${encodeURIComponent(id)}/handles?${q.toString()}`,
    )
  },
  setPluginDev: (id: string, dev: boolean, sourceDir = '') =>
    request<PluginDetail>(`/api/settings/plugins/${encodeURIComponent(id)}/dev`, {
      method: 'PUT',
      body: JSON.stringify({ dev, sourceDir }),
    }),
  pluginServerLog: (id: string) =>
    request<{ lines: SharePageServerLogLine[]; dropped: number }>(
      `/api/settings/plugins/${encodeURIComponent(id)}/server/log`,
    ),
  unsandboxed: () => request<{ enabled: boolean }>('/api/settings/plugin-unsandboxed'),
  setUnsandboxed: (enabled: boolean) =>
    request<{ enabled: boolean }>('/api/settings/plugin-unsandboxed', { method: 'PUT', body: JSON.stringify({ enabled }) }),
  pluginModules: () => request<PluginModule[]>('/api/settings/plugin-modules'),
  pluginProcess: (id: string) =>
    request<PluginProcessStatus>(`/api/settings/plugins/${encodeURIComponent(id)}/process`),
  restartPluginProcess: (id: string) =>
    request<PluginProcessStatus>(`/api/settings/plugins/${encodeURIComponent(id)}/process/restart`, {
      method: 'POST',
      body: '{}',
    }),
  // The door on the panel's port (docs/plugins.md §5): the owner's tokens and origins.
  pluginAccessTokens: (id: string) =>
    request<PluginAccessToken[]>(`/api/settings/plugins/${encodeURIComponent(id)}/tokens`),
  createPluginAccessToken: (id: string, name: string) =>
    request<{ token: string; row: PluginAccessToken; mount: string }>(`/api/settings/plugins/${encodeURIComponent(id)}/tokens`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  revokePluginAccessToken: (id: string, tokenId: string) =>
    request<void>(`/api/settings/plugins/${encodeURIComponent(id)}/tokens/${encodeURIComponent(tokenId)}`, { method: 'DELETE' }),
  pluginOrigins: (id: string) => request<{ origins: string[] }>(`/api/settings/plugins/${encodeURIComponent(id)}/origins`),
  setPluginOrigins: (id: string, origins: string[]) =>
    request<{ origins: string[] }>(`/api/settings/plugins/${encodeURIComponent(id)}/origins`, {
      method: 'PUT',
      body: JSON.stringify({ origins }),
    }),
  // Declared downloads (docs/plugins.md §5).
  pluginDownloads: (id: string) =>
    request<PluginDownloadRow[]>(`/api/settings/plugins/${encodeURIComponent(id)}/downloads`),
  startPluginDownload: (id: string, name: string) =>
    request<PluginDownloadRow[]>(`/api/settings/plugins/${encodeURIComponent(id)}/downloads/${encodeURIComponent(name)}`, {
      method: 'POST',
      body: '{}',
    }),
  removePluginDownload: (id: string, name: string) =>
    request<PluginDownloadRow[]>(`/api/settings/plugins/${encodeURIComponent(id)}/downloads/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    }),
  pluginSources: (id: string) =>
    request<PluginSourceRow[]>(`/api/settings/plugins/${encodeURIComponent(id)}/sources`),
  /** Cheap: sizes and times, hashed. Asked twice a second while a frame is in dev mode. */
  pluginFingerprint: (id: string) =>
    request<{ fingerprint: string }>(`/api/settings/plugins/${encodeURIComponent(id)}/draft/fingerprint`),

  audit: () => request<AuditEntry[]>('/api/settings/audit'),

  hookStatus: () => request<HookStatus>('/api/settings/hooks'),

  /** Puts the first-run tour away, on the server: it is read once per person,
   *  not once per browser. */
  envSettings: () => request<EnvSettings>('/api/settings/env'),
  setTimeZone: (zone: string) =>
    request<{ zone: string; rebuilt: number; offset: number; nowLabel: string }>(
      '/api/settings/timezone',
      { method: 'PUT', body: JSON.stringify({ zone }) },
    ),
  saveEnvSettings: (values: Record<string, string>) =>
    request<EnvSettings>('/api/settings/env', {
      method: 'PUT',
      body: JSON.stringify({ values }),
    }),

  /** Puts text in the tmux paste buffer without pasting it anywhere. */
  setClipboard: (text: string) =>
    request<{ ok: boolean }>('/api/clipboard', { method: 'POST', body: JSON.stringify({ text }) }),

  savePaste: (dir: string, then: string) =>
    request<{ dir: string; then: string }>('/api/settings/paste', {
      method: 'PUT',
      body: JSON.stringify({ dir, then }),
    }),

  /** Days untouched before a project is archived: 0, 14, 30, 60 or 90. */
  saveArchiveIdle: (days: number) =>
    request<{ days: number }>('/api/settings/archive', {
      method: 'PUT',
      body: JSON.stringify({ days }),
    }),

  storage: () => request<StorageView>('/api/settings/storage'),
  saveStorage: (kind: 'temp' | 'pasted', dir: string) =>
    request<StorageView>(`/api/settings/storage/${kind}`, { method: 'PUT', body: JSON.stringify({ dir }) }),
  saveEphemeralIdle: (hours: number) =>
    request<{ hours: number }>('/api/settings/ephemeral-idle', {
      method: 'PUT',
      body: JSON.stringify({ hours }),
    }),

  /** Days a file in the panel's pasted directory is kept: 0 (forever), 1, 7 or 30. */
  savePasteKeep: (days: number) =>
    request<{ days: number }>('/api/settings/paste-keep', {
      method: 'PUT',
      body: JSON.stringify({ days }),
    }),

  tourDone: () => request<{ ok: boolean }>('/api/settings/tour', { method: 'POST' }),
  /** Puts it back, for the button in the settings page. */
  tourAgain: () =>
    request<{ ok: boolean }>('/api/settings/tour?again=1', { method: 'POST' }),

  /** Which agent's configuration to edit. The server refuses anything else
   *  rather than guessing, because the answer decides which file in the user's
   *  home directory gets written. */
  /** What the panel would change in ~/.claude/settings.json beyond hooks. */
  tuneStatus: () => request<TuneStatus>('/api/settings/tune'),
  /** Folders mounted from a browser's machine (internal/mount). */
  mounts: (projectId?: string) =>
    request<MountsStatus>('/api/mounts' + (projectId ? `?project=${encodeURIComponent(projectId)}` : '')),
  createMount: (projectId: string, name: string, mode: MountMode, snapshot: boolean) =>
    request<MountView>(`/api/projects/${encodeURIComponent(projectId)}/mounts`, {
      method: 'POST',
      body: JSON.stringify({ name, mode, snapshot }),
    }),
  endMount: (id: string) => request<void>(`/api/mounts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  mountChanges: (id: string) => request<MountChanges>(`/api/mounts/${encodeURIComponent(id)}/changes`),
  snapshotDone: (id: string) =>
    request<MountView>(`/api/mounts/${encodeURIComponent(id)}/snapshot`, { method: 'POST', body: '{}' }),
  /** One file of a copy, raw; not through request(), which is JSON. */
  snapshotPut: async (id: string, path: string, body: Blob) => {
    const res = await fetch(`/api/mounts/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path)}`, {
      method: 'PUT',
      body,
    })
    if (!res.ok) throw await failure(res)
  },
  snapshotGet: async (id: string, path: string) => {
    const res = await fetch(`/api/mounts/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path)}`)
    if (!res.ok) throw await failure(res)
    return res.blob()
  },
  /** Everything the panel writes into every agent (internal/agentkit). */
  agents: () => request<AgentsStatus>('/api/settings/agents'),
  /** What turning one on would write, exactly, and where. */
  agentPreview: (agent: string, kind: AgentKind) =>
    request<{ text: string; files: string[] }>(
      `/api/settings/agents/${encodeURIComponent(agent)}/${encodeURIComponent(kind)}`,
    ),
  setAgentItem: (agent: string, kind: AgentKind, on: boolean) =>
    request<AgentView>(`/api/settings/agents/${encodeURIComponent(agent)}/${encodeURIComponent(kind)}`, {
      method: 'POST',
      body: JSON.stringify({ on }),
    }),
  /** Writes them. Answers with the comparison as it was *before* the write. */
  tuneApply: () => request<TuneStatus>('/api/settings/tune', { method: 'POST' }),

  /**
   * Stops the panel so its supervisor starts a new one.
   *
   * 409 with `reason: "unsupervised"` when nothing would: the caller has to
   * handle that, because on that machine the button is "stop" and the tab it
   * was clicked in is about to go dark.
   */
  restartPanel: () => request<RestartResult>('/api/settings/restart', { method: 'POST' }),

  installHooks: (agent: HookAgent = 'claude') =>
    request<HookStatus>(`/api/settings/hooks?agent=${agent}`, { method: 'POST' }),

  removeHooks: (agent: HookAgent = 'claude') =>
    request<HookStatus>(`/api/settings/hooks?agent=${agent}`, { method: 'DELETE' }),

  /** Which agents the reporting section offers. The server answers with the
   *  list it stored, which is the one the page then draws from: it fixes the
   *  order and drops duplicates, and a page that kept its own copy would show
   *  something the next reload disagrees with. A name the server does not know
   *  is a 400, not a silent omission. */
  setHookAgents: (agents: HookAgent[]) =>
    request<{ agentsShown: HookAgent[] }>('/api/settings/hooks/agents', {
      method: 'PUT',
      body: JSON.stringify({ agents }),
    }),

  state: () => request<PanelState>('/api/state'),

  health: () =>
    request<{
      ok: boolean
      version: string
      /** The build this binary was made from. Together with version it is what
       *  tells an open tab that the panel underneath it has been replaced. */
      commit: string
      tmuxVersion: string
      live: number
      passkeys: boolean
    }>('/api/health'),

  listTokens: () => request<ApiToken[]>('/api/settings/tokens'),
  createToken: (name: string) =>
    request<ApiToken & { token: string }>('/api/settings/tokens', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  deleteToken: (id: string) =>
    request<void>(`/api/settings/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  messageGraph: (hours = 24) => request<MessageGraph>(`/api/messages/graph?hours=${hours}`),
  /** A party's conversation ('owner' or a session id), or the one between two. */
  listMessages: (party: string, peer?: string) =>
    request<Message[]>(
      `/api/messages?party=${encodeURIComponent(party)}${peer ? `&peer=${encodeURIComponent(peer)}` : ''}`,
    ),
  sendMessage: (to: string, text: string, mode: MessageMode = 'inbox') =>
    request<Message>('/api/messages', { method: 'POST', body: JSON.stringify({ to, text, mode }) }),
  /** Exactly these: a message delivered late is not taken with them. */
  readOwnerMessages: (ids: string[]) =>
    request<void>('/api/messages/read', { method: 'POST', body: JSON.stringify({ ids }) }),
  /** Types a line about an unread message into its recipient's prompt. 409 busy while it works. */
  nudgeMessage: (id: string) =>
    request<Message>(`/api/messages/${encodeURIComponent(id)}/nudge`, { method: 'POST', body: '{}' }),
  rejectMessage: (id: string) =>
    request<void>(`/api/messages/${encodeURIComponent(id)}/reject`, { method: 'POST', body: '{}' }),
  /** holder: a session id or 'owner'; who: a session id or 'project:<id>'. */
  setMessageBlock: (holder: string, who: string, on: boolean) =>
    request<void>('/api/messages/blocks', { method: 'POST', body: JSON.stringify({ holder, who, on }) }),
  setSessionAccept: (id: string, value: MessageAccept) =>
    request<void>('/api/messages/rules', { method: 'POST', body: JSON.stringify({ kind: 'session', id, value }) }),
  setProjectReach: (id: string, value: MessageReach) =>
    request<void>('/api/messages/rules', { method: 'POST', body: JSON.stringify({ kind: 'project', id, value }) }),
  setMessageLink: (a: string, b: string, on: boolean) =>
    request<void>('/api/messages/links', { method: 'POST', body: JSON.stringify({ a, b, on }) }),
  listInputRequests: () => request<{ pending: InputRequest[]; grants: InputGrant[] }>('/api/input-requests'),
  answerInputRequest: (id: string, answer: 'allow' | 'allow-pair' | 'deny') =>
    request<InputRequest>(`/api/input-requests/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ answer }) }),
  revokeInputGrant: (from: string, to: string) =>
    request<void>('/api/input-grants/revoke', { method: 'POST', body: JSON.stringify({ from, to }) }),
  /** Gives session b the contact of session a, and tells a. */
  introduceSessions: (a: string, b: string, on: boolean, note = '') =>
    request<unknown>('/api/messages/intros', { method: 'POST', body: JSON.stringify({ a, b, on, note }) }),

  listDevices: () => request<Device[]>('/api/settings/devices'),
  removeDevice: (id: string) =>
    request<void>(`/api/settings/devices/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  removeOtherDevices: (tokens: boolean) =>
    request<{ browsers: number; tokens: number }>('/api/settings/devices/remove-others', {
      method: 'POST',
      body: JSON.stringify({ tokens }),
    }),

  listShares: () => request<ShareLink[]>('/api/settings/shares'),

  /**
   * Mints a read-only link. The response is the only time its token is
   * readable, exactly like an API token.
   *
   * `expiresIn` is seconds from now and 0 means never. A duration rather than
   * an instant, because the browser has no standing to be believed about what
   * time it is on the server.
   */
  // Spelled out rather than `ShareLink & { token }`, which is what the token
  // endpoint next to it does. The creation response is not a ShareLink: it has
  // no `lastUsedAt`, because a link made half a second ago has never been used.
  // Declaring a field the server does not send is the drift red line 3 is
  // about — it type-checks and is `undefined` at runtime.
  createShare: (req: {
    name: string
    detail: ShareDetail
    expiresIn: number
    scope: string
    scopeId: string
    /** The owner's label for the screen. Shown to viewers under both modes. */
    remark: string
    locked: boolean
    /** Visitors may run the page's visitor actions through this link. */
    interactive?: boolean
    /** The published share page the link draws, with its settings on it. */
    pageId: string
    params: Record<string, ShareParamValue>
    /** Optional access protection mode: 'none', 'shared' or 'custom'. */
    accessMode?: ShareAccessMode
    /** Required when accessMode is 'custom'. */
    password?: string
  }) =>
    request<{
      token: string
      id: string
      name: string
      prefix: string
      detail: string
      pageId: string
      params: Record<string, ShareParamValue>
      scope: string
      remark: string
      locked: boolean
      accessMode: ShareAccessMode
      passwordViewable: boolean
      url: string
      expiresAt: number
      createdAt: number
    }>('/api/settings/shares', {
      method: 'POST',
      body: JSON.stringify(req),
    }),

  /**
   * Renames a link, relabels it, and fixes or unfixes what it draws.
   *
   * Deliberately no `detail` and no `scope`. By the time anybody edits a link
   * its URL is already in an email or typed into a television, and widening
   * what that address discloses is a change the people holding it would never
   * see. The server refuses them too; this signature is the same refusal said
   * where the caller reads it.
   */
  updateShare: (
    id: string,
    fields: { name: string; remark: string; locked: boolean; interactive?: boolean },
  ) =>
    request<void>(`/api/settings/shares/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(fields),
    }),

  /**
   * Unlocks a link, and does nothing else.
   *
   * Its own call rather than `updateShare({locked: false, ...})`, because the
   * server accepts exactly one thing on a locked link and this is it: a single
   * request that could unlock *and* change the link would make the lock a
   * message instead of a guard.
   */
  unlockShare: (id: string) =>
    request<void>(`/api/settings/shares/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ locked: false }),
    }),

  /**
   * A fifteen-minute copy of a link -- same page, pin, parameters, detail and
   * scope -- so the owner can see what it shows. The panel keeps only a hash
   * of the real link's token and cannot open that one for them.
   */
  viewShare: (id: string) =>
    request<{ token: string; expiresAt: number }>(
      `/api/settings/shares/${encodeURIComponent(id)}/view`,
      { method: 'POST' },
    ),

  deleteShare: (id: string) =>
    request<void>(`/api/settings/shares/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /**
   * Points a link at a share page, at a version or following the published
   * one, with the page's parameter values. Not what the link discloses: that is
   * `detail` and `scope`, fixed when it was made.
   */
  setSharePage: (
    id: string,
    fields: { pageId: string; pinVersion: number; params: Record<string, ShareParamValue> },
  ) =>
    request<void>(`/api/settings/shares/${encodeURIComponent(id)}/page`, {
      method: 'PUT',
      body: JSON.stringify(fields),
    }),

  // ── share pages ──────────────────────────────────────────────────────────

  listPages: () => request<SharePageRow[]>('/api/settings/pages'),

  pageCatalogue: () => request<SharePageCatalogue>('/api/settings/pages/catalogue'),

  /** A new page from a template, or an existing directory adopted when
   *  `template` is ''. An empty `sourceDir` puts a new one at
   *  <pagesRoot>/page-<slug>. */
  createPage: (req: { name: string; template: string; sourceDir: string }) =>
    request<SharePage>('/api/settings/pages', { method: 'POST', body: JSON.stringify(req) }),

  page: (id: string) => request<SharePageDetail>(`/api/settings/pages/${encodeURIComponent(id)}`),

  updatePage: (id: string, fields: { name: string; sourceDir: string }) =>
    request<void>(`/api/settings/pages/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(fields),
    }),

  /**
   * Makes a page something an agent can start in: writes its published
   * version back out if the directory has gone, and finds or makes the
   * `page-…` project that is that directory.
   */
  openPage: (id: string) =>
    request<{ page: SharePage; projectId: string; restored: number }>(
      `/api/settings/pages/${encodeURIComponent(id)}/open`,
      { method: 'POST' },
    ),

  /** Where new pages go; '' goes back to the default. */
  setPagesRoot: (dir: string) =>
    request<SharePagesRoot>('/api/settings/pages/root', { method: 'PUT', body: JSON.stringify({ dir }) }),

  /** The link's address, again. 409 for a link made before addresses were kept. */
  shareURL: (id: string) =>
    request<{ url: string; token: string }>(`/api/settings/shares/${encodeURIComponent(id)}/url`),

  /** A new address for a link; the old one stops working. */
  rotateShare: (id: string) =>
    request<{ url: string; token: string }>(`/api/settings/shares/${encodeURIComponent(id)}/rotate`, {
      method: 'POST',
    }),

  sharingSettings: () => request<SharingSettings>('/api/settings/sharing'),

  setSharingSettings: (s: Partial<SharingSettings>) =>
    request<SharingSettings>('/api/settings/sharing', { method: 'PUT', body: JSON.stringify(s) }),

  sharedSharePassword: () => request<{ password: string }>('/api/settings/sharing/password'),

  setSharedSharePassword: (password: string) =>
    request<SharingSettings>('/api/settings/sharing/password', {
      method: 'PUT',
      body: JSON.stringify({ password }),
    }),

  applySharedPasswordAll: () =>
    request<{ updated: number; settings: SharingSettings }>('/api/settings/sharing/password/apply-all', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  revokeSharedSessions: () =>
    request<void>('/api/settings/sharing/password/revoke-sessions', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  updateShareAccess: (
    id: string,
    body: { accessMode?: ShareAccessMode; password?: string; revokeSessions?: boolean },
  ) =>
    request<void>(`/api/settings/shares/${encodeURIComponent(id)}/access`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  shareLinkPassword: (id: string) =>
    request<{ password: string }>(`/api/settings/shares/${encodeURIComponent(id)}/password`),

  shareAccessStats: (id: string) =>
    request<ShareAccessStats>(`/api/settings/shares/${encodeURIComponent(id)}/access-stats`),

  checkShareOrigin: (origin: string) =>
    request<ShareOriginCheck>('/api/settings/sharing/check', {
      method: 'POST',
      body: JSON.stringify({ origin }),
    }),

  provisionShareOrigin: (origin: string) =>
    request<ShareOriginProvisionResult>('/api/settings/sharing/provision', {
      method: 'POST',
      body: JSON.stringify({ origin }),
    }),

  shareSkillStatus: () => request<ShareSkillStatus>('/api/settings/share-skill'),

  installShareSkill: (agent: ShareSkillAgentId | 'all') =>
    request<ShareSkillStatus>(`/api/settings/share-skill?agent=${encodeURIComponent(agent)}`, {
      method: 'POST',
    }),

  removeShareSkill: (agent: ShareSkillAgentId | 'all') =>
    request<ShareSkillStatus>(`/api/settings/share-skill?agent=${encodeURIComponent(agent)}`, {
      method: 'DELETE',
    }),

  pageData: (id: string, ns: SharePageDataNamespace = 'live') =>
    request<SharePageData>(`/api/settings/pages/${encodeURIComponent(id)}/data?ns=${ns}`),

  setPageData: (id: string, key: string, value: unknown, ns: SharePageDataNamespace = 'live') =>
    request<{ value: unknown }>(
      `/api/settings/pages/${encodeURIComponent(id)}/data/${encodeURIComponent(key)}?ns=${ns}`,
      { method: 'PUT', body: JSON.stringify({ value }) },
    ),

  incrementPageData: (id: string, key: string, by: number, ns: SharePageDataNamespace = 'live') =>
    request<{ value: number }>(
      `/api/settings/pages/${encodeURIComponent(id)}/data/${encodeURIComponent(key)}/increment?ns=${ns}`,
      { method: 'POST', body: JSON.stringify({ by }) },
    ),

  appendPageData: (id: string, key: string, item: unknown, ns: SharePageDataNamespace = 'live') =>
    request<{ value: unknown[] }>(
      `/api/settings/pages/${encodeURIComponent(id)}/data/${encodeURIComponent(key)}/append?ns=${ns}`,
      { method: 'POST', body: JSON.stringify({ item }) },
    ),

  resetPageData: (id: string, key: string, ns: SharePageDataNamespace = 'live') =>
    request<void>(`/api/settings/pages/${encodeURIComponent(id)}/data/${encodeURIComponent(key)}?ns=${ns}`, {
      method: 'DELETE',
    }),

  clearPageData: (id: string, ns: SharePageDataNamespace = 'live') =>
    request<void>(`/api/settings/pages/${encodeURIComponent(id)}/data?ns=${ns}`, { method: 'DELETE' }),

  pageSources: (id: string) => request<SharePageSource[]>(`/api/settings/pages/${encodeURIComponent(id)}/sources`),

  pageHosts: (id: string) => request<{ hosts: string[] }>(`/api/settings/pages/${encodeURIComponent(id)}/hosts`),

  setPageHosts: (id: string, hosts: string[]) =>
    request<{ hosts: string[] }>(`/api/settings/pages/${encodeURIComponent(id)}/hosts`, {
      method: 'PUT',
      body: JSON.stringify({ hosts }),
    }),

  pageSecrets: (id: string) => request<SharePageSecret[]>(`/api/settings/pages/${encodeURIComponent(id)}/secrets`),

  setPageSecret: (id: string, name: string, value: string) =>
    request<void>(`/api/settings/pages/${encodeURIComponent(id)}/secrets/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify({ value }),
    }),

  deletePageSecret: (id: string, name: string) =>
    request<void>(`/api/settings/pages/${encodeURIComponent(id)}/secrets/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    }),

  pageServerLog: (id: string) =>
    request<{ lines: SharePageServerLogLine[] }>(`/api/settings/pages/${encodeURIComponent(id)}/server/log`),

  /** Where a page's admin page opens: behind the panel login, which mints a
   *  grant and redirects. `draft` serves the draft admin page on draft data. */
  pageAdminURL: (id: string, draft = false) => `/pages/${encodeURIComponent(id)}/admin/${draft ? '?draft=1' : ''}`,

  /** A link to the page as a zip: the published version, or the directory for a
   *  page never published. A plain GET, so an <a download> with the cookie works. */
  exportPageURL: (id: string): `/${string}` => `/api/settings/pages/${encodeURIComponent(id)}/export`,

  /** A zip becomes a new, unpublished page under the pages directory. */
  importPage: (file: Blob, name = '') =>
    request<{ page: SharePage; ignored: { path: string; reason: string }[] }>(
      `/api/settings/pages/import${name ? `?name=${encodeURIComponent(name)}` : ''}`,
      { method: 'POST', body: file, headers: { 'Content-Type': 'application/zip' } },
    ),

  /**
   * `revokeLinks` names the handed-out links the owner was shown and agreed to
   * revoke with the page. All of them, or the server refuses with 409 and
   * removes nothing: a link minted since the question was asked is not one
   * anybody agreed to.
   */
  deletePage: (id: string, revokeLinks: readonly string[] = []) =>
    request<void>(
      `/api/settings/pages/${encodeURIComponent(id)}${
        revokeLinks.length > 0
          ? `?revokeLinks=${revokeLinks.map(encodeURIComponent).join(',')}`
          : ''
      }`,
      { method: 'DELETE' },
    ),

  pageDraft: (id: string) =>
    request<SharePageDraft>(`/api/settings/pages/${encodeURIComponent(id)}/draft`),

  /** Cheap: sizes and times, hashed. Asked twice a second while a Preview is open. */
  pageFingerprint: (id: string) =>
    request<{ fingerprint: string }>(`/api/settings/pages/${encodeURIComponent(id)}/draft/fingerprint`),

  publishPage: (id: string, note: string) =>
    request<{ version: number }>(`/api/settings/pages/${encodeURIComponent(id)}/publish`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    }),

  rollbackPage: (id: string, version: number) =>
    request<void>(`/api/settings/pages/${encodeURIComponent(id)}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ version }),
    }),

  /**
   * A fifteen-minute share link that draws the page's draft. A real link, so
   * the Preview cannot show what a wall would not; the token is held in memory
   * by the pane and never stored.
   */
  previewPage: (id: string, detail: ShareDetail) =>
    request<{ id: string; token: string; expiresAt: number }>(
      `/api/settings/pages/${encodeURIComponent(id)}/preview`,
      { method: 'POST', body: JSON.stringify({ detail }) },
    ),

  renewPreview: (pageId: string, linkId: string) =>
    request<{ expiresAt: number }>(
      `/api/settings/pages/${encodeURIComponent(pageId)}/preview/${encodeURIComponent(linkId)}/renew`,
      { method: 'POST', body: '{}' },
    ),

  /** What a preview frame reported, written into the draft for the agent. */
  reportPageErrors: (
    id: string,
    errors: { kind: string; message: string; source: string; line: number }[],
  ) =>
    request<void>(`/api/settings/pages/${encodeURIComponent(id)}/errors`, {
      method: 'PUT',
      body: JSON.stringify({ errors }),
    }),

  startTrial: (id: string, linkId: string, minutes: number) =>
    request<{ version: number; pinUntil: number }>(
      `/api/settings/pages/${encodeURIComponent(id)}/trial`,
      { method: 'POST', body: JSON.stringify({ linkId, minutes }) },
    ),

  keepTrial: (id: string, linkId: string) =>
    request<{ version: number }>(
      `/api/settings/pages/${encodeURIComponent(id)}/trial/${encodeURIComponent(linkId)}/keep`,
      { method: 'POST', body: '{}' },
    ),

  endTrial: (id: string, linkId: string) =>
    request<void>(
      `/api/settings/pages/${encodeURIComponent(id)}/trial/${encodeURIComponent(linkId)}`,
      { method: 'DELETE' },
    ),

  forkPage: (id: string, name: string) =>
    request<SharePage>(`/api/settings/pages/${encodeURIComponent(id)}/fork`, {
      method: 'POST',
      body: JSON.stringify({ name, sourceDir: '' }),
    }),

  /**
   * List directories. No argument means home; `''` means the filesystem root.
   *
   * The two are different requests and the difference is the parameter being
   * there at all, so the default cannot be `''`: that is the path the first
   * crumb carries, and defaulting to it would send everyone who clicked `/`
   * back to their home directory.
   */
  browse: (path?: string) =>
    request<DirListing>(
      path === undefined ? '/api/browse' : `/api/browse?path=${encodeURIComponent(path)}`,
    ),

  mkdir: (path: string, name: string) =>
    request<{ path: string; abs: string }>('/api/browse/mkdir', {
      method: 'POST',
      body: JSON.stringify({ path, name }),
    }),

  createProject: (path: string, name?: string) =>
    request<Project>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ path, name: name ?? '' }),
    }),

  patchProject: (id: string, patch: Partial<{ name: string; pinned: boolean }>) =>
    request<Project>(`/api/projects/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),

  deleteProject: (id: string) => request<void>(`/api/projects/${id}`, { method: 'DELETE' }),

  /** Makes a temporary session's workspace: a fresh directory under the
   *  ephemeral root and a project row flagged ephemeral. Ending its last
   *  session removes it; disposeEphemeral is the explicit form. */
  createEphemeral: (title?: string) =>
    request<Project>('/api/ephemeral', {
      method: 'POST',
      body: JSON.stringify({ title: title ?? '' }),
    }),

  /** Ends every session in the workspace, removes its directory and row. */
  disposeEphemeral: (id: string) => request<void>(`/api/ephemeral/${id}`, { method: 'DELETE' }),

  /** Makes a temporary workspace an ordinary project; the directory stays. */
  keepEphemeral: (id: string, name?: string) =>
    request<Project>(`/api/ephemeral/${id}/keep`, {
      method: 'POST',
      body: JSON.stringify({ name: name ?? '' }),
    }),

  /** Hides a project. Its sessions keep running. */
  archiveProject: (id: string) =>
    request<Project>(`/api/projects/${id}/archive`, { method: 'POST' }),

  restoreProject: (id: string) =>
    request<Project>(`/api/projects/${id}/restore`, { method: 'POST' }),

  /** Writes an explicit project order, top first. */
  reorderLaunchProfiles: (ids: string[]) =>
    request<void>('/api/launch-profiles/reorder', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }),

  /** Un-hides every built-in and drops every edit of one. Leaves your own alone. */
  restoreLaunchProfiles: () =>
    request<void>('/api/launch-profiles/restore', { method: 'POST', body: '{}' }),

  reorderProjects: (ids: string[]) =>
    request<void>('/api/projects/reorder', { method: 'POST', body: JSON.stringify({ ids }) }),

  /**
   * Switches to most-active-first ordering, keeping the arrangement.
   *
   * It used to discard it — one click on a clock icon, no confirmation, and
   * the arrangement was gone, with the button removing itself on the way out
   * because it only renders in manual mode.
   */
  autoOrderProjects: () =>
    request<void>('/api/projects/reorder', { method: 'POST', body: JSON.stringify({ auto: true }) }),

  /** Goes back to the arrangement that is already stored. */
  restoreProjectOrder: () =>
    request<void>('/api/projects/reorder', { method: 'POST', body: JSON.stringify({}) }),

  createSession: (
    projectId: string,
    command: string[],
    opts: { title?: string; scratch?: boolean; nearSessionId?: string; launchProfileId?: string } = {},
  ) =>
    request<Session>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({
        projectId,
        // Left empty by the picker: the server resolves the profile's argv, so
        // that a session created with curl and a profile id gets exactly what
        // the picker would have given it.
        command,
        title: opts.title ?? '',
        scratch: opts.scratch ?? false,
        nearSessionId: opts.nearSessionId ?? '',
        launchProfileId: opts.launchProfileId ?? '',
      }),
    }),

  patchSession: (
    id: string,
    patch: Partial<{
      title: string
      pinned: boolean
      state: SessionState
      restoreOnBoot: boolean
      /** Moves the session under another project (the sidebar's drag). */
      projectId: string
    }>,
  ) => request<Session>(`/api/sessions/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),

  deleteSession: (id: string) => request<void>(`/api/sessions/${id}`, { method: 'DELETE' }),

  /** Sharing a session with a person (docs/collab.md); see collab/store.ts. */
  collabList: <T>() => request<T>('/api/collab'),
  collabInvite: <T>(sessionId: string, body: unknown) =>
    request<T>(`/api/sessions/${encodeURIComponent(sessionId)}/collab`, { method: 'POST', body: JSON.stringify(body) }),
  collabPatchSeat: <T>(seatId: string, body: unknown) =>
    request<T>(`/api/collab/seats/${encodeURIComponent(seatId)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  collabRevoke: (seatId: string) => request<void>(`/api/collab/seats/${encodeURIComponent(seatId)}`, { method: 'DELETE' }),
  collabRevokeAll: () => request<{ revoked: number }>('/api/collab', { method: 'DELETE' }),
  collabDecide: <T>(proposalId: string, how: 'approve' | 'reject') =>
    request<T>(`/api/collab/proposals/${encodeURIComponent(proposalId)}/${how}`, { method: 'POST' }),
  collabTakeover: (seatId: string, action: 'allow' | 'deny' | 'end') =>
    request<void>(`/api/collab/seats/${encodeURIComponent(seatId)}/takeover`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),

  /**
   * A directory served as a page.
   *
   * The response is the only time the token is readable, so the caller has to
   * do something with it there and then -- the database keeps a hash.
   */
  /**
   * `address` is the whole of the visibility model, and it is worth being
   * blunt about why there is not more to it: a preview cannot require a
   * session. It is served into an opaque origin, an opaque origin does not
   * send the cookie, and the version that asked for one rendered the page with
   * every asset it wanted blocked. So the only thing between a stranger and a
   * preview is how hard the address is to guess -- empty for 32 bytes of
   * random, a word for "anyone who knows it".
   */
  createPreview: (req: {
    projectId: string
    path: string
    name: string
    /** Seconds from now; 0 never expires. */
    expiresIn: number
    /** Empty for a random one. */
    address?: string
    /**
     * Whether the served page may load scripts, styles, fonts and images from
     * other origins. Off is the policy that makes a link safe to hand out; on
     * is what a page that pulls three.js off a CDN needs. See dirPreviewCSP.
     */
    allowExternal?: boolean
  }) =>
    request<{
      id: string
      token: string
      name: string
      root: string
      expiresAt: number
      allowExternal: boolean
    }>('/api/settings/previews', { method: 'POST', body: JSON.stringify(req) }),

  restartSession: (id: string) =>
    request<void>(`/api/sessions/${id}/restart`, { method: 'POST' }),

  /**
   * Rebuild sessions whose tmux session went with the machine.
   *
   * A batch, and the ids are always explicit. Answers 200 with one result per
   * id even when some of them failed: after a reboot the ordinary failure is a
   * single project directory that was pruned while the machine was off, and
   * refusing the whole batch over it would leave twenty-three sessions dead to
   * report one.
   */
  restoreSessions: (ids: string[]) =>
    request<{ results: { id: string; ok: boolean; error?: string }[] }>(
      '/api/sessions/restore',
      { method: 'POST', body: JSON.stringify({ ids }) },
    ),

  system: () => request<SystemSample>('/api/system'),

  resources: () => request<ResourcesView>('/api/resources'),
  /** The question alone, for a page that has just opened. */
  resourceAlert: () => request<{ alert: ResourceAlert | null }>('/api/resources/alert'),
  setResourcePolicy: (p: ResourcePolicy) =>
    request<ResourcesView>('/api/resources/policy', { method: 'PUT', body: JSON.stringify(p) }),
  /** Performance for this long; 0 ends a boost early. */
  boostResources: (minutes: number) =>
    request<ResourcesView>('/api/resources/boost', { method: 'POST', body: JSON.stringify({ minutes }) }),
  killProcess: (sessionId: string, proc: { pid: number; start: number }) =>
    request<ResourceAction>('/api/resources/kill', {
      method: 'POST',
      body: JSON.stringify({ sessionId, pid: proc.pid, start: proc.start }),
    }),
  /** Ends every session of a project, archived or not; the project stays. */
  endProjectSessions: (projectId: string) =>
    request<{ ended: number }>(`/api/resources/projects/${encodeURIComponent(projectId)}/end`, { method: 'POST' }),
  freezeSession: (sessionId: string, on: boolean) =>
    request<ResourceAction>(
      `/api/resources/sessions/${encodeURIComponent(sessionId)}/${on ? 'freeze' : 'thaw'}`,
      { method: 'POST' },
    ),
  snoozeResourceAlert: (alertId: string, sessionId: string, minutes: number) =>
    request<void>(`/api/resources/alerts/${encodeURIComponent(alertId)}/snooze`, {
      method: 'POST',
      body: JSON.stringify({ sessionId, minutes }),
    }),

  usage: () => request<UsageSample>('/api/usage'),

  // Not under /api/settings, because the picker fetches this on every page
  // load. See registerLaunchProfileRoutes.
  launchProfiles: () => request<LaunchProfile[]>('/api/launch-profiles'),
  createLaunchProfile: (p: Pick<LaunchProfile, 'name' | 'command' | 'env' | 'claudeAccountId'>) =>
    request<LaunchProfile>('/api/launch-profiles', { method: 'POST', body: JSON.stringify(p) }),
  updateLaunchProfile: (
    id: string,
    p: Pick<LaunchProfile, 'name' | 'command' | 'env' | 'claudeAccountId'>,
  ) => request<void>(`/api/launch-profiles/${id}`, { method: 'PATCH', body: JSON.stringify(p) }),
  deleteLaunchProfile: (id: string) =>
    request<void>(`/api/launch-profiles/${id}`, { method: 'DELETE' }),

  claudeAccounts: () => request<ClaudeAccount[]>('/api/settings/claude-accounts'),
  createClaudeAccount: (a: { name: string; isolated: boolean }) =>
    request<ClaudeAccount>('/api/settings/claude-accounts', {
      method: 'POST',
      body: JSON.stringify(a),
    }),
  renameClaudeAccount: (id: string, name: string) =>
    request<void>(`/api/settings/claude-accounts/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),
  /** logoutError is set when the directory went but `claude auth logout` failed. */
  deleteClaudeAccount: (id: string) =>
    request<{ logoutError?: string }>(`/api/settings/claude-accounts/${id}`, { method: 'DELETE' }),
  /** Runs `claude auth status` once: about a second. Never on a timer. */
  claudeAccountStatus: (id: string) =>
    request<ClaudeAccountStatus>(`/api/settings/claude-accounts/${id}/status`),

  webhooks: () => request<Webhook[]>('/api/settings/webhooks'),
  saveWebhooks: (list: Webhook[]) =>
    request<Webhook[]>('/api/settings/webhooks', { method: 'PUT', body: JSON.stringify(list) }),
  testWebhook: (w: Webhook) =>
    request<WebhookTest>('/api/settings/webhooks/test', { method: 'POST', body: JSON.stringify(w) }),

  // ─── chat ────────────────────────────────────────────────────────────────
  chat: () => request<ChatSettings>('/api/chat'),
  saveChatChannel: (kind: string, enabled: boolean, values: Record<string, string>) =>
    request<void>(`/api/chat/channels/${encodeURIComponent(kind)}`, {
      method: 'PUT',
      body: JSON.stringify({ enabled, values }),
    }),
  removeChatChannel: (kind: string) =>
    request<void>(`/api/chat/channels/${encodeURIComponent(kind)}`, { method: 'DELETE' }),
  testChatChannel: (kind: string, peerId?: string) =>
    request<ChatTestResult>(`/api/chat/channels/${encodeURIComponent(kind)}/test`, {
      method: 'POST',
      body: JSON.stringify({ peerId: peerId ?? '' }),
    }),
  startChatLogin: (kind: string) =>
    request<ChatLogin>(`/api/chat/channels/${encodeURIComponent(kind)}/login`, { method: 'POST' }),
  chatLoginStatus: (kind: string, id: string) =>
    request<ChatLogin>(`/api/chat/channels/${encodeURIComponent(kind)}/login/${encodeURIComponent(id)}`),
  chatLoginCode: (kind: string, id: string, code: string) =>
    request<void>(
      `/api/chat/channels/${encodeURIComponent(kind)}/login/${encodeURIComponent(id)}/code`,
      { method: 'POST', body: JSON.stringify({ code }) },
    ),
  saveChatAlerts: (alerts: ChatAlerts) =>
    request<ChatAlerts>('/api/chat/alerts', { method: 'PUT', body: JSON.stringify(alerts) }),
  chatConsent: () => request<{ consentAt: number }>('/api/chat/consent', { method: 'POST' }),
  pairChat: (code: string) =>
    request<ChatPeer>('/api/chat/pair', { method: 'POST', body: JSON.stringify({ code }) }),
  patchChatPeer: (channel: string, peerId: string, patch: { mode?: ChatPeerMode; status?: ChatPeerStatus; display?: string }) =>
    request<ChatPeer>(`/api/chat/peers/${encodeURIComponent(channel)}/${encodeURIComponent(peerId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  removeChatPeer: (channel: string, peerId: string) =>
    request<void>(`/api/chat/peers/${encodeURIComponent(channel)}/${encodeURIComponent(peerId)}`, {
      method: 'DELETE',
    }),
  saveChatRoutes: (routes: ChatRoutes) =>
    request<ChatRoutes>('/api/chat/routes', { method: 'PUT', body: JSON.stringify(routes) }),
  previewChatRoute: (sessionId: string) =>
    request<ChatRoutePreview>('/api/chat/routes/preview', {
      method: 'POST',
      body: JSON.stringify({ sessionId }),
    }),
  saveChatKeys: (tools: Record<string, ChatToolProfile>) =>
    request<Record<string, ChatToolProfile>>('/api/chat/keys', { method: 'PUT', body: JSON.stringify(tools) }),
  saveChatAssistant: (cfg: ChatAssistantConfig) =>
    request<ChatAssistantConfig>('/api/chat/assistant', { method: 'PUT', body: JSON.stringify(cfg) }),
  saveChatLang: (lang: 'zh' | 'en') =>
    request<void>('/api/chat/lang', { method: 'PUT', body: JSON.stringify({ lang }) }),
  chatLog: (n = 100) => request<AuditEntry[]>(`/api/chat/log?n=${n}`),

  /** Asks GitHub now. The button. */
  checkUpdate: () => request<UpdateStatus>('/api/update'),
  /**
   * What the panel already knows, without asking anybody -- unless the
   * automatic check is on and the answer is old, in which case the server
   * asks in the background and this answers with what it has. Cheap enough
   * to poll: while a job runs, the page reads its progress from here.
   */
  updateStatus: () => request<UpdateStatus>('/api/update/status'),
  setUpdateAutoCheck: (autoCheck: boolean) =>
    request<{ autoCheck: boolean }>('/api/update/settings', {
      method: 'PUT',
      body: JSON.stringify({ autoCheck }),
    }),
  /**
   * `expected` is the version the page showed when the button was pressed;
   * the server refuses with `changed` if the newest release is now another.
   *
   * `secret` is only sent when the panel said it cannot replace its own binary
   * and that a helper exists. It is spent on one fixed command and kept
   * nowhere: not in a query string, not in a log, and not in this module
   * beyond the call.
   */
  applyUpdate: async (expected: string, secret?: string): Promise<UpdateStarted> => {
    const res = await fetch('/api/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(secret ? { password: secret, expected } : { expected }),
    })
    if (!res.ok) {
      // A refusal from sudo, or from the job already running, carries a
      // reason; anything else is the ordinary error shape and goes through
      // the ordinary path, 401 included.
      const body = (await res
        .clone()
        .json()
        .catch(() => null)) as { error?: string; reason?: UpdateRefusal; askedFor?: string } | null
      if (body?.reason) throw new UpdateRefusedError(body.error ?? '', body.reason, body.askedFor ?? '')
      throw await failure(res)
    }
    return (await res.json()) as UpdateStarted
  },

  /**
   * What the agents recorded spending. Not `usage` above, which is CPU and
   * memory right now — the two are a name apart and mean nothing alike.
   *
   * `project` is a project id, never a path: the server resolves it, so a
   * caller cannot ask about an arbitrary directory and learn from the answer
   * whether an agent has ever run in it.
   */
  tokenUsage: (opts: { days?: number; project?: string; tool?: string } = {}) => {
    const q = new URLSearchParams()
    if (opts.days) q.set('days', String(opts.days))
    if (opts.project) q.set('project', opts.project)
    if (opts.tool) q.set('tool', opts.tool)
    const s = q.toString()
    return request<TokenUsage>('/api/token-usage' + (s ? `?${s}` : ''))
  },

  tokenUsageSettings: () => request<{ countCacheReads: boolean }>('/api/token-usage/settings'),
  setTokenUsageSettings: (countCacheReads: boolean) =>
    request<{ countCacheReads: boolean }>('/api/token-usage/settings', {
      method: 'PUT',
      body: JSON.stringify({ countCacheReads }),
    }),

  /** Reads the transcripts again. Returns as soon as a pass has been asked
   *  for; the numbers arrive on the next poll. */
  refreshTokenUsage: () =>
    request<{ started: boolean }>('/api/token-usage/refresh', { method: 'POST' }),

  /**
   * A URL rather than a request: downloading is the browser's job, and it does
   * it better than any fetch-into-a-blob would — progress, resume, and the
   * save dialog, without holding the file in memory.
   */
  downloadURL: (projectId: string, path: string) =>
    `${filePath(projectId, 'download')}?path=${encodeURIComponent(path)}`,

  /**
   * Where an <img>, <video>, <audio> or <object> streams a medium from: the
   * download with an inline disposition and ranges, the type decided by the
   * server from one list and anything else served as a download
   * (internal/httpapi/panels.go, handleInline). A URL and not a fetch, so the
   * browser streams and seeks and the response keeps the server's headers.
   */
  inlineURL: (projectId: string, path: string) =>
    `${filePath(projectId, 'inline')}?path=${encodeURIComponent(path)}`,

  /**
   * Where an <iframe> points to draw a page out of a project.
   *
   * A URL rather than a fetch, and that is the isolation working rather than a
   * convenience. The bytes must arrive carrying the server's
   * Content-Security-Policy — which is what forbids the page a network of any
   * kind, and what makes its sandbox hold even if this URL is opened in a tab.
   * Fetching them into a Blob or a srcdoc throws every one of those headers
   * away and leaves the document's origin inherited from the panel.
   *
   * `scripts` is passed to the *server*, which is the point: the effective
   * sandbox is the intersection of the iframe attribute and the response
   * header, so editing the attribute in devtools cannot enable execution.
   */
  renderURL: (projectId: string, path: string, scripts: boolean) =>
    `${filePath(projectId, 'preview/render')}?path=${encodeURIComponent(path)}` +
    (scripts ? '&scripts=1' : ''),

  resolvePath: (opts: { target: string; fallback?: string; sessionId?: string; projectId?: string }) => {
    const q = new URLSearchParams({ target: opts.target })
    if (opts.fallback) q.set('fallback', opts.fallback)
    if (opts.sessionId) q.set('sessionId', opts.sessionId)
    if (opts.projectId) q.set('projectId', opts.projectId)
    return request<ResolvedPath>(`/api/fs/resolve?${q.toString()}`)
  },

  /** What the working tree says. Reads the disk; never the network. */
  git: (projectId: string) => request<GitInfo>(`/api/projects/${projectId}/git`),

  /**
   * Asks GitHub, once.
   *
   * POST because a GET is something a browser re-issues on its own — a reload,
   * a back button, a prefetch — and this is the one request in the panel that
   * leaves the machine on a person's say-so.
   */
  github: (projectId: string) =>
    request<GitHubResult>(`/api/projects/${projectId}/git/github`, { method: 'POST' }),

  /** Returns the absolute paths the files landed at, ready to type. */
  /**
   * `dest: 'panel'` writes into a directory the panel owns instead of into the
   * project. That is where a pasted screenshot goes by default: the session's
   * working directory is a git repository, and a picture pasted at an agent
   * should not dirty it.
   */
  upload: async (
    projectId: string,
    path: string,
    files: File[],
    dest?: 'panel',
    onProgress?: (fraction: number) => void,
  ) => {
    const form = new FormData()
    // Bytes, never a path: see readIntoMemory.
    for (const f of await readIntoMemory(files)) form.append('file', f, f.name)
    // XMLHttpRequest rather than fetch: fetch cannot report request-body
    // progress, and a progress bar is the difference between "uploading…" and
    // knowing a 300MB drop is halfway rather than hung.
    return await new Promise<{ paths: string[] }>((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open(
        'POST',
        `/api/projects/${projectId}/upload?path=${encodeURIComponent(path)}` +
          (dest ? `&dest=${dest}` : ''),
      )
      // Capped just short of the end. The last byte leaving the browser is not
      // the upload finishing -- the server still has to write the files, which
      // on the 300MB drop this bar exists for is the part you wait for. A bar
      // that reads 100% while nothing has come back is the same "is it hung?"
      // question moved to the end, and a full bar puts the toast back on its
      // four-second timer.
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onProgress) onProgress(Math.min(e.loaded / e.total, 0.99))
      }
      xhr.onload = () => {
        type Body = { paths?: string[]; error?: string; setupRequired?: boolean }
        let body: Body | null = null
        try {
          body = JSON.parse(xhr.responseText) as Body
        } catch {
          /* non-JSON body: a proxy or a crash, same as failure() covers */
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          // A 200 whose body is not the answer is a proxy in the way, not an
          // upload of nothing: `paths ?? []` reported success and the panel
          // said "0 files uploaded" with no way to tell that apart from a
          // request that really did store none.
          if (!body?.paths) {
            reject(new Error(`${xhr.status} ${xhr.statusText}`))
            return
          }
          // Now it is done, and the bar says so.
          onProgress?.(1)
          resolve({ paths: body.paths })
          return
        }
        // The panel's own refusals are JSON with a reason; a 413 without one
        // came from something in front of it. See UploadFailure.
        if (refusedByProxy(xhr.status, body)) {
          reject(new UploadTransportError('tooLarge'))
          return
        }
        const message = body?.error ?? `${xhr.status} ${xhr.statusText}`
        if (xhr.status === 401) {
          reject(new UnauthorizedError(message, body?.setupRequired === true))
          return
        }
        reject(new Error(message))
      }
      // Every other way this ends. A Promise that is never settled leaves the
      // "uploading…" toast on screen with its bar where it stopped, and the
      // await above never returns -- so nothing takes it back and nothing says
      // what happened.
      xhr.onerror = () => reject(new UploadTransportError('network'))
      xhr.onabort = () => reject(new UploadTransportError('aborted'))
      xhr.ontimeout = () => reject(new UploadTransportError('timeout'))
      xhr.send(form)
    })
  },

  /**
   * One request, not two.
   *
   * The server decides what a file is from its leading bytes, so it already
   * knows by the time it has anything to send -- it says so in a header and
   * sends what it read. Asking "what is this" and then "give me it" would read
   * the head of the file twice and let the two answers disagree about a file an
   * agent is writing into.
   *
   * The bytes never become a URL the browser navigates to. They arrive through
   * fetch and become a Blob whose type this side chose, so nothing out of a
   * project directory is ever handed to the browser as something to render on
   * the panel's own origin.
   */
  preview: async (projectId: string, path: string): Promise<FilePreview> => {
    // meta=1: a medium is answered with its kind and no bytes, and streamed
    // from inlineURL. Text and bytes come back as before.
    const res = await fetch(`${filePath(projectId, 'preview')}?path=${encodeURIComponent(path)}&meta=1`)
    // Drained rather than ignored, for the reason the 204 branch above is:
    // a body nobody reads is reported by Chromium as an aborted request, which
    // turns every honest refusal into a network error in the devtools log.
    if (res.status === 413) {
      await res.arrayBuffer()
      return { kind: 'tooBig' }
    }
    if (res.status === 415) {
      await res.arrayBuffer()
      return { kind: 'none' }
    }
    if (!res.ok) throw await failure(res)
    const kind = res.headers.get('X-Preview-Kind')
    if (kind === 'text') {
      // Bytes rather than res.text(), which is the same decode, to see the
      // byte order mark the decode drops.
      const bytes = new Uint8Array(await res.arrayBuffer())
      const encoding = encodingOf(res.headers.get('X-Preview-Encoding'))
      return {
        kind: 'text',
        text: new TextDecoder().decode(bytes),
        truncated: res.headers.get('X-Preview-Truncated') === 'true',
        markup: markupOf(res.headers.get('X-Preview-Markup')),
        encoding,
        etag: etagOf(res.headers.get('ETag')),
        bom: encoding === null && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
      }
    }
    if (kind === 'binary') {
      return {
        kind: 'binary',
        bytes: new Uint8Array(await res.arrayBuffer()),
        truncated: res.headers.get('X-Preview-Truncated') === 'true',
      }
    }
    if (kind === 'image' || kind === 'pdf' || kind === 'video' || kind === 'audio') {
      await res.arrayBuffer()
      return { kind, mime: res.headers.get('X-Preview-Type') ?? '' }
    }
    if (kind === 'archive' || kind === 'sqlite' || kind === 'slides') {
      await res.arrayBuffer()
      return { kind }
    }
    // A kind this build does not know is the shape of an older tab against a
    // newer server. "No preview, here is the download" is true in that case
    // too, and is better than a blank frame.
    await res.arrayBuffer()
    return { kind: 'none' }
  },

  /**
   * Saves a text file over the version it was read at. `etag` is the one the
   * preview sent; the answer is the new one. A 412 is FileChangedError, and
   * every other refusal is an error saying what in the viewer's words: the
   * server's sentences are English.
   */
  saveFile: async (projectId: string, path: string, text: string, etag: string): Promise<{ etag: string; size: number }> => {
    let res: Response
    try {
      res = await fetch(`${filePath(projectId, 'file')}?path=${encodeURIComponent(path)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'If-Match': etag },
        body: text,
      })
    } catch {
      throw new NetworkError()
    }
    if (res.ok) {
      const body = (await res.json()) as { etag?: unknown; size?: unknown }
      const next = etagOf(typeof body.etag === 'string' ? body.etag : res.headers.get('ETag'))
      if (!next) throw new Error(t('edit.failed', { status: String(res.status) }))
      return { etag: next, size: typeof body.size === 'number' ? body.size : 0 }
    }
    if (res.status === 412) {
      await res.arrayBuffer()
      throw new FileChangedError()
    }
    const words = SAVE_REFUSALS[res.status]
    if (!words) throw await failure(res)
    await res.arrayBuffer()
    throw new Error(t(words))
  },

  /**
   * An archive's table of contents. Nothing in the archive is served or
   * opened by this route; a damaged one throws the server's sentence inside
   * one of ours, since the sentence is English and names what broke.
   */
  archiveEntries: async (projectId: string, path: string): Promise<ArchiveListing> => {
    const res = await listing(`${filePath(projectId, 'archive-entries')}?path=${encodeURIComponent(path)}`)
    if (res.status === 422) throw new Error(t('packed.unreadable', { reason: await reasonOf(res) }))
    if (!res.ok) throw await failure(res)
    const l = readArchiveListing(await res.json().catch(() => null))
    if (!l) throw new Error(t('listing.bad'))
    return l
  },

  /**
   * A database's tables and the first rows of one, `table` or the first.
   * Opened read-only and immutable on the server, every statement under a
   * deadline; a statement past it is a 422 like a damaged file.
   */
  sqlite: async (projectId: string, path: string, table?: string): Promise<DBListing> => {
    const q = table === undefined ? '' : `&table=${encodeURIComponent(table)}`
    const res = await listing(`${filePath(projectId, 'sqlite')}?path=${encodeURIComponent(path)}${q}`)
    if (res.status === 422) throw new Error(t('db.unreadable', { reason: await reasonOf(res) }))
    if (res.status === 400 && table !== undefined) {
      await res.arrayBuffer()
      throw new Error(t('db.noTable', { name: table }))
    }
    if (!res.ok) throw await failure(res)
    const l = readDBListing(await res.json().catch(() => null))
    if (!l) throw new Error(t('listing.bad'))
    return l
  },

  /** One directory inside a project. `path` is where, `name` is what.
   *
   *  Not `mkdir`: that name is taken by the directory picker's, against the
   *  home directory. Two keys with one name in this object is the later one
   *  winning silently, which is what happened. */
  projectMkdir: (projectId: string, path: string, name: string) =>
    request<{ path: string }>(`/api/projects/${projectId}/mkdir`, {
      method: 'POST',
      body: JSON.stringify({ path, name }),
    }),

  files: (projectId: string, path = '') =>
    request<FileListing>(`/api/projects/${projectId}/files?path=${encodeURIComponent(path)}`),

  note: (projectId: string) => request<Note>(notePath(projectId)),

  /**
   * baseRev is the revision the caller's text was built on. The server
   * refuses the write if the note has moved since, which is what stops two
   * windows from silently overwriting each other.
   */
  // `keepalive` is for the save issued while the page is going away. A normal
  // fetch from an unloading document is cancelled by the browser, so the last
  // thing typed before closing the tab never reached the server.
  saveNote: async (projectId: string, content: string, baseRev: number, keepalive = false) => {
    const res = await fetch(notePath(projectId), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, baseRev }),
      keepalive,
    })
    if (res.status === 409) {
      const body = (await res.json()) as { error?: string; current: Note }
      throw new ConflictError(body.error ?? 'the note changed elsewhere', body.current)
    }
    if (!res.ok) throw await failure(res)
    return (await res.json()) as Note
  },

  // The four todo methods were here and are gone with the panel that called
  // them. The *routes* are not gone — see the note above registerPanelRoutes
  // in internal/httpapi/panels.go: share pages count todos, and an agent
  // with an API token can still write one. What has no caller is this client,
  // and dead client code is how somebody concludes the feature is dead.
}
