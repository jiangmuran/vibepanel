package httpapi

import (
	"github.com/go-chi/chi/v5"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/jiangmuran/vibepanel/internal/browse"
	"github.com/jiangmuran/vibepanel/internal/fleet"
	"github.com/jiangmuran/vibepanel/internal/git"
	"github.com/jiangmuran/vibepanel/internal/pages"
	"github.com/jiangmuran/vibepanel/internal/plugins"
	"github.com/jiangmuran/vibepanel/internal/resources"
	"github.com/jiangmuran/vibepanel/internal/shareskill"
	"github.com/jiangmuran/vibepanel/internal/store"
	"github.com/jiangmuran/vibepanel/internal/sysmon"
)

// TestTypeScriptRowsMatchWhatIsSent compares the fields the server sends with
// the fields the frontend declares.
//
// wire.ts is written by hand — AGENTS.md says so, and an earlier version of it
// claimed to be generated, which protected nothing while reading as though it
// did. TestTypeScriptStatesMatchTheEnum pins the state enum. Nothing pinned the
// rest of the shape, and the drift it allows is silent in the direction that
// matters: the data arrives from JSON.parse cast to the interface, so a field
// the server has stopped sending is still declared, still type-checks, and is
// `undefined` at runtime.
//
// Written after removing `lastOutputAt` from the wire. Editing wire.ts to match
// was something I had to remember to do, and nothing would have said a word if
// I had not.
func TestTypeScriptRowsMatchWhatIsSent(t *testing.T) {
	const path = "../../web/src/protocol/wire.ts"
	src, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("cannot read %s, so nothing was compared: %v", path, err)
	}

	for _, tc := range []struct {
		name string
		row  any
	}{
		{"Session", store.Session{}},
		{"Project", store.Project{}},
		{"Note", store.Note{}},
		{"Todo", store.Todo{}},
		{"AuditEntry", store.AuditEntry{}},
		{"FileEntry", browse.Entry{}},
		{"ResolvedPath", resolvedPathResponse{}},
		// The largest surface and the last one to be covered. This is what the
		// socket pushes on every change, and it lived in a package the old
		// home of this test could not import without a cycle — so the rows
		// were pinned and the envelope carrying them was not.
		{"PanelState", stateResponse{}},
		{"ArchivedProject", archivedProject{}},
		// Messages between sessions (docs/messages.md). messageView and not
		// store.Message: the view adds the file's path for its recipient.
		{"Message", messageView{}},
		{"MessageGraph", messageGraph{}},
		// The rest of the hand-written surface. These went uncovered only
		// because the test could not see this package from where it lived;
		// none of them is less hand-written than the rows above.
		{"AuthState", authState{}},
		{"SettingsInfo", settingsResponse{}},
		// Absent from SettingsInfo outside a fleet, so pinned on its own:
		// omitempty would hide a renamed field from the row above.
		{"FleetInfo", fleetInfo{}},
		{"FleetLine", fleet.Line{}},
		// The update surface. The job is what a page reloaded mid-update
		// reads to know why its socket is about to close, and a stage the
		// server sends that wire.ts does not know is a bar that never moves.
		{"UpdateStatus", updateStatus{}},
		{"UpdateJob", updateJob{}},
		// The response, not hooks.Status: the settings page reads one object,
		// and the field that says which agents it offers is added here rather
		// than in a package that has no database to read it from.
		{"HookStatus", hookStatusResponse{}},
		{"ShareSkillStatus", shareskill.Status{}},
		{"ShareSkillAgent", shareskill.AgentStatus{}},
		{"FileListing", browse.Listing{}},
		{"SystemSample", sysmon.Sample{}},
		// The per-session and per-process usage the monitor's detail view
		// draws. Uncovered until Top was added to it, for no better reason
		// than nobody had touched this response since the pinning above
		// was written.
		{"UsageSample", usageResponse{}},
		{"SessionUsage", sysmon.Usage{}},
		{"ProcUsage", sysmon.ProcUsage{}},
		{"Passkey", store.Credential{}},
		// Launch profiles. The one row in the panel that can hold somebody
		// else's credential, so a field this side sends and wire.ts does not
		// declare is a field nobody reviewing the TypeScript would know had
		// started leaving the machine.
		{"LaunchProfile", store.LaunchProfile{}},
		{"LaunchEnvVar", store.LaunchEnvVar{}},
		// The share-link surface. The sections are the definition of what a
		// read-only link discloses, and a field the server sends that wire.ts
		// does not declare is a field nobody reviewing the TypeScript would
		// know had been added. The snapshot around them is pinned to
		// vibepanel.d.ts by TestTheSDKTypesMatchTheSnapshot instead.
		{"ShareLink", store.ShareLink{}},
		// Plugins. The row and the detail are what the plugins page draws;
		// the screen is the install screen, whose lines are the permission
		// decision, so a field added to a line that wire.ts does not know is
		// a thing the screen would not draw.
		{"PluginRow", PluginRow{}},
		{"PluginDetail", PluginDetail{}},
		{"PluginVersion", store.PluginVersion{}},
		{"PluginThemeRow", pluginThemeRow{}},
		{"PluginSecretRow", pluginSecretRow{}},
		{"PluginLine", plugins.Line{}},
		{"PluginScreen", plugins.Screen{}},
		{"PluginFieldSpec", plugins.FieldSpec{}},
		{"PluginSettings", pluginSettingsBody{}},
		{"PluginManifest", plugins.Manifest{}},
		{"PluginPanelSpec", plugins.PanelSpec{}},
		{"PluginRungs", plugins.Rungs{}},
		{"PluginText", plugins.Text{}},
		{"PluginSourceRow", pluginSourceRow{}},
		{"PluginProcessStatus", pluginProcessStatus{}},
		{"PluginAccessToken", store.PluginAccessToken{}},
		{"PluginDownloadRow", pluginDownloadRow{}},
		{"SessionNotice", sessionNoticeEvent{}},
		{"SessionAttachment", attachmentRow{}},
		{"PluginModule", pluginModule{}},
		{"PluginTemplate", plugins.Template{}},
		{"NewPluginResult", newPluginResult{}},
		{"ShareMachine", shareMachine{}},
		// The moving line beside the machine reading. Uncovered until network
		// rates were added to it, for no better reason than nobody had touched
		// it since the pinning above was written.
		{"ShareTrend", shareTrend{}},
		{"ShareTrendPoint", shareTrendPoint{}},
		{"ShareCounts", shareCounts{}},
		{"ShareProject", shareProject{}},
		{"ShareSession", shareSession{}},
		// The two sections that were added when a wall turned out to be
		// empty because the panel had no history. Pinned for the same reason
		// everything else here is, with one extra: the repository half is the
		// part of this surface that reads somebody's working tree, so a field
		// added to it and not declared in wire.ts is a disclosure nobody
		// reviewing the TypeScript would know had been made.
		{"ShareFlow", shareFlow{}},
		{"ShareFlowTotals", shareFlowTotals{}},
		{"ShareFlowBucket", shareFlowBucket{}},
		{"ShareFeed", shareFeed{}},
		{"ShareFeedEntry", shareFeedEntry{}},
		{"ShareRepo", shareRepo{}},
		{"ShareRepoTotals", shareRepoTotals{}},
		{"ShareRepoDay", shareRepoDay{}},
		{"ShareRepoProject", shareRepoProject{}},
		{"ShareRepoPRs", shareRepoPRs{}},
		{"ShareSpend", shareSpend{}},
		{"ShareSpendTotals", shareSpendTotals{}},
		{"ShareSpendBucket", shareSpendBucket{}},
		{"ShareSpendGroup", shareSpendGroup{}},
		// Share pages, as the settings page and the Preview pane see them. The
		// page's own contract is vibepanel.d.ts, held by
		// TestTheSDKTypesMatchTheSnapshot; these are the owner's side.
		{"SharePage", store.SharePage{}},
		{"SharePageRow", pageRow{}},
		{"SharePageVersion", store.SharePageVersion{}},
		{"SharePageDetail", pageDetail{}},
		{"SharePageManifest", pages.Manifest{}},
		{"SharePageParam", pages.ParamSpec{}},
		{"SharePageViewport", pages.Viewport{}},
		{"SharePageTemplate", pages.Template{}},
		{"SharePageCatalogue", pageCatalogue{}},
		{"SharePageFile", pages.File{}},
		{"SharePageIgnored", pages.Ignored{}},
		{"SharePageProblem", pages.Problem{}},
		{"SharePageChanges", pageChanges{}},
		{"SharePageDraft", pageDraft{}},
		// A page with a backend: docs/page-backend.md.
		{"SharePageCapabilities", pages.Capabilities{}},
		{"SharePageDataSpec", pages.DataSpec{}},
		{"SharePageSourceSpec", pages.SourceSpec{}},
		{"SharePageActionSpec", pages.ActionSpec{}},
		{"SharePageData", pageDataResponse{}},
		{"SharePageSource", pageSourceRow{}},
		{"SharePageServerLogLine", serverLogLine{}},
		{"SharePageSecret", store.PageSecret{}},
		{"SharingSettings", sharingSettingsResponse{}},
		{"ShareAccessIP", store.ShareAccessIP{}},
		{"ShareAccessEvent", store.ShareAccessEvent{}},
		{"ShareAccessStats", shareAccessStatsResponse{}},
		{"ShareOriginProvisionInfo", shareOriginProvisionInfo{}},
		{"ShareOriginCheck", shareOriginCheckResponse{}},
		{"ShareOriginProvisionResult", shareOriginProvisionResult{}},
		// Token usage. Pinned from the first commit rather than after the
		// first drift, because this surface has more fields than anything
		// above it and every one of them is a number somebody will believe.
		// The git tab. Its rows come off a disk rather than out of the
		// database, which does not make them less hand-written on the other
		// side -- a field the server stops sending is a branch name that is
		// `undefined` at runtime and renders as nothing.
		{"GitInfo", gitResponse{}},
		{"GitStatus", git.Status{}},
		{"GitChange", git.Change{}},
		{"GitCommit", git.Commit{}},
		{"GitRemote", git.Remote{}},
		{"GitSession", gitSession{}},
		{"GitHubResult", githubResponse{}},
		{"GitPR", git.PR{}},
		{"TokenUsage", tokenUsageResponse{}},
		{"TokenUsageSource", tokenUsageSource{}},
		{"TokenUsageSession", tokenUsageSession{}},
		{"TokenUsageProject", tokenUsageProject{}},
		{"TokenUsageTool", store.UsageToolTotals{}},
		{"UsageDay", store.UsageDay{}},
		{"UsageModelDay", store.UsageModelDay{}},
		{"UsageTotals", store.UsageTotals{}},
		// Resources. The page acts on these: a kill carries the pid and start
		// the page was shown, and a field renamed on one side is a button that
		// sends undefined.
		{"ResourcesView", resources.View{}},
		{"ResourcePolicy", resources.Policy{}},
		{"ResourceParams", resources.Params{}},
		{"ResourceBounds", resources.Bounds{}},
		{"ResourceIsolation", resources.Isolation{}},
		{"ResourcePool", resources.PoolView{}},
		{"ResourceSession", resources.SessionView{}},
		{"ResourceProc", resources.ProcView{}},
		{"MachineProc", resources.MachineProc{}},
		{"MachineWhere", resources.Where{}},
		{"ResourceAlert", resources.Alert{}},
		{"ResourceAction", resources.Action{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sent := jsonKeys(t, tc.row)
			declared := interfaceFields(t, string(src), tc.name, path)

			missing := difference(declared, sent)
			extra := difference(sent, declared)
			if len(missing) > 0 {
				t.Errorf("wire.ts declares %v on %s, and the server does not send them. "+
					"They are undefined at runtime and nothing type-checks that.", missing, tc.name)
			}
			if len(extra) > 0 {
				t.Errorf("the server sends %v on %s, and wire.ts does not declare them. "+
					"The frontend cannot read a field it has not been told about.", extra, tc.name)
			}
		})
	}
}

