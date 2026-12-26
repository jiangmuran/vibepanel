import { useMemo } from 'react'
import { Bot, KeyRound, Link2, Lock, SquareTerminal, User } from 'lucide-react'

import type { MessageGraph } from '../../protocol/wire'
import { t } from '../../i18n'
import { safeText } from '../text'
import { isEnter } from '../enter'
import { NODE_H, layoutGraph, type LaidEdge } from './layout'

/** What is selected: a party ('owner', 's:<id>', 'program:<id>'), a pair,
 *  or a project's box. */
export type Selection =
  | { kind: 'party'; key: string }
  | { kind: 'pair'; from: string; to: string }
  | { kind: 'project'; id: string }

/**
 * The messages as a picture: projects as boxes, sessions in them, the person
 * above, an arrow per direction of traffic.
 *
 * Shape carries every meaning colour does (red line 4): a refused arrow is
 * dashed and wears ⊘, a rejected one ✕, a queued one is dotted; a session
 * that takes prompt input has a keyboard on it and one that takes nothing a
 * lock; a closed project's box is dashed with a lock in its header.
 */
export function Graph({
  graph,
  width,
  selected,
  onSelect,
}: {
  graph: MessageGraph
  width: number
  selected: Selection
  onSelect: (s: Selection) => void
}) {
  const lay = useMemo(() => layoutGraph(graph, width), [graph, width])
  const sessionOf = useMemo(() => new Map(graph.sessions.map((s) => [s.id, s])), [graph.sessions])
  const isSel = (key: string) => selected.kind === 'party' && selected.key === key
  const nameOf = (key: string) => {
    if (key === 'owner') return t('msg.you')
    return safeText(lay.nodes.find((n) => n.key === key)?.label ?? '') || t('msg.untitled')
  }
  const edgeSel = (e: LaidEdge) =>
    (selected.kind === 'pair' && selected.from === e.from && selected.to === e.to) ||
    (selected.kind === 'party' && (selected.key === e.from || selected.key === e.to))

  return (
    <svg
      data-testid="msg-graph"
      role="group"
      aria-label={t('msg.graphLabel')}
      width={lay.width}
      height={lay.height}
      viewBox={`0 0 ${lay.width} ${lay.height}`}
      className="vp-msg-graph block select-none"
    >
      <defs>
        <marker id="vp-msg-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M 0 1 L 9 5 L 0 9 z" fill="context-stroke" />
        </marker>
      </defs>

      {lay.links.map((l) => (
        <g key={`${l.a}-${l.b}`} className="vp-msg-link" data-testid="msg-link">
          <path d={l.d} fill="none" strokeDasharray="2 5" strokeLinecap="round" />
          <g transform={`translate(${l.mid.x - 9} ${l.mid.y - 9})`}>
            <rect width="18" height="18" rx="9" className="vp-msg-chip" />
            <Link2 x={3} y={3} size={12} aria-hidden="true" />
          </g>
        </g>
      ))}

      {lay.boxes.map((b) => {
        const sel = selected.kind === 'project' && selected.id === b.projectId
        return (
          <g key={b.projectId} data-testid="msg-box" data-project={b.projectId} data-closed={b.closed || undefined}>
            <rect
              x={b.x}
              y={b.y}
              width={b.w}
              height={b.h}
              rx="10"
              className="vp-msg-box"
              data-selected={sel || undefined}
              strokeDasharray={b.closed ? '5 4' : undefined}
            />
            <foreignObject x={b.x} y={b.y} width={b.w} height={30}>
              <button
                type="button"
                data-testid="msg-box-head"
                onClick={() => onSelect({ kind: 'project', id: b.projectId })}
                className="flex h-[30px] w-full min-w-0 items-center gap-1.5 px-3 text-left text-vp-sm font-semibold text-ink-2"
              >
                {b.closed && <Lock size={12} aria-label={t('msg.reach.closed')} className="shrink-0" />}
                <span className="truncate">{safeText(b.name)}</span>
              </button>
            </foreignObject>
            {!lay.nodes.some((n) => n.projectId === b.projectId) && (
              <text x={b.x + 12} y={b.y + 34 + NODE_H / 2} className="vp-msg-none">
                {t('msg.noSessions')}
              </text>
            )}
          </g>
        )
      })}

      {lay.edges.map((e) => {
        const ok = e.delivered > 0
        // Refused only when nothing got through and something was turned
        // away; a conversation that is only waiting is not a refusal.
        const turnedAway = !ok && (e.refused > 0 || e.rejected > 0)
        const dash = turnedAway ? '6 5' : !ok && e.queued > 0 ? '1.5 4' : undefined
        const w = Math.min(4, 1.25 + Math.log2(1 + e.delivered) * 0.6)
        const counts = [
          e.delivered > 0 && `${e.delivered} ${t('msg.status.delivered')}`,
          e.refused > 0 && `${e.refused} ${t('msg.status.refused')}`,
          e.rejected > 0 && `${e.rejected} ${t('msg.status.rejected')}`,
          e.queued > 0 && `${e.queued} ${t('msg.status.queued')}`,
        ].filter(Boolean)
        const open = () => onSelect({ kind: 'pair', from: e.from, to: e.to })
        return (
          <g
            key={e.key}
            data-testid="msg-edge"
            data-from={e.from}
            data-to={e.to}
            data-refused={e.refused || undefined}
            data-selected={edgeSel(e) || undefined}
            className={`vp-msg-edge ${turnedAway ? 'vp-msg-edge-refused' : ''}`}
            role="button"
            tabIndex={0}
            aria-label={`${nameOf(e.from)} → ${nameOf(e.to)}: ${counts.join(', ')}`}
            onClick={open}
            onKeyDown={(ev) => {
              if (isEnter(ev) || ev.key === ' ') {
                ev.preventDefault()
                open()
              }
            }}
          >
            {/* A wide invisible stroke to click, under the drawn one. */}
            <path d={e.d} fill="none" stroke="transparent" strokeWidth={14} />
            <path d={e.d} fill="none" strokeWidth={w} strokeDasharray={dash} markerEnd="url(#vp-msg-arrow)" className="vp-msg-line" />
            <g transform={`translate(${e.mid.x} ${e.mid.y})`}>
              {e.delivered > 1 && (
                <text className="vp-msg-count" textAnchor="middle" dy="-6">
                  {e.delivered}
                </text>
              )}
              {e.refused > 0 && (
                <text className="vp-msg-mark vp-msg-mark-refused" textAnchor="middle" dy="10">
                  ⊘{e.refused > 1 ? e.refused : ''}
                </text>
              )}
              {e.rejected > 0 && (
                <text className="vp-msg-mark vp-msg-mark-refused" textAnchor="middle" dx={e.refused ? 18 : 0} dy="10">
                  ✕{e.rejected > 1 ? e.rejected : ''}
                </text>
              )}
              {e.queued > 0 && (
                <text className="vp-msg-mark" textAnchor="middle" dx={-16} dy="10">
                  ◷
                </text>
              )}
            </g>
          </g>
        )
      })}

      {lay.nodes.map((n) => {
        const s = n.kind === 'session' ? sessionOf.get(n.id) : undefined
        const Icon = n.kind === 'owner' ? User : n.kind === 'program' ? KeyRound : Bot
        const unread = n.kind === 'owner' ? graph.unread : (s?.unread ?? 0)
        return (
          <foreignObject key={n.key} x={n.x} y={n.y} width={n.w} height={NODE_H - 6}>
            <button
              type="button"
              data-testid="msg-node"
              data-key={n.key}
              data-accept={s?.accept}
              aria-pressed={isSel(n.key)}
              onClick={() => onSelect({ kind: 'party', key: n.key })}
              className="vp-msg-node flex h-[34px] w-full min-w-0 items-center gap-1.5 rounded-vp px-2 text-left text-vp-sm"
            >
              <Icon size={13} aria-hidden="true" className="shrink-0 text-ink-3" />
              <span className="min-w-0 flex-1 truncate text-ink">
                {n.kind === 'owner' ? t('msg.you') : safeText(n.label) || t('msg.untitled')}
              </span>
              {s?.accept === 'context' && (
                <SquareTerminal size={12} className="shrink-0 text-ink-2" aria-label={t('msg.accept.context')} />
              )}
              {s?.accept === 'closed' && <Lock size={12} className="shrink-0 text-ink-2" aria-label={t('msg.accept.closed')} />}
              {unread > 0 && (
                <span data-testid="msg-unread" aria-label={t('msg.unread', { n: unread })} className="vp-msg-badge tabular shrink-0">
                  {unread}
                </span>
              )}
            </button>
          </foreignObject>
        )
      })}
    </svg>
  )
}
