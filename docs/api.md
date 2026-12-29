# The HTTP API

Everything the panel's own frontend does, an agent can do. This is that
interface, written down so it can be depended on.

`docs/api.md` is checked against the router by
`TestTheAPIDocCoversEveryRoute`: an endpoint that exists and is not on this
page fails the build, and so does a line here for a route that has been
removed.

## Getting in

A browser signs in with a password and keeps a cookie. A program should not have
to: the cookie expires, it is `SameSite=Strict`, and obtaining one means posting
the password and keeping a jar. Use an API token instead.

Make one in **Settings → API tokens**, or:

```sh
curl -sX POST https://panel.example:18443/api/settings/tokens \
  -b cookies.txt -H 'Content-Type: application/json' \
  -d '{"name":"deploy bot"}'
# {"token":"pOsC…","id":"…","prefix":"pOsC7x2p","name":"deploy bot"}
```

The response is the only time the token is readable. The database keeps a
SHA-256 of it, so a leaked backup does not hand over live credentials, and
there is no "show it again".

Then, on every request:

```
Authorization: Bearer pOsC…
```

Tokens do not expire, which is the point: an agent left running for a fortnight
should not stop working because a session TTL passed. Revoke one at a time from
the settings page or with `DELETE /api/settings/tokens/{id}`; revocation takes
effect on the next request. The devices list shows where a token was last
used from, and a use from a new address is announced on every open
page. Changing your password signs out every browser and
leaves tokens alone, and revoking a token leaves your password alone.

A token carries exactly the authority of the account that made it. There are no
scopes, and pretending otherwise with a `scope` field nobody enforces would be
worse than saying so.

## Conventions

- JSON in, JSON out. `Content-Type: application/json` on anything with a body.
- Errors are `{"error": "..."}` with a status that means something: `400` you
  sent something malformed, `401` sign in, `403` not allowed from here, `404` no
  such thing, `409` the state you assumed has changed, `503` the panel cannot
  reach its own database.
- Arrays are always arrays. An endpoint that has nothing to return sends `[]`,
  never `null`.
- Timestamps are Unix seconds.
- Ids are opaque strings. Do not parse them.

## Health

### `GET /api/health`

Open, no credential needed. What a monitor should watch.

```json
{"ok": true, "version": "v0.4.0", "commit": "a1b2c3d", "tmuxVersion": "3.6",
 "live": 4, "passkeys": true}
```

`ok` is `false` when the panel cannot write to its database, and `stale` then
carries the reason. The terminals are unaffected by that — they belong to tmux —
which is exactly why `ok: true` was not enough on its own.

`version` and `commit` together identify the build. Comparing them across a
reconnect is how the panel's own frontend notices it has been upgraded.

## State

### `GET /api/state`

Everything on screen, in one object: projects, sessions, which sessions are
live, the manual ordering, whether states are being guessed, whether the hooks
are installed, and any storage warning.

This is the one to poll if you are not using the WebSocket. It is also what the
socket pushes, so the shapes are identical.

Archived projects are not in `projects`, and their sessions are not in
`sessions`, although those sessions are still running. They are listed in
`archived` instead: `id`, `name`, `path`, `archivedAt`, `archivedAuto` (the
idle rule archived it), `lastActiveAt`, and `sessions` and `waiting`, which
count its sessions still running and those waiting for a person.

### `GET /api/system`

CPU (overall, `cpuUser`/`cpuSystem`/`cpuIowait`/`cpuSteal` breakdown and per-core
`corePercents`), memory (`memTotal`, `memAvailable`, `memFree`, `memCached`), swap,
disk space and block I/O (`diskIoReadable`, `diskReadRate`, `diskWriteRate`,
`diskReadBytes`, `diskWriteBytes`), non-loopback network throughput, Linux PSI
10-second stall averages (`psiCpu`, `psiMem`, `psiIo`), load and uptime.
`cpuPercent` is `null` until there are two samples to difference, and `cpuReadable`
is `false` where there is no `/proc/stat` at all. A machine that cannot be
measured says so rather than reporting zero.

### `GET /api/usage`

What each session's process tree is costing right now, keyed by session id:

```json
{"readable": true, "cores": 16,
 "sessions": {"s_abc": {"cpuPercent": 24.1, "rss": 831258624, "procs": 7}}}
```

`cpuPercent` is a share of the **whole machine**, the same denominator
`/api/system` uses, not top's, where 100% means one core. Both numbers appear
within an inch of each other in the UI, and a session reading "310%" beside a
machine reading "31%" invites exactly one wrong conclusion. `cores` is there to
convert if you want the other convention.

`rss` sums the resident set across the tree and so double-counts pages shared
with forked children; it is an over-estimate, like every tree total. `procs` is
how many processes were found, which is what says whether the reading means
anything: 1 is a bare shell.

A session's processes are its pane's tree **and** anything that has left it:
a process whose parent exited -- `cmd &` from a shell that returned, `nohup`, a
dev server -- is reparented away from the pane, and is found instead by the
`VIBEPANEL_SESSION_ID` its environment inherited. `cpuPercent` is the sum of
its processes' shares over the window, a process born inside the window
counting everything it did.

