import { useSyncExternalStore } from 'react'

import { api } from '../../protocol/api'
import type { PanelSocket } from '../../protocol/socket'

/**
 * Who each session is shared with, and what is waiting for the owner: the
 * owner's side of docs/collab.md.
 *
 * One list for the whole panel, fetched from /api/collab and fetched again
 * whenever the server says something changed (the socket's `collab` event),
 * when the socket comes back, and once a minute so "5 min ago" stays true.
 * Small by construction -- the server caps it at fifty seats -- so there is
 * nothing to gain from a per-session request.
 */

export type Level = 'view' | 'keys' | 'propose' | 'drive'

export const LEVELS: Level[] = ['view', 'keys', 'propose', 'drive']

export interface Seat {
  id: string
  sessionId: string
  level: Level
  label: string
  hasCode: boolean
  device: string
  onlyOnline: boolean
  claimBy: number
  expiresAt: number
  createdAt: number
  /** 0 until somebody opens the invite. */
  claimedAt: number
  lastSeenAt: number
  /** The guest has the screen open now. */
  here: boolean
  /** A takeover request waits for the owner. */
  asking: boolean
  /** The guest holds the grid by the owner's leave. */
  driving: boolean
}

export interface Proposal {
  id: string
  seatId: string
  sessionId: string
  text: string
  state: 'pending' | 'sent' | 'rejected'
  createdAt: number
  label: string
}

export interface Invite {
  seat: Seat
  /** `/c/#<token>`: shown once, never stored. */
  path: string
  /** Six digits, or "" when none was asked for. */
  code: string
}

interface Shared {
  seats: Seat[]
  proposals: Proposal[]
}

const EMPTY: Shared = { seats: [], proposals: [] }

let state: Shared = EMPTY
const listeners = new Set<() => void>()

function emit(next: Shared) {
  state = next
  for (const l of listeners) l()
}

let inflight: Promise<void> | null = null
let queued: Promise<void> | null = null

/**
 * Fetches the list. The promise settles after a fetch that *started after*
 * the call: an action's `.then(refreshCollab)` that joined a fetch already in
 * flight would otherwise be answered with the list from before the action,
 * and a removed row would come back for a minute. Calls that overlap share
 * one follow-up fetch rather than one each.
 */
export function refreshCollab(): Promise<void> {
  if (!inflight) {
    inflight = api
      .collabList<Shared>()
      .then((next) => emit({ seats: next.seats ?? [], proposals: next.proposals ?? [] }))
      .catch(() => {
        /* signed out, or the panel is restarting: the next event retries */
      })
      .finally(() => {
        inflight = null
      })
    return inflight
  }
  if (!queued) {
    queued = inflight.then(() => {
      queued = null
      return refreshCollab()
    })
  }
  return queued
}

/** Starts following the list. Returns the stop function useEffect wants. */
export function followCollab(socket: PanelSocket): () => void {
  void refreshCollab()
  const offEvent = socket.onCollab(() => void refreshCollab())
  const offStatus = socket.onStatus((s) => {
    if (s === 'open') void refreshCollab()
  })
  const timer = window.setInterval(() => void refreshCollab(), 60_000)
  return () => {
    offEvent()
    offStatus()
    clearInterval(timer)
  }
}

function subscribe(l: () => void) {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

export function useCollab(): Shared {
  return useSyncExternalStore(subscribe, () => state, () => state)
}

/** One session's seats and waiting proposals. */
export function forSession(all: Shared, sessionId: string): Shared {
  return {
    seats: all.seats.filter((s) => s.sessionId === sessionId),
    proposals: all.proposals.filter((p) => p.sessionId === sessionId),
  }
}

export type Expiry = 'hour' | 'day' | 'week'

export const collab = {
  invite: (sessionId: string, body: { level: Level; expiry: Expiry; label: string; code: boolean; onlyOnline: boolean }) =>
    api.collabInvite<Invite>(sessionId, body).then((inv) => {
      void refreshCollab()
      return inv
    }),
  setLevel: (seatId: string, level: Level) => api.collabPatchSeat<Seat>(seatId, { level }).then(() => refreshCollab()),
  setOnlyOnline: (seatId: string, onlyOnline: boolean) =>
    api.collabPatchSeat<Seat>(seatId, { onlyOnline }).then(() => refreshCollab()),
  revoke: (seatId: string) => api.collabRevoke(seatId).then(() => refreshCollab()),
  revokeAll: () => api.collabRevokeAll().then(() => refreshCollab()),
  approve: (id: string) => api.collabDecide<Proposal>(id, 'approve').then(() => refreshCollab()),
  reject: (id: string) => api.collabDecide<Proposal>(id, 'reject').then(() => refreshCollab()),
  takeover: (seatId: string, action: 'allow' | 'deny' | 'end') =>
    api.collabTakeover(seatId, action).then(() => refreshCollab()),
}

let cardFor: string | null = null

/**
 * Which session's card is open, if any. A toast about that session would
 * say what the open card already shows, and on a phone it lands on the
 * sheet, over the row it is about.
 */
export function setCollabCardOpen(sessionId: string | null) {
  cardFor = sessionId
}

export function collabCardOpen(): string | null {
  return cardFor
}

/** For tests and the harness: replace the list without a server. */
export function setCollabForTest(next: Shared) {
  emit(next)
}
