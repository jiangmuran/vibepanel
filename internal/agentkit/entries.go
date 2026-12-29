package agentkit

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/jiangmuran/vibepanel/internal/hooks"
	"github.com/jiangmuran/vibepanel/internal/shareskill"
)

// All is every integration. A function, so the list is built from the
// packages that own the writes each time and cannot be edited at runtime.
func All() []Integration {
	out := []Integration{}
	for _, a := range []string{"claude", "codex", "kimi", "zcode", "agy", "opencode", "pi", "omp"} {
		out = append(out, stateHooks(a))
	}
	for _, a := range Talkers {
		out = append(out, talk(a))
	}
	out = append(out, codexMCP())
	for _, a := range shareskill.Agents {
		out = append(out, shareSkill(a))
	}
	out = append(out, claudeTune(), claudeDeny())
	return out
}

// ─── state hooks ──────────────────────────────────────────────────────────

var stateWords = Words{
	Title: "State reporting", TitleZH: "状态上报",
	What:   "The agent's own hooks say when it works, waits for you, or is done.",
	WhatZH: "agent 自己的 hook 报告它在干活、在等你还是做完了。",
}

// hookFacts is one agent's part of hooks.Status.
func hookFacts(agent string, st hooks.Status) (installed bool, events []string, path, snippet string) {
	switch agent {
	case "claude":
		// Installed there means any one event; here it means every one, the
		// way it does for the other agents.
		return len(st.Events) == len(hooks.ClaudeEvents()), st.Events, st.SettingsPath, st.Snippet
	case "codex":
		return st.CodexInstalled, st.CodexEvents, st.CodexPath, st.CodexSnippet
	case "kimi":
		return st.KimiInstalled, st.KimiEvents, st.KimiPath, st.KimiSnippet
	case "zcode":
		return st.ZcodeInstalled, st.ZcodeEvents, st.ZcodePath, st.ZcodeSnippet
	case "agy":
		return st.AgyInstalled, st.AgyEvents, st.AgyPath, st.AgySnippet
	case "opencode":
		return st.OpencodeInstalled, nil, st.OpencodePath, ""
	case "pi":
		return st.PiInstalled, nil, st.PiPath, ""
	case "omp":
		return st.OmpInstalled, nil, st.OmpPath, ""
	}
	return false, nil, "", ""
}

func stateHooks(agent string) Integration {
	inspect := func(_ context.Context, env Env) Status {
		st, err := hooks.Inspect(env.Script)
		if err != nil {
			return Status{State: Broken, Error: err.Error()}
		}
		installed, events, path, _ := hookFacts(agent, st)
		out := Status{State: Off, Files: nonEmpty(path)}
		switch {
		case installed && agent == "codex" && st.CodexTrust != hooks.CodexTrusted:
			// The cost line already says what to do: /hooks in Codex.
			out.State = Blocked
		case installed:
			out.State = On
		case len(events) > 0:
			// Some events are ours and some are missing: a build added
			// events since this was installed, or one was edited out.
			out.State = Stale
			out.Note = "Only " + strings.Join(events, ", ") + " is there."
			out.NoteZH = "只有 " + strings.Join(events, "、") + " 在。"
		}
		if agent == "codex" && st.CodexLegacyNotify {
			// The old line reports "waiting" and nothing else; installing
			// again takes it out, so this is an Update and not just a note.
			if out.State == On || out.State == Blocked {
				out.State = Stale
			}
			out.Note = strings.TrimSpace(out.Note + " An older notify line is still in config.toml.")
			out.NoteZH = out.NoteZH + "config.toml 里还有旧的 notify 行。"
		}
		return out
	}
	apply := func(_ context.Context, env Env, on bool) error {
		var err error
		switch agent {
		case "claude":
			if on {
				_, err = hooks.InstallClaude(env.Script)
			} else {
				_, err = hooks.UninstallClaude(env.Script)
			}
		case "codex":
			if on {
				_, err = hooks.InstallCodex(env.Script)
			} else {
				_, err = hooks.UninstallCodex(env.Script)
			}
		case "kimi":
			if on {
				_, err = hooks.InstallKimi(env.Script)
			} else {
				_, err = hooks.UninstallKimi(env.Script)
			}
		case "zcode":
			if on {
				_, err = hooks.InstallZcode(env.Script)
			} else {
				_, err = hooks.UninstallZcode(env.Script)
			}
		case "agy":
			if on {
				_, err = hooks.InstallAgy(env.Script)
			} else {
				_, err = hooks.UninstallAgy(env.Script)
			}
		case "opencode":
			if on {
				err = hooks.InstallOpencode()
			} else {
				err = hooks.UninstallOpencode()
			}
		case "pi", "omp":
			if on {
				err = hooks.InstallPiExtension(agent)
			} else {
				err = hooks.UninstallPiExtension(agent)
			}
		}
		return err
	}
	preview := func(_ context.Context, env Env) string {
		switch agent {
		case "opencode":
			return hooks.OpencodePlugin()
		case "pi", "omp":
			return hooks.PiExtension()
		}
		st, err := hooks.Inspect(env.Script)
		if err != nil {
			return ""
		}
		_, _, _, snippet := hookFacts(agent, st)
		return snippet
	}
	w := stateWords
	switch agent {
	case "opencode":
		w.What, w.WhatZH = "A plugin file of the panel's in opencode's plugin directory says what state it is in.", "opencode 插件目录里放一个面板的插件文件，由它报告状态。"
	case "pi", "omp":
		w.What, w.WhatZH = "An extension file of the panel's says what state it is in, and carries the panel's answers back.", "放一个面板的扩展文件，由它报告状态，并把面板的回复交给 agent。"
	case "codex":
		w.Cost, w.CostZH = "Codex runs them only after you trust them once with /hooks in Codex.", "要在 Codex 里用 /hooks 信任一次才会运行。"
	}
	return Integration{Agent: agent, Kind: KindState, Words: w, Inspect: inspect, Apply: apply, Preview: preview}
}