`top` is the five busiest, each with `pid`, `start`, `name` (the kernel's
fifteen-character comm), `cmd` (the command line, shortened to one line of 200
characters; for Claude Code's shell wrapper, the command it `eval`s), `rss`,
`cpuPercent`, and `detached: true` for one found by its environment.

A session whose pane has gone is **absent** rather than zero, because zero is a
real reading. `readable` is `false` where there is no `/proc` to walk.

Deliberately not part of `/api/state`: that snapshot is broadcast to every
viewer whenever it changes, and a number that moves every tick would make every
tick a broadcast.

## Token usage

Two different things are called "usage" and "tokens" in this API, so the names
here are deliberately long. `/api/usage` above is CPU and memory *right now*.
`/api/settings/tokens` is API credentials. This section is **token spend**, read
out of the coding agents' own transcripts.

### `GET /api/token-usage?days=&project=&tool=`

What the agents recorded spending, by day, by month, by agent session, by
project and by tool.

```json
{"scannedAt": 1787900000, "scanning": false, "passMs": 35, "passError": "",
 "sources": [{"tool": "claude", "root": "/home/me/.claude/projects", "found": true,
              "files": 430, "bytes": 1257242624, "skipped": 0},
             {"tool": "codex", "root": "/home/me/.codex/sessions", "found": false,
              "absent": true, "problem": "not found", "files": 0, "bytes": 0, "skipped": 0}],
 "today": "2026-08-27", "from": "2026-07-29", "to": "2026-08-27", "days": 30,
 "countCacheReads": true,
 "total": {"input": 91234, "output": 5954333, "cacheRead": 812004112,
           "cacheWrite": 44120983, "requests": 67339},
 "byDay":   [{"day": "2026-08-27", "input": 12, "output": 478564, "cacheRead": 0,
              "cacheWrite": 0, "requests": 1820}],
 "byDayModel": [{"day": "2026-08-27", "model": "claude-opus-5", "input": 12,
                 "output": 478564, "cacheRead": 0, "cacheWrite": 0, "requests": 1820}],
 "heatmap": [{"day": "2026-08-27", "…": "the same shape, always the last 371 days"}],
 "byMonth": [{"day": "2026-08", "…": "the same shape, every month there has been"}],
 "byTool":  [{"tool": "claude", "input": 0, "output": 0, "cacheRead": 0,
              "cacheWrite": 0, "requests": 0, "files": 430, "skipped": 0,
              "problems": 0, "problem": ""}],
 "projects": [{"id": "p_abc", "name": "vibepanel", "path": "/home/me/vibepanel",
               "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0,
               "requests": 0}],
 "sessions": [{"session": "1e85b81b-…", "tool": "claude", "cwd": "/home/me/vibepanel",
               "models": "claude-opus-5", "firstDay": "2026-08-23",
               "lastDay": "2026-08-27", "days": 5, "input": 0, "output": 0,
               "cacheRead": 0, "cacheWrite": 0, "requests": 0,
               "projectId": "p_abc", "projectName": "vibepanel"}],
 "sessionCount": 312, "sessionLimit": 200}
```

**These are the agents' numbers, not the panel's.** They are read from the files
Claude Code and Codex write for themselves — `~/.claude/projects/**/*.jsonl` and
`~/.codex/sessions/**/*.jsonl` — so a `claude` run in a terminal this panel
never started is counted, and a session the panel did start that ran something
with no transcript is not. Nothing is estimated; there is no token count derived
from character counts anywhere in this.

**A transcript that is deleted keeps what it counted.** Claude Code removes
transcripts after `cleanupPeriodDays` (thirty by default); the rows read from
them stay, so `byMonth`, `heatmap` and any long range are not emptied a month at
a time. A file that comes back at the same path is read again as new. And **a
request is counted once** however many transcripts carry it -- a resumed session
replays its history into a new file, a forked subagent starts from its parent's
-- by Claude Code's `message.id` and `requestId`, held by the first transcript
that recorded it.

`session` is the **agent's** session id, out of its own transcript. It is not a
vibepanel session id and there is no mapping between them: neither agent
publishes the id of the transcript it is writing, so the honest unit is the
agent's own session. `cwd` is what ties a session to a project, matched by
directory containment: `/home/me/api-v2` is not inside `/home/me/api`.

`found: false` in `sources` means that agent contributed nothing **because
nothing could be read**, with `problem` saying why. That is not the same claim as
zero spend and must not be rendered as one. `absent: true` narrows it: the agent
is not on this machine at all -- no directory, or a database never created -- so
there was nothing to read and the totals are complete without it. The panel
warns only about `found: false` sources that are not absent. `skipped` counts records the reader
could not use, so a non-zero value makes every total below it a lower bound.

`scannedAt` is zero until the first pass over the transcripts has finished.
Until then there is no answer yet, which is also not zero. A `GET` starts a
pass in the background when the last one is more than 30 seconds old, and never
blocks on it.

Counts are normalised across the seven agents: `input` is what was sent
**fresh**, with cache reads in `cacheRead`. Codex's own `input_tokens` includes
its cached part and is split here; Claude's, opencode's, Hermes', pi's, omp's and agy's
do not and are not. opencode reports reasoning tokens separately and they are
folded into `output`; Hermes, pi and omp already count them inside output, so
they are not added again. An omp subagent's spend is its session's, as a Claude
Code subagent's is.

`byDayModel` keeps a separate bucket for each day and model, using the same
project, tool and date filters as `byDay`. It supplies the actual amounts for
a stacked daily chart rather than estimating them from whole-window shares.

`days` is the range for `byDay`, `byDayModel`, `byModel`, `total`, `byTool`,
`projects` and `sessions`,
clamped to 1–3660 and defaulting to 30. `heatmap` is always the last 371 days
(53 whole weeks) and `byMonth` is always every month. A range control should
not be able to make a year grid into a broken one. `project` is a project id,
never a path; `tool` is `claude`, `codex`, `opencode`,
`hermes`, `pi`, `omp` or `agy`. An unknown value of
either is a 400 rather than an empty chart.

A `project` filter covers the project's directory **except the projects nested
inside it**, which is the same attribution as the `projects` rows: work in a
nested directory belongs to the innermost project. A filtered `total` is
therefore equal to that project's row in an unfiltered response, and the
filtered views of every project add up to no more than was spent. Share links
scoped to a project count the same way.

Each Claude request is counted once, from whichever of its transcript lines has
the largest `output_tokens`: lines written mid-stream carry a placeholder. Records with no tokens at all (Claude Code's `<synthetic>`)
are not requests. A forked Codex thread does not count the parent history it
replays. When a reader changes what it produces, every transcript is read again
on the next pass, and the old numbers stay on screen until each file's new ones
replace them.

`sessions` is capped at `sessionLimit`, biggest first, with `sessionCount`
saying how many there were.

### `POST /api/token-usage/refresh`

Reads the transcripts again now. `202` with `{"started": true}`, or `started:
false` when a pass was already running. It does not wait: a first pass over a
year of history is seconds of disk, and the numbers arrive on the next `GET`.

### `GET /api/token-usage/settings`
### `PUT /api/token-usage/settings`

`{"countCacheReads": true}`. Whether a total counts cache reads; on unless
turned off. Off, a total is `input + output + cacheWrite`. The four columns
are sent either way and nothing is re-read: the next `GET /api/token-usage`
says which in `countCacheReads`, ranks its projects, sessions and models by
that total, and share links' `spend` totals follow it too
(`spend.countsCacheReads`).

Transcript **contents** are never served by either endpoint. The panel reads
counts and timestamps out of those files and nothing else leaves the machine.

## Projects

### `GET /api/projects/{id}/files?path=`
### `GET /api/projects/{id}/download?path=`
### `GET /api/projects/{id}/preview?path=`
### `GET /api/projects/{id}/preview/render?path=&scripts=`
### `GET /api/projects/{id}/inline?path=`
### `PUT /api/projects/{id}/file?path=`
### `GET /api/projects/{id}/archive-entries?path=`
### `GET /api/projects/{id}/sqlite?path=&table=`
### `POST /api/projects/{id}/upload?path=`
### `POST /api/projects`
### `PATCH /api/projects/{id}`
### `DELETE /api/projects/{id}`
### `POST /api/projects/reorder`
### `POST /api/projects/{id}/archive`
### `POST /api/projects/{id}/restore`
### `POST /api/ephemeral`
### `DELETE /api/ephemeral/{id}`
### `POST /api/ephemeral/{id}/keep`
### `PUT /api/settings/ephemeral-idle`

`POST /api/projects` takes `{"path": "...", "name": "..."}`; a leading `~` is
expanded and the name defaults to the directory's base. `PATCH` accepts `name`
and `pinned`. `DELETE` kills every session in the project and then removes it.
It does not touch the directory.

`POST /api/ephemeral` takes `{"title": "..."}` (optional) and makes a throwaway
workspace: a fresh directory under the ephemeral root (a sibling of the data
dir by default, `--ephemeral-dir` to move it; never inside it) and a project
row flagged `ephemeral`. Starting an agent in it is the ordinary
`POST /api/sessions` with the returned project id. `DELETE /api/ephemeral/{id}`
ends every session in it, removes the directory and the row — the one route in
the panel that deletes a directory on purpose — and refuses a project that is
not flagged ephemeral. Ephemeral workspaces are never archived by the idle
rule and take no part in reorder or pinning. Ending a workspace's last agent
session (`DELETE /api/sessions/{id}`, or the Resources page's end-project)
deletes nothing: the scratch terminals beside it end, and its
`lastActiveAt` is set, which starts the clock; so does an agent that exits or
is gone on its own. `PUT /api/settings/ephemeral-idle`
takes `{"hours": 0|1|6|12|24|48|72|168}`, how long an ended workspace is kept;
past it the hourly sweep removes the directory and the row, with one
`ephemeral.destroyed` row that says so. A workspace with an agent still running
in it is never swept. 0 keeps ended workspaces until deleted; unset is 24.
`POST /api/ephemeral/{id}/keep` takes `{"name": "..."}` (optional;
the first agent session's title otherwise) and makes the workspace an ordinary
project: the flag goes, the directory stays where it is, and no rule above
applies to it again. 409 for a project that is not ephemeral.
A workspace whose directory's parent is no longer one of the panel's roots
(the default, or a directory carrying its marker) is never deleted: the sweep
and `DELETE` both make it an ordinary project instead, with an
`ephemeral.kept` row, and `DELETE` answers 409 with code
`ephemeral_outside_root`.

`reorder` takes `{"ids": [...]}` in the order you want and switches the panel to
manual ordering.

`archive` hides a project and `restore` brings it back; both answer with the
project. Archiving ends nothing: the sessions keep running in tmux, and the
notes and todos stay. What changes is who is told about it -- `GET /api/state`,
the chat bridge and share walls leave it and its sessions out. Archiving an
archived project, or restoring one that is not, succeeds and changes nothing.
A restored project counts as just active and loses any manual position.

`POST /api/projects` with the directory of an archived project restores that
project and answers `200` rather than `201`: nothing was created.
`POST /api/sessions` in an archived project is a `409`.

Paths in `files`, `download`, `preview`, `file` and `upload` are relative to the project
root and are resolved through it: a path that leaves the project is refused,
symlinks included.

`preview` is `download` with a ceiling and an opinion. It answers with the
bytes, and says what it decided they are in `X-Preview-Kind`: `text`, `image`,
`pdf`, `video`, `audio`, `archive`, `sqlite` or `binary`. An `archive` or a
`sqlite` is answered with its headers and no body, with or without `meta=1`:
the viewer reads it from `archive-entries` or `sqlite`, below. With `meta=1`, a media kind -- image,
PDF, video, audio -- is answered with its headers and no body, whatever its
size: the viewer then streams it from `inline`. Without it an image or a PDF
is sent as before, for a tab older than the viewer. For an image or a PDF, `X-Preview-Type` carries the media type it
matched, from a short whitelist. That header is what the caller should build a
`Blob` from, because the response itself is still `application/octet-stream`
with `nosniff` and an `attachment` disposition. Nothing a project contains is
ever offered to a browser as something to render on the panel's origin.

The kind comes from the leading bytes, never from the extension: a `Makefile` is
text and a `notes.txt` holding a tarball is not. SVG is deliberately read as
text rather than drawn: it is a document with scripting in it.

Three limits, and each answers differently:

- Over **8 MiB** (`previewMaxBytes`), an image or a PDF is `413`. Half a picture
  draws nothing, so there is nothing useful to truncate to.
- Text is **truncated**, never refused: at 2 MiB or 50,000 lines, whichever
  comes first, cut back to the last whole line. `X-Preview-Truncated: true` says
  it bit, and the panel says so on screen. A two-gigabyte log is worth clicking;
  only the top of it is ever read.
- Text in another encoding is decoded to UTF-8 here, and
  `X-Preview-Encoding` names what it was: `UTF-16 LE` or `UTF-16 BE` for a
  file that starts with a byte-order mark, `Latin-1` for one with no NUL that
  is not UTF-8 and has hardly a control character in it (`browse.Decode`). It
  is decoded first and cut afterwards, to the same budget, because in UTF-16 a
  newline is two bytes. UTF-8 carries no header.
- A text file sent **whole and as it is on disk** carries
  `ETag: "<sha256 of its bytes>"`, the version `PUT …/file` asks for. A
  truncated one carries none, because a save of a cut-short view would save
  the cut; nor does a decoded one, whose bytes on disk are not the UTF-8 that
  was sent, so no save could ever match it.
- Anything else — a NUL byte or invalid UTF-8 in what was read — is `binary`:
  a `200` with the first **64 KiB** (`previewHexBytes`), and
  `X-Preview-Truncated: true` when the file is longer. The panel draws them as
  offset, hex and ASCII. This was a `415` until the viewer could show bytes, and
  a browser logs every 4xx as a failed request; a panel older than this treats
  the new kind as one it cannot draw and offers the download, as it did.

`inline` is `download` for the viewer's media: the same file, contained the
same way, with `Content-Disposition: inline` and ranges, and no preview cap --
an `<img>`, `<video>` or `<audio>` streams what it plays. The type comes from
the bytes and from one list (`browse.MediaTypes`: PNG, JPEG, GIF, WebP, AVIF,
ICO, BMP, PDF, MP4, QuickTime, WebM, Ogg, MP3, WAV, FLAC, M4A; and SVG: a
`.svg` whose first bytes hold an `<svg` element). Anything else is the download's
`application/octet-stream` attachment. Every inline response carries
`Content-Security-Policy: sandbox`, so an SVG opened at its own address is a
document with no scripts and an opaque origin rather than a page on the
panel's. A PDF included: the viewer reads it with pdf.js, which fetches the
bytes, and a sandbox on a response does nothing to a fetch. The policy keeps
the panel's `frame-ancestors 'none'`: an `<img>`, `<video>` or `<audio>` is
not a frame, and nothing else draws these.

`PUT …/file` saves a text file from the viewer's editor. The body is the new
content, UTF-8, at most **2 MiB** -- the text preview's bound, so anything the
viewer shows whole can be sent back. `If-Match` is required and is the `ETag`
the preview sent; the answer is `200` with the new `ETag`, in the header and
as `{"etag": "\"…\"", "size": n}`.

- No `If-Match`, or `*`, is `428`: a write that does not say what it replaces
  overwrites whatever an agent wrote since the page loaded.
- An `If-Match` that is not the sha256 of what is on disk now is `412`, with
  "the file was changed after you opened it". The file is untouched. Two saves
  of one version through the panel at once are one `200` and one `412`, never
  two `200`s.
- The file must exist (`404` otherwise: this does not create files), be a
  regular file inside the project with symlinks resolved (`403` for a link
  that leaves it; a link inside it saves its target and stays a link), and
  still be what the viewer shows as UTF-8 text: read again here, an image, an
  archive, a binary, a file of control characters or a UTF-16 or Latin-1
  file is `415`, and a text file
  past 2 MiB is `413`, since it was only ever shown cut short. New content
  past the bound is `413`; content that is not UTF-8, or holds a NUL, is `400`.

The write is a temporary file beside the original and a rename over it, so a
reader sees the old file or the new one and never half; the file's permission
bits are kept. Each save is an audit row, `files.write`, with who, the
project, the path written and the size.
`archive-entries` is an archive's table of contents, as JSON; nothing in the archive
is served or opened. A zip (`PK`), a gzip stream, a POSIX tar (`ustar` at
byte 257), else `415`:

```json
{"format": "zip", "entries": [
  {"path": "dir/b.txt", "size": 2, "modified": 1700000000, "isDir": false},
  {"path": "../../etc/passwd", "size": 1, "modified": 0, "isDir": false, "unsafe": true}
 ], "truncated": false}
```

`format` is `zip`, `tar`, `tar.gz`, or `gzip` -- one compressed file with no
tar in it, listed as one entry named after the stream (or the file without
`.gz`), with `size` `-1` and a `note` saying why: gzip keeps the size only
modulo 4 GiB. `modified` is Unix seconds, `0` when the archive does not say; a
zip with no extended timestamp records local time with no zone, and it is read
as UTC and marked `"wall": true`. Show such a time in UTC, which is the time as
it was written; shown in the reader's zone it moves by that zone's offset, for
a time that was never UTC. `wall` is absent from every other entry: a tar's
times and a zip's extended timestamps are instants. A name is listed as the archive holds it, and `unsafe` marks one an
extractor could be led outside its directory by: absolute, a drive letter, a
`..` element, a backslash.

What is read is bounded, and an archive cannot claim its way past it: a zip's
end record and central directory, at most 32 MB of the directory, and a
directory the file is too small to hold is `422` before any of it is read; a
tar's headers, seeking over every entry's bytes, with at most 16 MB of PAX
records and long names read; a `tar.gz`, which cannot be seeked through, at
most 64 MB inflated. Past 10,000 entries, or past one of those bounds, the
listing stops, `truncated` is `true`, `X-Preview-Truncated: true` is set, and
`note` says which. A damaged archive is `422` with a sentence; one damaged after
some entries is those entries and a `note`.

`sqlite` is a SQLite database's tables and the first rows of one, as JSON. The
file must start `SQLite format 3\0`, else `415`. It is opened read-only and
immutable (`?mode=ro&immutable=1`), so nothing is written and nothing appears
beside it -- no `-wal`, no `-shm`, no lock taken on a file another process may
be writing. The price of `immutable` is that rows still in another process's
`-wal` are not seen. Every statement stops at two seconds.

```json
{"tables": [{"name": "people", "kind": "table", "rows": 250,
             "columns": [{"name": "id", "type": "INTEGER"}, {"name": "photo", "type": "BLOB"}],
             "sql": "CREATE TABLE people (...)"}],
 "table": "people", "columns": [...],
 "rows": [[1, {"blob": 4096}], [2, null]], "more": true}
```

`tables` are the tables and views, by name, without SQLite's own; at most
1,000. `rows` is `-1` when it was not counted: always for a view, since
counting one runs it, and for a table whose count ran out of time. `table` is
the one asked for with `?table=`, else the first; a name the database does not
list is `400` and nothing runs, and the name is quoted in the statement as
well. Up to 200 rows, `more` when there are others, and at most 200 columns
and 4 MB of text across them, with `note` saying which bound bit. A cell is
`null` for NULL, a number for a REAL or an INTEGER that a double holds
exactly, a string for TEXT, `{"int": "..."}` for a larger INTEGER,
`{"real": "+Inf"}` for an infinity, `{"blob": n}` for a BLOB of `n` bytes --
never its bytes -- and `{"text": "...", "more": true}` for TEXT cut at 1,000
characters. A file that is not a readable database is `422` with a sentence;
a statement past its time is `422` saying so.

A directory is `400`, and so is a FIFO, a socket or a device node: opening a
FIFO with no writer never returns, and it would take the request goroutine and
graceful shutdown with it.

A text response also carries `X-Preview-Markup: html` or `svg` when a *second*
endpoint would draw the file as a page. The bytes in that response are
unchanged by it: still an attachment, still `application/octet-stream`.

`preview/render` is that second endpoint, and it is a separate route rather than
a flag for the same reason a share token is narrowed by its route: exactly one
handler in the panel can produce an inline `text/html` response out of a project
directory, and it is this one. It serves `.html`, `.htm`, `.xhtml` and `.svg`
and answers `415` to everything else; the content type comes from a two-entry
whitelist and never from the file. Over 8 MiB is `413`.

What it sends with the bytes is the feature:

- `Content-Security-Policy: default-src 'none'; img-src data: blob:; media-src
  data: blob:; font-src data:; style-src 'unsafe-inline'; base-uri 'none';
  form-action 'none'; frame-ancestors 'self'; sandbox`. `default-src 'none'` is
  what keeps a preview from making an outbound request — a remote `<img>`, a
  webfont, a nested `<iframe>` — the moment somebody clicks a file. The
  `sandbox` directive gives the document an opaque origin, so it holds even when
  this URL is opened in a tab, where an `<iframe sandbox>` attribute would not
  apply.
- `Content-Type` from the whitelist, `X-Content-Type-Options: nosniff`,
  `Content-Disposition: inline`, `Cache-Control: no-store`.

`scripts=1` — and only exactly `1` — adds `script-src 'unsafe-inline'` and makes
the sandbox `sandbox allow-scripts`. `allow-same-origin` is never emitted, in
either the header or the attribute the panel sets: with it the document would be
on the origin holding the session cookie. The effective sandbox is the
intersection of the two, so the decision is the server's and editing the
attribute in a browser does not move it.

The residual is written out in `internal/httpapi/preview_render.go`: a preview
can still draw anything it likes, and a click on a link inside it can navigate
the frame to a remote page.

## Sessions

### `POST /api/sessions`
### `PATCH /api/sessions/{id}`
### `DELETE /api/sessions/{id}`
### `POST /api/sessions/{id}/restart`
### `GET /api/me/v1`
### `PATCH /api/me/v1`

A session's own door (`docs/cli.md`, `vibepanel me`). The credential is
the session's derived token -- `VIBEPANEL_TOKEN` in its environment, the
same one its state reporter uses -- as a Bearer, with the session's id in
`X-Vibepanel-Session`; it names that one session and reaches this prefix
and nothing else, and no route under it reads another session (the one
that names another is a message, below). `GET` answers what the
session may know about itself: `{id, project, title, state, summary,
progress, labels, pinned, exited}`. `PATCH` takes any of `title`, `state`
(with an optional `why`, kept as a notice the chat card shows), `summary`
(120 characters), `progress` (0-100, -1 clears), `labels` (at most five of
24 characters), and answers the same view. Audited `session.info`; a token
that is not the named session's is `me.rejected`.

### `POST /api/me/v1/say`
### `POST /api/me/v1/notify`
### `POST /api/sessions/{id}/say`
### `POST /api/sessions/{id}/notify`

A session speaking, through its own door or the owner's. `say {text}`
(1000 characters) is a line in the session's messages: the chat card shows
it as the last thing the session said and the routes push it by their
rules; every open page gets a quiet toast. 204. `notify {text, level,
choices}` is an explicit call for attention: a toast and a browser
notification on every open page, and a card on every paired contact
whatever the session's state (muted contacts excepted, and in quiet hours
only an `ask`), with up to four choices of twelve characters as buttons; a
pressed choice is typed into the session. `level` is `info`, `warn` or
`ask`; choices make it `ask`. Answers `{contacts}`, how many were sent to.
Rate: 60 says and 6 notices a minute per session; 429 with `Retry-After`
after. Audited `session.said` and `session.notified` with byte counts, not
words.

### `POST /api/me/v1/send`
### `POST /api/sessions/{id}/attach`
### `GET /api/sessions/{id}/attachments`
### `GET /api/sessions/{id}/attachments/{name}`

A file a session sends, or the owner attaches to it: multipart with `file`
and an optional `caption` (200 characters), 16 MiB a file, a hundred an
hour per session, the newest twenty kept under
`<data>/sessions/{id}/attachments/`. Answers `{name, bytes, size, url,
at, contacts}`: the name as kept (letters, digits, dots, dashes; a second
of the same name is numbered, never a replacement), where the signed-in
owner downloads it, and how many paired contacts got it -- an image as a
photo, anything else as a card with the link. Every open page gets a
`notice` with `level: "file"` and the `url`. The download route is under
the session cookie: images, audio, video and text inline with `nosniff`,
everything else -- HTML and SVG included -- as a download under
`Content-Security-Policy: sandbox`. Audited `session.sent` with the name
and the byte count.

### `POST /api/me/v1/input`
### `GET /api/me/v1/input/{reqID}`

Asking to type into another session's terminal (`docs/messages.md`,
"Typing into another session"). `POST {to, text, enter}`: `to` a session
id or the exact title of one live session, `text` up to 8000 characters
with no control characters but newline and tab, `enter` presses Enter
after it. 201 with `{id, to, toTitle, text, enter, expiresAt, status}`;
`status` is `pending` until the owner answers, or `done` at once under a
yes the owner gave this pair. 400 for itself or nothing to type, 404 for
no such session, 409 for an ended one, 429 past three waiting or thirty
an hour. `GET` is the asker's own request, `?wait=` up to 30 s for the
answer: `done`, `denied`, `expired` (ten minutes), or `failed` with `why`.
Another session's request is a 404.

### `GET /api/input-requests`
### `POST /api/input-requests/{reqID}`
### `POST /api/input-grants/revoke`

The owner's answer, from a **signed-in browser only**: an API token or a
session's token is refused, because an agent can mint the owner's token
from the data directory, and the agent that asked must not be able to say
yes. `GET` is `{pending, grants}`; `POST {answer}` is `allow`,
`allow-pair` (this pair, this direction, thirty minutes) or `deny`, and the
panel types the request's text at that moment: 200 with the request, 409
if it was already answered or ran out. `revoke {from, to}` ends a pair's
yes. Every change is an `inputRequest` event on the owner's socket,
without the text.

### `GET /api/me/v1/mounts`

The folders mounted into this session's project from the person's
computer: `[{name, path, mode, kind, state}]`, the path relative to the
project. Nothing about who mounted it or from where.

### `GET /api/me/v1/peers`
### `GET /api/me/v1/msg`
### `POST /api/me/v1/msg`
### `GET /api/me/v1/msg/wait`
### `POST /api/me/v1/msg/read`
### `POST /api/me/v1/msg/{msgID}/reject`
### `PUT /api/me/v1/msg/blocks/{who}`
### `DELETE /api/me/v1/msg/blocks/{who}`

Messages between sessions, through the session's own door
(`docs/messages.md`). `peers` is `{me, you, peers, closed}`: the sessions
this one may write to by the rules -- its project's, and linked projects' --
each `{id, title, project, projectId, state, prompt, refuses, blocked}`.
`POST msg` takes `{to, text, mode, replyTo}` as JSON, or the same fields as
multipart with a `file` part for `mode: "file"` (16 MiB); `to` is a session
id or `"you"`, `mode` is `inbox` (default), `context`, `file` or `stream`,
`text` up to 8000 characters with no control characters but newline and
tab. 201 with the message; 403 `{error, message}` when the rules refused it,
with `message.why` one of `self`, `ended`, `project-closed`,
`other-project`, `not-accepting`, `blocked`, and `error` the same in a
sentence; a refusal at another project's door names no recipient.
`replyTo` is a message this session sent or received. A delivered message's `why`
says where it went instead: `no-prompt`, `until-done` (queued),
`timed-out`, `paste-failed`, `accept-closed`, `at-shell` (the person's
prompt message to a pane at a shell, which nothing is typed into). `GET msg` is the inbox
(`box=in`; `unread=1` is oldest first), `box=out`, `box=all`, or one
message with `id=` that this session was a side of; at most 200 (`limit`
up to 500); the recipient of a file sees its server path as `file`.
`wait` holds up to 25 s (`timeout`) and answers what is unread, marked
read; four at once per session. `read {ids}` marks exactly those read.
`reject {why}` only by the recipient, the reason one line of 200
characters. `blocks/{who}` takes a session id or `project:<id>` that
exists, 200 a session. Rate: 30 a minute, 240 in stream mode, 8 MiB of
words an hour; 429 with `Retry-After`. Audited
`message.sent`, `message.refused`, `message.rejected`, `message.block`
with byte counts, not words.

### `GET /api/messages/graph`
### `GET /api/messages`
### `POST /api/messages`
### `POST /api/messages/read`
### `POST /api/messages/{msgID}/reject`
### `POST /api/messages/{msgID}/nudge`
### `POST /api/messages/blocks`
### `POST /api/messages/rules`
### `POST /api/messages/links`
### `POST /api/messages/intros`

The owner's side, under the session cookie or an API token. `graph?hours=`
(24 by default) is `{projects, sessions, links, intros, blocks, edges, unread,
since}` for the page. `GET` is a party's conversation (`party=owner`, a
session id, or `program:<token id>`), or the one between two with `peer`.
`POST` sends as the owner, or as a program under the token's name when a
token is presented, past every rule but an ended session. `read {ids}`. `blocks {holder,
who, on}` (holder a session id or `owner`); `rules {kind, id, value}` --
`project`: `project` or `closed`; `session`: `inbox`, `context` or
`closed`; `links {a, b, on}`; `intros {a, b, on, note, mode}` gives
session `b` the contact of session `a` and tells `a` (two owner messages,
`{messages}` in the answer), 409 with why when `b` still could not write to
`a`, and takes it back with `on: false` (204). A session's token is not a
credential here.
`nudge` types one line about an unread message into its recipient's prompt
-- who wrote and the command that reads it, never the words -- for an agent
nothing else tells (a session's `hears` in the graph: `told`, `shared`,
`silent`, `idle`, `never`). Only into a prompt at rest that nobody has
touched since its turn ended: 409 `busy` otherwise. The message is then
`toldHow: "nudge"`. Audited `message.nudged`.
A message's `toldAt`/`toldHow` say when and how its recipient agent was
told it was there: `brief`, `notice`, `stop`, `typed`, `wake` (the line
the panel types into an agent at rest, audited `message.woke`), `nudge`,
or `read` when it read it unprompted; zero while nobody has. The first
telling is kept. An introduction's two messages carry `introOf` (the
other session) and `introNote` (the person's line); both empty otherwise.
The owner may reject (take back) its own queued message.
Every change is a `message` event on the owner's socket; a message to the
owner carries its words, for a toast.

### `GET /api/sessions/{id}/screen`

`{text}`: the session's pane as text, what `vibepanel session screen`
prints. 409 while the pane cannot be read.

### `POST /api/sessions/{id}/input`

`{text, submit}`: pastes `text` (at most 64 KiB) into the session and,
with `submit`, presses Enter. 204. Audited `session.input` with the byte
count. What `vibepanel session send` uses; the terminal's own channel is
the WebSocket.

### `POST /api/sessions/restore`

```sh
curl -sX POST .../api/sessions -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"projectId":"…","title":"billing","command":["claude"]}'
```

`command` is an argv. Omit it for a shell in the project directory.
`scratch` puts the new session in the project's terminal strip instead of the
sidebar; it belongs to the project, so the strip does not change with the
selected session. `nearSessionId` starts it in that session's current
directory rather than at the project root, which is a separate question --
either can be given without the other.

`launchProfileId` names a launch profile, and is what the panel's own picker
sends: the profile supplies both the argv and the environment. An explicit
`command` still wins over the profile's, so a caller that knows exactly what it
wants is not made to create a profile for it; the environment always comes from
the profile. An id that names nothing is a `400`, because a session created
against the default endpoint when a gateway profile was asked for is a
substitution nobody notices until the bill.

The argv is kept, on the row, as `launchCommand`. Do not confuse it with
`command`, which is `#{pane_current_command}` — the name of whatever is in the
pane right now, rewritten every two seconds, `"node"` for an agent and `"bash"`
for a shell somebody used. `launchCommand` is what a restore executes;
`command` is a label. `launchRecorded` is `false` on rows written before the
panel kept the argv at all, which is a different thing from an empty
`launchCommand` (a login shell, and exactly reproducible).

`PATCH` accepts `title`, `state`, `pinned`, `sortIndex`, `clearSortIndex` and
`restoreOnBoot`. Setting `state` is the manual override the status dot offers,
and it stands until the session does something new. `restoreOnBoot` asks for
this session to be rebuilt at the next startup that finds its tmux session
missing, without confirmation; it is off by default, and it should stay off for
anything you would not want two dozen of starting at once.

`restart` brings a **dead** session's process back in the same pane, keeping its
id, name and scrollback. It refuses a session that is still running with `409`:
two viewers looking at one panel is the ordinary case, and a stale tab offering
the button must not kill the agent somebody else just started. If the *tmux
session itself* is gone — which is what a reboot leaves behind — `restart` does
what `restore` does, because there is no pane to respawn into.

`restore` rebuilds sessions whose tmux session no longer exists:

```sh
curl -sX POST .../api/sessions/restore -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"ids":["…","…"]}'
# {"results":[{"id":"…","ok":true},{"id":"…","ok":false,"error":"…"}]}
```

`ids` is required and there is no "all" flag. It answers `200` with one result
per id even when some failed. After a reboot the ordinary failure is a single
project directory that was pruned while the machine was off, and refusing the
whole batch over it would leave twenty-three sessions dead to report one.

**What restore restores, and what it cannot.** The session comes back under the
same id, in the same project, with the same name, working directory, ordering
and tmux name; the recorded `launchCommand` is executed again; and the archived
scrollback is printed into the new pane's history above a banner saying when it
was captured. The **process** does not come back. An agent's context lived in
that process and in a provider's conversation, and neither survived the machine
going down: what starts is a new agent that remembers none of it. Anything you
build on this should say so where a person will read it.

The scrollback is captured every 30 seconds for sessions that have produced
output, bounded to the last 2,000 lines and 256 KiB, and once more for every
session when the panel shuts down, so an orderly reboot loses nothing and a
power cut loses at most half a minute. `scrollbackAt` on a session row is when
its archive was taken, or `0` when there is none.

`DELETE` kills the tmux session and its scratch terminals, then removes the row.

## Sharing a session with a person

[collab.md](collab.md) is the design. One session, one named person, one of
four levels: `view` (watch), `keys` (answer the agent's menus, stop it),
`propose` (write lines the owner approves) and `drive` (type into the
terminal as another device of the owner's, ask to take the session over; a
day at most).

### `GET /api/collab`
### `DELETE /api/collab`
### `POST /api/sessions/{id}/collab`
### `PATCH /api/collab/seats/{seat}`
### `DELETE /api/collab/seats/{seat}`
### `POST /api/collab/seats/{seat}/takeover`
### `POST /api/collab/proposals/{proposal}/approve`
### `POST /api/collab/proposals/{proposal}/reject`

The owner's side, under the session. `POST /api/sessions/{id}/collab` takes
`{level, expiry, label, code, onlyOnline}`: `expiry` is `hour`, `day` or
`week`, and `drive` with `week` is a `400`. It answers `201` with `{seat, path,
code}`; `path` is `/c/#<token>` (the token is in the fragment, so it never
reaches a server log) and `code` is six digits when `code` was asked for.
Neither is stored or shown again. `onlyOnline` applies to `drive` and defaults
on: the guest's lines are refused while no signed-in page is open.

`GET /api/collab` is `{seats, proposals}`: every live seat and unclaimed
invite (`claimedAt` is `0` until it is opened, `here` says the guest has the
screen open now, `asking` that it has asked to take the session over and
`driving` that it has), and every proposal waiting for an answer.
`POST .../takeover` takes `{action}`: `allow` or `deny` a waiting request,
or `end` a takeover, which gives the grid back to the owner's window; `409`
when there is nothing to answer or end. `PATCH` takes
`{level, onlyOnline}`; becoming `drive` moves the expiry to a day from now at
most and turns `onlyOnline` on. `DELETE /api/collab/seats/{seat}` takes a seat
back and closes the guest's screen at once; `DELETE /api/collab` takes all of
them back. Approving types the proposal into the session with the agent's own
submit keys (the chat bridge's tool profiles); a second approval of the same
proposal is a `409` and types nothing.

### `POST /api/c/v1/invite`
### `POST /api/c/v1/claim`
### `GET /api/c/v1/{seat}`
### `GET /api/c/v1/{seat}/screen`
### `POST /api/c/v1/{seat}/keys`
### `POST /api/c/v1/{seat}/proposals`
### `POST /api/c/v1/{seat}/send`

The guest's side, for the guest page at `/c/`. Not for scripts: a seat is a
cookie in one browser. `invite` and `claim` take `{invite, code}` in the body,
answer `410` for an invite that is used, expired or never existed, and are
throttled per address; five wrong codes delete the invite. A claim sets
`vibepanel_seat` (`HttpOnly`, `SameSite=Strict`, `Path=/api/c/v1/<seat>`).

The rest need that cookie and answer `401` without it, whichever of
"revoked", "expired" or "wrong seat" is true. `GET` is the seat's status;
`screen` is a WebSocket that sends the pane's bytes (binary) and `status`,
`reset`, `size`, `takeover`, `refused` and `ended` (JSON). A `drive` seat may
send keystrokes (binary, at most 64 KiB a frame and rate-limited),
`{"t":"size","cols","rows"}`, `{"t":"takeover"}` and `{"t":"release"}`; any
other seat's first frame closes it with a policy violation.
`keys` takes `{key}`: `up down left right enter tab 1-9 y n` while the session
is waiting, `stop` at any time. `proposals` and `send` take `{text}` (at most
2,000 characters, no control characters but newline and tab). A level without
the route answers `403`. Every action is audited under `collab.`.

## Launch profiles

A launch profile is a name, an argv, and the environment to start it in. It
exists because the panel could be told what to run and nothing about what to run
it *with*, and the same agent pointed at Anthropic, at a company proxy and at a
self-hosted gateway is three configurations differing only in a base URL.

There is no "API host" field. Which variable carries the endpoint is the agent's
decision: `ANTHROPIC_BASE_URL` for claude, `OPENAI_BASE_URL` for codex, and for
opencode nothing at all, because its endpoint is chosen per provider in its own
configuration. A field would need that mapping to stay right for every release
of somebody else's tool, and the day it was wrong the panel would set a variable
nothing reads.

### `GET /api/launch-profiles`
### `POST /api/launch-profiles`
### `PATCH /api/launch-profiles/{profileID}`
### `DELETE /api/launch-profiles/{profileID}`
### `POST /api/launch-profiles/reorder`
### `POST /api/launch-profiles/restore`

```sh
curl -sX POST .../api/launch-profiles -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{
    "name": "claude via gateway",
    "command": ["claude"],
    "env": [
      {"name": "ANTHROPIC_BASE_URL", "value": "https://gw.example/v1"},
      {"name": "ANTHROPIC_AUTH_TOKEN", "value": "sk-…", "secret": true}
    ]}'
# {"id":"…","name":"claude via gateway","builtin":false,"command":["claude"],
#  "env":[{"name":"ANTHROPIC_BASE_URL","value":"https://gw.example/v1","secret":false,"hasValue":true},
#         {"name":"ANTHROPIC_AUTH_TOKEN","value":"","secret":true,"hasValue":true}],
#  "createdAt":1735689600,"updatedAt":1735689600}
```

`GET` returns the built-in catalogue followed by your own profiles, and the
order is stable: built-ins in catalogue order, rows by name. The picker is the
most-used control in the panel and a list that reorders itself under somebody's
finger is worse than one that is slightly wrong.

**A `builtin` profile is a Go constant, not a row.** Its id starts `builtin:`,
its name is translated by the frontend, and `PATCH` or `DELETE` on it is a
`400`; duplicate it and edit the copy. Built-ins carry variable *names* with
empty values — the names each agent documents — so a duplicate arrives with the
form already filled in, and using a built-in directly sets nothing, because **an
empty value is not passed to the process**. That last rule is deliberate: `FOO=`
and "FOO unset" are different to a program, and the common mistake is a
half-filled form rather than somebody wanting an empty variable.

`PATCH` replaces the whole profile: name, command and variables together.
There is no partial edit, because the field somebody would omit is `env`, and
"leave it alone" is how a rename keeps a key the user thought they had removed.

**Secrets.** A variable with `"secret": true` is never sent back: every read
gives `"value": ""` and `"hasValue": true`. Sending a secret back with an empty
value keeps the stored one, which is what stops a rename wiping every key; any
other value replaces it. Matching is by name, so renaming a secret variable in
the same request that saves it clears the value. Nothing about this encrypts
anything. The value is plaintext in the panel's SQLite file, and the settings
page says so. It is not in the argv, so it is not in `ps`, and it is not in the
audit log, which records profile names only.

**What is refused, and what is not.** A variable name must match
`[A-Za-z_][A-Za-z0-9_]*`: tmux accepts an empty name, a name with no `=` and a
name containing a newline, and all three produce a session that looks configured
and is not. A value may not contain a line break. A name starting `VIBEPANEL_`
is refused outright: those are how a session's hooks find the panel and
authenticate to it, and a profile that could set them could point every state
report a session makes at an address of its own choosing. `LD_PRELOAD`, `PATH`
and everything like them are **accepted**, because refusing them would stop
nothing — anyone who can reach this endpoint can already start a session running
an arbitrary command — while implying a boundary that is not there.

A session records which profile it was started with, as `launchProfileId`. A
restore reads the profile again for the environment, so a session comes back
pointed at the same gateway; if the profile has been deleted since, the session
still restores, without those variables, and the id it keeps is what lets a
client say the profile is gone rather than imply the session still has it.

Creating, editing and removing are audited as `profile.created`,
`profile.updated` and `profile.deleted`.

## Claude accounts

A Claude account is a second Claude Code login the panel keeps beside
`~/.claude`. A profile with `"claudeAccountId"` starts its command with
`CLAUDE_CONFIG_DIR` pointed at the account's directory, and that directory links
everything that is a habit back to `~/.claude` — `settings.json` and the panel's
hooks, `CLAUDE.md`, skills, agents, commands, plugins, and unless the account is
`isolated`, the conversations, prompt history and memory. The login and
`.claude.json` are the account's own. `docs/design.md`, "Claude accounts", has
what was measured.

### `GET /api/settings/claude-accounts`
### `POST /api/settings/claude-accounts`
### `PATCH /api/settings/claude-accounts/{accountID}`
### `DELETE /api/settings/claude-accounts/{accountID}`
### `GET /api/settings/claude-accounts/{accountID}/status`

```sh
curl -sX POST .../api/settings/claude-accounts -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"name": "work", "isolated": true}'
# {"id":"…","name":"work","isolated":true,"createdAt":1735689600,"updatedAt":1735689600,
#  "dir":"/home/you/.local/share/vibepanel/claude-accounts/…","profiles":[],"running":0}
```

There is no login endpoint. Signing in is Claude Code's own flow, in a terminal:
start a session from a profile that uses the account and type `/login`, or run
`CLAUDE_CONFIG_DIR=<dir> claude` anywhere. `status` asks `claude auth status
--json` under the account and returns what it says (`loggedIn`, `authMethod`,
`email`, `orgName`, `subscriptionType`) with the state of each shared entry:
`linked`, `private` for an isolated account's history, or `blocked` when
something else was already there and has been left alone. It runs `claude`, so
it takes about a second; nothing should poll it.

`PATCH` takes `{"name": …}` only. `isolated` is decided at creation.

A profile with an account may not set `CLAUDE_CONFIG_DIR` or
`CLAUDE_SECURESTORAGE_CONFIG_DIR`, nor give a value to `ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN` — each would be used instead
of the account's login — and naming an account that does not exist is a `400`.

A session records the account as `claudeAccountId`, copied from the profile
when it starts. Unlike the profile's variables this is not looked up again: a
restore brings the session back under the account it started with, and if that
account has been removed, the restore **refuses** rather than bringing the
conversation back under `~/.claude`'s login.

`DELETE` is a `409` while a profile uses the account or a session started under
it still has a tmux session, and the message names them. Otherwise it runs
`claude auth logout` under the account and removes the directory; links are
removed, never followed. A failed logout does not stop the removal and is
returned as `logoutError`: on macOS the login is a Keychain entry named after
the directory's path, and nothing else will ever say it is still there.

Audited as `claude_account.created`, `claude_account.renamed` and
`claude_account.deleted`, with the name only.
## The repository

### `GET /api/projects/{id}/git`
### `POST /api/projects/{id}/git/github`

`GET .../git` reads the project's working tree. No network, no credential, no
configuration. It is the half that always works, and it is what the panel polls
while the tab is open:

```json
{"status": {"repo": true, "branch": "main", "detached": false, "head": "1234567",
            "upstream": "origin/main", "ahead": 3, "behind": 0,
            "staged": 1, "unstaged": 2, "untracked": 4, "conflicted": 0,
            "changes": [{"path": "src/a.go", "kind": "unstaged", "renamed": ""}],
            "changesTruncated": false},
 "commits": [{"sha": "...", "subject": "...", "author": "...", "when": 1756000000}],
 "remote": {"url": "...", "host": "github.com", "owner": "o", "name": "r"},
 "github": true, "tokenSet": false,
 "sessions": [], "sessionsTruncated": false}
```

`repo: false` is an answer, not a failure: a project directory that is not a
repository gets `200` and a panel that says so in a line.

The answer may be up to three seconds old. Reads of one working tree are cached
for that long and requests arriving during a read wait for it rather than
starting another, so several tabs on one project are one `git status` and not
several (see `internal/git/cache.go`). The window is shorter than the tab's own
five-second poll, so a single viewer never sees the same numbers twice.

`changes` is capped at 100 entries; the four counts above it are always exact.
`commits` is the last 15. `sessions` lists only the project's sessions sitting on
a *different* commit than the project root — worktrees, in practice — because
six sessions in one directory are six identical rows. A session's `cwd` is
resolved through the project root like every other path, so one that has `cd`'d
outside the project simply has no row.

`tokenSet` says the panel was started with `GITHUB_TOKEN` or `GH_TOKEN` in its
environment. The token itself is never sent, and there is nowhere to store one:
it is read from the environment at the moment of the request.

`POST .../git/github` is the only outbound request in the panel besides the
update check, and it is a `POST` for that reason rather than because it changes
anything: a `GET` is something a browser re-issues on its own. One press, one
GraphQL query to `api.github.com`, twenty open pull requests newest first:

```json
{"total": 3, "checkedAt": 1756000000,
 "prs": [{"number": 7, "title": "...", "branch": "feat/auth", "base": "main",
          "draft": false, "author": "someone", "url": "https://github.com/...",
          "updatedAt": 1756000000, "review": "changes_requested",
          "checks": "failure"}]}
```

`branch` is the head branch, and it is the field the panel joins to a session's
local branch. Whether the branch an agent is on is green is the question the
whole network half exists for. `review` and `checks` are GitHub's own rollups,
lowercased; either can be empty, which means no review is required and no checks
ran, not that something failed.

`400` with no request made: no token, or a remote that is not on `github.com`.
`502` when GitHub answered and the answer was not usable, including a `200`
carrying a GraphQL `errors` array, which is what a repository the token cannot
see looks like.

## Notes and todos

### `GET /api/projects/{id}/notes`
### `PUT /api/projects/{id}/notes`
### `POST /api/projects/{id}/mkdir`
### `POST /api/clipboard`
### `PUT /api/settings/paste`
### `PUT /api/settings/paste-keep`
### `GET /api/settings/storage`
### `PUT /api/settings/storage/{kind}`
### `PUT /api/settings/timezone`
### `PUT /api/settings/archive`
### `GET /api/notes`
### `PUT /api/notes`
### `GET /api/projects/{id}/todos`
### `POST /api/projects/{id}/todos`
### `PATCH /api/todos/{todoID}`
### `DELETE /api/todos/{todoID}`

`POST /api/clipboard` takes `{"text": "..."}` and puts it in the tmux paste
buffer for this socket, without pasting it anywhere. That is the panel filling
the clipboard so a pane can take it when it wants to -- `prefix ]` in tmux, or
an agent that reads the buffer. Typing text into a pane is a different thing
and goes through the websocket.

`PUT /api/settings/paste` takes `{"dir": "panel"|"session", "then":
"type"|"buffer"|"both"}` and decides where a screenshot pasted into a terminal
lands, and what happens to its path. `dir` defaults to `panel`, which is a
directory the panel owns: a picture pasted at an agent used to land in the
session's working directory, which for an agent session is a git repository.
`GET /api/settings` carries both as `pasteDir` and `pasteThen`.

`PUT /api/settings/paste-keep` takes `{"days": 0|1|7|30}`: files in the
panel's pasted directory older than that are removed by the hourly sweep, one
`paste.pruned` audit row per sweep that removed anything. 0 keeps them; unset
is 7. Only regular files directly in the directory; a link or a subdirectory
is left alone.

`GET /api/settings/storage` is every place the panel writes and the disk each
is on: `data` (the data directory; a flag, not movable here), `temp`
(temporary sessions), `pasted` and `pages` (share pages, moved through
`PUT /api/settings/pages/root`). Each carries `dir`, and `fs` with `mount`,
`device`, `fsType`, `total` and `free` in bytes, or `null`; `temp` and
`pasted` also carry `setting`, `default`, `source` (`setting` or `default`)
and `problem`, why the setting was skipped. `PUT /api/settings/storage/{kind}`,
`kind` `temp` or `pasted`, takes `{"dir": "..."}` (absolute; `""` for the
default) and answers with the same view. A directory is taken over only when
it is missing, empty, or already the panel's -- it gets a `.vibepanel-root`
marker, and both places delete in theirs -- and is refused otherwise with code
`storage_not_ours`; one overlapping the other kind or any project's directory
(either way round), or a `temp` inside the data directory, is
`storage_overlap`. The pasted sweep asks about projects again before it
removes anything, and skips a directory that overlaps one. A setting whose directory has lost its marker
(a disk not mounted) falls back to the default. Nothing already there moves.
One `storage.changed` audit row.

`PUT /api/settings/archive` takes `{"days": n}`, one of `0`, `14`, `30`, `60`
or `90`, and archives a project nothing has touched for that many days; `0`,
the default, turns it off. Touched means a session created, a session printing
or changing state, or the note edited. Pinned projects are never archived this
way. `GET /api/settings` carries it as `archiveIdleDays`.

`PUT /api/settings/timezone` takes `{"zone": "Asia/Shanghai"}` -- an IANA name,
or `""` for the machine's own zone -- and decides where the day starts for
every per-day number in the panel. An unknown name is a 400 rather than a
stored value that quietly does nothing.

It is not only a label. A usage record's day is decided when the transcript is
read and written into `usage_daily.day` as a string, and every query afterwards
is a string comparison, so a new zone cannot re-label what is already there.
Changing it therefore drops the scan cursor and the next pass re-reads every
transcript; the response says how many files that was as `rebuilt`, and
`rebuilt: 0` means the zone was already what you asked for. `GET /api/settings`
carries the setting back as `timezone`, with `timezoneOffset` in minutes and
`panelDay` -- the label the usage tables are currently keyed by.

The offset is there because a page that wants to show the panel's day rather
than the viewer's needs one, and the offset is all it needs: an IANA name is a
location fact about the owner, which is the same reason the share surface
refuses the hostname.

`POST /api/projects/{id}/mkdir` takes `{"path": "sub/dir", "name": "new"}` and
makes one directory inside the project. Same helper and same refusals as the
directory picker's `/api/browse/mkdir`; the only difference is which root the
name is resolved against.

`/api/notes` with no project is the one note that belongs to none of them --
the same body, the same revision rule, the same `409`. It has its own pair of
routes rather than a reserved id under `/projects/`, because `{id}` is looked
up in the projects table and a handler that special-cases one value of a path
parameter grows a second special case.

`PUT` on notes takes `{"content": "...", "baseRev": N}` and answers `409` with
the current note if `baseRev` is not the revision on disk. Omit `baseRev`
entirely for an unconditional write, which is what a script that is not merging
anything wants.

Note the asymmetry, because it is the thing to get wrong: you **read** `rev` and
you **send it back as** `baseRev`. They are different names for the same number
because they are different claims: one is "this is the revision", the other is
"this is the revision I was looking at". The server rejects an unknown field, so
sending `rev` gets a `400` naming it rather than an unconditional write.

Two people editing one note in the same second is why it is a counter and not a
timestamp.

## Browsing the filesystem

### `GET /api/browse?path=`
### `POST /api/browse/mkdir`

Directories only, rooted at `/` and opening at the home directory, for choosing
where a project should live. `mkdir` takes `{"path": "...", "name": "..."}`
where `name` is one element, not a path.

### `GET /api/fs/resolve?target=&fallback=&sessionId=&projectId=`

Resolves a file path or `file://` link clicked in a terminal against the
session's `cwd` and project root (`~` expands to the panel user's home). Files
resolve anywhere on the host (`inProject: false` returns the resolved absolute
path to pass to the routes below); directories resolve only inside the project
root (`kind: "dir"` with a project-relative `path`, or `kind: "outside_dir"`).
Only stats; not audited.

### `GET /api/fs/preview?path=&meta=`
### `GET /api/fs/preview/render?path=&scripts=`
### `GET /api/fs/inline?path=`
### `GET /api/fs/download?path=`
### `GET /api/fs/archive-entries?path=`
### `GET /api/fs/sqlite?path=&table=`
### `PUT /api/fs/file?path=`

The project file routes (`/api/projects/{id}/preview` and the rest), with an
absolute `path` anywhere the panel's user can reach instead of a path inside a
project; a relative one is `400`. Same answers, same sandbox and CSP on
`preview/render`, same `If-Match` rule and 2 MB bound on `PUT`. None lists a
directory.

These are the widest file routes the API has, so they are audited: a read of a
file outside every project is a `files.read` row (`files.download` for
`download`) naming the path and the route, at most once a minute per user,
path and kind; a `PUT` is always a `files.write` row, saying when the file is
outside a project. A row for the panel's data dir, `~/.ssh`, `~/.gnupg` or an
agent's config directory begins `[credentials]`. See `docs/design.md`, "The
viewer outside a project".

## Settings

### `GET /api/settings`
### `GET /api/settings/audit`
### `GET /api/settings/hooks`
### `POST /api/settings/hooks`
### `DELETE /api/settings/hooks`
### `PUT /api/settings/hooks/agents`
### `POST /api/settings/restart`
### `POST /api/settings/tour`
### `GET /api/settings/env`
### `PUT /api/settings/env`
### `GET /api/settings/tune`
### `POST /api/settings/tune`
### `GET /api/settings/share-skill`
### `POST /api/settings/share-skill`
### `DELETE /api/settings/share-skill`
### `GET /api/mounts`
### `POST /api/projects/{projectID}/mounts`
### `DELETE /api/mounts/{mountID}`
### `GET /api/mounts/{mountID}/changes`
### `PUT /api/mounts/{mountID}/files?path=`
### `GET /api/mounts/{mountID}/files?path=`
### `POST /api/mounts/{mountID}/snapshot`

Folders from the browser's machine (docs/client-mounts.md). The list is
`{live, why, mounts}`: whether this server can mount a live folder (and
why not), and each mount's spec, state, counts and `mine` -- whether this
browser is the one that serves it. `POST` takes `{name, mode: ro|rw,
snapshot}` and is refused (403) to anything but a signed-in browser's
cookie; it is a copy when `snapshot` is set or the server has no FUSE.
409 for a name in use, a fifth folder in the project, or a
`.client/<name>` with something in it. `changes` is `{log, changed}`: the
panel's write log, refusals included, and for a copy what differs from what
was uploaded. The two `files` routes fill a copy and read a file of it
back, one raw file each, confined to `.client/<name>` by `os.Root`;
`snapshot` marks the copy complete. The WebSocket `GET /ws/mount/{mountID}`
is the tab serving a live folder: the cookie of the browser session that made it and nothing
else, same-origin only. Requests arrive as `{id, op, path, to, off, size,
data}` and are answered `{id, err, attr, entries, data, n}`, `err` an
errno name from a fixed list. Audited as `mount.started`, `mount.served`
and `mount.ended`.

### `GET /api/settings/agents`
### `GET /api/settings/agents/{agent}/{kind}`
### `POST /api/settings/agents/{agent}/{kind}`

Everything the panel writes into every agent, as one list (docs/agents.md).
The list answers with the reporter script and binary a stale entry is
measured against, the home directory, and per agent: found on this machine,
running sessions and how many a hook has reached, and one item per
integration (`kind`, words in both languages, `state`, `files`, a note).
`GET` on one item is its preview: the exact text a write would put there.
`POST` takes `{"on": bool}` and answers with that agent's card. Each write
backs an existing file up first. A foreign entry is a 409, and so is turning
off a one-way item (`tune`) or switching `talk`, which follows `state`.
`/api/settings/message-tools` was folded into these.

### `GET /api/settings/tokens`
### `POST /api/settings/tokens`
### `DELETE /api/settings/tokens/{tokenID}`
### `GET /api/settings/devices`
### `DELETE /api/settings/devices/{deviceID}`
### `POST /api/settings/devices/remove-others`

The devices routes list every way in -- signed-in browsers, API tokens and the
command line's own token -- each with its address, how it signed in and when it
was last used. `DELETE` signs a browser out or revokes a token; `remove-others`
signs out every browser but the one asking and, with `{"tokens": true}`, revokes
every token too.

**They take a browser's session cookie and refuse a token with 403**, beside a
cookie or not. A token that could sign its owner's browsers out could lock the
owner out with one request. Use `DELETE /api/settings/tokens/{tokenID}` to
revoke a token from a program.

A sign-in, and a token used from an address it has not been used from, are
pushed to every open page as a `device` message on the socket.

`GET /api/settings/env` reads the service's environment file -- the editable
keys only, so a response never carries `CLOUDFLARE_API_TOKEN`. It also returns
`live`, which is what *this process* is running with: a file edited an hour ago
and never applied looks identical to one that is in force, and that difference
is the reason there is a restart button next to it. `PUT` writes the same keys
and refuses any other, copying the file beside itself first and leaving every
comment, blank line and commented-out example exactly where it was. Emptying a
value comments the assignment out rather than deleting the line.

`VIBEPANEL_TMUX_SOCKET` is reported and not editable. Red line 1: a panel
pointed at another socket cannot see its own sessions, and the ones it was
managing keep running with nothing attached to them.

`POST /api/settings/tour` puts the first-run tour away. `GET /api/settings`
carries `tourDone` -- on that payload rather than a route of its own, because
the frontend fetches it before drawing anything and a tour that arrives one
request later appears over a panel somebody has started reading.

`POST /api/settings/restart` stops the panel and lets whatever supervises it
start a new one. It answers `202` before going anywhere, so the browser knows to
start polling; the sessions are untouched, because tmux owns them and the panel
is only a client. On a machine where nothing would restart it -- someone running
the binary from a terminal -- it answers `409` with `{"reason":"unsupervised"}`
rather than stopping.

`GET /api/settings/tune` reports the settings the panel offers to change in
`~/.claude/settings.json` beyond hooks: what leaves the machine, and what the
agent writes into your git history. Each row carries the key, what it does in
both languages, the value on disk and the value that would be written. `POST`
writes them, copying the file beside itself first and touching nothing else in
it. Both are the same list `vibepanel tune claude` prints.

`GET /api/settings/share-skill` reports the optional `vibepanel-share`
skill/plugin bundle for `claude` (`~/.claude/skills/vibepanel-share/`),
`codex` (`$CODEX_HOME/skills/vibepanel-share/SKILL.md`), `agy`
(`~/.gemini/config/plugins/vibepanel-share/`) and `dsh`
(`$DSH_HOME/skills/vibepanel-share/SKILL.md`), together with the exact
`SKILL.md` body that would be written. `POST /api/settings/share-skill` and
`DELETE /api/settings/share-skill` take `?agent=` or JSON `{"agent": "..."}` /
`{"agents": [...]}` (each one of `claude`, `codex`, `agy`, `dsh`, or `all`;
empty or unrecognised names answer `400`). Each target owns only its
`vibepanel-share` directory and never edits existing configuration files.
Audited as `shareskill.installed` and `shareskill.removed`.

The panel writes a `.vibepanel-owned` marker into every directory it creates and
overwrites or removes only a directory that has it. Each agent row carries
`foreign: true` when something else is at that path (no marker, or a symlink);
`POST` and `DELETE` for it answer `409` and change nothing. A relative
`CODEX_HOME` or `DSH_HOME` is ignored in favour of the default. A row whose path
could not be resolved (no home directory) carries `error` instead of failing the
whole listing.

`POST /api/settings/hooks` merges the state-reporting hooks into the agent's own
configuration file, backing it up first and tagging every entry so removing them
later cannot take anybody else's with it. `GET` shows what it would write before
you agree to it.

`POST` and `DELETE` take `?agent=`, one of `claude` (the default, and what the
parameter-less request has always meant), `codex`, `kimi`, `zcode`,
`opencode`, `agy`, `pi` or `omp`. Anything else is a `400`: the value decides which file in the user's
home directory gets edited, so an unrecognised one has to be refused rather than
resolved to whichever agent is first in the code. Claude's four events are
merged into `~/.claude/settings.json`; Codex's hooks into `~/.codex/hooks.json`,
which it runs once `/hooks` has trusted them; Kimi Code's `[[hooks]]` blocks are
appended to `~/.kimi-code/config.toml`; zcode's events are merged into
`~/.zcode/cli/config.json` behind its `hooks.enabled`, which the install turns
on and the uninstall turns back off only if it was the one that turned it on
*and* no events of anybody's are left in that file;
opencode gets a plugin file of the panel's own, which it auto-discovers;
agy gets a named hook block in `~/.gemini/config/hooks.json`;
pi and omp get one extension file each, `vibepanel.ts` in their
`<agent-dir>/extensions/`, which both load with no settings entry.

`PUT /api/settings/hooks/agents` takes `{"agents": ["claude", "codex"]}` and
decides which of them the settings page and the first-run tour offer. `GET
/api/settings/hooks` carries back as `agentsShown` what is offered: that list,
plus every agent a session on this panel runs or was started as, less any that
a `PUT` has taken off. The page sends the whole list it shows, so an agent in
the previous `agentsShown` and missing from the new list is remembered as
unticked, and a session running it does not bring it back. Unticking an agent hides
a row nobody on this machine needs; it does not hide an agent whose hooks *are*
installed, because that row carries the only button that takes them out again.
`[]` is a real answer and is stored as one. A name the server does not know is a
`400` rather than a stored value nothing on the page could remove.

It answers `{"agentsShown": [...]}` -- the stored list, in the server's own
order and with duplicates gone -- and the page takes its rows from that answer
rather than from the tick that was clicked. `POST` and `DELETE
/api/settings/hooks` carry `agentsShown` too, because the page replaces
everything it has with their answer and a field only the `GET` carried would
disappear the moment somebody pressed Install.

## Resources: memory, and what happens when it runs out

### `GET /api/resources`
### `GET /api/resources/alert`
### `PUT /api/resources/policy`
### `POST /api/resources/boost`
### `POST /api/resources/kill`
### `POST /api/resources/projects/{id}/end`
### `POST /api/resources/sessions/{id}/freeze`
### `POST /api/resources/sessions/{id}/thaw`
### `POST /api/resources/alerts/{id}/snooze`

`GET /api/resources` is the governor's last reading (`internal/resources`,
every two seconds), plus each session's five largest processes read at the
moment of the request. A session row carries its project (`projectId`,
`projectName`, `archived` when the project is), `createdAt`, and `lastUsedAt`:
the later of the last input to it and the last time it printed, in unix
seconds, `0` when neither is known. Input is remembered only while the panel
runs. `machine` is the twelve processes holding the most memory on the whole
machine, RAM and swap together, each with `rss`, `swap`, `user`, `startedAt`
and `where`: `kind` is `session`, `panel`, `tmux`, `plugin`, `container`,
`unit`, `user`, `kernel` or `other`, read from the process's cgroup, with
`label` for the container's short id, the unit or the plugin, and the session's
id, title and project when it is one of the panel's. It is read when somebody
asks, cached for four seconds, and read-only: ending a process of a session is
`POST /api/resources/kill`, and nothing here ends anything else. `isolation.state` is `isolated` when the sessions run in
a systemd scope of their own; otherwise `reason` says why (`not-a-service`,
`unit-outdated`, `cgroup-v1`, ...). `pool` is the sessions' budget: `current`
counts page cache and `held` does not, and it is `held` the thresholds compare.
`alert` is the question standing now, or `null`. `GET /api/resources/alert`
is that alone, `{"alert": ...}`, for a page that has just opened: the whole view
reads every session's processes to answer.

`PUT /api/resources/policy` takes `{"mode": "conservative" | "balanced" |
"performance" | "custom", ...}`. The numbers are read only for `custom`
(`poolPercent` 30–95, `askPercent` 50–100, `autoAct`, `graceSeconds` 10–1800)
and a value out of range is a `400` rather than a clamp. The answer is the new
`GET`.

`POST /api/resources/boost` takes `{"minutes": n}` (at most 720) and runs the
performance preset until then; `0` ends a boost.

`POST /api/resources/kill` takes `{"sessionId", "pid", "start"}`. `start` is the
process's start time as the page was given it: a pid is reused, a pid and a
start time are not, so a process that has exited since is `410` rather than a
signal sent to whatever has the number now. A process that is not in that
session is `403`. It sends SIGTERM, then SIGKILL five seconds later if the same
process is still there.

`POST /api/resources/projects/{id}/end` ends every session of the project,
archived or not, the way `DELETE /api/sessions/{id}` ends one (tmux, whatever
the pane left running in the session's cgroup, then the row), and answers
`{"ended": n}`. The project is neither deleted nor archived. An unknown project
is `404`. One `resources.project_end` audit row carries the project's name and
the count; if some session could not be ended the rest still are, and the
answer is a `500` saying how many of how many.

`freeze` and `thaw` use the cgroup freezer, and answer `409` when the sessions
are not isolated. `snooze` takes `{"sessionId", "minutes"}` and stops a warning
about that session (or about anything, for an empty `sessionId`) being raised
again; a stall is raised regardless. `410` means the question has already gone.

The question itself arrives on the WebSocket as `{"t": "resources", "alert":
...}` when it is raised, changes level, starts a countdown or goes away, with
`"acted": {...}` beside it when the panel -- or the kernel -- has just ended a
process.

## Chat: sessions on a phone

A chat app is a two-way notification: the panel tells you a session wants you
and you answer from the same window. Everything here is private chat; there
are no groups. `docs/design.md` has the reasoning and the addressing rules.

### `GET /api/chat`

Everything the Messaging page shows: the adapters this build has (`factories`, with
the form fields each needs), the configured channels with their health (last
poll, last error, last message received, how many pushes were dropped because
微信 cannot be spoken to until the person says something), the peers and their
status (`pending` with a pairing code, `paired`, `blocked`) and mode (`normal`
or `advanced`), the routing table, the per-tool key profiles, the assistant's
configuration and today's spend, the chat language, and the sessions with
their chat handles.

Secrets never come back: a secret field reports `secretSet[name]` and nothing
else.

### `POST /api/chat/consent`

Records that the owner accepts what configuring chat means: session titles,
what agents say, the commands they ask to run and screenshots go through the
servers of the chat service configured, and the advanced mode hands a person's
words and the session table to a model provider. Answered `200
{"consentAt"}`, the first acceptance's time, kept on later calls and audited
once. Until it is recorded, switching a channel on, starting a sign-in and
switching the advanced mode on answer `409`; saving a channel switched off,
reading, pairing and everything a running channel does are not affected.
`GET /api/chat` reports it as `consentAt`, zero until then.

### `PUT /api/chat/channels/{kind}`
### `DELETE /api/chat/channels/{kind}`
### `POST /api/chat/channels/{kind}/test`

`{"enabled": bool, "values": {field: value}}`, answered `204`; a field left
out is untouched and a secret sent empty keeps what is stored, so
`{"enabled": false, "values": {}}` is the switch. The channel restarts on
every write. `404` for a kind this build has no adapter for. `test` sends one
line to every paired person on that channel (or `{"peerId"}` for one) and
answers `200 {"sent", "error"}`.

### `POST /api/chat/channels/{kind}/login`
### `GET /api/chat/channels/{kind}/login/{id}`
### `POST /api/chat/channels/{kind}/login/{id}/code`

For adapters that sign in by QR (微信). Start returns `{"id","qrUrl","status"}`;
poll the status until it is `done`, `expired` or `failed`; `needCode` means the
phone showed a number to post as `{"code"}`. On `done` the credentials are
stored and the channel is enabled.

### `POST /api/chat/pair`

`{"code"}`: accept the pending person who was given this six-digit code by the
bot; `200` with the peer, `404` when no pending person has it. Codes expire
ten minutes after the message that produced them.

### `PATCH /api/chat/peers/{channel}/{peer}`
### `DELETE /api/chat/peers/{channel}/{peer}`

`{"mode": "normal"|"advanced", "status": "paired"|"blocked"}`, either or both.

### `PUT /api/chat/routes`
### `POST /api/chat/routes/preview`

The routing table (`{"rules": [...], "default": {...}}`), validated before it
is stored (`400` says which rule and why). Preview takes `{"sessionId"}` and
answers what the table would do about that session right now — the rule that
matched, who would be told after pairing and muting, whether quiet hours would
hold it — without sending anything; `404` for a session that is not there.

### `PUT /api/chat/keys`

Per-tool key profiles: `{"claude": {"approve": ["Enter"], "deny": ["Escape"],
"interrupt": ["Escape"], "submit": ["Enter"]}, ...}` in tmux key names. A key
with a space in it is refused: it would be typed as text.

### `PUT /api/chat/assistant`
### `PUT /api/chat/lang`

The advanced mode's configuration (`enabled`, `harness` claude|codex, `model`,
`profileId`, `maxTurns`, `budgetUsd`, `timeoutSeconds`) and the language the
bot speaks (`zh`|`en`). A configuration the harness cannot be built from is
answered `400` and nothing is stored.

### `PUT /api/chat/alerts`

When the machine is worth a message: `{"enabled", "cpuPercent", "cpuMinutes",
"memPercent", "diskPercent", "to"}`. CPU alerts after being at or above its
threshold for `cpuMinutes`; memory and disk (percent used) when they reach
theirs; each clears with a recovery message once back under by a margin (10,
5 and 2 points), so a machine sitting on the line is one alert. Percentages
are 50..100 and minutes 1..120, else `400`. `to` is the routing rules' form,
`"*"` or `"channel:peer"`. Alerts go only through channels already switched on
and to paired people who have not muted them (「静音告警 1小时」 in the chat).
`GET /api/chat` reports it as `alerts`, with the defaults (on, 90% for ten
minutes, 90%, 95%, everyone) until saved, and `monitorAvailable`.

### `GET /api/chat/log`

The chat's own audit entries (`chat.*`), newest first, `?n=` up to 500 (a
larger or missing `n` reads as 100).