// jsonKeys reports the field names a struct sends, read from its tags.
//
// Tags rather than json.Marshal of a zero value, which is what this did
// first. Marshalling drops every `omitempty` field, so adding `omitempty`
// anywhere — a normal thing to do — made this report that "the server does not
// send them" about fields the server sends whenever they are not empty. The
// remedy it named was to delete a correct line from wire.ts.
// Every reason the sessions are not isolated has words on the page. A code the
// page has no entry for is shown as the code itself.
func TestEveryIsolationReasonHasWords(t *testing.T) {
	src, err := os.ReadFile("../../web/src/i18n.ts")
	if err != nil {
		t.Fatal(err)
	}
	for _, code := range resources.Reasons {
		if !strings.Contains(string(src), "'res.why."+code+"':") {
			t.Errorf("no res.why.%s in web/src/i18n.ts", code)
		}
	}
}

func jsonKeys(t *testing.T, v any) []string {
	t.Helper()
	out := collectTags(t, reflect.TypeOf(v))
	if len(out) == 0 {
		t.Fatalf("no json fields found on %T; the reader is reading nothing", v)
	}
	sort.Strings(out)
	return out
}

func collectTags(t *testing.T, rt reflect.Type) []string {
	t.Helper()
	for rt.Kind() == reflect.Pointer {
		rt = rt.Elem()
	}
	if rt.Kind() != reflect.Struct {
		t.Fatalf("not a struct: %s", rt)
	}
	var out []string
	for i := range rt.NumField() {
		f := rt.Field(i)
		if !f.IsExported() {
			continue
		}
		tag, tagged := f.Tag.Lookup("json")
		name, _, _ := strings.Cut(tag, ",")
		if name == "-" && !strings.Contains(tag, ",") {
			continue
		}
		// An embedded struct with no name of its own promotes its fields into
		// the object, which is how the socket's message envelope is built.
		if f.Anonymous && name == "" {
			out = append(out, collectTags(t, f.Type)...)
			continue
		}
		if !tagged || name == "" {
			name = f.Name
		}
		out = append(out, name)
	}
	return out
}