// ─── talk ─────────────────────────────────────────────────────────────────

// Talkers are the agents whose hook answers reach the model, so the panel
// can tell them things (internal/httpapi/hooktalk.go). One list: the Agents
// page and the messages page's "is it told" read it both, and agy was
// answered for a release while this page still said it was not.
var Talkers = []string{"claude", "codex", "agy", "pi", "omp"}

func talk(agent string) Integration {
	return Integration{
		Agent: agent, Kind: KindTalk,
		Words: Words{
			Title: "Told about messages", TitleZH: "消息提醒",
			What:   "Through the same hooks: which session it is, new messages, and a queued message before it stops.",
			WhatZH: "走同一套 hook：告诉它是哪个会话、有新消息，停下前交给它排队的消息。",
		},
		Inspect: func(ctx context.Context, env Env) Status {
			// On exactly when state reporting runs; no file of its own.
			if st := stateHooks(agent).Inspect(ctx, env); st.State == On {
				return Status{State: On}
			}
			return Status{State: Follows}
		},
	}
}

// ─── Codex MCP ────────────────────────────────────────────────────────────

func codexMCP() Integration {
	return Integration{
		Agent: "codex", Kind: KindMCP,
		Words: Words{
			Title: "MCP tools", TitleZH: "MCP 工具",
			What:   "Codex's sandbox has no network, so messages go through MCP there. Outside the panel it lists no tools.",
			WhatZH: "沙箱里没有网络，消息走 MCP。面板外的 Codex 看到空工具列表。",
		},
		Inspect: func(_ context.Context, env Env) Status {
			st := hooks.InspectCodexMCP(env.Binary)
			out := Status{State: Off, Files: nonEmpty(st.Path)}
			switch {
			case st.Foreign:
				out.State = Foreign
				out.Note, out.NoteZH = "config.toml has an MCP server named vibepanel that the panel did not write.", "config.toml 里已有一个不是面板写的 vibepanel MCP 配置。"
			case st.Installed && st.Stale:
				out.State = Stale
				out.Note, out.NoteZH = "It runs another vibepanel binary.", "里面写的是另一个 vibepanel 程序。"
			case st.Installed:
				out.State = On
			}
			return out
		},
		Apply: func(_ context.Context, env Env, on bool) error {
			var err error
			if on {
				_, err = hooks.InstallCodexMCP(env.Binary)
			} else {
				_, err = hooks.UninstallCodexMCP(env.Binary)
			}
			return err
		},
		Preview: func(_ context.Context, env Env) string { return hooks.CodexMCPBlock(env.Binary) },
	}
}

// ─── share skill ──────────────────────────────────────────────────────────

func shareSkill(a shareskill.Agent) Integration {
	find := func() (shareskill.AgentStatus, error) {
		st, err := shareskill.Inspect()
		if err != nil {
			return shareskill.AgentStatus{}, err
		}
		for _, s := range st.Agents {
			if s.ID == a {
				return s, nil
			}
		}
		return shareskill.AgentStatus{}, fmt.Errorf("agentkit: share skill has no %s", a)
	}
	return Integration{
		Agent: string(a), Kind: KindSkill,
		Words: Words{
			Title: "Share skill", TitleZH: "分享插件",
			What:   "The agent can publish a share page from any project and hand back its link.",
			WhatZH: "agent 可以在任意项目里发布分享页，并把链接交回来。",
		},
		Inspect: func(context.Context, Env) Status {
			s, err := find()
			if err != nil {
				return Status{State: Broken, Error: err.Error()}
			}
			out := Status{State: Off, Files: nonEmpty(s.Path), Error: s.Error}
			switch {
			case s.Foreign:
				out.State = Foreign
				out.Note, out.NoteZH = "A vibepanel-share directory the panel did not write is there.", "已有一个不是面板写的 vibepanel-share 目录。"
			case s.Installed && s.Stale:
				out.State = Stale
				out.Note, out.NoteZH = "An older version of the skill.", "是旧版本。"
			case s.Installed:
				out.State = On
			}
			return out
		},
		Apply: func(_ context.Context, _ Env, on bool) error {
			var err error
			if on {
				_, err = shareskill.Install(a)
			} else {
				_, err = shareskill.Uninstall(a)
			}
			return err
		},
		Preview: func(context.Context, Env) string { return shareskill.Content() },
	}
}