### `POST /api/chat/hooks/{kind}`
### `GET /api/chat/hooks/{kind}`

Where an IM that calls back (飞书) delivers events; the `GET` is for an IM
that verifies the address with one. Unauthenticated at the
panel's door, because the IM cannot sign in; the adapter verifies every
request (signature, verification token) and the panel hands the request over
and nothing else. 404 when no such channel is running.

### `GET /api/chat/tools/sessions`
### `GET /api/chat/tools/sessions/{handle}/messages`
### `GET /api/chat/tools/sessions/{handle}/screen`
### `GET /api/chat/tools/usage`
### `GET /api/chat/tools/projects`
### `GET /api/chat/tools/system`

What the advanced mode's agent may read, through `vibepanel mcp`. These take a
bearer token that exists only in the running process's memory and reaches
exactly these six `GET`s and nothing else in the panel; a session cookie or an
API token is refused here and this token is refused everywhere else. Sessions
are named by handle; paths, commands, tmux names and ids are not disclosed.

## Notifications to somewhere else

### `GET /api/settings/webhooks`
### `PUT /api/settings/webhooks`
### `POST /api/settings/webhooks/test`

The browser notification needs the panel open in a tab or installed as an app,
which leaves out the case that matters: the laptop is shut. A webhook is an
outbound HTTP request the panel makes when a session changes state.

