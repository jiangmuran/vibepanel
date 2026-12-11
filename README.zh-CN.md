<div align="center">

<img src="docs/images/icon.png" width="64" height="64" alt="">

# vibepanel

同时跑很多个编程 agent 会话的网页控制台。

[![Release](https://img.shields.io/github/v/release/jiangmuran/vibepanel?color=18191c&label=release)](https://github.com/jiangmuran/vibepanel/releases/latest)
[![Check](https://github.com/jiangmuran/vibepanel/actions/workflows/check.yml/badge.svg)](https://github.com/jiangmuran/vibepanel/actions/workflows/check.yml)
[![License](https://img.shields.io/badge/license-PolyForm%20Noncommercial-d97706)](LICENSE)

[English](README.md) · **简体中文**

[安装](#安装) · [会话](#会话) · [文件](#文件) · [Token 用量](#token-用量) · [手机](#手机上) · [聊天软件](#在聊天软件里) · [多台机器](#多个面板多台机器) · [结构](#结构) · [命令行与 API](#命令行与-api)

</div>

<img src="docs/images/hero-zh.png" width="100%" alt="面板的浅色和深色主题沿对角线拼在一起：左边是项目和会话，中间是一个等待回答的 Claude Code 会话、下面是 shell，右边是文件、token 用量和系统负载">

三个仓库里开着八个 Claude Code、Codex 或 opencode，终端标签页就不够用了：要一个个翻，才知道哪个做完了、哪个已经等你点头十分钟、哪个把内存吃光了。

vibepanel 把每个会话放在 tmux 里，在一个页面上全部列出来，按项目分组，谁在等你谁排前面。它是一个 Go 二进制，唯一的依赖是 tmux；它从不持有会话的进程，重启、升级、关掉所有浏览器，agent 都照常运行。

- **告诉你哪个会话在等你**：形状和颜色同时表示，状态来自 agent 自己的上报。
- **重启不丢，重启机器后也能恢复**：命令、目录和最后一屏内容都在。
- **一个失控的会话拖不垮整台机器**：会话有自己独立的内存池。
- **直接打开项目里的文件**：代码、diff、Markdown、PDF、PowerPoint、笔记本、SQLite、压缩包。
- **统计 token**：读磁盘上已有的记录，不往任何地方发。
- **手机上能用**；没有浏览器时，用 Telegram、飞书或微信也行。
- **每人一个面板**：同一台机器上，或者一批虚拟机上；只共享你列出来的东西。

## 安装

Linux 或 macOS。安装脚本用中文或英文提问，按 `SHA256SUMS` 校验下载，检查 tmux，并设置 systemd 或 launchd 服务。

```sh
curl -fsSL https://raw.githubusercontent.com/jiangmuran/vibepanel/main/install.sh | sh
```

访问 GitHub 慢的话，用镜像（首次需要在浏览器里验证一次）：

```sh
curl -fsSL https://github.muran.tech/https://raw.githubusercontent.com/jiangmuran/vibepanel/main/install.sh -o vibepanel-install.sh
sh vibepanel-install.sh --mirror
```

装完会打印地址和一个一次性的初始化链接，打开后创建账号和第一个项目。之后：

```sh
vibepanel service status | restart | logs | upgrade | uninstall
vibepanel doctor          # 面板看到的情况：tmux、hook、端口、每个正在运行的 pane
```

无人值守安装、用户级与系统级服务、Docker、从源码构建见 [docs/install.md](docs/install.md)。

## 会话

项目就是一个名字加一个目录。会话可以从这个目录里的 shell 开始，也可以用启动配置——`claude`、`codex --model …`，你平时怎么跑就怎么配，环境变量可以作为密钥保存。可以并存多个 Claude Code 账号，每个会话记得自己是用哪个账号启动的。

| | | |
|---|---|---|
| ▲ | **等待** | 停下来要人处理；排在最前 |
| ● | **工作中** | 正在输出，或在思考 |
| ✓ | **完成** | 做完了，或者是停在提示符的 shell |
| × | **已退出** | 带退出码；正常退出是 □ |

不装 hook 的话面板只能猜：有输出算工作中，响铃算等待。**设置 → Agent 接入 → 状态上报**可以给 **Claude Code、Codex、Kimi Code、zcode、opencode、agy、pi、omp** 装上 hook，让 agent 自己报告状态。agy、pi、omp 不装也能从它们自己的屏幕或标题读出状态。写入前会先展示要写的内容，改动已有配置文件时会先备份。

- **每个项目底下一个 shell。** 终端下方的那条属于项目，看 `git diff` 不用打断 agent。
- **笔记**：每个项目一份，另有一份全局的，就在文件旁边。
- **归档**不用的项目；里面的会话照常运行，有会话在等你时仍会显示三角。
- **临时会话**：在临时目录里开，结束后自动清理。
- **重启面板没有代价。** `systemctl restart vibepanel` 之后会话都还在；打开着的浏览器会重连并提示有新版本。机器重启后，面板会提出把每个会话恢复回来——同样的命令、同样的目录、最后 2000 行屏幕内容——可以一个个来，也可以一次全部恢复。
- **内存撑不垮面板。** 会话跑在单独的 `vibepanel-sessions.scope` 里。快满时，面板指出是哪个会话、哪个进程，可以暂停或结束它，面板自己始终能响应。

## 文件

项目里的文件直接在页面里打开：带高亮的代码、diff、Markdown、PDF、PowerPoint、Jupyter 笔记本、SQLite 表、zip 和 tar 压缩包、图片、字体，以及五万行还能流畅滚动的日志。按 `e` 就地编辑文本文件；如果你编辑期间 agent 改了这个文件，保存会被拒绝。不从面板以外加载任何东西，HTML 文件在一个什么都访问不了的框里显示。

文件树上方一行写着当前分支、和上游差多少、有多少未提交。把文件拖到终端上，或者粘贴一张截图，它的路径会自动输入到提示符后面。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/slides-dark.png">
  <img src="docs/images/slides-light.png" width="100%" alt="文件查看器里打开的 PowerPoint：左边是幻灯片缩略图，右边是从文件里画出来的柱状图">
</picture>

## Token 用量

从 agent 自己留在磁盘上的记录里读：文件旁边有最近两周的曲线；完整面板里有今天、本周、本项目、一年的历史，以及按模型、工具、会话的拆分。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/usage-dark.png">
  <img src="docs/images/usage-light.png" width="100%" alt="Token 用量面板：今天和近 30 天的总量、缓存与输出的构成、每日柱状图">
</picture>

## 手机上

全宽终端；一个对中文输入法和语音输入都安全、还能直接发照片的输入框；一排手机键盘上没有的键（`^C`、`esc`、`tab`、`⇧tab`、方向键、可锁定的 `ctrl` 和 `alt`）；文件、笔记和用量放在跟手的底部抽屉里。添加到主屏幕后像 App 一样打开。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/mobile-dark.png">
  <img src="docs/images/mobile-light.png" width="100%" alt="三个手机界面：带按键的终端、文件和用量的面板抽屉、项目列表">
</picture>

## 在聊天软件里

Telegram、飞书和微信，直接写在二进制里，不用第三方 SDK。有会话需要你时，聊天里会收到一张带编号的卡片，Telegram 和飞书上直接带「允许」「拒绝」按钮。

```
3: run the race tests      往 3 号会话里输入
shot 3                     3 号会话的屏幕截图
ls                         哪些在跑、哪些在等
```

可选的助手模式让你直接用大白话说要做什么，由后台的 Claude Code 或 Codex 翻译成操作；在你回复 `ok` 之前，不会往任何会话里输入东西。不开启频道，就不会连接任何聊天服务。

## 分享页与插件

- **分享页。** 让 agent 做一个页面——状态看板、报告、原型——然后用链接发出去。页面跑在沙箱框里，只能看到你选择给它看的内容，链接也到达不了面板的其他任何地方。见 [docs/share-pages.md](docs/share-pages.md)。
- **插件**可以加主题、面板、路由和后台进程，每项权限都在安装界面上逐条列出，由你批准。见 [docs/plugins.md](docs/plugins.md)。

## 多个面板，多台机器

一台机器可以给每个人跑一个面板。每个面板是一个独立的 Unix 用户，有自己的会话、登录和 agent 配置。共享什么由你列出来，一种资源一行，没写的一律不共享：

- **AI 账号。** 密钥放在这台机器上，各实例经过代理使用，自己拿不到密钥。用量按实例统计，停掉一个实例只要改一行。
- **文件。** 一份仓库、一个数据集、一个 skills 目录、一份 `.gitconfig`：只读、可写，或者只复制一次。
- **网络。** 整个互联网、完全不能出网、只能访问名单上的域名，或者走另一个出口。
- **资源。** 给每个实例的会话设内存和 CPU 上限。

`sudo vibepanel host setup` 会问你要共享什么、给谁建面板，先列出要做的事，最后给出每个面板的地址和初始密码。写脚本时用这几条命令，效果一样：

```sh
sudo vibepanel host init --domain panel.example.com
sudo vibepanel host add alice --preset team --login alice --memory 8G
sudo vibepanel host add guest --login guest --egress none
sudo vibepanel host list
```

到了多台机器（KVM 虚拟机、Proxmox 集群、云上的一批主机），`vibepanel fleet` 通过 SSH 在每台机器上执行同样的命令，配置放在一个用 git 管理的目录里。`fleet status` 按实例统计每台机器上在等人的会话，`fleet push` 下发实例声明，`fleet upgrade` 一台一台地升级，agent 全程不受影响。机器可以由 cloud-init 带着实例直接开起来，不需要有人在场。详见 [docs/fleet.md](docs/fleet.md) 和 [docs/fleet-vm.md](docs/fleet-vm.md)。

## 结构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/arch-zh-dark.png">
  <img src="docs/images/arch-zh-light.png" width="100%" alt="浏览器、手机和聊天软件通过 HTTPS 连到 vibepanel；agent 跑在 tmux 里，位于独立的 systemd scope">
</picture>

- **自己的 tmux。** 只用自己的 socket（`-L vibepanel`）和自己的配置，目标精确匹配，你已经在用的 tmux 或 zellij 不会被碰到。
- **一个二进制。** 用 `CGO_ENABLED=0` 构建，网页、SQLite 和字体都在里面。不从 CDN 拉东西，不上报任何数据。
- **自带 TLS**：自签名、你自己的证书（文件变了自动重载）或 ACME。登录用密码和 Passkey。
- **原地升级。** *设置 → 更新*会下载新版本、校验 `SHA256SUMS`、先试运行新的二进制，再重启切换过去。会话毫无察觉。
- **凭据范围收窄。** 分享链接、聊天工具、插件各自拿一种凭据，只能到达自己的路由；有一个多到达了，遍历路由的测试就会失败。

## 命令行与 API

二进制本身也是正在运行的面板的客户端（[docs/cli.md](docs/cli.md)）：

```sh
vibepanel status
vibepanel session new --project vibepanel --title release-audit -- claude
vibepanel session send release-audit "run make check" --enter

# 在会话里，agent 可以报告自己的情况
vibepanel me info set summary "running the browser checks"
vibepanel me info set progress 75
vibepanel me notify "ready for review" --choices "merge,wait"
```

页面上能做的事都走同一套 HTTP 和 WebSocket API（[docs/api.md](docs/api.md)），token 在*设置 → 账号*里创建：

```sh
curl -sX POST https://panel.example.com:18443/api/sessions \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"projectId":"…","title":"billing","command":["claude"]}'
```

每个参数都有对应的 `VIBEPANEL_*` 环境变量，拼错的变量名会在启动时报出来，而不是被悄悄忽略。

## 文档

| | |
|---|---|
| [docs/features.zh-CN.md](docs/features.zh-CN.md) | 使用指南：会话、hook、手机、聊天、分享页、插件 |
| [docs/install.md](docs/install.md) | 安装选项、服务单元、参数与环境变量、Docker |
| [docs/file-preview.md](docs/file-preview.md) | 文件查看器能打开什么，限制是什么 |
| [docs/cli.md](docs/cli.md) · [docs/api.md](docs/api.md) | 命令行与 HTTP API |
| [docs/plugins.md](docs/plugins.md) | 插件，以及每项权限允许什么 |
| [docs/fleet.md](docs/fleet.md) · [docs/fleet-vm.md](docs/fleet-vm.md) | 一台机器上的多个面板，以及多台机器：虚拟机、KVM、Proxmox、cloud-init |
| [docs/design.md](docs/design.md) · [docs/runbook.md](docs/runbook.md) | 为什么这样设计；出问题时看哪里 |
| [docs/build-log.md](docs/build-log.md) | 按时间记录做了什么、哪里出过错 |

## 开发

```sh
make check     # go vet、gofmt、tsc、eslint、对真实 tmux 跑 -race 的 Go 测试、vitest
make verify    # 全部检查，包括浏览器检查；大约二十分钟
```

[AGENTS.md](AGENTS.md) 里是项目约定和不容商量的规则，每条都附有催生它的那次故障。

## 许可

[PolyForm Noncommercial 1.0.0](LICENSE)。个人、学术及其他非商业用途免费，包括修改后再发布，只要保留原作者署名并注明基于 vibepanel。商业用途——公司内部部署、作为托管服务、打包进产品——需要另行授权：[jmr@jiangmuran.com](mailto:jmr@jiangmuran.com)。`v1.20.1` 及之前的版本以 MIT 发布，仍按 MIT。
