package mount

import (
	"context"
	"errors"
	"sync"
	"time"
)

// Mode is what the sessions may do with the folder.
type Mode string

const (
	ReadOnly  Mode = "ro"
	ReadWrite Mode = "rw"
)

// Kind is how the folder reaches the sessions.
type Kind string

const (
	// Live is FUSE: every read is a request to the tab, nothing is copied.
	Live Kind = "live"
	// Snapshot is a copy uploaded by the tab, for a machine with no FUSE.
	// It is never synced both ways: changes to the copy come back only when
	// the person brings them back, file by file.
	Snapshot Kind = "snapshot"
)

// State is a mount's place in its life.
//
//	connecting ──tab answers──▶ live ◀──tab back──┐
//	     │                        │                │
//	     │                     tab gone ──▶ stalled ┘
//	     │                                   │ grace over, or ended by hand
//	     └──────────────────────────────────▶ ended(reason)
//
// While stalled every operation fails at once with EIO; nothing waits for
// the laptop to come back, because an agent blocked on a read is an agent
// that looks hung.
type State string

const (
	Connecting State = "connecting"
	LiveState  State = "live"
	Stalled    State = "stalled"
	Ended      State = "ended"
)

// Limits are the broker's budget. The tab keeps its own.
type Limits struct {
	PerProject   int
	MaxRead      int
	MaxFile      int64
	ReadPerHour  int64
	WritePerHour int64
	OpsPerSecond int
	Timeout      time.Duration
	Grace        time.Duration
}

// DefaultLimits are the published ones (docs/client-mounts.md).
var DefaultLimits = Limits{
	PerProject:   4,
	MaxRead:      1 << 20,
	MaxFile:      64 << 20,
	ReadPerHour:  2 << 30,
	WritePerHour: 512 << 20,
	OpsPerSecond: 400,
	Timeout:      20 * time.Second,
	Grace:        5 * time.Minute,
}

// Spec is what a mount is: everything that survives a panel restart.
type Spec struct {
	ID        string `json:"id"`
	ProjectID string `json:"projectId"`
	Name      string `json:"name"`
	Mode      Mode   `json:"mode"`
	Kind      Kind   `json:"kind"`
	// Dir is the absolute path the sessions see.
	Dir string `json:"dir"`
	// Session is the signed-in browser session it belongs to; signing that
	// browser out ends the mount. Never sent: it is the key the auth
	// sessions table is looked up by (internal/httpapi persists it beside
	// the spec, by name).
	Session string    `json:"-"`
	User    string    `json:"user"`
	Created time.Time `json:"created"`
}

// Change is one write the sessions made, for the page's list.
type Change struct {
	At   time.Time `json:"at"`
	Op   Op        `json:"op"`
	Path string    `json:"path"`
	To   string    `json:"to,omitempty"`
	N    int       `json:"n,omitempty"`
	Err  string    `json:"err,omitempty"`
}

// Status is what the page draws.
type Status struct {
	Spec
	State     State     `json:"state"`
	Reason    string    `json:"reason,omitempty"`
	Since     time.Time `json:"since"`
	Tabs      int       `json:"tabs"`
	Reads     int64     `json:"reads"`
	BytesRead int64     `json:"bytesRead"`
	Writes    int64     `json:"writes"`
	Written   int64     `json:"bytesWritten"`
	Refused   int64     `json:"refused"`
	LastOp    time.Time `json:"lastOp"`
}

// Tab is one browser connection serving a mount.
type Tab interface {
	Send(Request) error
	Close(reason string)
}

// Broker holds every mount.
type Broker struct {
	lim Limits
	now func() time.Time

	mu     sync.Mutex
	mounts map[string]*mnt
	// onChange is told when a mount's state changes, so the panel can
	// persist the list and tell its pages.
	onChange func()
}

type mnt struct {
	spec  Spec
	state State
	// mountd is how many connections the mount's helper has open: one,
	// or none while it is gone. A live folder is live only with a tab and
	// a mountd; a tab alone is a folder nobody can read, and called it
	// live while the mount had failed.
	mountd  int
	reason  string
	since   time.Time
	tabs    []Tab
	pending map[uint64]chan Response
	next    uint64
	// ender tells the connected mountd to unmount; cleanup is the panel's
	// own tidying after (the mountpoint, a copy, the secret). Two, because
	// the socket sets the first each time mountd connects, and one field
	// meant the panel's cleanup was replaced by the first connection.
	ender   func()
	cleanup func()

	reads, bytesRead, writes, written, refused int64
	lastOp                                     time.Time
	hour                                       time.Time
	readHour, writeHour                        int64
	second                                     time.Time
	opsSecond                                  int
	changes                                    []Change
}

// NewBroker makes one.
func NewBroker(lim Limits, onChange func()) *Broker {
	if onChange == nil {
		onChange = func() {}
	}
	return &Broker{lim: lim, now: time.Now, mounts: map[string]*mnt{}, onChange: onChange}
}