One mechanism, not a list of providers. `{"method","url","headers","body"}`
with `{state}`, `{session}`, `{project}`, `{url}` and `{time}` substituted.
That covers Bark, ntfy, Gotify, ServerChan, PushPlus, Slack, Discord and a shell
script behind a reverse proxy, without a case per service.

Two escapes, chosen by where the placeholder is. In a URL a session called
`fix a&b` arrives percent-encoded, or everything after the ampersand becomes a
different query parameter. In a body it arrives JSON-escaped, or a title with a
quote in it produces a body the destination rejects, and agent titles contain
quotes constantly.

`states` is which transitions fire it; empty means `waiting` only, which is the
one worth waking somebody for. Firing is on the *transition*, so a session that
sits waiting does not send one every two seconds.

`PUT` replaces the whole list, assigns ids to new rows and answers with what was
stored. `test` sends one immediately using the webhook **in the request body**
rather than a stored one — the moment to test is before saving — and answers
`{"ok", "said", "error"}` where `said` is what the destination replied.

## Updating

### `GET /api/update/status`
### `GET /api/update`
### `PUT /api/update/settings`
### `POST /api/update`

Both `GET`s answer the same object: the running version and platform, what
GitHub last said and when (`version`, `newer`, `url`, `notes`, `publishedAt`,
`asset`, `checkedAt`), whether the automatic check is on, and `job` — the apply
in progress or the last one, see below. The difference is who asks GitHub.

