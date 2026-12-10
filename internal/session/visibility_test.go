package session

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jiangmuran/vibepanel/internal/tmux"
)

// The browser keeps recently viewed terminals mounted, so a subscription no
// longer means that somebody is looking. These pin the rules that put control
// back on what does: hiding is leaving, showing is arriving. See SetHidden.

// graceHasPassed moves the session's clock past the grace period measured from
// the last departure, and fails if no departure was ever recorded.
func graceHasPassed(t *testing.T, live *Live) time.Time {
	t.Helper()
	live.mu.Lock()
	defer live.mu.Unlock()
	left := live.lastControllerAt
	if left.IsZero() {
		t.Fatal("no departure was timestamped, so the grace period can never expire")
	}
	live.now = func() time.Time { return left.Add(controllerGrace + time.Second) }
	return left
}

func TestHidingATerminalGivesTheGridUpTheWayLeavingDoes(t *testing.T) {
	live := attachedFor(t, "vp_vis_leave")

	desktop, _ := live.Subscribe("desktop")
	defer live.Unsubscribe(desktop)
	if err := live.Resize("desktop", 144, 46); err != nil {
		t.Fatalf("Resize: %v", err)
	}

	live.SetHidden(desktop, true)
	if got := live.Controller(); got != "" {
		t.Fatalf("controller = %q after the desktop switched to another session, want it unowned", got)
	}
	if cols, rows := live.Size(); cols != 144 || rows != 46 {
		t.Errorf("grid = %dx%d, want it frozen at 144x46", cols, rows)
	}

	// Moments later it is still theirs, as after a reload: glancing at another
	// session must not cost the desktop its grid.
	soon, _ := live.Subscribe("phone")
	if got := live.Controller(); got != "" {
		t.Errorf("controller = %q moments after the owner looked away, want it still frozen", got)
	}
	live.Unsubscribe(soon)

	// What was measured on the build without this: long after the desktop moved
	// on, the next viewer was still passive.
	graceHasPassed(t, live)
	later, _ := live.Subscribe("phone")
	defer live.Unsubscribe(later)
	if got := live.Controller(); got != "phone" {
		t.Errorf("controller = %q, want %q: a terminal nobody can see is holding the grid "+
			"of a session somebody just opened", got, "phone")
	}
}

func TestShowingATerminalAgainTakesBackAGridNobodyElseTook(t *testing.T) {
	live := attachedFor(t, "vp_vis_back")

	desktop, _ := live.Subscribe("desktop")
	defer live.Unsubscribe(desktop)
	live.SetHidden(desktop, true)
	live.SetHidden(desktop, false)
	if got := live.Controller(); got != "desktop" {
		t.Errorf("controller = %q after switching back, want %q: the desktop would scale its own "+
			"session into a corner and be offered control of a grid nobody else holds", got, "desktop")
	}
}

func TestShowingATerminalDoesNotTakeAGridSomebodyElseHolds(t *testing.T) {
	live := attachedFor(t, "vp_vis_nosteal")

	desktop, _ := live.Subscribe("desktop")
	defer live.Unsubscribe(desktop)
	phone, _ := live.Subscribe("phone")
	defer live.Unsubscribe(phone)

	live.SetHidden(desktop, true)
	if err := live.TakeControl("phone", 60, 20); err != nil {
		t.Fatalf("TakeControl: %v", err)
	}
	live.SetHidden(desktop, false)

	if got := live.Controller(); got != "phone" {
		t.Errorf("controller = %q, want %q: switching back is not a claim on a grid somebody took", got, "phone")
	}
	if cols, rows := live.Size(); cols != 60 || rows != 20 {
		t.Errorf("grid = %dx%d, want the phone's 60x20", cols, rows)
	}
}

func TestAHiddenResubscribeDoesNotRestartTheGracePeriod(t *testing.T) {
	live := attachedFor(t, "vp_vis_resub")

	desktop, _ := live.Subscribe("desktop")
	live.SetHidden(desktop, true)
	live.mu.Lock()
	left := live.lastControllerAt
	live.mu.Unlock()

	// The socket drops, and the browser resubscribes every terminal it has
	// mounted, this one still off-screen.
	live.Unsubscribe(desktop)
	again, _ := live.SubscribeHidden("desktop")
	defer live.Unsubscribe(again)

	if got := live.Controller(); got != "" {
		t.Fatalf("controller = %q after a hidden terminal resubscribed; it arrived as a viewer", got)
	}
	live.mu.Lock()
	at := live.lastControllerAt
	live.mu.Unlock()
	if !at.Equal(left) {
		t.Fatalf("departure moved from %v to %v: every reconnect would restart the grace period", left, at)
	}

	graceHasPassed(t, live)
	phone, _ := live.Subscribe("phone")
	defer live.Unsubscribe(phone)
	if got := live.Controller(); got != "phone" {
		t.Errorf("controller = %q, want %q", got, "phone")
	}
}

