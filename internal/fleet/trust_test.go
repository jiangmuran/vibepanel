package fleet

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

// Every path root changes is apart from every other, and none is in a tree
// any user can write.
func TestPathsRootManagesDoNotNestOrSitInScratch(t *testing.T) {
	cases := map[string]string{
		"home_base inside a volume":       "home_base = \"/srv/team/home\"\n[volumes.team]\npath = \"/srv/team\"\n",
		"instances_root inside a volume":  "instances_root = \"/srv/team/i\"\n[volumes.team]\npath = \"/srv/team\"\n",
		"a volume inside a volume":        "[volumes.a]\npath = \"/srv/a\"\n[volumes.b]\npath = \"/srv/a/b\"\n",
		"a key inside a volume":           "[volumes.a]\npath = \"/srv/a\"\n[accounts.k]\nkind = \"anthropic\"\nkey_file = \"/srv/a/k\"\n",
		"a key inside home_base":          "home_base = \"/srv/h\"\n[accounts.k]\nkind = \"anthropic\"\nkey_file = \"/srv/h/k\"\n",
		"instances_root inside home_base": "home_base = \"/srv/h\"\ninstances_root = \"/srv/h/i\"\n",
		"a key in /tmp":                   "[accounts.k]\nkind = \"anthropic\"\nkey_file = \"/tmp/k\"\n",
		"a key in /var/tmp":               "[accounts.k]\nkind = \"anthropic\"\nkey_file = \"/var/tmp/x/k\"\n",
		"a volume in /dev/shm":            "[volumes.a]\npath = \"/dev/shm/a\"\n",
		"a volume in /var/tmp":            "[volumes.a]\npath = \"/var/tmp/a\"\n",
		"home_base in /tmp":               "home_base = \"/tmp/h\"\n",
		"instances_root in /tmp":          "instances_root = \"/tmp/i\"\n",
		"a key in the state directory":    "[accounts.k]\nkind = \"anthropic\"\nkey_file = \"/var/lib/vibepanel-host/k\"\n",
	}
	for why, src := range cases {
		if _, err := ParseHost([]byte(src)); err == nil {
			t.Errorf("%s: accepted", why)
		}
	}
	ok := "home_base = \"/srv/h\"\n[volumes.a]\npath = \"/srv/a\"\n[volumes.b]\npath = \"/srv/ab\"\n" +
		"[accounts.k]\nkind = \"anthropic\"\nkey_file = \"/etc/vibepanel/secrets/k\"\n" +
		"[accounts.j]\nkind = \"openai\"\nkey_file = \"/etc/vibepanel/secrets/k\"\n"
	if _, err := ParseHost([]byte(ok)); err != nil {
		t.Errorf("paths that are apart were refused: %v", err)
	}
	// A state directory other than the default is held to the same rule.
	dir := t.TempDir()
	p := Paths{Etc: dir}
	if err := os.WriteFile(p.HostFile(), []byte("[volumes.a]\npath = \"/srv/data\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	p.State = "/srv/data/state"
	if _, err := LoadHost(p); err == nil {
		t.Error("a volume holding the state directory was accepted")
	}
}

func TestTrustedPathRefusesWhatOthersCanWrite(t *testing.T) {
	if err := TrustedPath("/usr/bin/env", -1); err != nil {
		t.Fatalf("/usr/bin is root's on any machine this runs on: %v", err)
	}
	if fi, err := os.Stat("/tmp"); err == nil && fi.Mode().Perm()&0o002 != 0 {
		if err := TrustedPath("/tmp/vibepanel-key", -1); err == nil {
			t.Error("a path in /tmp was trusted")
		}
	}
	me := os.Getuid()
	if me == 0 {
		t.Skip("the rest needs a directory not owned by root")
	}
	base := t.TempDir()
	if err := TrustedPath(filepath.Join(base, "x"), me); err != nil {
		t.Skipf("the directories above the test's own are not this user's alone: %v", err)
	}
	if err := TrustedPath(filepath.Join(base, "x"), -1); err == nil {
		t.Error("a directory owned by a user who is not root was trusted")
	}
	open := filepath.Join(base, "open")
	if err := os.Mkdir(open, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(open, 0o775); err != nil {
		t.Fatal(err)
	}
	if err := TrustedPath(filepath.Join(open, "k"), me); err == nil {
		t.Error("a group-writable directory was trusted")
	}
	if err := os.Chmod(open, 0o757); err != nil {
		t.Fatal(err)
	}
	if err := TrustedPath(filepath.Join(open, "k"), me); err == nil {
		t.Error("an other-writable directory was trusted")
	}
	// A link from a trusted directory into the open one is the open one.
	safe := filepath.Join(base, "safe")
	if err := os.Mkdir(safe, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(open, filepath.Join(safe, "l")); err != nil {
		t.Fatal(err)
	}
	if err := TrustedPath(filepath.Join(safe, "l", "k"), me); err == nil {
		t.Error("a link into a directory others can write was followed and trusted")
	}
	if err := TrustedPath(filepath.Join(safe, "k"), me); err != nil {
		t.Errorf("the safe directory itself: %v", err)
	}
}

func TestRootNeverFollowsALinkAtTheKeyOrTheVolume(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "shadow")
	if err := os.WriteFile(target, []byte("root:secret\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "key")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadKeyFile(link); err == nil {
		t.Error("the daemon read a key through a link")
	}
	if err := prepareKey(link, os.Getgid()); err == nil {
		t.Error("prepareKey changed what a link names")
	}
	if err := closeOthers(link); err == nil {
		t.Error("closeOthers changed what a link names")
	}
	if fi, _ := os.Stat(target); fi.Mode().Perm() != 0o644 {
		t.Errorf("the link's target changed: %o", fi.Mode().Perm())
	}
	fifo := filepath.Join(dir, "fifo")
	if err := unix.Mkfifo(fifo, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadKeyFile(fifo); err == nil || !strings.Contains(err.Error(), "not a regular file") {
		t.Errorf("a fifo as a key: %v", err)
	}
	if _, err := ReadKeyFile(dir); err == nil || !strings.Contains(err.Error(), "not a regular file") {
		t.Errorf("a directory as a key: %v", err)
	}
	// Root closes a volume's top through a descriptor; a fifo put where the
	// volume was is not opened for it, nor changed.
	if err := closeOthers(fifo); err == nil || !strings.Contains(err.Error(), "not a regular file or a directory") {
		t.Errorf("closeOthers on a fifo: %v", err)
	}
	big := filepath.Join(dir, "big")
	if err := os.WriteFile(big, make([]byte, maxKeySize+10), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadKeyFile(big); err == nil {
		t.Error("a file larger than a key was read as one")
	}
	real := filepath.Join(dir, "real")
	if err := os.WriteFile(real, []byte(" sk-real \n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if k, err := ReadKeyFile(real); err != nil || k != "sk-real" {
		t.Errorf("a real key: %q %v", k, err)
	}
	if err := closeOthers(target); err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(target); fi.Mode().Perm() != 0o640 {
		t.Errorf("closeOthers left %o", fi.Mode().Perm())
	}
}

// A grants file sets the host's variables and nothing of the panel's, and
// every key is one variable.
func TestAGrantsFileSetsOnlyTheHostsVariables(t *testing.T) {
	write := func(env string) string {
		p := filepath.Join(t.TempDir(), "g.json")
		if err := os.WriteFile(p, []byte(`{"version":1,"instance":"a","env":`+env+`}`), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	for _, bad := range []string{
		`{"VIBEPANEL_TOKEN":"x"}`, `{"VIBEPANEL_SESSION_ID":"x"}`, `{"A=B":"x"}`, `{"A\nB":"x"}`,
		`{"1A":"x"}`, `{"":"x"}`, `{"A B":"x"}`,
	} {
		if _, err := ReadGrants(write(bad)); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
	if _, err := ReadGrants(write(`{"VIBEPANEL_FLEET_INSTANCE":"a","ANTHROPIC_BASE_URL":"x","_x":"y"}`)); err != nil {
		t.Errorf("refused the host's own: %v", err)
	}
	big := filepath.Join(t.TempDir(), "g.json")
	if err := os.WriteFile(big, []byte(`{"version":1,"instance":"a","preset":"`+strings.Repeat("x", 2<<20)+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadGrants(big); err == nil || !strings.Contains(err.Error(), "larger than") {
		t.Errorf("a grants file of several megabytes: %v", err)
	}
	if _, err := ReadGrants(filepath.Join(t.TempDir(), "none")); err != nil {
		t.Errorf("a missing file is not an error: %v", err)
	}
}
