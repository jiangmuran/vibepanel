package fleet

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// fakeSys is a machine in memory: enough of users, files, links, units and
// ACLs for a whole apply to run against it, so what apply converges on --
// and what it does on the second run -- is checked without a root shell.
// make fleet-check is where the same is checked against the real thing.
type fakeSys struct {
	users       map[string][3]int // uid, gid, 0
	homes       map[string]string
	files       map[string]fakeFile
	links       map[string]string
	units       map[string]string // unit -> "active" / "inactive"
	enabled     map[string]bool
	acls        map[string]map[int]Mode
	ran         []string
	failRestart bool
	// untrusted are paths whose directories above are not root's alone:
	// Trusted refuses any path under one.
	untrusted map[string]bool
	// unreadable are key files the host daemon's user cannot open, until a
	// setfacl gives its group traverse on a directory above them.
	unreadable map[string]bool
	nextUID    int
	// real is a directory read from disk, not memory: the host's shared
	// files, which seeding tars straight off the disk.
	real string
}

type fakeFile struct {
	data     []byte
	mode     os.FileMode
	uid, gid int
	dir      bool
}

func newFake() *fakeSys {
	return &fakeSys{users: map[string][3]int{}, homes: map[string]string{}, files: map[string]fakeFile{},
		links: map[string]string{}, units: map[string]string{}, enabled: map[string]bool{},
		acls: map[string]map[int]Mode{}, nextUID: 900, untrusted: map[string]bool{}, unreadable: map[string]bool{}}
}

func (f *fakeSys) Trusted(p string, also int) error {
	for u := range f.untrusted {
		if strings.HasPrefix(p, u+"/") {
			return errors.New(u + " can be written by users other than root")
		}
	}
	return nil
}

func (f *fakeSys) CloseOthers(p string) error {
	f.ran = append(f.ran, "closeOthers "+p)
	if ff, ok := f.files[p]; ok {
		ff.mode &^= 0o007
		f.files[p] = ff
	}
	return nil
}

func (f *fakeSys) PrepareKey(p string, gid int) error {
	f.ran = append(f.ran, "prepareKey "+p)
	ff, ok := f.files[p]
	if !ok {
		return fs.ErrNotExist
	}
	ff.mode, ff.uid, ff.gid = 0o640, 0, gid
	f.files[p] = ff
	return nil
}

func (f *fakeSys) LookupUser(name string) (int, int, string, bool, error) {
	u, ok := f.users[name]
	return u[0], u[1], f.homes[name], ok, nil
}

func (f *fakeSys) UserName(uid int) (string, bool) {
	for n, u := range f.users {
		if u[0] == uid {
			return n, true
		}
	}
	return "", false
}

func (f *fakeSys) Run(ctx context.Context, stdin []byte, argv ...string) (string, error) {
	f.ran = append(f.ran, strings.Join(argv, " "))
	switch argv[0] {
	case "useradd":
		name := argv[len(argv)-1]
		f.nextUID++
		f.users[name] = [3]int{f.nextUID, f.nextUID, 0}
		for i, a := range argv {
			if a == "--home-dir" {
				f.homes[name] = argv[i+1]
			}
		}
	case "userdel":
		delete(f.users, argv[len(argv)-1])
	case "setfacl":
		dir := argv[len(argv)-1]
		if strings.HasPrefix(argv[2], "g:"+HostUser+":") {
			for k := range f.unreadable {
				if strings.HasPrefix(k, dir+"/") {
					delete(f.unreadable, k)
				}
			}
		}
	case "systemctl":
		unit := argv[len(argv)-1]
		switch argv[1] {
		case "is-active":
			if f.units[unit] == "" {
				return "inactive", errors.New("inactive")
			}
			return f.units[unit], nil
		case "is-enabled":
			if f.enabled[unit] {
				return "enabled", nil
			}
			return "disabled", errors.New("disabled")
		case "enable":
			f.enabled[unit] = true
			if argv[2] == "--now" {
				f.units[unit] = "active"
			}
		case "disable":
			delete(f.enabled, unit)
			delete(f.units, unit)
		case "restart", "reload-or-restart":
			if f.failRestart && strings.HasPrefix(unit, "vibepanel@") {
				return "", errors.New("restart failed")
			}
			f.units[unit] = "active"
		case "stop":
			delete(f.units, unit)
		}
	}
	return "", nil
}

