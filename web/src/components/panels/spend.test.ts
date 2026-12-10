import { describe, expect, it } from 'vitest'

import type { TokenUsage, UsageDay } from '../../protocol/wire'
import {
  axisTicks,
  unreadableSources,
  dayBefore,
  dayPoints,
  dayValue,
  daySeries,
  pace,
  projectFigures,
  rank,
  shortDay,
  sinceFirst,
  toolShares,
  windowValue,
} from './spend'

/** A day row, with the four token columns spelled out. */
function day(d: string, over: Partial<UsageDay> = {}): UsageDay {
  return { day: d, input: 10, output: 1, cacheRead: 100, cacheWrite: 5, requests: 2, ...over }
}

/** Everything one of the rows above costs: 10 + 1 + 100 + 5. */
const PER_DAY = 116

const usage = (over: Partial<TokenUsage> = {}): TokenUsage => ({
  scannedAt: 1_700_000_000,
  scanning: false,
  passMs: 12,
  passError: '',
  sources: [],
  today: '2026-03-10',
  from: '2026-02-09',
  to: '2026-03-10',
  days: 30,
  countCacheReads: true,
  total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 },
  byDay: [],
  byDayModel: [],
  heatmap: [],
  byMonth: [],
  byTool: [],
  byModel: [],
  projects: [],
  sessions: [],
  sessionCount: 0,
  sessionLimit: 100,
  ...over,
})

describe('the day before', () => {
  it('walks back through a month boundary', () => {
    expect(dayBefore('2026-03-01', 1)).toBe('2026-02-28')
    expect(dayBefore('2026-03-10', 6)).toBe('2026-03-04')
  })

  it('walks back through a leap day and a year', () => {
    expect(dayBefore('2024-03-01', 1)).toBe('2024-02-29')
    expect(dayBefore('2026-01-01', 1)).toBe('2025-12-31')
  })

  it('answers nothing for a date it cannot read', () => {
    // Every caller reads the empty string as "no window". A window starting at
    // the epoch would quietly total the whole payload and call it this week.
    for (const bad of ['', 'today', '2026-03', 'xxxx-yy-zz']) {
      expect(dayBefore(bad, 7), bad).toBe('')
    }
  })
})

describe('a window of days', () => {
  const days = [
    day('2026-03-04'),
    day('2026-03-05'),
    day('2026-03-09'),
    day('2026-03-10'),
  ]

  it('is closed at the near end', () => {
    // Seven days ending on the 10th reaches back to the 4th, inclusive.
    expect(windowValue(days, '2026-03-10', 7, 'total')).toBe(PER_DAY * 4)
  })

  it('leaves out a day older than the window', () => {
    // Three days reaches back to the 8th, so the 4th and the 5th are out. A
    // payload's range is longer than this window by design, and counting all
    // of it is how "this week" becomes "this month".
    expect(windowValue(days, '2026-03-10', 3, 'total')).toBe(PER_DAY * 2)
  })

  it('leaves out a day the server has not reached', () => {
    // A browser clock a day ahead of the server's, or a row from a machine in
    // another timezone. Tomorrow has not happened.
    const withFuture = [...days, day('2026-03-11')]
    expect(windowValue(withFuture, '2026-03-10', 7, 'total')).toBe(PER_DAY * 4)
  })

  it('is zero rather than everything when the date is unreadable', () => {
    expect(windowValue(days, 'not-a-date', 7, 'total')).toBe(0)
  })

  it('answers for one day too', () => {
    expect(dayValue(days, '2026-03-10', 'total')).toBe(PER_DAY)
    expect(dayValue(days, '2026-03-06', 'total')).toBe(0)
  })
})

describe('this project', () => {
  const data = usage({
    projects: [
      { id: 'p1', name: 'One', path: '', input: 1, output: 2, cacheRead: 3, cacheWrite: 4, requests: 5 },
    ],
  })

  it('is the row for the project that is selected, as both readings', () => {
    expect(projectFigures(data, 'p1')).toEqual({ total: 10, output: 2 })
  })

  it('is nothing at all when no project is selected', () => {
    expect(projectFigures(data, null)).toBeNull()
    expect(projectFigures(data, '')).toBeNull()
  })

  it('is nothing rather than zero for a project the range never saw', () => {
    expect(projectFigures(data, 'p2')).toBeNull()
  })
})

describe('who spent it', () => {
  const data = usage({
    byTool: [
      { tool: 'codex', input: 10, output: 0, cacheRead: 0, cacheWrite: 0, requests: 1, files: 1, skipped: 0, problems: 0, problem: '' },
      { tool: 'claude', input: 30, output: 0, cacheRead: 0, cacheWrite: 0, requests: 1, files: 1, skipped: 0, problems: 0, problem: '' },
      { tool: 'opencode', input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0, files: 0, skipped: 0, problems: 0, problem: '' },
    ],
  })

  it('is largest first, so the bar and the legend read in one order', () => {
    expect(toolShares(data).map((t) => t.tool)).toEqual(['claude', 'codex'])
  })

  it('drops a tool that spent nothing', () => {
    // A legend entry reading 0% says nothing, and a segment too small to see is
    // a segment nobody can aim at.
    expect(toolShares(data).map((t) => t.tool)).not.toContain('opencode')
  })

  it('divides the bar between the tools and nothing else', () => {
    const shares = toolShares(data)
    expect(shares.reduce((n, t) => n + t.share, 0)).toBeCloseTo(1, 9)
    expect(shares[0].share).toBeCloseTo(0.75, 9)
  })

  it('draws no bar at all when nothing was spent', () => {
    // Rather than four equal segments of nothing, which reads as a machine
    // where every agent is equally busy.
    expect(toolShares(usage({ byTool: [] }))).toEqual([])
    expect(toolShares(usage({ byTool: [data.byTool[2]] }))).toEqual([])
  })
})

