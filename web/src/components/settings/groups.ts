import type { Key } from '../../i18n'

/**
 * What the settings dialog is divided into, and what lives in each part.
 *
 * The dialog was twelve sections stacked in one scroll — 「太长太恶心了」 — and
 * the fix is not a shorter page but a rail: five names on the left, one group
 * on screen. That only helps if the names predict their contents, so the test
 * a grouping has to pass is that somebody who wants to change one thing can
 * guess which name it is under *without reading the other three*.
 *
 * The five as first drawn, and what each answers (two more below):
 *
 *   - **Sessions** — what a session is started with, and what happens around
 *     it. State reporting was here as "the other half of the sentence" until
 *     it moved to Agents with the other files the panel writes for an agent.
 *   - **Notifications** — how you are told an agent wants you. Both mechanisms
 *     together: the permission this browser has, and the webhook that reaches
 *     a phone which is not looking at the panel. They were four sections
 *     apart, and "turn on notifications" found only one of them.
 *   - **Account** — the ways in, and who has come in: password, passkeys, API
 *     tokens, activity log. A token is a credential you make and revoke one at
 *     a time, which is the same object as a passkey and belongs beside it
 *     rather than beside the webhooks it used to sit next to.
 *   - **Resources** — how much of the machine the sessions get, what each is
 *     using, and what the panel does when memory runs short. Its own name
 *     because the question it answers is "why is everything slow", and none of
 *     the other four is where anybody would look for that.
 *   - **This panel** — facts about the installation. Version, what an update
 *     would do, uptime, tmux socket, listening address, certificate. Named for
 *     the machine rather than 「面板」, which is what the *side* panel is called
 *     four inches to the left of this dialog.
 *
 * Sharing was the fifth, and it is a page now (`routes.ts`, `SharingPage`).
 * It is a list of pages with their links and forms unfolding under each, and
 * a dialog whose body is a third of the window is the wrong container for
 * that: each link's row overflowed the body sideways, and the dialog had to
 * change width depending on which rail item was showing. The rail still says
 * "Sharing" so that somebody looking for it here finds it — as a link that
 * leaves the dialog, drawn with the arrow that says so.
 *
 * The language switch is in none of them; it is in the dialog's header, always
 * on screen. Somebody hunting for it cannot read the rail — that is why they
 * are hunting for it.
 */
/*
 * Seven since 2026-12, when two of the five had become the long ones:
 *
 *   - **Agents** came out of Sessions. Hooks, Claude Code's settings and the
 *     share skill are what the panel writes into the agents' own home
 *     directories; every row names a file outside the panel. In the middle of
 *     Sessions they made it four screens long, between two things — launch
 *     profiles and pasted images — that are about sessions and nothing else.
 *   - **Display & input** came out of This panel. Theme, keeping the screen
 *     on, keys, renderer and local echo are all kept in this browser; they
 *     sat under the tmux socket and the restart button, so finding the theme
 *     meant reading past the listening address. "Screen" is where somebody
 *     looking for the screen setting looks, and "This panel" was not.
 *
 * Their order on the rail is the order somebody reaches for them: what runs,
 * what it is wired to, how you hear about it, who can get in, the machine,
 * this device, the server.
 */
export const SETTINGS_GROUPS = ['sessions', 'agents', 'notify', 'account', 'resources', 'device', 'panel'] as const

export type SettingsGroup = (typeof SETTINGS_GROUPS)[number]

export const GROUP_TITLE: Record<SettingsGroup, Key> = {
  sessions: 'grp.sessions',
  agents: 'grp.agents',
  notify: 'grp.notify',
  account: 'grp.account',
  resources: 'grp.resources',
  device: 'grp.device',
  panel: 'grp.panel',
}

/**
 * Every block the dialog can show, by the name a caller asks for it by.
 *
 * Nothing outside this file names a *group*. The sidebar's "states are being
 * guessed" notice asks for `reporting`, and which rail item that turns out to
 * be is this file's problem. The alternative — each call site naming a group —
 * is a set of links that quietly point at the wrong place the first time a
 * section moves, and moving sections is the whole content of this change.
 */
export const SETTINGS_SECTIONS = [
  'timezone',
  'accounts',
  'profiles',
  'reporting',
  'tune',
  'shareskill',
  'msgtools',
  'paste',
  'archive',
  'ephemeral',
  'browser',
  'chat',
  'webhooks',
  'password',
  'passkeys',
  'devices',
  'tokens',
  'activity',
  'memory',
  'allocation',
  'usage',
  'machine',
  'recent',
  'update',
  'status',
  'fleet',
  'storage',
  'tokenCount',
  'env',
  'restart',
  'theme',
  'screen',
  'keys',
  'renderer',
  'localEcho',
  'tour',
] as const

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]

