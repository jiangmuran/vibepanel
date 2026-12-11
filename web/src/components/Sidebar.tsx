import { useEffect, useMemo, useRef, useState } from 'react'
import { isEnter } from './enter'
import { Menu } from './Menu'
import { DisconnectedBar } from './Disconnected'
import {
  Archive,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Clock,
  GripVertical,
  ListOrdered,
  PanelLeft,
  Pause,
  PanelRight,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Terminal as TerminalIcon,
  FlaskConical,
  FolderPlus,
  Trash2,
  X,
} from 'lucide-react'

import type { ArchivedProject, GitRemote, Project, Session, SessionState } from '../protocol/wire'
import { useSidebarDrag, type DragKind } from '../hooks/useSidebarDrag'
import { landingIndex, regroup, sameOrder, withPending } from './sidebarDrag'
import { projectLabel, sessionLabel } from './label'
import { StateDot } from './StateDot'
import { InlineName } from './InlineName'
import { ProjectMark } from './ProjectMark'
import { EXIT_VANISHED } from '../protocol/wire'
import { t, useLang } from '../i18n'
import { safeText } from './text'
import { goesIn } from './tempTime'
import { useFlip, usePill } from './flip'
import { useSwipeDismiss } from './swipe'
import { LivePill } from './collab/LiveMarks'

export interface SidebarProps {
  projects: Project[]
  sessions: Session[]
  /**
   * What to call each session, by id.
   *
   * Computed once by the caller rather than here, so the sidebar and the title
   * bar cannot disagree about the name of the session you are looking at —
   * which reads as a rendering glitch rather than as two functions.
   */
  labels: Map<string, string>
  live: string[]
  /**
   * Sessions paused from the resources page. Marked here because a paused
   * session's terminal just stops responding, and one that looks like every
   * other session reads as a hung agent.
   */
  frozen: string[]
  selected: string | null
  expanded: boolean
  /** Overlay mode: the sidebar floats above the content instead of taking a column. */
  overlay: boolean
  /**
   * The pointer is a finger, which decides the *type* and nothing else.
   *
   * Separate from `overlay`, which decides the layout. A tablet gets the docked
   * sidebar -- it has the room -- and a finger, so every row picks up the 44px
   * touch floor from styles.css while the type stayed at the density a mouse
   * reads from two feet away. 「左侧选择tab还是框太大字太小」: the boxes were
   * right and the text in them was not.
   */
  touch: boolean
  onToggle: () => void
  onSelect: (id: string) => void
  onAddProject: () => void
  /** Opens the picker for a temporary session: an agent in a fresh directory. */
  onNewEphemeral: () => void
  /**
   * How long an ended temporary session is kept, in hours (0: until deleted),
   * null until the setting has been read. The ended rows say when they go.
   */
  tempKeepHours: number | null
  /** Starts an agent again in an ended temporary session's directory. */
  onReopenTemp: (project: Project) => void
  /** Makes an ended temporary session an ordinary project. */
  onKeepTemp: (project: Project) => void
  /** Deletes an ended temporary session and its directory now. */
  onDeleteTemp: (project: Project) => void
  /**
   * Opens the launch picker for this project rather than creating a session.
   *
   * It used to create one in a single click, which was the right default for
   * whoever wanted a login shell and a click-then-type for everybody else.
   */
  onNewSession: (project: Project) => void
  onRenameProject: (project: Project, name: string) => void
  onRemoveProject: (project: Project) => void
  /** Hides a project. Its sessions keep running. */
  onArchiveProject: (project: Project) => void
  /** Projects not in the sidebar, for the one line that leads to them. */
  archived: ArchivedProject[]
  onOpenArchived: () => void
  onRenameSession: (session: Session, title: string) => void
  onPinSession: (session: Session, pinned: boolean) => void
  onSetSessionState: (session: Session, state: SessionState) => void
  onKillSession: (session: Session) => void
  onRestartSession: (session: Session) => void

  projectOrder: 'auto' | 'manual'
  /**
   * Resolves to whether the server took it. The sidebar draws a drop at once
   * and keeps drawing it until the snapshot agrees; a refusal has to put the
   * rows back, or the sidebar shows an order that exists nowhere.
   */
  onReorderProjects: (ids: string[]) => Promise<boolean> | void
  /** A session dragged into another project's group. Resolves as above. */
  onMoveSession: (session: Session, project: Project) => Promise<boolean> | void
  onAutoOrderProjects: () => void
  hasProjectOrder: boolean
  onRestoreProjectOrder: () => void

  /**
   * The panel has lost its connection. The states shown are the last ones it
   * heard, so they are drawn as such; and the drawer covers the header on a
   * phone, so it says so itself.
   */
  disconnected?: boolean

  /**
   * Opens the side panel or the project's terminals as a sheet. Only in the
   * phone drawer: on a phone the side panel and the bottom strip had no way in
   * at all, so files, notes, git, the monitor and tokens did not exist there.
   */
  onOpenSheet?: (which: 'panel' | 'terminals') => void

  /** An agent is running and nothing is reporting its state. */
  stateGuessed: boolean
  hooksInstalled: boolean
  onOpenSettings: () => void

  /** A newer release than the one running, or null when there is none to say. */
  updateAvailable: string | null
  onOpenUpdate: () => void
  onSkipUpdate: () => void
}

/**
 * This panel, and where its source is.
 *
 * Constants rather than a fetch: the corner they fill is an attribution to the
 * software, not a reading of anything, so there is nothing to poll and nothing
 * that can come back empty. `ProjectMark` renders it exactly as it rendered a
 * project, which is the point -- the slot did not change shape, only what it is
 * about.
 */
const PANEL_NAME = 'vibepanel'
const PANEL_REPO: GitRemote = {
  url: 'https://github.com/jiangmuran/vibepanel',
  host: 'github.com',
  owner: 'jiangmuran',
  name: 'vibepanel',
}


/** Whether the folded list of ended temporary sessions is open. */
const ENDED_OPEN_KEY = 'vibepanel.tempEndedOpen'

/** The most urgent state among a project's sessions, for the collapsed rail. */
/**
 * The one glyph the collapsed rail can show for a whole project.
 *
 * A crash outranks "done" but not the two live states: something still running
 * or still asking is more urgent than something that already failed and will
 * stay failed. Returning it as a crash rather than a state is what stops a
 * project whose every session died from wearing a green check.
 */