func TestAHiddenConnectionOfTheSameViewerDoesNotKeepTheGrid(t *testing.T) {
	// One client id can hold two subscriptions to a session: a duplicated tab,
	// or a socket reconnected before the old one is reaped. The release keeps
	// the grid while another of them is still driving it. One kept off-screen
	// is not driving anything.
	live := attachedFor(t, "vp_vis_dup")

	visible, _ := live.Subscribe("desktop")
	offscreen, _ := live.SubscribeHidden("desktop")
	defer live.Unsubscribe(offscreen)

	live.Unsubscribe(visible)
	if got := live.Controller(); got != "" {
		t.Errorf("controller = %q after the only visible connection left, want it unowned", got)
	}
}

func TestAVisibilityChangeThatChangesNothingClaimsNothing(t *testing.T) {
	live := attachedFor(t, "vp_vis_noop")

	desktop, _ := live.Subscribe("desktop")
	phone, _ := live.Subscribe("phone")
	defer live.Unsubscribe(phone)
	live.Unsubscribe(desktop)
	graceHasPassed(t, live)

	// The phone was on screen the whole time. Saying so again is not arriving.
	live.SetHidden(phone, false)
	if got := live.Controller(); got != "" {
		t.Errorf("controller = %q after a viewer repeated that it was visible", got)
	}

	// And a subscriber that has already gone cannot come back on screen: the
	// message can arrive after the socket's own teardown.
	live.SetHidden(desktop, true)
	live.SetHidden(desktop, false)
	if got := live.Controller(); got != "" {
		t.Errorf("controller = %q, claimed by a subscriber that no longer exists", got)
	}
}

func TestAHiddenTerminalReceivesNoLiveOutputUntilShown(t *testing.T) {
	live := attachedFor(t, "vp_vis_quiet")

	sub, initial := live.Subscribe("desktop")
	defer live.Unsubscribe(sub)
	// Drain initial EventSize queued on subscribe.
	drainNonOutput := func() {
		for {
			select {
			case ev := <-sub.Events:
				sub.Took(ev)
				if ev.Kind == EventOutput || ev.Kind == EventCatchUp {
					t.Fatalf("unexpected output event %v while draining control events", ev.Kind)
				}
			default:
				return
			}
		}
	}
	drainNonOutput()
	_ = initial

	live.SetHidden(sub, true)

	// Simulate an off-screen TUI spinning while the viewer is on another
	// session: write into the ring and broadcast under the same lock, as the
	// pump does.
	chunks := [][]byte{
		[]byte("spinner-frame-1\r\n"),
		[]byte("spinner-frame-2\r\n"),
		[]byte("spinner-frame-3\r\n"),
	}
	for _, c := range chunks {
		live.mu.Lock()
		_, _ = live.ring.Write(c)
		live.broadcastLocked(Event{Kind: EventOutput, Data: c})
		live.mu.Unlock()
	}

	select {
	case ev := <-sub.Events:
		t.Fatalf("hidden subscriber received %+v while off-screen; live output should wait until shown", ev)
	default:
	}

	// Bring the terminal back on screen: the missed slice arrives in one
	// EventCatchUp, continuing the stream without clearing the screen.
	live.SetHidden(sub, false)

	select {
	case ev := <-sub.Events:
		sub.Took(ev)
		if ev.Kind != EventCatchUp {
			t.Fatalf("first event on show = %v, want EventCatchUp", ev.Kind)
		}
		if !ev.Replay.Continued {
			t.Errorf("Replay.Continued = false, want true when the ring still holds the gap")
		}
		want := "spinner-frame-1\r\nspinner-frame-2\r\nspinner-frame-3\r\n"
		if got := string(ev.Replay.Data); got != want {
			t.Errorf("catch-up data = %q, want %q", got, want)
		}
	default:
		t.Fatal("showing a hidden terminal that missed output sent no EventCatchUp")
	}

	// Subsequent live output flows normally again.
	after := []byte("live-again\r\n")
	live.mu.Lock()
	_, _ = live.ring.Write(after)
	live.broadcastLocked(Event{Kind: EventOutput, Data: after})
	live.mu.Unlock()

	select {
	case ev := <-sub.Events:
		sub.Took(ev)
		if ev.Kind != EventOutput || string(ev.Data) != string(after) {
			t.Fatalf("after show, got %+v, want live EventOutput %q", ev, after)
		}
	default:
		t.Fatal("live output did not resume after SetHidden(false)")
	}
}