// interfaceFields reads the property names out of one `export interface` block.
func interfaceFields(t *testing.T, src, name, path string) []string {
	t.Helper()
	start := regexp.MustCompile(`(?m)^export interface ` + name + ` \{$`).FindStringIndex(src)
	if start == nil {
		t.Fatalf("no `export interface %s` in %s; the shape of the file changed and this "+
			"test is no longer comparing anything", name, path)
	}
	rest := src[start[1]:]
	end := strings.Index(rest, "\n}")
	if end < 0 {
		t.Fatalf("interface %s in %s is not closed", name, path)
	}
	body := rest[:end]

	// A quoted property name ('zh-CN') is one a Go tag spells with a dash;
	// the quotes come off so the two compare.
	prop := regexp.MustCompile(`(?m)^\s{2}'?([A-Za-z_][A-Za-z0-9_-]*)'?\??:`)
	var out []string
	for _, line := range strings.Split(body, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "//") || strings.HasPrefix(trimmed, "*") || strings.HasPrefix(trimmed, "/*") {
			continue
		}
		if m := prop.FindStringSubmatch(line); m != nil {
			out = append(out, m[1])
		}
	}
	if len(out) == 0 {
		t.Fatalf("no properties found in interface %s; the parser is reading nothing", name)
	}
	sort.Strings(out)
	return out
}

