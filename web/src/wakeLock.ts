import { useEffect, useSyncExternalStore } from 'react'

/**
 * Keeping the screen on while the panel is open.
 *
 * Asked for as 「不息屏」: a phone propped next to the keyboard, watching an
 * agent, went dark every thirty seconds, and waking it meant unlocking it.
 * This file is the only thing that touches `navigator.wakeLock`; the settings
 * page reads the status from here and writes the preference through here.
 *
 * The browser drops a screen lock whenever the page is hidden — another tab,
 * the phone locked, the app switched away — and does not give it back. So the
 * lock is asked for again on every `visibilitychange` to visible; without that
 * the first trip to another app ends the feature until a reload, and nothing
 * on screen says so.
 *
 * Per device, in localStorage: whether this screen should stay on is a fact
 * about the device in somebody's hand, and the laptop signed in to the same
 * account wants the opposite answer.
 */

/** `always`, `system`, or minutes without interaction before the lock goes. */
export type ScreenPreference = 'always' | 'system' | number

/** The idle lengths offered. The server never sees these; they are this file's. */
export const SCREEN_IDLE_MINUTES = [5, 15, 30] as const

export const SCREEN_KEY = 'vibepanel.screen'

/**
 * What the module is doing right now, as the settings page and the browser
 * check read it.
 *
 * `insecure` and `unsupported` are different sentences on screen: the first is
 * fixed by serving the panel over https, the second only by another browser
 * (iOS Safari before 16.4 has no wake lock at all).
 */
export type ScreenStatus =
  | 'off'
  | 'insecure'
  | 'unsupported'
  | 'requesting'
  | 'held'
  | 'hidden'
  | 'idle'
  | 'refused'

/** The default when nothing is stored: on for a touch screen, the system's for a mouse. */
export function defaultScreenPreference(coarse: boolean): ScreenPreference {
  return coarse ? 'always' : 'system'
}

export function parseScreenPreference(raw: string | null, coarse: boolean): ScreenPreference {
  if (raw === 'always' || raw === 'system') return raw
  const n = Number(raw)
  if ((SCREEN_IDLE_MINUTES as readonly number[]).includes(n)) return n
  // An unknown value is a key written by some other version; the default is
  // the honest reading of "nobody chose".
  return defaultScreenPreference(coarse)
}

function coarsePointer(): boolean {
  try {
    return window.matchMedia('(pointer: coarse)').matches
  } catch {
    return false
  }
}

function screenPreference(): ScreenPreference {
  let raw: string | null = null
  try {
    raw = localStorage.getItem(SCREEN_KEY)
  } catch {
    /* private mode: the default */
  }
  return parseScreenPreference(raw, coarsePointer())
}

interface Sentinel {
  released: boolean
  release(): Promise<void>
  addEventListener(type: 'release', fn: () => void): void
}

/** What the keeper needs from the browser, so a test can be the browser. */
export interface ScreenEnv {
  /** `navigator.wakeLock`, or undefined where the browser has none. */
  wakeLock?: { request(type: 'screen'): Promise<Sentinel> }
  secure: boolean
  hidden(): boolean
}

/**
 * The state machine, without React and without globals beyond timers.
 *
 * `apply` is the whole decision and every event funnels into it: a
 * preference change, the page coming back, an interaction, the idle timer.
 * One function deciding means there is one place where "should the lock be
 * held now" is answered, and the answer cannot depend on which event arrived
 * first.
 */
export class ScreenKeeper {
  status: ScreenStatus = 'off'
  private pref: ScreenPreference
  private sentinel: Sentinel | null = null
  private asking = false
  private paused = false
  // The browser said no, or took the lock back, while the page was visible
  // (battery saver). Not asked again until the page comes back or the
  // preference changes: with an idle preference every keystroke runs apply,
  // and ten keystrokes were eleven requests.
  private refused = false
  private lastActive = Date.now()
  private timer: ReturnType<typeof setTimeout> | undefined
  private listeners = new Set<() => void>()
  private env: ScreenEnv

  constructor(env: ScreenEnv, pref: ScreenPreference) {
    this.env = env
    this.pref = pref
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  getStatus = () => this.status

  preference(): ScreenPreference {
    return this.pref
  }

  setPreference(pref: ScreenPreference) {
    this.pref = pref
    this.lastActive = Date.now()
    this.refused = false
    this.apply()
  }

  /**
   * The page became visible or hidden. Coming back counts as using it: a
   * phone unlocked after longer than the idle limit is somebody looking at
   * the screen, and it would otherwise sleep until the first touch.
   */
  visibility() {
    if (!this.env.hidden()) {
      this.lastActive = Date.now()
      this.refused = false
    }
    this.apply()
  }

  /**
   * The app is gone (signed out, or another page of the panel): let go and
   * stop deciding until it mounts again. The status listeners stay; they
   * belong to whatever renders it.
   */
  pause() {
    this.paused = true
    clearTimeout(this.timer)
    this.timer = undefined
    this.drop()
    this.set('off')
  }

  resume() {
    this.paused = false
    this.apply()
  }

  /** A pointer, a key or terminal input. */
  activity() {
    this.lastActive = Date.now()
    if (typeof this.pref === 'number') this.apply()
  }

  stop() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.drop()
    this.listeners.clear()
  }