`/status` answers from the panel's memory and never waits on the network. If
the automatic check is on and the last answer is older than six hours (thirty
minutes after a failure), it starts a fresh check in the background and answers
with what it has, `checking: true`. The app calls it when it opens and every
half hour after; that call is the only thing that makes the automatic check
happen. A panel nobody has open never asks GitHub. There is no timer.

`/update` is the button: it asks GitHub now and waits for the answer. Two
requests that overlap are one question to GitHub.

A panel with no route to GitHub answers `200` with `unreachable` (the error)
and `unreachableKind` (`offline`, `timeout`, `rateLimited` or `http`) rather
than failing: an air-gapped box is a normal state, not a broken one. The last
answer, good or bad, is written to the settings table, so it survives the
restart an update causes; `newer` is always computed against the version that
is running now.

`PUT /api/update/settings` takes `{"autoCheck": false}` to turn the automatic
check off. On is the default. The button works either way.

`POST` starts the install and answers `202` with `{"job": …}` as soon as it has:
the download runs on the server, not on the request, so a tab that sleeps or
reloads does not cancel it. The job carries `stage` — `downloading` (with
`done` and `total` bytes), `installing`, `restarting`, `installed` or `failed`
— and both `GET`s report it until the next one starts. `installed` is the end
on a panel nothing supervises: the binary is in place, `restarting` is `false`
and `restartWhy` says why; a systemd unit goes on to `restarting` and the page
waits for the new process. `failed` names the step in `reason`: `checksum`,
`verify`, `network` or `install`.

What the job does, in order: download the archive for this exact GOOS/GOARCH
and check it against the `SHA256SUMS` published with it; unpack the binary;
**run it once**, as `--version`, and refuse it unless it reports the release
asked for — the checksum proves the bytes are the published ones, not that
they run here; move the running binary aside to `<path>.old`; rename the new
one into place; and ask systemd to restart the unit.

**The version is not a parameter.** A request cannot name what to install; the
panel installs the latest release or refuses with `409`. The interesting case
this closes is not a typo, it is somebody with a session cookie who would like
this panel to run something else. The request *may* carry `expected`, the
version the page showed when the button was pressed: if the newest release is
now another, the answer is `409` with `reason: "changed"` and the page checks
again, because what was confirmed is not what would be installed. A second
`POST` while a job runs is `409` with `reason: "busy"` and the job.

What the checksum buys: it detects a corrupt or truncated download. It does not
defend against a compromised release, because the sums come from the same
release as the archive, the same trust anyone gets from `curl | tar`. What
makes it defensible is that the repository is compiled into the binary rather
than configurable, so an update cannot be aimed somewhere else by a setting.

Your sessions are not restarted with the panel. `KillMode=process` in both units
is what makes the button safe to press at all.

## Read-only share links

A share link is a capability: a long random token in a URL that opens a **share
page** at `/share/<token>` on a second screen, and reaches nothing else at all.

What the link *shows* is a page: HTML the owner published, drawn from a
versioned, redacted snapshot (see [Share pages](#share-pages)). A link always
draws a page. The boards earlier builds drew are gone; the links they handed out
were converted at startup into links that draw a page built from the closest
built-in template, at the same address, with the same detail and scope, and the
conversion is audited as `share.converted`.

Five things are decided when a link is created, and two of them are permanent:

| | | |
|---|---|---|
| `pageId`, `pinVersion`, `params` | what it draws | changeable afterwards |
| `remark` | a label the owner writes for whoever is looking | changeable afterwards |
| `locked` | what it draws is fixed | changeable afterwards |
| `detail` | whether it may use words | fixed at creation |
| `scope` | which rows it is about | fixed at creation |

The first three can be changed later because none of them can disclose anything
the link did not already carry: every page reads the same redaction, narrowed by
the same `detail` and `scope`. The other two can, and by then the URL is in an
email or typed into a television, so a different mode or a different scope
means a different link, which somebody has to hand out on purpose.

### Changing a screen you are not standing in front of

The case this is built for is a television on a wall. Nobody is at it, and
walking to it to sign in is the thing that must not be necessary. So a link is
changed from `PATCH /api/settings/shares/{shareID}` and
`PUT /api/settings/shares/{shareID}/page` — ordinary authenticated routes, from
a laptop — and every open viewer picks the change up on its **next poll**, about
two seconds later, because every poll re-reads the link's row. A page that is
republished, or a link pointed at another page, reloads itself.

There is no push, no socket and no write route under the share token. A share
viewer is not authenticated, and a socket authorised once and held open for a
week would need the revalidation machinery `/ws` has; revocation takes effect
on the next poll precisely because there is nothing else to invalidate.

`remark` is a short label — the room a screen is in, the audience it is for —
cut to 80 runes. It is disclosed **under both detail modes**, deliberately.
`detail` governs whether the *panel's* words may leave the machine: session
titles and project names, read out of its own database. A remark is not the
panel's; it is a sentence the owner wrote to the person in front of the screen,
with the effect visible to them. `name` has always been sent in both modes for
the same reason.

`locked` fixes what a link draws. It is enforced on the server: a `PATCH` to a
locked link answers `409` unless it is the one that unlocks it, an unlocking
`PATCH` changes nothing else, and pointing it at a page, changing its
parameters or starting a trial on it answer `409` too. What it guards against
is not an attacker; it is a screen a customer is sitting in front of being
changed from a settings page left open on the wrong row.

`viewers` on each listed link is how many screens had it open a moment ago,
counted from the polls they were already making. It is not a column: a wall
polls every two seconds forever, and a stored count would be that many writes
for a number that is true for two seconds. A viewer that is unplugged needs no
cleanup: its entry simply stops being refreshed and ages out within fifteen
seconds. Viewers are **not** told the count; it is a fact about other people
holding the same URL.

## Directory previews

A directory served as a page, so that something an agent just built can be
looked at without a download and a local server. The link renders `index.html`
if there is one, lists the directory if there is not, and resolves relative
assets — which is the whole reason it is a directory and not a file.

```sh
curl -sX POST https://panel.example:18443/api/settings/previews \
  -b cookies.txt -H 'Content-Type: application/json' \
  -d '{"root":"/home/me/projects/site/dist","name":"site","expiresIn":86400}'
# {"id":"…","token":"Xk9…","prefix":"Xk9x2m4v","name":"site",
#  "root":"/home/me/projects/site/dist","createdAt":…,"expiresAt":…}
```

The URL to open is `https://<panel>/preview/<token>/`, and the response is the
only time the token is readable — the database keeps a SHA-256, exactly as it
does for a share link.

**The token is the authority, not your session.** That is not the original
design and it is not a shortcut: the preview is served with `Content-Security-
Policy: sandbox`, which puts the page in an opaque origin so it cannot read the
session cookie or call this API with it — and an opaque origin also cannot
*send* the cookie, so a preview that required a session could not load its own
stylesheet. Measured, in a browser: the page rendered and every asset came back
`ERR_BLOCKED_BY_ORB`. Creating a link needs a signed-in session; using one needs
the link.

So treat a preview URL as you would a share link: it is readable by whoever
holds it until it expires or is revoked. It is confined to one directory —
symlinks out are resolved and refused — it cannot reach any other route, and it
is served `no-referrer` and `noindex` so it does not leak on its own.

`expiresIn` is seconds from now, `0` for a link that does not expire, at most a
year. `root` must be a directory that exists; it is resolved once, at creation,
and stored resolved, so a symlink swapped afterwards cannot change what the link
serves.

### `GET /api/settings/previews`
### `POST /api/settings/previews`
### `DELETE /api/settings/previews/{id}`

List, create and revoke. The listing includes expired links, because "this link
has expired" is what the page showing them has to be able to say, and never
includes a token.

### `GET /api/settings/shares`
### `POST /api/settings/shares`
### `PATCH /api/settings/shares/{shareID}`
### `DELETE /api/settings/shares/{shareID}`

Making one needs the ordinary session; a share token cannot mint another, which
is what stops one leaked link becoming a supply of them.

```sh
curl -sX POST https://panel.example:18443/api/settings/shares \
  -b cookies.txt -H 'Content-Type: application/json' \
  -d '{"name":"wall display","detail":"counts","expiresIn":604800,"pageId":"3f9c…"}'
# {"token":"Jq4…","url":"https://panel.example:18443/share/Jq4…/","id":"…",
#  "prefix":"Jq4x9m2v","detail":"counts","scope":"","pageId":"3f9c…","params":{},
#  "interactive":false,"copyable":true,"expiresAt":1735689600}
```

A link is an address any number of screens may open, as often as they like. The
database keeps a SHA-256 of the token, which requests are looked up by, and the
token sealed with AES-256-GCM under `<data dir>/secrets.key` (mode `0600`, not in
the database), so the address can be asked for again with
`GET /api/settings/shares/{shareID}/url` while a copy of the database alone opens
nothing. A listed link carries `copyable`, `false` for a link made before tokens
were sealed; `interactive`; and `actionsToday`, the visitor actions run through it
since local midnight.

`pageId` is required and names a published page; `params` are that page's
parameter values for this link, checked against its manifest. A request without
a page is a `400`: a link has nothing else to draw.

`detail` is `counts` (the default) or `names`; anything else is a `400`, because
the value decides what the link discloses for as long as it exists and a default
could only fall towards saying more or towards saying less. `expiresIn` is
seconds from now, `0` for a link that does not expire, and at most a year.

`scope` is `""` (the whole panel, the default), `project` or `session`, with
`scopeId` naming which. It is checked against the rows that exist: a scope
naming a project nobody has heard of is a `400` rather than a link that shows an
empty screen forever with no way to tell a typo from a deletion. A scoped link
sees only its own project's or session's rows, only that scope's token spend and
only that scope's checklists — enforced by the handler from the stored row, not
from anything in the request. If the project or session is later deleted, the
link shows **nothing**; it does not fall back to the whole panel.

`interactive` (default `false`) lets visitors run the page's declared visitor
actions through the link; see docs/page-backend.md §6.

`PATCH` takes `{"name": "...", "remark": "...", "locked": false, "interactive":
false}` and nothing else; `interactive` may be left out to keep it as it is. Sending `detail` or `scope` is a `400`, because unknown fields are
refused: an edit that quietly did less than it asked for is worse than one that
says no. An empty `name` keeps the one the link had. On a **locked** link the
only accepted request is `{"locked": false}`; anything else is a `409`, and the
unlocking request applies nothing but the unlock.

Creation, editing, locking and revocation are audited as `share.created`,
`share.updated`, `share.locked`, `share.unlocked` and `share.revoked`; a change
to `interactive` as `share.interactive_changed`.
Revocation takes effect on the link's next poll; there is nothing else to
invalidate, because a share link has no session, no cookie and no socket.

### `GET /api/settings/shares/{shareID}/url`

`{"url", "token"}`: the link's address again, `Cache-Control: no-store`. `409`
with `{"error", "rotatable": true}` for a link made before tokens were sealed,
or one whose sealed token does not open under the current key; give it a new
address. `404` for a preview or view link.

### `POST /api/settings/shares/{shareID}/rotate`

A new token for the link: `{"url", "token"}`. The old address stops resolving in
the same statement. Allowed on a locked link — a lock fixes what a screen draws,
and a leaked address is the moment nobody should have to unlock first. Audited
as `share.rotated`.

### `GET /api/settings/sharing`
### `PUT /api/settings/sharing`

`{"visitorWrites": true, "shareOrigin": "", "sharedPasswordSet": false, "sharedPasswordViewable": false, "publicLinkCount": 0, "loopbackOnlyWarning": false}`: panel-wide sharing settings.

- `visitorWrites` (default `true`): whether any visitor action on any link may
  run. Turning it off refuses the next action on every interactive link. Audited
  as `sharing.visitor_writes`.
- `shareOrigin` (default `""`): an optional dedicated `scheme://host[:port]`
  origin (such as `https://share.example.com`) for handed-out share links.
  When set, `POST /api/settings/shares`, `GET /api/settings/shares/{id}/url` and
  `POST /api/settings/shares/{id}/rotate` build `url` under this origin, and
  requests arriving on its host reach only `/share/{token}*`,
  `POST /share/{token}/unlock`, `/share-u/{grant}*`, `/api/share/{token}/*` and
  `/api/share-u/{grant}/v1/*` for handed-out links — every other path (including `/`,
  `/api/health`, `/api/auth/*`, `/ws`, previews and admin pages) answers `404`
  so the panel's sign-in screen is never exposed on the share domain. The share
  host is recognised by name: that hostname on any port, with or without a
  trailing dot, is the share host, and a path whose escaped form differs from
  its share prefix (`/share%2Fx`) is refused there. While the setting cannot be
  read, every host answers `503` rather than the panel. Setting it to the
  panel's own name is refused with `400`, on any port: a name in
  `VIBEPANEL_DOMAIN`, `VIBEPANEL_ADDR`, `VIBEPANEL_PUBLIC_ORIGINS` or an
  approved origin, the name the request arrived on, or a name an unexpired
  sign-in session is bound to. Setting `""` returns to the panel's own
  address. Audited as `sharing.origin_changed`.
- `sharedPasswordSet`, `sharedPasswordViewable`, `publicLinkCount`,
  `loopbackOnlyWarning`: read-only status fields for share-link password
  protection and visitor real-IP forwarding.

`PUT` accepts `visitorWrites` and/or `shareOrigin` and refuses an empty `{}` with `400`.

### `PUT /api/settings/sharing/password`
### `GET /api/settings/sharing/password`
### `POST /api/settings/sharing/password/apply-all`
### `POST /api/settings/sharing/password/revoke-sessions`

Panel-wide shared password for share links.

- `PUT` with `{"password": "..."}` (6–256 bytes, no control characters) stores an
  Argon2id hash plus an AEAD-sealed copy (`secrets.key`) and bumps the global
  password epoch so every existing shared-password cookie and sandbox grant
  stops working immediately. Passing `{"password": ""}` clears the shared
  password, returning `409` if any handed-out link still uses `accessMode = "shared"`.
  Once configured, new share links default to `accessMode = "shared"`.
- `GET` returns `{"password": "..."}` (`Cache-Control: no-store`) for the
  signed-in owner when a sealed copy is stored.
- `POST .../apply-all` switches every currently public (`accessMode = "none"`)
  handed-out link to `shared` mode and returns `{"updated": N, "settings": ...}`.
- `POST .../revoke-sessions` bumps the global password epoch without changing
  the password, signing out every browser unlocked via the shared password.

### `PUT /api/settings/shares/{shareID}/access`
### `GET /api/settings/shares/{shareID}/password`
### `GET /api/settings/shares/{shareID}/access-stats`

Per-link password protection and visitor IP analytics.

- `PUT .../access` takes `{"accessMode": "none"|"shared"|"custom", "password": "...", "revokeSessions": true}`.
  Switching modes, changing a custom password, or passing `revokeSessions: true`
  bumps the link's `password_epoch`, invalidating existing cookies and grants
  for that link immediately.
- `GET .../password` returns `{"password": "..."}` (`Cache-Control: no-store`)
  for a `custom`-mode link when a sealed copy is stored.
- `GET .../access-stats` returns per-IP aggregates (`uniqueIps`, `totalVisits`,
  `totalUnlockOk`, `totalUnlockFail`, `loopbackOnly`, `ips[]`) and recent
  chronological events (`events[]`: `visit`, `unlock_ok`, `unlock_fail`, `action`).

### `GET /api/share-u/{grant}/v1/snapshot`
### `POST /api/share-u/{grant}/v1/actions/{name}`
### `OPTIONS /api/share-u/{grant}/v1/actions/{name}`

Sandbox-grant equivalents of `/api/share/{token}/v1/*` used inside the
fullscreen `sandbox="allow-scripts"` iframe rendered after unlocking a
password-protected share link.

Password-protected links render a zero-JS password form on `/share/{token}/`
posting to `POST /share/{token}/unlock` (throttled per `(IP, link)` and capped
per link). Unlocking sets an `HttpOnly; SameSite=Lax` HMAC cookie (`Path=/share/`
for `shared` links so sibling shared links open without re-prompting;
`Path=/share/{token}/` for `custom` links) and renders a minimal fullscreen
shell framing `/share-u/{grant}/` with `sandbox="allow-scripts"`. The inner
page reads `/api/share-u/{grant}/v1/*` without cookies; owner peek links
(`POST /api/settings/shares/{shareID}/view`) continue to bypass the gate.

### `POST /api/settings/sharing/check`

`{"origin": "https://share.example.com"}` (bare hostnames default to `https://`).
Checks whether the candidate share domain actually reaches this panel right now:
resolves DNS against the panel's known host IPs, mints a short-lived 128-bit
nonce served at `GET /.well-known/vibepanel-probe/{nonce}`, probes the origin
over strict HTTPS (falling back to TLS/port-80 diagnostics on failure) to confirm
valid HTTPS and `Host` header forwarding, and reports whether one-click HTTPS
provisioning is available (`provision.mode`: `acme`, `nginx-certbot`, or
`manual` with a ready-to-paste nginx vhost snippet). Returns `status` in
`ready`, `needs_dns`, `not_public`, `needs_https`, `needs_proxy`,
`host_mismatch`, `unreachable`.

The origin must be `https://` on a domain name: an address literal or an
`http://` origin is refused with `400` before anything is resolved, and so is
the panel's own name. Every address the name resolves to must be public (the
rule page sources use: no loopback, private, link-local, CGNAT, metadata or
reserved address); otherwise `status` is `not_public`, `reachError` is one fixed
sentence and no connection is attempted. The connection goes to the address
that was checked, never to a second resolution, and no redirect is followed.
A domain pointing at this machine's public address passes like any other.
Every call is audited as `sharing.origin_checked` with the host and the
status, or the reason it was refused.

### `POST /api/settings/sharing/provision`

`{"origin": "https://share.example.com"}`. One-click HTTPS provisioning for a
dedicated share domain:

- Under `--tls acme`, adds the hostname live to the running ACME SNI config
  (`certmagic`) with automatic renewal and no restart.
- Under `--tls off` behind nginx with certbot and writable nginx/webroot paths,
  detects the active SSL listen address (including `stream` SNI multiplexers on
  port 443), writes an isolated `# Managed by vibepanel` vhost (a temporary
  file renamed over the old one, and the previous file put back on failure),
  obtains a Let's Encrypt certificate via HTTP-01 webroot (or reuses a valid
  certificate already on disk), and reloads nginx. The vhost proxies with
  `Host` set to the literal share hostname, never `$host`. A managed HTTPS
  vhost that is already serving stays in place while its certificate is
  renewed.