func TestAHiddenReconnectDefersCatchUpUntilShown(t *testing.T) {
	live := attachedFor(t, "vp_vis_defer_resub")

	first, snap := live.SubscribeFrom("desktop", false, Resume{})
	since := snap.Offset + int64(len(snap.Data))
	live.SetHidden(first, true)

	missed := []byte("written-while-disconnected\r\n")
	live.mu.Lock()
	_, _ = live.ring.Write(missed)
	live.broadcastLocked(Event{Kind: EventOutput, Data: missed})
	live.mu.Unlock()
	live.Unsubscribe(first)

	// Reconnect while still off-screen: send nothing now, remember where the
	// viewer stopped, and catch up only when shown.
	again, resub := live.SubscribeFrom("desktop", true, Resume{Stream: snap.Stream, Since: since})
	defer live.Unsubscribe(again)
	if len(resub.Data) != 0 || !resub.Continued || resub.Offset != since {
		t.Fatalf("hidden reconnect returned len=%d continued=%v offset=%d, want 0 bytes continuing from %d",
			len(resub.Data), resub.Continued, resub.Offset, since)
	}
	// Drain initial EventSize.
	<-again.Events

	live.SetHidden(again, false)
	ev := <-again.Events
	again.Took(ev)
	if ev.Kind != EventCatchUp || !ev.Replay.Continued || string(ev.Replay.Data) != string(missed) {
		t.Fatalf("catch-up after hidden reconnect = %+v (%q), want Continued %q",
			ev.Kind, ev.Replay.Data, missed)
	}
}

// A background tab keeps the grid it holds, and never claims one, on arrival
// or on the reconnects a sleeping laptop makes. See Subscriber.background.
func TestABackgroundTabKeepsTheGridButNeverClaimsOne(t *testing.T) {
	live := attachedFor(t, "vp_vis_bg")

	mac, _ := live.Subscribe("mac")
	if err := live.Resize("mac", 107, 32); err != nil {
		t.Fatalf("Resize: %v", err)
	}

	// Its owner switches app for a moment: still theirs, and still watched.
	live.SetVisibility(mac, false, true)
	if got := live.Controller(); got != "mac" {
		t.Fatalf("controller = %q after the tab went to the background, want mac kept", got)
	}
	if !live.Watched() {
		t.Errorf("Watched() = false with a background tab subscribed; it is a window left open to watch")
	}

	// It leaves, and stays away past the grace window; a desktop arrives and
	// takes the grid, then switches to another session past grace too.
	live.Unsubscribe(mac)
	graceHasPassed(t, live)
	desktop, _ := live.Subscribe("desktop")
	defer live.Unsubscribe(desktop)
	if got := live.Controller(); got != "desktop" {
		t.Fatalf("controller = %q, want desktop once mac's grace expired", got)
	}
	if err := live.Resize("desktop", 298, 65); err != nil {
		t.Fatalf("Resize desktop: %v", err)
	}
	live.SetHidden(desktop, true)
	graceHasPassed(t, live)

	// The sleeping laptop reconnects, backgrounded. Under the old rule this was
	// mac arriving after grace, and the grid went back to 107x32.
	macAgain, _ := live.SubscribeView("mac", false, true, Resume{})
	defer live.Unsubscribe(macAgain)
	if got := live.Controller(); got != "" {
		t.Fatalf("controller = %q after a background reconnect; a background tab must never claim", got)
	}
	if err := live.Resize("mac", 107, 32); err != nil {
		t.Fatalf("passive background resize: %v", err)
	}
	if cols, rows := live.Size(); cols != 298 || rows != 65 {
		t.Errorf("grid = %dx%d after background reconnect, want desktop's 298x65 preserved", cols, rows)
	}

	// Brought to the front, it is arriving, under the ordinary rules.
	live.SetVisibility(macAgain, false, false)
	if got := live.Controller(); got != "mac" {
		t.Errorf("controller = %q after the tab came to the front past grace, want mac", got)
	}
}