func (f *fakeSys) RunAs(ctx context.Context, user, home string, stdin []byte, argv ...string) (string, error) {
	f.ran = append(f.ran, user+": "+strings.Join(argv, " "))
	if argv[0] == "test" {
		if f.unreadable[argv[len(argv)-1]] {
			return "", errors.New("exit status 1")
		}
		return "", nil
	}
	if len(argv) < 3 || argv[1] != "host" {
		return "", nil
	}
	switch argv[2] {
	case "link":
		if _, ok := f.links[argv[4]]; ok {
			return "", errors.New("already a link")
		}
		if _, ok := f.files[argv[4]]; ok {
			return "", errors.New("exists")
		}
		f.links[argv[4]] = argv[3]
	case "unlink":
		if f.links[argv[4]] == argv[3] {
			delete(f.links, argv[4])
		}
	case "seed":
		tr := tar.NewReader(bytes.NewReader(stdin))
		for {
			hdr, err := tr.Next()
			if err != nil {
				break
			}
			dest := filepath.Join(home, hdr.Name)
			if _, ok := f.files[dest]; ok {
				continue
			}
			if _, ok := f.links[dest]; ok {
				return "", errors.New("seeding over a link")
			}
			raw, _ := io.ReadAll(tr)
			uid := f.users[user]
			f.files[dest] = fakeFile{data: raw, mode: 0o644, uid: uid[0], gid: uid[1]}
		}
	}
	return "", nil
}

func (f *fakeSys) isReal(p string) bool { return f.real != "" && strings.HasPrefix(p, f.real) }

func (f *fakeSys) ReadFile(p string) ([]byte, error) {
	if f.isReal(p) {
		return os.ReadFile(p)
	}
	if ff, ok := f.files[p]; ok && !ff.dir {
		return ff.data, nil
	}
	return nil, fs.ErrNotExist
}

func (f *fakeSys) WriteFile(p string, data []byte, mode os.FileMode, uid, gid int) error {
	f.files[p] = fakeFile{data: append([]byte(nil), data...), mode: mode, uid: uid, gid: gid}
	return nil
}

func (f *fakeSys) Remove(p string) error {
	delete(f.files, p)
	delete(f.links, p)
	return nil
}

func (f *fakeSys) Lstat(p string) (os.FileInfo, error) {
	if _, ok := f.files[p]; !ok && f.isReal(p) {
		return os.Lstat(p)
	}
	if _, ok := f.links[p]; ok {
		return fakeInfo{name: p, f: fakeFile{mode: os.ModeSymlink | 0o777}}, nil
	}
	return f.Stat(p)
}

func (f *fakeSys) Stat(p string) (os.FileInfo, error) {
	// Memory first: apply's own chmod and chown of the real directory are
	// recorded here, since the test cannot make root own anything.
	if ff, ok := f.files[p]; ok {
		return fakeInfo{name: p, f: ff}, nil
	}
	if f.isReal(p) {
		return os.Stat(p)
	}
	// The directories above anything that exists exist, root's and 0755.
	for k := range f.files {
		if strings.HasPrefix(k, p+"/") {
			return fakeInfo{name: p, f: fakeFile{mode: 0o755, dir: true}}, nil
		}
	}
	return nil, fs.ErrNotExist
}

func (f *fakeSys) Readlink(p string) (string, error) {
	if t, ok := f.links[p]; ok {
		return t, nil
	}
	return "", fs.ErrNotExist
}

func (f *fakeSys) MkdirAll(p string, mode os.FileMode, uid, gid int) error {
	f.files[p] = fakeFile{mode: mode, uid: uid, gid: gid, dir: true}
	return nil
}