Refuses before contacting Let's Encrypt if DNS does not resolve yet (`400`), or
if another unmanaged nginx site already declares `server_name <hostname>`.
One provision runs at a time; a second while one is running answers `409`.

Returns `{origin, mode, shareOrigin, check}`. `sharing.origin` is saved only
when `check.ready` is true after the certificate and proxy are in place;
`shareOrigin` is the setting as it stands afterwards, so it equals `origin`
exactly when it was saved. When the check does not pass the answer is still
`200`, with `check.status` saying what is missing, and the setting is left as
it was.

Every attempt is audited with the host and the outcome:
`sharing.origin_provision_refused` (a `400` or `409`),
`sharing.origin_provision_failed` (the CA, nginx or certbot said no, `502`),
`sharing.origin_provisioned` (`saved`, or `not saved` with the check's status),
and `sharing.origin_changed` when the setting changed.

### `POST /api/settings/shares/{shareID}/view`

What a handed-out link shows, for its owner: `{"token", "expiresAt"}` for a new
link that copies the link's page, pin, trial, parameters, `detail` and `scope`,
lives fifteen minutes, is not listed and cannot be edited. Open
`/share/<token>/` with it.

A copy rather than the link itself, so looking never counts as the screen's
viewer or runs as it, and a copy drawn through the same routes cannot show
anything the real screen would not. A view link is never interactive. `404` for a link
that is not an ordinary handed-out one (a preview or another view). Not audited:
it discloses nothing the owner's own session does not already show them.

## Share pages

A share page is HTML the owner wrote, drawn on a share link. It reads a redacted
snapshot of the panel through a versioned contract and a small SDK. The design, the security model and the workflow are in
[share-pages.md](share-pages.md); this section is the wire.

A link serves its page's files at `/share/<token>/…` — `index.html` for the
directory, `vibepanel.js` from the binary, and every other published file by its
path — each with `Content-Security-Policy: sandbox allow-scripts` and a
`connect-src` that names that token's snapshot and nothing else. A token that
resolves to nothing — revoked, expired, never issued — gets a `404` static page
saying the link no longer works: no script, nothing of the panel's, and never
the panel's own bundle, which on an address a stranger holds would be its
sign-in page.

With the snapshot below, those are the whole of what a share token can reach.
No credential beyond the token in the path, and no other route accepts that
token at all: presenting it as a `Bearer` header or as the session cookie
answers `401` everywhere, including on `/ws`. That is enforced by where the
routes are registered rather than by a flag a handler reads.

### `GET /api/share/{token}/v1/snapshot`

What a page draws. Authenticated by the token in the path and nothing else;
`Access-Control-Allow-Origin: *` on every answer, refusals included, and never
credentials — a sandboxed page has the origin `null`, and the token is the whole
capability.

```jsonc
{
  "v": 1,
  "page": { "id": "…", "version": 3, "draft": false },  // this link's pseudonym for the page
  "sections": ["sessions", "spend"],                     // what the manifest asked for
  "params": { "title": "Lobby", "warnAt": 5 },           // every declared parameter
  "at": 1756740600, "name": "…", "remark": "…", "detail": "counts",
  "expiresAt": 0, "usageReadable": true, "stale": false,
  "machine": { … }, "counts": { … }, "projects": [ … ], "sessions": [ … ],
  "spend": { … } | null, "todos": null, "trend": null, "flow": null, "feed": null, "repo": null,
  "scope": "", "scopeName": "", "scopeRepoOwner": "", "scopeRepoName": "",
  "data": { "announcement": "…" },      // the page's public data (docs/page-backend.md §2)
  "interactive": false,                  // may this link run visitor actions right now
  "actions": { "vote": { "who": "visitor", "label": "", "input": {}, "enabled": false } },
  "sources": { "weather": { "ok": true, "fetchedAt": 0, "status": 200, "error": "", "value": {} } },
  "server": null                         // server.js transform's result
}
```

Every field is declared, with its meaning, in
`internal/pages/sdk/vibepanel.d.ts`, and a test fails when the two disagree.
`v1` is additive: fields and sections may be added, nothing is renamed, retyped
or removed. Names are `''` under `counts`.

A section not named in the page's manifest is `null` (or, for `sessions`, an
empty list). Nothing on the query string changes that: `v`, `w` and `h` are the
viewer report for the owner's count, and anything else is ignored. The body is
built at most once a second per link, however many screens poll it; the link's
own `name` and `remark` are read from its row on every poll, so an edit shows on
the next one.

`401` is a revoked, expired or unknown link; `410` is a page that is gone, has
no published version, or a link that draws no page; `422` is a preview whose
draft manifest does not validate, with the reason; `503` is the panel's
database.

### `POST /api/share/{token}/v1/actions/{name}`
### `OPTIONS /api/share/{token}/v1/actions/{name}`

The one write a share token reaches: a visitor action the page declares, on a
link the owner made interactive (docs/page-backend.md §6). The body is the
action's input as one JSON object, at most 4 KiB, or empty. The answer is always
`{"ok": true, "result": …}` or `{"ok": false, "error": "…", "retryAfter": n}`:

| status | why |
|---|---|
| `403` | the link is not interactive (or is a view copy), or visitor writes are off |
| `404` | no such visitor action in the version the link draws |
| `429` | over the action's rate for this address, 600/min for the link, or 3000/min for the panel; `Retry-After` |
| `400` | the payload is not exactly the declared input, or the data change breaks a limit |
| `401` | the link is revoked, expired or unknown |

Effects write only the page's own data, or run `server.js`'s `onVisitorAction`.
A preview link's actions write draft data. `OPTIONS` answers the browser's
preflight with `Access-Control-Allow-Origin: *`, `POST` and `Content-Type`,
never credentials. Counted per link (`actionsToday`) and audited as
`share.action`, one row when an action starts being used in a minute and one
with the count when that minute has passed.

## Admin pages

A page's own admin page, behind the panel login (docs/page-backend.md §3).

### Opening one: `/pages/{pageID}/admin/`

Signed in with the session cookie (not an API token), mints an **admin grant**
bound to that session and answers `303` to `/page-admin/{grant}/<admin.entry>`;
not signed in, `303` to `/`. `?draft=1` serves the draft directory's admin page
on draft data. `404` for a page with no `admin` in its manifest; `409` for a
live admin page on a page never published.

### Its files: `/page-admin/{grant}/…`

The page's files, for its admin page, served like a share page's: `sandbox
allow-scripts allow-forms`, `form-action 'none'`, `frame-ancestors 'self'`, a
`connect-src` that names `/api/page-admin/{grant}/v1/`. `server.js` is never
served. A grant that has expired or whose session has ended gets the plain
"no longer works" page.

### `GET /api/page-admin/{grant}/v1/snapshot`
### `GET /api/page-admin/{grant}/v1/data`
### `PUT /api/page-admin/{grant}/v1/data/{key}`
### `POST /api/page-admin/{grant}/v1/data/{key}/increment`
### `POST /api/page-admin/{grant}/v1/data/{key}/append`
### `DELETE /api/page-admin/{grant}/v1/data/{key}`
### `POST /api/page-admin/{grant}/v1/actions/{name}`
### `GET /api/page-admin/{grant}/v1/sources`
### `GET /api/page-admin/{grant}/v1/links`

The admin API. The grant in the path is the only credential; it lives 8 hours,
dies with the session that minted it (sign-out, a password change) on its next
request, and is refused anywhere else, as a share token is refused here — both
answer `401`. `OPTIONS` on any of these answers the preflight.

`snapshot` is the page's snapshot with names, over the whole panel, with
admin-visibility data and admin actions. The data routes take and answer what
the settings data routes do (see below). `actions/{name}` runs an action whose
`who` includes `admin`, answering like a visitor action. `sources` is each
source's last fetch. `links` is `{"links": [{"name", "remark", "interactive",
"viewers"}]}` — never a token or an address. Writes are audited as
`page.data_changed` under the user the grant was minted for; a refused grant as
`page.admin_rejected`.

`sessions` is empty, and `spend`, `todos`, `trend`, `flow`, `feed` and `repo`
are `null`, unless the page's manifest names them. A page can only ever
subtract: the sections a snapshot may carry are a fixed set, a manifest chooses
among them, and no manifest produces a field that is not in the list. `null` and
a zeroed object are different facts: the first is "this page does not ask for
it", and the second has a `readable` flag of its own to tell "nothing was spent"
from "nothing has been counted yet".

`spend` is tokens, never money: prices differ per model, per tier and over time,
and a currency figure from a stale table is a confident wrong number on a wall.
It carries `today`, `yesterday`, `month`, `lastMonth` and `window` totals (each
split into input, output, cache read, cache write, requests and a summed
`total`), `hoursToday` so a per-hour rate is "so far today" on the *server's*
clock, and the arrays the manifest asked for (`spend.days`, `months`,
`heatmap`, `split`): `days`, `months`, `heatmap`, `tools`, `models`,
`projects`. Its `date` is the server's local day, because the buckets
are local days and a phone abroad must not decide which square is today.

`trend` is the last fifteen minutes of the machine and the running token total,
sampled every ten seconds, for a page that draws a line rather than a number: `{"every": 10, "points": [{"at", "cpu", "memory", "load", "tokens"}]}`.
`cpu` is `null` where `/proc` could not be read, which is a different fact from
zero. It is kept in this process's memory and never stored, so on a screen that
has just been switched on, or after a restart, the line starts now rather than
having a hole in it. It is filled by the polls that draw it: a panel nobody is
watching does no work for a graph nobody is looking at.

`spend.allTime` is every token recorded within the link's scope, summed from the
months already in hand. Each bucket in `days`, `months` and `heatmap` carries
`input`, `output`, `cacheRead` and `cacheWrite` as well as `total`, which is
what a stacked bar is drawn from: the same tokens the totals already disclose,
cut the same way.

`todos` is counts only: `open`, `done`, `closedToday`, and the same per project.
The items themselves are never sent, at either `detail`. A todo line says what
somebody is about to do about a customer, a bug or a date; it is closer to a
note than to a session title.

`flow` and `feed` come out of the session-event log: one append-only row per
state transition, written where the poller already notices one. Before it the
panel kept state and no history, so every widget with a time axis on this
surface degraded to a single current number and a screen of trends was
unbuildable. `flow` is `{"every", "since", "windowDays", "today", "window",
"buckets": [{"at", "started", "waited", "finished", "waitSeconds",
"waitEnded"}]}`; `feed` is the same transitions in the order they happened, each
carrying the per-link pseudonyms, the state and the time. No new fact reaches
the wire because a page asked for a feed.

It is a **flow**, not a stock: a bucket counts transitions that happened in it,
never how many sessions were in each state at the time. Reconstructing a stock
from a flow needs a starting census and every event since, and the first dropped
write makes it wrong in a way nothing can detect. `waitSeconds` and `waitEnded`
are sent rather than an average, so a bucket where nothing finished waiting is
empty rather than a zero-second wait. The log is kept for 31 days and swept
hourly: a wall that has been up for a month should not be carrying a year of
rows.

`repo` is what the working trees produced, and it is the half of "what did it
cost / what came out of it" the panel could not answer at all until it read
repositories. `{"readable", "ageSeconds", "repos", "projects", "windowDays",
"today", "window", "days", "byProject", "prs"}`, where a totals object is
`{"commits", "added", "removed", "files"}`.

This replaced `counts.doneToday` and the checklist figure as the headline
numbers a page offers, because both of those are *self-reported*: a todo is
ticked because somebody remembered to tick it, and a session reaches `done`
because an agent's hook said so; a session left running all day never says it at
all. They measure whether the panel was told something. Commits and changed
lines are things that exist now and did not this morning, and anybody can check
them against the repository. `counts.doneToday` is still sent and is still a
real event; it is simply not a measure of output.

Added and removed lines are two numbers and never a net one: +1200/−800 is a
different day from +400/−0 and a net figure is identical in both, hiding a
refactor completely. They are labelled as *change*, not as productivity.

What to know before building against `repo`:

- It is never fresh. A wall polls every two seconds; `git log` is not a
  two-second question and a GitHub round trip certainly is not. So the poll
  reads whatever a background refresh has already produced and reports its
  `ageSeconds`; the first poll for a repository comes back with
  `readable: false`, which is "not counted yet" and not "nothing happened
  today". A working tree is re-read at most every 90 seconds, a repository's
  pull requests at most every 5 minutes, shared across every viewer of every
  link, and not at all once nobody is looking.
- `prs` is the only outbound request a wall can cause, and four things have to
  be true at once, none of them a default: the manifest asks for pull
  requests (`repo.prs`), the link is scoped to one project, `detail` is `names`, and a token is
  in the panel's environment. It is counts and rollups — `open`, `draft`,
  `green`, `red`, `pending`, `approved`, `changesRequested`, `mergedToday` — and
  never a title, a number, an author, a branch or a URL.
- Uncommitted work is invisible to all of it. An agent that has been editing
  for an hour without committing produces zero commits and zero lines here; the
  `dirty` count on `byProject` is the only sign of it.

The figures come from `git log --shortstat`, and that is the disclosure decision
rather than a parsing convenience: `--numstat` would carry every changed
filename through the panel on its way to a wall, and asking for `%s` would carry
the commit messages. A commit *count* is a number; a commit *subject* is prose
from inside somebody's repository. So no path, no filename, no branch name, no
sha, no author and no subject appears here at either `detail`, only the project
names, which follow `names` exactly like every other group in the snapshot.

`scopeRepoOwner` and `scopeRepoName` are the scoped project's repository, and
they are the one thing on this surface that reads a working tree: one
`git remote get-url`, behind the same cache the repository tab uses. Both are
empty unless **all** of: the link is scoped to a project, `detail` is `names`,
and the remote is a `github.com` one this panel is willing to link to. They are
two parsed halves and never a URL, so a viewer can build
`https://github.com/{owner}/{name}` and nothing else; the remote string and the
project's path are never sent, at either `detail`.

