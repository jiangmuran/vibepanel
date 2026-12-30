// Package tmux is a thin, typed wrapper over the tmux(1) CLI.
//
// Why tmux at all: it is the only piece of this system that must outlive the
// vibepanel process. The Go server is a client that attaches; when it restarts
// (upgrade, crash, `systemctl restart`) every agent keeps running because the
// processes are children of the tmux server, not of us. Owning the PTYs
// directly would mean a restart kills every session — which is exactly the
// failure this project exists to avoid.
package tmux

import (
	"bytes"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Config is the tmux configuration the panel runs its server with. See the
// file itself for why each option is load-bearing.
//
//go:embed vibepanel.conf
var Config []byte

// fieldSep separates fields inside a single -F format line.
//
// U+241F SYMBOL FOR UNIT SEPARATOR -- the printable picture of the character,
// not the character. A pane title or a working directory can legally contain
// spaces, tabs, colons and pipes, so every "obvious" separator is a parsing bug
// waiting for the first path with a space in it. Any value that could contain
// this one is scrubbed of it by scrubbed() below, so it cannot appear except
// where this puts it.
//
// It was the real ASCII Unit Separator, 0x1F, and that broke every tmux before
// 3.5. Measured against tmux 3.4, which is what Ubuntu 24.04 LTS ships:
//
//	3.6:  "vp_p\x1f/some/path\x1fEND"
//	3.4:  "vp_p\\037/some/path\\037END"
//
// Old tmux escapes non-printable bytes in its own output as octal, so the
// separator arrived as the four characters \, 0, 3, 7 and Split found one
// field where thirteen were expected. Every symptom named something else:
// sessions missing from the listing, panes that never started their command,
// "expected 13 fields, got 1".
//
// Unescaping it back is not an option, because the escaping is not reversible:
// 3.4 does not escape backslash, so a directory genuinely named `lit\037here`
// and an escaped separator are the same eight characters. `mkdir` is all it
// takes to make a running session vanish, which is the exact failure the
// separator was chosen to avoid in the first place.
//
// So the separator has to be something tmux never escapes. Multi-byte UTF-8
// passes through both versions untouched, and this codepoint says what it is.
const fieldSep = "\u241f"

// ErrNoServer means no tmux server is listening on our socket. It is a normal
// startup condition (nothing created yet), not a failure — callers should treat
// it as "zero sessions" rather than propagating it to the user.
var ErrNoServer = errors.New("tmux: no server running on socket")

// ErrNoSession means the named session does not exist.
var ErrNoSession = errors.New("tmux: session not found")

// Client talks to one tmux server, identified by its socket name.
type Client struct {
	// Socket is the -L socket name. vibepanel uses a dedicated one so that it
	// can never enumerate, resize or kill sessions belonging to the user's own
	// interactive tmux (or to any other tool on the box).
	Socket string

	// ConfigPath is the -f config file, written by EnsureServer.
	ConfigPath string

	// Bin is the tmux executable; overridable for tests and odd installs.
	Bin string

	// AfterStart runs once a server this client started is up, before any
	// session is created in it. It is where the server is moved into the
	// sessions' own cgroup (internal/resources): a pane forked before the move
	// would be born in the panel's cgroup, and the memory it touched there
	// stays charged to the panel after it is moved.
	AfterStart func(ctx context.Context, serverPID int)

	// AfterCreate runs once a pane has been created or respawned, with its
	// process. Same reason as AfterStart, one level down: a session's agent
	// allocates most of its startup memory in its first second, and whatever
	// cgroup it is in for that second keeps the charge.
	AfterCreate func(name string, panePID int, paneID string)

	// logger hears about listing lines that could not be read; nil is
	// silent. Set with SetLogger, atomically because the poller sets it while
	// handlers may already be listing.
	logger atomic.Pointer[slog.Logger]
	// skipWarned is whether that has been said once already: the poller lists
	// every two seconds, and a line that cannot be read now will not be
	// readable on the next tick either.
	skipWarned atomic.Bool
}

// SetLogger gives the client somewhere to say what it could not read.
func (c *Client) SetLogger(l *slog.Logger) { c.logger.Store(l) }

// New returns a Client for the given socket, keeping its config file in dir.
func New(socket, dir string) *Client {
	return &Client{
		Socket:     socket,
		ConfigPath: filepath.Join(dir, "tmux.conf"),
		Bin:        "tmux",
	}
}

// args prefixes the socket and config flags onto a command.
//
// -f is passed on every call even though tmux only reads it when the server
// starts. That way whichever command happens to be first also brings the
// server up correctly — there is no ordering rule for callers to get wrong.
//
// -u is passed on every call because without it tmux decides from LANG and
// LC_* whether it may write UTF-8, and the panel's output format is separated
// by U+241F. Measured in the shipped alpine image, which sets no locale, on
// tmux 3.5a: `list-sessions` printed `vp_…_sh` where the separator should
// have been, every line failed to parse, and the poller marked every live
// session as vanished within a second of its creation. A systemd unit started
// with no LANG is the same environment. This host's tmux 3.6 on glibc kept the
// separator either way, which is why nothing here noticed. -u also makes an
// attached client draw non-ASCII instead of underscores, which is what the
// browser terminal expects.
func (c *Client) args(rest ...string) []string {
	a := make([]string, 0, len(rest)+5)
	a = append(a, "-u", "-L", c.Socket)
	if c.ConfigPath != "" {
		a = append(a, "-f", c.ConfigPath)
	}
	return append(a, rest...)
}

// target renders a session name as an exact-match tmux target.
//
// The leading '=' disables tmux's default prefix matching. Without it a target
// of "vp_ab" also matches a session named "vp_abcd", so a kill aimed at one
// session can land on a different one — silently, and only once two generated
// names happen to share a prefix. The trailing ':' selects the session's
// current window, which is what every pane-scoped command here wants.
func target(name string) string { return "=" + name + ":" }

// sessionTarget is the exact-match form for session-scoped commands.
//
// It deliberately omits the ':' window suffix that target() appends. Asking for
// a window of a session that does not exist makes tmux fail with "no current
// target" instead of "can't find session", which turns an ordinary "does this
// exist?" check into an unrecognised error.
func sessionTarget(name string) string { return "=" + name }

// Paste delivers text to a pane the way a paste arrives, not the way typing
// does.
//
// The difference is bracketed paste. A multi-line block written byte by byte
// into the PTY is indistinguishable from someone typing three lines and
// pressing Enter three times, so a shell runs each line and an agent acts on
// the first sentence before it has read the last. Wrapped in ESC[200~ / ESC[201~
// the same block is one submission.
//
// The wrapping cannot be done blind: an application that has not asked for
// bracketed paste receives the markers as literal garbage. tmux knows which
// panes asked, because it tracks the mode for each of them, and `paste-buffer
// -p` brackets only when the target pane wants it. Delegating that is the
// whole reason this goes through tmux rather than through the PTY.
//
// `-d` deletes the buffer afterwards: the text is somebody's prompt, and the
// paste buffer is shared with anything else on this socket.
func (c *Client) Paste(ctx context.Context, name, text string) error {
	buf := fmt.Sprintf("vibepanel-paste-%d-%d", os.Getpid(), pasteSeq.Add(1))
	if _, err := c.runStdin(ctx, text, "load-buffer", "-b", buf, "-"); err != nil {
		return err
	}
	if _, err := c.run(ctx, "paste-buffer", "-d", "-p", "-b", buf, "-t", target(name)); err != nil {
		// `-d` only deletes on success, and the name is nobody else's, so a
		// pane that went away between the two commands would leave somebody's
		// prompt sitting in the socket's buffer list — one entry per failure,
		// visible to anything else on this socket.
		_, _ = c.run(context.WithoutCancel(ctx), "delete-buffer", "-b", buf)
		return err
	}
	return nil
}

// Keys presses keys in a pane, in tmux's own key names: "Enter", "Escape",
// "C-c", "y", "1".
//
// The counterpart to Paste for the one thing paste cannot do. An agent at a
// permission prompt is reading single keystrokes, and a paste of "y" arrives
// wrapped in bracketed-paste markers on the panes that asked for them, which
// is exactly the panes an agent's TUI is. send-keys types them as a keyboard
// would. Nothing here interprets the names: a caller that passes "rm -rf" gets
// the letters typed and no Enter, which is why the tool profiles in
// internal/chat hold the names rather than callers building them.
func (c *Client) Keys(ctx context.Context, name string, keys ...string) error {
	if len(keys) == 0 {
		return nil
	}
	// "--" so a key that starts with a dash is a key, not a send-keys flag:
	// the names come from a settings row, and "-R" is a valid one.
	args := append([]string{"send-keys", "-t", target(name), "--"}, keys...)
	_, err := c.run(ctx, args...)
	return err
}

// pasteSeq names each paste's buffer after itself.
//
// One constant name was the first version and it loses text. A paste is two
// tmux commands against a namespace shared by the whole socket, and nothing
// above this serialises them: Manager.Paste takes no lock and every WebSocket
// connection reads in its own goroutine, so a phone and a desktop pasting into
// two different sessions within a few milliseconds interleave. Measured on a
// throwaway socket: B's load-buffer lands between A's two commands, A's pane
// receives B's text, and B's paste fails outright with "no buffer" because A's
// `-d` has already taken it. The pid is in there because two panels can share
// a socket.
var pasteSeq atomic.Uint64

// LoadBuffer puts text in the socket's paste buffer without pasting it.
//
// The difference from Paste is who decides when it lands. Paste is the panel
// typing for you; this is the panel filling the clipboard so that whatever is
// in the pane can take it when it wants to -- prefix-] in tmux, or an agent
// that reads the buffer.
//
// Named, and the same name every time, so it replaces rather than stacks: a
// paste buffer that grows a new entry per screenshot is a stack somebody has to
// dig through.
func (c *Client) LoadBuffer(ctx context.Context, text string) error {
	_, err := c.runStdin(ctx, text, "load-buffer", "-b", "vibepanel-clip", "-")
	return err
}

// runStdin is run with something on the command's standard input.
func (c *Client) runStdin(ctx context.Context, stdin string, rest ...string) (string, error) {
	cmd := exec.CommandContext(ctx, c.Bin, c.args(rest...)...)
	cmd.Stdin = strings.NewReader(stdin)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return "", fmt.Errorf("tmux %s: %s", strings.Join(rest, " "), msg)
	}
	return strings.TrimRight(stdout.String(), "\n"), nil
}

