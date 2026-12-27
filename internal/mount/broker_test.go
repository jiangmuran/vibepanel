package mount

import (
	"context"
	"os"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

// echoTab answers every request at once with what answer returns.
type echoTab struct {
	b      *Broker
	id     string
	mu     sync.Mutex
	got    []Request
	answer func(Request) Response
	closed string
}

func (e *echoTab) Send(r Request) error {
	e.mu.Lock()
	e.got = append(e.got, r)
	e.mu.Unlock()
	resp := Response{ID: r.ID}
	if e.answer != nil {
		resp = e.answer(r)
		resp.ID = r.ID
	}
	go e.b.Deliver(e.id, resp)
	return nil
}

func (e *echoTab) Close(reason string) { e.closed = reason }

func (e *echoTab) sent() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.got)
}

func brokerWith(t *testing.T, lim Limits, mode Mode) (*Broker, *echoTab, *time.Time) {
	t.Helper()
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	b := NewBroker(lim, nil)
	b.now = func() time.Time { return now }
	if err := b.Add(Spec{ID: "m", ProjectID: "p", Name: "laptop", Mode: mode, Kind: Live, Session: "s"}, nil); err != nil {
		t.Fatal(err)
	}
	tab := &echoTab{b: b, id: "m"}
	if _, err := b.Attach("m", tab); err != nil {
		t.Fatal(err)
	}
	b.MountdUp("m")
	return b, tab, &now
}

func do(b *Broker, r Request) string { return b.Do(context.Background(), "m", r).Err }

// TestWhatTheBrokerRefusesNeverReachesTheTab: each refusal is decided in
// the panel, before the laptop is asked.
func TestWhatTheBrokerRefusesNeverReachesTheTab(t *testing.T) {
	lim := DefaultLimits
	lim.MaxFile = 100
	b, tab, _ := brokerWith(t, lim, ReadWrite)
	cases := []struct {
		r    Request
		want string
	}{
		{Request{Op: OpRead, Path: "../etc/passwd"}, "EINVAL"},
		{Request{Op: OpRead, Path: "/etc/passwd"}, "EINVAL"},
		{Request{Op: OpRename, Path: "a", To: "../b"}, "EINVAL"},
		{Request{Op: OpWrite, Path: ".git/hooks/pre-commit", Data: []byte("x")}, "EACCES"},
		{Request{Op: OpCreate, Path: "sub/.GIT/config"}, "EACCES"},
		{Request{Op: OpWrite, Path: ".vscode/tasks.json", Data: []byte("x")}, "EACCES"},
		{Request{Op: OpRename, Path: "a.sh", To: ".git/hooks/post-checkout"}, "EACCES"},
		{Request{Op: OpRename, Path: "evil", To: ".git"}, "EACCES"},
		{Request{Op: OpRename, Path: "sub/.git", To: "x"}, "EACCES"},
		{Request{Op: OpRemove, Path: ".git/hooks"}, "EACCES"},
		{Request{Op: OpMkdir, Path: "deep/.vscode"}, "EACCES"},
		{Request{Op: OpWrite, Path: "big", Off: 90, Data: make([]byte, 20)}, "EFBIG"},
		{Request{Op: OpTrunc, Path: "big", Off: 101}, "EFBIG"},
	}
	for _, c := range cases {
		if got := do(b, c.r); got != c.want {
			t.Errorf("%s %s→%s: %q, want %q", c.r.Op, c.r.Path, c.r.To, got, c.want)
		}
	}
	if n := tab.sent(); n != 0 {
		t.Fatalf("the tab was asked %d times", n)
	}
	if st, _ := b.Get("m"); st.Refused != int64(len(cases)-3) {
		t.Errorf("refused %d", st.Refused)
	}
	// And what is allowed does reach it.
	if got := do(b, Request{Op: OpWrite, Path: "src/.github/workflow.yml", Data: []byte("x")}); got != "" {
		t.Fatalf("an ordinary write: %q", got)
	}
}

// TestAReadOnlyFolderIsAskedNothingButReads.
func TestAReadOnlyFolderIsAskedNothingButReads(t *testing.T) {
	b, tab, _ := brokerWith(t, DefaultLimits, ReadOnly)
	for _, op := range Writes {
		if got := do(b, Request{Op: op, Path: "a", To: "b"}); got != "EROFS" {
			t.Errorf("%s: %q", op, got)
		}
	}
	if tab.sent() != 0 {
		t.Fatal("a write reached the tab of a read-only folder")
	}
	if got := do(b, Request{Op: OpStat, Path: "a"}); got != "" || tab.sent() != 1 {
		t.Fatalf("a stat: %q", got)
	}
}

