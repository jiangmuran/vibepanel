<div align="center">

<img src="docs/images/icon.png" width="64" height="64" alt="">

# vibepanel

A web console for running many coding-agent sessions at once.

[![Release](https://img.shields.io/github/v/release/jiangmuran/vibepanel?color=18191c&label=release)](https://github.com/jiangmuran/vibepanel/releases/latest)
[![Check](https://github.com/jiangmuran/vibepanel/actions/workflows/check.yml/badge.svg)](https://github.com/jiangmuran/vibepanel/actions/workflows/check.yml)
[![License](https://img.shields.io/badge/license-PolyForm%20Noncommercial-d97706)](LICENSE)

**English** · [简体中文](README.zh-CN.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.png">
  <img src="docs/images/hero-light.png" width="100%" alt="The panel: projects and sessions on the left, a Claude Code session waiting for an answer in the middle with a shell below it, files, token spend and system load on the right">
</picture>

With eight Claude Code, Codex or opencode sessions across three repositories, terminal tabs stop working: you cycle through them to find the one that finished, the one that has been waiting ten minutes for a yes, and the one eating all the memory.

vibepanel keeps every session in its own tmux server and shows them in one page. Each session says what it is doing — `▲` waiting on you, `●` working, `✓` done, `×` failed — by shape as well as colour. The panel is one Go binary with no runtime dependencies besides tmux, and it never owns a session's process: restarting or upgrading it leaves every agent running.

## Install

Linux or macOS. The installer asks in English or 简体中文, checks the download against `SHA256SUMS`, and sets up a systemd or launchd service.

```sh
curl -fsSL https://raw.githubusercontent.com/jiangmuran/vibepanel/main/install.sh | sh
```

If GitHub is slow where you are, a mirror (it asks for a one-time browser check):

```sh
curl -fsSL https://github.muran.tech/https://raw.githubusercontent.com/jiangmuran/vibepanel/main/install.sh -o vibepanel-install.sh
sh vibepanel-install.sh --mirror
```

Afterwards: `vibepanel service status | restart | logs | upgrade | uninstall`. Unattended installs, Docker and building from source are in [docs/install.md](docs/install.md).

## Sessions

- **Real state, not guesses.** One click in Settings installs state-reporting hooks for Claude Code, Codex, Kimi Code, zcode, opencode and agy, showing the change to your config before it writes it.
- **A shell under every project.** The strip below the terminal belongs to the project, so `git diff` is one click from the agent without interrupting it.
- **Several Claude accounts, saved launch profiles**, and environment variables kept as secrets.
- **Memory that cannot take the panel down.** Sessions run in their own `vibepanel-sessions.scope`; when it fills up, the panel names the session and process responsible and lets you pause or end it.

## Files

Open any file in the project without leaving the page: code and diffs, Markdown, PDF, PowerPoint, Jupyter notebooks, SQLite tables, archives, images, fonts, and 50,000-line logs. Text files edit in place, and a save is refused if an agent changed the file underneath you. Nothing is loaded from outside the panel.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/slides-dark.png">
  <img src="docs/images/slides-light.png" width="100%" alt="A PowerPoint deck open in the file viewer, with slide thumbnails on the left and a bar chart drawn from the file">
</picture>

## Tokens

Spend is read from the agents' own transcripts on disk: today, the week, the project, by model and tool, with a year of history.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/usage-dark.png">
  <img src="docs/images/usage-light.png" width="100%" alt="The token usage dashboard: totals for today and the last 30 days, a breakdown by cache and output, and a daily bar chart">
</picture>

## On a phone

A full-width terminal, a compose box that is safe for Chinese and Japanese input and voice dictation, a row of keys a phone keyboard lacks (`^C`, `esc`, `tab`, arrows, sticky `ctrl`), and the files and token panels in a sheet.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/mobile-dark.png">
  <img src="docs/images/mobile-light.png" width="100%" alt="Three phone screens: the terminal with its keys, the panel sheet with files and token spend, and the project drawer">
</picture>

Away from a browser, Telegram, Feishu (飞书) or WeChat (微信) can carry it instead: a session that needs you sends a card to your chat, with *Allow* and *Deny* buttons on Telegram and Feishu. Reply `3: run the race tests` to type into it, or `shot 3` for a picture of the screen.

## How it fits together

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/arch-en-dark.png">
  <img src="docs/images/arch-en-light.png" width="100%" alt="Browsers, phones and chat apps talk to the vibepanel binary over HTTPS; the agents run under tmux in their own systemd scope">
</picture>

- Uses only its own tmux socket (`-L vibepanel`), so a tmux or zellij you already run is never touched.
- Serves its own TLS, with a password and passkeys. Nothing is fetched from a CDN and nothing reports home.
- Share links, chat tools and plugins each get a credential that reaches only its own routes, and a test fails if one reaches further.

## Command line and API

The binary is also a client of the running panel ([docs/cli.md](docs/cli.md)):

```sh
vibepanel status
vibepanel session new --project vibepanel --title release-audit -- claude
vibepanel session send release-audit "run make check" --enter

# from inside a session, an agent can report its own progress
vibepanel me info set progress 75
```

Everything the page does goes through the same HTTP and WebSocket API ([docs/api.md](docs/api.md)), with tokens made under Settings → Account.

## Documentation

| | |
|---|---|
| [docs/features.md](docs/features.md) | The user guide: sessions, hooks, phone, chat, share pages, plugins |
| [docs/install.md](docs/install.md) | Installer options, service units, flags and environment, Docker |
| [docs/file-preview.md](docs/file-preview.md) | What the file viewer opens, and its limits |
| [docs/plugins.md](docs/plugins.md) | Plugins and what each permission allows |
| [docs/design.md](docs/design.md) · [docs/runbook.md](docs/runbook.md) | Why it is built this way, and what to do when it misbehaves |
| [docs/build-log.md](docs/build-log.md) | What was built, in order, and what went wrong |

## License

[PolyForm Noncommercial 1.0.0](LICENSE). Free for personal, academic and other noncommercial use, including modified versions that keep the credit and say they are based on vibepanel. Commercial use — inside a company, as a hosted service, or in a product — needs a separate license: [jmr@jiangmuran.com](mailto:jmr@jiangmuran.com). Releases up to `v1.20.1` were MIT and stay MIT.