func TestCatchUpAfterRingOverflowDoesNotDropOnNextLiveOutput(t *testing.T) {
	ctx := context.Background()
	tm := newTestTmux(t)
	const name = "vp_vis_catchup_drop"
	if err := tm.Create(ctx, tmux.CreateOptions{
		Name: name, Dir: t.TempDir(), Width: 120, Height: 40,
		Command: []string{"sh", "-c", "sleep 30"},
	}); err != nil {
		t.Fatalf("Create: %v", err)
	}
	// Production DefaultRingSize (2 MiB) so a ring-wrapped EventCatchUp plus a
	// mode prefix exceeds subscriberBytes (2 MiB) by itself.
	m := NewManager(tm, DefaultRingSize)
	t.Cleanup(m.DetachAll)
	live, err := m.Attach(ctx, "s1", name, 120, 40)
	if err != nil {
		t.Fatalf("Attach: %v", err)
	}

	sub, _ := live.Subscribe("desktop")
	defer live.Unsubscribe(sub)
	// Drain initial EventSize.
	select {
	case ev := <-sub.Events:
		sub.Took(ev)
	default:
	}

	live.SetHidden(sub, true)

	// Overflow the ring and record a private mode so the full-ring EventCatchUp
	// plus mode prefix exceeds subscriberBytes (2 MiB).
	live.mu.Lock()
	live.modes.feed([]byte("\x1b[?1000h\x1b[?1006h\x1b[?2004h"))
	big := make([]byte, subscriberBytes+4096)
	for i := range big {
		big[i] = 'a'
	}
	_, _ = live.ring.Write(big)
	live.mu.Unlock()

	// Exercise the synchronous full-ring fallback (> subscriberBytes) when no
	// snapshot capture is configured; the async capture path is covered below.
	live.captureSnapshot = nil

	// Unhiding queues EventCatchUp (size > subscriberBytes).
	live.SetHidden(sub, false)

	// Live output arrives BEFORE pumpStream dequeues EventCatchUp. Previously
	// sub.queued held EventCatchUp's >2 MiB payload so this single write
	// dropped the subscriber immediately and forced a second full resubscribe.
	after := []byte("still-alive\r\n")
	live.mu.Lock()
	_, _ = live.ring.Write(after)
	live.broadcastLocked(Event{Kind: EventOutput, Data: after})
	live.mu.Unlock()

	if sub.Dropped() {
		t.Fatal("subscriber was dropped immediately after queuing a ring-wrapped EventCatchUp")
	}
	// Drain queued events (tmux's own initial attach burst may also be in flight)
	// and verify both the ring-wrapped EventCatchUp and our follow-up live output
	// arrive without dropping the subscriber.
	var sawCatchUp, sawAfter bool
	for {
		select {
		case ev, ok := <-sub.Events:
			if !ok {
				t.Fatal("subscriber channel closed unexpectedly after EventCatchUp")
			}
			sub.Took(ev)
			if ev.Kind == EventCatchUp {
				if len(ev.Replay.Data) <= subscriberBytes {
					t.Errorf("EventCatchUp len = %d, want > subscriberBytes (%d) to exercise overflow path",
						len(ev.Replay.Data), subscriberBytes)
				}
				sawCatchUp = true
			}
			if ev.Kind == EventOutput && string(ev.Data) == string(after) {
				sawAfter = true
			}
		default:
			if !sawCatchUp {
				t.Fatal("never received EventCatchUp after unhiding")
			}
			if !sawAfter {
				t.Fatalf("never received live EventOutput %q after EventCatchUp", after)
			}
			return
		}
	}
}