function summarise(sessions: Session[]): SessionState | 'crashed' | null {
  if (sessions.some((s) => s.state === 'waiting')) return 'waiting'
  if (sessions.some((s) => s.state === 'working')) return 'working'
  // A session that vanished is not a session that crashed. Counting it as one
  // put a crash marker on the project badge for a tmux session somebody had
  // closed from a shell on purpose.
  if (sessions.some((s) => s.exited && s.exitStatus !== 0 && s.exitStatus !== EXIT_VANISHED)) {
    return 'crashed'
  }
  return sessions.length > 0 ? 'done' : null
}

/**
 * Up to two letters, for the collapsed rail's project badge.
 *
 * Counted in code points, not code units. `str[0]` and `slice` work on UTF-16
 * units, and an emoji is a surrogate pair — so taking the first unit of
 * "📊 monitoring" yields half a character and the badge renders a replacement
 * glyph. Not a hypothetical input: naming things with an emoji in front is
 * ordinary, and the setup this panel was built to replace did exactly that.
 *
 * CJK is safe either way, being one unit per character, but this costs nothing
 * and removes the distinction.
 */
function initials(name: string): string {
  const chars = (s: string) => [...s]
  const words = name.split(/[\s_\-./]+/).filter(Boolean)
  if (words.length === 0) return '?'
  if (words.length === 1) return chars(words[0]).slice(0, 2).join('').toUpperCase()
  return (chars(words[0])[0] + chars(words[1])[0]).toUpperCase()
}

function byProjectOf(sessions: Session[]): Map<string, Session[]> {
  const map = new Map<string, Session[]>()
  for (const s of sessions) {
    const list = map.get(s.projectId)
    if (list) list.push(s)
    else map.set(s.projectId, [s])
  }
  return map
}

