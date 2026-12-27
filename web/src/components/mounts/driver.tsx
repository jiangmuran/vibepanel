// Keeps this tab serving the folders this browser mounted. In the main
// bundle because it runs from the first paint; the serving code itself
// (host.ts, serve.ts) is fetched only once there is a folder of this
// browser's to serve, which for most panels is never.

import { useEffect } from 'react'

import { api } from '../../protocol/api'

/** The event a list fires when it changed something (host.ts mountsChanged). */
export const MOUNTS_CHANGED = 'vp-mounts-changed'

/** Polls the list: ten seconds while this browser serves a folder, a minute otherwise. */
export function MountsDriver() {
  useEffect(() => {
    let stop = false
    let loaded = false
    let timer: ReturnType<typeof setTimeout>
    const tick = async () => {
      let mine = false
      try {
        const list = (await api.mounts()).mounts
        mine = list.some((m) => m.mine && m.kind === 'live' && m.state !== 'ended')
        // Once loaded, the host hears every list, so it stops what ended.
        if (mine || loaded) {
          loaded = true
          ;(await import('./host')).reconcileMounts(list)
        }
      } catch {
        /* the panel restarting; the next tick tries again */
      }
      if (!stop) timer = setTimeout(tick, mine ? 10_000 : 60_000)
    }
    void tick()
    const again = () => {
      clearTimeout(timer)
      void tick()
    }
    window.addEventListener(MOUNTS_CHANGED, again)
    return () => {
      stop = true
      clearTimeout(timer)
      window.removeEventListener(MOUNTS_CHANGED, again)
    }
  }, [])
  return null
}
