<div align="center">

<img src="docs/images/icon.png" width="64" height="64" alt="">

# vibepanel

A web console for running many coding-agent sessions at once.

[![Release](https://img.shields.io/github/v/release/jiangmuran/vibepanel?color=18191c&label=release)](https://github.com/jiangmuran/vibepanel/releases/latest)
[![Check](https://github.com/jiangmuran/vibepanel/actions/workflows/check.yml/badge.svg)](https://github.com/jiangmuran/vibepanel/actions/workflows/check.yml)
[![License](https://img.shields.io/badge/license-PolyForm%20Noncommercial-d97706)](LICENSE)

**English** · [简体中文](README.zh-CN.md)

[Install](#install) · [Sessions](#sessions) · [Files](#files) · [Tokens](#tokens) · [Phone](#on-a-phone) · [Chat](#from-a-chat-app) · [Many machines](#many-panels-many-machines) · [How it fits together](#how-it-fits-together) · [CLI & API](#command-line-and-api)

</div>

<img src="docs/images/hero.png" width="100%" alt="The panel in its light and dark themes, cut on a diagonal: projects and sessions on the left, a Claude Code session waiting for an answer in the middle with a shell below it, files, token spend and system load on the right">

With eight Claude Code, Codex or opencode sessions across three repositories, terminal tabs stop working: you cycle through them to find the one that finished, the one that has been waiting ten minutes for a yes, and the one eating all the memory.

vibepanel keeps every session in tmux and shows all of them on one page, grouped by project and sorted by who needs you. It is one Go binary with tmux as its only dependency, and it never owns a session's process: restart it, upgrade it, close every browser, and every agent keeps running.

- **Says which session needs you**, by shape as well as colour, from the agents' own reports.
- **Survives restarts, and comes back after a reboot** with each session's command, directory and last screen.
- **Keeps a runaway session from taking the machine**: sessions get a memory pool of their own.
- **Opens the project's files**: code, diffs, Markdown, PDF, PowerPoint, notebooks, SQLite, archives.
- **Counts tokens** from the transcripts already on disk, with nothing sent anywhere.
- **Works from a phone**, and from Telegram, Feishu or WeChat when there is no browser.
- **Gives each person a panel of their own** on a shared machine or across a fleet of VMs, sharing only what you list.

## Install

Linux or macOS. The installer asks in English or 简体中文, checks the download against `SHA256SUMS`, makes sure tmux is there, and sets up a systemd or launchd service.

```sh
curl -fsSL https://raw.githubusercontent.com/jiangmuran/vibepanel/main/install.sh | sh
```

If GitHub is slow where you are, a mirror (it asks for a one-time browser check):

```sh
curl -fsSL https://github.muran.tech/https://raw.githubusercontent.com/jiangmuran/vibepanel/main/install.sh -o vibepanel-install.sh
sh vibepanel-install.sh --mirror
```

It prints the address and a one-time setup link; the first page you open creates the account and the first project. Afterwards:

```sh
vibepanel service status | restart | logs | upgrade | uninstall
vibepanel doctor          # what the panel sees: tmux, hooks, ports, every live pane
```

Unattended installs, user and system units, Docker and building from source are in [docs/install.md](docs/install.md).

## Sessions

A project is a name and a directory. A session starts as a shell in it, or from a launch profile — `claude`, `codex --model …`, whatever you run, with its environment variables kept as secrets. Several Claude Code accounts can live side by side, and each session remembers which one it started under.

| | | |
|---|---|---|
| ▲ | **waiting** | stopped and wants a human; sorts first |
| ● | **working** | producing output, or thinking |
| ✓ | **done** | finished, or a shell at its prompt |
| × | **exited** | with its status; □ for a clean exit |

Left alone the panel can only guess: output means working, a bell means waiting. **Settings → Agents → State reporting** installs hooks for **Claude Code, Codex, Kimi Code, zcode, opencode, agy, pi and omp** so the agents say it themselves. agy, pi and omp are read off their own screen or title even without one. It shows what it will write before it writes it, and backs up any config file it changes.

- **A shell under every project.** The strip below the terminal belongs to the project, so `git diff` is one click from the agent without interrupting it.
- **Notes**, per project and one global, next to the files.
- **Archive a project** you are not using; its sessions keep running and a triangle still shows if one of them needs you.
- **Temporary sessions** in a scratch directory that is cleaned up after they end.
- **Restarts are free.** `systemctl restart vibepanel` and the sessions are still there; open browsers reconnect and offer the new build. After a reboot the panel offers to bring each session back — same command, same directory, the last 2,000 lines of its screen — one at a time or all at once.
- **Memory that cannot take the panel down.** Sessions run in their own `vibepanel-sessions.scope`. When it fills up, the panel names the session and the process responsible and lets you pause or end it, while it keeps answering.

## Files

Open any file in the project without leaving the page: code with highlighting, diffs, Markdown, PDF, PowerPoint, Jupyter notebooks, SQLite tables, zip and tar archives, images, fonts, and 50,000-line logs that still scroll. Press `e` to edit a text file in place; the save is refused if an agent changed the file while you were typing. Nothing is fetched from outside the panel, and an HTML file is drawn in a frame that cannot reach anything.

Above the tree, one line says the branch, how far it is from upstream and what is uncommitted. Drag a file onto the terminal, or paste a screenshot, and its path is typed at the prompt.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/slides-dark.png">
  <img src="docs/images/slides-light.png" width="100%" alt="A PowerPoint deck open in the file viewer, with slide thumbnails on the left and a bar chart drawn from the file">
</picture>

## Tokens

Spend is read from the agents' own transcripts on disk: a sparkline for the last two weeks beside the files, and a dashboard with today, the week, the project, a year of history, and the split by model, tool and session.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/usage-dark.png">
  <img src="docs/images/usage-light.png" width="100%" alt="The token usage dashboard: totals for today and the last 30 days, a breakdown by cache and output, and a daily bar chart">
</picture>

## On a phone

A full-width terminal; a compose box that is safe for Chinese and Japanese input and for voice dictation, and takes a photo; a row of the keys a phone keyboard lacks (`^C`, `esc`, `tab`, `⇧tab`, arrows, sticky `ctrl` and `alt`); and the files, notes and token panels in a sheet that follows your thumb. Add it to the home screen and it opens like an app.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/mobile-dark.png">
  <img src="docs/images/mobile-light.png" width="100%" alt="Three phone screens: the terminal with its keys, the panel sheet with files and token spend, and the project drawer">
</picture>

## From a chat app

Telegram, Feishu (飞书) and WeChat (微信), written into the binary with no third-party SDK. When a session needs you, a numbered card arrives in your chat, with *Allow* and *Deny* buttons on Telegram and Feishu.

```
3: run the race tests      type into session 3
shot 3                     a picture of its screen
ls                         what is running and what is waiting
```

An optional assistant mode lets you write what you want in plain words; a headless Claude Code or Codex turns it into an action, and nothing is typed into a session until you reply `ok`. Nothing connects to a chat service until you turn a channel on.

## Pages and plugins

- **Share pages.** Ask an agent to build a page — a status board, a report, a prototype — and publish it behind a link. It runs in a sandboxed frame that sees only what you chose to show it, and the link reaches nothing else in the panel. See [docs/share-pages.md](docs/share-pages.md).
- **Plugins** add themes, panes, routes and background processes, each with permissions you approve on an install screen that names every one. See [docs/plugins.md](docs/plugins.md).

## Many panels, many machines

One machine can run a panel per person. Each is a Unix user of its own, with its own sessions, logins and agent configuration. What they share is a list you write, one line per resource, and private is the default for every line:

- **AI accounts.** The machine holds the API key; instances use it through a proxy and never see it. Use is counted per instance, and cutting one off is one line.
- **Files.** A repository checkout, a dataset, a skills directory, a `.gitconfig`: read-only, writable, or copied once.
- **The network.** The whole internet, nothing, a list of names, or a different exit.
- **Room.** A memory and CPU cap on each instance's sessions.

`sudo vibepanel host setup` asks what to share and who gets a panel, shows what it is about to do, and ends with each panel's address and first password. The same by hand, for scripts:

```sh
sudo vibepanel host init --domain panel.example.com
sudo vibepanel host add alice --preset team --login alice --memory 8G
sudo vibepanel host add guest --login guest --egress none
sudo vibepanel host list
```

Across many machines (KVM guests, a Proxmox cluster, a cloud account), `vibepanel fleet` runs the same commands over SSH from a directory you keep in git. `fleet status` counts, per instance on every machine, the sessions waiting for somebody, `fleet push` declares instances, and `fleet upgrade` rolls a release one machine at a time while every agent keeps running. A machine can come up with its instances from cloud-init, with nobody at the keyboard. See [docs/fleet.md](docs/fleet.md) and [docs/fleet-vm.md](docs/fleet-vm.md).

## How it fits together

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/arch-en-dark.png">
  <img src="docs/images/arch-en-light.png" width="100%" alt="Browsers, phones and chat apps talk to the vibepanel binary over HTTPS; the agents run under tmux in their own systemd scope">
</picture>

- **Its own tmux.** Only its own socket (`-L vibepanel`) and its own config, with exact-match targets, so a tmux or zellij you already run is never touched.
- **One binary.** Built with `CGO_ENABLED=0`; the web app, SQLite and fonts are inside it. Nothing is fetched from a CDN and nothing reports home.
- **Its own TLS**: self-signed, your certificate reloaded when it changes, or ACME. Sign-in is a password and passkeys.
- **Upgrades in place.** *Settings → Updates* downloads a release, checks `SHA256SUMS`, tries the new binary, and restarts into it. No session notices.
- **Narrow credentials.** Share links, chat tools and plugins each get a credential that reaches only its own routes, and a test that walks the router fails if one reaches further.

## Command line and API

The binary is also a client of the running panel ([docs/cli.md](docs/cli.md)):

```sh
vibepanel status
vibepanel session new --project vibepanel --title release-audit -- claude
vibepanel session send release-audit "run make check" --enter

# from inside a session, an agent can report on itself
vibepanel me info set summary "running the browser checks"
vibepanel me info set progress 75
vibepanel me notify "ready for review" --choices "merge,wait"
```

Everything the page does goes through the same HTTP and WebSocket API ([docs/api.md](docs/api.md)), with tokens made under *Settings → Account*:

```sh
curl -sX POST https://panel.example.com:18443/api/sessions \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"projectId":"…","title":"billing","command":["claude"]}'
```

Every flag has a `VIBEPANEL_*` environment variable, and a misspelled one is reported at startup rather than ignored.

## Sharing a session

Send someone a link to one session. They open it in a browser, with no account, and see the terminal live. You choose how much they can do, and you can change or take it back at any time:

| | |
|---|---|
| **View** | watch the terminal |
| **Keys** | answer the agent's menus, or stop it |
| **Propose** | write a line for the agent; it is sent when you approve it |
| **Drive** | type and click in the terminal like another of your devices, and ask to take over the window size, which you allow each time |

A link opens on one device and then on nothing else; it can carry a six-digit code, and lasts a week at most, a day for drive. By default a guest can type only while you have the panel open. See [docs/collab.md](docs/collab.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/collab-dark.png">
  <img src="docs/images/collab-light.png" width="100%" alt="What a guest sees: the shared session's terminal with the agent asking a question, and below it the keys to answer and a box to propose a line">
</picture>

## Documentation

| | |
|---|---|
| [docs/features.md](docs/features.md) | The user guide: sessions, hooks, phone, chat, share pages, plugins |
| [docs/install.md](docs/install.md) | Installer options, service units, flags and environment, Docker |
| [docs/file-preview.md](docs/file-preview.md) | What the file viewer opens, and its limits |
| [docs/cli.md](docs/cli.md) · [docs/api.md](docs/api.md) | The command line and the HTTP API |
| [docs/plugins.md](docs/plugins.md) | Plugins and what each permission allows |
| [docs/fleet.md](docs/fleet.md) · [docs/fleet-vm.md](docs/fleet-vm.md) | Several panels on one machine, and on many: VMs, KVM, Proxmox, cloud-init |
| [docs/design.md](docs/design.md) · [docs/runbook.md](docs/runbook.md) | Why it is built this way, and what to do when it misbehaves |
| [docs/build-log.md](docs/build-log.md) | What was built, in order, and what went wrong |

## Development

```sh
make check     # go vet, gofmt, tsc, eslint, Go tests with -race against a real tmux, vitest
make verify    # everything, including the browser checks; about twenty minutes
```

[AGENTS.md](AGENTS.md) has the conventions and the rules that are not up for negotiation, each with the failure that produced it.

## License

[PolyForm Noncommercial 1.0.0](LICENSE). Free for personal, academic and other noncommercial use, including modified versions that keep the credit and say they are based on vibepanel. Commercial use — inside a company, as a hosted service, or in a product — needs a separate license: [jmr@jiangmuran.com](mailto:jmr@jiangmuran.com). Releases up to `v1.20.1` were MIT and stay MIT.