// ─── Claude's settings ────────────────────────────────────────────────────

func claudeTune() Integration {
	return Integration{
		Agent: "claude", Kind: KindTune, OneWay: true,
		Words: Words{
			Title: "Settings", TitleZH: "配置调优",
			What:   "Keys in Claude Code's settings.json: what it uploads, and what it writes into commits.",
			WhatZH: "settings.json 里的几项：上传什么、提交里写什么。",
			Cost:   "Replaces those values; the old ones stay in the backup.",
			CostZH: "会替换这些值，原值留在备份里。",
		},
		Inspect: func(context.Context, Env) Status {
			st, err := hooks.InspectTune()
			if err != nil {
				return Status{State: Broken, Error: err.Error()}
			}
			out := Status{State: On, Files: nonEmpty(st.Path)}
			if st.Changes > 0 {
				out.State = Off
				if st.Changes < len(st.Rows) {
					out.State = Stale
				}
				out.Note = fmt.Sprintf("%d of %d keys differ.", st.Changes, len(st.Rows))
				out.NoteZH = fmt.Sprintf("%d 项里有 %d 项不同。", len(st.Rows), st.Changes)
			}
			return out
		},
		Apply: func(_ context.Context, _ Env, on bool) error {
			if !on {
				return ErrNoSwitch
			}
			_, err := hooks.ApplyTune()
			return err
		},
		Preview: func(context.Context, Env) string {
			st, err := hooks.InspectTune()
			if err != nil {
				return ""
			}
			var b strings.Builder
			for _, r := range st.Rows {
				want, _ := json.Marshal(r.Want)
				mark := "  "
				if !r.Same {
					mark = "+ "
				}
				fmt.Fprintf(&b, "%s%s = %s\n", mark, r.Key, want)
			}
			return b.String()
		},
	}
}

// claudeDeniedKey holds which of Claude's tools the panel denied, so that
// turning it off removes those and never a deny the person wrote.
const claudeDeniedKey = "messages.claude_denied_by_panel"

// ClaudeDeniedByPanel reads that record.
func ClaudeDeniedByPanel(ctx context.Context, s Store) []string {
	if s == nil {
		return nil
	}
	raw, _ := s.Get(ctx, claudeDeniedKey)
	var out []string
	_ = json.Unmarshal([]byte(raw), &out)
	return out
}

func claudeDeny() Integration {
	return Integration{
		Agent: "claude", Kind: KindDeny,
		Words: Words{
			Title: "Own cross-session tools off", TitleZH: "关掉自带的跨会话工具",
			What:   "SendMessage and ListAgents reach every Claude session here, whatever the project rules.",
			WhatZH: "SendMessage、ListAgents 不受项目规则限制。",
			Cost:   "Denied for every Claude, which also stops it continuing its own subagents.",
			CostZH: "关掉后对所有 Claude 生效，子 agent 也不能续接。",
		},
		Inspect: func(ctx context.Context, env Env) Status {
			path, _ := hooks.ClaudeSettingsPath()
			out := Status{State: Off, Files: nonEmpty(path)}
			denied, err := hooks.ClaudeOwnToolsDenied()
			if err != nil {
				return Status{State: Broken, Files: out.Files, Error: err.Error()}
			}
			mine := ClaudeDeniedByPanel(ctx, env.Store)
			switch {
			case len(denied) == len(hooks.ClaudeOwnTools):
				out.State = On
				if len(mine) == 0 {
					out.Note, out.NoteZH = "You denied these yourself; the panel does not remove them.", "这是你自己写的 deny，面板不会删。"
				}
			case len(denied) > 0:
				out.State = Stale
				out.Note = "Only " + strings.Join(denied, ", ") + " is denied."
				out.NoteZH = "只关了 " + strings.Join(denied, "、") + "。"
			}
			return out
		},
		Apply: func(ctx context.Context, env Env, on bool) error {
			if env.Store == nil {
				return fmt.Errorf("agentkit: no store to remember what the panel denied")
			}
			mine := ClaudeDeniedByPanel(ctx, env.Store)
			if on {
				added, err := hooks.DenyClaudeOwnTools()
				if err != nil {
					return err
				}
				for _, a := range added {
					if !slices.Contains(mine, a) {
						mine = append(mine, a)
					}
				}
				b, _ := json.Marshal(mine)
				return env.Store.Set(ctx, claudeDeniedKey, string(b))
			}
			if err := hooks.AllowClaudeOwnTools(mine); err != nil {
				return err
			}
			return env.Store.Set(ctx, claudeDeniedKey, "[]")
		},
		Preview: func(context.Context, Env) string {
			return `{ "permissions": { "deny": ["SendMessage", "ListAgents"] } }` + "\n"
		},
	}
}

func nonEmpty(paths ...string) []string {
	out := []string{}
	for _, p := range paths {
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}