func TestUnhidingAfterRingOverflowRebuildsFromCaptureAsynchronously(t *testing.T) {
	live := attachedFor(t, "vp_vis_async_capture")

	sub, _ := live.Subscribe("desktop")
	defer live.Unsubscribe(sub)
	// Drain initial EventSize.
	for {
		select {
		case ev := <-sub.Events:
			sub.Took(ev)
		default:
			goto drained
		}
	}
drained:

	live.SetHidden(sub, true)
	overflow(t, live)

	entered := make(chan struct{})
	release := make(chan struct{})
	live.captureSnapshot = func(context.Context, int) (tmux.Snapshot, error) {
		close(entered)
		<-release
		return tmux.Snapshot{
			History:    "HISTORY_FROM_TMUX",
			Screen:     "SCREEN_FROM_TMUX",
			PaneHeight: 24,
		}, nil
	}

	// SetHidden(false) must return immediately rather than blocking the caller
	// (WS readLoop) or holding l.mu while tmux captures the pane.
	doneShow := make(chan struct{})
	go func() {
		live.SetHidden(sub, false)
		close(doneShow)
	}()
	select {
	case <-doneShow:
	case <-time.After(2 * time.Second):
		t.Fatal("SetHidden(false) blocked waiting for captureSnapshot")
	}
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("captureSnapshot was never started after unhiding an overflowed ring")
	}

	// Output arriving while the capture is in flight must not block on l.mu,
	// must not reach sub ahead of EventCatchUp, and must appear in the
	// catch-up's stitched tail.
	during := []byte("WRITTEN_DURING_CAPTURE\r\n")
	live.mu.Lock()
	_, _ = live.ring.Write(during)
	live.broadcastLocked(Event{Kind: EventOutput, Data: during})
	live.mu.Unlock()

	select {
	case ev := <-sub.Events:
		t.Fatalf("live event %+v arrived ahead of EventCatchUp while capture was in flight", ev.Kind)
	default:
	}

	close(release)

	var catchUp Event
	select {
	case catchUp = <-sub.Events:
		sub.Took(catchUp)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for async EventCatchUp")
	}
	if catchUp.Kind != EventCatchUp || catchUp.Replay.Continued {
		t.Fatalf("got kind=%v continued=%v, want non-continuing snapshot EventCatchUp",
			catchUp.Kind, catchUp.Replay.Continued)
	}
	body := string(catchUp.Replay.Data)
	hIdx := strings.Index(body, "HISTORY_FROM_TMUX")
	sIdx := strings.Index(body, "SCREEN_FROM_TMUX")
	dIdx := strings.Index(body, "WRITTEN_DURING_CAPTURE")
	if hIdx < 0 || sIdx < hIdx || dIdx < sIdx {
		t.Fatalf("snapshot catch-up indices history=%d screen=%d during=%d in %q", hIdx, sIdx, dIdx, body)
	}

	// Live output resumes seamlessly after EventCatchUp.
	after := []byte("WRITTEN_AFTER_CAPTURE\r\n")
	live.mu.Lock()
	_, _ = live.ring.Write(after)
	live.broadcastLocked(Event{Kind: EventOutput, Data: after})
	live.mu.Unlock()

	select {
	case ev := <-sub.Events:
		sub.Took(ev)
		if ev.Kind != EventOutput || string(ev.Data) != string(after) {
			t.Fatalf("got %+v (%q), want live EventOutput %q", ev.Kind, ev.Data, after)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("live output did not resume after async EventCatchUp")
	}

	// Generation guard: hiding again while a capture is in flight cancels that
	// stale catch-up so nothing is delivered to an off-screen viewer.
	live.SetHidden(sub, true)
	live.mu.Lock()
	since := sub.sentUntil
	chunk := []byte(strings.Repeat("spinner-redraw ", 1024))
	for i := 0; ; i++ {
		if _, _, ok := live.ring.SnapshotFrom(since); !ok && live.ring.Overflowed() {
			break
		}
		if i > 4096 {
			live.mu.Unlock()
			t.Fatal("the ring never wrapped past sub.sentUntil")
		}
		_, _ = live.ring.Write(chunk)
	}
	live.mu.Unlock()
	entered2 := make(chan struct{})
	release2 := make(chan struct{})
	live.captureSnapshot = func(context.Context, int) (tmux.Snapshot, error) {
		close(entered2)
		<-release2
		return tmux.Snapshot{Screen: "STALE_CAPTURE", PaneHeight: 24}, nil
	}
	live.SetHidden(sub, false)
	<-entered2
	live.SetHidden(sub, true)
	close(release2)
	time.Sleep(50 * time.Millisecond)
	select {
	case ev := <-sub.Events:
		t.Fatalf("re-hidden subscriber received stale async event %+v", ev.Kind)
	default:
	}
}