describe('what was produced', () => {
  const days = [day('2026-03-09'), day('2026-03-10')]

  it('is the output column and not the total', () => {
    expect(windowValue(days, '2026-03-10', 30, 'output')).toBe(2)
    expect(windowValue(days, '2026-03-10', 30, 'total')).toBe(PER_DAY * 2)
  })

  it('is zero rather than everything when the date is unreadable', () => {
    expect(windowValue(days, '', 30, 'output')).toBe(0)
  })
})

describe('the day series behind the sparkline', () => {
  const days = [
    { day: '2026-08-20', input: 1, output: 0, cacheRead: 0, cacheWrite: 0, requests: 1 },
    // 21st absent: a day with nothing on it is not in byDay at all.
    { day: '2026-08-22', input: 3, output: 0, cacheRead: 0, cacheWrite: 0, requests: 1 },
  ]

  it('is oldest first, so a line reads left to right', () => {
    expect(daySeries(days, '2026-08-22', 3)).toEqual([1, 0, 3])
  })

  it('fills a quiet day with zero rather than closing the gap', () => {
    // Joining the 20th to the 22nd draws two days as one step and hides the
    // day off, which is the shape somebody opens a chart to see.
    const s = daySeries(days, '2026-08-22', 3)
    expect(s).toHaveLength(3)
    expect(s[1]).toBe(0)
  })

  it('is all zeros where nothing has been recorded', () => {
    expect(daySeries([], '2026-08-22', 4)).toEqual([0, 0, 0, 0])
  })
})

describe('the two readings', () => {
  const days = [day('2026-03-09', { output: 7 }), day('2026-03-10', { output: 3 })]
  it('reads a day and a window as total or output', () => {
    expect(dayValue(days, '2026-03-10', 'total')).toBe(10 + 3 + 100 + 5)
    expect(dayValue(days, '2026-03-10', 'output')).toBe(3)
    expect(dayValue(days, '2026-03-01', 'output')).toBe(0)
    expect(windowValue(days, '2026-03-10', 2, 'output')).toBe(10)
    expect(windowValue(days, '2026-03-10', 1, 'output')).toBe(3)
  })

  it('fills the chart\'s gaps with zero days, oldest first', () => {
    const points = dayPoints([day('2026-03-08', { output: 4 })], '2026-03-10', 3, 'output')
    expect(points).toEqual([
      { day: '2026-03-08', value: 4 },
      { day: '2026-03-09', value: 0 },
      { day: '2026-03-10', value: 0 },
    ])
  })
})

describe('today against the average', () => {
  it('leaves today and empty days out of the average', () => {
    const p = pace(
      [
        { day: '2026-03-07', value: 10 },
        { day: '2026-03-08', value: 0 },
        { day: '2026-03-09', value: 30 },
        { day: '2026-03-10', value: 40 },
      ],
      '2026-03-10',
    )
    expect(p).toEqual({ average: 20, ratio: 2 })
  })

  it('has no answer with nothing before today', () => {
    expect(pace([{ day: '2026-03-10', value: 9 }], '2026-03-10')).toBeNull()
  })
})

describe('the chart\'s edges', () => {
  const pts = (vals: number[]) => vals.map((value, i) => ({ day: `d${i}`, value }))

  it('cuts the days before the first reading', () => {
    expect(sinceFirst(pts([0, 0, 0, 5, 0, 6]), 2).map((p) => p.value)).toEqual([5, 0, 6])
  })

  it('keeps the minimum when the first reading is recent', () => {
    expect(sinceFirst(pts([0, 0, 0, 0, 0, 6]), 3)).toHaveLength(3)
  })

  it('leaves a series with no readings alone', () => {
    expect(sinceFirst(pts([0, 0, 0]), 2)).toHaveLength(3)
  })

  it('puts dates at both ends and evenly between', () => {
    expect(axisTicks(30, 6)).toEqual([0, 6, 12, 17, 23, 29])
    expect(axisTicks(3, 6)).toEqual([0, 1, 2])
    expect(axisTicks(1, 6)).toEqual([0])
    expect(axisTicks(0, 6)).toEqual([])
    expect(shortDay('2026-09-04')).toBe('9/4')
  })
})

describe('a ranking', () => {
  const t = (output: number, cacheRead: number) => ({ input: 0, output, cacheRead, cacheWrite: 0, requests: 1 })
  const rows = [
    { key: 'a', label: 'a', hint: '', t: t(1, 900) },
    { key: 'b', label: 'b', hint: '', t: t(9, 100) },
    { key: 'c', label: 'c', hint: '', t: t(0, 0) },
  ]

  it('orders by the reading asked for and drops what spent nothing', () => {
    expect(rank(rows, 'total').map((r) => r.key)).toEqual(['a', 'b'])
    expect(rank(rows, 'output').map((r) => r.key)).toEqual(['b', 'a'])
  })

  it('gives each row its share of that reading', () => {
    const out = rank(rows, 'output')
    expect(out[0].share).toBeCloseTo(0.9)
    expect(out[1].share).toBeCloseTo(0.1)
    expect(out[0].total).toBe(109)
  })
})

describe('unreadableSources', () => {
  const src = (tool: string, found: boolean, absent: boolean) => ({ tool, found, absent })
  it('warns about an agent that is there and could not be read, not one that is not installed', () => {
    const got = unreadableSources([
      src('claude', true, false),
      src('hermes', false, true),
      src('pi', false, true),
      src('codex', false, false),
    ])
    expect(got.map((s) => s.tool)).toEqual(['codex'])
  })
})
