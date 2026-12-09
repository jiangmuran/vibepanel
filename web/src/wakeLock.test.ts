import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ScreenKeeper, defaultScreenPreference, parseScreenPreference } from './wakeLock'
import type { ScreenEnv } from './wakeLock'

/**
 * The keeper against a browser made of three fields.
 *
 * What goes wrong with a wake lock is invisible from the desk it is written
 * at: the lock goes when the page is hidden and the screen then sleeps on the
 * next trip to another app, minutes later, on a phone. Each of these is one of
 * those minutes, run in a millisecond.
 */
class FakeLock {
  held: FakeSentinel[] = []
  asked = 0
  refuse = false
  request() {
    this.asked++
    if (this.refuse) return Promise.reject(new Error('NotAllowedError'))
    const s = new FakeSentinel()
    this.held.push(s)
    return Promise.resolve(s)
  }
  live() {
    return this.held.filter((s) => !s.released).length
  }
}

class FakeSentinel {
  released = false
  private fns: (() => void)[] = []
  addEventListener(_: 'release', fn: () => void) {
    this.fns.push(fn)
  }
  release() {
    if (!this.released) {
      this.released = true
      for (const f of this.fns) f()
    }
    return Promise.resolve()
  }
}

let lock: FakeLock
let hidden: boolean
let env: ScreenEnv

/** Lets the request promise settle. */
const settle = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => {
  vi.useFakeTimers()
  lock = new FakeLock()
  hidden = false
  env = { wakeLock: lock, secure: true, hidden: () => hidden }
})

afterEach(() => {
  vi.useRealTimers()
})

describe('always on', () => {
  it('holds the lock while the page is visible', async () => {
    const k = new ScreenKeeper(env, 'always')
    k.apply()
    await settle()
    expect(k.status).toBe('held')
    expect(lock.live()).toBe(1)
  })

  it('asks again when the page comes back, because the browser dropped it', async () => {
    const k = new ScreenKeeper(env, 'always')
    k.apply()
    await settle()
    // What the browser does on hiding: release the lock, then tell the page.
    hidden = true
    await lock.held[0].release()
    k.visibility()
    expect(k.status).toBe('hidden')
    hidden = false
    k.visibility()
    await settle()
    expect(k.status).toBe('held')
    expect(lock.asked).toBe(2)
    expect(lock.live()).toBe(1)
  })

  it('never holds a lock that arrived after the page was hidden', async () => {
    const k = new ScreenKeeper(env, 'always')
    k.apply()
    hidden = true
    await settle()
    expect(lock.live()).toBe(0)
    expect(k.status).toBe('hidden')
  })

  it('does not stay held through an idle stretch', async () => {
    const k = new ScreenKeeper(env, 'always')
    k.apply()
    await settle()
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000)
    expect(k.status).toBe('held')
  })

  it('reports a refusal and does not ask in a loop', async () => {
    lock.refuse = true
    const k = new ScreenKeeper(env, 'always')
    k.apply()
    await settle()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(k.status).toBe('refused')
    expect(lock.asked).toBe(1)
  })
})

describe('until some minutes without interaction', () => {
  it('lets go after the minutes and takes it back on the next touch', async () => {
    const k = new ScreenKeeper(env, 15)
    k.apply()
    await settle()
    expect(k.status).toBe('held')
    await vi.advanceTimersByTimeAsync(14 * 60_000)
    expect(k.status).toBe('held')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(k.status).toBe('idle')
    expect(lock.live()).toBe(0)
    k.activity()
    await settle()
    expect(k.status).toBe('held')
    expect(lock.live()).toBe(1)
  })

  it('restarts the count on every interaction', async () => {
    const k = new ScreenKeeper(env, 5)
    k.apply()
    await settle()
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(4 * 60_000)
      k.activity()
    }
    expect(k.status).toBe('held')
    expect(lock.asked).toBe(1)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(k.status).toBe('idle')
  })
})

