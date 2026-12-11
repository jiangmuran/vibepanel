# Sharing a session with a person

Status: built, all four levels. `internal/collab` (the levels and what they
may do), `internal/store/collab.go` (migration 040), `internal/httpapi/collab*.go`
(the routes, the screen socket, the in-memory book of open screens),
`web/src/components/collab/` (the owner's card, the invite dialog, the
Sharing page's list, and `guest/`, the guest page), `web/collab.html` (the
guest page's own build). `make collab-check` drives it in two browsers.

The request was "分享会话，接受共同对话/监督/仅查看". The answer is four
levels of access to one live session, given to one named person, on a
credential that is neither a share link nor an account.

## 1. What is shared, and what is not

**The terminal, not a conversation.** There is no session-to-transcript
connector, and there will not be one for this: the panel runs several kinds of
agent, only Claude reports structure through hooks (`hooks.Menu`), and a parser
per agent would be both unending and wrong. Everything here uses only what is
already agent-agnostic:

| Capability | Where it comes from |
|---|---|
| The screen | tmux (`CaptureSnapshot`, the pane's output stream) |
| State: working / waiting / done | the state enum (`internal/session/state.go`), hooks plus the heuristic |
| Sending a line | `tmux.Paste` then the agent's submit key, the same path as `vibepanel session send` |
| Typing (co-drive) | the pane's PTY, `Live.Write`, the same path as the owner's own terminal |
| Pressing a key | `tmux.Keys`, the same path as `MobileKeyBar` |
| Stop | the agent's interrupt key from its tool profile (`chat.ParseTools`): Escape for the agents that take it, C-c for a shell |

So a guest sees exactly what the owner sees, and answers an agent's menu by
pressing keys against the menu the agent drew. No guest-side UI pretends to
understand any agent.

**One session.** Not a project, not the panel. Files are not shared through
this; that is a different feature with a different shape (a snapshot, not a
live view) and is not designed here.

## 2. The four levels

| Level | zh | The guest can | Max lifetime |
|---|---|---|---|
| `view` | 看 | watch the live screen | 7 days |
| `keys` | 按键 | `view`, plus: Stop at any time; ↑ ↓ ← → Enter Tab 1–9 y n only while the session is `waiting` | 7 days |
| `propose` | 提议 | `keys`, plus: write a line that is pasted only after the owner approves it | 7 days |
| `drive` | 共同驾驶 | `keys`, plus: type into the terminal (every key, the mouse), write a line that is pasted at once, ask to take the session over | 24 hours |

Never, at any level: starting/restarting/ending a session, another session,
the file browser, the panel's `/ws`, resizing the owner's window without the
owner allowing it. Below `drive`, also never: Ctrl or Alt chords, arbitrary
key names, control characters in text.

`keys` gates on state because a key that is harmless at a menu is not harmless
at a prompt. The known hole: the state is sometimes wrong, and ↑ Enter at an
idle prompt resends the previous line in some agents. The guest sees the state
dot next to the keys, so a wrong state is at least visible.

**`drive` is another keyboard on the session.** It was first built as "a line
pasted at once", and the first person to use it asked why they could not
simply type in the terminal: co-driving through a text box is not co-driving.
So the guest's terminal takes keys as the owner's other devices do --
xterm's own key handling, Ctrl and Alt and the mouse included -- and they go
into the pane's PTY through `Live.Write`, the same call the owner's terminal
makes. Nothing is filtered, and nothing could usefully be: `drive` does not
filter `!` or `/` prefixes either, because each agent spells its shell escape
and its commands differently, so a filter would be a list that is always one
agent short, and it would make the level look safe. It is treated as what it
is, handing over a shell:

- 24 hours at most; "7 days" is disabled in the dialog.
- "Only while I am online" is on by default: input is refused unless the owner
  has a panel tab open (the hub's count of the owner's sockets, in memory).
  Changing a seat *to* drive turns it on and clamps the expiry to a day from
  now, whatever the seat had; the owner can turn it off in the row's menu.
- The dialog shows a warning strip that says a shell is handed over, and the
  session card lists who can type. The owner is told when a guest starts
  typing (the first key after two quiet minutes, also audited as
  `collab.typing`), not at every key.
- What the guest's terminal says on its own -- answers to a program's
  questions about the terminal, which a replay is full of -- is not typing:
  the page forwards only what follows a key, a click or a paste within a
  second, and never a terminal's report (`guest/reply.ts`). Without that
  every reconnect typed `[?1;2c` at the owner's prompt.
- Keys are bytes on the socket, 64 KiB a frame at most, 4 KiB/s with a burst
  of 64 KiB per seat; past that a frame is dropped whole and the guest told.
  They are written into the pane off the socket's loop, through a short
  queue, because the loop is what answers a revoke. The write goes to the
  attached tmux client's PTY, and that has not been seen to block -- 800 KB
  into a pane running `sleep` went straight through, the tmux client keeps
  reading -- so the queue is for a tmux server that falls behind, not for a
  failure that was measured (`TestAPaneThatDoesNotReadCannotHoldTheGuest`
  holds the behaviour; see section 9).
- On a phone the page keeps the line box and a key row with Esc and Tab; a
  phone keyboard into a terminal is not typing anyone does by choice.

**Taking over.** A guest watches at the owner's grid, scaled to fit. A
co-driver who wants to work at their own window's size asks to take the
session over: `{"t":"takeover"}` on the socket puts a prompt in front of the
owner (not a toast; it needs an answer), and only the owner's session can
answer it (`POST /api/collab/seats/{seat}/takeover`, `allow` or `deny`).
Allowed, the guest's viewer becomes the grid's controller (`Live.TakeControl`)
and its window, in cells, sizes the session until the takeover ends: the
owner presses take-control on their own terminal or "take back" on the
card, the guest gives it back or leaves, the seat stops being `drive`, or
-- only on a seat that types while the owner is here, the default -- the
owner's last page has been closed for fifteen seconds (a reconnect is not
leaving). A seat the owner let type while they are away keeps the grid
while they are away; handing it back then took the session from the one
guest the owner had trusted with it alone. A guest whose screen falls
behind and is subscribed again keeps the grid too: that is its network,
not the guest letting go. However it ends, the grid goes to the owner's
window that held it before, or another of the owner's in front, at once
(`Live.HandBack`): ending it the way a viewer leaving does would freeze the
session at the guest's size for the grace period, with the owner sitting
right there. A request waits a minute; asking is limited to one per ten
seconds; there is nothing to ask while the owner is away. One request per
seat, from the socket that asked.

The palette goes with the grid, both ways. The agent in the pane asks the
terminal what colour it is and draws for the answer, and the session answers
for whoever drives (`Live.SetScheme`). A drive seat's page says whether it is
light or dark on every connection and every theme change (`{"t":"scheme"}`);
the server keeps it and hands it to the session with the grid, and
`HandBack` gives the next holder's back. Before, the page never said, so a
guest on the light theme who took over a session the owner drives in dark
got an agent drawing for dark, and kept it after handing back.

## 3. Seats, not links

[writable-links.md](writable-links.md) refuses terminal input on a URL at any
setting, because a URL ends up in chat logs, screenshots and history and
cannot be un-leaked. That stays true. What changes is that the guest does not
hold a URL; they hold a **seat**:

1. The owner creates an **invite**: one session, one level, a label
   (optional, the owner's own), an expiry, and optionally a six-digit code.
   The link is `/c/#<token>`: the token is in the fragment, which no request
   carries, so it reaches neither an access log nor a Referer. The page takes
   it out of the address bar on load and POSTs it in a body.
2. The guest's page looks the invite up (session title, level, whether a code
   is needed, the expiry; never the owner's name), and the guest joins,
   typing the code if there is one. Five tries and the invite is deleted;
   a try is spent before the code is checked, in one guarded `UPDATE`, so a
   burst of parallel guesses gets five and no more.
   Unopened, an invite lapses after 24 hours.
3. Joining is one guarded `UPDATE`: the row's `invite_hash` becomes NULL and
   its `cookie_hash` is set, only if it was still unclaimed and unexpired, so
   of two browsers racing for one link exactly one gets the seat. The other,
   and every later visitor, gets "this link no longer works".

A seat is not an account and not a share link. `currentUser` never consults
`collab_seats` (red line 8's reasoning, applied to another table). The seat
cookie is `vibepanel_seat`, `HttpOnly`, `SameSite=Strict`, `Secure` when the
panel is reached over TLS, and `Path=/api/c/v1/<seat>`: it is sent to its own
seat's routes and nowhere else, not even another seat's. Every seat request
goes through `refuseBlockedWrite` first, the same origin and address check
the owner's routes make, because SameSite does not separate ports.

The invite and claim doors share a throttle by address, separate from the
sign-in throttle so a guest fumbling a code never slows the owner's sign-in
from the same network. The guest page waits out a short backoff by itself:
"too many tries" after one mistyped code would not be true.

`view` could have been a plain share link. It is a seat anyway, so the owner's
list of "who can see this" is one list, and so revoking a viewer disconnects a
person rather than a URL.

## 4. Routes

Everything a seat reaches is under its own prefix. The level decides what a
seat may do through one table, `internal/collab/caps.go`, applied per route by
`seatCan` before the handler runs; no handler reads the level to decide.

```
GET  /c/, /c/{seat}                   the guest page (its own build; no SPA)
POST /api/c/v1/invite                 {invite} → title, level, hasCode, expiry
POST /api/c/v1/claim                  {invite, code} → seat cookie
GET  /api/c/v1/{seat}/                status: level, state, owner here, own proposals   view+
GET  /api/c/v1/{seat}/screen          WebSocket: output; keys, size, takeover from drive view+
POST /api/c/v1/{seat}/keys            {key} from the fixed set                           keys+
POST /api/c/v1/{seat}/proposals       {text}                                             propose
POST /api/c/v1/{seat}/send            {text}                                             drive
```

`{seat}` in the path is not a credential; it must equal the seat the cookie
claimed, and a cookie for one seat is not even sent to another's path. The
session is the seat's, never an id in a request.

The screen socket has an input side for `drive` only, checked per frame
against the table (the level can change while it is open): keystrokes as
binary frames, and four JSON frames, `size`, `takeover`, `release`,
`scheme`. Any
other level's first frame, or a frame `drive` may not send, closes it with a
policy violation; a socket that opened as `drive` and was lowered is told
its keys went nowhere instead. It subscribes to the session as a background
viewer, so a guest's screen never claims the grid or resizes the owner's
window unless a takeover was allowed; otherwise the page draws the owner's
grid as it is.
It re-reads the seat every two seconds and whenever something changes, and
the owner taking a seat back ends every open screen of it at once, with a
reason the page shows. The reason is recorded before the row is deleted:
a screen that looked between the delete and the signal used to find no row
and say "ended" for a revoke. Opening a screen is itself rate-limited per
seat (it attaches to the pane and may capture its history from tmux), and
the owner's pages hear only a seat's first open and last close.

**What a guest sees is the pane with its history**, as the owner does when
scrolling up, so what was printed before the invite is part of what is
shared. The invite dialog says so. Input is `POST` only, one audited request each,
rate-limited per seat (keys 2/s with a burst of 12; text one per six seconds
with a burst of 5).

Owner side, under the normal session cookie:

```
GET    /api/collab                          every seat, who is here, pending proposals
POST   /api/sessions/{id}/collab            {level, expiry, label, code, onlyOnline} → {seat, path, code}
PATCH  /api/collab/seats/{seat}             {level?, onlyOnline?}
DELETE /api/collab/seats/{seat}
POST   /api/collab/seats/{seat}/takeover    {action: allow | deny | end}
DELETE /api/collab                          take everything back
POST   /api/collab/proposals/{p}/approve
POST   /api/collab/proposals/{p}/reject
```

What changes reaches the owner's open pages as a `collab` socket event:
`joined`, `proposal`, `sent` and `typing` are said as a toast (a proposal
also as a notification when the page is not in front), `takeover` as the
prompt (and a notification); every event refreshes the list. The page drops
a kind it does not know, so the kinds are one list on each side compared by
`TestCollabKindsMatchTheClient` -- `typing` and `takeover` were first added
on the server only, and the owner was never asked. A toast about the
session whose card is open is held back only for what the card shows
(who joined, what is waiting).

The tests, in `internal/httpapi/collab_test.go`, each seen red with its guard
removed (section 9):

- `TestACollabSeatReachesOnlyTheseRoutes` walks the router: nothing under the
  prefixes but the list above.
- `TestASeatIsNotACredentialAnywhereElse`: a seat cookie is refused as the
  session cookie and as a `Bearer`; an owner's cookie, a share token and an
  API token are refused on the seat routes.
- `TestASeatReachesOnlyItsOwnSession`, `TestEachLevelReachesItsRoutesAndNoOthers`.
- `TestTheScreenShowsThePaneAndClosesTheMomentTheSeatIsTakenBack`,
  `TestAGuestNeverTakesTheGrid`, `TestAFrameFromTheGuestClosesTheScreen`,
  `TestAScreenFromAnotherSiteIsRefused`, `TestOneSeatHoldsAFewScreensAtMost`.
- `TestKeysWorkOnlyWhileTheAgentWaitsExceptStop`,
  `TestAProposalIsTypedOnlyWhenApprovedAndOnlyOnce`, `TestAProposalQueueHasAnEnd`,
  `TestDriveTypesAtOnceButOnlyWhileTheOwnerIsHere`, `TestDriveIsADayAtMost`,
  `TestDriveTypesIntoTheTerminalLikeAnotherDevice`,
  `TestAPaneThatDoesNotReadCannotHoldTheGuest`.
- `TestATakeoverIsAllowedByTheOwnerAndEndsWithTheGridBack`,
  `TestATakeoverEndsWhenTheOwnerLeavesOrTheLevelDrops`, and in
  `internal/session`, `TestHandingBackABorrowedGridGivesItToTheOwnerAtOnce`.
- `TestCollabKindsMatchTheClient`.
- `TestAnInviteOpensOneBrowserAndThenNothing`,
  `TestACodeIsAskedForAndWrongOnesEndTheInvite`, `TestAGuessedInviteIsThrottled`,
  `TestASeatWriteFromAnotherOriginIsRefused`.
- `TestExpiryAndTheSessionEndingEndTheSeat`, `TestTheOwnerCanTakeEverythingBack`,
  `TestTheSweepEndsExpiredSeatsAndTheirScreens`, `TestTooManySeatsAreRefused`.

## 5. Data and cleanup

```
collab_seats      id, session_id, level, label, invite_hash, code_hash,
                  code_failures, cookie_hash, device, only_online, claim_by,
                  expires_at, created_at, claimed_at, last_seen_at
collab_proposals  id, seat_id, session_id, text, state(pending|sent|rejected),
                  created_at, decided_at
```

An invite is a seat row not yet claimed: `invite_hash` set, `cookie_hash`
NULL. One table rather than two, so claiming is one row changing rather than
a row moving between tables inside a transaction, and "who can see this" is
one query. Tokens and codes are stored hashed (the code with argon2, since six
digits are guessable from a plain hash); the link and the code are shown to the
owner once.

- Every seat expires; there is no "never". Expired and revoked seats are
  deleted, not flagged, and proposals cascade with them. Expiry is in every
  lookup's `WHERE`, so a seat past its time is refused before the sweep has
  reached it. The audit rows (`collab.invited`, `.claimed`, `.claim_failed`,
  `.level_changed`, `.revoked`, `.keys`, `.proposed`, `.approved`,
  `.rejected`, `.sent`) stay in `audit_log` and are in
  `TestEveryAuditEventIsAccountedFor`.
- Seats and invites cascade on the session. This is the opposite of the chat
  tables on purpose: a credential whose scope is gone must do nothing. A
  temporary session's seats end with it.
- Unclaimed invites expire after 24 hours by default.
- Pending proposals expire after 24 hours; decided ones are kept 7 days so the
  guest can see what happened to them.
- Presence (who is watching now, which device) is in memory only.
- Caps: 50 live seats in all and 20 per session, 3 screen sockets per seat,
  5 pending proposals per seat (counted inside the `INSERT`), a line at most
  2,000 characters. Text keeps newlines and tabs and refuses every other
  control character, the line and paragraph separators and the bidi
  controls: it is pasted into a terminal, where an escape sequence is an
  instruction. It also refuses what draws as nothing and still reaches the
  agent -- the format characters, the tag block that spells ASCII invisibly,
  the variation selectors emoji do not use -- because a model reads them,
  and an approval is a person reading the text.
- What a guest is sent about its own proposals is restated (`guestProposal`:
  id, text, state, time), not the store's row, which carries the panel's
  session and seat ids and the owner's label for the guest.

The sweep runs on the audit log's five-minute tick, deletes what has expired
and ends the screens of the seats it deleted.

## 6. The UI

**Owner.** No new button in the header; it is already full. The session title
becomes a button that opens a session card (a popover on desktop, the bottom
sheet on a phone). The card holds, top to bottom: invite, pending proposals
(✕ / ✓ per row), the people (presence as a filled or hollow dot, level as an
icon and a word, a `⋯` menu to change the level or remove), and the session's
directory and command folded into one line. The grid-size label moves from the
header into the card. When nothing is shared the header is unchanged; when
something is, the title gains an eye and a count, and pending proposals add a
waiting-coloured number.

The invite dialog: an optional label, the four levels as one segmented control
with one line of explanation under it, the `drive` warning strip (with the
"only while I am online" switch) folding in when it is chosen, expiry and
code as two selects, and the link (and the code) replacing the buttons in
place. A click outside does not close it once the link is shown, because the
link is shown once.

The Sharing page lists every seat of every session above the share pages,
with "take all back": the question after a laptop is lost is "who can see
anything of mine", not one session's card.

**Guest's ground.** Every guest page stands on the theme's own ground and
nothing tinted: a lift toward the surface colour at the top, and four rings
of ink at a few percent that breathe out of step behind the middle of the
page. The earlier wallpaper laid the accent and the done colour over the
ground as radial light, and coral over near-black is brown, which is the
"dirty" look this panel was rejected for once already; a ground with no hue
cannot go wrong in either theme, and colour is left to what means something
(the accent on Join, the waiting colour on an edge that breathes while the
agent asks). The seat header is a mark, the session with its state and
whether the owner is here, and on the right the takeover control, the level
and the theme; the wordmark and the repository link live in the mark and a
credit line under the page. On a desktop the terminal is a plain window with
no title bar, sized by the page (by width and by the height the dock takes),
and the controls are a card of their own under it; on a phone the output
starts at the top, under a strip that says the grid size and holds fit/actual.
`components/collab/guest/chrome.tsx` and the `vp-guest-*` rules in
`styles.css`.

**Guest.** A separate front-end root, not the panel with parts switched off:
`web/collab.html`, built by `vite.collab.config.ts` after the panel's build.
Not a second input of the panel's build, because rollup then splits what the
two share into common chunks and the panel's first paint changes for a page
its owner never loads. It imports nothing that talks to the panel's API or
socket; everything goes through one `GuestTransport`, which the harness
(`collab-harness.html`) replaces with a recorded one. The header carries the
session's name, whether the owner is here (never the owner's name), and the
guest's level. The terminal is the owner's grid: centred in a card on a desktop with
the controls docked underneath; on a phone at 11px with sideways scroll and a
fit-width toggle. `keys` shows a status line and Esc, and folds out the key row
only while the session is waiting. `propose` shows its latest proposal and its
state, the earlier ones folded, and one input. Ended states are a whole page
with one sentence: revoked, expired, session ended.

The guest's terminal draws as the owner's does: the WebGL renderer (the
renderer setting of the browser applies, and a lost context falls back to
the DOM one), the Unicode 11 widths, geometric box drawing, and the owner's
local echo for a drive seat on one of the agents it knows. The status tells
a seat that types which agent it is (`echo`, the program's name and nothing
else, `echoAgentOf`); `echoAgentCases.json` holds the two ends of that rule
to the same cases. Over a 300 ms round trip a guest's keys took 311 ms each
to appear while the owner's took 4.

`drive` on a desktop has no box: the terminal takes the keys once clicked,
and the dock is the state, a hint, and Stop. On a phone it keeps the box and
an always-open key row with Esc and Tab. Its header carries "take over",
then "waiting for the owner" with a way to withdraw, then "you have
control" with "give back"; while in control the terminal fills the window at
a fixed size and the grid follows it. Answers and dropped keys are a passing
line over the screen. The owner's side of a takeover is a prompt at the top
of the panel, and the card's row says "in control" with "take back" beside
it while it holds.

**Somebody else on a session.** Every mark of it is one colour,
`--vp-live` (a rose in both themes, away from the accent, the states and the
danger red), and never the colour alone: a hand for a guest in control, a
keyboard for guests who can press keys, an eye for guests watching, each
with a name or a number. `presenceOf` ranks them; only a guest with the
screen open counts, and an invite nobody has open is a grey eye with no
tint. The sidebar row and the title wear it as a pill, and the terminal of
a session somebody is on wears a ring inside its edge. A guest's keys reach
the owner's pages as `keys` events (`collabkeys.go`): glyphs -- `a`, `␣`,
`⏎`, `⌫`, `^C`, `Esc`, arrows, `⧉` for a paste, never a paste's text, and
nothing for what the terminal reports by itself -- gathered per seat to an
event every 80 ms, and sent without waking the session's guests. On the
owner's side (`collab/activity.ts`, `collab/LiveMarks.tsx`) each key is a
keycap rising from the row and the title; the ring brightens and the
guest's name sits at the cursor while they type; Ctrl-C, Esc and a keys
seat's Stop bounce the pill. In another session the same keys are a card in
the corner -- who, which session, the line as they type it, "show" -- one
card updated in place, gone four seconds after the last key. Behind another
tab the title starts with who is in which session and the icon carries a
dot, for eight seconds after the last key; Stop and Ctrl-C also notify, as a
takeover request and a suggestion do. The toast for a guest starting to type
is gone: the keys say it every time.

The keys a guest types are shown to the owner as they type them, which the
terminal itself does not always do -- a password at a prompt that does not
echo. The owner's terminal is the owner's: tmux, the audit log and the
panel's own socket already put every byte typed into it within the owner's
reach, and a guest is told by the invite that what they press is pressed in
somebody else's terminal.

Motion is only what `styles.css` already has: `vp-panel-in`, `vp-sheet-up`,
`vp-fold`, `vp-collapse`, `vp-pop-in`, `useSlidingMarker` -- and the live
marks' own, `vp-live-*`, which stop under reduced motion.

## 7. Phases

Planned as four (seats and `view`, then `keys`, `propose`, `drive`), built as
one, because the security surface is the seat and its route table, and the
later levels only add rows to it. The chat bridge does not yet relay
proposals.

## 8. Decisions taken

- Seats, not second accounts: an account raises "can this person see other
  projects", which is a permission model this panel does not have.
- `drive` is built, on a seat, capped at 24 hours, online-only by default.
  writable-links.md's refusal stands for URLs.
- No transcript view, no structured permission cards: the screen and the keys
  are the interface for every agent alike.
- Files are not part of this.

## 9. Guards seen red

Each of these was removed and the named test watched fail, then restored:

| Guard | Test that fails without it |
|---|---|
| the seat in the path must be the cookie's | `TestASeatReachesOnlyItsOwnSession` |
| the origin check on seat routes | `TestASeatWriteFromAnotherOriginIsRefused` |
| `seatCan` | `TestEachLevelReachesItsRoutesAndNoOthers` |
| keys only while waiting | `TestKeysWorkOnlyWhileTheAgentWaitsExceptStop` |
| drive only while the owner is here | `TestDriveTypesAtOnceButOnlyWhileTheOwnerIsHere` |
| a proposal decided once | `TestDecide…`, `TestAProposalIsTypedOnlyWhenApprovedAndOnlyOnce` |
| an invite claimed once | `TestClaim…`, `TestAnInviteOpensOneBrowserAndThenNothing` |
| only `drive` has an input side (was `CloseRead`) | `TestAFrameFromTheGuestClosesTheScreen` |
| the guest as a background viewer | `TestAGuestNeverTakesTheGrid` |
| drive clamps the expiry | `TestDriveIsADayAtMost` |
| taking back ends open screens | `TestTheScreenShowsThePaneAndClosesTheMomentTheSeatIsTakenBack` |
| the sweep ends open screens | `TestTheSweepEndsExpiredSeatsAndTheirScreens` |
| the caps (proposals, screens, seats) | `TestAProposalQueueHasAnEnd`, `TestOneSeatHoldsAFewScreensAtMost`, `TestTooManySeatsAreRefused` |
| wrong codes burn the invite | `TestACodeIsAskedForAndWrongOnesEndTheInvite`, `TestWrongCodesBurnTheInvite` |
| the reason recorded before a delete | `TestAScreenLookingDuringARevokeSaysRevoked` |
| a code try spent before the check | `TestWrongCodesBurnTheInvite` |
| burning leaves a claimed seat | `TestBurningLeavesAClaimedSeat` |
| the queue cap inside the insert | `TestAProposalQueueIsCappedInTheInsert`, `TestAProposalQueueHasAnEnd` |
| opening the screen rate-limited | `TestOpeningTheScreenInALoopIsRefused` |
| invisible characters refused | `TestTextIsTypedAsWrittenOrRefused` |
| the guest's proposals restated | `TestAGuestSeesItsProposalsAndNothingAboutThePanel` |
| typing only while the owner is here | `TestDriveTypesIntoTheTerminalLikeAnotherDevice` |
| the typing rate | `TestDriveTypesIntoTheTerminalLikeAnotherDevice` |
| "started typing" said once a burst | `TestDriveTypesIntoTheTerminalLikeAnotherDevice` |
| nobody to ask while the owner is away | `TestATakeoverEndsWhenTheOwnerLeavesOrTheLevelDrops` |
| the owner leaving, or the level dropping, ends a takeover | `TestATakeoverEndsWhenTheOwnerLeavesOrTheLevelDrops` |
| the owner's take-control ends a takeover | `TestATakeoverIsAllowedByTheOwnerAndEndsWithTheGridBack` |
| one answer per request | `TestATakeoverIsAllowedByTheOwnerAndEndsWithTheGridBack` |
| the grid handed back on every ending | `TestATakeover…` (both) |
| the guest's palette taken with the grid, followed while it drives, given back | `TestATakeoverTakesTheGuestsPaletteAndGivesItBack` |
| `HandBack` gives the next holder's palette back | `TestHandingTheGridBackHandsThePaletteBack` |
| a seat that types alone keeps a takeover with the owner away | `TestATakeoverOnASeatThatTypesAloneOutlastsTheOwner` |
| the owner's page reconnecting does not end a takeover | `TestATakeoverEndsWhenTheOwnerLeavesOrTheLevelDrops` |
| falling behind keeps the grid; a size read after the drop is not "taken"; the owner taking it meanwhile is | `TestAGuestInControlWhoFallsBehindKeepsTheGrid` |
| a guest's output gathered to a frame per 16 ms | `TestAGuestScreenKeepsUpWithAChattyPane` |
| only a seat that types is told the agent, and only its name | `TestOnlyASeatThatTypesIsToldTheAgent` |
| the guest's agent rule is the owner's | `TestEchoAgentMatchesTheClient` |
| keys become glyphs; a paste is one, never its text; reports are none | `TestKeyGlyphs` |
| keys gathered per seat, sixteen at most | `TestKeysAreGatheredPerSeat` |
| a drive seat's typing and a keys seat's Stop reach the owner's pages | `TestAGuestsKeysReachTheOwnersPages` |
| a drive seat says its theme, another never does | `collab-check` (the frames the guest page sends) |
| `HandBack`: only by the holder, never to a guest or a tab behind | `TestHandingBackABorrowedGridGivesItToTheOwnerAtOnce` |
| the event kinds the page knows | `TestCollabKindsMatchTheClient` |

Two did not go red, and why:

- **The queue in front of a guest's keys.** Writing from the socket's loop
  instead passes `TestAPaneThatDoesNotReadCannotHoldTheGuest`: the write goes
  to the attached tmux client, which keeps reading, so nothing blocked in
  the measurement. The queue stays, for a tmux server that falls behind;
  the test holds that a flood does not delay a revoke, which is the
  behaviour, whatever the mechanism.
- **A size from a guest applied only while it holds the grid.** It was an
  equivalent mutant: `Live.Resize` already ignores a viewer that is not the
  controller. The check was removed rather than kept as a second rule that
  could one day disagree with the first.