// ErrTooMany is a project already at PerProject mounts.
var ErrTooMany = errors.New("mount: this project already has as many folders as it may")

// ErrNameTaken is a second mount by one name in one project.
var ErrNameTaken = errors.New("mount: a folder by that name is already mounted here")

// ErrUnknown is an id the broker does not hold.
var ErrUnknown = errors.New("mount: no such mount")

// Add puts a mount in the broker, connecting. ender is called once when it
// ends, to unmount.
func (b *Broker) Add(s Spec, ender func()) error {
	b.mu.Lock()
	n := 0
	for _, m := range b.mounts {
		if m.spec.ProjectID == s.ProjectID && m.state != Ended {
			n++
			if m.spec.Name == s.Name {
				b.mu.Unlock()
				return ErrNameTaken
			}
		}
	}
	if n >= b.lim.PerProject {
		b.mu.Unlock()
		return ErrTooMany
	}
	b.mounts[s.ID] = &mnt{spec: s, state: Connecting, since: b.now(), pending: map[uint64]chan Response{}, cleanup: ender}
	b.mu.Unlock()
	b.onChange()
	return nil
}

// SetEnder replaces the function that unmounts, for a mount adopted after
// a restart whose mountd connects later.
// SetCleanup sets what the panel does after a mount ends, for one put
// back by Adopt.
func (b *Broker) SetCleanup(id string, f func()) {
	b.mu.Lock()
	if m := b.mounts[id]; m != nil {
		m.cleanup = f
	}
	b.mu.Unlock()
}

func (b *Broker) SetEnder(id string, ender func()) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if m := b.mounts[id]; m != nil {
		m.ender = ender
	}
}

// Spec returns a mount's spec.
func (b *Broker) Spec(id string) (Spec, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	m := b.mounts[id]
	if m == nil {
		return Spec{}, false
	}
	return m.spec, true
}

// List is every mount not yet forgotten, ended ones included for a while.
func (b *Broker) List() []Status {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]Status, 0, len(b.mounts))
	for _, m := range b.mounts {
		out = append(out, m.status())
	}
	return out
}

// Get is one mount's status.
func (b *Broker) Get(id string) (Status, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	m := b.mounts[id]
	if m == nil {
		return Status{}, false
	}
	return m.status(), true
}

// Changes is the write log, newest last.
func (b *Broker) Changes(id string) []Change {
	b.mu.Lock()
	defer b.mu.Unlock()
	m := b.mounts[id]
	if m == nil {
		return nil
	}
	return append([]Change(nil), m.changes...)
}

func (m *mnt) status() Status {
	return Status{
		Spec: m.spec, State: m.state, Reason: m.reason, Since: m.since, Tabs: len(m.tabs),
		Reads: m.reads, BytesRead: m.bytesRead, Writes: m.writes, Written: m.written, Refused: m.refused, LastOp: m.lastOp,
	}
}

// Attach makes a tab the one serving a mount (or a standby behind the one
// that is). It returns the function to call when the tab goes.
func (b *Broker) Attach(id string, t Tab) (func(), error) {
	b.mu.Lock()
	m := b.mounts[id]
	if m == nil || m.state == Ended {
		b.mu.Unlock()
		return nil, ErrUnknown
	}
	m.tabs = append(m.tabs, t)
	changed := b.settle(m)
	b.mu.Unlock()
	if changed {
		b.onChange()
	}
	return func() { b.detach(id, t) }, nil
}

// settle puts a mount in the state its tabs and mountd say, and fails
// what was in flight when it stops being live. Called with b.mu held;
// reports whether anything changed.
func (b *Broker) settle(m *mnt) bool {
	if m.state == Ended {
		return false
	}
	if m.spec.Kind != Live {
		// A copy needs no mountd and no tab: Ready makes it live.
		return false
	}
	up := len(m.tabs) > 0 && m.mountd > 0
	switch {
	case up && m.state != LiveState:
		m.state, m.since, m.reason = LiveState, b.now(), ""
		return true
	case !up && m.state == LiveState:
		m.state, m.since = Stalled, b.now()
		// What was in flight fails now, not at the timeout: the answer
		// is not coming.
		for rid, ch := range m.pending {
			ch <- Response{ID: rid, Err: "EIO"}
			delete(m.pending, rid)
		}
		return true
	}
	return false
}

// MountdUp records mountd connecting for a mount; the func it returns
// records it going.
func (b *Broker) MountdUp(id string) func() {
	b.mu.Lock()
	m := b.mounts[id]
	changed := false
	if m != nil {
		m.mountd++
		changed = b.settle(m)
	}
	b.mu.Unlock()
	if changed {
		b.onChange()
	}
	return func() {
		b.mu.Lock()
		changed := false
		if m != nil {
			m.mountd--
			changed = b.settle(m)
		}
		b.mu.Unlock()
		if changed {
			b.onChange()
		}
	}
}