  private set(s: ScreenStatus) {
    if (this.status === s) return
    this.status = s
    for (const fn of this.listeners) fn()
  }

  private drop() {
    const s = this.sentinel
    this.sentinel = null
    if (s && !s.released) void s.release().catch(() => {})
  }

  /** Whether the lock should be held right now, and the status if not. */
  private wanted(): ScreenStatus | null {
    if (this.paused || this.pref === 'system') return 'off'
    if (!this.env.wakeLock) return this.env.secure ? 'unsupported' : 'insecure'
    if (this.env.hidden()) return 'hidden'
    if (typeof this.pref === 'number' && Date.now() - this.lastActive >= this.pref * 60_000) return 'idle'
    return null
  }

  apply() {
    clearTimeout(this.timer)
    this.timer = undefined
    const not = this.wanted()
    if (not) {
      this.drop()
      this.set(not)
      return
    }
    if (typeof this.pref === 'number') {
      const left = this.lastActive + this.pref * 60_000 - Date.now()
      this.timer = setTimeout(() => this.apply(), Math.max(0, left))
    }
    if (this.sentinel && !this.sentinel.released) {
      this.set('held')
      return
    }
    if (this.refused) {
      this.set('refused')
      return
    }
    if (this.asking) return
    this.asking = true
    this.set('requesting')
    this.env.wakeLock!.request('screen').then(
      (s) => {
        this.asking = false
        // The answer can arrive after the reason for asking has gone — the
        // page hidden or the preference changed while the promise was out.
        if (this.wanted()) {
          void s.release().catch(() => {})
          this.apply()
          return
        }
        this.sentinel = s
        // The browser releases it on its own when the page is hidden. That
        // is reported here and acted on by the visibility handler, not by
        // asking again from inside this callback: a lock refused while
        // visible (battery saver) would otherwise be asked for in a loop.
        //
        // Released while it is still wanted -- visible, preference unchanged
        // -- is the browser taking it back, and says so; it is not the page
        // being hidden, which wanted() would have named.
        s.addEventListener('release', () => {
          if (this.sentinel !== s) return
          this.sentinel = null
          const why = this.wanted()
          if (!why) this.refused = true
          this.set(why ?? 'refused')
        })
        this.set('held')
      },
      () => {
        this.asking = false
        // Same as above: switched to the system's setting while the request
        // was out is "off", not a refusal left on screen under it.
        const why = this.wanted()
        if (!why) this.refused = true
        this.set(why ?? 'refused')
      },
    )
  }
}

let keeper: ScreenKeeper | null = null

function browserEnv(): ScreenEnv {
  const nav = navigator as Navigator & { wakeLock?: ScreenEnv['wakeLock'] }
  return {
    wakeLock: nav.wakeLock,
    secure: window.isSecureContext,
    hidden: () => document.visibilityState === 'hidden',
  }
}

function the(): ScreenKeeper {
  if (!keeper) keeper = new ScreenKeeper(browserEnv(), screenPreference())
  return keeper
}

/** Written by the settings page; takes effect at once. */
export function setScreenPreference(pref: ScreenPreference) {
  try {
    localStorage.setItem(SCREEN_KEY, String(pref))
  } catch {
    /* private mode: this page keeps it until it closes */
  }
  the().setPreference(pref)
}

export function currentScreenPreference(): ScreenPreference {
  return the().preference()
}

/** The status, redrawn when it changes. */
export function useScreenStatus(): ScreenStatus {
  const k = the()
  return useSyncExternalStore(k.subscribe, k.getStatus)
}

/**
 * Mounted once, by the app. Listens for the page coming back and for
 * interaction, and writes the status onto `<html data-wake-lock>` so a
 * browser check can read what the module believes without reaching into it.
 *
 * Capture phase for the input events: xterm stops propagation of the keys it
 * handles, so a listener in the bubble phase never hears somebody typing into
 * a terminal, which is most of what "using the panel" is.
 */
export function useScreenKeeper() {
  const status = useScreenStatus()
  useEffect(() => {
    document.documentElement.dataset.wakeLock = status
  }, [status])
  useEffect(() => {
    const k = the()
    const onVisible = () => k.visibility()
    const onActive = () => k.activity()
    document.addEventListener('visibilitychange', onVisible)
    const opts = { capture: true, passive: true } as const
    for (const e of ['pointerdown', 'keydown', 'input', 'wheel'] as const) window.addEventListener(e, onActive, opts)
    k.resume()
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      for (const e of ['pointerdown', 'keydown', 'input', 'wheel'] as const) window.removeEventListener(e, onActive, opts)
      // Without this the sign-in page kept a phone's screen on for as long as
      // it was open, and on another page an idle preference dropped the lock
      // while somebody was using it, nothing left listening for them.
      k.pause()
    }
  }, [])
}