func (f *fakeSys) TreeACL(p string, uid int, m Mode, apply bool) (bool, error) {
	have := f.acls[p][uid]
	if m == Private {
		if have == "" {
			return false, nil
		}
		if apply {
			delete(f.acls[p], uid)
		}
		return true, nil
	}
	if have == m {
		return false, nil
	}
	if apply {
		if f.acls[p] == nil {
			f.acls[p] = map[int]Mode{}
		}
		f.acls[p][uid] = m
	}
	return true, nil
}

type fakeInfo struct {
	name string
	f    fakeFile
}

func (i fakeInfo) Name() string { return filepath.Base(i.name) }
func (i fakeInfo) Size() int64  { return int64(len(i.f.data)) }
func (i fakeInfo) Mode() os.FileMode {
	if i.f.dir {
		return i.f.mode | os.ModeDir
	}
	return i.f.mode
}
func (i fakeInfo) ModTime() time.Time { return time.Time{} }
func (i fakeInfo) IsDir() bool        { return i.f.dir }
func (i fakeInfo) Sys() any {
	return &syscall.Stat_t{Uid: uint32(i.f.uid), Gid: uint32(i.f.gid)}
}

// fleetOnDisk writes host.toml and profiles where LoadHost and LoadProfile
// read them; everything apply writes goes to the fake.
type fleetOnDisk struct {
	t    *testing.T
	home string
	p    Paths
	sys  *fakeSys
	pl   *Planner
}