func difference(a, b []string) []string {
	have := make(map[string]bool, len(b))
	for _, s := range b {
		have[s] = true
	}
	var out []string
	for _, s := range a {
		if !have[s] {
			out = append(out, s)
		}
	}
	return out
}

// The fourth constant on the wire, which nothing pinned.
//
// TestBinaryFrameLayoutMatchesTheClient in internal/ws pins three of the four
// constants wire.ts declares. EXIT_VANISHED is the one it does not, for a
// mechanical reason: that test parses `0x..|\d+`, which cannot match `-1`, and
// compares as uint64, while this value is a store constant. Here instead,
// where store is already imported and wire.ts is already read.
//
// What drift there does is not subtle, and it already happened once. The
// frontend treats any non-zero exit status that is not EXIT_VANISHED as a
// crash -- Sidebar.tsx counts those for the project summary -- so a session
// whose tmux session merely disappeared would be reported as having crashed,
// with a badge reading a number no process could have returned. wire.ts's own
// comment describes the first version doing exactly that: "a badge reading
// 'exit -1', a tooltip promising 'the process exited with status -1', and a
// project summary that counted it as a crash".
func TestExitVanishedMatchesTheStore(t *testing.T) {
	const path = "../../web/src/protocol/wire.ts"
	src, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("cannot read %s: %v", path, err)
	}
	// The leading minus is the point: a pattern without it silently matches
	// the `1` and reports agreement, which is worse than not testing at all.
	m := regexp.MustCompile(`EXIT_VANISHED\s*=\s*(-?\d+)`).FindStringSubmatch(string(src))
	if m == nil {
		t.Fatalf("EXIT_VANISHED is not declared in %s", path)
	}
	got, perr := strconv.ParseInt(m[1], 10, 64)
	if perr != nil {
		t.Fatalf("EXIT_VANISHED = %q: %v", m[1], perr)
	}
	if got != store.ExitStatusVanished {
		t.Errorf("EXIT_VANISHED is %d in %s and %d in store; a session whose tmux session "+
			"vanished will be counted as a crash and shown a status no process could return",
			got, path, store.ExitStatusVanished)
	}
}

