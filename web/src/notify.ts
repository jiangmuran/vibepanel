import type { ArchivedProject, CollabEvent, ResourceAlert, Session, SessionNotice } from './protocol/wire'
import { t } from './i18n'
import { sessionLabel } from './components/label'
import { formatBytes } from './components/bytes'
import { safeText } from './components/text'
import { deviceName } from './components/devices/words'
import type { Device, InputRequest } from './protocol/wire'

/**
 * Telling you an agent is waiting, when you are not looking at the panel.
 *
 * This is the thing the whole product is for. The sidebar answers "which of
 * these needs me" while you are looking at it; a notification answers it while
 * you are not, which is most of the time an agent spends working.
 *
 * Deliberately not Web Push. Push would notify with the panel closed, and it
 * costs a push service, VAPID keys, subscription storage and a server that can
 * reach the open internet — for a panel that is normally on your own machine or
 * your own network, and that you keep open in a tab. What this does instead
 * works whenever the page is alive, including in a background tab and in an
 * installed PWA, which is the case that matters.
 *
 * Through the service worker rather than `new Notification()`, because Android
 * refuses that constructor outright and the registration is the only way in.
 */
const KEY = 'vibepanel.notify'

export function notifyEnabled(): boolean {
  try {
    return localStorage.getItem(KEY) === 'on'
  } catch {
    return false
  }
}

export function setNotifyEnabled(on: boolean) {
  try {
    localStorage.setItem(KEY, on ? 'on' : 'off')
  } catch {
    /* private mode: this tab still honours it for as long as it lives */
  }
}

export function notifySupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'Notification' in window &&
    'serviceWorker' in navigator &&
    // A secure context, which over plain HTTP means localhost only. Saying so
    // is better than a button that asks for permission and is refused by the
    // browser with no explanation the user can act on.
    window.isSecureContext
  )
}

/**
 * Ask, from a click.
 *
 * Permission prompts fired on load are the reason browsers now ignore them, and
 * Safari refuses one that is not inside a user gesture at all.
 */
export async function requestNotifyPermission(): Promise<NotificationPermission> {
  if (!notifySupported()) return 'denied'
  const result = await Notification.requestPermission()
  setNotifyEnabled(result === 'granted')
  return result
}

let lastState = new Map<string, string>()

/**
 * One notification per session that has just started waiting.
 *
 * Only on the transition, never on the state: the poller broadcasts every two
 * seconds, and a notification per broadcast is a phone nobody keeps installed.
 *
 * The first snapshot after a load seeds the map without notifying. Opening the
 * panel to three waiting agents you already knew about, and being told about
 * all three, is the same mistake one step earlier.
 */
export function notifyOnWaiting(sessions: Session[], focused: boolean) {
  const seeded = lastState.size > 0
  const next = new Map<string, string>()
  const newlyWaiting: Session[] = []
  for (const s of sessions) {
    next.set(s.id, s.state)
    if (seeded && s.state === 'waiting' && lastState.get(s.id) !== 'waiting') {
      newlyWaiting.push(s)
    }
  }
  lastState = next
  if (!seeded || newlyWaiting.length === 0) return
  // Not while you are looking at it. The sidebar has already moved the session
  // to the top and drawn a triangle on it; a notification on top of that is
  // noise, and noise is how notifications get turned off.
  if (focused) return
  if (!notifyEnabled() || !notifySupported() || Notification.permission !== 'granted') return

  void navigator.serviceWorker.ready
    .then((reg) => {
      for (const s of newlyWaiting) {
        void reg.showNotification(t('notify.waitingTitle'), {
          body: t('notify.waitingBody', { name: sessionLabel(s) }),
          icon: '/icon-192.png',
          badge: '/icon-192.png',
          // One notification per session rather than a pile: a second report
          // about the same session replaces the first.
          tag: `vibepanel-waiting-${s.id}`,
          data: { sessionId: s.id },
        })
      }
    })
    .catch(() => {
      // No registration. Nothing to do and nothing worth telling anybody: the
      // settings page is where the state of this is answered.
    })
}


let lastArchived: Map<string, number> | null = null

/**
 * The same, for sessions in archived projects, which the snapshot does not
 * carry one by one: it counts how many in each project are waiting, so a count
 * that went up is a session that has just started waiting.
 *
 * Seeded on the first snapshot without notifying, for the reason
 * notifyOnWaiting gives. The notification names the project rather than the
 * session, because the project is the one thing the panel still shows.
 */
export function notifyOnArchivedWaiting(archived: ArchivedProject[], focused: boolean) {
  const seeded = lastArchived !== null
  const prev = lastArchived ?? new Map<string, number>()
  const next = new Map<string, number>()
  const rising: ArchivedProject[] = []
  for (const p of archived) {
    next.set(p.id, p.waiting)
    if (seeded && p.waiting > (prev.get(p.id) ?? 0)) rising.push(p)
  }
  lastArchived = next
  if (rising.length === 0 || focused) return
  if (!notifyEnabled() || !notifySupported() || Notification.permission !== 'granted') return
  void navigator.serviceWorker.ready
    .then((reg) => {
      for (const p of rising) {
        void reg.showNotification(t('notify.waitingTitle'), {
          body: t('notify.archivedWaitingBody', { name: safeText(p.name) }),
          icon: '/icon-192.png',
          badge: '/icon-192.png',
          tag: `vibepanel-archived-waiting-${p.id}`,
        })
      }
    })
    .catch(() => {})
}

