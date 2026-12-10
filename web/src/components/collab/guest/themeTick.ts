import { useEffect, useState } from 'react'

/**
 * A number that changes whenever the theme on screen does: a choice made
 * here, or the system turning dark at sunset. The terminal reads its colours
 * once, so it is told again on each change.
 */
export function useThemeTick(): number {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const bump = () => setTick((n) => n + 1)
    const mo = new MutationObserver(bump)
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', bump)
    return () => {
      mo.disconnect()
      mq.removeEventListener('change', bump)
    }
  }, [])
  return tick
}
