import { KeyRound, Monitor, Smartphone, SquareTerminal } from 'lucide-react'

import type { Device } from '../../protocol/wire'
import { isPhone } from './words'

/**
 * What kind of thing it is, as a shape: a screen, a phone, a key, a prompt.
 * Four silhouettes, so the list reads without its words and without colour.
 */
export function DeviceIcon({ device: d, size = 28 }: { device: Device; size?: number }) {
  const Icon = d.kind === 'cli' ? SquareTerminal : d.kind === 'api' ? KeyRound : isPhone(d) ? Smartphone : Monitor
  return (
    <span
      aria-hidden="true"
      className="vp-device-tile grid shrink-0 place-items-center rounded-vp text-ink-2"
      style={{ width: size, height: size }}
    >
      <Icon size={Math.round(size * 0.52)} strokeWidth={1.75} />
    </span>
  )
}
