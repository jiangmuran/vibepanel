import type { SystemDisk, SystemSample } from '../../protocol/wire'

/**
 * The disks a sample describes: its list, or the data directory's disk
 * alone while the list is still being read (the sampler fills it in the
 * background, so the first sample after a start has none).
 */
export function disksOf(s: SystemSample): SystemDisk[] {
  if (s.disks && s.disks.length > 0) return s.disks
  if (s.diskTotal <= 0) return []
  return [
    {
      mount: s.diskPath,
      device: '',
      fsType: '',
      total: s.diskTotal,
      free: s.diskFree,
      readRate: null,
      writeRate: null,
      roles: ['data'],
      projects: 0,
    },
  ]
}

export function usedPct(d: SystemDisk): number | null {
  return d.total > 0 ? ((d.total - d.free) / d.total) * 100 : null
}

/**
 * The fullest disk, which is the one the corner shows.
 *
 * The corner has one row for disks and a full disk is the failure it is
 * there for, so it shows the worst of them rather than the data directory's:
 * a project disk at 98% beside a data disk at 40% read as "40%, fine".
 */
export function fullest(s: SystemSample): { disk: SystemDisk; pct: number } | null {
  let best: { disk: SystemDisk; pct: number } | null = null
  for (const d of disksOf(s)) {
    const pct = usedPct(d)
    if (pct === null) continue
    if (!best || pct > best.pct) best = { disk: d, pct }
  }
  return best
}

/**
 * The busiest single core, when it says something the total does not: one
 * core at 90% or more while the machine as a whole is under half. That is a
 * single-threaded job pinned flat out -- a build step, a runaway loop -- and
 * on eighteen cores it moves the total by five points, which reads as idle.
 */
export function pinnedCore(s: SystemSample): number | null {
  const cores = s.corePercents ?? []
  if (cores.length < 2 || s.cpuPercent === null) return null
  const max = Math.max(...cores)
  return max >= 90 && s.cpuPercent < 50 ? max : null
}

/** A mount point short enough for the corner: "/", "data", "big disk". */
export function shortMount(mount: string): string {
  if (mount === '/' || mount === '') return '/'
  const parts = mount.replace(/\/+$/, '').split('/')
  return parts[parts.length - 1] || mount
}
