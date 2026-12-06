import { describe, expect, it } from 'vitest'

import type { SystemDisk, SystemSample } from '../../protocol/wire'
import { disksOf, fullest, pinnedCore, shortMount } from './disks'

const GiB = 1024 ** 3

const disk = (mount: string, total: number, free: number, roles: string[] = []): SystemDisk => ({
  mount,
  device: '',
  fsType: '',
  total: total * GiB,
  free: free * GiB,
  readRate: null,
  writeRate: null,
  roles,
  projects: 0,
})

const sample = (over: Partial<SystemSample>): SystemSample =>
  ({ cpuPercent: 10, corePercents: [], diskTotal: 100 * GiB, diskFree: 60 * GiB, diskPath: '/data', ...over }) as SystemSample

describe('the corner shows the fullest disk', () => {
  it('picks the fullest, not the data directory', () => {
    const s = sample({ disks: [disk('/', 100, 60, ['data']), disk('/mnt/projects', 1000, 20)] })
    const f = fullest(s)
    expect(f?.disk.mount).toBe('/mnt/projects')
    expect(Math.round(f?.pct ?? 0)).toBe(98)
  })

  it('falls back to the data directory before the list is read', () => {
    expect(disksOf(sample({ disks: [] }))[0]?.mount).toBe('/data')
    expect(Math.round(fullest(sample({ disks: null }))?.pct ?? 0)).toBe(40)
    expect(fullest(sample({ disks: null, diskTotal: 0 }))).toBeNull()
  })
})

describe('a core pinned while the machine looks idle', () => {
  it('is named when one core is flat out and the total is low', () => {
    const cores = Array.from({ length: 18 }, (_, i) => (i === 7 ? 100 : 1))
    expect(pinnedCore(sample({ cpuPercent: 6, corePercents: cores }))).toBe(100)
  })

  it('is not when the machine is busy anyway, or no core is pinned', () => {
    expect(pinnedCore(sample({ cpuPercent: 70, corePercents: [100, 60, 50, 70] }))).toBeNull()
    expect(pinnedCore(sample({ cpuPercent: 20, corePercents: [40, 10, 20, 10] }))).toBeNull()
    expect(pinnedCore(sample({ cpuPercent: null, corePercents: [100, 0] }))).toBeNull()
  })
})

describe('a mount point in the corner', () => {
  it('is its last part', () => {
    expect(shortMount('/')).toBe('/')
    expect(shortMount('/mnt/big disk')).toBe('big disk')
    expect(shortMount('/data/')).toBe('data')
  })
})
