# Several panels on one machine

`vibepanel host` runs several panels on one machine, each in an environment of
its own, and lets the machine's owner say, one resource at a time, what is
shared between them: AI accounts, the way out to the internet, directories,
individual files in the home directory, memory and CPU. `vibepanel fleet`
does the same across many machines over SSH; [fleet-vm.md](fleet-vm.md) is the
guide for that.

It is optional. A machine where `vibepanel host` was never run is exactly what
it was before: nothing here starts, listens or writes anything, and a panel
installed the ordinary way neither knows nor cares that this exists.

## When to use it

- **A team on one big machine.** Each person gets their own panel, sessions,
  login and agent configuration; the team shares a monorepo checkout, a skills
  directory and one API key the members never see.
- **One person, several identities.** A work instance and a personal one, each
  with its own Claude login and history, sharing a `.gitconfig`.
- **Agents you trust less.** An instance with no internet, or with a short
  allow-list, that can still reach its AI account.
- **The building block of a hosted service.** One instance per customer, made
  unattended, with its usage counted per instance. What this does and does not
  give you for strangers is under [Hosting it for others](#hosting-it-for-others).

## Five minutes

At a terminal, one command asks the rest:

```sh
curl -fsSL https://raw.githubusercontent.com/jiangmuran/vibepanel/main/install.sh | sh -s -- --yes --system --no-enable
sudo vibepanel host setup
```

`host setup` offers to install what is missing, then asks, one question at a
time: a domain or none, AI accounts to share (the key is typed with the echo
off and kept in `/etc/vibepanel/secrets`), directories to share, which of your
own `.gitconfig`, `CLAUDE.md`, skills and the like the panels may share, and
who gets a panel — its preset, sign-in name, internet access and memory cap.
Every answer is checked as it is typed, against the same rules as the files.
It shows everything it is about to do and writes nothing until you say yes;
then it ends with each panel's address, sign-in name and first password. Run
it again later to add more. It only adds: changing or taking something away is
an edit to the files below and `host plan`.

The same by hand, which is also what scripts and cloud-init do:

```sh
# 1. the binary, without starting a panel for root
curl -fsSL https://raw.githubusercontent.com/jiangmuran/vibepanel/main/install.sh | sh -s -- --yes --system --no-enable
apt install acl nftables          # or dnf / pacman / zypper; `vibepanel host doctor` says what is missing

# 2. this machine: directories, units, the host daemon, and a commented host.toml
sudo vibepanel host init --domain panel.example.com

# 3. say what there is to share (see "The host" below), put the files [home]
#    names where it says, then make instances
sudo $EDITOR /etc/vibepanel/host.toml
sudo install -D -m 0640 ~/.gitconfig /etc/vibepanel/home/.gitconfig
sudo vibepanel host add alice --preset team --login alice
sudo vibepanel host add bob   --preset team --login bob --memory 8G
sudo vibepanel host add guest --login guest --egress none

# 4. publish them, if host.toml has a domain
sudo vibepanel host ingress --format caddy > /etc/caddy/vibepanel.caddy   # `import vibepanel.caddy` in the Caddyfile
sudo cat /etc/vibepanel/instances/alice.password    # alice signs in at https://alice.panel.example.com
```

`sudo vibepanel host list` shows every instance with its state, its sessions,
how many are waiting for somebody, and the loopback port its panel listens on
(the first is 19100). `host show <name>` gives one instance's port, login and
where its first password is.

When a step fails, `add` and `apply` say which and why, and do everything
else. Fix what was said and run `sudo vibepanel host apply` again: it picks
up where it stopped, and does nothing it has already done.

## The model

**An instance is a Unix user.** `alice` runs as `vp-alice`, with her home at
`/var/lib/vibepanel/instances/alice` (0700), an ordinary panel under
`vibepanel@alice.service`, her own tmux server, her own sessions scope and her
own `~/.claude`, `~/.codex` and the rest. Everything the panel already does to
an agent's configuration — hooks, Claude accounts, tune — works unchanged,
because nothing there is shared with anybody.

The alternative was one user with several data directories, and it fails on
the first agent: two panels merging their hooks into one `~/.claude/settings.json`
undo each other, and a hook fired in one panel's session reports to whichever
wrote last. Making the instance the user made that whole class of collision
impossible rather than something to coordinate.

**Every resource uses one vocabulary.**

| mode | means | for |
|---|---|---|
| `private` | the instance does not see it. **The default, for everything.** | all |
| `use` | requests go through the host's key proxy; the key never reaches the instance | AI accounts |
| `read` | can see it, cannot change it; follows the host's changes | volumes, home files |
| `write` | can change it; everyone who shares it sees the change | volumes |
| `seed` | a copy made once, when the instance first gets it; its own afterwards | home files |

Sharing is a list. A resource the host adds tomorrow is private to every
instance until a profile or a preset says otherwise, which is the lesson the
Claude accounts feature paid for ([design.md](design.md), "Claude accounts share
everything but the login").

**The operating system enforces it; the panel only shows it.** Directories and
files are POSIX ACLs. The network is an nftables table matched on the
instance's uid. AI accounts are a proxy that holds the keys. The panel reads a
grants file the host writes and draws it on *Settings → This panel → From this
machine*; there is no code path in the panel that could widen anything, and a
panel that ignored the file would have sessions that fail, not sessions that
reach more.

**One declaration per instance, and `apply` converges on it.** Every change is
checked against the machine as it is, so `apply` twice does nothing the second
time. That is what makes it safe from cron, from cloud-init and from
`vibepanel fleet push` across fifty machines.

## The host: `/etc/vibepanel/host.toml`

What this machine has to give. Instances refer to everything by name, never by
path, so a profile can move between machines whose volumes live in different
places. A misspelt key is refused, not ignored: `egres = "none"` that parses
and does nothing would leave an instance on the internet while its operator
believes otherwise.

```toml
domain = "panel.example.com"      # instances at <name>.panel.example.com; leave out to publish none

[volumes.monorepo]
path = "/srv/vibepanel/volumes/monorepo"
team = "write"                    # what the team preset gives (default read)

[volumes.datasets]
path = "/srv/data"

[accounts.anthropic-team]
kind = "anthropic"                # or "openai", and anything that speaks its protocol
key_file = "/etc/vibepanel/secrets/anthropic-team.key"
# base_url = "https://relay.example.com"   # https anywhere, http on loopback only
# team = "private"                # what the team preset gives (default use)

[home]                            # files under /etc/vibepanel/home that may be shared
".gitconfig" = "read"
".claude/CLAUDE.md" = "read"
".claude/skills" = "read"
".ssh/config" = "seed"

[exits.hk]                        # a route out that is not this machine's address
mark = 256
table = 100

# listen_base = 19100             # first instance port (loopback)
# broker_port = 19090             # the key proxy (loopback)
# proxy_port = 19091              # the egress proxy (loopback)
# instances_root = "/var/lib/vibepanel/instances"
# home_base = "/etc/vibepanel/home"
```

**Where paths may be.** Root changes every path in this file by path — makes
it, closes it to other users, sets ACLs on it, chowns a key — so none of them
may be inside another (a volume in a volume, `home_base` or a key file in a
volume, any of them in the state directory), and none may be under `/tmp`,
`/var/tmp`, `/dev/shm`, `/run/user` or `/run/lock`, where anybody can make the
path first. Both are refused when `host.toml` is read. `apply` also checks,
before each change, that every directory above the path is writable by root
alone (a volume in a person's home may have that person's directories above
it, and nobody else's), and says `x` in the plan rather than following a link
somebody put there: `home_base` inside a volume one instance could write was
another instance's home given to it by the next apply. A key file or a shared
path that is itself a link is refused for the same reason.

## An instance: `/etc/vibepanel/instances/<name>.toml`

```toml
preset = "team"                   # isolated (default) | team | personal
login = "alice"                   # made on the first apply; password beside this file, root only
memory = "8G"                     # the sessions' cap, not the panel's
cpu = "400%"                      # four CPUs

[accounts]
anthropic-team = "use"
[volumes]
monorepo = "write"
datasets = "private"              # a line overrides the preset
[home]
".gitconfig" = "read"

[network]
egress = "allow-list"             # all (default) | none | allow-list | via:<exit>
allow = ["github.com", "*.githubusercontent.com", "registry.npmjs.org", "10.0.0.0/8"]
ingress = "subdomain"             # subdomain (default when the host has a domain) | none
```

**Presets** are where a profile starts; every line in it overrides one resource:

| | accounts | volumes | home files |
|---|---|---|---|
| `isolated` | private | private | private |
| `team` | each account's `team` | each volume's `team` | each file's mode in `[home]` |
| `personal` | all `use` | all `write` | each file's mode in `[home]` |

The network has no preset: it is `all` unless the profile says otherwise.

## AI accounts

The host holds the key. An instance that may `use` an account gets, in every
session's environment:

```
ANTHROPIC_BASE_URL=http://127.0.0.1:19090/a/anthropic-team
ANTHROPIC_AUTH_TOKEN=vpf_…        # the instance's own token, not the key
```

(`OPENAI_BASE_URL` and `OPENAI_API_KEY` for an `openai` account.) The key proxy
reads the token from the header the client sends, checks that this instance
may use this account, replaces the token with the key and forwards, streaming.
Everything follows from that one substitution:

- No instance can take the key away with it: it is not in any file, process or
  environment the instance can read.
- Cutting one instance off is one line and an `apply`; nobody else's key changes.
- `sudo vibepanel host usage` counts each instance's requests, errors and tokens
  per account, read out of the responses as they pass.
- An instance that was not given an account gets `403` with a sentence its
  agent prints, the same answer whether the account exists or not. A token
  that is no instance's — a typo, a removed instance, the key itself — gets
  `401`; an account whose key file cannot be read gets `503`.
- `apply` makes every key file `0640 root:vibepanel-host`, whatever mode it
  was written with, and gives the `vibepanel-host` group traverse (an ACL
  entry, `--x`, nothing listable) on each directory above it that others
  cannot pass — `setup` makes `/etc/vibepanel/secrets` `0700`, and the key in
  it was unreachable while everything said it was fine. It then checks as the
  key proxy's own user that the file opens, and fails saying so if it does
  not; `host doctor` asks the same way. The key proxy reads a key it could not
  read at its last load again at the next request (at most every two seconds),
  never through a link, and counts each `503` in `host usage`.

Of the accounts an instance may use, the first of each protocol, by name,
becomes the default. To use
another, make a launch profile in that instance with
`ANTHROPIC_BASE_URL=http://127.0.0.1:19090/a/<account>`: the host's variables
are the bottom layer of a session's environment, and a launch profile overrides
them, so a person can also point one project at their own key.

**Subscription logins are not shared.** A Claude or ChatGPT subscription is a
login for a person, and sharing it across people is both a terms-of-service
question and a way for each of them to read the others' conversations. Each
instance signs in for itself, inside its own panel, with the Claude accounts
feature as usual.

## The network

| `egress` | what the instance can reach | how |
|---|---|---|
| `all` | anything | no rule |
| `none` | nothing; its AI accounts still work | nftables rejects every packet of its uid that is not on loopback, in both directions |
| `allow-list` | only the listed names, through the host's proxy | the same rule, plus `HTTPS_PROXY` in every session pointing at the egress proxy (another user), which decides by name |
| `via:<exit>` | anything, through another route | nftables marks its packets; `ip rule` sends the mark to the exit's table |

The rule matches the **socket's uid**, so it covers the panel, the tmux server,
every agent and every child of every agent, including one that double-forks
out of tmux, and it survives restarts that a cgroup path would not.

**Allow-list entries:** `github.com` (that name, ports 80 and 443),
`*.npmjs.org` (subdomains, not the name itself), `api.example.com:8443`,
`203.0.113.7`, `10.0.0.0/8`. An address or a prefix allows every port on it;
a name allows 80 and 443 unless it says otherwise. An allow-list with nothing
on it is refused: say `egress = "none"`. A name says which host may be asked for; whatever
it resolves to must still be a public address unless a prefix entry covers it.
So `git.internal` plus `10.0.0.0/8` reaches an internal git server, and
`git.internal` alone is refused once it resolves to 10.x — the DNS-rebinding
case, where a listed name is pointed at the metadata service. The address the
proxy checks is the address it dials. `sudo vibepanel host usage` lists what
each instance was refused, so tuning a list is reading a list.

**Share-page sources do not work under `allow-list`.** A share page's sources
(`internal/httpapi/pagesources.go`) dial the address they checked themselves,
never through a proxy, which is what red line 8 asks of them; under
`allow-list` that dial is refused by the firewall and the source reports it as
unreachable. Its owner's other outbound requests that honour `HTTPS_PROXY` —
the update check — go through the egress proxy.

**Both directions.** `none` and `allow-list` were once matched on the
connections the instance opened. A listener it opened on `0.0.0.0` answered
whoever connected, and an answer carries data out as well as a request does.
Every packet of the uid that is not on loopback is refused now, whichever side
opened the connection.

**Cloud metadata, for every instance.** Whatever its egress, `all` included, no
instance's user reaches 169.254.0.0/16, `fe80::/10`, `fd00:ec2::254` (AWS over
IPv6) or 100.100.100.200 (Alibaba Cloud). A VM's metadata service answers
anything on the machine without a credential — the machine's role credentials,
its user-data — and `all` means the internet, not the host's cloud account.

**What loopback means.** Loopback is open to every instance: its own panel, its
hooks and both proxies live there. A service the host runs on `127.0.0.1`
without authentication is reachable from every instance; bind such things to a
Unix socket. Two exceptions:

- **Other instances' panels.** An instance reaches its own panel's port and no
  other port in `listen_base`..`listen_base+999`. Every instance's sessions
  connect from 127.0.0.1, which a published panel trusts for
  `X-Forwarded-For` (its reverse proxy is there too), so from another
  instance's port a session could claim any address to that panel's login
  throttle, `--allow-from` and audit log. The reverse proxy runs as another
  user and reaches all of them.
- **A resolver**, under `none` and `allow-list`: ports 53 and 853 on loopback
  are refused, because a name looked up is a question sent to whoever answers
  for that domain, and a tunnel can be built from questions. An allow-list
  instance does not need one (the proxy resolves for it). A resolver reached
  over a Unix socket is no packet on the uid — systemd-resolved's varlink
  socket (glibc's `nss-resolve`), its D-Bus interface, nscd — so those are
  masked: the panel's unit gets a drop-in with `InaccessiblePaths=` for
  `/run/systemd/resolve`, `/run/dbus` and `/run/nscd`, and `service prepare`
  mounts an empty directory over each where the sessions run. Both, because a
  session can reach any directory through `/proc/<pid>/root` of a process of
  its own user, and the panel is one. A tmux server already running when the
  egress was restricted keeps the resolver until it ends; `host doctor` says
  which.

**Changing egress cuts what was already open.** Every packet of a connection
an instance opened is matched, not only the first, so an ssh session started
under `all` ends when the instance becomes `none`.

**Exits.** You make the route; the fleet marks the packets and adds the `ip
rule` that sends the mark to the exit's table. A WireGuard interface with
`Table = 100` in its config and `mark = 256, table = 100` under `[exits.hk]` is
the whole setup.

**Ingress.** Each instance listens on loopback only. With a domain in
host.toml, `sudo vibepanel host ingress --format caddy` (or `nginx`) writes a
reverse-proxy config with one name per instance — `alice.panel.example.com` —
never a path prefix: passkeys, cookies and the share pages' sandbox all assume
the panel is at the root of its origin. A wildcard DNS record and a wildcard
certificate are what one name per instance wants. `ingress = "none"` leaves an
instance out of that file; it is then reached by an SSH tunnel to its port.

## Volumes

A volume is a directory with one ACL entry per instance that may see it,
recursive, with a default entry on every directory, so that a file one instance
creates is readable (or writable) by every other that shares the volume,
whatever its umask. A file a tool creates with mode 0600 on purpose — an ssh
key, a credentials file — stays its author's: the default entries give the
others what the creation mode allows, and apply never widens that. The
volume's top is closed to everybody else (`o-rwx`), whatever mode it was made
with. Each instance that may see it has a link at `~/volumes/<name>`.

A volume cannot be the system's (`/etc`, `/usr`, `/run` and the like, or
anything under them), a whole top-level directory such as `/home` or `/srv`,
or anything under the instances' homes or `home_base`: apply closes the top to
other users and walks all of it as root, and `/etc` closed to every service
that is not root is a machine that no longer boots properly. Share a directory
inside them.

A volume owned by a person rather than root — a checkout in your home,
shared with the team's panels — gets an entry for its owner too, default
entries included, so its owner can still change what the panels make in it.
Without that, a file an instance created there was the instance's and its
sharers', and the directory's own owner was refused. A volume owned by an
instance's user never gets one: that would give the instance the whole volume.

Root walks the volume to set those entries, and a writer of the volume could
try to swap a directory for a link to `/etc` mid-walk. The walk opens every
level relative to the one above without following links and changes the
entry through what it opened, so a swapped name changes what is opened next,
never what is changed.

Taking a volume out of `host.toml` altogether takes it back from every
instance at the next apply, link included: apply remembers what it shared.

**Sharing for writing is sharing trust.** Code put in a volume runs as whoever
uses it: a Makefile, a `package.json` script, and a repository's own
`.git/config`, which can name a program (`core.fsmonitor`, a hook) that runs as
whoever runs git there. That is true of any shared directory, and the settings
page says so in its sentence for every volume. Share for writing only between
instances that trust each other; share for reading where the readers trust the
writers.

Git refuses to work in a repository another user owns. Every session gets the
volume's paths as `safe.directory` through `GIT_CONFIG_*`, which reaches every
git in that session without touching anybody's `.gitconfig`. For a repository
below the volume's top this needs git 2.46 or newer; older git trusts the top
only, which is where a monorepo volume keeps its repository. `host doctor` says
which one you have.

For several people in one repository, a working tree each is the shape that
does not collide: `git worktree add ~/work/feature` from the shared checkout
gives each instance its own files over one object store.

## Home files

Files under `/etc/vibepanel/home` that `[home]` names may be shared into
instances' homes:

- `read` — a link to the host's file, read-only, following the host's edits.
  The host's file is readable by the instances it is shared with and nobody
  else.
- `seed` — a copy, made once, owned by the instance. The host changing its
  file later changes nothing in an instance that already has one, and an
  instance's own file at that path is never overwritten.
- `private` — not there.

Two things can never be shared by link, and the host refuses them before
anything is written:

- **files the panel and the agents write** — `.claude`, `.claude/settings.json`,
  `.claude.json`, `.codex/hooks.json`, `.kimi-code/config.toml`, the zcode and
  opencode configuration, the panel's own data. A link there is either an agent
  that cannot write its settings or every instance's hooks in one file. Share a
  file inside them instead: `.claude/CLAUDE.md`, `.claude/skills`.
- **keys** — `.ssh`, `id_*`, `*.key`, `*.pem`, `.gnupg`. A key can be seeded (a
  copy, said as such); forwarding an ssh-agent is the better answer.

Links and copies are made by the instance's own user, through
`vibepanel host link|seed`, never by root: root creating a path inside a
directory somebody else controls is the textbook way for that somebody to point
root at `/etc`.

## Limits

`memory` and `cpu` cap the instance's **sessions**, on their scope
(`vibepanel-sessions-<uid>.scope`) through a drop-in, so the cap holds for a
scope that does not exist yet and survives a reboot. Never on the panel's own
unit: red line 9, the panel must stay up exactly when its sessions have run out
of room. Inside the cap the panel's own budget and the memory question work as
they do on any machine.

## Running it

| | |
|---|---|
| `host setup` | the questions above; adds to the files below and applies them |
| `host add <name> [--preset p] [--login u] [--memory 8G] [--cpu 400%] [--egress e] [--allow a,b]` | write a profile and apply it |
| `host plan [name…]` | what `apply` would change. `!` marks a change that takes away something already seen — a volume made private after it was read cannot be unread. |
| `host apply [name…]` | converge; every instance when none is named. Locked, so cron and a person cannot interleave. |
| `host list` | name, preset, state, sessions, waiting, memory now (the sessions' scope's current use; under a megabyte is `<1M`, which an idle shell is, since a page is charged to whichever cgroup touched it first), egress, address |
| `host show <name>` | what an instance has, sentence by sentence, private lines included |
| `host restart [name…]` | one panel at a time, waiting for each to answer on its port; stops at the first that does not. Sessions keep running. |
| `host upgrade [--version tag \| --binary file] [--api-url u --base-url u]` | download (from a mirror only by flag: as root, `VIBEPANEL_API_URL` and `VIBEPANEL_BASE_URL` are not read, because `SHA256SUMS` comes from the same place and checks nothing against a mirror the environment chose), check against `SHA256SUMS`, run the new binary once, keep the old one as `vibepanel.old`, replace, have the new binary write the units (they are rendered from the binary, so a property a release adds reaches every instance now and not at some later apply), then restart the host daemon and every panel one at a time. A new binary that cannot write the units, or the first panel that does not come back, stops it and puts the old binary and its units back. An instance's own *Settings → Updates* does not upgrade: the binary is every instance's, and it says to use this. |
| `host rm <name> --yes [--purge]` | stop the panel, end its sessions, take its shares back, revoke its token, drop its firewall rule and its profile, environment and grants files. The user, home and password file stay unless `--purge`, so the same name declared again comes back with its work; the kept user is in the firewall with no network until then. |
| `host ingress --format caddy\|nginx` | a reverse-proxy config for the published instances |
| `host usage` | AI use per instance per account; what the egress proxy refused |
| `host doctor` | what this machine needs for each kind of sharing |
| `host receive [--dry-run]` | profiles as a tar on stdin, checked against the host before any is written |

Where things are:

| path | what | who can read it |
|---|---|---|
| `/etc/vibepanel/host.toml` | the host | everyone |
| `/etc/vibepanel/instances/<name>.toml` | the profile | everyone |
| `/etc/vibepanel/instances/<name>.env` | the panel's unit environment | root |
| `/etc/vibepanel/instances/<name>.grants.json` | the grants: sentences and session environment (holds the instance's token) | root, the instance |
| `/etc/vibepanel/instances/<name>.password` | the first account's password | root |
| `/var/lib/vibepanel-host/state.json` | ports and tokens | root, the host daemon |
| `/var/lib/vibepanel-host/usage/` | AI use, refusals | root, the host daemon |
| `/var/lib/vibepanel/instances/<name>/` | the instance's home, its panel's data under `.local/share/vibepanel` | the instance |

**Backups** are the instance homes and `/etc/vibepanel`. `state.json` matters
for ports behind a reverse proxy; tokens are re-issued by `apply` if it is lost.

**The firewall fails closed.** `vibepanel-firewall.service` loads the table
(and the exits' `ip rule`s) as root; every `vibepanel@<name>.service`
`Requires=` it, so a ruleset that will not load is instances that do not start
rather than instances that start open. It is `PartOf=` and
`ReloadPropagatedFrom=` `nftables.service`, whose configuration begins with
`flush ruleset` on most distributions: restarting nftables loads the fleet's
table again, and restarts the panels with it (sessions keep running). `apply`
loads it before it starts any panel, the first time as every time.

**The binary** the units start must be one only root can change: root-owned,
not group- or other-writable, under directories only root can change. `host`
commands refuse anything else and say to install it to
`/usr/local/bin/vibepanel`; every instance's `ExecStartPre` runs it as root.

**Restarts and upgrades** are as safe here as anywhere: the panel never owns a
session's process (red line 2), so restarting twenty panels is twenty short
blinks for whoever is looking and nothing at all for the agents.

## What isolates, and what does not

An instance is a Unix user on a shared kernel. That is the right boundary for
a team, for one person's several identities and for an agent you want kept off
the internet. It is **not** the boundary for strangers who can run arbitrary
code: a kernel bug, a misconfigured setuid binary or a readable `/proc` is
shared by every user on the machine. Specifically:

- Inside an instance, other instances' processes are not in `/proc`, for the
  panel and for every session. The panel's unit has `ProtectProc=invisible`;
  the tmux server is started before the panel, by the unit's root
  `ExecStartPre`, which systemd runs outside that setting, so `service prepare
  --hide-procs` starts it in a mount namespace of its own with `/proc` mounted
  `hidepid=invisible`. That matters because a session starts with its
  environment on a tmux client's command line for a moment, the instance's
  token among it. Two things it does not cover, both said by `host doctor`
  and in the unit's log: a tmux server already running when this arrived
  keeps the `/proc` it started with until it ends (restarting the panel does
  not end it, on purpose), and Linux before 5.8 has no `hidepid=invisible`,
  so there the server starts the ordinary way rather than not at all. A
  process an instance starts outside its panel (a cron job, an ssh login as
  `vp-alice`) sees the machine's ordinary `/proc`; mount it with
  `hidepid=invisible` to close that too.
- `/tmp` is shared (with the usual sticky-bit rules).
- An instance's sessions can resolve names through the machine's resolver
  sockets when its egress is `all` or `via:` (that is what `all` means); under
  `none` and `allow-list` they are masked, as above, except in a tmux server
  that was already running when the egress changed.
- Loopback services are reachable, as above.
- Root on the host sees everything, including every instance's sessions.
- `host rm --purge` deletes the user, and the next user made can be given the
  same uid. Files the removed instance left in a shared volume are then the
  new user's. Collect or delete them before purging.

## Hosting it for others

For instances that strangers sign up for, give each its own virtual machine
and run one instance in it (or one panel the ordinary way); use the fleet
commands to make and run all of them. [fleet-vm.md](fleet-vm.md) walks through
it with libvirt, Proxmox and cloud-init.

What a hosted service needs that this deliberately does not do, and where it
goes instead:

- **Sign-up, billing, quotas** — a control plane of your own that calls
  `vibepanel fleet` (or `vibepanel host` over SSH). The panel stays a
  single-account product; an authorisation model inside it that nobody
  enforces is worse than none ([design.md](design.md), "There is one account").
- **Abuse** — egress `none` or `allow-list` for every tenant, a memory and CPU
  cap, and per-instance AI usage from `host usage --json` for limits.
- **Single sign-on** — not provided. Each instance has its own login; your
  control plane hands out the generated password once, and the tenant adds a
  passkey.

## For whoever adds the next feature

A profile deleted by hand instead of with `host rm` leaves a running panel
that nothing describes. `apply` warns about it and closes its egress until it
is removed or declared again.

Every feature now runs inside an instance as well as on a machine of its own.
Before merging, answer these; AGENTS.md has the same list as a rule:

1. **Does it write outside the panel's data directory?** Into `~`, into an
   agent's configuration, into `/etc`? Then it writes into the instance's home
   and only there. If the path is one an instance might be given by link, it
   belongs in `panelWrites` (`internal/fleet/host.go`).
2. **Does it connect out?** Then under egress `allow-list` it goes through
   `HTTPS_PROXY` or does not happen, and its failure must say so rather than
   hang. Go's default transport honours the variable; a custom dialer does not.
3. **Does it listen?** Loopback is shared between instances: authenticate it.
4. **Does it need a new kind of shared resource?** Then it is a kind in
   `internal/fleet`, with modes from the one vocabulary, a sentence for every
   mode in both languages (`TestEveryModeHasWords`), an enforcement in the
   operating system rather than in the panel, and a test in `make fleet-check`
   that removes that enforcement and goes red.
5. **Does it change a field of the grants file?** Bump `GrantsVersion`.
