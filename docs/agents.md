# What the panel writes into agents

Several features need something in a coding agent's own configuration:
state reporting needs hooks, session messages need an MCP server in Codex
and, if you want project isolation to hold for Claude Code too, two of its
tools denied. Share pages need a skill, and the panel has a few Claude Code
settings it recommends. Each of these used to be its own settings section,
with its own status shape and its own word for "installed". This is the one
list that replaced them.

## The list

`internal/agentkit` holds it. An **integration** is one thing the panel can
write into one agent:

| kind | what it is | agents |
|---|---|---|
| `state` | hooks, or the panel's own plugin or extension file, that report working / waiting / done | claude, codex, kimi, zcode, agy, opencode, pi, omp |
| `talk` | the panel's answer to those hooks reaching the model (who the session is, new messages, a queued message at a turn's end). Writes nothing; on exactly when `state` is | claude, codex, pi, omp |
| `mcp` | `vibepanel me mcp` registered as an MCP server | codex |
| `skill` | the share skill or plugin | claude, codex, agy, dsh |
| `tune` | recommended keys in the agent's settings. One-way: it replaces values, and the old ones are in the backup | claude |
| `deny` | one of the agent's own features turned off (Claude Code's `SendMessage`, `ListAgents`) | claude |

Each integration carries:

- **words** in English and 简体中文: a title, one sentence on what it does,
  and one on what it costs when the cost is a decision. The prose budget
  that holds the page's strings (`web/src/i18n.prose.test.ts`) holds these
  too, in `TestEveryIntegrationHasWords`.
- **Inspect**, which reads the files and never writes. It returns a status
  in one vocabulary.
- **Apply**, which writes the panel's part or takes it out. It is missing
  for `talk`.
- **Preview**, the exact text Apply would write, shown before it does.

The writes themselves stay where they were, in `internal/hooks` and
`internal/shareskill`. Each knows its own file format and has been measured
against its agent. The registry is the contract around them.

### States

| state | shape | meaning |
|---|---|---|
| `on` | check | what the panel would write is there |
| `off` | hollow circle | nothing of the panel's is there |
| `stale` | triangle | the panel's is there and is not what this build writes: some events missing, another binary named, an older skill |
| `foreign` | triangle | something the panel did not write is where the panel's would go. The panel refuses to touch it (409) and says whose it is |
| `blocked` | triangle | written, and the agent will not run it until a person acts in the agent (Codex's `/hooks` trust) |
| `follows` | arrow | no switch of its own (`talk`) and not on yet |
| `broken` | triangle | the file could not be read |

Each state has a shape as well as a colour (red line 4), and a word beside
the shape.

### Rules every write keeps

- An existing file is backed up before it changes. A file the panel owns
  outright (the opencode plugin, the pi/omp extension, the skill
  directory) has nothing of yours in it to back up.
- Turning off removes only what the panel wrote. For `deny`, the panel
  records which tools it added (`messages.claude_denied_by_panel`), so a
  deny you wrote yourself stays.
- A foreign entry is refused, never merged.
- Every file an integration names is in fleet's `panelWrites`, so an
  instance never shares it by link (red line 11).
  `TestEveryAgentFileThePanelWritesIsInPanelWrites` reads the list to check
  this. It found `.config/opencode/plugin/vibepanel.js` missing on its
  first run. The share skill is the one exemption, and the reason is the
  mode list: a home file is shared only `read` or `seed`, so a shared
  skills directory makes the instance's install fail rather than write
  into another instance's tree.

## What actually reported

A file that says "installed" is not a hook that runs. Red line 3 describes
how that drift stays silent: the settings page used to report hooks as
installed because it read the configuration. So each agent's card also
says how many of its running sessions there are, and how many of them a
hook has reached (`Detector.LastHook`). "2 running, 1 not reporting until
restarted" is the line that explains a state still being guessed.

## Surfaces

- **`/agents`**, a page of its own, framed like the sharing page. One card
  per agent found on this machine (its command on `PATH`, or its
  configuration directory in the home). The rest fold under one line.
  Every write opens a review first: the files, the cost, and the exact
  text. Turning off asks once.
- **Settings → Agents** is one line per agent with a shape per
  integration, and a link to the page. It keeps the section id
  `reporting`, so the "states are being guessed" notice and the tour still
  land on something.
- **`vibepanel agents`** lists, and `on` / `off <agent>/<kind>` switches.
  `vibepanel agents off --all` takes back every integration that can come
  back, without the panel running. One-way ones are left alone. It works
  on the files and the database directly, like `hook remove`, because the
  times you need it are the times the panel will not start.
- **API**: `GET /api/settings/agents`,
  `GET /api/settings/agents/{agent}/{kind}` (the preview),
  `POST /api/settings/agents/{agent}/{kind}` `{on}`. These are owner
  routes, like every other route that edits a file in somebody's home.
  Audited as `agents.integration_on` / `agents.integration_off`.

The old routes `/api/settings/hooks`, `/settings/tune` and
`/settings/share-skill` are still there. The first-run tour and
`vibepanel tune` use them. `/settings/message-tools` was folded in a day
after it shipped.

## Adding one

1. Write the file handling where the format lives (`internal/hooks` for
   an agent's settings), with a test that installs into a throwaway home
   and takes it out again.
2. Add an entry to `agentkit.All()`, with its words in both languages.
3. Put its file in `panelWrites` (`internal/fleet/host.go`). The fleet
   test fails until you do.
4. `TestEveryIntegrationGoesOnAndComesOff` drives it on and off. Run
   `make agents-check` to see it on the page.

What may not be added: a write that is not on this list. That is a file in
somebody's home that no page shows and no `off --all` takes back.