// Every audit event this server can write, spelled out.
//
// The field is what `GROUP BY event` groups on -- the query the runbook hands
// an operator asking "is somebody hammering this panel" -- what the settings
// page lists, and what a fail2ban rule matches. So the names are an interface,
// and pairs that belong together have to share a prefix: login / login.failed,
// setup.completed / setup.rejected, passkey.registered / passkey.removed.
//
// `password_changed` and `password_change_refused` did not, which is the one
// pair a reader most wants together. They are `password.changed` and
// `password.change_refused` now, and migration v7 renames the rows already
// written -- a history spelled two ways is worse than either spelling, because
// the group-by the rename exists to fix would still return two rows for one
// thing.
//
// An explicit list rather than a pattern, for the same reason openRoutes is a
// list: a pattern says the shape is plausible, and a list makes adding one an
// edit somebody has to look at.
func TestEveryAuditEventIsAccountedFor(t *testing.T) {
	want := map[string]bool{
		"blocked":         true,
		"hooks.installed": true,
		"hooks.removed":   true,
		// Same file as hooks.installed and hooks.removed, so the same prefix:
		// "what did the panel write into an agent's configuration" is one
		// question and one GROUP BY.
		"hooks.tuned":             true,
		"shareskill.installed":    true,
		"shareskill.removed":      true,
		"panel.restarted":         true,
		"env.changed":             true,
		"hook.rejected":           true,
		"login":                   true,
		"login.failed":            true,
		"passkey.clone_warning":   true,
		"passkey.register.failed": true,
		"passkey.registered":      true,
		"passkey.removed":         true,
		"password.change_refused": true,
		"password.changed":        true,
		// An account and the profiles that use it are separate lists on the
		// settings page, so they are separate prefixes.
		"claude_account.created": true,
		"claude_account.deleted": true,
		"claude_account.renamed": true,
		"profile.created":        true,
		"profile.deleted":        true,
		"profile.updated":        true,
		"profile.restored":       true,
		"setup.completed":        true,
		// Sharing a session with a person (docs/collab.md). One prefix for
		// everything about seats, the owner's decisions and the guest's
		// actions alike: "what did the people I shared with do" is one
		// GROUP BY. The guest's rows carry the seat and what was typed.
		"collab.invited":        true,
		"collab.claimed":        true,
		"collab.claim_failed":   true,
		"collab.level_changed":  true,
		"collab.revoked":        true,
		"collab.keys":           true,
		"collab.proposed":       true,
		"collab.approved":       true,
		"collab.rejected":       true,
		"collab.sent":           true,
		"collab.typing":         true,
		"collab.takeover_asked": true,
		"collab.takeover_allow": true,
		"collab.takeover_deny":  true,
		"collab.takeover_end":   true,
		"share.created":         true,
		"share.locked":          true,
		"share.rejected":        true,
		"share.revoked":         true,
		"share.unlocked":        true,
		"share.updated":         true,
		// What a link draws and its page's settings on it. `share.` rather
		// than `page.`: the question they answer is "what did this screen
		// start showing", which is a question about the link.
		"share.page_changed":   true,
		"share.params_changed": true,
		"share.page_trial":     true,
		// A link's address replaced, and a link made able to write page data.
		"share.rotated":             true,
		"share.interactive_changed": true,
		// Panel-wide sharing settings: visitor writes switch and dedicated share origin.
		"sharing.visitor_writes":     true,
		"sharing.origin_changed":     true,
		"sharing.origin_provisioned": true,
		// The check connects out to a name somebody typed, and a provision
		// rewrites the web server's configuration and asks a CA for a
		// certificate: every attempt is a row, the refused and the failed
		// ones included, each naming the host and what came of it.
		"sharing.origin_checked":           true,
		"sharing.origin_provision_refused": true,
		"sharing.origin_provision_failed":  true,
		// A page's own data changed by its owner or through an admin page.
		"page.data_changed": true,
		// A visitor action run through a link, coalesced per minute; a grant
		// presented after it ended.
		"share.action":        true,
		"page.admin_rejected": true,
		// What a page's sources may reach and with what: the owner's
		// decisions, audited by name and never by value.
		"page.hosts_changed":  true,
		"page.secret_set":     true,
		"page.secret_deleted": true,
		// A page's own history, which is a question about the page.
		"page.created":     true,
		"page.published":   true,
		"page.rolled_back": true,
		// A page's directory written back from its published version.
		"page.restored": true,
		// Where new pages go, and a page that arrived as a zip.
		"page.root_changed": true,
		"page.imported":     true,
		// A link a build with boards handed out, pointed at a page at startup.
		// No user and no address: nobody asked, the upgrade did.
		"share.converted":       true,
		"page.moved":            true,
		"page.deleted":          true,
		"token.created":         true,
		"token.revoked":         true,
		"device.removed":        true,
		"device.removed_others": true,
		// Messages between sessions (docs/messages.md): one prefix, so "who
		// wrote to whom, and what was refused" is one GROUP BY. Byte counts,
		// never the words.
		"message.sent":     true,
		"message.nudged":   true,
		"message.woke":     true,
		"message.refused":  true,
		"message.rejected": true,
		"message.block":    true,
		"message.rule":     true,
		"message.link":     true,
		"message.intro":    true,
		// Asking to type into another session, and the owner's answer.
		// What was typed is session.input, with the asker and who said yes.
		"input_request.asked":        true,
		"input_request.allowed":      true,
		"input_request.allowed_pair": true,
		"input_request.denied":       true,
		"input_request.expired":      true,
		"input_request.revoked":      true,
		// The settings page's Session messages: what it wrote into Codex's
		// config.toml and Claude Code's settings.json, and took back.
		"agents.integration_on":  true,
		"mount.started":          true,
		"mount.served":           true,
		"mount.ended":            true,
		"agents.integration_off": true,
		"update.installed":       true,
		// Written when somebody authorises the upgrade of a binary this panel
		// does not own. The same prefix as update.installed on purpose: "what
		// has this panel replaced itself with, and who said so" is one
		// question and one GROUP BY.
		"update.elevated":        true,
		"update.elevate_refused": true,
		"webhooks.changed":       true,
		"setup.rejected":         true,
		// Written when somebody finishing setup ratifies the name their
		// browser is on. `origin.` rather than `setup.`, even though it can
		// only happen during setup: the question an operator brings to this
		// row is "which names may write to my panel", and the answer has to
		// group with whatever else ever changes that -- not with the two rows
		// about whether an account got created.
		"origin.trusted":   true,
		"timezone.changed": true,
		"session.origin":   true,
		// The chat bridge. One prefix for everything a phone caused or the
		// Chat page changed, so "what did the chat do" is one GROUP BY. The
		// bridge's own rows (chat.in, chat.send, chat.approved, chat.denied,
		// chat.interrupt, chat.image, chat.stranger, chat.paired, chat.intent,
		// chat.ask) reach the log through a function the server hands it, so
		// the scan below cannot see them; these four are the handlers' own.
		"chat.tools.rejected": true,
		// Plugins: docs/plugins.md §6. One prefix for everything the owner
		// decided about a plugin -- arrived, installed, upgraded, switched,
		// granted, configured, removed -- so "what did I let this plugin do"
		// is one GROUP BY. A secret is audited by name and never by value.
		"plugin.imported":            true,
		"plugin.installed":           true,
		"plugin.updated":             true,
		"plugin.enabled":             true,
		"plugin.disabled":            true,
		"plugin.removed":             true,
		"plugin.permissions_changed": true,
		"plugin.settings_changed":    true,
		"plugin.secret_set":          true,
		"plugin.secret_deleted":      true,
		// Dev mode switched; a frame credential presented after it ended.
		"plugin.dev":     true,
		"plugin.created": true,
		// Text typed into a session from the API: the CLI's `session send`.
		"session.input": true,
		// A session saying what it is up to, and a token that was not its own.
		"session.info":     true,
		"me.rejected":      true,
		"session.said":     true,
		"session.notified": true,
		"session.sent":     true,
		// The door on the panel's port: a token minted or revoked, the
		// owner's cross-origin list changed.
		"plugin.token_created":   true,
		"plugin.token_revoked":   true,
		"plugin.origins_changed": true,
		// Declared downloads: asked for, ready, failed, removed.
		"plugin.download":         true,
		"plugin.download_ready":   true,
		"plugin.download_failed":  true,
		"plugin.download_removed": true,
		"plugin.rejected":         true,
		// An inbound call that failed its signature check.
		"plugin.inbound_rejected": true,
		// A process stopped after the failure cap; the owner restarting one.
		"plugin.crashed":           true,
		"plugin.process_restarted": true,
		// A plugin typing into a terminal: the red capability, every use.
		"plugin.input": true,
		// The panel-wide switch for rung-4 modules.
		"plugins.unsandboxed": true,
		"chat.channel":        true,
		"chat.assistant":      true,
		"chat.peer":           true,
		// Memory. The governor's own rows (resources.kill, .freeze, .thaw and
		// the .auto forms) reach the log through AuditResources, which the
		// scan cannot see; these two are the handlers'.
		"resources.policy":       true,
		"resources.boost":        true,
		"resources.boost_ended":  true,
		"resources.project_end":  true,
		"resources.kill_refused": true,
		// Throwaway workspaces: made, thrown away, and the one refusal that
		// matters (a project that is not one) under the same prefix.
		"ephemeral.created":   true,
		"ephemeral.destroyed": true,
		"ephemeral.idle_set":  true,
		"ephemeral.kept":      true,
		// The pasted directory's age rule and what it removed.
		"paste.keep_set":  true,
		"storage.changed": true,
		"paste.pruned":    true,
		"chat.consent":    true,
		"chat.alerts":     true,
		// Hiding a project and bringing it back, by hand or by the idle rule,
		// and the setting that turns the rule on. One prefix, so a GROUP BY
		// answers "what happened to my projects".
		"project.archived":      true,
		"project.archived_idle": true,
		"project.restored":      true,
		"project.archive_idle":  true,
		// A text file saved from the viewer's editor.
		"files.write": true,
		// The whole-host routes under /api/fs: a read of a file outside every
		// project, and a download of one, coalesced per file per minute.
		"files.read":     true,
		"files.download": true,
		// Share-link password protection and session revocation.
		"sharing.password_set":         true,
		"sharing.password_cleared":     true,
		"sharing.password_applied_all": true,
		"sharing.sessions_revoked":     true,
		"share.access_changed":         true,
		"share.sessions_revoked":       true,
		"share.unlock_failed":          true,
	}

	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]bool{}
	re := regexp.MustCompile(`\.audit(?:FromOutside)?\([^,]+,\s*"([a-z][a-z._]*)"`)
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		src, rerr := os.ReadFile(f)
		if rerr != nil {
			t.Fatal(rerr)
		}
		for _, m := range re.FindAllStringSubmatch(string(src), -1) {
			found[m[1]] = true
		}
	}
	if len(found) < 10 {
		t.Fatalf("only found %d audit events in the source (%v); the pattern has stopped "+
			"matching and this test is checking nothing", len(found), found)
	}

	for e := range found {
		if !want[e] {
			t.Errorf("the server writes audit event %q and this list does not have it. If it is "+
				"new, check it shares a prefix with its pair -- that prefix is what GROUP BY "+
				"and a fail2ban rule work on.", e)
		}
	}
	for e := range want {
		if !found[e] {
			t.Errorf("this list has %q and nothing writes it any more", e)
		}
	}
}