/**
 * Which rail item each section is under.
 *
 * `settings.wiring.test.ts` checks this against where the sections are
 * actually rendered: a map that says one thing while the JSX says another is a
 * deep link that opens the wrong group, and nothing on screen says so.
 */
export const SECTION_GROUP: Record<SettingsSection, SettingsGroup> = {
  // Above profiles, because a profile is where an account is chosen: it is
  // made here first.
  accounts: 'sessions',
  profiles: 'sessions',
  // The three things the panel writes into an agent's own configuration. The
  // sidebar's "states are being guessed" notice asks for `reporting` and
  // lands here.
  reporting: 'agents',
  // Beside reporting, because both edit the same file in somebody else's home
  // directory and the question "what is the panel allowed to write into my
  // agent's configuration" is one question, not two.
  tune: 'agents',
  // Beside reporting and tune: all three are optional integrations the panel
  // writes inside the user's coding-agent home directories.
  shareskill: 'agents',
  // The same question again: what the panel writes into an agent's home so
  // that sessions can write to each other.
  msgtools: 'agents',
  // Where a screenshot pasted into a terminal goes: about what a session
  // does, and next to the other things that write outside the panel.
  paste: 'sessions',
  // When a project leaves the sidebar on its own: about where sessions are
  // listed, and the only other setting that changes the sidebar.
  archive: 'sessions',
  // When a throwaway workspace throws itself away: the same question one
  // tier more disposable, beside its sibling.
  ephemeral: 'sessions',
  browser: 'notify',
  // A pointer to the chat page, where people look for "tell my phone".
  chat: 'notify',
  webhooks: 'notify',
  password: 'account',
  passkeys: 'account',
  devices: 'account',
  tokens: 'account',
  activity: 'account',
  memory: 'resources',
  allocation: 'resources',
  usage: 'resources',
  machine: 'resources',
  recent: 'resources',
  update: 'panel',
  status: 'panel',
  // What this machine's host gave this panel, when it is one of several on
  // the machine (docs/fleet.md): a fact about the installation, like status.
  fleet: 'panel',
  // Facts about the installation, like status above it: where it writes and
  // on which disk. Two of the places can be moved here.
  storage: 'panel',
  // How the server adds up the token figures it reports, for every viewer
  // and every share link: a fact about the panel, not this browser.
  tokenCount: 'panel',
  // Above the restart button on purpose: these take effect on the next start,
  // and the two controls are one sentence.
  timezone: 'panel',
  env: 'panel',
  restart: 'panel',
  // Everything below is kept in this browser, or is about the device in
  // somebody's hand, and none of it is a fact about the server.
  theme: 'device',
  // Whether the screen sleeps is this phone's question; the laptop signed in
  // to the same account wants the other answer.
  screen: 'device',
  // The keys follow the keyboard in front of somebody.
  keys: 'device',
  // A renderer that draws wrong is this machine's GPU and driver, not the
  // account.
  renderer: 'device',
  // What it draws wrong is this device's keyboard and input method.
  localEcho: 'device',
  tour: 'device',
}

export function groupOf(section: SettingsSection): SettingsGroup {
  return SECTION_GROUP[section]
}

/** The sections a group shows, in the order they are declared above. */
export function sectionsIn(group: SettingsGroup): SettingsSection[] {
  return SETTINGS_SECTIONS.filter((s) => SECTION_GROUP[s] === group)
}

/**
 * Where the gear lands when nobody asked for anything in particular.
 *
 * A section rather than a group, so the one caller with no opinion goes
 * through the same door as the ones that have one.
 */
export const SETTINGS_HOME: SettingsSection = 'profiles'

/**
 * Arrow-key navigation on the rail.
 *
 * Both axes, deliberately: the same rail is a column beside the body on a
 * laptop and a row above it on a phone, so which arrow means "further down the
 * list" depends on a viewport this function is not told about. Answering to
 * both costs two comparisons and removes the only reason it would have needed
 * to know the width.
 *
 * Wrapping, and Home/End, for the reason the panel's tab strip has them: a
 * list with a stop at each end punishes holding a key down.
 */
export function groupFromKey(key: string, current: SettingsGroup): SettingsGroup | null {
  const at = SETTINGS_GROUPS.indexOf(current)
  if (at < 0) return null
  const n = SETTINGS_GROUPS.length
  if (key === 'ArrowDown' || key === 'ArrowRight') return SETTINGS_GROUPS[(at + 1) % n]
  if (key === 'ArrowUp' || key === 'ArrowLeft') return SETTINGS_GROUPS[(at - 1 + n) % n]
  if (key === 'Home') return SETTINGS_GROUPS[0]
  if (key === 'End') return SETTINGS_GROUPS[n - 1]
  return null
}