// TestBudgets: ops per second and bytes per hour, each reset by its clock.
func TestBudgets(t *testing.T) {
	lim := DefaultLimits
	lim.OpsPerSecond = 3
	lim.ReadPerHour = 10
	lim.WritePerHour = 8
	lim.MaxRead = 4
	b, tab, now := brokerWith(t, lim, ReadWrite)
	tab.answer = func(r Request) Response {
		if r.Op == OpRead {
			return Response{Data: make([]byte, r.Size)}
		}
		return Response{N: len(r.Data)}
	}
	for i := 0; i < 3; i++ {
		if got := do(b, Request{Op: OpStat}); got != "" {
			t.Fatal(got)
		}
	}
	if got := do(b, Request{Op: OpStat}); got != "EAGAIN" {
		t.Fatalf("the fourth op in a second: %q", got)
	}
	*now = now.Add(time.Second)
	if r := b.Do(context.Background(), "m", Request{Op: OpRead, Path: "f", Size: 99}); r.Err != "" || len(r.Data) != 4 {
		t.Fatalf("a read is cut to MaxRead: %q %d", r.Err, len(r.Data))
	}
	do(b, Request{Op: OpRead, Path: "f", Size: 4})
	if got := do(b, Request{Op: OpRead, Path: "f", Size: 4}); got != "EAGAIN" {
		t.Fatalf("past the hour's reads: %q", got)
	}
	*now = now.Add(time.Second)
	do(b, Request{Op: OpWrite, Path: "f", Data: make([]byte, 6)})
	if got := do(b, Request{Op: OpWrite, Path: "f", Data: make([]byte, 6)}); got != "ENOSPC" {
		t.Fatalf("past the hour's writes: %q", got)
	}
	*now = now.Add(time.Hour)
	if got := do(b, Request{Op: OpRead, Path: "f", Size: 4}); got != "" {
		t.Fatalf("an hour later: %q", got)
	}
}

// TestTheStateMachine: connecting → live ⇄ stalled → ended, and a stalled
// folder ends after the grace.
func TestTheStateMachine(t *testing.T) {
	b := NewBroker(DefaultLimits, nil)
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	b.now = func() time.Time { return now }
	_ = b.Add(Spec{ID: "m", ProjectID: "p", Name: "a", Mode: ReadOnly, Kind: Live, Session: "s"}, nil)
	state := func() State { st, _ := b.Get("m"); return st.State }
	if state() != Connecting {
		t.Fatal(state())
	}
	if do(b, Request{Op: OpStat}) != "EIO" {
		t.Fatal("no tab is EIO")
	}
	tab := &echoTab{b: b, id: "m"}
	detach, _ := b.Attach("m", tab)
	// A tab without a mountd is a folder nobody can read: not live.
	if state() != Connecting {
		t.Fatalf("a tab alone: %s", state())
	}
	gone := b.MountdUp("m")
	if state() != LiveState {
		t.Fatal(state())
	}
	gone()
	if state() != Stalled {
		t.Fatalf("mountd gone: %s", state())
	}
	b.MountdUp("m")
	if state() != LiveState {
		t.Fatalf("mountd back: %s", state())
	}
	tab2 := &echoTab{b: b, id: "m"}
	detach2, _ := b.Attach("m", tab2)
	detach()
	if state() != LiveState {
		t.Fatalf("one of two tabs gone: %s", state())
	}
	detach2()
	if state() != Stalled {
		t.Fatal(state())
	}
	now = now.Add(4 * time.Minute)
	b.Sweep()
	if state() != Stalled {
		t.Fatal("ended inside the grace")
	}
	now = now.Add(2 * time.Minute)
	b.Sweep()
	if st, _ := b.Get("m"); st.State != Ended || st.Reason != "tab" {
		t.Fatalf("%s %s", st.State, st.Reason)
	}
	if _, err := b.Attach("m", tab); err == nil {
		t.Fatal("an ended folder took a tab")
	}

	// A copy does not stall when its tab goes.
	_ = b.Add(Spec{ID: "c", ProjectID: "p", Name: "copy", Mode: ReadOnly, Kind: Snapshot, Session: "s"}, nil)
	ctab := &echoTab{b: b, id: "c"}
	cd, _ := b.Attach("c", ctab)
	b.Ready("c")
	cd()
	now = now.Add(time.Hour)
	b.Sweep()
	if st, _ := b.Get("c"); st.State != LiveState {
		t.Fatalf("a copy without its tab: %s", st.State)
	}
	b.EndSession("s")
	if st, _ := b.Get("c"); st.State != Ended {
		t.Fatal("signing out left the copy")
	}
}