// Every route the panel serves is written down in docs/api.md.
//
// The API is offered as something to build against, which makes the document a
// promise rather than a description. Two ways it rots: an endpoint is added and
// the page is not, so the thing an agent needs is undiscoverable; or an endpoint
// is removed and the page still describes it, which is worse, because somebody
// writes code against a paragraph.
//
// The same shape as the runbook and doctor, the state enum and its three
// mirrors, and wire.ts: a definition with a copy somewhere no compiler looks.
func TestTheAPIDocCoversEveryRoute(t *testing.T) {
	ts, srv := newTestServer(t)
	_ = ts

	doc, err := os.ReadFile("../../docs/api.md")
	if err != nil {
		t.Fatalf("read the API doc: %v", err)
	}
	text := string(doc)

	routes := map[string]bool{}
	err = chi.Walk(srv.Routes().(chi.Routes),
		func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
			// The static frontend and the method-fanout chi generates for the
			// WebSocket are not API surface. `/ws` itself is, and is listed.
			if !strings.HasPrefix(route, "/api/") && route != "/ws" {
				return nil
			}
			if route == "/ws" && method != http.MethodGet {
				return nil
			}
			// chi reports a trailing slash on some groups; the doc writes the
			// path the way a caller types it.
			route = strings.TrimSuffix(route, "/")
			routes[method+" "+route] = true
			return nil
		})
	if err != nil {
		t.Fatalf("walk: %v", err)
	}
	if len(routes) < 20 {
		t.Fatalf("only found %d API routes (%v); the walk has stopped matching and this test "+
			"is checking nothing", len(routes), routes)
	}

	// The doc's headings, parsed once. A query string is how a caller uses the
	// endpoint and is not part of the route, so it comes off here rather than
	// being special-cased at each comparison -- which is what the first version
	// did, and it reported four documented endpoints as missing.
	documented := map[string]bool{}
	for _, line := range strings.Split(text, "\n") {
		if !strings.HasPrefix(line, "### `") {
			continue
		}
		entry := strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(line), "### `"), "`")
		if i := strings.Index(entry, "?"); i >= 0 {
			entry = strings.TrimSpace(entry[:i])
		}
		if entry != "" {
			documented[entry] = true
		}
	}

	var missing []string
	for r := range routes {
		if !documented[r] {
			missing = append(missing, r)
		}
	}
	sort.Strings(missing)
	if len(missing) > 0 {
		t.Errorf("docs/api.md does not mention %v. The API is offered as something to build "+
			"against, so an endpoint missing from it is one nobody can find.", missing)
	}

	// And the other direction: a heading for a route that no longer exists.
	for entry := range documented {
		if routes[entry] {
			continue
		}
		t.Errorf("docs/api.md documents %q and the router has no such route; somebody will "+
			"write code against that paragraph", entry)
	}
}