/**
 * The memory question, when the panel is not being looked at.
 *
 * Once per question, and once for each change a person away from the panel
 * has to know about: the governor escalates a warning to critical on the same
 * id, and the countdown that starts there is the one the person who is away
 * is exactly the one whose process is about to be ended. Deduped by id alone
 * that second notification never came, and the panel ended a process with
 * nothing on the phone.
 */
let lastResourceAlert = ''
let lastResourceLevel = ''

export function notifyOnResourceAlert(alert: ResourceAlert | null, sessions: Session[], focused: boolean) {
  if (!alert) {
    lastResourceAlert = ''
    lastResourceLevel = ''
    return
  }
  // The level half is one-way: a stall hovering around the threshold flaps
  // between warn and critical, and each flap must not buzz again.
  const gotWorse = alert.level === 'critical' && lastResourceLevel !== 'critical'
  const key = `${alert.id}:${alert.autoAt ?? 0}`
  if (key === lastResourceAlert && !gotWorse) return
  lastResourceAlert = key
  lastResourceLevel = alert.level
  if (focused) return
  if (!notifyEnabled() || !notifySupported() || Notification.permission !== 'granted') return
  // An archived project's session is not in the snapshot; the alert names it.
  const found = alert.sessionId ? sessions.find((s) => s.id === alert.sessionId) : undefined
  const name = found ? sessionLabel(found) : alert.sessionTitle ? safeText(alert.sessionTitle) : ''
  const proc = alert.proc ? safeText(alert.proc.name) : ''
  const lines: string[] = []
  if (alert.proc && name) {
    lines.push(`${t('res.alert.culprit', { session: name, proc })} ${formatBytes(alert.proc.rss)}`)
  } else if (alert.poolMax) {
    lines.push(t('res.alert.noCulprit', { used: formatBytes(alert.poolCurrent), max: formatBytes(alert.poolMax) }))
  } else {
    lines.push(t('res.alert.machineNumbers', { free: formatBytes(alert.available), total: formatBytes(alert.total) }))
  }
  if (alert.autoAt && proc) {
    lines.push(t('res.notify.auto', { n: Math.max(0, alert.autoAt - Math.floor(Date.now() / 1000)), proc }))
  }
  void navigator.serviceWorker.ready
    .then((reg) =>
      reg.showNotification(t(`res.alert.${alert.reason}`), {
        body: lines.join('\n'),
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        tag: 'vibepanel-memory',
        data: alert.sessionId ? { sessionId: alert.sessionId } : undefined,
      }),
    )
    .catch(() => {})
}

/**
 * A session spoke up (`vibepanel me notify`). The toast is the page's; this
 * is the notification for a page that is not in front, with the session to
 * open on click, as a waiting session's is.
 */
export function notifyOnNotice(n: SessionNotice, focused: boolean) {
  if (n.level === 'say' || focused) return
  if (!notifyEnabled() || !notifySupported() || Notification.permission !== 'granted') return
  void navigator.serviceWorker.ready
    .then((reg) =>
      reg.showNotification(n.title || t('notify.noticeTitle'), {
        body: n.text,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        tag: `vibepanel-notice-${n.sessionId}`,
        data: { sessionId: n.sessionId },
      }),
    )
    .catch(() => {
      /* a page without a worker is one without notifications */
    })
}


/**
 * A sign-in, or a token used from a new address, while the page is not in
 * front. The card on the page waits; this is what says there is one.
 */
export function notifyOnDevice(d: Device, focused: boolean) {
  if (focused) return
  if (!notifyEnabled() || !notifySupported() || Notification.permission !== 'granted') return
  void navigator.serviceWorker.ready
    .then((reg) =>
      reg.showNotification(t(d.kind === 'browser' ? 'dev.newBrowser' : 'dev.newToken'), {
        body: `${deviceName(d)} · ${d.ip}`,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        tag: `vibepanel-device-${d.id}`,
      }),
    )
    .catch(() => {
      /* a page without a worker is one without notifications */
    })
}

/**
 * Somebody a session is shared with suggested a line (docs/collab.md). It
 * waits for you, and only you can let it through, so a page that is not in
 * front says so the way a waiting session does. The words are the guest's:
 * body text, never the title.
 */
export function notifyOnCollab(
  key: 'collab.notifyProposal' | 'collab.notifyTakeover' | 'collab.notifyStop',
  e: CollabEvent,
  sessionName: string,
  focused: boolean,
) {
  if (focused) return
  if (!notifyEnabled() || !notifySupported() || Notification.permission !== 'granted') return
  void navigator.serviceWorker.ready
    .then((reg) =>
      reg.showNotification(t(key, { name: e.label || t('collab.someone') }), {
        body: [sessionName, e.text].filter(Boolean).join('\n'),
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        tag: `vibepanel-collab-${e.kind}-${e.sessionId}`,
        data: { sessionId: e.sessionId },
      }),
    )
    .catch(() => {})
}

/**
 * A session asked to type into another (docs/messages.md). It waits for you
 * and runs out in ten minutes, so a page that is not in front says so. The
 * titles are agents' words; the text is not on it at all, only on the card.
 */
export function notifyOnInputRequest(q: InputRequest, focused: boolean) {
  if (focused) return
  if (!notifyEnabled() || !notifySupported() || Notification.permission !== 'granted') return
  void navigator.serviceWorker.ready
    .then((reg) =>
      reg.showNotification(t('inp.title', { from: safeText(q.fromTitle) || q.from, to: safeText(q.toTitle) || q.to }), {
        body: t('inp.notifyBody'),
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        tag: `vibepanel-input-${q.id}`,
      }),
    )
    .catch(() => {
      /* a page without a worker is one without notifications */
    })
}
