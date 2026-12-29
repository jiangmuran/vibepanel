import { useEffect, useState } from 'react'
import { MessagesSquare } from 'lucide-react'

import { t } from '../../i18n'
import { api } from '../../protocol/api'
import type { PanelSocket } from '../../protocol/socket'
import { MESSAGES_PATH } from '../../routes'

/**
 * The way into what sessions wrote to you, in the panel's header, when
 * something is waiting there. A toast says a message arrived and is gone in
 * seconds; without this a panel loaded afterwards showed nothing at all, and
 * the only door was a session's title card.
 */
export function MessagesBadge({ socket }: { socket: PanelSocket }) {
  const [unread, setUnread] = useState(0)
  useEffect(() => {
    let timer = 0
    let alive = true
    const load = () => {
      api
        .messageGraph()
        .then((g) => {
          if (alive) setUnread(g.unread)
        })
        .catch(() => {})
    }
    const first = window.setTimeout(load, 0)
    // Only messages change the count; a burst of them is one fetch.
    const off = socket.onMessage(() => {
      window.clearTimeout(timer)
      timer = window.setTimeout(load, 400)
    })
    return () => {
      alive = false
      off()
      window.clearTimeout(first)
      window.clearTimeout(timer)
    }
  }, [socket])
  if (unread <= 0) return null
  const label = t('msg.badge', { n: unread })
  return (
    <a href={MESSAGES_PATH} data-testid="messages-badge" title={label} aria-label={label} className="vp-control relative">
      <MessagesSquare size={15} aria-hidden="true" />
      <span className="tabular absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-accent px-1 text-center text-vp-xs leading-4 font-medium text-accent-ink">
        {unread > 9 ? '9+' : unread}
      </span>
    </a>
  )
}