func TestClaimingControlOnVisibilityChangeAdoptsStoredScheme(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close() //nolint:errcheck
	defer w.Close() //nolint:errcheck

	readReport := func() string {
		_ = r.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
		buf := make([]byte, 64)
		n, _ := r.Read(buf)
		return string(buf[:n])
	}

	now := time.Now()
	l := &Live{
		ptmx:          w,
		ring:          NewRingBuffer(4096),
		modes:         newModeTracker(),
		subs:          map[*Subscriber]struct{}{},
		schemeReports: true,
		cols:          120,
		rows:          40,
		now:           func() time.Time { return now },
	}

	desk, _ := l.Subscribe("desk")
	defer l.Unsubscribe(desk)
	if !l.SetScheme("desk", false) || l.Dark() {
		t.Fatal("desk should start driving with light scheme")
	}
	_ = readReport()

	// Phone subscribes hidden (and later backgrounded) and reports dark: stored
	// in l.schemes["phone"] without disturbing desk's light scheme.
	phone, _ := l.SubscribeView("phone", true, true, Resume{})
	defer l.Unsubscribe(phone)
	if l.SetScheme("phone", true) || l.Dark() {
		t.Fatal("hidden/background phone should not override desk's light scheme")
	}
	if got := readReport(); got != "" {
		t.Fatalf("unexpected scheme report %q while phone is passive", got)
	}

	// Desk hides and its grace period expires.
	l.SetHidden(desk, true)
	now = now.Add(controllerGrace + time.Second)

	// Phone unhides and comes to the foreground: claiming control must adopt
	// phone's stored dark scheme and write the DSR 997 dark report to tmux.
	l.SetVisibility(phone, false, false)
	if got := l.Controller(); got != "phone" {
		t.Fatalf("controller = %q, want phone", got)
	}
	if !l.Dark() {
		t.Fatal("session kept desk's light scheme after phone claimed control on SetVisibility")
	}
	if got := readReport(); got != "\x1b[?997;1n" {
		t.Fatalf("ptmx scheme report = %q, want dark DSR 997 \\x1b[?997;1n", got)
	}
}

// A guest who took the grid with the owner's leave gives it back to the
// owner, at once: not frozen at the guest's size for the grace period, which
// is what leaving does, and not to another guest, or to a tab behind others.
func TestHandingBackABorrowedGridGivesItToTheOwnerAtOnce(t *testing.T) {
	live := attachedFor(t, "vp_vis_handback")

	desktop, _ := live.Subscribe("desktop")
	defer live.Unsubscribe(desktop)
	other, _ := live.SubscribeView("collab:b:2", false, false, Resume{})
	defer live.Unsubscribe(other)
	back, _ := live.SubscribeView("laptop", false, true, Resume{})
	defer live.Unsubscribe(back)
	guest, _ := live.SubscribeView("collab:a:1", false, true, Resume{})

	if err := live.TakeControl("collab:a:1", 70, 20); err != nil {
		t.Fatalf("TakeControl: %v", err)
	}
	notGuest := func(id string) bool { return len(id) < 7 || id[:7] != "collab:" }

	// Someone other than the holder cannot end it.
	live.HandBack("collab:b:2", "desktop", notGuest)
	if got := live.Controller(); got != "collab:a:1" {
		t.Fatalf("controller = %q after a non-holder handed back, want the guest still", got)
	}

	live.HandBack("collab:a:1", "nobody-here", notGuest)
	if got := live.Controller(); got != "desktop" {
		t.Fatalf("controller = %q, want %q: the owner's window in front, not another guest "+
			"and not a tab in the background", got, "desktop")
	}
	live.Unsubscribe(guest)
	if got := live.Controller(); got != "desktop" {
		t.Errorf("controller = %q after the guest left, want it to stay with the owner", got)
	}

	// With nobody to hand it to, it is unowned with no freeze: the next
	// window to arrive has it.
	if err := live.TakeControl("collab:b:2", 60, 20); err != nil {
		t.Fatalf("TakeControl: %v", err)
	}
	live.Unsubscribe(desktop)
	live.HandBack("collab:b:2", "desktop", notGuest)
	if got := live.Controller(); got != "" {
		t.Fatalf("controller = %q, want nobody", got)
	}
	phone, _ := live.Subscribe("phone")
	defer live.Unsubscribe(phone)
	if got := live.Controller(); got != "phone" {
		t.Errorf("controller = %q, want %q: a handed-back grid is not one somebody is coming back to", got, "phone")
	}
}