// The API doc named a request field that does not exist.
//
// `PUT /api/projects/{id}/notes` takes `baseRev`; the doc said `rev`, which is
// what the *response* calls the same number. Anyone building against the page
// got a 400. TestTheAPIDocCoversEveryRoute did not see it, and could not: it
// compares routes, and this was a field name inside one.
//
// Pinned narrowly rather than by a scheme for checking every documented field
// against every struct tag. The asymmetry is the thing that goes wrong here --
// read `rev`, send `baseRev` -- and a test that says so by name is worth more
// than a general one that would have passed anyway, since `rev` is a real tag
// on the response.
func TestTheNotesRequestFieldIsDocumentedByItsRealName(t *testing.T) {
	doc, err := os.ReadFile(filepath.Join("..", "..", "docs", "api.md"))
	if err != nil {
		t.Fatalf("read docs/api.md: %v", err)
	}
	text := string(doc)

	// The name the handler actually decodes, taken from the struct rather than
	// written out here, so renaming the field fails this instead of drifting.
	field := jsonTagOf(t, putNoteRequest{}, "BaseRev")
	if !strings.Contains(text, "`"+field+"`") {
		t.Errorf("docs/api.md never mentions %q, which is the field PUT notes decodes", field)
	}
	if strings.Contains(text, `"content": "...", "rev"`) {
		t.Error(`docs/api.md describes the notes request as taking "rev"; that is the ` +
			`response field name, and the server rejects it as unknown`)
	}
}

