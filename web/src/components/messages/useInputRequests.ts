import { useCallback, useEffect, useRef, useState } from 'react'

import { api } from '../../protocol/api'
import type { InputRequest } from '../../protocol/wire'
import { notifyOnInputRequest } from '../../notify'

/**
 * Sessions asking to type into another (docs/messages.md): the waiting ones
 * from the server, and ones that stopped waiting kept until their card has
 * said so. The list is asked for, by cookie; the socket's inputRequest event
 * says only that it changed, and whoever owns the socket calls refresh on
 * it. Used by the panel and by the messages page, which is a root of its
 * own and was a page where a request could not be seen.
 */
export function useInputRequests() {
  const [requests, setRequests] = useState<InputRequest[]>([])
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set())
  const seen = useRef<Set<string>>(new Set())
  const current = useRef<InputRequest[]>([])
  useEffect(() => {
    current.current = requests
  }, [requests])
  const refresh = useCallback(
    () =>
      void api
        .listInputRequests()
        .then((l) => {
          const live = new Set(l.pending.map((q) => q.id))
          const left = current.current.filter((q) => !live.has(q.id))
          for (const q of l.pending) {
            if (!seen.current.has(q.id)) notifyOnInputRequest(q, document.hasFocus())
            seen.current.add(q.id)
          }
          setGone(new Set(left.map((q) => q.id)))
          setRequests([...l.pending, ...left])
        })
        .catch(() => {}),
    [],
  )
  useEffect(() => {
    const first = window.setTimeout(refresh, 0)
    return () => window.clearTimeout(first)
  }, [refresh])
  const done = useCallback((id: string) => setRequests((list) => list.filter((x) => x.id !== id)), [])
  return { requests, gone, done, refresh }
}