func (b *Broker) detach(id string, t Tab) {
	b.mu.Lock()
	m := b.mounts[id]
	if m == nil {
		b.mu.Unlock()
		return
	}
	for i, x := range m.tabs {
		if x == t {
			m.tabs = append(m.tabs[:i], m.tabs[i+1:]...)
			break
		}
	}
	// A snapshot is a copy and does not need its tab; only a live folder
	// stalls when the tab goes (settle).
	changed := b.settle(m)
	b.mu.Unlock()
	if changed {
		b.onChange()
	}
}

// Deliver is a tab's answer.
func (b *Broker) Deliver(id string, r Response) {
	b.mu.Lock()
	defer b.mu.Unlock()
	m := b.mounts[id]
	if m == nil {
		return
	}
	if ch, ok := m.pending[r.ID]; ok {
		delete(m.pending, r.ID)
		if !ValidErr(r.Err) {
			r = Response{ID: r.ID, Err: "EIO"}
		}
		// A name that is a path would be a file the kernel cannot have.
		kept := r.Entries[:0]
		for _, e := range r.Entries {
			if CleanName(e.Name) {
				kept = append(kept, e)
			}
		}
		r.Entries = kept
		ch <- r
	}
}

// Do is one operation from mountd: checked, counted, relayed to the tab
// that serves the mount, and answered. It never blocks past Timeout and
// fails at once while no tab serves.
func (b *Broker) Do(ctx context.Context, id string, req Request) Response {
	fail := func(e string) Response { return Response{ID: req.ID, Err: e} }
	p, err := CleanPath(req.Path)
	if err != nil {
		return fail("EINVAL")
	}
	req.Path = p
	if req.Op == OpRename {
		if req.To, err = CleanPath(req.To); err != nil || req.To == "" {
			return fail("EINVAL")
		}
	}
	b.mu.Lock()
	m := b.mounts[id]
	if m == nil || m.state == Ended {
		b.mu.Unlock()
		return fail("EIO")
	}
	now := b.now()
	write := IsWrite(req.Op)
	refuse := func(e string) Response {
		m.refused++
		if write {
			m.log(Change{At: now, Op: req.Op, Path: req.Path, To: req.To, Err: e})
		}
		b.mu.Unlock()
		return fail(e)
	}
	if write && m.spec.Mode != ReadWrite {
		return refuse("EROFS")
	}
	moving := req.Op == OpRename || req.Op == OpRemove || req.Op == OpMkdir
	if write && (Protected(req.Path) || (moving && ProtectedMove(req.Path)) || (req.Op == OpRename && ProtectedMove(req.To))) {
		return refuse("EACCES")
	}
	if req.Op == OpRead && (req.Size <= 0 || req.Size > b.lim.MaxRead) {
		req.Size = b.lim.MaxRead
	}
	if req.Op == OpWrite && req.Off+int64(len(req.Data)) > b.lim.MaxFile {
		return refuse("EFBIG")
	}
	if req.Op == OpTrunc && req.Off > b.lim.MaxFile {
		return refuse("EFBIG")
	}
	if now.Sub(m.second) >= time.Second {
		m.second, m.opsSecond = now, 0
	}
	if m.opsSecond >= b.lim.OpsPerSecond {
		return refuse("EAGAIN")
	}
	m.opsSecond++
	if now.Sub(m.hour) >= time.Hour {
		m.hour, m.readHour, m.writeHour = now, 0, 0
	}
	if req.Op == OpRead && m.readHour+int64(req.Size) > b.lim.ReadPerHour {
		return refuse("EAGAIN")
	}
	if req.Op == OpWrite && m.writeHour+int64(len(req.Data)) > b.lim.WritePerHour {
		return refuse("ENOSPC")
	}
	if len(m.tabs) == 0 {
		b.mu.Unlock()
		return fail("EIO")
	}
	m.next++
	tabID := m.next
	theirs := req.ID
	req.ID = tabID
	ch := make(chan Response, 1)
	m.pending[tabID] = ch
	t := m.tabs[0]
	b.mu.Unlock()

	if err := t.Send(req); err != nil {
		b.mu.Lock()
		delete(m.pending, tabID)
		b.mu.Unlock()
		return fail("EIO")
	}
	timer := time.NewTimer(b.lim.Timeout)
	defer timer.Stop()
	var r Response
	select {
	case r = <-ch:
	case <-timer.C:
		r = Response{Err: "EIO"}
		b.mu.Lock()
		delete(m.pending, tabID)
		b.mu.Unlock()
	case <-ctx.Done():
		b.mu.Lock()
		delete(m.pending, tabID)
		b.mu.Unlock()
		return fail("EIO")
	}
	r.ID = theirs
	if req.Op != OpRead {
		r.Data = nil
	} else if len(r.Data) > req.Size {
		r.Data = r.Data[:req.Size]
	}

	b.mu.Lock()
	m.lastOp = b.now()
	switch {
	case req.Op == OpRead && r.Err == "":
		m.reads++
		m.bytesRead += int64(len(r.Data))
		m.readHour += int64(len(r.Data))
	case write:
		if r.Err == "" {
			m.writes++
			if req.Op == OpWrite {
				m.written += int64(len(req.Data))
				m.writeHour += int64(len(req.Data))
			}
		}
		m.log(Change{At: m.lastOp, Op: req.Op, Path: req.Path, To: req.To, N: len(req.Data), Err: r.Err})
	}
	b.mu.Unlock()
	return r
}