describe('follow the system', () => {
  it('asks for nothing and lets go of what it had', async () => {
    const k = new ScreenKeeper(env, 'always')
    k.apply()
    await settle()
    k.setPreference('system')
    expect(k.status).toBe('off')
    expect(lock.live()).toBe(0)
    k.activity()
    k.visibility()
    await settle()
    expect(lock.asked).toBe(1)
  })
})

describe('where there is no wake lock', () => {
  it('says https is missing when that is the reason', () => {
    const k = new ScreenKeeper({ secure: false, hidden: () => false }, 'always')
    k.apply()
    expect(k.status).toBe('insecure')
  })

  it('says the browser has none when it is secure and still has none', () => {
    const k = new ScreenKeeper({ secure: true, hidden: () => false }, 'always')
    k.apply()
    expect(k.status).toBe('unsupported')
  })

  it('still says off when nothing was wanted', () => {
    const k = new ScreenKeeper({ secure: false, hidden: () => false }, 'system')
    k.apply()
    expect(k.status).toBe('off')
  })
})

describe('the stored preference', () => {
  it('defaults to on for touch and to the system for a mouse', () => {
    expect(defaultScreenPreference(true)).toBe('always')
    expect(defaultScreenPreference(false)).toBe('system')
    expect(parseScreenPreference(null, true)).toBe('always')
    expect(parseScreenPreference(null, false)).toBe('system')
  })

  it('reads what it writes and refuses what it does not offer', () => {
    expect(parseScreenPreference('15', false)).toBe(15)
    expect(parseScreenPreference('system', true)).toBe('system')
    expect(parseScreenPreference('always', false)).toBe('always')
    expect(parseScreenPreference('7', false)).toBe('system')
    expect(parseScreenPreference('forever', true)).toBe('always')
  })
})

describe('what the audit found', () => {
  it('does not ask again on every keystroke after a refusal', async () => {
    lock.refuse = true
    const k = new ScreenKeeper(env, 5)
    k.apply()
    await settle()
    for (let i = 0; i < 10; i++) k.activity()
    await settle()
    expect(lock.asked).toBe(1)
    expect(k.status).toBe('refused')
    // The page coming back is a fresh chance.
    lock.refuse = false
    k.visibility()
    await settle()
    expect(k.status).toBe('held')
  })

  it('says off, not refused, when the preference changed while the request was out', async () => {
    lock.refuse = true
    const k = new ScreenKeeper(env, 'always')
    k.apply()
    k.setPreference('system')
    await settle()
    expect(k.status).toBe('off')
  })

  it('names a lock the browser took back while visible as refused, not hidden', async () => {
    const k = new ScreenKeeper(env, 'always')
    k.apply()
    await settle()
    await lock.held[0].release()
    expect(k.status).toBe('refused')
  })

  it('counts coming back to the page as using it', async () => {
    const k = new ScreenKeeper(env, 5)
    k.apply()
    await settle()
    hidden = true
    k.visibility()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    hidden = false
    k.visibility()
    await settle()
    expect(k.status).toBe('held')
  })

  it('lets go when the app is gone', async () => {
    const k = new ScreenKeeper(env, 'always')
    k.apply()
    await settle()
    k.pause()
    expect(lock.live()).toBe(0)
    expect(k.status).toBe('off')
  })

  it('releases an in-flight request immediately if pause() ran before it resolved, and re-acquires on resume()', async () => {
    let resolvePending!: (s: FakeSentinel) => void
    const deferredLock = {
      request: () =>
        new Promise<FakeSentinel>((resolve) => {
          resolvePending = resolve
        }),
    }
    const k = new ScreenKeeper({ wakeLock: deferredLock, secure: true, hidden: () => false }, 'always')
    k.resume()
    expect(k.status).toBe('requesting')

    // Unmount/sign-out pauses the keeper while request('screen') is still in flight.
    k.pause()
    expect(k.status).toBe('off')

    const late = new FakeSentinel()
    resolvePending(late)
    await settle()
    expect(late.released).toBe(true)
    expect(k.status).toBe('off')

    // Re-mounting calls resume() and acquires a fresh lock.
    const next = new FakeSentinel()
    k.resume()
    resolvePending(next)
    await settle()
    expect(next.released).toBe(false)
    expect(k.status).toBe('held')
  })
})
