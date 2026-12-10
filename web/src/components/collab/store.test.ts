import { afterEach, describe, expect, it, vi } from 'vitest'

import { api } from '../../protocol/api'
import { forSession, refreshCollab, setCollabForTest } from './store'
import type { Proposal, Seat } from './store'

function seat(id: string, sessionId: string): Seat {
  return {
    id,
    sessionId,
    level: 'view',
    label: '',
    hasCode: false,
    device: '',
    onlyOnline: false,
    claimBy: 0,
    expiresAt: 0,
    createdAt: 0,
    claimedAt: 0,
    lastSeenAt: 0,
    here: false,
  asking: false,
  driving: false,
  }
}

function proposal(id: string, sessionId: string): Proposal {
  return { id, seatId: 's', sessionId, text: 'x', state: 'pending', createdAt: 0, label: '' }
}

afterEach(() => {
  vi.restoreAllMocks()
  setCollabForTest({ seats: [], proposals: [] })
})

describe('the collab list', () => {
  it('splits by session', () => {
    const all = { seats: [seat('a', 's1'), seat('b', 's2')], proposals: [proposal('p', 's2')] }
    expect(forSession(all, 's1').seats.map((s) => s.id)).toEqual(['a'])
    expect(forSession(all, 's1').proposals).toEqual([])
    expect(forSession(all, 's2').proposals.map((p) => p.id)).toEqual(['p'])
  })

  // An action's refresh that joined a fetch already under way was answered
  // with the list from before the action: a removed person came back.
  it('answers a refresh with a fetch that started after it', async () => {
    const answers: Array<(v: unknown) => void> = []
    const spy = vi.spyOn(api, 'collabList').mockImplementation(
      () => new Promise((resolve) => answers.push(resolve)) as never,
    )
    const first = refreshCollab()
    const second = refreshCollab()
    const third = refreshCollab()
    expect(spy).toHaveBeenCalledTimes(1)
    answers[0]({ seats: [seat('old', 's1')], proposals: [] })
    await first
    // The two that came during the first share one more fetch.
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2))
    let settled = false
    void second.then(() => (settled = true))
    await Promise.resolve()
    expect(settled).toBe(false)
    answers[1]({ seats: [], proposals: [] })
    await second
    await third
    expect(spy).toHaveBeenCalledTimes(2)
  })
})