export function Sidebar(props: SidebarProps) {
  useLang()
  const { projects, sessions, expanded, overlay, touch } = props
  const archivedWaiting = props.archived.reduce((n, p) => n + p.waiting, 0)

  // Rows slide when the list re-sorts, and the selection is one pill that
  // slides between them (flip.ts says why for both). Every block in the list
  // takes part, headers included: with only the session rows sliding, a
  // project moving up the list had its rows glide while its own name jumped.
  const list = useRef<HTMLElement>(null)
  const flipFrom = useFlip(list, '[data-flip]', 'data-flip')
  const pill = useRef<HTMLDivElement>(null)
  usePill(list, pill, '[data-testid="session-row"][aria-current="true"]')
  // The phone's drawer goes back the way it came under a push (swipe.ts).
  const { ref: drawerRef, handlers: drawerPush } = useSwipeDismiss<HTMLElement>('x', -1, props.onToggle)

  // Temporary sessions are sessions, not projects, to the person: each lives
  // in a workspace (a project row flagged ephemeral) that is never drawn as
  // a project -- no header, no name to give it, no archive, no trash. Their
  // sessions sit in one group at the *top*: a temporary session is by
  // construction the thing started a minute ago and about to be finished,
  // and on a phone the top of the drawer is the one place reachable without
  // scrolling. The group is not there at all when there is none, so the
  // arrangement below it only moves while one exists.
  // What a drop changed, drawn at once and until the snapshot agrees with it.
  // Without it a dropped row went back where it came from for the length of
  // a round trip and then jumped to where it was put.
  const [pendingOrder, setPendingOrder] = useState<string[] | null>(null)
  const [pendingMoves, setPendingMoves] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [seen, setSeen] = useState({ projects, sessions })
  if (seen.projects !== projects || seen.sessions !== sessions) {
    // A new snapshot: whatever it already shows is no longer pending.
    setSeen({ projects, sessions })
    if (pendingOrder) {
      const ids = projects.filter((p) => !p.ephemeral).map((p) => p.id)
      if (sameOrder(withPending(ids, pendingOrder), ids)) setPendingOrder(null)
    }
    if (pendingMoves.size > 0) {
      const next = new Map(pendingMoves)
      for (const [sid, pid] of pendingMoves) {
        const s = sessions.find((x) => x.id === sid)
        if (!s || s.projectId === pid) next.delete(sid)
      }
      if (next.size !== pendingMoves.size) setPendingMoves(next)
    }
  }
  const named = useMemo(() => {
    const base = projects.filter((p) => !p.ephemeral)
    if (!pendingOrder) return base
    const byId = new Map(base.map((p) => [p.id, p]))
    return withPending(
      base.map((p) => p.id),
      pendingOrder,
    ).map((id) => byId.get(id)!)
  }, [projects, pendingOrder])
  const temps = useMemo(
    () =>
      projects
        .filter((p) => p.ephemeral)
        .sort((a, b) => b.createdAt - a.createdAt)
        .flatMap((p) => (byProjectOf(sessions).get(p.id) ?? []).map((sess) => ({ s: sess, p }))),
    [projects, sessions],
  )
  // Temporary sessions that have ended: the workspace is still there, kept
  // for the set hours, and has no session left to draw it. Each gets a row
  // of its own in the same group, saying when it goes, with the three ways
  // out -- start an agent in it again, keep it, delete it now. Most recently
  // ended first.
  const ended = useMemo(() => {
    // Ended means no agent still running, not no row: an agent that exited
    // on its own keeps its row (the scrollback, a restart), and the workspace
    // is counting down all the same. Without the countdown that one was
    // deleted with nothing on screen saying it would be.
    const running = byProjectOf(sessions.filter((s) => !s.exited))
    return projects
      .filter((p) => p.ephemeral && !running.has(p.id))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  }, [projects, sessions])
  // Ended temporary sessions fold under one line once there are two of them.
  // Each is a name, a countdown and three buttons, and five of them stacked
  // above the projects pushed the work a screen down for rows nobody needs
  // until they want one back (「可以折叠一下」). One is not folded: a line
  // saying "1 ended" in place of the row saves nothing. Closed by default and
  // remembered, like the rest of the sidebar's choices.
  const [endedOpen, setEndedOpen] = useState(() => {
    try {
      return localStorage.getItem(ENDED_OPEN_KEY) === '1'
    } catch {
      return false
    }
  })
  const toggleEnded = () => {
    setEndedOpen((o) => {
      try {
        localStorage.setItem(ENDED_OPEN_KEY, o ? '0' : '1')
      } catch {
        // Private mode: the choice lasts as long as the page, which is fine.
      }
      return !o
    })
  }
  // The clock the ended rows count down against, a minute at a time and only
  // while there is one: "23 hours" read off a render from yesterday would be
  // the one number on the row that is wrong.
  const [now, setNow] = useState(() => Date.now())
  const counting = ended.length > 0
  useEffect(() => {
    if (!counting) return
    // At once as well: the first ended row can appear long after this
    // component mounted, and the state still holds that moment.
    const tick = () => setNow(Date.now())
    const first = window.setTimeout(tick, 0)
    const id = window.setInterval(tick, 60_000)
    return () => {
      window.clearTimeout(first)
      window.clearInterval(id)
    }
  }, [counting])

  // Which session's name is being edited, when the pencil rather than a
  // double click or a long press opened it. Double click and long press work
  // without any of this — the button exists because a gesture you have to
  // know about is a feature most people never find.
  const [renaming, setRenaming] = useState<string | null>(null)

  const byProject = useMemo(() => regroup(sessions, pendingMoves), [sessions, pendingMoves])

  // Which project's name is being edited because a held finger let go of
  // it without moving -- the rename a hold always was, now that a hold also
  // lifts the header to drag it.
  const [renamingProject, setRenamingProject] = useState<string | null>(null)

  const commitProjects = (ids: string[]) => {
    setPendingOrder(ids)
    const drop = () => setPendingOrder((cur) => (cur === ids ? null : cur))
    void Promise.resolve(props.onReorderProjects(ids)).then((ok) => {
      if (ok === false) drop()
    })
    // A snapshot that never agrees (another viewer reordered at the same
    // moment) must not leave this one drawing its own idea for ever.
    window.setTimeout(drop, 8000)
  }
  const commitMove = (sid: string, pid: string) => {
    const s = sessions.find((x) => x.id === sid)
    const p = named.find((x) => x.id === pid)
    if (!s || !p) return
    setPendingMoves((m) => new Map(m).set(sid, pid))
    const drop = () =>
      setPendingMoves((m) => {
        if (m.get(sid) !== pid) return m
        const next = new Map(m)
        next.delete(sid)
        return next
      })
    void Promise.resolve(props.onMoveSession(s, p)).then((ok) => {
      if (ok === false) drop()
    })
    window.setTimeout(drop, 8000)
  }

  const slot = useRef<HTMLDivElement>(null)
  const zone = useRef<HTMLDivElement>(null)
  const nameOf = (kind: DragKind, id: string) => {
    if (kind === 'project') {
      const p = named.find((x) => x.id === id)
      return p ? projectLabel(p) : ''
    }
    const s = sessions.find((x) => x.id === id)
    return props.labels.get(id) ?? (s ? sessionLabel(s) : '')
  }
  const drag = useSidebarDrag({
    nav: list,
    pill,
    slot,
    zone,
    model: {
      projects: named.map((p) => p.id),
      landing: (pid, sid) => {
        const s = sessions.find((x) => x.id === sid)
        return s ? landingIndex((byProject.get(pid) ?? []).filter((x) => x.id !== sid), s) : 0
      },
      name: nameOf,
    },
    words: {
      lifted: (name) => t('drag.lifted', { name }),
      at: (name, n, total) => t('drag.at', { name, n, total }),
      into: (name, project) => t('drag.into', { name, project }),
      dropped: (name) => t('drag.dropped', { name }),
      cancelled: (name) => t('drag.cancelled', { name }),
    },
    capture: flipFrom,
    onProjects: commitProjects,
    onMove: commitMove,
    onHeld: (kind, id) => (kind === 'session' ? setRenaming(id) : setRenamingProject(id)),
  })
  const liftedProject = drag.lifted?.kind === 'project' ? drag.lifted.id : null
  const liftedSession = drag.lifted?.kind === 'session' ? drag.lifted : null
  // A lifted project is carried folded, as its name, so what is being moved
  // is the size of what it is moved past -- and stays folded until it has
  // landed, or its sessions would appear under a name still in flight.
  const folded = liftedProject ?? (drag.landed?.kind === 'project' ? drag.landed.id : null)

  // Collapsing to the icon rail while a drag or hold is in progress unmounts
  // the list nav without unmounting Sidebar; cancel cleanly so global drag
  // flags and timers never outlive the list.
  useEffect(() => {
    if (!expanded && !overlay) drag.cancel()
  }, [expanded, overlay, drag])

  // Collapsed, the sidebar is a rail of project badges carrying a single
  // status each. It exists so a wide terminal is not paying 260px for a list
  // the user only consults when switching tasks.
  if (!expanded && !overlay) {
    return (
      // overflow-y-auto: fourteen projects reach the bottom of a 520px window,
      // and the fifteenth would have been drawn past it with no way to scroll —
      // the same defect as the tab strip below and the key bar on a phone.
      <aside
        data-testid="sidebar-rail"
        className="flex w-12 shrink-0 flex-col items-center gap-1 overflow-y-auto py-[var(--vp-gutter)]"
      >
        <div className="vp-chrome w-full justify-center vp-safe-top">
          <button
            type="button"
            onClick={props.onToggle}
            title={t('app.projects')}
            aria-label={t('app.projects')}
            className="vp-control"
          >
            <PanelLeft size={15} />
          </button>
        </div>
        {(temps.length > 0 || ended.length > 0) && (() => {
          const list = temps.map((x) => x.s)
          const state = summarise(list)
          const active = list.some((x) => x.id === props.selected)
          return (
            <button
              type="button"
              data-testid="rail-temp"
              onClick={props.onToggle}
              title={`${t('temp.group')} — ${list.length + ended.length}`}
              className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-vp transition-colors duration-200 ease-vp ${
                active ? 'bg-surface-2 text-ink' : 'text-ink-2 hover:bg-surface-2'
              }`}
            >
              <FlaskConical size={15} aria-hidden="true" />
              {state && (
                <span className="absolute -right-0.5 -bottom-0.5">
                  {state === 'crashed' ? (
                    <StateDot state="done" size={8} exited exitStatus={1} />
                  ) : (
                    <StateDot state={state} size={8} />
                  )}
                </span>
              )}
            </button>
          )
        })()}
        {named.map((p) => {
          const list = byProject.get(p.id) ?? []
          const state = summarise(list)
          const active = list.some((s) => s.id === props.selected)
          return (
            <button
              key={p.id}
              type="button"
              data-testid="rail-project"
              onClick={props.onToggle}
              title={t('sidebar.railProject', { name: projectLabel(p), n: list.length })}
              // shrink-0, or the scroller above never gets a chance.
              //
              // Flex children compress before they overflow, so a rail with
              // twenty projects did not scroll — it squeezed every badge from
              // 36px down to 17, which is neither readable nor tappable, and
              // the overflow rule added to fix "the rail spills" never fired
              // because nothing ever spilled.
              className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-vp text-vp-sm font-semibold transition-colors duration-200 ease-vp ${
                active ? 'bg-surface-2 text-ink' : 'text-ink-2 hover:bg-surface-2'
              }`}
            >
              {initials(p.name)}
              {state && (
                <span className="absolute -right-0.5 -bottom-0.5">
                  {state === 'crashed' ? (
                    <StateDot state="done" size={8} exited exitStatus={1} />
                  ) : (
                    <StateDot state={state} size={8} />
                  )}
                </span>
              )}
            </button>
          )
        })}
        {/* The rail's way to the archived list, and the one place a session
            waiting inside a hidden project shows while the sidebar is
            collapsed. Same triangle as the expanded line. */}
        {props.archived.length > 0 && (
          <button
            type="button"
            data-testid="rail-archived"
            onClick={props.onOpenArchived}
            title={t('archive.entry', { n: props.archived.length })}
            aria-label={
              archivedWaiting > 0
                ? `${t('archive.entry', { n: props.archived.length })}, ${t('archive.waiting', { n: archivedWaiting })}`
                : t('archive.entry', { n: props.archived.length })
            }
            className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-vp text-ink-2 transition-colors duration-200 ease-vp hover:bg-surface-2"
          >
            <Archive size={14} aria-hidden="true" />
            {archivedWaiting > 0 && (
              <span className="absolute -right-0.5 -bottom-0.5">
                <StateDot state="waiting" size={8} />
              </span>
            )}
          </button>
        )}
        <button
          type="button"
          onClick={props.onAddProject}
          title={t('app.addProject')}
          aria-label={t('app.addProject')}
          data-testid="add-project"
          className="vp-control mt-1"
        >
          <Plus size={15} />
        </button>
      </aside>
    )
  }

  // A docked sidebar sits on the flat page background, so it can be frosted.
  // One step up on every rank, in the drawer only.
  //
  // A coarse pointer grows a row to 44px for a thumb and does nothing to the
  // type inside it, so the phone drawer was a 16px label floating in a 56px
  // pill -- measured, session row 271x56, and the reported 「字号和单 tab 容器
  // 大小严重不对称」. The rule is the relationship rather than four numbers:
  // where a control was made bigger for a finger, what it says grows with it.
  //
  // Chosen here rather than by remapping the type tokens in CSS. Those are
  // literals in `@theme`, which inlines them into every utility it generates,
  // so a descendant redefining `--text-vp-base` changes nothing at all -- the
  // same trap that made the wall scale inert, twice. A ternary is duller and
  // it is a thing that can be read.
  // Bigger type for a finger, whichever layout it is in. The drawer already
  // had it; the docked sidebar on a tablet is the case that was missed.
  const big = overlay || touch
  const rank = {
    head: big ? 'text-vp-lg' : 'text-vp-md',
    // A project's name is the heading over its sessions and was set one step
    // *below* them -- grey, small, tracked out -- so the thing you scan for
    // read as weaker than the rows under it. 「字太小」, with a screenshot of a
    // drawer where the only large text was the sessions.
    group: big ? 'text-vp-md' : 'text-vp-base',
    row: big ? 'text-vp-md' : 'text-vp-base',
  }

  // How much room a project with no sessions takes.
  //
  // Measured before changing it: 63px in the drawer and 44px docked, for one
  // line of text -- so ten projects filled a phone and most of what was on
  // screen was gap. 「间距太宽 ... 很多项目的时候 不明显 而且多了很不友好」.
  //
  // The floor is the touch target, not the type: the grip, the new-terminal
  // button and the remove button are all `.vp-tap`, which is 44px under a
  // coarse pointer, so the header row cannot usefully go below that on a phone
  // and there is no reason for it to be taller. Padding comes off the row and
  // the gap between groups, and nothing comes off the buttons.
  const pack = {
    section: overlay ? 'mb-1.5 mt-3 first:mt-0' : 'mb-1 mt-3 first:mt-0',
    header: overlay ? 'px-2 py-0.5' : 'px-2 py-0.5',
    row: overlay ? 'px-2 py-1' : 'px-2 py-0.5',
    kids: overlay ? 'mt-0.5 space-y-0.5 pl-1' : 'mt-0.5 space-y-0.5 pl-0.5',
  }

  // On a touch screen the row controls live on the selected row only.
  //
  // They cannot be small there -- every button is 44px, which the render check
  // measures -- so pin and kill on every row set the height of every row, and
  // a phone showed six sessions where it had room for a dozen. Selecting first
  // and acting second is one more tap and it is how every list on a phone
  // works; it also gives the row you are on something to be, which is the
  // other half of 「没有层次感」.
  //
  // The same holds on any touch screen, not only in the phone's drawer: an
  // iPad's sidebar is the desktop one, and with pin and kill drawn on every
  // row at 44px the names came out "vib…", "dot…" and "pag…" -- in portrait
  // and in landscape at 1194.
  const rowControls = (isSelected: boolean) => !(overlay || props.touch) || isSelected

  const shell = overlay
    ? 'vp-drawer-in absolute inset-y-0 left-0 z-30 w-72 border-r border-hairline-strong shadow-2xl vp-solid'
    : // On the window's ground beside the card, with no border of its own:
      // the card's edge is the border (styles.css, .vp-card).
      // The gutter above and below, so this header sits on the card's header
      // line and the footer on the card's bottom edge.
      'w-64 shrink-0 py-[var(--vp-gutter)]'

  // An ended temporary session: its name, that it has ended and when its
  // directory goes, and three buttons. Always drawn, on a phone too -- unlike
  // a session row's pin and kill these are the row's whole point, and an
  // ended row has nothing to select first.
  const renderEnded = (p: Project) => {
    const when = props.tempKeepHours === null ? null : goesIn(p.lastActiveAt, props.tempKeepHours, now)
    return (
      <div
        key={p.id}
        data-testid="temp-ended"
        data-flip={`e:${p.id}`}
        data-project-id={p.id}
        className={`flex items-center gap-1.5 rounded-md ${pack.row} text-ink-2`}
      >
        <div className="min-w-0 flex-1">
          <div className={`${rank.row} truncate`} title={p.path}>
            {safeText(projectLabel({ ...p, ephemeral: false }))}
          </div>
          <div className="truncate text-vp-xs text-ink-3" data-testid="temp-ended-when">
            {t('temp.ended')}
            {props.tempKeepHours !== null && <>{' · '}{when ?? t('temp.stays')}</>}
          </div>
        </div>
        <button
          type="button"
          data-testid="temp-reopen"
          onClick={() => props.onReopenTemp(p)}
          title={t('temp.reopenHint')}
          aria-label={t('temp.reopen')}
          className="vp-control shrink-0"
        >
          <RotateCcw size={14} />
        </button>
        <button
          type="button"
          data-testid="temp-keep-ended"
          onClick={() => props.onKeepTemp(p)}
          title={t('temp.keepHint')}
          aria-label={t('temp.keep')}
          className="vp-control shrink-0"
        >
          <FolderPlus size={14} />
        </button>
        <button
          type="button"
          data-testid="temp-delete"
          onClick={() => props.onDeleteTemp(p)}
          title={t('temp.deleteNow')}
          aria-label={t('temp.deleteNow')}
          className="vp-control shrink-0 hover:text-danger-ink"
        >
          <Trash2 size={14} />
        </button>
      </div>
    )
  }

  // One session's row, the same whether it sits under a project or in the
  // temporary group: a temporary session is an ordinary session in every way
  // the row can show.
  const renderRow = (s: Session, p: Project) => {
              const isLive = props.live.includes(s.id)
              const isSelected = props.selected === s.id
              // A temporary session lives in its own workspace and goes with
              // it; moving one into a project would leave the workspace empty
              // and swept, directory and all, under a running agent. The
              // server refuses it too (store.MoveSession).
              const movable = !p.ephemeral
              const isLifted = liftedSession?.id === s.id
              const isLanded = drag.landed?.kind === 'session' && drag.landed.id === s.id
              const into = isLifted && drag.over && drag.over !== p.id ? named.find((x) => x.id === drag.over) : undefined
              return (
                // The row and its summary line move as one when dragged: the
                // offset goes on this box, the FLIP slide on the row inside
                // it, and the two compose (useSidebarDrag says why).
                <div
                  key={s.id}
                  className="vp-drag-unit space-y-0.5"
                  {...(movable ? { 'data-drag-session': s.id, 'data-drag-in': p.id } : {})}
                >
                <div
                  data-testid="session-row"
                  data-flip={`s:${s.id}`}
                  data-lifted={isLifted ? '' : undefined}
                  data-landing={isLanded ? '' : undefined}
                  {...(movable ? drag.source('session', s.id, p.id) : {})}
                  // The id, so a check can ask about *this* session's terminal
                  // rather than about whichever one it happens to find. The
                  // scale check waited on "any terminal has content", which is
                  // true of the one that was already on screen.
                  data-session-id={s.id}
                  // For ⌥← ⌥→, which move between projects in the order drawn.
                  data-project-id={p.id}
                  // Which one is on screen, said in words a screen reader and
                  // a check can both read rather than only as a background.
                  aria-current={isSelected ? 'true' : undefined}
                  className={`vp-drag-card group flex cursor-pointer items-center gap-2 rounded-md ${pack.row} transition-colors duration-100 ease-vp ${
                    isSelected ? 'vp-row-selected font-medium' : 'text-ink-2 hover:bg-surface-2 hover:text-ink'
                  }`}
                  onClick={() => props.onSelect(s.id)}
                  // Reachable and usable from the keyboard: it was a div with a
                  // click handler and nothing else, so a session could not be
                  // chosen, renamed or even reached without a pointer. Enter or
                  // Space chooses, F2 renames, the arrows move between rows.
                  // Only when the row itself has the focus, not a button in it.
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return
                    // Alt+Shift+Up/Down carries it to the project above or
                    // below; while carried, the arrows and Enter are the
                    // drag's (useSidebarDrag).
                    if (movable && drag.key('session', s.id, p.id, e)) return
                    if (isEnter(e) || e.key === ' ') {
                      e.preventDefault()
                      props.onSelect(s.id)
                    } else if (e.key === 'F2') {
                      e.preventDefault()
                      setRenaming(s.id)
                    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                      e.preventDefault()
                      const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="session-row"]')]
                      const at = rows.indexOf(e.currentTarget)
                      rows[at + (e.key === 'ArrowDown' ? 1 : -1)]?.focus()
                    }
                  }}
                >
                  <StateDot
                    state={s.state}
                    exited={s.exited}
                    exitStatus={s.exitStatus}
                    onToggle={(next) => props.onSetSessionState(s, next)}
                  />
                  <InlineName
                    value={props.labels.get(s.id) ?? sessionLabel(s)}
                    onCommit={(next) => props.onRenameSession(s, next)}
                    className={`flex-1 ${rank.row}`}
                    longPress={!movable}
                    editing={renaming === s.id}
                    onEditingChange={(v) => {
                      // Both directions, because the gestures drive it: a
                      // long press or a double click opens through here, and
                      // a commit or an Escape closes it. Closing
                      // reads the current row rather than the one this render
                      // captured: two rows can hand over between them, and a
                      // stale `renaming` would clear the row that just opened.
                      if (v) setRenaming(s.id)
                      else setRenaming((cur) => (cur === s.id ? null : cur))
                    }}
                  />
                  {/* Where it goes, on the card itself: the card is under
                      the finger, and over a short group it covers the very
                      header that would have said so. Arrow and name, so not
                      by the accent colour alone. */}
                  {into && (
                    <span
                      data-testid="drag-into"
                      className="inline-flex max-w-[45%] shrink-0 items-center gap-0.5 text-vp-xs font-medium text-accent"
                    >
                      <ArrowRight size={11} aria-hidden="true" className="shrink-0" />
                      <span className="truncate">{projectLabel(into)}</span>
                    </span>
                  )}
                  {/* Somebody else on this session, and what they are
                      pressing (collab/LiveMarks.tsx). */}
                  <LivePill sessionId={s.id} />
                  {props.frozen.includes(s.id) && (
                    <span
                      data-testid="session-frozen"
                      title={t('res.frozen')}
                      className="inline-flex shrink-0 items-center gap-0.5 text-vp-xs text-warn-ink"
                    >
                      <Pause size={11} aria-hidden="true" />
                      <span className="sr-only">{t('res.frozen')}</span>
                    </span>
                  )}
                  {s.exited && (
                    <span
                      className={`shrink-0 text-vp-xs tabular ${
                        s.exitStatus === 0 || s.exitStatus === EXIT_VANISHED
                          ? 'text-ink-3'
                          : 'text-danger-ink'
                      }`}
                    >
                      {s.exitStatus === EXIT_VANISHED
                        ? t('session.gone')
                        : s.exitStatus === 0
                          ? t('session.exited')
                          : t('session.exitCode', { n: s.exitStatus })}
                    </span>
                  )}
                  {!isLive && !s.exited && (
                    <span className="shrink-0 text-vp-xs text-ink-2">{t('session.idle')}</span>
                  )}
                  {/* Where an unsandboxed plugin may draw beside a session
                      (docs/plugins.md §7, host.slots.add): a placeholder the
                      host runtime fills, empty and sizeless otherwise. */}
                  <span data-host-slot="sidebar.sessionRow.trailing" data-session={s.id} className="contents" />
                  <span className="flex shrink-0 items-center">
                    {s.exited && (
                      <button
                        type="button"
                        data-testid="restart-session"
                        onClick={(e) => {
                          e.stopPropagation()
                          props.onRestartSession(s)
                        }}
                        title={
                          s.exitStatus === EXIT_VANISHED
                            ? t('restore.gone')
                            : t('app.restartHintStatus', { n: s.exitStatus })
                        }
                        className="vp-control vp-tap"
                      >
                        <RotateCcw size={12} />
                      </button>
                    )}
                    {/* Not offered on a session that has ended: there is
                        nothing to keep at the top, and on a phone the exit
                        status, restart, pin and close left four characters
                        of the title. An ended session already pinned keeps
                        its unpin. */}
                    {((rowControls(isSelected) && !s.exited) || s.pinned) && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          props.onPinSession(s, !s.pinned)
                        }}
                        data-testid="pin-session"
                        title={s.pinned ? t('session.unpin') : t('session.pin')}
                        aria-label={`${s.pinned ? t('session.unpin') : t('session.pin')}: ${props.labels.get(s.id) ?? sessionLabel(s)}`}
                        className={`vp-control vp-tap ${s.pinned ? 'text-accent' : 'vp-reveal'}`}
                      >
                        {s.pinned ? <PinOff size={12} /> : <Pin size={12} />}
                      </button>
                    )}
                    {rowControls(isSelected) && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          props.onKillSession(s)
                        }}
                        data-testid="kill-session"
                        title={t('session.kill')}
                        aria-label={`${t('session.kill')}: ${props.labels.get(s.id) ?? sessionLabel(s)}`}
                        className="vp-control vp-tap vp-reveal"
                      >
                        <X size={12} />
                      </button>
                    )}
                  </span>
                </div>
                {/* What the session says about itself (`vibepanel me`): a
                    line, a figure and a few chips under the row. The figure
                    is printed beside the bar, so the bar is never the only
                    carrier (red line 4). */}
                {(s.summary !== '' || s.progress >= 0 || s.labels.length > 0) && (
                  <div data-testid="session-info" data-flip={`i:${s.id}`} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pr-2 pl-7 text-vp-xs text-ink-2">
                    {s.summary !== '' && (
                      <span className="min-w-0 truncate" title={safeText(s.summary)}>
                        {safeText(s.summary)}
                      </span>
                    )}
                    {s.progress >= 0 && (
                      <span className="tabular inline-flex shrink-0 items-center gap-1" data-testid="session-progress">
                        <span className="vp-bar h-1 w-10 overflow-hidden rounded-full bg-surface-2" aria-hidden="true">
                          <span className="block h-full" style={{ width: `${s.progress}%`, background: 'var(--vp-accent)' }} />
                        </span>
                        {s.progress}%
                      </span>
                    )}
                    {s.labels.map((l) => (
                      <span key={l} className="rounded-vp bg-surface-2 px-1 text-ink-3">
                        {safeText(l)}
                      </span>
                    ))}
                  </div>
                )}
                </div>
              )
  }

  return (
    <aside
      ref={overlay ? drawerRef : undefined}
      {...(overlay ? drawerPush : {})}
      data-testid="sidebar"
      data-overlay={overlay}
      // pan-y: the list still scrolls under the browser's own hand, and a
      // sideways movement comes to the push instead.
      className={`flex flex-col ${shell} ${overlay ? 'touch-pan-y' : ''}`}
    >
      <header
        // No rule under it beside the card: the card's own header sits 8px
        // lower, and two lines a gutter apart read as a misprint.
        className={`vp-chrome gap-1.5 px-3 vp-safe-top ${overlay ? 'border-b border-hairline' : ''}`}
      >
        <button
          type="button"
          onClick={props.onToggle}
          title={overlay ? t('settings.close') : t('sidebar.collapse')}
          aria-label={overlay ? t('settings.close') : t('sidebar.collapse')}
          className="vp-control -ml-1"
        >
          {overlay ? <ChevronLeft size={15} /> : <PanelLeft size={15} />}
        </button>
        <span className={`${rank.head} font-semibold tracking-tight`}>{t('app.projects')}</span>
        {/* Two views of the same projects, and switching between them costs
            nothing now. This used to be one button that erased the
            arrangement and then removed itself, so there was no way back and
            nothing left to click. */}
        {props.projectOrder === 'manual' && (
          <button
            type="button"
            data-testid="order-auto"
            onClick={props.onAutoOrderProjects}
            title={t('app.sortByActivity')}
            className="vp-control ml-auto"
          >
            <Clock size={14} />
          </button>
        )}
        {props.projectOrder === 'auto' && props.hasProjectOrder && (
          <button
            type="button"
            data-testid="order-manual"
            onClick={props.onRestoreProjectOrder}
            title={t('project.orderManual')}
            className="vp-control ml-auto"
          >
            <ListOrdered size={14} />
          </button>
        )}
        <button
          type="button"
          onClick={props.onNewEphemeral}
          title={t('temp.new')}
          aria-label={t('temp.new')}
          data-testid="add-ephemeral"
          className="vp-control"
        >
          <FlaskConical size={15} />
        </button>
        <button
          type="button"
          onClick={props.onAddProject}
          title={t('app.addProject')}
          aria-label={t('app.addProject')}
          data-testid="add-project"
          className={`vp-control ${
            props.projectOrder === 'manual' || props.hasProjectOrder ? '' : 'ml-auto'
          }`}
        >
          <Plus size={15} />
        </button>
      </header>

      {props.disconnected && overlay && <DisconnectedBar className="border-t" />}
      <nav
        ref={list}
        data-disconnected={props.disconnected === true}
        // relative: the pill's coordinates are the nav's. isolate: the pill
        // sits at z -1, under the rows, and must not fall behind the nav.
        // pan-y here as well as on the drawer: a scroll container sets its own
        // touch-action, and with the default the browser claimed a sideways
        // push that started over the list and cancelled it, so the drawer
        // only followed a finger that began on the header or footer.
        className={`relative isolate flex-1 overflow-y-auto px-2 pt-2 pb-3 ${overlay ? 'touch-pan-y' : ''} ${props.disconnected ? 'vp-disconnected' : ''}`}
      >
        <div ref={pill} aria-hidden data-testid="selection-pill" className="vp-pill" style={{ zIndex: -1, opacity: 0 }} />
        {/* While dragging: where the lifted thing lands, and for a session,
            the project it lands in. Under the rows, like the pill. */}
        <div ref={zone} aria-hidden data-testid="drag-zone" className="vp-drag-zone" style={{ zIndex: -1 }} />
        <div ref={slot} aria-hidden data-testid="drag-slot" className="vp-drag-slot" style={{ zIndex: -1 }} />
        {/* What the drag is doing, for a screen reader: the slot and the
            outline above are drawn and nothing else says it. */}
        <div aria-live="polite" className="sr-only" data-testid="drag-said">
          {drag.said}
        </div>
        {named.length === 0 && temps.length === 0 && ended.length === 0 && (
          <p data-testid="sidebar-empty" className="px-2 py-6 text-vp-base leading-relaxed text-ink-2">
            {/* Not the fresh-install line when everything is only archived:
                "add a project to get started" over five archived projects and
                nine running sessions reads as a panel that lost them. */}
            {props.archived.length > 0 ? t('archive.allArchived') : t('app.noProjects')}
          </p>
        )}
        {(temps.length > 0 || ended.length > 0) && (
          <section data-testid="temp-group" className={pack.section}>
            <div data-flip="temp" className={`flex items-center gap-1.5 text-ink-2 ${pack.header}`}>
              <FlaskConical size={12} aria-hidden="true" className="shrink-0" />
              <span className={`${rank.group} min-w-0 flex-1 truncate font-semibold`}>{t('temp.group')}</span>
            </div>
            <div className={pack.kids}>
              {temps.map(({ s, p }) => renderRow(s, p))}
              {ended.length === 1 && renderEnded(ended[0])}
            </div>
            {ended.length > 1 && (
              <div className="mt-0.5">
                <button
                  type="button"
                  data-testid="temp-ended-fold"
                  data-flip="ended-fold"
                  aria-expanded={endedOpen}
                  onClick={toggleEnded}
                  className={`flex w-full items-center gap-1.5 rounded-md ${pack.row} text-left text-vp-xs text-ink-3 transition-colors duration-200 ease-vp hover:bg-surface-2 hover:text-ink-2`}
                >
                  <ChevronRight
                    size={12}
                    aria-hidden="true"
                    className={`shrink-0 transition-transform duration-200 ease-vp ${endedOpen ? 'rotate-90' : ''}`}
                  />
                  <span className="min-w-0 flex-1 truncate">{t('temp.endedCount', { n: ended.length })}</span>
                </button>
                {/* inert while closed: a folded row's three buttons are still
                    in the DOM for the animation, and without it Tab walked
                    into fifteen controls nobody could see. */}
                <div className="vp-fold" data-open={endedOpen} data-testid="temp-ended-list" inert={!endedOpen}>
                  {/* The rows' spacing one level inside the clipped box: on
                      the box itself its top margin held the closed track 2px
                      open. */}
                  <div className="vp-fold-inner">
                    <div className={pack.kids}>{ended.map((p) => renderEnded(p))}</div>
                  </div>
                </div>
              </div>
            )}
          </section>
        )}
        {named.map((p) => {
          const kids = byProject.get(p.id) ?? []
          const isFolded = folded === p.id
          return (
          <section
            key={p.id}
            data-testid="project-group"
            data-drag-project={p.id}
            className={`vp-drag-unit ${pack.section}`}
          >
            <div
              data-drag-header={p.id}
              data-flip={`p:${p.id}`}
              data-lifted={liftedProject === p.id ? '' : undefined}
              data-landing={drag.landed?.kind === 'project' && drag.landed.id === p.id ? '' : undefined}
              // Where a lifted session would go: said by the name's colour
              // and by the outline drawn round the group (drag-zone), so not
              // by colour alone.
              data-drop-target={liftedSession && liftedSession.from !== p.id && drag.over === p.id ? '' : undefined}
              {...drag.source('project', p.id, '')}
              className={`vp-drag-unit vp-drag-card group flex items-center gap-1 rounded-md ${pack.header}`}
            >
              {/* A button, so the keyboard has a handle: Enter or Space lifts
                  it and the arrows carry it. The mouse can take the whole
                  header; a finger on the grip lifts at once, while elsewhere
                  on the header it has to hold, so the list still scrolls. */}
              <button
                type="button"
                {...drag.source('project', p.id, '', true)}
                onKeyDown={(e) => {
                  drag.key('project', p.id, '', e, true)
                }}
                data-testid="project-grip"
                data-drag-grip={p.id}
                title={t('project.reorder')}
                aria-label={t('drag.moveProject', { name: projectLabel(p) })}
                className="vp-tap -ml-1 cursor-grab touch-none rounded-md p-0.5 text-ink-2 vp-reveal active:cursor-grabbing"
              >
                <GripVertical size={12} />
              </button>
                <InlineName
                  value={projectLabel(p)}
                  onCommit={(next) => props.onRenameProject(p, next)}
                  className={`${rank.group} min-w-0 flex-1 truncate font-semibold text-ink-2`}
                  title={p.path}
                  longPress={false}
                  editing={renamingProject === p.id}
                  onEditingChange={(v) => {
                    if (v) setRenamingProject(p.id)
                    else setRenamingProject((cur) => (cur === p.id ? null : cur))
                  }}
                />
                {/* Carried folded: how many sessions travel with it. */}
                {isFolded && kids.length > 0 && (
                  <span data-testid="project-folded-count" className="shrink-0 text-vp-xs tabular text-ink-3">
                    {t('drag.sessions', { n: kids.length })}
                  </span>
                )}
              <button
                type="button"
                onClick={() => props.onNewSession(p)}
                data-testid="project-new-shell"
                title={t('session.new')}
                className="vp-control vp-tap ml-auto vp-reveal"
              >
                <TerminalIcon size={13} />
              </button>
              {overlay || props.touch ? (
                // On a touch screen every control is 44px and always drawn, and
                // three of them beside a project's name left "vi…": archive and
                // remove go into one menu, which also stops the destructive
                // one sitting under a thumb next to archive.
                <Menu
                  testid="project-more"
                  label={t('menu.moreFor', { name: projectLabel(p) })}
                  items={[
                    { label: t('project.archive'), icon: Archive, testid: 'project-archive', onSelect: () => props.onArchiveProject(p) },
                    { label: t('project.remove'), icon: X, testid: 'project-remove', destructive: true, onSelect: () => props.onRemoveProject(p) },
                  ]}
                />
              ) : (
                <>
              <button
                    type="button"
                    onClick={() => props.onArchiveProject(p)}
                    data-testid="project-archive"
                    title={t('project.archive')}
                    className="vp-control vp-tap vp-reveal"
                  >
                    <Archive size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={() => props.onRemoveProject(p)}
                    data-testid="project-remove"
                    title={t('project.remove')}
                    className="vp-control vp-tap vp-reveal"
                  >
                    <X size={13} />
                  </button>
                </>
              )}
            </div>

            {!isFolded && (
              <div className={kids.length > 0 ? pack.kids : ''}>{kids.map((s) => renderRow(s, p))}</div>
            )}
          </section>
          )
        })}
        {/* Under the last project rather than in the header: it is where the
            list continues, and it is not there at all until something has been
            archived. The triangle is for an agent that stopped for a decision
            inside a hidden project -- the one thing about them that cannot
            wait until somebody thinks to look. */}
        {props.archived.length > 0 && (
          <button
            type="button"
            data-testid="archived-open"
            data-flip="archived"
            onClick={props.onOpenArchived}
            className={`vp-press mt-1 flex w-full items-center gap-2 rounded-vp ${pack.row} text-left ${rank.row} text-ink-2 transition-colors duration-200 ease-vp hover:bg-surface-2 hover:text-ink`}
          >
            <Archive size={13} aria-hidden="true" className="shrink-0" />
            <span className="min-w-0 flex-1 truncate">
              {t('archive.entry', { n: props.archived.length })}
            </span>
            {archivedWaiting > 0 && (
              <span
                data-testid="archived-waiting"
                title={t('archive.waiting', { n: archivedWaiting })}
                className="inline-flex shrink-0 items-center gap-1 text-vp-xs tabular"
              >
                <StateDot state="waiting" />
                {archivedWaiting}
              </span>
            )}
          </button>
        )}
      </nav>

      {overlay && props.onOpenSheet && (
        <div className="grid shrink-0 grid-cols-2 gap-1 border-t border-hairline px-2 py-2">
          <button
            type="button"
            data-testid="open-panel-sheet"
            onClick={() => props.onOpenSheet?.('panel')}
            className="vp-press flex min-h-11 items-center justify-center gap-1.5 rounded-vp text-vp-base text-ink-2 hover:bg-surface-2 hover:text-ink"
          >
            <PanelRight size={15} aria-hidden />
            {t('app.panelSheet')}
          </button>
          <button
            type="button"
            data-testid="open-terminals-sheet"
            onClick={() => props.onOpenSheet?.('terminals')}
            className="vp-press flex min-h-11 items-center justify-center gap-1.5 rounded-vp text-vp-base text-ink-2 hover:bg-surface-2 hover:text-ink"
          >
            <TerminalIcon size={15} aria-hidden />
            {t('app.terminalsSheet')}
          </button>
        </div>
      )}

      {/* What this software is, at the bottom-left, always.
          
          「面板左下角等等地方 都加上GitHub链接和项目名」 was read as *your*
          project and its remote, so the corner changed with the selection and
          showed a link only for the projects that happen to be GitHub
          checkouts -- six of eleven on the machine it was reported from had no
          origin at all. 「左下角应当始终显示vibepanel的项目信息」: the slot is
          the panel's own attribution, not a second copy of where you are.
          
          Which project you are in is already answered twice over, by the
          heading the session sits under and by the header above the terminal.
          This was the third answer and the only one that could be blank.
          
          Static, because it is a fact about this source tree rather than about
          anything the panel is looking at -- so there is nothing to fetch, and
          nothing that can come back empty. Hidden in the collapsed rail: a 48px
          column has room for a glyph and not for two names. */}
      {props.expanded && (
        <div className="shrink-0 border-t border-hairline px-3 py-1.5">
          <ProjectMark testid="sidebar-project" name={PANEL_NAME} remote={PANEL_REPO} />
        </div>
      )}

      {/* A release is waiting. One line, in the same slot as the notice below
          it: the version, a way to the section that installs it, and a way to
          say "not this one" -- which is remembered in this browser, because
          the person who skipped v1.10 on their phone did not skip it for the
          laptop, and did not skip v1.11 either. */}
      {props.updateAvailable !== null && (
        <div
          data-testid="update-notice"
          className="flex items-center gap-2 border-t border-hairline px-3 py-2 text-vp-sm leading-relaxed text-ink-2"
        >
          <button
            type="button"
            onClick={props.onOpenUpdate}
            className="vp-press min-w-0 flex-1 text-left transition-colors duration-200 ease-vp hover:text-ink"
            data-testid="update-notice-open"
            title={t('upd.noticeOpen')}
          >
            {t('upd.notice', { v: props.updateAvailable })}
          </button>
          <button
            type="button"
            onClick={props.onSkipUpdate}
            className="vp-press shrink-0 text-vp-xs text-ink-3 transition-colors duration-200 ease-vp hover:text-ink"
            data-testid="update-notice-skip"
          >
            {t('upd.skip')}
          </button>
        </div>
      )}

      {/* Self-clearing: it disappears the moment anything reports state, so it
          is a statement of fact rather than a prompt to be dismissed. */}
      {props.stateGuessed && (
        <button
          type="button"
          data-testid="state-guessed-notice"
          onClick={props.onOpenSettings}
          className="vp-press border-t border-hairline px-3 py-2 text-left text-vp-sm leading-relaxed text-ink-2 transition-colors duration-200 ease-vp hover:bg-surface-2 hover:text-ink"
        >
          {props.hooksInstalled ? t('guessed.installed') : t('guessed.notInstalled')}
        </button>
      )}
    </aside>
  )
}
