/** Chart arithmetic, apart from the drawing so it is tested on its own. */

/** About five steps of 1, 2 or 5 times a power of ten covering [lo, hi]. */
export function niceScale(lo: number, hi: number, steps = 5): { min: number; max: number; step: number } {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { min: 0, max: 1, step: 0.2 }
  if (lo === hi) {
    if (lo === 0) return { min: 0, max: 1, step: 0.2 }
    lo = Math.min(0, lo)
    hi = Math.max(0, hi)
  }
  const raw = (hi - lo) / steps
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag
  const min = Math.floor(lo / step) * step
  const max = Math.ceil(hi / step) * step
  // Values near the largest double: hi - lo, or the rounding, is infinite,
  // and a tick loop from a finite min to an infinite max never ends.
  if (!Number.isFinite(min) || !Number.isFinite(max) || !(step > 0) || !Number.isFinite((max - min) / step)) return { min: 0, max: 1, step: 0.2 }
  return { min, max, step }
}
