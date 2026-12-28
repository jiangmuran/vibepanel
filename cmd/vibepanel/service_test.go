package main

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jiangmuran/vibepanel/internal/config"
)

func TestMain(m *testing.M) {
	if len(os.Args) >= 4 && os.Args[1] == "service" && os.Args[2] == "prepare" {
		if err := servicePrepare(os.Args[3:]); err != nil {
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// The management command is a mapping and nothing else, which is why plan() is
// pure: the interesting failures are "it ran the user command against a system
// unit" and "it asked for a password to read your own log", and both are
// visible in an argv without a service manager, a Mac or root anywhere near
// the test.

func writeFile(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestDetectServicePicksTheKindThatIsInstalled(t *testing.T) {
	home := t.TempDir()
	dest := t.TempDir()

	if got := detectService("linux", home, dest, "1000").Kind; got != svcNone {
		t.Errorf("with nothing installed, kind is %q, want none", got)
	}
	if got := detectService("darwin", home, dest, "501").Kind; got != svcNone {
		t.Errorf("with no plist, kind is %q, want none", got)
	}

	writeFile(t, filepath.Join(home, ".config", "systemd", "user", "vibepanel.service"))
	if got := detectService("linux", home, dest, "1000").Kind; got != svcUser {
		t.Errorf("with a user unit, kind is %q, want user", got)
	}

	// Both present is the state the installer refuses to create and the
	// runbook has a section for. The system one wins, because that is the
	// order the installer resolves an ambiguous re-run in — the two answers
	// disagreeing is how somebody stops one panel and watches the other keep
	// serving.
	writeFile(t, filepath.Join(dest, "etc", "systemd", "system", "vibepanel.service"))
	if got := detectService("linux", home, dest, "1000").Kind; got != svcSystem {
		t.Errorf("with both units, kind is %q, want system", got)
	}

	mac := t.TempDir()
	writeFile(t, filepath.Join(mac, "Library", "LaunchAgents", macLabel+".plist"))
	got := detectService("darwin", mac, "", "501")
	if got.Kind != svcAgent {
		t.Errorf("with a plist, kind is %q, want agent", got.Kind)
	}
	if got.Log != filepath.Join(mac, "Library", "Logs", "vibepanel.log") {
		t.Errorf("the LaunchAgent log is %q; launchd has no journal, and the plist "+
			"writes to ~/Library/Logs/vibepanel.log", got.Log)
	}
}

func TestPlanIsTheRightCommandForEachKind(t *testing.T) {
	user := svcTarget{Platform: "linux", Kind: svcUser, Unit: "/h/.config/systemd/user/vibepanel.service",
		Bin: "/h/.local/bin/vibepanel", Root: []string{"sudo"}, UID: "1000"}
	system := svcTarget{Platform: "linux", Kind: svcSystem, Unit: "/etc/systemd/system/vibepanel.service",
		Bin: "/h/.local/bin/vibepanel", Root: []string{"sudo"}, UID: "1000"}
	agent := svcTarget{Platform: "darwin", Kind: svcAgent, Unit: "/h/Library/LaunchAgents/" + macLabel + ".plist",
		Log: "/h/Library/Logs/vibepanel.log", Bin: "/h/.local/bin/vibepanel", UID: "501"}

	cases := []struct {
		name string
		t    svcTarget
		sub  string
		want string
	}{
		{"user status", user, "status", "systemctl --user status vibepanel"},
		// enable --now rather than start: "run it" and "and after a reboot"
		// are the same request from anyone typing this.
		{"user start", user, "start", "systemctl --user enable --now vibepanel"},
		{"user stop", user, "stop", "systemctl --user stop vibepanel"},
		{"user restart", user, "restart", "systemctl --user restart vibepanel"},
		{"user logs", user, "logs", "journalctl --user -u vibepanel -n 40"},

		{"system status", system, "status", "sudo systemctl status vibepanel"},
		{"system start", system, "start", "sudo systemctl enable --now vibepanel"},
		{"system logs", system, "logs", "sudo journalctl -u vibepanel -n 40"},

		{"agent status", agent, "status", "launchctl print gui/501/" + macLabel},
		{"agent start", agent, "start", "launchctl bootstrap gui/501 " + agent.Unit},
		{"agent stop", agent, "stop", "launchctl bootout gui/501/" + macLabel},
		// kickstart -k, not bootout+bootstrap: the pair has a window in which
		// the job does not exist at all.
		{"agent restart", agent, "restart", "launchctl kickstart -k gui/501/" + macLabel},
		{"agent logs", agent, "logs", "tail -n 40 " + agent.Log},
	}
	for _, c := range cases {
		steps, err := plan(c.t, c.sub, svcOpts{})
		if err != nil {
			t.Errorf("%s: %v", c.name, err)
			continue
		}
		if len(steps) != 1 || steps[0].String() != c.want {
			t.Errorf("%s: got %v, want %q", c.name, steps, c.want)
		}
	}
}

func TestOnlyTheSystemUnitAsksForRoot(t *testing.T) {
	// A user unit and a LaunchAgent live entirely inside $HOME. Asking for a
	// password to read your own log is how people stop reading it, and a sudo
	// in a non-interactive context is how a script hangs.
	for _, k := range []svcKind{svcUser, svcAgent} {
		tgt := svcTarget{Kind: k, Platform: "linux", Root: []string{"sudo"}, UID: "1000",
			Unit: "/h/u", Log: "/h/l", Bin: "/h/b"}
		if k == svcAgent {
			tgt.Platform = "darwin"
		}
		for _, sub := range []string{"status", "start", "stop", "restart", "logs", "uninstall"} {
			steps, err := plan(tgt, sub, svcOpts{})
			if err != nil {
				t.Fatalf("%s %s: %v", k, sub, err)
			}
			for _, s := range steps {
				if len(s.Argv) > 0 && s.Argv[0] == "sudo" {
					t.Errorf("%s %s runs sudo: %s", k, sub, s)
				}
			}
		}
	}
	sys := svcTarget{Kind: svcSystem, Platform: "linux", Root: []string{"sudo"}, UID: "1000",
		Unit: "/etc/systemd/system/vibepanel.service", Bin: "/h/b"}
	steps, err := plan(sys, "status", svcOpts{})
	if err != nil {
		t.Fatal(err)
	}
	if steps[0].Argv[0] != "sudo" {
		t.Errorf("the system unit needs root and this does not ask for it: %s", steps[0])
	}
	// ...and does not, when we already are root. detectService is what decides
	// that, so this is the pair that pins it.
	if root := detectService("linux", t.TempDir(), t.TempDir(), "0").Root; len(root) != 0 {
		t.Errorf("running as root, the plan still prefixes %v", root)
	}
}

func TestUninstallRemovesTheServiceAndNothingElse(t *testing.T) {
	// The one thing this must never do is take the database with it. Sessions
	// belong to tmux and survive regardless; the data directory holds the
	// password hashes, the passkeys and every project, and "uninstall" is
	// typed by people trying a different service kind.
	for _, tgt := range []svcTarget{
		{Kind: svcUser, Platform: "linux", Unit: "/h/.config/systemd/user/vibepanel.service", Bin: "/h/.local/bin/vibepanel", UID: "1000"},
		{Kind: svcSystem, Platform: "linux", Unit: "/etc/systemd/system/vibepanel.service", Bin: "/h/.local/bin/vibepanel", Root: []string{"sudo"}, UID: "1000"},
		{Kind: svcAgent, Platform: "darwin", Unit: "/h/Library/LaunchAgents/" + macLabel + ".plist", Bin: "/h/.local/bin/vibepanel", UID: "501"},
	} {
		steps, err := plan(tgt, "uninstall", svcOpts{})
		if err != nil {
			t.Fatal(err)
		}
		var removed []string
		stopped := false
		for _, s := range steps {
			if s.Remove != "" {
				removed = append(removed, s.Remove)
			}
			// A system install removes through `sudo rm -f`, because the unit
			// and the binary are both root's and os.Remove on either is a
			// permission error from a command that has already stopped the
			// service. Either mechanism counts as removed; leaving the file is
			// what this is about.
			if p := rmTarget(s.Argv); p != "" {
				removed = append(removed, p)
			}
			line := s.String()
			if strings.Contains(line, "disable --now") || strings.Contains(line, "bootout") {
				stopped = true
				if !s.Ignore {
					t.Errorf("%s: stopping a service that is not running must not abort the "+
						"uninstall, or a half-installed machine keeps its unit file: %s", tgt.Kind, s)
				}
			}
		}
		if !stopped {
			t.Errorf("%s: uninstall removes the unit file without stopping the service first", tgt.Kind)
		}
		want := map[string]bool{tgt.Unit: true, tgt.Bin: true}
		for _, r := range removed {
			if !want[r] {
				t.Errorf("%s: uninstall removes %q, which is neither the unit nor the binary", tgt.Kind, r)
			}
			delete(want, r)
		}
		for r := range want {
			t.Errorf("%s: uninstall leaves %q behind", tgt.Kind, r)
		}
	}
}

func TestUpgradeWorksWithNoServiceInstalled(t *testing.T) {
	// `upgrade` is the one subcommand that has to work before anything is
	// installed — it is what `vibepanel service` offers somebody who ran the
	// binary from a tarball and never installed a unit.
	none := detectService("linux", t.TempDir(), t.TempDir(), "1000")
	steps, err := plan(none, "upgrade", svcOpts{})
	if err != nil {
		t.Fatalf("upgrade with nothing installed: %v", err)
	}
	if len(steps) != 1 || !strings.Contains(steps[0].String(), installURL) {
		t.Errorf("upgrade does not run the published one-liner: %v", steps)
	}
	// Everything else must say so rather than produce a command that fails.
	for _, sub := range []string{"status", "start", "logs", "uninstall"} {
		if _, err := plan(none, sub, svcOpts{}); err == nil {
			t.Errorf("%s with nothing installed produced a command instead of an explanation", sub)
		}
	}
}

// The panel upgrades a system install by running `sudo ... service upgrade`
// and treats the first byte on stdout as "sudo let it run": sudo writes every
// prompt, warning and refusal to stderr. So the first thing this command writes
// is a line, on stdout, before anything that waits on the network -- the
// installer's own first line only arrives once curl has fetched it.
func TestUpgradeSpeaksOnStdoutBeforeTheNetwork(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stdout
	os.Stdout = w
	runErr := cmdService([]string{"upgrade", "--dry-run"})
	os.Stdout = old
	w.Close()
	out, _ := io.ReadAll(r)
	if runErr != nil {
		t.Fatalf("service upgrade --dry-run: %v", runErr)
	}
	first, _, _ := strings.Cut(string(out), "\n")
	if first != upgradeBanner {
		t.Errorf("first line on stdout = %q, want %q before the installer runs; all of it:\n%s", first, upgradeBanner, out)
	}
}

func TestEveryDocumentedServiceCommandIsHandled(t *testing.T) {
	// The same shape as TestEveryDocumentedCommandExists, and for the same
	// reason: the help text and the dispatch were separate lists once.
	var documented []string
	for _, line := range strings.Split(serviceCommands, "\n") {
		if f := strings.Fields(line); len(f) > 0 {
			documented = append(documented, f[0])
		}
	}
	if len(documented) == 0 {
		t.Fatal("serviceCommands parsed to nothing; this test compares nothing")
	}
	home := t.TempDir()
	writeFile(t, filepath.Join(home, ".config", "systemd", "user", "vibepanel.service"))
	tgt := detectService("linux", home, t.TempDir(), "1000")
	for _, sub := range documented {
		if sub == "token" {
			// Read out of the log rather than planned, which is why it has its
			// own test below.
			continue
		}
		if _, err := plan(tgt, sub, svcOpts{}); err != nil {
			t.Errorf("`vibepanel service %s` is offered in --help and nothing plans it: %v", sub, err)
		}
	}
}

func TestScrapeTokenReadsTheLastOne(t *testing.T) {
	// journalctl shape: every line carries a timestamp, the host and the unit,
	// so the token is the last field and not the line.
	log := strings.Join([]string{
		`Aug 27 09:00:01 box vibepanel[11]: vibepanel v1.0.0`,
		`Aug 27 09:00:01 box vibepanel[11]:   No account yet. Open http://box:8443 and use this one-time setup token:`,
		`Aug 27 09:00:01 box vibepanel[11]: `,
		`Aug 27 09:00:01 box vibepanel[11]:       AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`,
		`Aug 27 09:00:01 box vibepanel[11]: `,
		`Aug 27 10:00:01 box vibepanel[99]:   No account yet. Open http://box:8443 and use this one-time setup token:`,
		`Aug 27 10:00:01 box vibepanel[99]: `,
		`Aug 27 10:00:01 box vibepanel[99]:       BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB`,
	}, "\n")
	// A panel restarted before anyone claimed it has printed several, and only
	// the newest is live. Taking the first would hand somebody a token the
	// server has already forgotten, which fails as "bad setup token" and looks
	// like the wizard is broken.
	if got := scrapeToken(log); got != "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" {
		t.Errorf("scrapeToken = %q, want the most recent token", got)
	}
	// The plain-file shape a LaunchAgent writes: no prefix at all.
	plain := "  No account yet. Open http://mac:8443 and use this one-time setup token:\n\n      CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC\n"
	if got := scrapeToken(plain); got != "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC" {
		t.Errorf("scrapeToken on a LaunchAgent log = %q", got)
	}
	if got := scrapeToken("nothing here\nand nothing there\n"); got != "" {
		t.Errorf("scrapeToken invented %q out of a log with no token in it", got)
	}
	// A claimed panel prints the banner and never the token line. Returning
	// the URL or the version as if it were a token is worse than saying there
	// is none: it sends somebody to paste a wrong string into the wizard.
	claimed := "vibepanel v1.0.0\n  url          http://box:8443\n  data dir     /home/me/.local/share/vibepanel\n"
	if got := scrapeToken(claimed); got != "" {
		t.Errorf("scrapeToken on a claimed panel returned %q", got)
	}
}

// The system unit is looked for at an absolute path when DESTDIR is empty.
//
// DESTDIR is empty in every real install and set in every test in this file,
// so the one configuration that ships was the one nothing exercised.
// `filepath.Join("", "etc", ...)` is "etc/systemd/system/vibepanel.service" --
// relative, resolved against whatever directory the person happened to be in,
// and therefore never found.
//
// What that produced on a machine with a working system install: `vibepanel
// service token` answering "no vibepanel service is installed for this
// account" and naming the *user* path, `service uninstall` refusing for the
// same reason, and `sudo vibepanel` failing separately because the binary is
// under ~/.local/bin, which is not on root's PATH. The panel was running the
// whole time, which is what makes the message so hard to argue with.
func TestTheSystemUnitIsFoundWithNoDestdir(t *testing.T) {
	sys := detectService("linux", t.TempDir(), "", "1000").Unit
	// With no destdir the *default* is the user unit, so ask what path the
	// system branch would even test. Reaching in is the point: the bug is
	// entirely in how that string is built.
	got := systemUnitPath("")
	if !filepath.IsAbs(got) {
		t.Errorf("systemUnitPath(\"\") = %q, which is relative; it is resolved "+
			"against the working directory and never matches /etc", got)
	}
	if got != "/etc/systemd/system/vibepanel.service" {
		t.Errorf("systemUnitPath(\"\") = %q", got)
	}
	// And a destdir still prefixes it, because install-check depends on that.
	if want := "/tmp/x/etc/systemd/system/vibepanel.service"; systemUnitPath("/tmp/x") != want {
		t.Errorf("systemUnitPath(\"/tmp/x\") = %q, want %q", systemUnitPath("/tmp/x"), want)
	}
	_ = sys
}

// And the whole way through: a system unit on disk is detected as one.
func TestASystemUnitIsDetectedAsSystem(t *testing.T) {
	dest := t.TempDir()
	unit := filepath.Join(dest, "etc", "systemd", "system", "vibepanel.service")
	if err := os.MkdirAll(filepath.Dir(unit), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(unit, []byte("[Unit]\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	tgt := detectService("linux", t.TempDir(), dest, "1000")
	if tgt.Kind != svcSystem {
		t.Errorf("Kind = %v, want %v", tgt.Kind, svcSystem)
	}
	if tgt.Unit != unit {
		t.Errorf("Unit = %q, want %q", tgt.Unit, unit)
	}
}

// rmTarget is the path an `rm -f <path>` step deletes, or "" for anything else.
// `sudo` in front is expected: that is the only reason the step is a command.
func rmTarget(argv []string) string {
	for i, a := range argv {
		if a == "rm" && i+2 < len(argv) && argv[i+1] == "-f" {
			return argv[i+2]
		}
	}
	return ""
}

// The unit says where its binary is, and that is read rather than assumed.
//
// Three installs put it in three places: a system install in /usr/local/bin, a
// user install in ~/.local/bin, and a system install from before that split in
// ~/.local/bin as well. Guessing gets one of them wrong, which is a file left
// behind or -- worse -- a file removed that nobody named.
func TestTheBinaryComesFromTheUnitsExecStart(t *testing.T) {
	dest := t.TempDir()
	unit := filepath.Join(dest, "etc", "systemd", "system", "vibepanel.service")
	if err := os.MkdirAll(filepath.Dir(unit), 0o755); err != nil {
		t.Fatal(err)
	}
	write := func(body string) {
		t.Helper()
		if err := os.WriteFile(unit, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	write("[Service]\nExecStart=/opt/somewhere/vibepanel serve\n")
	if got := detectService("linux", "/h", dest, "1000").Bin; got != "/opt/somewhere/vibepanel" {
		t.Errorf("Bin = %q, want the unit's ExecStart", got)
	}

	// An old system install, which put it in the account's home.
	write("[Service]\nExecStart=/home/x/.local/bin/vibepanel serve\n")
	if got := detectService("linux", "/h", dest, "1000").Bin; got != "/home/x/.local/bin/vibepanel" {
		t.Errorf("Bin = %q; an older unit's path was not read", got)
	}

	// systemd's prefixes are not part of the path.
	write("[Service]\nExecStart=-/usr/local/bin/vibepanel serve\n")
	if got := detectService("linux", "/h", dest, "1000").Bin; got != "/usr/local/bin/vibepanel" {
		t.Errorf("Bin = %q; the `-` prefix was kept", got)
	}

	// Nothing usable falls back rather than inventing a path.
	for _, body := range []string{"[Service]\n", "[Service]\nExecStart=\n", "[Service]\nExecStart=vibepanel serve\n"} {
		write(body)
		want := filepath.Join(dest, "usr", "local", "bin", "vibepanel")
		if got := detectService("linux", "/h", dest, "1000").Bin; got != want {
			t.Errorf("with ExecStart %q: Bin = %q, want the default %q", body, got, want)
		}
	}
}

func TestPageShotBaseURLPrefersRunningPanelAddressBeforeLoopbackDefault(t *testing.T) {
	t.Setenv("VIBEPANEL_URL", "")
	dataDir := t.TempDir()
	cfg := config.Default()
	cfg.DataDir = dataDir
	cfg.Addr = ":18443"

	// Stale panel.url without data-dir lock falls back to cfg.LoopbackURL().
	if err := os.WriteFile(panelURLPath(dataDir), []byte("http://127.0.0.1:29999\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := pageShotBaseURL(cfg); got != "http://127.0.0.1:18443" {
		t.Fatalf("unlocked panel.url: pageShotBaseURL = %q, want %q", got, "http://127.0.0.1:18443")
	}

	// With the data-dir lock held by a running panel on :29999, panelAddress wins.
	release, err := config.LockDataDir(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if got := pageShotBaseURL(cfg); got != "http://127.0.0.1:29999" {
		t.Fatalf("locked panel.url: pageShotBaseURL = %q, want %q", got, "http://127.0.0.1:29999")
	}

	// Explicit VIBEPANEL_URL still overrides both.
	t.Setenv("VIBEPANEL_URL", "http://127.0.0.1:31111")
	if got := pageShotBaseURL(cfg); got != "http://127.0.0.1:31111" {
		t.Fatalf("explicit VIBEPANEL_URL: pageShotBaseURL = %q, want %q", got, "http://127.0.0.1:31111")
	}
}

func TestInstallerAsRootChownsUserPathsAndAccountDatabase(t *testing.T) {
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not available")
	}
	deploySrc, err := filepath.Abs(filepath.Join("..", "..", "deploy"))
	if err != nil {
		t.Fatal(err)
	}

	work := t.TempDir()
	rel := filepath.Join(work, "rel")
	relDeploy := filepath.Join(rel, "deploy")
	if err := os.MkdirAll(relDeploy, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{
		"install.sh",
		"vibepanel.service",
		"vibepanel-system.service",
		"vibepanel.env",
		"io.github.jiangmuran.vibepanel.plist",
	} {
		raw, err := os.ReadFile(filepath.Join(deploySrc, name))
		if err != nil {
			t.Fatalf("read deploy/%s: %v", name, err)
		}
		mode := os.FileMode(0o644)
		if name == "install.sh" {
			mode = 0o755
		}
		if err := os.WriteFile(filepath.Join(relDeploy, name), raw, mode); err != nil {
			t.Fatal(err)
		}
	}

	stubBin := filepath.Join(rel, "vibepanel")
	stubScript := `#!/bin/sh
if [ "$1" = "version" ]; then
  echo "vibepanel v1.0.0"
  exit 0
fi
if [ "$1" = "account" ] && [ "$2" = "create" ]; then
  printf 'XDG=%s\n' "${XDG_DATA_HOME:-}" > "$ACCT_LOG"
  dd="${VIBEPANEL_DATA_DIR:-$HOME/.local/share/vibepanel}"
  mkdir -p "$dd/tmux"
  printf 'sqlite' > "$dd/vibepanel.db"
  exit 0
fi
exit 0
`
	if err := os.WriteFile(stubBin, []byte(stubScript), 0o755); err != nil {
		t.Fatal(err)
	}

	fakeBin := filepath.Join(work, "fakebin")
	if err := os.MkdirAll(fakeBin, 0o755); err != nil {
		t.Fatal(err)
	}
	putFake := func(name, body string) string {
		p := filepath.Join(fakeBin, name)
		if err := os.WriteFile(p, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
		return p
	}
	putFake("id", `#!/bin/sh
case "$*" in
  "-u") echo 0 ;;
  "-un") echo root ;;
  "-u alice") echo 1001 ;;
  "-g alice") echo 1002 ;;
  "alice") exit 0 ;;
  *) exit 1 ;;
esac
`)
	putFake("chown", `#!/bin/sh
printf '%s\n' "$*" >> "$CHOWN_LOG"
exit 0
`)
	fakeSctl := putFake("systemctl", "#!/bin/sh\nexit 0\n")
	fakeTmux := putFake("tmux", "#!/bin/sh\necho 'tmux 3.6'\n")

	rootHome := filepath.Join(work, "root-home")
	aliceHome := filepath.Join(work, "alice-home")
	dest := filepath.Join(work, "dest")
	fakeInit := filepath.Join(work, "systemd-init")
	for _, d := range []string{rootHome, aliceHome, dest, fakeInit} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	chownLog := filepath.Join(work, "chown.log")
	acctLog := filepath.Join(work, "acct.log")

	cmd := exec.Command(
		bash,
		filepath.Join(relDeploy, "install.sh"),
		"--yes", "--no-enable", "--no-share-skill", "--no-tune-claude",
		"--username", "admin", "--password-env", "TEST_VP_PW",
	)
	cmd.Env = []string{
		"PATH=" + fakeBin + ":" + os.Getenv("PATH"),
		"USER=root",
		"HOME=" + rootHome,
		"XDG_DATA_HOME=" + filepath.Join(rootHome, ".local", "share"),
		"SUDO_USER=alice",
		"VIBEPANEL_HOME_OF=" + aliceHome,
		"VIBEPANEL_DESTDIR=" + dest,
		"VIBEPANEL_INIT_DIR=" + fakeInit,
		"VIBEPANEL_SYSTEMCTL=" + fakeSctl,
		"VIBEPANEL_TMUX_BIN=" + fakeTmux,
		"VIBEPANEL_ROOT_CMD=",
		"VIBEPANEL_CLAUDE_BIN=none",
		"LC_ALL=en_US.UTF-8",
		"TEST_VP_PW=correct-horse-battery-staple",
		"CHOWN_LOG=" + chownLog,
		"ACCT_LOG=" + acctLog,
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("install.sh failed: %v\n%s", err, out)
	}

	envInfo, err := os.Stat(filepath.Join(aliceHome, ".config", "vibepanel.env"))
	if err != nil {
		t.Fatalf("env file missing under aliceHome: %v", err)
	}
	if envInfo.Mode().Perm() != 0o600 {
		t.Errorf("env file perm = %o, want 0600", envInfo.Mode().Perm())
	}
	if _, err := os.Stat(filepath.Join(aliceHome, ".local", "share", "vibepanel", "vibepanel.db")); err != nil {
		t.Fatalf("account database missing under aliceHome: %v", err)
	}
	acctBytes, err := os.ReadFile(acctLog)
	if err != nil {
		t.Fatalf("read acct.log: %v", err)
	}
	if strings.TrimSpace(string(acctBytes)) != "XDG=" {
		t.Errorf("root XDG_DATA_HOME leaked into account create: %q", string(acctBytes))
	}

	chownBytes, err := os.ReadFile(chownLog)
	if err != nil {
		t.Fatalf("read chown.log: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(string(chownBytes)), "\n")
	have := map[string]bool{}
	for _, l := range lines {
		have[l] = true
	}
	for _, want := range []string{
		"-h 1001:1002 " + filepath.Join(aliceHome, ".config"),
		"-h 1001:1002 " + filepath.Join(aliceHome, ".config", "vibepanel.env"),
		"-h 1001:1002 " + filepath.Join(aliceHome, ".local"),
		"-h 1001:1002 " + filepath.Join(aliceHome, ".local", "share"),
		"-h 1001:1002 " + filepath.Join(aliceHome, ".local", "share", "vibepanel"),
		"-Rh 1001:1002 " + filepath.Join(aliceHome, ".local", "share", "vibepanel"),
	} {
		if !have[want] {
			t.Errorf("missing expected chown %q; got:\n%s", want, string(chownBytes))
		}
	}
	if have["-h 1001:1002 "+aliceHome] {
		t.Errorf("pre-existing home %s should not have been chowned", aliceHome)
	}
}

// The upgrade's own shell, run against a curl that fails and one that
// fetches: a fetch that fails must fail the upgrade. `curl | sh` exited 0
// when raw.githubusercontent.com answered 503, and the panel waited for a
// restart that was never coming.
func TestAnUpgradeWhoseFetchFailsFails(t *testing.T) {
	none := detectService("linux", t.TempDir(), t.TempDir(), "1000")
	steps, err := plan(none, "upgrade", svcOpts{})
	if err != nil || len(steps) != 1 {
		t.Fatalf("plan: %v %v", steps, err)
	}
	for _, c := range []struct {
		name, curl string
		wantRC     int
	}{
		{"503", `echo "curl: (22) The requested URL returned error: 503" >&2; exit 22`, 22},
		// The fetched installer runs, with --yes, and its status is the upgrade's.
		{"fetched", `while [ $# -gt 0 ]; do [ "$1" = -o ] && { shift; printf 'echo "installer $*" > "$VP_OUT"; exit 7\n' > "$1"; }; shift; done`, 7},
	} {
		t.Run(c.name, func(t *testing.T) {
			bin := t.TempDir()
			if err := os.WriteFile(filepath.Join(bin, "curl"), []byte("#!/bin/sh\n"+c.curl+"\n"), 0o755); err != nil {
				t.Fatal(err)
			}
			out := filepath.Join(t.TempDir(), "out")
			cmd := exec.Command(steps[0].Argv[0], steps[0].Argv[1:]...) //nolint:gosec // the plan's own argv
			cmd.Env = append(os.Environ(), "PATH="+bin+":/usr/bin:/bin", "VP_OUT="+out, "TMPDIR="+t.TempDir())
			msg, _ := cmd.CombinedOutput()
			if rc := cmd.ProcessState.ExitCode(); rc != c.wantRC {
				t.Errorf("exit %d, want %d (%s)", rc, c.wantRC, msg)
			}
			if c.name == "fetched" {
				if b, _ := os.ReadFile(out); strings.TrimSpace(string(b)) != "installer --yes" {
					t.Errorf("the installer ran as %q, want with --yes", b)
				}
			}
			if left, _ := filepath.Glob(filepath.Join(cmd.Env[len(cmd.Env)-1][len("TMPDIR="):], "*")); len(left) != 0 {
				t.Errorf("the fetched script was left behind: %v", left)
			}
		})
	}
}