// changesKept is how much of the write log the panel holds per mount.
const changesKept = 500

// log adds a change, folding consecutive writes to one file into one line
// so a 40 MiB copy is one entry and not 40 of them.
func (m *mnt) log(c Change) {
	if n := len(m.changes); n > 0 && c.Op == OpWrite && c.Err == "" {
		last := &m.changes[n-1]
		if last.Op == OpWrite && last.Path == c.Path && last.Err == "" && c.At.Sub(last.At) < 5*time.Second {
			last.N += c.N
			last.At = c.At
			return
		}
	}
	m.changes = append(m.changes, c)
	if len(m.changes) > changesKept {
		m.changes = m.changes[len(m.changes)-changesKept:]
	}
}

// End ends a mount: it is unmounted, its tabs are told, and it stays in
// the list as ended until Forget.
func (b *Broker) End(id, reason string) {
	b.mu.Lock()
	m := b.mounts[id]
	if m == nil || m.state == Ended {
		b.mu.Unlock()
		return
	}
	m.state, m.reason, m.since = Ended, reason, b.now()
	tabs := m.tabs
	m.tabs = nil
	for rid, ch := range m.pending {
		ch <- Response{ID: rid, Err: "EIO"}
		delete(m.pending, rid)
	}
	ender, cleanup := m.ender, m.cleanup
	m.ender, m.cleanup = nil, nil
	b.mu.Unlock()
	for _, t := range tabs {
		t.Close(reason)
	}
	if ender != nil {
		ender()
	}
	if cleanup != nil {
		cleanup()
	}
	b.onChange()
}

// Forget drops an ended mount from the list.
func (b *Broker) Forget(id string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if m := b.mounts[id]; m != nil && m.state == Ended {
		delete(b.mounts, id)
	}
}

// Sweep ends what has been stalled past the grace, and forgets what ended
// an hour ago. The panel calls it on a ticker; it is not on any request's
// path.
func (b *Broker) Sweep() {
	now := b.now()
	var end, forget []string
	b.mu.Lock()
	for id, m := range b.mounts {
		switch {
		case m.spec.Kind == Live && (m.state == Stalled || m.state == Connecting) && now.Sub(m.since) > b.lim.Grace:
			end = append(end, id)
		case m.state == Ended && now.Sub(m.since) > time.Hour:
			forget = append(forget, id)
		}
	}
	b.mu.Unlock()
	for _, id := range end {
		b.End(id, "tab")
	}
	for _, id := range forget {
		b.Forget(id)
	}
}

// EndSession ends every mount a signed-in browser session made: signing
// that browser out ends them.
func (b *Broker) EndSession(session string) {
	var ids []string
	b.mu.Lock()
	for id, m := range b.mounts {
		if m.spec.Session == session && m.state != Ended {
			ids = append(ids, id)
		}
	}
	b.mu.Unlock()
	for _, id := range ids {
		b.End(id, "signed-out")
	}
}

// Specs is what to persist: every mount not ended.
func (b *Broker) Specs() []Spec {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []Spec
	for _, m := range b.mounts {
		if m.state != Ended {
			out = append(out, m.spec)
		}
	}
	return out
}

// Adopt puts back a mount persisted before a restart: a live folder
// stalled until its tab reconnects, a copy as it was.
func (b *Broker) Adopt(s Spec) {
	st := Stalled
	if s.Kind == Snapshot {
		st = LiveState
	}
	b.mu.Lock()
	b.mounts[s.ID] = &mnt{spec: s, state: st, since: b.now(), pending: map[uint64]chan Response{}}
	b.mu.Unlock()
}

// Ready marks a copy complete: the sessions can use it, tab or no tab.
func (b *Broker) Ready(id string) {
	b.mu.Lock()
	m := b.mounts[id]
	changed := m != nil && m.spec.Kind == Snapshot && m.state == Connecting
	if changed {
		m.state, m.since = LiveState, b.now()
	}
	b.mu.Unlock()
	if changed {
		b.onChange()
	}
}