The narrowing is the disclosure decision, not a styling one. A repository is a
public, resolvable name that also names the organisation. Under `counts` the
link sends no names at all, so a repository link there would identify the
customer more precisely than the project path that mode exists to withhold. A
session-scoped link's `scopeName` is a session title, and hanging a repository
off it would disclose which project that session belongs to on a link that was
narrowed to one session. An unscoped link has no single repository to name.

What it deliberately does **not** carry, in either `detail` mode: the project's
path on disk, a session's `cwd`, the command line, the tmux session name, the
hostname, the sampler's disk path, any remote URL, and the panel's own session
and project ids.
A path names a customer and a home directory; a command line carries whatever an
agent was invoked with. Neither has a use on a screen behind somebody's desk.

`id` and `projectId` are pseudonyms: an HMAC of the real id under the link's own
stored hash. They are stable for the life of one link, so a list does not re-key
itself on every poll, and different for every other link, so two screens on
two walls cannot be joined into one picture of the panel.

Under `detail: "counts"` the `name` fields are empty strings and the page
numbers the groups and rows instead. Under `detail: "names"` they carry the
session title and the project name, still no paths.

`kind` is `agent`, `shell` or `other`, which is what makes a wall readable
without quoting the command. `measured` is `false` when the sampler found no
process tree for that row; `cpuPercent` there is not a reading of zero, and zero
is a real reading. Scratch terminals opened under a session are left out
entirely: they are session rows with a parent, and listing them reports two rows
for one job.

`at` is when the server took the reading, and a page counts up from it.
That is the field to use if you build your own display: a page that has
silently frozen looks exactly like a quiet system, and the numbers themselves
cannot tell you which you are looking at.

Answers are `Cache-Control: no-store`. `401` means the link was revoked, has
expired, or never existed: one answer for all three. Rejected attempts are
audited as `share.rejected`, gated to one row per source per minute. `403` is
the `--allow-from` allowlist, which applies here exactly as it does to the
panel: a share link must not be a way around it.

### `GET /api/settings/pages`
### `POST /api/settings/pages`
### `GET /api/settings/pages/catalogue`
### `GET /api/settings/pages/{pageID}`
### `PATCH /api/settings/pages/{pageID}`
### `DELETE /api/settings/pages/{pageID}`

Pages, behind the ordinary session. A share token answers `401` to all of them.

```sh
# A new page from a template, in <data dir>/pages/page-lobby
curl -sX POST https://panel.example:18443/api/settings/pages \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"Lobby","template":"wall","sourceDir":""}'
# {"id":"…","name":"Lobby","sourceDir":"/home/me/.local/share/vibepanel/pages/page-lobby","publishedVersion":0,…}
```

`template` is one of the catalogue's templates, which scaffolds an empty or new
directory (never one with files in it); `""` adopts a directory that already
holds a `vibepanel.json`. `sourceDir` is absolute; empty with a template means a
new directory `page-<slug>` under `pagesRoot`, which is `pages/` in the panel's
data directory, beside the pasted screenshots. The catalogue also names the sections, the
viewports the Preview offers, the fixtures, the script hosts a manifest may
allow and the size limits.

`GET /api/settings/pages/{pageID}` is the page with its versions (candidates
marked) and the links drawing it, with their viewer counts. `PATCH` renames it
or moves its draft (`page.moved` in the audit log). `DELETE` is refused with
`409` and the links' names while any handed-out link draws it, unless
`?revokeLinks=<id>,<id>` names every one of them: then the links are revoked
(`share.revoked` each) and the page deleted in one transaction. Naming fewer or
more than the links drawing it at that moment -- one minted after the owner was
shown the list, say -- is the same `409`, and nothing is removed.

### `GET /api/settings/pages/{pageID}/draft`
### `GET /api/settings/pages/{pageID}/draft/fingerprint`

The draft directory as the Preview sees it: whether it reads as a page (`ok`,
`error`), its manifest, files, what was ignored and why, lint problems with file,
line and fix, and the changes against the published version by file hash.
`fingerprint` is sizes and modification times hashed — cheap enough to ask for
twice a second while a pane is open.

### `POST /api/settings/pages/{pageID}/publish`
### `POST /api/settings/pages/{pageID}/rollback`

`{"note": "…"}` stores the draft as the next version and publishes it:
`{"version": 4}`. The same reader the Preview used, the same limits (64 files,
5 MiB, 2 MiB a file, types checked against their bytes, no symlinks). Lint
problems do not block it; a directory that does not read as a page does.
`{"version": 2}` to `rollback` re-publishes an existing version. Links following
the published version reload into it on their next poll. Audited as
`page.published` and `page.rolled_back`, and a line is appended to the draft's
`.vibepanel/HISTORY.md`.

### `POST /api/settings/pages/{pageID}/preview`
### `POST /api/settings/pages/{pageID}/preview/{linkID}/renew`

`{"detail": "counts"}` mints a share link that draws the page's **draft**, lives
fifteen minutes and is not listed: `{"id", "token", "expiresAt"}`. It goes
through exactly the routes above, so a preview cannot show what a wall would
not. `renew` moves a live preview's expiry; an expired one answers `410` and is
not revived.

### `PUT /api/settings/pages/{pageID}/errors`

`{"errors": [{"kind", "message", "source", "line"}]}` — what a preview frame
reported, relayed by the signed-in pane and written to the draft's
`.vibepanel/errors.json` for the agent. Bounded to 50 errors and 500 characters
each; refused when `.vibepanel` is a symlink.

### `POST /api/settings/pages/{pageID}/trial`
### `POST /api/settings/pages/{pageID}/trial/{linkID}/keep`
### `DELETE /api/settings/pages/{pageID}/trial/{linkID}`

`{"linkId": "…", "minutes": 10}` freezes the draft into a candidate version and
puts it on one link that already draws the page, for 1 to 60 minutes:
`{"version": 5, "pinUntil": 1756741200}`. The screen reloads into it; when
`pinUntil` passes it resolves back to the published version on read, with
nothing having to run. `keep` publishes the candidate; `DELETE` ends the trial
now. Audited as `share.page_trial`.

### `POST /api/settings/pages/{pageID}/fork`

`{"name": "…", "sourceDir": ""}` copies the page's draft into a new directory
(`page-<slug>` under `pagesRoot` by default) as a new page.

### `POST /api/settings/pages/{pageID}/open`

Makes a page something an agent can be started in: `{"page", "projectId",
"restored"}`. When the page's directory is gone it is written back from the
published version — where it was when that is possible, under `pagesRoot`
otherwise, with the page's `sourceDir` updated — and `restored` is that version,
`-1` for a page never published (a blank page is scaffolded), `0` when nothing
had to be written. When no project points at the directory one is made, named
`page-<slug>`; an existing one is reused. Audited as `page.restored` when a
directory was written. A lost project or a wiped data directory is recovered by
the same request, because the page is its versions in the database.

### `PUT /api/settings/pages/root`

Where new pages go: `{"dir": "/abs/path"}`, or `{"dir": ""}` to go back to the
default. Unset, nothing is stored and a page goes under the data directory's
`pages/`. A directory is refused with `400` unless it is absolute and a file can
be written in it; pages already made stay where they are. Answers what the
catalogue's `pagesRootInfo` says, and is audited as `page.root_changed`.

The root is resolved every time a page is made, down a fallback: the setting;
`<data dir>/pages`; `~/.local/share/vibepanel/pages` when the data directory is
somewhere else; a `vibepanel-pages-<uid>` directory in the temporary directory
as the last resort. `pagesRootInfo` is `{"dir", "setting", "source", "problem"}`,
where `source` is `setting`, `default` or `fallback` and `problem` says why a
rung above `dir` was skipped.

### `GET /api/settings/pages/{pageID}/export`

The page as a zip: `vibepanel.json` at the top and the page's files beside it —
not the SDK copy, its types or `AGENTS.md`, which every directory gets. `?version=N`
picks a version; without it, the published one, or the directory as it is for a
page never published. Named `page-<name>-v<N>.zip`. `404` for a version that
does not exist.

### `POST /api/settings/pages/import`

A zip as the request body (at most 6 MiB) becomes a new page, in a new
`page-<name>` directory under the pages root, named `?name=` or the name in its
manifest. `201` with `{"page", "ignored"}`: `ignored` lists what the archive had
that a page does not keep (`AGENTS.md`, the SDK copy, a file of a type a page
cannot serve). One folder wrapping everything is looked through. The archive is
read by the publish rules — a path that leaves the page, a file that is not what
its name says, a missing `index.html` or manifest, or a limit exceeded is `400`
— and the page is not published. Audited as `page.imported`.

The answer also carries `hosts` and `secrets`, what the page's sources need
before they fetch anything (neither travels in an archive), and `dataSkipped`.
An archive exported with `?data=1` carries `vibepanel-data.json`; its values are
written into both namespaces, checked against the manifest the page arrived
with, and whatever does not fit is listed in `dataSkipped`.

### `GET /api/settings/pages/{pageID}/data`
### `DELETE /api/settings/pages/{pageID}/data`
### `PUT /api/settings/pages/{pageID}/data/{key}`
### `POST /api/settings/pages/{pageID}/data/{key}/increment`
### `POST /api/settings/pages/{pageID}/data/{key}/append`
### `DELETE /api/settings/pages/{pageID}/data/{key}`

A page's own data, docs/page-backend.md §2. `?ns=live` (the default) is what
handed-out links read; `?ns=draft` is the Preview's. The schema is the published
version's manifest for `live` (`409` for a page never published) and the draft
directory's for `draft`.

`GET` answers `{"schema", "values", "updatedAt", "bytes", "limit"}` with every
declared key, admin-visibility ones included, at its stored value or default. A
stored value that no longer fits the manifest reads as the default.

`PUT` takes `{"value": …}` and refuses a counter or a log (they change by
`increment` and `append`); `increment` takes `{"by": n}` (a whole number,
default 1, never below zero); `append` takes `{"item": {…}}` with exactly the
log item's fields, stamps `at` and keeps the newest `max` entries. Each answers
`{"value": …}` with the key's new value. `DELETE` on a key puts it back to its
default and on the collection clears the namespace; both answer `204`.

Refused with `400` and the reason: an undeclared key, a value that does not fit
its type or bounds, or a write that would take the namespace past 64 keys or
256 KiB. Every write is audited as `page.data_changed`, and shows on every
link's next poll.

### `GET /api/settings/pages/{pageID}/sources`
### `GET /api/settings/pages/{pageID}/hosts`
### `PUT /api/settings/pages/{pageID}/hosts`
### `GET /api/settings/pages/{pageID}/secrets`
### `PUT /api/settings/pages/{pageID}/secrets/{name}`
### `DELETE /api/settings/pages/{pageID}/secrets/{name}`