// run executes a tmux command and returns trimmed stdout.
func (c *Client) run(ctx context.Context, rest ...string) (string, error) {
	cmd := exec.CommandContext(ctx, c.Bin, c.args(rest...)...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err != nil {
		msg := strings.TrimSpace(stderr.String())
		switch {
		case strings.Contains(msg, "no server running"),
			strings.Contains(msg, "error connecting") &&
				(strings.Contains(msg, "No such file or directory") ||
					strings.Contains(msg, "Connection refused")):
			// Nothing there, or a socket left by a server that has gone.
			// Every other "error connecting" -- Permission denied, a name too
			// long for sun_path -- is a server that may be running and that
			// this process cannot reach, and folding those in here made List
			// report it empty: every session marked vanished and done, and
			// Has telling restore a live session was gone.
			return "", ErrNoServer
		case strings.Contains(msg, "session not found"),
			strings.Contains(msg, "can't find session"),
			strings.Contains(msg, "no current target"):
			return "", ErrNoSession
		}
		if msg == "" {
			msg = err.Error()
		}
		return "", fmt.Errorf("tmux %s: %s", strings.Join(rest, " "), msg)
	}
	return strings.TrimRight(stdout.String(), "\n"), nil
}

// EnsureServer writes the config file and makes sure a server is running with
// it. Safe to call repeatedly.
//
// The config is rewritten on every start rather than only when missing: after
// an upgrade the binary's embedded config is the truth, and a stale file on
// disk would silently keep an old option set alive on a long-running server.
func (c *Client) EnsureServer(ctx context.Context) error {
	if err := os.MkdirAll(filepath.Dir(c.ConfigPath), 0o700); err != nil {
		return fmt.Errorf("tmux: config dir: %w", err)
	}
	if err := os.WriteFile(c.ConfigPath, Config, 0o600); err != nil {
		return fmt.Errorf("tmux: write config: %w", err)
	}
	if c.ServerRunning(ctx) {
		c.advertiseTruecolor(ctx)
		c.advertiseSync(ctx)
		c.advertiseHyperlinks(ctx)
		c.watchBells(ctx)
		return nil
	}
	if err := c.startServerWithProfile(ctx); err != nil {
		return err
	}
	if c.AfterStart != nil {
		if pid, err := c.ServerPID(ctx); err == nil {
			c.AfterStart(ctx, pid)
		}
	}
	c.advertiseTruecolor(ctx)
	c.advertiseSync(ctx)
	c.advertiseHyperlinks(ctx)
	c.watchBells(ctx)
	// Stamp what the server was started with.
	//
	// `-f` is read once, at start-server, and the panel never kills its server
	// -- that is the premise of the project. So the file above is rewritten on
	// every upgrade and the running server goes on using whatever it read at
	// boot: a config change takes effect at the next reboot or not at all. That
	// covers allow-passthrough, which is the reason tmux 3.3 is the floor, and
	// the smcup@/rmcup@ and indn@ overrides.
	//
	// Nothing could see the difference, and an upgrade leaves a new binary that
	// is not running and a new tmux config that is not loaded while both look
	// installed. A hash in a server option is enough to tell, and it costs one
	// command at a moment when the server has just started anyway.
	//
	// Best effort: a tmux too old to know the option is not a reason to refuse
	// to start, and the version check has its own line in doctor.
	if _, err := c.run(ctx, "set-option", "-s", configStampOption, ConfigStamp()); err != nil {
		// Deliberately not returned. The stamp is a diagnostic, and failing a
		// start over one would trade a working panel for a readable warning.
		_ = err
	}
	return nil
}

// configStampOption is where the running server records the config it read.
const configStampOption = "@vibepanel-conf"

// ConfigStamp is a short hash of the embedded tmux config.
func ConfigStamp() string {
	sum := sha256.Sum256(Config)
	return hex.EncodeToString(sum[:8])
}

// ServerPID is the process id of the server on this socket.
func (c *Client) ServerPID(ctx context.Context) (int, error) {
	out, err := c.run(ctx, "display-message", "-p", "#{pid}")
	if err != nil {
		return 0, err
	}
	pid, err := strconv.Atoi(strings.TrimSpace(out))
	if err != nil || pid <= 0 {
		return 0, fmt.Errorf("tmux: server pid %q", out)
	}
	return pid, nil
}

// RunningConfigStamp reports the config the running server was started with.
//
// Empty means either no server, or one started before this option existed --
// which is itself the interesting answer, because a server that predates the
// stamp predates the config change that added it.
func (c *Client) RunningConfigStamp(ctx context.Context) string {
	out, err := c.run(ctx, "show-options", "-s", "-v", configStampOption)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(out)
}

// advertiseTruecolor puts COLORTERM=truecolor in the server's global
// environment, so that every pane created from now on inherits it.
//
// `terminal-features ,*:RGB` in the config lets tmux draw 24-bit colour, and
// says nothing to the program inside the pane. Codex decides between its
// truecolor palette and an ANSI-256 fallback by looking for this variable, and
// the fallback is a dark indexed box -- 234 -- that sits under the light
// theme's near-black text. tmux 3.6 sets the variable in panes on its own;
// 3.4, which is what Ubuntu 24.04 ships and CI runs, does not, so on 3.4 the
// panel has to.
//
// On both paths through EnsureServer, and not as a line in vibepanel.conf. The
// config is read once, when the server starts, and the panel never restarts
// its server; a panel upgraded onto a server started by an older one would
// never see a config line, and that is the machine most people have. With the
// line and this call both present, each hid the other's absence from every
// test.
//
// The error is dropped, like the config stamp below. A server that just
// started, or answered ServerRunning, and cannot take set-environment is
// broken in a way the next command reports properly, and refusing to start a
// panel over a colour capability would trade every session for one box.
func (c *Client) advertiseTruecolor(ctx context.Context) {
	_, _ = c.run(ctx, "set-environment", "-g", "COLORTERM", "truecolor")
}

// advertiseSync adds the sync terminal feature on a server that may predate
// the vibepanel.conf change.
//
// Here as well as in vibepanel.conf for the reason advertiseTruecolor gives:
// `-f` is read once at start-server, so an upgraded panel attaching new
// clients to a weeks-old tmux server would otherwise keep drawing without DEC
// mode 2026 until the host rebooted.
func (c *Client) advertiseSync(ctx context.Context) {
	c.advertiseFeature(ctx, "sync")
}

// advertiseHyperlinks adds OSC 8 hyperlink forwarding on a server started
// before vibepanel.conf carried `*:hyperlinks`, for the same reason.
func (c *Client) advertiseHyperlinks(ctx context.Context) {
	c.advertiseFeature(ctx, "hyperlinks")
}

// advertiseFeature appends `*:<feature>` to terminal-features. Checked before
// appending because `set-option -as` grows an array option on every call.
func (c *Client) advertiseFeature(ctx context.Context, feature string) {
	if out, err := c.run(ctx, "show-options", "-s", "terminal-features"); err == nil && hasWildcardFeature(out, feature) {
		return
	}
	_, _ = c.run(ctx, "set-option", "-as", "terminal-features", ",*:"+feature)
}

func hasWildcardSync(out string) bool { return hasWildcardFeature(out, "sync") }

func hasWildcardFeature(out, want string) bool {
	for _, line := range strings.Split(out, "\n") {
		_, val, ok := strings.Cut(strings.TrimSpace(line), " ")
		if !ok {
			continue
		}
		val = strings.Trim(strings.TrimSpace(val), `"`)
		term, rest, ok := strings.Cut(val, ":")
		if !ok || term != "*" {
			continue
		}
		for _, feat := range strings.Split(rest, ":") {
			if feat == want {
				return true
			}
		}
	}
	return false
}

// watchBells installs the alert-bell hook on a server that may predate it.
//
// Here as well as in vibepanel.conf for the reason advertiseTruecolor gives:
// the config is read once, when the server starts, and the panel never
// restarts its server. A panel upgraded onto a server an older one started
// would otherwise never get the hook, and that is the machine most people
// have.
//
// The error is dropped for the same reason: a server that cannot take
// set-hook is broken in a way the next command reports properly, and a panel
// that refuses to start over it trades every session for one signal.
func (c *Client) watchBells(ctx context.Context) {
	_, _ = c.run(ctx, "set-hook", "-g", "alert-bell", `set -wF @vp_bell "#{window_activity}"`)
}

// ClearBell consumes the bell the alert-bell hook recorded, so that the next
// read is a new bell rather than this one again.
func (c *Client) ClearBell(ctx context.Context, name string) error {
	_, err := c.run(ctx, "set", "-wu", "-t", target(name), "@vp_bell")
	return err
}

// ServerRunning reports whether our tmux server is up.
func (c *Client) ServerRunning(ctx context.Context) bool {
	_, err := c.run(ctx, "list-sessions", "-F", "#{session_name}")
	return err == nil
}

// MinMajor and MinMinor are the oldest tmux the embedded config is valid for.
//
// 3.3 because of allow-passthrough. An older tmux does not refuse the config:
// it reports an unknown option, carries on with defaults, and from then on
// swallows the sequences agent TUIs use for progress and notifications. Every
// symptom of that is something not appearing, which is why it is worth saying
// at startup rather than leaving in a requirements list.
const (
	MinMajor = 3
	MinMinor = 3
)

// ParseVersion pulls the major and minor numbers out of a tmux version string.
//
// tmux reports "3.4", "3.3a" for a patch release, and "next-3.6" for a
// development build, so a plain split on "." is not enough: the letters and
// any prefix have to be ignored rather than parsed.
func ParseVersion(s string) (major, minor int, ok bool) {
	digits := func(r rune) bool { return r >= '0' && r <= '9' }
	fields := strings.FieldsFunc(s, func(r rune) bool { return !digits(r) && r != '.' })
	for _, f := range fields {
		maj, min, found := strings.Cut(f, ".")
		if !found {
			continue
		}
		a, err1 := strconv.Atoi(maj)
		// A minor like "3a" has already been split off by FieldsFunc, but a
		// trailing dot or an empty half can still arrive here.
		b, err2 := strconv.Atoi(min)
		if err1 != nil || err2 != nil {
			continue
		}
		return a, b, true
	}
	return 0, 0, false
}

// AtLeastMinimum reports whether a version string is new enough for the
// embedded config. An unparseable version is treated as new enough: refusing
// to run because a version string looked unfamiliar would be worse than the
// problem.
func AtLeastMinimum(v string) bool {
	major, minor, ok := ParseVersion(v)
	if !ok {
		return true
	}
	return major > MinMajor || (major == MinMajor && minor >= MinMinor)
}

// Version returns the tmux version string, e.g. "3.6".
func (c *Client) Version(ctx context.Context) (string, error) {
	out, err := exec.CommandContext(ctx, c.Bin, "-V").Output()
	if err != nil {
		return "", fmt.Errorf("tmux -V: %w", err)
	}
	return strings.TrimPrefix(strings.TrimSpace(string(out)), "tmux "), nil
}

// CreateOptions describes a session to create.
type CreateOptions struct {
	Name    string   // tmux session name, e.g. "vp_a3f1c2d4"
	Dir     string   // working directory
	Command []string // argv to run; empty means the user's login shell
	Env     []string // extra "K=V" pairs, injected with -e
	Width   int      // initial grid width
	Height  int      // initial grid height
}

// Create starts a detached session. It is an error if the name is taken.
//
// Everything about how the session behaves comes from the config file loaded
// at server start, not from post-hoc set-option calls: history-limit in
// particular only applies to panes created after it is set, so configuring a
// session after new-session would leave the first pane with tmux's 2000-line
// default and a scrollback the panel cannot fully replay.
func (c *Client) Create(ctx context.Context, o CreateOptions) error {
	if o.Width <= 0 {
		o.Width = 120
	}
	if o.Height <= 0 {
		o.Height = 32
	}
	argv := []string{
		"new-session", "-d",
		"-s", o.Name,
		"-x", strconv.Itoa(o.Width),
		"-y", strconv.Itoa(o.Height),
	}
	if o.Dir != "" {
		argv = append(argv, "-c", o.Dir)
	}
	for _, kv := range o.Env {
		argv = append(argv, "-e", kv)
	}
	// The server first, and through a login shell, which is where a session
	// gets the environment the person actually has. See EnsureServer.
	if err := c.EnsureServer(ctx); err != nil {
		return err
	}
	if len(o.Command) > 0 {
		argv = append(argv, LaunchArgv(o.Command)...)
	}
	if _, err := c.run(ctx, argv...); err != nil {
		return err
	}
	c.afterCreate(ctx, o.Name)
	return nil
}

func (c *Client) afterCreate(ctx context.Context, name string) {
	if c.AfterCreate == nil {
		return
	}
	if info, err := c.Get(ctx, name); err == nil && info.PID > 0 {
		c.AfterCreate(name, info.PID, info.PaneID)
	}
}

// LaunchArgv wraps a session's command in a login shell.
//
// Not belt and braces on top of EnsureServer: measured, the two are different
// environments and only this one reaches the pane.
//
//	tmux server global PATH  /home/jmr/.cargo/bin:/home/jmr/.local/bin:/usr/...
//	the pane's own PATH      /usr/local/bin:/usr/bin:/bin
//
// tmux seeds a new session's environment from the *client*, and the client
// here is the panel -- under systemd, with the unit's PATH. So starting the
// server through a login shell fixes the server and does nothing for the panes
// it creates, which is not what the comment on EnsureServer used to imply.
//
// What that cost: `claude` lives in ~/.local/bin, which is on the server's PATH
// and not on the unit's, so choosing Claude Code in the new-terminal dialog
// gave `Pane is dead (status 127)` -- 127 being the shell's "command not
// found". Every agent installed anywhere but /usr/bin was unlaunchable, and
// the panel exists to launch agents.
//
// A shell and not `-e`, which was tried first and does not work: tmux builds a
// pane's PATH itself and ignores the session environment for it. Measured --
// `new-session -e PATH=/marker` and the pane still reported the client's PATH.
// PATH is the one variable this is about, so there is no version of this that
// avoids running a shell.
//
// `exec` in front, because the shell must not stay: `pane_current_command` is
// what the state detector reads to tell an agent from a shell, and a wrapper
// that lingers reports the shell forever. With `exec` it reports the shell only
// until the exec happens.
//
// That window is real and it is why the first attempt at this failed CI:
// `Reconcile` read a pane on a slower machine while it was still `bash`. The
// contract was already written down -- Info.Command says it is eventually
// consistent and must be polled rather than cached -- and the wrapper makes
// the inconsistent window slightly longer rather than introducing one. Nothing
// in the panel classifies a session by that field alone: SessionRunsAnAgent
// takes the launch argv, which is what was asked for and never a shell.
//
// Measured honestly: bash optimises `bash -c '<one simple command>'` into an
// exec on its own, so for `claude` with no arguments the word changes nothing
// and no test here goes red without it. It matters for a profile with a pipe
// in it, and for shells that make no such promise.
//
// A machine with no usable login shell gets the argv unwrapped, which is what
// it did before this existed.
//
// Exported because Create is not the only place a session's command is
// started. A restore rebuilds the pane as `/bin/sh -c <script> … <argv>`, and a
// caller that hands that whole thing to Create gets it back unwrapped -- the
// shell in front is findable, the agent behind it is not -- so a session that
// launched fine comes back dead with status 127. The restore path resolves the
// recorded argv through here first, so both paths ask the same question.
func LaunchArgv(command []string) []string {
	if len(command) == 0 {
		return command
	}
	command = codexInlineArgv(command)
	// Nothing to fix, so nothing to wrap.
	//
	// LookPath searches *this process's* PATH, and this process's PATH is
	// exactly what the pane gets -- that is the whole bug. So "the panel can
	// find it" and "the pane can find it" are the same question, and when the
	// answer is yes the shell buys nothing and costs the two things a wrapper
	// costs: a window where pane_current_command reads as the shell, and a
	// second process between tmux and the command whose exit status has to
	// pass through it.
	//
	// It matters because almost everything is already reachable. `bash`,
	// `sleep`, `codex` in /usr/bin -- all of them behaved perfectly before
	// this function existed, and wrapping them was a change to code that was
	// not broken. `claude` in ~/.local/bin is the case this is for.
	if _, err := exec.LookPath(command[0]); err == nil {
		return command
	}
	sh := loginShell()
	if sh == "" {
		return command
	}
	return []string{sh, "-l", "-c", "exec " + shellJoin(command)}
}

// codexValueFlags are top-level codex options that consume the next argument
// when written as two words (`-m gpt-5` rather than `--model=gpt-5`). Used to
// locate the subcommand, if any, without mistaking an option's argument for
// one.
var codexValueFlags = map[string]bool{
	"-c": true, "--config": true,
	"--enable": true, "--disable": true,
	"--remote": true, "--remote-auth-token-env": true,
	"-i": true, "--image": true,
	"-m": true, "--model": true,
	"--local-provider": true,
	"-p":               true, "--profile": true,
	"-s": true, "--sandbox": true,
	"-C": true, "--cd": true,
	"--add-dir": true,
	"-a":        true, "--ask-for-approval": true,
}

// codexNonTUISubcommands are the codex subcommands that do not run the
// interactive TUI (`resume` and `fork` do, and accept `--no-alt-screen`).
var codexNonTUISubcommands = map[string]bool{
	"agents": true, "exec": true, "e": true, "review": true,
	"login": true, "logout": true, "mcp": true, "plugin": true,
	"app-server": true, "remote-control": true, "completion": true,
	"update": true, "doctor": true, "sandbox": true, "debug": true,
	"apply": true, "a": true, "queue": true, "archive": true,
	"delete": true, "migrate-rollouts": true, "unarchive": true,
	"cloud": true, "exec-server": true, "features": true, "help": true,
}

// codexInlineArgv adds the two flags an interactive Codex launch needs inside
// the panel and did not ask otherwise about: `--no-alt-screen` and
// `--no-daemon`.
//
// `--no-alt-screen`: Codex 0.163+ defaults to `fullscreen_transcript`
// (`ESC[?1049h`), and when it sees `$TMUX_PANE` it queries `#{mouse}` on the
// tmux server and disables SGR mouse capture whenever `mouse` is off -- which
// vibepanel.conf sets so xterm.js owns drag-select. That leaves zero lines in
// tmux's scrollback while wheel events become Up/Down arrows in Codex's prompt
// composer. Running in inline mode keeps the transcript on the primary screen
// so tmux and xterm.js hold the scrollback.
//
// `--no-daemon`: Codex 0.17x attaches every TUI to one shared `codex
// app-server` process, started by whichever TUI ran first, and the hooks and
// MCP servers run inside that process with *its* environment. So every Codex
// session after the first reported its state, and answered `vibepanel me`, as
// the session that happened to start the daemon -- in another project, days
// earlier. Measured on this machine: three Codex sessions, one hook reporter,
// a message to the second one read by the first. That is one session speaking
// as another across a project boundary, which docs/messages.md promises does
// not happen. With the flag the TUI runs its own server, its children carry
// its VIBEPANEL_* variables, and the hooks fire for the session they are in.
//
// Applied here and not in store.builtinProfiles, for two reasons. Editing the
// Codex built-in in Settings -- to set OPENAI_API_KEY or add `--yolo` -- saves
// an override row with the argv the form had at the time, and a restored
// session re-runs its recorded LaunchCommand through LaunchArgv, so the
// profile would cover neither. And a flag written into the profile is passed
// to whatever codex is installed, with nothing asking whether it takes it; see
// codexAccepts.
func codexInlineArgv(command []string) []string {
	if len(command) == 0 || filepath.Base(command[0]) != "codex" {
		return command
	}
	sub := ""
	skipNext := false
	altChosen, daemonChosen := false, false
	for _, arg := range command[1:] {
		if arg == "-h" || arg == "--help" || arg == "-V" || arg == "--version" {
			return command
		}
		if arg == "--no-alt-screen" || arg == "--alt-screen" ||
			strings.Contains(arg, "alternate_screen") || strings.Contains(arg, "fullscreen_transcript") {
			altChosen = true
		}
		if arg == "--no-daemon" || arg == "--daemon" {
			daemonChosen = true
		}
		if skipNext {
			skipNext = false
			continue
		}
		if arg == "--" {
			break
		}
		if strings.HasPrefix(arg, "-") {
			if codexValueFlags[arg] {
				skipNext = true
			}
			continue
		}
		if sub == "" {
			sub = arg
		}
	}
	if codexNonTUISubcommands[sub] {
		return command
	}
	var add []string
	if !altChosen && codexAccepts(command[0], "--no-alt-screen") {
		add = append(add, "--no-alt-screen")
	}
	if !daemonChosen && codexAccepts(command[0], "--no-daemon") {
		add = append(add, "--no-daemon")
	}
	if len(add) == 0 {
		return command
	}
	out := make([]string, 0, len(command)+len(add))
	out = append(out, command[0])
	out = append(out, add...)
	out = append(out, command[1:]...)
	return out
}

// codexAccepts reports whether this codex takes a flag, by asking it.
//
// The flags are added to a command the person did not type them into, on
// every launch and every restore, so being wrong has to cost nothing. A codex
// that does not know a flag exits at once with "unexpected argument", and the
// session is dead before anybody has seen it; a codex left without it runs
// exactly as it did before this existed. So a flag goes on only when the
// binary's own help lists it, and any doubt -- not found, timed out, a wrapper
// script that prints something else -- means no flag.
//
// A variable so a test can answer for a codex that is not installed.
var codexAccepts = probeCodexFlag

// codexProbeTTL is how long an answer is kept. Long enough that a restore of
// two dozen codex sessions asks once, short enough that an upgrade is noticed
// without restarting the panel.
const codexProbeTTL = 10 * time.Minute

type codexProbeResult struct {
	help []byte
	at   time.Time
}

var (
	codexProbeMu    sync.Mutex
	codexProbeCache = map[string]codexProbeResult{}
)

func probeCodexFlag(bin, flag string) bool {
	codexProbeMu.Lock()
	defer codexProbeMu.Unlock()
	r, ok := codexProbeCache[bin]
	if !ok || time.Since(r.at) >= codexProbeTTL {
		r = codexProbeResult{help: codexHelp(bin), at: time.Now()}
		codexProbeCache[bin] = r
	}
	// The flag as a whole word: `--no-daemon` must not be found inside a
	// longer one a later codex might add.
	for _, f := range bytes.Fields(r.help) {
		if string(bytes.TrimRight(f, ",")) == flag {
			return true
		}
	}
	return false
}

func codexHelp(bin string) []byte {
	// Through the same resolution a launch gets: a codex that only a login
	// shell can find is launched through one, so it is asked through one.
	argv := []string{bin, "--help"}
	if _, err := exec.LookPath(bin); err != nil {
		sh := loginShell()
		if sh == "" {
			return nil
		}
		argv = []string{sh, "-l", "-c", "exec " + shellJoin(argv)}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// Output and not CombinedOutput: an old codex names the flag in the error
	// it prints for it, and that is not the same as accepting it.
	out, _ := exec.CommandContext(ctx, argv[0], argv[1:]...).Output()
	return out
}

// startServerWithProfile starts the server through a login shell.
//
// tmux would start it with the environment the *panel* was started in. Under
// systemd that is the unit's: a PATH of /usr/bin:/bin and nothing the person's
// shell configuration would have added -- and every session on this server
// inherits it.
//
// What that costs is everything a version manager does. nvm, asdf, mise, pyenv
// and rustup all work by putting a shim directory on PATH from a file the shell
// reads, so `claude` was either not found at all or was a different build than
// the one the same command finds in a terminal two feet away. Anything exported
// from .profile is missing too: API base URLs, proxies, locale.
//
// Here rather than per command, and that is the whole point. Wrapping each
// session's argv in `sh -lc 'exec ...'` also works, and it was tried, and it
// costs two things this does not. The pane's foreground process is the wrapping
// shell until it reaches its `exec`, so `pane_current_command` reports "bash"
// for a session created to run claude -- which is the name the session is given
// on screen and an input to the state heuristic, and it was caught by a CI
// runner slow enough to poll inside that window. And the argv has to survive
// being rendered into a command string and read back, which is a quoting
// problem that only has to be got wrong once.
//
// A server started once, from a login shell, has neither: every pane inherits
// the environment, and every pane runs its command directly.
//
// The environment is fixed at server start, so editing a profile takes effect
// on the next server -- which means after every session has gone. That is the
// same trade tmux itself already makes with its config.
func (c *Client) startServerWithProfile(ctx context.Context) error {
	sh := loginShell()
	if sh == "" {
		// Nothing to load a profile with. Start it the way tmux would.
		if _, err := c.run(ctx, "start-server"); err != nil {
			return fmt.Errorf("tmux: start server: %w", err)
		}
		return nil
	}
	line := shellJoin(append([]string{c.Bin}, c.args("start-server")...))
	if _, err := c.runDirect(ctx, sh, "-l", "-c", line); err == nil {
		return nil
	}
	// A profile that fails is the person's business and not a reason to refuse
	// them a panel.
	if _, err := c.run(ctx, "start-server"); err != nil {
		return fmt.Errorf("tmux: start server: %w", err)
	}
	return nil
}

// runDirect runs something that is not tmux.
func (c *Client) runDirect(ctx context.Context, name string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return "", fmt.Errorf("%s: %s", name, msg)
	}
	return stdout.String(), nil
}

// LoginShell is loginShell, for the other things the panel starts that need
// the person's environment rather than the service's: the chat assistant runs
// `claude` or `codex` directly, not in a pane.
func LoginShell() string { return loginShell() }

// loginShell is the shell whose profile should be loaded, or "".
//
// $SHELL first, because that is what the person's session says they use, then
// the passwd entry, which is what tmux itself falls back to. An account whose
// shell is nologin or false has no profile worth loading and no shell to load
// it with; the caller starts the server without one.
func loginShell() string {
	sh := os.Getenv("SHELL")
	if !usableShell(sh) {
		sh = passwdShell()
	}
	if !usableShell(sh) {
		return ""
	}
	return sh
}

func usableShell(sh string) bool {
	if sh == "" || !filepath.IsAbs(sh) {
		return false
	}
	switch filepath.Base(sh) {
	case "nologin", "false", "true":
		return false
	}
	return true
}

// passwdShell is field seven of this account's line in /etc/passwd.
//
// Read rather than looked up through cgo: CGO_ENABLED=0 is a hard requirement
// here, and os/user's pure-Go path does not expose the shell at all.
func passwdShell() string {
	b, err := os.ReadFile("/etc/passwd")
	if err != nil {
		return ""
	}
	want := strconv.Itoa(os.Getuid())
	for _, line := range strings.Split(string(b), "\n") {
		f := strings.Split(line, ":")
		if len(f) >= 7 && f[2] == want {
			return strings.TrimSpace(f[6])
		}
	}
	return ""
}

// shellJoin renders an argv as one string a shell will split back the same way.
//
// Single quotes, because inside them a shell interprets nothing at all; the
// only character needing handling is the single quote itself, which is closed,
// escaped and reopened. The socket name and the config path go through here.
func shellJoin(argv []string) string {
	var b strings.Builder
	for i, a := range argv {
		if i > 0 {
			b.WriteByte(' ')
		}
		b.WriteByte('\'')
		b.WriteString(strings.ReplaceAll(a, "'", `'\''`))
		b.WriteByte('\'')
	}
	return b.String()
}

// SocketPath is where tmux puts the socket for this client's name.
//
// Mirrors tmux's own rule: $TMUX_TMPDIR, else /tmp, then a tmux-<uid>
// directory. Used by tests to remove the file after killing the server —
// kill-server leaves it behind, and a few hundred dead sockets accumulating in
// /tmp is a poor look for a tool whose whole job is managing tmux.
func (c *Client) SocketPath() string {
	dir := os.Getenv("TMUX_TMPDIR")
	if dir == "" {
		dir = "/tmp"
	}
	return filepath.Join(dir, fmt.Sprintf("tmux-%d", os.Getuid()), c.Socket)
}

// socketNameLimit is the longest -L name BoundSocketName leaves alone.
//
// tmux binds at <dir>/tmux-<uid>/<name>, and the whole path has to fit in
// sun_path: 104 bytes on macOS and 108 on Linux, terminator included. tmux
// resolves the directory first, so on macOS /tmp becomes /private/tmp and a
// path of 96 characters as written is 104 once resolved. tmux's refusal is
// "error connecting to <path> (File name too long)", which run() passes
// through as it is, so the caller at least sees the reason. A uid
// is 32 bits, and one from a directory service can use ten digits of it; then
// the directory is 29 characters and a name can be 74, and 60 leaves 14 more
// for a TMUX_TMPDIR deeper than /tmp.
const socketNameLimit = 60

// BoundSocketName shortens a name longer than socketNameLimit. The tests name
// a socket after the test so that each test gets a server of its own; the
// tail is a hash of the whole name because truncation alone would give two
// tests sharing a long prefix one tmux server.
func BoundSocketName(name string) string {
	if len(name) <= socketNameLimit {
		return name
	}
	sum := sha256.Sum256([]byte(name))
	return name[:socketNameLimit-7] + "-" + hex.EncodeToString(sum[:])[:6]
}

// AttachArgs returns the argv (after the binary) for attaching to a session.
//
// The caller runs this itself on a PTY it owns, rather than going through
// Client.run, because attaching is the one tmux command whose whole purpose is
// to keep a terminal open and stream through it.
//
// Deliberately a plain attach, not `attach -d`: detaching other clients is
// pointless when the panel is the only one, and hostile if someone is
// debugging the same socket from a shell.
func (c *Client) AttachArgs(name string) []string {
	return c.args("attach-session", "-t", target(name))
}

// Has reports whether the named session exists.
func (c *Client) Has(ctx context.Context, name string) (bool, error) {
	_, err := c.run(ctx, "has-session", "-t", sessionTarget(name))
	switch {
	case err == nil:
		return true, nil
	case errors.Is(err, ErrNoServer), errors.Is(err, ErrNoSession):
		return false, nil
	case strings.Contains(err.Error(), "can't find"):
		return false, nil
	}
	return false, err
}

// Kill removes a session and everything running in it.
func (c *Client) Kill(ctx context.Context, name string) error {
	_, err := c.run(ctx, "kill-session", "-t", sessionTarget(name))
	if errors.Is(err, ErrNoServer) || errors.Is(err, ErrNoSession) {
		return nil // already gone; killing twice is not an error
	}
	if err != nil && strings.Contains(err.Error(), "can't find") {
		return nil
	}
	return err
}

// Resize sets the authoritative grid size for a session.
func (c *Client) Resize(ctx context.Context, name string, width, height int) error {
	if width <= 0 || height <= 0 {
		return fmt.Errorf("tmux: invalid size %dx%d", width, height)
	}
	_, err := c.run(ctx, "resize-window", "-t", target(name),
		"-x", strconv.Itoa(width), "-y", strconv.Itoa(height))
	return err
}

// Capture returns the pane's scrollback including SGR escape sequences.
//
// This is the cold path used when the backend restarts and has lost its
// in-memory replay buffer: it reconstructs what the user was looking at
// instead of showing a blank terminal attached to a live session.
func (c *Client) Capture(ctx context.Context, name string) (string, error) {
	return c.run(ctx, "capture-pane", "-p", "-e", "-J", "-S", "-", "-t", target(name))
}

// Screen returns the visible pane and nothing above it, with SGR sequences
// when ansi is set: what a person looking at the pane sees right now, which
// is what a phone asks for.
func (c *Client) Screen(ctx context.Context, name string, ansi bool) (string, error) {
	args := []string{"capture-pane", "-p", "-J"}
	if ansi {
		args = append(args, "-e")
	}
	args = append(args, "-t", target(name))
	return c.run(ctx, args...)
}

// AlternateOn reports whether the pane is on its alternate screen, which is
// what a full-screen program looks like from outside. An error reads as
// false: the caller uses it to decide whether a picture is worth more than
// text, and text is the safe answer.
func (c *Client) AlternateOn(ctx context.Context, name string) bool {
	on, err := c.AlternateScreen(ctx, name)
	return err == nil && on
}

// AlternateScreen is AlternateOn for a caller to whom "tmux did not answer" and
// "not full screen" are different things: the wheel's owner is changed on an
// answer and left alone without one.
func (c *Client) AlternateScreen(ctx context.Context, name string) (bool, error) {
	out, err := c.run(ctx, "display-message", "-p", "-t", target(name), "#{alternate_on}")
	if err != nil {
		return false, err
	}
	return strings.TrimSpace(out) == "1", nil
}

// CaptureHistory returns everything above the visible screen.
//
// `-E -1` stops one line short of the pane's top row, which is the difference
// that matters: whoever attaches gets a repaint of the visible screen from tmux
// a moment later, and capturing it here too would put the same screenful in
// twice, once as scrollback and once live.
func (c *Client) CaptureHistory(ctx context.Context, name string) (string, error) {
	return c.run(ctx, "capture-pane", "-p", "-e", "-J", "-S", "-", "-E", "-1", "-t", target(name))
}

// CaptureLines is Capture with a bound: at most lines of history above the
// visible screen, plus the screen itself.
//
// The bound is applied by tmux rather than by trimming afterwards, and that is
// the whole reason this exists. Measured on tmux 3.6 against a pane holding a
// full 20,000-line history of coloured 130-column output, three runs each:
//
//	-S -      2,971,621 bytes    69 ms
//	-S -8000  1,195,852 bytes    31 ms
//	-S -4000    601,591 bytes    19 ms
//	-S -2000    304,423 bytes    13 ms
//	-S -1000    155,836 bytes     8 ms
//
// Cost is linear in the lines asked for, so the choice of bound is the choice
// of cost. At the two dozen sessions this panel is built for, the unbounded
// capture is 71 MB and 1.7 seconds of tmux per pass — which is not something to
// do on a timer next to a poller that runs every two seconds.
//
// A non-positive count means the whole history, i.e. Capture.
func (c *Client) CaptureLines(ctx context.Context, name string, lines int) (string, error) {
	if lines <= 0 {
		return c.Capture(ctx, name)
	}
	return c.run(ctx, "capture-pane", "-p", "-e", "-J",
		"-S", "-"+strconv.Itoa(lines), "-t", target(name))
}

// Snapshot is a pane's scrollback, visible screen and cursor geometry at one
// moment, used to rebuild a viewer's terminal after Live's ring buffer has
// wrapped and evicted earlier output.
type Snapshot struct {
	History     string
	Screen      string
	PaneHeight  int
	CursorX     int
	CursorY     int
	ScrollUpper int
	ScrollLower int
}

// CaptureSnapshot reads up to maxHistoryLines of scrollback above the pane,
// the visible screen with SGR attributes, and the cursor and scroll-region
// geometry needed to leave a fresh terminal where tmux's own client stream will
// carry on from.
//
// Bounded by maxHistoryLines for the cost table on CaptureLines: xterm.js caps
// its own scrollback at 10,000 lines, so capturing past that would spend tmux
// CPU on lines the browser immediately discards. When the pane is on its
// alternate screen, the saved normal screen (`capture-pane -a`) is appended to
// the window's scrollback so history from before the full-screen program
// started remains reachable above it.
func (c *Client) CaptureSnapshot(ctx context.Context, name string, maxHistoryLines int) (Snapshot, error) {
	meta, err := c.run(ctx, "display-message", "-p", "-t", target(name),
		"#{alternate_on} #{pane_height} #{history_size} #{cursor_x} #{cursor_y} #{scroll_region_upper} #{scroll_region_lower}")
	if err != nil {
		return Snapshot{}, err
	}
	fields := strings.Fields(meta)
	if len(fields) < 7 {
		return Snapshot{}, fmt.Errorf("tmux: unexpected snapshot metadata %q", meta)
	}
	nums := make([]int, 7)
	for i := range nums {
		v, perr := strconv.Atoi(fields[i])
		if perr != nil {
			return Snapshot{}, fmt.Errorf("tmux: invalid snapshot metadata %q: %w", meta, perr)
		}
		nums[i] = v
	}
	altOn, paneHeight, histSize, cx, cy, sru, srl := nums[0], nums[1], nums[2], nums[3], nums[4], nums[5], nums[6]

	var history string
	if histSize > 0 {
		start := "-"
		if maxHistoryLines > 0 {
			start = "-" + strconv.Itoa(maxHistoryLines)
		}
		h, herr := c.run(ctx, "capture-pane", "-p", "-e", "-J", "-S", start, "-E", "-1", "-t", target(name))
		if herr != nil {
			return Snapshot{}, herr
		}
		history = h
	}
	if altOn == 1 {
		if saved, serr := c.run(ctx, "capture-pane", "-a", "-p", "-e", "-J", "-S", "0", "-t", target(name)); serr == nil && saved != "" {
			if history != "" {
				history += "\n" + saved
			} else {
				history = saved
			}
		}
	}

	screen, err := c.run(ctx, "capture-pane", "-p", "-e", "-J", "-S", "0", "-t", target(name))
	if err != nil {
		return Snapshot{}, err
	}
	return Snapshot{
		History:     history,
		Screen:      screen,
		PaneHeight:  paneHeight,
		CursorX:     cx,
		CursorY:     cy,
		ScrollUpper: sru,
		ScrollLower: srl,
	}, nil
}

// Respawn restarts the process in a session's pane, reusing the command it was
// created with.
//
// This is the only way back from a dead pane. Without it a crashed agent is a
// corpse you can read but not revive, and the answer to "claude died overnight"
// is to leave the panel and go find a terminal — which is the thing the panel
// exists to avoid.
//
// -k kills anything still running first. A pane whose process merely stopped
// responding is the other case people reach for this in, and respawn-pane
// refuses on a live pane without it.
func (c *Client) Respawn(ctx context.Context, name string) error {
	_, err := c.run(ctx, "respawn-pane", "-k", "-t", target(name))
	if err != nil {
		return fmt.Errorf("tmux: respawn %s: %w", name, err)
	}
	c.afterCreate(ctx, name)
	return nil
}

// Info is a point-in-time snapshot of one session, used for naming, state
// heuristics and the sidebar.
type Info struct {
	Name  string
	Title string // #{pane_title} — set by the app via OSC 0/2
	// Command is #{pane_current_command}, e.g. "claude" or "bash".
	//
	// Eventually consistent: for roughly 200ms after Create it still reads
	// "tmux", because the pane's fork has not exec'd the real command yet.
	// Never cache the first reading as a session's identity — poll for it.
	Command string
	Path    string // #{pane_current_path} — the pane's cwd right now
	PID     int    // #{pane_pid} — first process in the pane
	Dead    bool   // #{pane_dead} — process exited, output preserved
	// DeadStatus is #{pane_dead_status}, the wait status of the exited
	// process. Only meaningful while Dead; tmux leaves it empty otherwise, so
	// it reads as 0 and a live pane must never be described by it.
	//
	// It is also empty for a pane that did not exit but was killed, which is a
	// different thing that read identically. See DeadSignal.
	DeadStatus int
	// DeadSignal is #{pane_dead_signal}, set instead of DeadStatus when the
	// process was killed rather than having exited.
	//
	// Measured: SIGKILL leaves dead_status empty and dead_signal 9. The panel
	// read only the first, so a process killed by the OOM killer reported
	// "exited with status 0" — the same as one that finished its work. On a
	// machine running a couple of dozen agents that is not a rare distinction.
	DeadSignal int
	// PaneID is #{pane_id}, "%12". A process started in the pane carries it in
	// TMUX_PANE for life, which is how internal/resources finds a session's
	// process after it has left the pane's process tree.
	PaneID string
	// Bell is #{window_bell_flag}, and it is load-bearing exactly once: at
	// startup, before anything attaches.
	//
	// This said "always false under the panel's configuration … do not build
	// on it". That is wrong, and the panel does build on it — Reconcile reads
	// it to recover a bell that rang while the panel was down, which is the
	// one moment nobody was watching. Measured under the embedded config, with
	// no client attached: the flag reads 1, and attaching clears it to 0.
	//
	// While a client is attached it is indeed always false, because tmux
	// forwards the bell to that client instead of latching it, and the \007 on
	// the PTY is what the scanner picks up. Both halves are true; the comment
	// only stated the second one and then told the next reader to delete the
	// first.
	Bell bool
	// BellAt is #{@vp_bell}, the window option the alert-bell hook writes:
	// unix seconds of a bell that rang, whether or not a client was attached.
	//
	// Bell above is erased by the attach that follows it, which is the race
	// this exists to close -- see the alert-bell hook in vibepanel.conf. Unlike
	// the flag, nothing clears this but the panel, so a reader must unset it
	// (ClearBell) or every later read is the same bell again.
	//
	// Zero on a server started by a panel older than the hook, where the flag
	// is still the only answer. Both are read.
	BellAt      int64
	Width       int
	Height      int
	Activity    int64 // #{session_activity} — unix seconds
	AlternateOn bool  // #{alternate_on} — a full-screen TUI is drawing
}

// scrubbed wraps a format variable so tmux replaces control characters before
// we ever see them.
//
// list-sessions puts one session per line, so a value containing a newline --
// or the field separator -- takes the whole record apart. Measured, on a real
// tmux: a session whose working directory was named with a newline in it, and
// another with a 0x1f, both *disappeared from the listing* — parseInfo counted
// the wrong number of fields and List drops the line rather than blind the
// sidebar to everything else.
//
// The separator is in the class too, not only the control characters. It is a
// printable codepoint now (see fieldSep), which means a directory can be named
// with it, and a separator that a value may contain is not a separator.
//
// Disappearing is bad enough. What made it a real defect is what happens next:
// the poller treats a session it cannot see as gone, and now writes that to the
// database — so a running session is announced as dead because of the name of
// the directory it is sitting in. `mkdir $'a\nb'` is all it takes, and the
// panel is for people who run agents in directories they did not choose.
//
// tmux does this substitution itself, so the value is clean before it is
// joined. A literal character range rather than [[:cntrl:]]: the modifier is
// terminated by a colon, and a POSIX class contains two of them, so the parser
// splits in the wrong place and the whole field comes back empty. That failure
// is silent, which is why this comment names the shape that works.
func scrubbed(variable string) string {
	return "#{s/[\x01-\x1f]|" + fieldSep + "/?/:" + variable + "}"
}

// infoFields must stay in the same order as parseInfo reads them.
var infoFields = []string{
	"#{session_name}",
	scrubbed("pane_title"),
	scrubbed("pane_current_command"),
	scrubbed("pane_current_path"),
	"#{pane_pid}",
	"#{pane_dead}",
	"#{window_bell_flag}",
	"#{window_width}",
	"#{window_height}",
	"#{session_activity}",
	"#{alternate_on}",
	// Appended rather than inserted: parseInfo indexes this slice positionally.
	"#{pane_dead_status}",
	"#{pane_dead_signal}",
	"#{pane_id}",
	"#{@vp_bell}",
}

var infoFormat = strings.Join(infoFields, fieldSep)

// ExitStatus is how the pane ended, in the one number the rest of the panel
// carries.
//
// 128+signal for a kill, which is the convention every shell uses and makes
// the common ones recognisable on sight: 137 is SIGKILL, 139 a segfault, 143 a
// SIGTERM. Reading dead_status alone reported all of them as 0, which is the
// number a task that finished cleanly has.
func (i Info) ExitStatus() int {
	if i.DeadSignal > 0 {
		return 128 + i.DeadSignal
	}
	return i.DeadStatus
}

// List returns a snapshot of every session on our socket.
//
// A missing server yields an empty slice and no error: "nothing created yet"
// is the normal state on a fresh install, and making every caller special-case
// it would guarantee someone forgets.
func (c *Client) List(ctx context.Context) ([]Info, error) {
	out, err := c.run(ctx, "list-sessions", "-F", infoFormat)
	if errors.Is(err, ErrNoServer) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if out == "" {
		return nil, nil
	}
	lines := strings.Split(out, "\n")
	infos := make([]Info, 0, len(lines))
	var first error
	for _, line := range lines {
		info, perr := parseInfo(line)
		if perr != nil {
			// One malformed line (a pane title containing a newline, say) must
			// not blind the sidebar to every other session.
			if first == nil {
				first = perr
			}
			continue
		}
		infos = append(infos, info)
	}
	if first != nil && len(infos) > 0 {
		// Some sessions read and some did not: the readable ones are listed,
		// and the one that was not is named once, in tmux's own words, so a
		// session that vanished from the sidebar has a line in the log.
		if l := c.logger.Load(); l != nil && c.skipWarned.CompareAndSwap(false, true) {
			l.Warn("tmux listing: a line could not be read; that session is missing until it can", "err", first)
		}
	}
	if len(infos) == 0 && first != nil {
		// tmux answered and nothing it said was a session. That is tmux
		// refusing the format (parseInfo says how), not an empty server, and
		// an empty list here is read by the poller as every session having
		// died: each one marked vanished and done, with an event, a push and
		// a webhook, on every poll until the two agree again.
		return nil, first
	}
	return infos, nil
}

// Get returns a snapshot of one session.
func (c *Client) Get(ctx context.Context, name string) (Info, error) {
	out, err := c.run(ctx, "display-message", "-p", "-t", target(name), infoFormat)
	if err != nil {
		return Info{}, err
	}
	return parseInfo(out)
}

func parseInfo(line string) (Info, error) {
	f := strings.Split(line, fieldSep)
	if len(f) != len(infoFields) {
		// The line itself, quoted, because the count alone names nothing. A
		// format variable this tmux does not know expands to empty and the
		// count still comes out right; a *modifier* it does not know makes
		// tmux refuse the whole format and put its complaint here instead --
		// and "got 1" is then a sentence in English that the caller throws
		// away. One CI run on an older tmux was spent guessing at which
		// variable it was, from an error that was holding the answer.
		return Info{}, fmt.Errorf("tmux: expected %d fields, got %d in %q",
			len(infoFields), len(f), line)
	}
	atoi := func(s string) int { n, _ := strconv.Atoi(s); return n }
	return Info{
		Name:        f[0],
		Title:       f[1],
		Command:     f[2],
		Path:        f[3],
		PID:         atoi(f[4]),
		Dead:        f[5] == "1",
		DeadStatus:  atoi(f[11]),
		DeadSignal:  atoi(f[12]),
		Bell:        f[6] == "1",
		Width:       atoi(f[7]),
		Height:      atoi(f[8]),
		Activity:    int64(atoi(f[9])),
		AlternateOn: f[10] == "1",
		PaneID:      f[13],
		BellAt:      int64(atoi(f[14])),
	}, nil
}

// KillServer tears down the whole socket. Only used by tests and by an explicit
// "shut everything down" action — never on normal shutdown, since the entire
// point is that sessions outlive us.
// SessionEnvValue reads one variable out of a session's environment.
//
// Sessions are given VIBEPANEL_URL and VIBEPANEL_TOKEN with -e at creation, and
// `set-environment` on a live session reaches only panes started after it. So
// what a session was handed when it was made is what its hooks will keep
// posting to for as long as it lives, whatever the panel is configured with
// now. Asking tmux is the only way to find out what that was.
//
// Returns "" with no error when the variable is not set, which is an ordinary
// state -- a session created before hooks were installed, or by hand.
func (c *Client) SessionEnvValue(ctx context.Context, name, key string) (string, error) {
	out, err := c.run(ctx, "show-environment", "-t", target(name), key)
	if err != nil {
		// Measured against a real tmux rather than assumed: a variable that was
		// never set is an *error*, "unknown variable: X", not the "-KEY" line
		// the manual's output format suggests. The first version of this looked
		// for the dash and reported a missing variable as a broken session.
		if strings.Contains(err.Error(), "unknown variable") {
			return "", nil
		}
		return "", err
	}
	// "KEY=value", or "-KEY" for one explicitly removed from the environment.
	if strings.HasPrefix(out, "-") {
		return "", nil
	}
	_, v, ok := strings.Cut(out, "=")
	if !ok {
		return "", nil
	}
	return v, nil
}

func (c *Client) KillServer(ctx context.Context) error {
	_, err := c.run(ctx, "kill-server")
	if errors.Is(err, ErrNoServer) {
		return nil
	}
	return err
}

// RunBackground starts a command from the tmux server, detached, with no
// session or window: `run-shell -b`. The process is the server's child, so
// it is in the server's mount namespace -- the sessions' -- and outlives
// the panel, which is what a FUSE mount the sessions read has to be
// (internal/mount). Its output goes nowhere, and so does its exit status:
// tmux prints "'cmd' returned 1" into whichever pane is current when a
// run-shell command fails, which put a failed unmount's words in the
// middle of somebody's session.
func (c *Client) RunBackground(ctx context.Context, argv []string) error {
	if len(argv) == 0 {
		return errors.New("tmux: nothing to run")
	}
	quoted := make([]string, len(argv))
	for i, a := range argv {
		quoted[i] = shellQuote(a)
	}
	_, err := c.run(ctx, "run-shell", "-b", "("+strings.Join(quoted, " ")+") >/dev/null 2>&1; exit 0")
	return err
}

// shellQuote is one argument for /bin/sh, single-quoted: the only quoting
// in which nothing inside is special but the quote itself.
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