// TestATabCannotAnswerWithWhatTheKernelCannotTake.
func TestATabCannotAnswerWithWhatTheKernelCannotTake(t *testing.T) {
	b, tab, _ := brokerWith(t, DefaultLimits, ReadOnly)
	tab.answer = func(r Request) Response {
		return Response{Err: map[Op]string{OpStat: "EPERM; rm -rf"}[r.Op], Entries: []Entry{{Name: "ok"}, {Name: "../up"}, {Name: "a/b"}, {Name: ".."}, {Name: ""}}}
	}
	if got := do(b, Request{Op: OpStat}); got != "EIO" {
		t.Fatalf("an unknown errno: %q", got)
	}
	r := b.Do(context.Background(), "m", Request{Op: OpList})
	if len(r.Entries) != 1 || r.Entries[0].Name != "ok" {
		t.Fatalf("entries: %+v", r.Entries)
	}
}

// TestPerProjectAndNames.
func TestPerProjectAndNames(t *testing.T) {
	b := NewBroker(DefaultLimits, nil)
	for i := 0; i < 4; i++ {
		if err := b.Add(Spec{ID: string(rune('a' + i)), ProjectID: "p", Name: string(rune('a' + i))}, nil); err != nil {
			t.Fatal(err)
		}
	}
	if err := b.Add(Spec{ID: "e", ProjectID: "p", Name: "e"}, nil); err != ErrTooMany {
		t.Fatalf("a fifth: %v", err)
	}
	if err := b.Add(Spec{ID: "f", ProjectID: "q", Name: "a"}, nil); err != nil {
		t.Fatalf("the same name in another project: %v", err)
	}
	if err := b.Add(Spec{ID: "g", ProjectID: "q", Name: "a"}, nil); err != ErrNameTaken {
		t.Fatalf("a name twice: %v", err)
	}
	b.End("a", "owner")
	if err := b.Add(Spec{ID: "h", ProjectID: "p", Name: "a"}, nil); err != nil {
		t.Fatalf("a name free again after unmounting: %v", err)
	}
}

func TestCleanPath(t *testing.T) {
	for _, ok := range []string{"", "a", "a/b.txt", ".hidden", "a/..b"} {
		if _, err := CleanPath(ok); err != nil {
			t.Errorf("%q refused", ok)
		}
	}
	for _, bad := range []string{"/a", "../a", "a/../b", "a//b", "a/", "./a", "a\\b", "a\x00b", ".."} {
		if _, err := CleanPath(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

// TestTheTwoProtectedListsAgree: the browser refuses the same paths the
// broker does. The browser's copy is the one that matters -- a session
// runs as the same user as mountd and could talk to the broker's socket
// by hand -- so a path added here and not there is not protected.
func TestTheTwoProtectedListsAgree(t *testing.T) {
	raw, err := os.ReadFile("../../web/src/components/mounts/protect.ts")
	if err != nil {
		t.Fatal(err)
	}
	src := string(raw)
	list := func(name string) []string {
		m := regexp.MustCompile(`(?s)export const ` + name + ` = \[(.*?)\]`).FindStringSubmatch(src)
		if m == nil {
			t.Fatalf("protect.ts has no %s", name)
		}
		var out []string
		for _, q := range regexp.MustCompile(`'([^']*)'`).FindAllStringSubmatch(m[1], -1) {
			out = append(out, q[1])
		}
		return out
	}
	if a, b := strings.Join(list("PROTECTED_EXACT"), ","), strings.Join(ProtectedExact, ","); a != b {
		t.Errorf("exact: browser %s, broker %s", a, b)
	}
	if a, b := strings.Join(list("PROTECTED_DIRS"), ","), strings.Join(ProtectedDirs, ","); a != b {
		t.Errorf("dirs: browser %s, broker %s", a, b)
	}
	if a, b := strings.Join(list("PROTECTED_NAMES"), ","), strings.Join(ProtectedNames, ","); a != b {
		t.Errorf("names: browser %s, broker %s", a, b)
	}
}