func newFleetOnDisk(t *testing.T, hostToml string, profiles map[string]string) *fleetOnDisk {
	t.Helper()
	dir := t.TempDir()
	p := Paths{Etc: filepath.Join(dir, "etc"), State: filepath.Join(dir, "state"), Units: filepath.Join(dir, "units")}
	fo := &fleetOnDisk{t: t, p: p, sys: newFake()}
	fo.home = filepath.Join(dir, "home")
	fo.sys.real = fo.home
	fo.writeHost(hostToml)
	for n, body := range profiles {
		fo.writeProfile(n, body)
	}
	// The host's shared file exists, as the operator made it.
	if err := os.MkdirAll(fo.home, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fo.home, ".gitconfig"), []byte("[user]\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	pl, err := NewPlanner(p, fo.sys, "/usr/local/bin/vibepanel")
	if err != nil {
		t.Fatal(err)
	}
	fo.pl = pl
	return fo
}

func (fo *fleetOnDisk) writeHost(body string) {
	fo.t.Helper()
	body = strings.ReplaceAll(body, "HOMEBASE", fo.home)
	if err := WriteAtomic(fo.p.HostFile(), []byte(body), 0o644); err != nil {
		fo.t.Fatal(err)
	}
	if fo.pl != nil {
		h, err := LoadHost(fo.p)
		if err != nil {
			fo.t.Fatal(err)
		}
		fo.pl.H = h
	}
}

func (fo *fleetOnDisk) writeProfile(name, body string) {
	fo.t.Helper()
	if err := WriteAtomic(fo.p.ProfileFile(name), []byte(body), 0o644); err != nil {
		fo.t.Fatal(err)
	}
}

func (fo *fleetOnDisk) steps() []Step {
	fo.t.Helper()
	steps, err := fo.pl.AllSteps(nil)
	if err != nil {
		fo.t.Fatal(err)
	}
	return steps
}

func (fo *fleetOnDisk) apply() ([]Result, error) {
	return Apply(context.Background(), fo.steps())
}

func (fo *fleetOnDisk) mustApply() {
	fo.t.Helper()
	if res, err := fo.apply(); err != nil {
		for _, r := range res {
			if r.Err != "" {
				fo.t.Log(r.EN, ": ", r.Err)
			}
		}
		fo.t.Fatal(err)
	}
}

func (fo *fleetOnDisk) plan() []Step {
	return Plan(context.Background(), fo.steps())
}

func (fo *fleetOnDisk) mustConverge() {
	fo.t.Helper()
	if left := fo.plan(); len(left) > 0 {
		for _, s := range left {
			fo.t.Errorf("still to do after apply: %s %s", s.EN, s.Err)
		}
	}
}

func planHas(steps []Step, sub string) bool {
	for _, s := range steps {
		if strings.Contains(s.EN, sub) {
			return true
		}
	}
	return false
}

const applyHost = `
home_base = "HOMEBASE"

[volumes.mono]
path = "/srv/mono"
team = "write"

[home]
".gitconfig" = "read"
`

func TestAnApplyConvergesAndASecondChangesNothing(t *testing.T) {
	fo := newFleetOnDisk(t, applyHost, map[string]string{"alice": "preset = \"team\"\nlogin = \"alice\"\nmemory = \"1G\"\n"})
	// On a machine where nothing exists yet the plan is a plan, not a list
	// of errors about the volume apply is about to make.
	for _, s := range fo.plan() {
		if s.Err != "" {
			t.Errorf("a fresh machine's plan has an error: %s: %s", s.EN, s.Err)
		}
	}
	fo.mustApply()
	fo.mustConverge()
	if fo.sys.links["/var/lib/vibepanel/instances/alice/.gitconfig"] != filepath.Join(fo.home, ".gitconfig") {
		t.Error("the read share is not a link to the host's file")
	}
	if fo.sys.acls["/srv/mono"][fo.sys.users["vp-alice"][0]] != Write {
		t.Error("the volume is not shared for writing")
	}
}

func TestReadThenSeedThenReadAgain(t *testing.T) {
	fo := newFleetOnDisk(t, applyHost, map[string]string{"alice": "preset = \"team\"\n"})
	fo.mustApply()
	dest := "/var/lib/vibepanel/instances/alice/.gitconfig"

	fo.writeProfile("alice", "preset = \"team\"\n[home]\n\".gitconfig\" = \"seed\"\n")
	fo.mustApply()
	fo.mustConverge()
	if _, ok := fo.sys.links[dest]; ok {
		t.Error("seed left the link to the host's file in place")
	}
	if _, ok := fo.sys.files[dest]; !ok {
		t.Error("seed did not copy the file")
	}
	if fo.sys.acls[filepath.Join(fo.home, ".gitconfig")][fo.sys.users["vp-alice"][0]] != "" {
		t.Error("seed left the instance able to read the host's file")
	}

	// Back to read: the copy is the instance's now, and apply says so
	// rather than overwrite it or fail without a word.
	fo.writeProfile("alice", "preset = \"team\"\n")
	var said string
	for _, s := range fo.plan() {
		if s.Err != "" {
			said = s.Err
		}
	}
	if !strings.Contains(said, "instance's own") {
		t.Errorf("going back to read over a seeded copy says %q", said)
	}
}

func TestAChangedEnvironmentRestartsThePanelEvenAfterAFailure(t *testing.T) {
	fo := newFleetOnDisk(t, applyHost, map[string]string{"alice": "preset = \"team\"\n"})
	fo.mustApply()

	fo.writeProfile("alice", "preset = \"team\"\n[network]\negress = \"allow-list\"\nallow = [\"github.com\"]\n")
	// The plan shows the restart apply will make, not only the file.
	if !planHas(fo.plan(), "restart its panel") {
		t.Error("the plan leaves out the restart a changed environment needs")
	}
	fo.sys.failRestart = true
	if _, err := fo.apply(); err == nil {
		t.Fatal("a failed restart was not reported")
	}
	// A new planner, as the next `host apply` is: nothing in memory
	// remembers the restart, and the environment file already matches.
	fo.sys.failRestart = false
	fo.pl.restart = map[string]bool{}
	if !planHas(fo.plan(), "restart its panel") {
		t.Fatal("a restart that failed is forgotten by the next apply")
	}
	fo.mustApply()
	fo.mustConverge()
}

func TestAShareRemovedFromTheHostIsTakenBack(t *testing.T) {
	fo := newFleetOnDisk(t, applyHost, map[string]string{"alice": "preset = \"team\"\n"})
	fo.mustApply()
	uid := fo.sys.users["vp-alice"][0]
	if fo.sys.acls["/srv/mono"][uid] == "" {
		t.Fatal("not shared to begin with")
	}
	// The volume is gone from host.toml: no profile line can name it now.
	fo.writeHost("home_base = \"HOMEBASE\"\n[home]\n\".gitconfig\" = \"read\"\n")
	if !planHas(fo.plan(), "no longer in host.toml") {
		t.Error("the plan does not take back a volume removed from host.toml")
	}
	fo.mustApply()
	fo.mustConverge()
	if fo.sys.acls["/srv/mono"][uid] != "" {
		t.Error("a volume removed from host.toml is still shared")
	}
	if _, ok := fo.sys.links["/var/lib/vibepanel/instances/alice/volumes/mono"]; ok {
		t.Error("the link to a removed volume is still in the home")
	}
}

func TestAVolumeMadePrivateIsTakenBackOnceAndForTheRightReason(t *testing.T) {
	fo := newFleetOnDisk(t, applyHost, map[string]string{"alice": "preset = \"team\"\n"})
	fo.mustApply()
	fo.writeProfile("alice", "preset = \"team\"\n[volumes]\nmono = \"private\"\n")
	plan := fo.plan()
	if planHas(plan, "no longer in host.toml") {
		t.Error("a volume still in host.toml is taken back \"because it is no longer in host.toml\"")
	}
	links := 0
	for _, s := range plan {
		if strings.Contains(s.EN, "remove the link ~/volumes/mono") {
			links++
		}
	}
	if links != 1 || !planHas(plan, "take volume mono away") {
		t.Errorf("the plan removes the link %d times and takes the volume away: %v", links, planHas(plan, "take volume mono away"))
	}
	fo.mustApply()
	fo.mustConverge()
	if fo.sys.acls["/srv/mono"][fo.sys.users["vp-alice"][0]] != "" {
		t.Error("the volume is still shared")
	}
}

func TestAVolumeSomebodyOwnsStaysTheirsToWorkIn(t *testing.T) {
	fo := newFleetOnDisk(t, applyHost, map[string]string{"alice": "preset = \"team\"\n"})
	// dev's checkout, shared from dev's home.
	fo.sys.users["dev"] = [3]int{1000, 1000, 0}
	fo.sys.files["/srv/mono"] = fakeFile{mode: 0o750, uid: 1000, gid: 1000, dir: true}
	fo.mustApply()
	fo.mustConverge()
	if fo.sys.acls["/srv/mono"][1000] != Write {
		t.Error("the owner of a shared directory cannot change what instances make in it")
	}

	// The same volume made by root, created by an instance's own user, or
	// left owned by a uid nobody has any more (a purged instance's), gives
	// its owner nothing: root needs nothing, an instance would be handed the
	// whole volume, and the next account made may be given that uid.
	for _, owner := range []string{"root", "instance", "nobody's"} {
		fo := newFleetOnDisk(t, applyHost, map[string]string{"alice": "preset = \"team\"\n[volumes]\nmono = \"read\"\n"})
		fo.mustApply()
		uid := 0
		switch owner {
		case "instance":
			uid = fo.sys.users["vp-alice"][0]
		case "nobody's":
			uid = 4242
		}
		fo.sys.files["/srv/mono"] = fakeFile{mode: 0o750, uid: uid, gid: uid, dir: true}
		fo.mustApply()
		fo.mustConverge()
		if m := fo.sys.acls["/srv/mono"][uid]; owner == "instance" && m != Read || owner != "instance" && m != "" {
			t.Errorf("a volume owned by %s gave its owner %q", owner, m)
		}
	}
}

func TestRemovingConvergesAndDeclaringAgainGetsAFreshToken(t *testing.T) {
	fo := newFleetOnDisk(t, applyHost, map[string]string{"alice": "preset = \"team\"\n"})
	fo.mustApply()
	old := fo.pl.State.Instances["alice"].Token
	if err := os.Remove(fo.p.ProfileFile("alice")); err != nil {
		t.Fatal(err)
	}
	rm := func() []Step { return append(fo.pl.RemoveSteps("alice", false), fo.pl.FinishSteps(nil)...) }
	if _, err := Apply(context.Background(), rm()); err != nil {
		t.Fatal(err)
	}
	if left := Plan(context.Background(), rm()); len(left) > 0 {
		for _, s := range left {
			t.Errorf("removing twice still has: %s", s.EN)
		}
	}
	if fo.sys.acls["/srv/mono"][fo.sys.users["vp-alice"][0]] != "" {
		t.Error("rm left the volume shared")
	}
	// Kept for a re-declaration, the user is still a user: it reaches
	// nothing rather than whatever this machine reaches.
	rs, _ := fo.sys.ReadFile(fo.p.RulesetFile())
	if !strings.Contains(string(rs), "skuid "+strconv.Itoa(fo.sys.users["vp-alice"][0])+" counter reject") {
		t.Errorf("a removed instance's kept user has its egress open:\n%s", rs)
	}
	fo.writeProfile("alice", "preset = \"team\"\n")
	fo.mustApply()
	if tok := fo.pl.State.Instances["alice"].Token; tok == "" || tok == old {
		t.Errorf("declared again, the instance has token %q (was %q)", tok, old)
	}
}

func TestAnInstanceWhoseProfileVanishedIsShutOut(t *testing.T) {
	fo := newFleetOnDisk(t, applyHost, map[string]string{"alice": "preset = \"team\"\n", "bob": "preset = \"team\"\n"})
	fo.mustApply()
	bob := fo.sys.users["vp-bob"][0]
	// Deleted by hand, not by `host rm`: its panel still runs, with a token.
	if err := os.Remove(fo.p.ProfileFile("bob")); err != nil {
		t.Fatal(err)
	}
	fo.pl.Warnings = nil
	fo.mustApply()
	rs, _ := fo.sys.ReadFile(fo.p.RulesetFile())
	if !strings.Contains(string(rs), "skuid "+strconv.Itoa(bob)+" counter reject") {
		t.Errorf("an instance with no profile is not shut out:\n%s", rs)
	}
	if len(fo.pl.Warnings) == 0 {
		t.Error("nothing tells the operator about the instance with no profile")
	}
}

// A panel starts after the firewall that holds it is loaded, on the first
// apply as on every other: started first, an instance whose egress is none
// was on the internet for as long as the rest of apply took.
func TestTheFirewallIsLoadedBeforeAnyPanelStarts(t *testing.T) {
	fo := newFleetOnDisk(t, applyHost, map[string]string{"alice": "preset = \"team\"\n[network]\negress = \"none\"\n"})
	fo.mustApply()
	load, start := -1, -1
	for i, r := range fo.sys.ran {
		if r == "systemctl reload-or-restart "+FirewallUnitName && load < 0 {
			load = i
		}
		if r == "systemctl enable --now vibepanel@alice" && start < 0 {
			start = i
		}
	}
	if load < 0 || start < 0 || load > start {
		t.Errorf("the firewall is loaded at %d and the panel started at %d:\n%s", load, start, strings.Join(fo.sys.ran, "\n"))
	}
	fo.mustConverge()
}

// A key the daemon's own user cannot open is not a key it has: the step that
// prepares it checks as that user, gives its group traverse on the way, and
// says so when that is not enough.
func TestTheKeyProxyCanOpenTheKeyItIsGiven(t *testing.T) {
	host := applyHost + "\n[accounts.team]\nkind = \"anthropic\"\nkey_file = \"/etc/vp/secrets/team.key\"\n"
	fo := newFleetOnDisk(t, host, map[string]string{"alice": "preset = \"team\"\n"})
	key := "/etc/vp/secrets/team.key"
	fo.sys.files["/etc/vp/secrets"] = fakeFile{mode: 0o700, dir: true}
	fo.sys.files[key] = fakeFile{data: []byte("sk\n"), mode: 0o600}
	fo.sys.unreadable[key] = true
	fo.mustApply()
	if fo.sys.unreadable[key] {
		t.Errorf("the daemon still cannot open the key:\n%s", strings.Join(fo.sys.ran, "\n"))
	}
	fo.mustConverge()
	// A second apply, where the file is right and the daemon still cannot
	// open it, is a plan with the step in it rather than "nothing to do".
	fo.sys.unreadable[key] = true
	pl := fo.plan()
	if !planHas(pl, "let the key proxy read") {
		t.Error("plan says nothing to change while the daemon cannot open the key")
	}
	// The daemon loaded while it could not read the key; it is told to
	// load again rather than waiting for a request to find out.
	if !planHas(pl, "reload the host daemon") {
		t.Error("fixing the key does not reload the host daemon")
	}
	// And when traverse does not fix it, apply fails, saying who cannot.
	fo.sys.files["/etc/vp/secrets"] = fakeFile{mode: 0o701, dir: true} // already passable: no setfacl to run
	res, err := fo.apply()
	if err == nil {
		t.Fatal("apply succeeded while the daemon cannot open the key")
	}
	said := false
	for _, r := range res {
		said = said || strings.Contains(r.Err, "cannot open "+key)
	}
	if !said {
		t.Errorf("the failure does not say the daemon cannot open the key: %+v", res)
	}
}

// Root does nothing by path below a directory somebody else can write.
func TestRootActsByPathOnlyBelowItsOwnDirectories(t *testing.T) {
	fo := newFleetOnDisk(t, applyHost, map[string]string{"alice": "preset = \"team\"\n"})
	fo.sys.untrusted["/srv"] = true
	// Said in the plan as something that cannot be done, not as a change.
	for _, st := range fo.plan() {
		if strings.Contains(st.EN, "/srv/mono") && !strings.HasPrefix(st.EN, "link ") && st.Err == "" {
			t.Errorf("the plan offers to do it: %s", st.EN)
		}
	}
	res, err := fo.apply()
	if err == nil {
		t.Fatal("apply made a volume under a directory others can write")
	}
	for _, r := range res {
		// The link is made as the instance, never as root.
		if strings.Contains(r.EN, "/srv/mono") && r.Done && !strings.HasPrefix(r.EN, "link ") {
			t.Errorf("done anyway: %s", r.EN)
		}
	}
	if _, ok := fo.sys.files["/srv/mono"]; ok {
		t.Error("the volume was made")
	}
	if len(fo.sys.acls["/srv/mono"]) > 0 {
		t.Error("an ACL was set")
	}
}

// Egress none and allow-list take the machine's resolver away from the
// panel's namespace (a drop-in) and from the sessions' (the environment
// prepare reads); egress all keeps it.
func TestARestrictedInstanceHasNoResolver(t *testing.T) {
	fo := newFleetOnDisk(t, applyHost, map[string]string{
		"alice": "preset = \"team\"\n[network]\negress = \"none\"\n",
		"bob":   "preset = \"team\"\n",
	})
	fo.mustApply()
	dropin := func(n string) string {
		raw, _ := fo.sys.ReadFile(filepath.Join(fo.p.Units, "vibepanel@"+n+".service.d", "50-fleet.conf"))
		return string(raw)
	}
	env := func(n string) string { raw, _ := fo.sys.ReadFile(fo.p.EnvFile(n)); return string(raw) }
	for _, p := range ResolverPaths {
		if !strings.Contains(dropin("alice"), "-"+p) {
			t.Errorf("alice's panel can reach %s", p)
		}
	}
	if !strings.Contains(env("alice"), "VIBEPANEL_FLEET_NO_RESOLVER=1\n") {
		t.Error("alice's sessions are not told to mask the resolver")
	}
	if dropin("bob") != "" || strings.Contains(env("bob"), "NO_RESOLVER") {
		t.Error("bob, with egress all, lost the resolver")
	}
	fo.mustConverge()
	// Opened up again: the drop-in goes and the panel restarts to lose it.
	fo.writeProfile("alice", "preset = \"team\"\n")
	fo.sys.ran = nil
	fo.mustApply()
	if dropin("alice") != "" {
		t.Error("the drop-in stayed after egress went back to all")
	}
	if !strings.Contains(strings.Join(fo.sys.ran, "\n"), "systemctl restart vibepanel@alice") {
		t.Error("alice's panel was not restarted to lose its mask")
	}
	fo.mustConverge()
}
