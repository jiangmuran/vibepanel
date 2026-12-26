# Folders from the browser's machine

Issue #73. The person is at a laptop with a folder on it: a design export, a
dataset, the repository they have not pushed. The sessions are on the
server. A folder mounted from the laptop appears in the project at
`.client/<name>`, and the sessions read it, or read and write it, as an
ordinary directory, for as long as a tab of that browser is open.

## The shape

```
laptop folder ── tab (File System Access) ── /ws/mount/{id} ── panel (broker)
                                                                   │ unix socket, per-mount secret
   session ── <project>/.client/<name> ── FUSE ── vibepanel mountd ┘
```

- **The tab** answers every operation from the folder the person picked
  (`web/src/components/mounts/serve.ts`). The handle is kept in
  IndexedDB, so a reload or a new tab of the same browser serves it again
  without asking; one tab serves at a time, decided by a Web Lock named
  for the mount, so closing that tab hands the folder to the next with
  nothing on the server choosing.
- **The panel** relays: it holds each mount in memory
  (`internal/mount/broker.go`), checks and counts each operation, and
  keeps the list in one settings row so a restart puts them back.
- **mountd** (`vibepanel mountd`) is the FUSE filesystem
  (`internal/mount/fuse_linux.go`, go-fuse, pure Go). The panel starts it
  through `tmux run-shell -b`, never as its own child: it has to be in the
  sessions' mount namespace -- under a fleet instance the tmux server runs
  outside the panel's sandbox -- and it has to outlive a panel restart,
  during which every operation is EIO and the mount stays where it is.
  It connects to the panel only once the kernel has the mount, so a
  mountd that never connects is a mount that failed, and the panel ends
  it after fifteen seconds with `mount-failed` and the reason in
  `<data>/mounts/<id>.log`.

Where FUSE is not available (no `/dev/fuse`, no `fusermount3`, a browser
without Web Locks), the folder is **copied** instead: the tab walks it
(no `node_modules`, no `.git`, 20,000 files, 1 GiB, 64 MiB a file) and
uploads it into `.client/<name>`. The dialog says which before anything
is picked. A copy does not follow the laptop and changes do not go back
by themselves: the changes view lists what the sessions changed, added
and removed, and **Bring back** writes one to the laptop.

## States

A live folder is live only with both a tab and a mountd. Each state has a
shape as well as a word (red line 4):

| state | shape | means | a read in the folder |
|---|---|---|---|
| connecting | hollow circle | made; waiting for a tab and the mount | EIO |
| live | check | a tab of this browser serves it | the laptop's file |
| live elsewhere | dot | another browser of the owner serves it | the laptop's file |
| stalled | triangle | no tab, or mountd gone | **EIO at once** |
| needs permission | triangle | the browser wants a click before it reads the folder again | EIO |
| ended | -- | unmounted | not there |

Stalled is EIO and never ENOENT: an agent told a file is gone writes a new
one; told the disk failed, it stops. A folder stalled for five minutes
ends. Closing a file that was only read never fails, whatever the state: a
read-only `close()` that answered EIO during a restart crashed node
outright.

## Who can read it

The mount is the signed-in browser that made it. Only that browser
session's cookie opens `/ws/mount/{id}` -- not an API token, not a seat,
not a share link, not a plugin's credential, not another browser of the
same owner -- and signing that browser out ends the mount
(`TestOnlyTheBrowserThatMountedServesIt`, `TestSigningOutEndsTheMount`).

On the server, anything running as the panel's Unix user can read it:
every session of every project, a plugin's process, a guest given
co-drive. The dialog says so in those words. It is mounted without
`allow_other`, so root and the other fleet instances cannot
(`TestTheMountOptions`).

## What a writable folder still refuses

Agents run as the same user as mountd and could speak to the panel's
socket themselves, so the tab -- the only thing that touches the
laptop's disk -- checks everything again, and its copy of the rules
(`protect.ts`) is the one that matters. `TestTheTwoProtectedListsAgree`
holds the two copies together.

- **Files the laptop runs by itself**: `.git/hooks/**`, `.git/config`
  (`core.fsmonitor`, `core.sshCommand`), `.gitmodules`, `.envrc`,
  `.vscode/tasks.json` and `settings.json`, at any depth. Writing one is
  EACCES, and so is making, moving or removing a `.git` or `.vscode`
  folder: a folder renamed to `.git` with `hooks/` inside is a hook nobody
  wrote. Refusals are listed on the changes view.
- **Size**: 64 MiB a file, 512 MiB written an hour, 2 GiB read an hour,
  400 operations a second, four folders a project.
- **Renaming a folder** is ENOTSUP where the browser cannot move
  directories (Chrome moves files).

## Undo

Before a session changes or removes a file on the laptop for the first
time, the tab copies the file into the browser's private storage (OPFS),
up to 256 MiB a folder. The changes view lists every change, newest
first, and **Undo** puts the file back as it was, removes a file a
session added, or moves a renamed one back. A change too large to keep
says *Cannot undo*. Unmounting clears the record and the copies.

## What agents are told

- The session brief (Claude Code's SessionStart, and the other agents'
  equivalents, `docs/agents.md`) names each folder, its path and its mode
  when there are any.
- `vibepanel me mounts` lists them with what each state means for a read;
  MCP has `list_mounts`. `/api/me/v1/mounts` is the route, and it says
  nothing about who mounted it or from where.

## In a fleet

The five questions from `docs/fleet.md`:

1. It writes into the project (`.client/`, `.git/info/exclude`) and the
   data directory (`mounts/`), nothing in the home.
2. It does not connect out.
3. It listens on `<data>/mounts/broker.sock`, in a 0700 directory, and a
   mountd says the per-mount secret before anything is read.
4. It adds no shared resource: a mount is one instance's.
5. It does not touch the grants file.

## What was decided against

- **Two-way sync of a copy.** A conflict between a laptop edit and a
  session's edit has no right answer the panel can choose. A copy is a
  copy, and bringing a change back is a click per file.
- **A mount the panel's own process makes.** The panel's mount namespace
  is not the sessions' under a fleet instance, and a panel restart would
  unmount every folder.
- **Backups on the server.** The point of undo is the laptop's file; a
  copy of it on the server is one more place it is readable from.