// jsonTagOf reads the json name of one field, so a test can assert about the
// wire name without repeating it.
func jsonTagOf(t *testing.T, v any, field string) string {
	t.Helper()
	f, ok := reflect.TypeOf(v).FieldByName(field)
	if !ok {
		t.Fatalf("%T has no field %s", v, field)
	}
	return strings.Split(f.Tag.Get("json"), ",")[0]
}

// Every kind of line the install screen can carry is one the page draws.
// The page groups lines by kind under HEADINGS and drops the rest, so a
// kind added in Go and not there is a sentence the owner is never shown.
func TestTheInstallScreenDrawsEveryLineKind(t *testing.T) {
	src, err := os.ReadFile(filepath.Join("..", "..", "web", "src", "components", "plugins", "screen.ts"))
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`export const HEADINGS = \[([^\]]*)\]`).FindSubmatch(src)
	if m == nil {
		t.Fatal("no HEADINGS in screen.ts; the shape of the file changed")
	}
	var headings []string
	for _, q := range regexp.MustCompile(`'([a-z]+)'`).FindAllSubmatch(m[1], -1) {
		headings = append(headings, string(q[1]))
	}
	if !reflect.DeepEqual(headings, plugins.LineKinds()) {
		t.Errorf("screen.ts HEADINGS = %v, Go LineKinds = %v: a kind missing from the page is a line nobody sees", headings, plugins.LineKinds())
	}
}
