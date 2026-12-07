<div align="center">

<img src="docs/images/icon.png" width="64" height="64" alt="">

# vibepanel

同时跑很多个编程 agent 会话的网页控制台。

[![Release](https://img.shields.io/github/v/release/jiangmuran/vibepanel?color=18191c&label=release)](https://github.com/jiangmuran/vibepanel/releases/latest)
[![Check](https://github.com/jiangmuran/vibepanel/actions/workflows/check.yml/badge.svg)](https://github.com/jiangmuran/vibepanel/actions/workflows/check.yml)
[![License](https://img.shields.io/badge/license-PolyForm%20Noncommercial-d97706)](LICENSE)

[English](README.md) · **简体中文**

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.png">
  <img src="docs/images/hero-light.png" width="100%" alt="面板：左边是项目和会话，中间是一个等待回答的 Claude Code 会话、下面是 shell，右边是文件、token 用量和系统负载">
</picture>

三个仓库里开着八个 Claude Code、Codex 或 opencode，终端标签页就不够用了：要一个个翻，才知道哪个做完了、哪个已经等你点头十分钟、哪个把内存吃光了。

vibepanel 把每个会话放进自己的 tmux 服务器，在一个页面里全部看到。每个会话的状态——`▲` 等你、`●` 在干活、`✓` 完成、`×` 失败——用形状和颜色同时表示。面板是一个 Go 二进制，除了 tmux 没有别的运行依赖；它从不持有会话的进程，重启或升级面板，所有 agent 照常运行。

## 安装

Linux 或 macOS。安装脚本用中文或英文提问，按 `SHA256SUMS` 校验下载，并设置 systemd 或 launchd 服务。

```sh
curl -fsSL https://raw.githubusercontent.com/jiangmuran/vibepanel/main/install.sh | sh
```

访问 GitHub 慢的话，用镜像（首次需要在浏览器里验证一次）：

```sh
curl -fsSL https://github.muran.tech/https://raw.githubusercontent.com/jiangmuran/vibepanel/main/install.sh -o vibepanel-install.sh
sh vibepanel-install.sh --mirror
```

装好之后：`vibepanel service status | restart | logs | upgrade | uninstall`。无人值守安装、Docker、从源码构建见 [docs/install.md](docs/install.md)。

## 会话

- **真实状态，不靠猜。** 在设置里点一下，就给 Claude Code、Codex、Kimi Code、zcode、opencode、agy 装上状态上报 hook，写入前先展示对配置文件的改动。
- **每个项目底下一个 shell。** 终端下方的那条属于项目，看 `git diff` 不用打断 agent。
- **多个 Claude 账号、保存的启动配置**，环境变量可以作为密钥保存。
- **内存撑不垮面板。** 会话跑在单独的 `vibepanel-sessions.scope` 里；快满时面板指出是哪个会话、哪个进程，可以暂停或结束它。

## 文件

项目里的文件直接在页面里打开：代码和 diff、Markdown、PDF、PowerPoint、Jupyter 笔记本、SQLite 表、压缩包、图片、字体、五万行的日志。文本文件可以就地编辑；如果 agent 在你编辑期间改了文件，保存会被拒绝。不从面板以外加载任何东西。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/slides-dark.png">
  <img src="docs/images/slides-light.png" width="100%" alt="文件查看器里打开的 PowerPoint：左边是幻灯片缩略图，右边是从文件里画出来的柱状图">
</picture>

## Token 用量

从 agent 自己留在磁盘上的记录里读：今天、本周、本项目，按模型和工具分，最长看一年。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/usage-dark.png">
  <img src="docs/images/usage-light.png" width="100%" alt="Token 用量面板：今天和近 30 天的总量、缓存与输出的构成、每日柱状图">
</picture>

## 手机上

全宽终端；一个对中文输入法和语音输入安全的输入框；一排手机键盘上没有的键（`^C`、`esc`、`tab`、方向键、可锁定的 `ctrl`）；文件和用量放在底部抽屉里。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/mobile-dark.png">
  <img src="docs/images/mobile-light.png" width="100%" alt="三个手机界面：带按键的终端、文件和用量的面板抽屉、项目列表">
</picture>

不在浏览器前，也可以用 Telegram、飞书或微信：需要你的会话会给你发一张卡片，Telegram 和飞书上直接带「允许」「拒绝」按钮。回复 `3: run the race tests` 往会话里输入，回复 `shot 3` 拿到屏幕截图。

## 结构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/arch-zh-dark.png">
  <img src="docs/images/arch-zh-light.png" width="100%" alt="浏览器、手机和聊天软件通过 HTTPS 连到 vibepanel；agent 跑在 tmux 里，位于独立的 systemd scope">
</picture>

- 只用自己的 tmux socket（`-L vibepanel`），你已经在用的 tmux 或 zellij 不会被碰到。
- 自己提供 TLS，密码加 Passkey 登录。不从 CDN 拉东西，不上报任何数据。
- 分享链接、聊天工具、插件各自拿一种凭据，只能到达自己的路由；多到达一个，测试就会失败。

## 命令行与 API

二进制本身也是正在运行的面板的客户端（[docs/cli.md](docs/cli.md)）：

```sh
vibepanel status
vibepanel session new --project vibepanel --title release-audit -- claude
vibepanel session send release-audit "run make check" --enter

# 在会话里，agent 可以自己报告进度
vibepanel me info set progress 75
```

页面上能做的事都走同一套 HTTP 和 WebSocket API（[docs/api.md](docs/api.md)），token 在「设置 → 账号」里创建。

## 文档

| | |
|---|---|
| [docs/features.zh-CN.md](docs/features.zh-CN.md) | 使用指南：会话、hook、手机、聊天、分享页、插件 |
| [docs/install.md](docs/install.md) | 安装选项、服务单元、参数与环境变量、Docker |
| [docs/file-preview.md](docs/file-preview.md) | 文件查看器能打开什么，限制是什么 |
| [docs/plugins.md](docs/plugins.md) | 插件，以及每项权限允许什么 |
| [docs/design.md](docs/design.md) · [docs/runbook.md](docs/runbook.md) | 为什么这样设计；出问题时看哪里 |
| [docs/build-log.md](docs/build-log.md) | 按时间记录做了什么、哪里出过错 |

## 许可

[PolyForm Noncommercial 1.0.0](LICENSE)。个人、学术及其他非商业用途免费，包括修改后再发布，只要保留原作者署名并注明基于 vibepanel。商业用途——公司内部部署、作为托管服务、打包进产品——需要另行授权：[jmr@jiangmuran.com](mailto:jmr@jiangmuran.com)。`v1.20.1` 及之前的版本以 MIT 发布，仍按 MIT。