What a page's sources need before the panel fetches anything
(docs/page-backend.md §4). `sources` lists each declared source of the
published version (the draft's, for a page never published) as `{"key", "url",
"host", "approved", "every", "ok", "fetchedAt", "status", "error",
"secrets": [{"name", "set"}]}`.

`PUT hosts` replaces the approved list with `{"hosts": ["api.example.com",
"internal.example.com:8443"]}`: names, with `:port` only when it is not 443 —
never a URL, a wildcard or an address range, because approving a name must
approve exactly that name. At most 32; audited as `page.hosts_changed`.

`PUT secrets/{name}` takes `{"value": "…"}` (1 to 4096 bytes, no line breaks),
seals it under the panel's key and answers `204`; `GET secrets` answers
`[{"name", "setAt"}]` and never a value. A secret is replaced into a source's
headers at fetch time and redacted from its errors. Audited as
`page.secret_set` and `page.secret_deleted`, by name.

Changing hosts or secrets drops the page's last results, so the next background
tick fetches again. A fetch refuses `http`, any address that is loopback,
private, link-local (cloud metadata), CGNAT, multicast or reserved — checked on
every address the name resolves to, and the checked address is the one dialled
— any redirect, a body over `maxBytes` and anything slower than `timeout`.

### `GET /api/settings/pages/{pageID}/server/log`

The page's `server.js` log (docs/page-backend.md §5): `{"lines": [{"at",
"level", "text"}]}`, the last 200, oldest first. `level` is `info` for
`ctx.log(...)` and `error` for a hook that did not compile, threw, ran past its
budget (transform 50 ms, `onSchedule` and `onAdminAction` 500 ms,
`onVisitorAction` 200 ms), or returned more than 64 KiB — each of which also
wrote nothing. Kept in memory, so a restart empties it; the same lines are
written to `.vibepanel/server.log` in the page's directory for the agent
building it.

### `PUT /api/settings/shares/{shareID}/page`

What a link draws: `{"pageId": "…", "pinVersion": 0, "params": {"title": "Hall"}}`.
`pageId` is required. `pinVersion: 0` follows the published
version. `params` are checked against that version's manifest and refused with
the parameter's name when one does not fit; a page republished with a narrower
range gets the default in place of a stored value that no longer fits. Not the
link's `detail` or `scope`, which are fixed. Refused with `409` on a locked link.
Audited as `share.page_changed`, or `share.params_changed` when only the
parameters moved.

`POST /api/settings/shares` takes the same `pageId` and `params`.

## Plugins

Installing, granting, enabling and removing plugins: `docs/plugins.md`. Every
route is behind the ordinary session. Nothing here is reachable with a share
token, an admin grant, a chat tools token or a plugin's own credential, which
is what keeps a plugin from installing plugins.

### `GET /api/settings/plugins`

Every plugin, as the list draws it: the row (`id`, `enabled`,
`installedVersion`, `sourceDir`, `dev`), the manifest's `name`, `version`,
`description`, `author` and `rungs`, what is `granted` and what the manifest
`wanted`, each `secrets` entry with whether it is `set`, `latestVersion`, the
`problems` the card says in both languages, and `theme` when the plugin has
one.
`?detail=1` answers the same list as `PluginDetail` rows (the screen, the
versions, the settings), so the plugins page's five-second poll is one
request rather than one per card.

### `POST /api/settings/plugins`

A plugin arrives. With `Content-Type: application/zip` the body is the
archive (at most 21 MiB); with `application/json` the body is
`{"path": "/dir"}`, a directory on this machine, which is also recorded as
the plugin's draft directory. Either is read by the publish rules
(`internal/plugins.ReadArchive`, `ReadDir`): every path checked, every file
sniffed, every entry the manifest names present, the theme linted, every
limit an error. The result is stored as the first version of a new plugin
(`201`) or the next version of an existing one (`200`); a bundle identical to
the newest version stores nothing. **Nothing is installed or enabled**: the
answer carries `plugin` (the detail below, with the install screen) and
`ignored`, and the install route is the confirmation. Audited as
`plugin.imported`.

### `GET /api/settings/plugin-themes`

The enabled plugins' themes: `[{plugin, attr, name, scheme}]`, for the theme
picker. `attr` is the `data-theme` value, `ext-<id>`.

### `GET /api/settings/plugins/{pluginID}`

The row plus the decoded `manifest`, `versions` (newest first), the
`screen` — `internal/plugins.Describe` over the newest version against the
current grants — what this build `dropped` from the stored manifest, and the
`settings` the panel draws (`fields` from the schema, `values` with defaults
filled; a secret's value is `true`/`false` for set). `404` for an unknown id.

### `POST /api/settings/plugins/{pluginID}/install`

The confirmation. `{"version": N, "caps": [...]}`: `version` defaults to the
newest; `caps` is exactly the boxes the owner left ticked, and a name the
manifest never asked for is `400`. Records the grants, makes the version the
one that runs, and enables the plugin when every secret it needs is set —
otherwise it is installed disabled and the answer's `needsSecrets` lists what
to fill. `409` when the manifest needs a newer panel. Audited as
`plugin.installed` the first time and `plugin.updated` after.

### `POST /api/settings/plugins/{pluginID}/enable`
### `POST /api/settings/plugins/{pluginID}/disable`

The switch. Enabling a plugin that has not been installed, or whose secrets
are not all set, is `409` saying which. Audited `plugin.enabled` /
`plugin.disabled`.

### `DELETE /api/settings/plugins/{pluginID}`

Removes the plugin, its versions, grants, settings and secrets. `204`.
Audited `plugin.removed`.

### `PUT /api/settings/plugins/{pluginID}/caps`

`{"caps": [...]}` replaces the grant decision, under the same rule as
install. Audited `plugin.permissions_changed`.

### `GET /api/settings/plugins/{pluginID}/settings`
### `PUT /api/settings/plugins/{pluginID}/settings/{key}`
### `DELETE /api/settings/plugins/{pluginID}/settings/{key}`

The settings the manifest declares, drawn by the panel. `PUT` takes
`{"value": …}`, checked against the field (`400` naming the field otherwise);
`DELETE` puts a field back to its default. A `secret` field is set through
the secrets routes, by its upper-case name. Audited `plugin.settings_changed`
with the key, never the value.

### `PUT /api/settings/plugins/{pluginID}/secrets/{name}`
### `DELETE /api/settings/plugins/{pluginID}/secrets/{name}`

`{"value": "…"}` stores a secret the manifest names (a process's `env`, an
inbound route's secret, a secret-typed setting, a `${secret:NAME}` in a
source), sealed under `secrets.key`. Never read back through any route.
Audited `plugin.secret_set` / `plugin.secret_deleted`, by name.

### `GET /api/settings/plugins/{pluginID}/export`

The installed version (or `?version=N`) as a zip with `plugin.json` at the
top, the same archive `POST /api/settings/plugins` reads.

### `POST /api/settings/plugins/{pluginID}/grant`

Mints a **plugin grant** for the owner's session, for the panel to mount a
frame with: `201 {"grant", "base", "api", "expiresAt", "dev"}`. The session
cookie only — a bearer token has no session to bind to — and only for a
plugin that is enabled or in dev mode. A grant lives eight hours and dies
with the session that minted it; what it may reach is read from the plugin's
grants at every request, so a box unticked is withdrawn from every open frame
at once. `docs/plugins.md` §5.

### `GET /api/settings/plugins/{pluginID}/handles`

`?session=&project=` → the plugin's handles for those ids, for the panel to
name them to a frame. A plugin never sees the panel's ids: a handle is
`HMAC(salt + plugin id, id)`, stable for one plugin and different between
plugins.

### `PUT /api/settings/plugins/{pluginID}/dev`

`{"dev": bool, "sourceDir": "/dir"}` switches dev mode: the draft directory's
manifest and files are what the plugin's frames run, under the grants already
given to this id. The directory's `plugin.json` must parse and name this
plugin. Audited `plugin.dev`.

### `GET /api/settings/plugins/{pluginID}/draft/fingerprint`

Sizes and times of the draft directory, hashed: what the panel polls twice
a second while a frame is in dev mode, reloading it when two readings agree
on something new.

## A plugin's own API

`/api/plugin/{cred}/v1/`, reachable with a plugin grant (and, once the
process rung exists, a plugin token) and nothing else; a grant presented
anywhere else is an unknown string. **Which routes answer is decided by the
capability table** (`internal/plugins/caps.go`, red line 10): a route named
by a capability answers `403 {"error", "cap"}` to a credential without it,
and a route named by none is open to every credential. Every id in a
response is the plugin's handle. CORS is `*`, never credentials — the
credential is in the path.

### `GET /api/plugin/{cred}/v1/me`
### `GET /api/plugin/{cred}/v1/settings`

Open to every credential. `me` is the plugin's identity, the capabilities
granted and its settings' values; `settings` is the values alone. A
secret-typed setting is `true`/`false` for set, never a value.

### `GET /api/plugin/{cred}/v1/data`
### `PUT /api/plugin/{cred}/v1/data/{key}`
### `POST /api/plugin/{cred}/v1/data/{key}/increment`
### `POST /api/plugin/{cred}/v1/data/{key}/append`
### `DELETE /api/plugin/{cred}/v1/data/{key}`

The plugin's own data, declared in its manifest with the share page's
vocabulary and checked by the same code (`docs/page-backend.md` §2). Open to
every credential. The `live` namespace for the installed version, `draft`
in dev mode.

### `GET /api/plugin/{cred}/v1/view`
### `GET /api/plugin/{cred}/v1/events`

`read:panel` (or `read:paths`). The view: `{v, at, plugin, caps, projects,
sessions}`, a restated struct that embeds nothing — `cwd`, `command` and a
project's `path` are `""` without `read:paths`. `events` is a server-sent
stream carrying a `view` event within the panel's coalesce window of any
change, a comment every 25 seconds, and `revoked` when the credential stops
resolving.
Also `event: settings` with `{values}` as `v1/settings` answers them: on
connect, and whenever the owner changes one.

### `GET /api/plugin/{cred}/v1/projects/{h}/notes`
### `PUT /api/plugin/{cred}/v1/projects/{h}/notes`

`read:notes` / `write:notes`. `PUT` takes `{"content", "baseRev"?}` and
answers `409` when the note changed elsewhere.

### `GET /api/plugin/{cred}/v1/projects/{h}/todos`
### `POST /api/plugin/{cred}/v1/projects/{h}/todos`
### `PATCH /api/plugin/{cred}/v1/todos/{h}`
### `DELETE /api/plugin/{cred}/v1/todos/{h}`

`read:todos` / `write:todos`. The same shapes as the panel's own routes, by
handle.

### `PATCH /api/plugin/{cred}/v1/sessions/{h}/state`

`write:state`. `{"state": "working" | "waiting" | "done"}`, recorded as a
manual mark like the sidebar's.

### `GET /api/plugin/{cred}/v1/sessions/{h}/screen`

`read:terminal`. `{"text"}`: the pane's visible screen, as text.

### `GET /api/plugin/{cred}/v1/x/*`
### `POST /api/plugin/{cred}/v1/x/*`
### `PUT /api/plugin/{cred}/v1/x/*`
### `PATCH /api/plugin/{cred}/v1/x/*`
### `DELETE /api/plugin/{cred}/v1/x/*`

The plugin's own routes, declared in `server.routes` and run by its
`server.js` (`docs/plugins.md` §5, rung 2): `GET /digest` in the manifest is
`GET …/v1/x/digest` here. Open to every credential of that plugin; what the
handler does is under the capabilities the plugin was granted. The body is
JSON of at most 64 KiB; the answer is `{"result"}`; four handlers run at a
time per plugin and a fifth waits up to the 500 ms budget. `404` for a
route the manifest does not declare or a function `server.js` does not
define.

### `GET /api/ext/{pluginID}/*`
### `POST /api/ext/{pluginID}/*`
### `PUT /api/ext/{pluginID}/*`
### `PATCH /api/ext/{pluginID}/*`
### `DELETE /api/ext/{pluginID}/*`

The same routes for the owner, under the session like every settings route:
the panel's UI, a `curl` with an API token, another of the owner's scripts.
`req.caller` is `"owner"` here and `"frame"` above. `409` for a plugin that
is not enabled.

### `POST /api/plugin-hook/{pluginID}/{path}`

A plugin's inbound route, when its manifest declares one: the one door the
internet reaches. Open at the panel and verified here before any of the
plugin's code runs, against the secret the owner stored under the declared
name, as `Authorization: Bearer <secret>` or `X-Signature-256: sha256=<hex
HMAC of the body>` (GitHub's shape). Sixty calls a minute per plugin; a
failed check is `401` and audited `plugin.inbound_rejected`; `404` for a
plugin with no such route. The handler is `onInbound(req, ctx)`.

### `GET /api/settings/plugins/{pluginID}/server/log`

The plugin's server log: the last 200 lines (`ctx.log` as `info`, failures
as `error`), and how many events were `dropped` because the plugin could
not keep up.

### `GET /api/settings/plugins/{pluginID}/sources`

Each source the manifest declares: its host, whether `net:<host>` is
granted, and the last fetch's `ok`, `fetchedAt`, `status` and `error`. Never
a secret value.

### `POST /api/plugin/{cred}/v1/sessions/{h}/restart`
### `DELETE /api/plugin/{cred}/v1/sessions/{h}`

`sessions:control`. The panel's own restart and kill handlers, by handle,
audited as the plugin.

### `POST /api/plugin/{cred}/v1/sessions`

`sessions:create`, in red on the install screen. `{"project": h, "title",
"command": [...]}` starts a program in that project through the panel's own
create handler; `201` with the new session as the view shows it.

### `POST /api/plugin/{cred}/v1/sessions/{h}/input`

`sessions:input`, in red on the install screen. `{"text", "submit"}` pastes
into the pane and presses Enter when asked -- the two tmux calls the chat
bridge makes. Every use is audited `plugin.input` with the byte count.

### `GET /api/plugin-http/{pluginID}`
### `GET /api/plugin-http/{pluginID}/*`
### `HEAD /api/plugin-http/{pluginID}`
### `HEAD /api/plugin-http/{pluginID}/*`
### `POST /api/plugin-http/{pluginID}`
### `POST /api/plugin-http/{pluginID}/*`
### `PUT /api/plugin-http/{pluginID}`
### `PUT /api/plugin-http/{pluginID}/*`
### `PATCH /api/plugin-http/{pluginID}`
### `PATCH /api/plugin-http/{pluginID}/*`
### `DELETE /api/plugin-http/{pluginID}`
### `DELETE /api/plugin-http/{pluginID}/*`
### `OPTIONS /api/plugin-http/{pluginID}`
### `OPTIONS /api/plugin-http/{pluginID}/*`

A process on the panel's port (`docs/plugins.md` §5, rung 3): those seven
methods, proxied to the unix socket the plugin's process listens on. Open at the
router so a cross-origin preflight can be answered, and then one of three
credentials is required, as `process.http.auth` declares -- `owner` (the
session or an API token), `token` (a plugin access token minted on the
card) or `hmac` (the plugin's declared secret, bearer or `X-Signature-256`
as the inbound door) -- and there is no anonymous mode. Across origins only
an origin on the owner's list is answered, exact match, and only a Bearer
counts: the cookie is never a credential across origins. The cookie and the
Authorization header never reach the process; it gets `X-Vibepanel-Caller`
(`owner:<user>`, `token:<name>`, `hmac`) and `X-Vibepanel-Proxy`, a
per-start secret it checks, so a request that did not come through the
panel is one it refuses. The response loses `Set-Cookie` and any policy
headers, gains `nosniff`, and anything but JSON, an event stream, text, a
raster image, audio, video or a byte stream is served under
`Content-Security-Policy: sandbox` as an attachment. Rate limits: 600 a
minute per plugin, 120 per caller, 32 in flight, 8 open streams; bodies up
to `maxBody`, 16 MiB at most; a stream ends after `idleTimeout` of silence.
404 for a plugin with no door; 503 while its process is not running.

### `GET /api/settings/plugins/{pluginID}/tokens`
### `POST /api/settings/plugins/{pluginID}/tokens`
### `DELETE /api/settings/plugins/{pluginID}/tokens/{tokenID}`

The owner's plugin access tokens for one plugin's door. `POST {name}`
mints one and answers `{token, row, mount}`; the token is shown once and
the row keeps its hash, name, creation, last use and revocation. A token
reaches `/api/plugin-http/{pluginID}/` and nothing else on the panel.
Audited `plugin.token_created` and `plugin.token_revoked`.

### `GET /api/settings/plugins/{pluginID}/origins`
### `PUT /api/settings/plugins/{pluginID}/origins`

The owner's list of origins that may call the plugin's door across
origins: `{origins: ["https://host[:port]", …]}`, exact, at most 20. A
loopback entry (`127.0.0.1`, `localhost`, `[::1]`) may name port `0` for
any port, for a WebView inside an app that serves its page from whatever
port was free; port 0 anywhere else is refused. The plugin's manifest
cannot declare these; that right is the owner's. Audited
`plugin.origins_changed`.

### `GET /api/settings/plugins/{pluginID}/downloads`
### `POST /api/settings/plugins/{pluginID}/downloads/{name}`
### `DELETE /api/settings/plugins/{pluginID}/downloads/{name}`

The plugin's declared downloads (`docs/plugins.md` §5): one row per
declaration with its label, size, host, hash, whether it is on disk and
verified, and a running job's state and bytes. `POST` starts one (202; 200
when it is already there; 409 while it runs): the panel fetches the URL
through the guard with up to five redirects, each hop checked, streams it
to a temporary file with the digest computed on the way, refuses anything
but the manifest's sha256, unpacks it with every entry kept under
`<data>/plugins/{id}/assets/{name}/` and no links, and only then renames it
into place. A required download starts at enable and the process waits
for it (`waitingFor` on the process status); an optional one waits for the
button. `DELETE` cancels a running job and removes the directory. Audited
`plugin.download`, `plugin.download_ready`, `plugin.download_failed`,
`plugin.download_removed`.

### `GET /api/settings/plugins/{pluginID}/process`
### `POST /api/settings/plugins/{pluginID}/process/restart`

A plugin's supervised process: whether it is `running`, its `pid`, `since`,
`restarts`, whether the supervisor `stopped` it and `stopWhy`, the
`lastExit`, the last 64 KiB of `output`, the `command` and whether its first
word is `onPath`. Restart ends it and brings it straight back, clearing a
stop; audited `plugin.process_restarted`. The supervisor restarts a failing
process with backoff from a second to a minute and stops it after ten
failures in ten minutes, audited `plugin.crashed`.

### `GET /api/settings/plugin-unsandboxed`
### `PUT /api/settings/plugin-unsandboxed`

The panel-wide switch for rung-4 modules (`docs/plugins.md` §7): `{"enabled":
bool}`, off by default. Nothing under `/plugin-code/` is served while it is
off. Audited `plugins.unsandboxed`.

### `GET /api/settings/plugin-templates`

The templates `New plugin` offers: `[{id, rungs}]`, lowest rung first.

### `POST /api/settings/plugin-new`

`{name, template, path?}`. Scaffolds a plugin from the template into `path`
(an empty or missing directory; the default is
`<data dir>/plugins/dev/plugin-<slug>`), with `AGENTS.md`, `CLAUDE.md`,
`README.md`, the SDK and its types, makes it a git repository, stores the
directory as a version, turns **dev mode** on, and finds or makes the
project at that directory, called `plugin-<slug>`. 201 with
`{plugin, projectId, dir}`; 409 when a plugin of that id exists; 400 for a
non-empty directory or an unknown template. Audited `plugin.created`. The
plugins page hands `projectId` to the panel, which opens the launch picker
with the first line typed. Not under `/settings/plugins/`: every word there
is a valid plugin id.

### `GET /api/settings/plugin-modules`

The modules the panel's page loads: `[{plugin, url, name, tested, within}]`
-- empty while the switch is off, so a page that never asks about the switch
loads nothing. `within` is whether this panel is inside the range the
module says it was tested on. The files themselves are at
`/plugin-code/{pluginID}/<file>`, outside the API, under the session and
the switch, from the installed version only and never from a draft.

### `GET /api/plugin/{cred}/v1/resources`
### `GET /api/plugin/{cred}/v1/usage`
### `GET /api/plugin/{cred}/v1/projects/{h}/git`

`read:resources`, `read:usage`, `read:git`. The machine reading without its
disk path; each session's process tree by handle; a repository's counts and
branch, never a path, a subject or a sha.

## Authentication

### `POST /api/auth/setup`
### `POST /api/auth/login`
### `POST /api/auth/logout`
### `GET /api/auth/state`
### `POST /api/auth/password`
### `GET /api/auth/passkeys`
### `DELETE /api/auth/passkeys/{credID}`
### `POST /api/auth/passkey/register/begin`
### `POST /api/auth/passkey/register/finish`
### `POST /api/auth/passkey/login/begin`
### `POST /api/auth/passkey/login/finish`

Browser flows. A program wanting in should use a token instead of any of these.

`GET /api/auth/state` is open and answers `{"configured", "authenticated",
"username", "passkeysUsable", "passkeyReason"}`. It returns `503` rather than
"not signed in" when the database cannot be read, because a client that treats
those as the same thing signs the user out during a storage fault, into a login
form that reads the same database.

## Hooks

### `POST /api/hook/state`

What the state reporter posts. Authenticated by the panel's own hook token,
which is injected into each session's environment as `VIBEPANEL_TOKEN` — not by
an API token, and not by a session.

```json
{"sessionId": "…", "state": "waiting", "source": ""}
```

`state` is one of `waiting`, `working`, `done`. `source` is optional: `codex`
for Codex's hooks, `codex-notify` for Codex's older `notify` line, empty for
everything else. A `codex-notify` report is released when the session's screen
moves on or somebody sends it a line, because that line never reports the next
turn starting. Any other state or source is refused, and a refused token is
audited as `hook.rejected`.

## The WebSocket

### `GET /ws`

One connection carries everything: terminal bytes both ways, resize, paste,
state broadcasts, and panel notifications.

- **Binary frames** are terminal traffic: `[1 byte type][4 bytes ref][payload]`,
  big-endian. Type `0` is live output, `1` is replayed scrollback.
- **Text frames** are JSON control messages with a `t` discriminator.

From the client: `subscribe`, `unsubscribe`, `resize`, `takeControl`,
`visibility`, `paste`, `ping`. From the server: `subscribed`, `size`, `title`, `clipboard`, `exit`,
`dropped`, `error`, `pong`, `state`, `panel`.

The handshake takes the same credential as everything else. `Origin` must match
`Host`, which is what stops another page opening this socket with your cookies
attached.

## Attaching a harness

The supported way to have a program manage every session is three things you
already have, and it is written down here because they were three unrelated
features until somebody asked for a plugin system.

1. **An API token** — Settings → API tokens — as `Authorization: Bearer …`.
   Everything the panel's own frontend does is available with it.
2. **`GET /ws`**, with the same credential, for the push. A `state` message
   carries the whole panel within 60 ms of anything changing: a session
   becoming *waiting*, a process exiting, a title moving. That is a coalesce
   window, not a poll interval, so there is nothing to tune and nothing to
   miss between polls.
3. **A webhook**, if the harness would rather be woken than stay connected.
   `PUT /api/settings/webhooks` points a state transition at any URL, method,
   headers and body of yours. It is fire-and-forget by design — it runs in a
   goroutine the poller never waits for — so a harness that wants to *act*
   holds a token from (1) and calls back.

That composition is still the supported way to attach a harness, and it is
the shape a *process* plugin takes: [docs/plugins.md](plugins.md) is the
design for plugins — themes, sandboxed panels, `server.js` services,
supervised processes — none of which is built yet. A plugin holds a grant or
a plugin token on its own prefix rather than an API token, and the one thing
that document keeps from the earlier argument is that nothing a plugin does
may wait on the poller: there is no veto.

## What is not here

There is no way to attach to a session's terminal over plain HTTP: that is the
WebSocket's job, and a polling shim would be a worse version of it. There is no
API for the setup token; it is printed to the panel's own log on first run and
consumed once.
