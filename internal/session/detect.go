package session

import (
	"strings"
	"sync"
	"time"
)

// Thresholds for the output heuristic.
//
// These are the numbers a human reads a sidebar with, not a control loop.
// Too short and a session flickers between working and done between spinner
// frames; too long and "it finished" arrives after you have already tabbed
// over to look.
const (
	// activityWindow — output this recently counts as activity.
	//
	// Comfortably longer than the poller's interval, deliberately. When the two
	// were both two seconds the question "was there output in the last window"
	// was being sampled at exactly the rate the window was wide, so a session
	// printing every couple of seconds landed on either side of the boundary at
	// random and its dot alternated. A window that is not a multiple of the
	// sampling rate stops the aliasing.
	//
	// This used to be the whole of the working/done decision, on the reasoning
	// that agent TUIs redraw a spinner while they think and so are never quiet.
	// That holds for an agent with an animation and fails for one waiting on a
	// slow tool call, or one whose output is piped somewhere. See Evaluate.
	activityWindow = 5 * time.Second

	// bellGrace — how long a bell keeps meaning "a human is needed" once
	// output starts again.
	//
	// Its own constant, not activityWindow. The two were shared, which read as
	// tidy and was an accident: one answers "has this printed lately", the
	// other "is that ring still the most recent thing that mattered". Widening
	// the first for sampling reasons silently widened the second, which is how
	// a session that had resumed work went on showing a triangle.
	bellGrace = 2 * time.Second

	// notifyGrace — how long after a legacy Codex notify the screen may keep
	// moving without that meaning the next turn has started. notify fires as
	// the turn ends, and the last lines of the answer land on the screen in the
	// same moment.
	notifyGrace = 3 * time.Second
)

// Observation is what the detector has been told about one session.
type Observation struct {
	// Dead means the pane's process exited. tmux keeps it on screen.
	Dead bool
	// ShellOnly means the foreground process is a plain shell rather than an
	// agent, so there is nothing that could be "working".
	ShellOnly bool
}

// Detector decides each session's state from what the pump saw, what any hook
// reported, and what the user said.
//
// Kept separate from the manager and from tmux so that the rules can be tested
// as rules, at whatever times the test likes, rather than by running an agent
// and waiting.
type Detector struct {
	mu    sync.Mutex
	track map[string]*tracker
}

type tracker struct {
	lastOutput time.Time
	// lastAdvance — when the screen last moved forward, as opposed to being
	// redrawn where it stood. Read by the manual, hook and bell rules in
	// Evaluate: all three ask "has this session done something since", and a
	// spinner is output without being an answer.
	lastAdvance time.Time
	lastBell    time.Time

	hookState State
	hookAt    time.Time
	// hookLegacy marks a report from Codex's old `notify` line. That line fires
	// once, when a turn ends, so it can say "waiting" and nothing else: no
	// later report will ever replace it. See Evaluate.
	hookLegacy bool
	// hookAgent is the subagent the standing report came from, empty for the
	// main thread; hookAnswerable says a keystroke answers the standing
	// prompt. See HookReport.
	hookAgent      string
	hookAnswerable bool

	// lastInput is when somebody last sent a line to the session: a keystroke
	// with Enter in it, from any viewer.
	lastInput time.Time
	// lastKey is when somebody last pressed a key that was not an escape
	// sequence: a line, or a single `1` on a permission menu.
	lastKey time.Time

	// logState is what the agent's own session log says it is doing, for an
	// agent with no hook installed (Codex's rollout file; see internal/codexlog).
	// logAt is when the log recorded it.
	logState State
	logAt    time.Time

	manualState State
	manualAt    time.Time
}

// NewDetector returns an empty detector.
func NewDetector() *Detector { return &Detector{track: map[string]*tracker{}} }

func (d *Detector) get(id string) *tracker {
	t, ok := d.track[id]
	if !ok {
		t = &tracker{}
		d.track[id] = t
	}
	return t
}

// Observe records what the PTY pump saw. Called on the pump goroutine.
func (d *Detector) Observe(id string, sig Signals, now time.Time) {
	d.mu.Lock()
	defer d.mu.Unlock()
	t := d.get(id)
	// Visible, not Bytes: a chunk of pure mode changes is the terminal being
	// reconfigured, not the session doing something.
	if sig.Visible {
		t.lastOutput = now
	}
	if sig.Advanced {
		t.lastAdvance = now
	}
	if sig.Bell {
		t.lastBell = now
	}
}

// Report records a state a hook declared. Hooks are the only precise source:
// the agent itself saying what it is doing.
func (d *Detector) Report(id string, st State, now time.Time) {
	d.Hook(id, HookReport{State: st}, now)
}

// HookReport is one hook report with what its document said about it. See
// hooks.Reading, which is where these come from.
type HookReport struct {
	State State

	// Legacy marks Codex's old `notify` line. See ReportNotify.
	Legacy bool

	// Agent is the subagent that reported, empty for the main thread. Claude
	// Code sets agent_id on every hook fired from inside a subagent.
	Agent string

	// Answerable marks a waiting report that a keystroke answers: a permission
	// prompt, which is a menu. Not a question dialog, which takes a keystroke
	// per question and reports itself through PostToolUse the moment the last
	// one is answered, and not a failed turn, where Enter on an empty prompt
	// answers nothing.
	Answerable bool
}

// lateReport is how soon after a waiting report a working report is taken to
// have been sent before it and delivered after. PreToolUse and
// PermissionRequest for one call leave Claude Code 17 ms apart, each through
// its own shell and curl, and a parallel tool's PostToolUse can land the same
// way. Nobody answers a prompt in under a second; if they do, the keystroke
// releases it anyway.
const lateReport = time.Second

// Hook records a hook report and says whether it was taken.
//
// Reports replace the one before, with two exceptions, both sequences measured
// on a real Claude Code:
//
//   - A working report within lateReport of a waiting one was sent before it.
//     Taken, the dialog on screen read working.
//
//   - A subagent's working report does not answer another agent's prompt.
//     Seven background agents calling tools while the main thread asked a
//     question overwrote the one state that needed a person. The main thread's
//     reports are always taken: a subagent whose prompt was denied never
//     reports again, and refusing the main thread over it held a whole turn at
//     waiting.
//
// What the rules no longer do is as deliberate. The first version of this let
// Claude's idle notification settle a session and held some reports against
// it; a review found three ways that produced the wrong state -- a background
// agent's unanswered prompt settled to done among them -- and the idle
// notification had no case left that nothing else covered. hooks.Read now
// drops it.
func (d *Detector) Hook(id string, r HookReport, now time.Time) bool {
	if !r.State.Valid() {
		return false
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	t := d.get(id)
	if r.State == StateWorking && t.hookState == StateWaiting {
		if now.Sub(t.hookAt) < lateReport {
			return false
		}
		if r.Agent != "" && r.Agent != t.hookAgent {
			return false
		}
	}
	answerable := r.Answerable
	// Claude announces one prompt twice: PermissionRequest, then a
	// Notification six seconds later if nobody has answered. The notification
	// cannot say which tool it is about, so it keeps what the request said.
	if r.State == StateWaiting && t.hookState == StateWaiting && r.Agent == t.hookAgent && !r.Legacy {
		answerable = answerable || t.hookAnswerable
	}
	t.hookState, t.hookAt, t.hookLegacy = r.State, now, r.Legacy
	t.hookAgent, t.hookAnswerable = r.Agent, answerable && r.State == StateWaiting
	// A hook report is fresh evidence, so an older manual override no longer
	// describes the situation.
	t.manualState, t.manualAt = "", time.Time{}
	return true
}

// interruptSkew is how much earlier than the standing report an interrupt may
// be stamped and still count. The report's time is when the panel received it;
// the interrupt's is when Claude wrote it, and a hook fired before the Escape
// can arrive after it.
const interruptSkew = 500 * time.Millisecond

// Interrupted records that the agent's own transcript shows the person
// stopping it, at the time the transcript says.
//
// Escape during an answer, or on a question or permission dialog, fires no
// hook at all -- not Stop, and not the idle notification a minute later,
// measured on 2.1.273. (During a running tool the hook schema has
// PostToolUseFailure with is_interrupt, which hooks.Read reads.) Without this the last
// report stood: working forever after an interrupted answer, waiting forever
// after a dismissed question. The transcript is written the moment it happens.
//
// Only an interruption not older than the standing report counts, so the
// poller can hand over the same entry on every tick.
func (d *Detector) Interrupted(id string, at time.Time) {
	if at.IsZero() {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	t, ok := d.track[id]
	if !ok || t.hookState == "" || t.hookState == StateDone || !at.After(t.hookAt.Add(-interruptSkew)) {
		return
	}
	// Read again on the next tick, the same entry finds the report at done and
	// is ignored above, so hookAt can simply become the interrupt's time.
	t.hookState, t.hookAt, t.hookLegacy = StateDone, at, false
	t.hookAgent, t.hookAnswerable = "", false
	if at.After(t.manualAt) {
		t.manualState, t.manualAt = "", time.Time{}
	}
}

// HookState is the standing hook report, empty when there is none. The poller
// reads it to decide whether a transcript is worth looking at.
func (d *Detector) HookState(id string) State {
	d.mu.Lock()
	defer d.mu.Unlock()
	if t, ok := d.track[id]; ok {
		return t.hookState
	}
	return ""
}

// ReportNotify records a report from Codex's legacy `notify` line.
//
// Separate from Report because the one thing the two disagree on is whether a
// later report is coming. A hook system reports every transition, so its last
// report stands until the next one. `notify` reports the end of a turn and
// nothing else, so a Codex session that said "waiting" and then went back to
// work would say "waiting" for the rest of its life -- which is what every
// Codex session did before the panel installed Codex's real hooks.
func (d *Detector) ReportNotify(id string, st State, now time.Time) {
	d.Hook(id, HookReport{State: st, Legacy: true}, now)
}

// MarkNotify flags a restored hook state as one from the legacy notify line, so
// it can be released as ReportNotify's are. The flag is not persisted; the
// caller decides from what it knows about the session after a restart.
func (d *Detector) MarkNotify(id string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if t, ok := d.track[id]; ok && t.hookState != "" {
		t.hookLegacy = true
	}
}

// Input records that somebody sent a line to the session. A line is also a
// key.
func (d *Detector) Input(id string, now time.Time) {
	d.mu.Lock()
	defer d.mu.Unlock()
	t := d.get(id)
	t.lastInput, t.lastKey = now, now
}

// Key records that somebody pressed a key in the session that was not an
// escape sequence. Claude Code's permission menu takes `1` without Enter.
func (d *Detector) Key(id string, now time.Time) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.get(id).lastKey = now
}

// ReportLog records what an agent's own session log says, at the time the log
// says it. Called by the poller only for sessions with no recent hook report.
//
// A manual override is dropped only by a log entry newer than it: the poller
// hands the same latest entry over on every tick, and a click must not be
// undone two seconds later by the event it was a reaction to.
func (d *Detector) ReportLog(id string, st State, at time.Time) {
	if !st.Valid() || at.IsZero() {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	t := d.get(id)
	t.logState, t.logAt = st, at
	if at.After(t.manualAt) && !t.manualAt.IsZero() {
		t.manualState, t.manualAt = "", time.Time{}
	}
}

// ForgetLog drops what the agent's own log or screen last said. Called when
// the agent that said it is no longer the one in the pane: a pane that went
// from agy back to a shell and then to an agent with nothing to read would
// otherwise go on showing agy's last word, since a log statement stands until
// a newer one.
func (d *Detector) ForgetLog(id string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if t, ok := d.track[id]; ok {
		t.logState, t.logAt = "", time.Time{}
	}
}

// LastHook is when a hook last reported for the session, zero if never.
func (d *Detector) LastHook(id string) time.Time {
	d.mu.Lock()
	defer d.mu.Unlock()
	if t, ok := d.track[id]; ok {
		return t.hookAt
	}
	return time.Time{}
}

// SetManual records a state the user chose by clicking the indicator.
func (d *Detector) SetManual(id string, st State, now time.Time) {
	if !st.Valid() {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	t := d.get(id)
	t.manualState, t.manualAt = st, now
}

// Restore seeds a session from what was written down before the panel stopped.
//
// The detector keeps its evidence in memory: when a bell last rang, what a
// hook last said, what the user last chose. A restart threw all of it away,
// and the poller then re-derived every session from live facts alone — which
// for anything that is not a shell means "working".
//
// Measured against the real binary: an agent sitting on "Do you want to
// proceed? (y/n)" showed waiting, `systemctl restart vibepanel` was issued,
// and it showed working from then on. The session was untouched, the question
// was still on its screen, and the panel had stopped saying so. Restarting the
// backend is the operation this whole architecture exists to make safe, and it
// silently destroyed the one state the panel is for — for every waiting
// session at once.
//
// Only what cannot be re-derived is restored. "Working" and "done" come from
// the pane's foreground process, which is still true after a restart and is
// better read fresh. A bell, a hook report and a manual choice are events that
// happened, and nothing on the wire will say they did a second time.
//
// Stale evidence corrects itself: a session that really did go back to work
// while the panel was down advances its screen within moments of being
// re-attached, and that clears the bell exactly as it would have.
func (d *Detector) Restore(id string, st State, src Source, at time.Time) {
	if !st.Valid() || at.IsZero() {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	t := d.get(id)
	switch src {
	case SourceHook:
		t.hookState, t.hookAt = st, at
	case SourceManual:
		t.manualState, t.manualAt = st, at
	case SourceHeuristic:
		// The only heuristic state that rests on an event rather than on what
		// is running right now.
		if st == StateWaiting {
			t.lastBell = at
		}
	}
}

// Forget drops a session's history.
func (d *Detector) Forget(id string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	delete(d.track, id)
}

// Retain drops history for every session not in the given set.
//
// Cleanup driven by the authoritative list rather than by each deletion path
// remembering to call Forget. Forget is still called where a session is
// removed, because immediate is better than eventual — but it cannot be the
// only mechanism: the poller rebuilds a tracker for every row it sees, so a
// delete that races a poll leaves one behind however careful the handler is.
// This is also the only thing that cleans up after a session that vanished
// without going through a handler at all.
func (d *Detector) Retain(ids []string) {
	keep := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		keep[id] = struct{}{}
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	for id := range d.track {
		if _, ok := keep[id]; !ok {
			delete(d.track, id)
		}
	}
}

// Tracked reports how many sessions the detector is holding history for.
//
// Exists so that forgetting can be asserted. Every path that removes a session
// is supposed to call Forget, and one that does not leaks a tracker for the
// life of the process — a small leak, but the kind nothing notices, because
// until now there was no way to observe it from outside this package. Cleanup
// that cannot be seen is cleanup that quietly stops happening.
func (d *Detector) Tracked() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.track)
}

// Evaluate returns the session's state now, and what decided it.
//
// The ordering is by recency of evidence rather than a fixed ranking of
// sources. A stale declaration should not outrank what the terminal is
// visibly doing, and a fresh declaration should not be overridden by output it
// predicted. So: whichever of {user said, agent said, terminal did} happened
// last wins, with hooks given a short lead over the output they cause.
func (d *Detector) Evaluate(id string, obs Observation, now time.Time) (State, Source) {
	d.mu.Lock()
	defer d.mu.Unlock()
	t := d.get(id)

	// A dead pane is finished by definition; nothing else can be true of it.
	if obs.Dead {
		return StateDone, SourceHeuristic
	}

	// The user's own answer stands until the session does something new.
	//
	// "Something new" is lastAdvance, not lastOutput, and the difference is a
	// spinner. `Advanced` separates a screen that moved forward from one redrawn
	// where it stood — measured three paragraphs down at 480 bytes and zero line
	// feeds in three seconds — and reading lastOutput here failed in the case the
	// feature exists for. Somebody overrides the state precisely when the
	// automatic one is wrong, and the automatic one is most often wrong while a
	// TUI is animating; so the next chunk arrived in milliseconds, the override
	// was dropped, and the click read as having done nothing. Pinned by
	// TestAnAnimationDoesNotClearAManualOverride.
	//
	// It does make a manual state stickier, which is its own hazard: a screen
	// redrawn where it stands never clears it. That is the trade the bell rule
	// below already makes, on the same argument — a redraw is not the session
	// doing something.
	//
	// A bell rung since the click is the exception, and it has to be one.
	//
	// Hook already treats a hook's "waiting for you" as fresh evidence and
	// throws the override away; a bell is the same statement from an agent
	// with no hooks installed, which is the entire population this heuristic
	// exists for. Without this the click was permanent rather than sticky:
	// Advanced needs a line feed that was not a repaint, so an agent sitting in
	// its TUI never advances the screen, and a session somebody marked done
	// could ring all afternoon while the panel went on answering done — which
	// sorts to the bottom, so nobody sees it either.
	//
	// Not from a plain shell, for the same reason the bell rule below excuses
	// it there: that bell is the line editor complaining about TAB, and
	// forgetting what a person deliberately said because they pressed TAB is
	// worse than the stale state this is fixing.
	rangSinceManual := !obs.ShellOnly && t.lastBell.After(t.manualAt)
	if t.manualState != "" && !t.lastAdvance.After(t.manualAt) && !rangSinceManual {
		return t.manualState, SourceManual
	}

	// A hook report stands until output arrives well after it. "Well after"
	// because the notification and the prompt it announces are simultaneous.
	//
	// Same reading as the manual rule above, and less of a judgement call here.
	// hookGrace is three seconds; the measurement below is 480 bytes of spinner
	// in three, none of them a line feed. Against lastOutput the test was "has
	// anything printed since", something always had, and a hook that reported
	// "waiting for you" was discarded — leaving the fall-through to read the
	// foreground process and answer working. That is the panel's precise source
	// being overridden by its guess, in the case the precise source exists for,
	// and it made the README's claim that a hook report outranks the heuristic
	// true for three seconds.
	//
	// hookGrace's own comment says the grace covers "the prompt itself, not the
	// agent resuming work", and a line feed is exactly the difference between
	// those two — measured on the wire rather than timed. Pinned by
	// TestAnAnimationDoesNotDiscardAHookReport.
	//
	// What makes this safe rather than a trade of one wrong state for another:
	// Advanced is a line feed that did not come from a repaint (see advanced()
	// in manager.go), so an agent that resumed work inside a full-screen TUI
	// would never advance and this report would stand forever.
	// It was argued here that it cannot get stuck, because an agent with hooks
	// installed reports its other transitions too. Measured on Claude Code
	// 2.1.273 that is false in two places -- Escape fires no hook, and
	// approving a prompt fires none until the tool has finished -- which is
	// what Interrupted and the prompt release below are for.
	//
	// The grace is gone, and the argument above is what removes it. Measured on
	// a live panel, twice, before and after an unrelated change to `advanced()`:
	//
	//     hook says done      -> state=done    source=hook
	//     six seconds later   -> state=working source=heuristic
	//
	// An agent's TUI is alive, so the screen advances continuously and any
	// finite grace is spent immediately. What the report fell through to is the
	// heuristic at the bottom of this function, which reads the foreground
	// process, sees `claude`, and answers working -- so the panel contradicted
	// the agent's own report of itself within one poll. 「你看就你这个 session
	// 现在停下来了 但是左边tab显示仍在工作」.
	//
	// A timer was never the right shape for this. The paragraph above already
	// says why it does not need one: hookState is non-empty only when hooks are
	// installed, and an agent with hooks installed reports every transition --
	// UserPromptSubmit and PreToolUse arrive the moment it starts again. The
	// report is superseded by the next report, or by one of the facts that
	// stand in for a report the agent never sends: an interrupt in its
	// transcript (Interrupted) and a keystroke on a prompt (below).
	//
	// Two more things make it stale, and both are facts rather than timers. A dead pane is handled at the top of this function. The other is
	// the agent no longer being there: if the foreground process is back to a
	// plain shell then whatever it last said about itself is over, and the
	// fall-through below is the honest answer.
	//
	// The exception is the legacy Codex `notify` line, and it is an exception
	// because the argument above does not hold for it: it reports the end of a
	// turn and never the start of the next, so "the report is superseded by
	// the next report" is a report that is never superseded. Its "waiting" is
	// released by the two things that mean the turn is over -- the screen
	// moving forward, or somebody sending the session a line -- and what is
	// left is the fall-through below.
	releasedNotify := t.hookLegacy && (t.lastAdvance.After(t.hookAt.Add(notifyGrace)) || t.lastInput.After(t.hookAt))

	// A prompt is answered by somebody pressing a key, and nothing the agent
	// reports says so until the approved tool has finished.
	//
	// This used to be pinned the other way, on the argument above: the report
	// is superseded by the next report. For a permission prompt the next report
	// is PostToolUse, which fires when the tool *ends* -- so approving a twenty-
	// minute build left a triangle on the session for twenty minutes, sorted
	// above everything that really was waiting, and pushed to a phone as a
	// question nobody could answer. Claude Code sends nothing at the moment of
	// approval; measured on 2.1.273 with every hook event logged.
	//
	// Only a prompt a keystroke answers: see HookReport.Answerable for the two
	// waits a keystroke does not end.
	releasedPrompt := t.hookAnswerable && t.hookState == StateWaiting && t.lastKey.After(t.hookAt)

	// The agent's own log, for an agent with no hooks. Newer than any hook
	// report, it is the more recent statement of the two; the poller only
	// feeds it while no hook has reported for a while.
	//
	// A subagent's report does not answer a prompt the log or screen shows,
	// for the reason Hook gives it cannot answer one a hook reported: agy's
	// subagents go on calling tools while the main conversation's "Run this
	// command?" dialog waits for a person, and that dialog is only on the
	// screen.
	subagentOverPrompt := t.logState == StateWaiting && t.hookAgent != "" && t.hookState == StateWorking
	if t.logState != "" && !obs.ShellOnly && (t.hookState == "" || releasedNotify || t.logAt.After(t.hookAt) || subagentOverPrompt) {
		// Except against a bell rung since. Codex writes no approval into its
		// rollout -- 60,000 entries on this machine and not one -- so the log
		// goes on saying working while Codex rings and waits for a y. Without
		// hooks the bell is the only thing that knows, and the log is only
		// allowed to outrank the bell because it is usually the more precise.
		if t.logState == StateWorking && t.lastBell.After(t.logAt) && t.ringing(bellGrace) {
			return StateWaiting, SourceHeuristic
		}
		return t.logState, SourceHook
	}

	if t.hookState != "" && !obs.ShellOnly && !releasedNotify && !releasedPrompt {
		return t.hookState, SourceHook
	}

	// A bell is the only unambiguous "a human is needed" signal available
	// without hooks, so it outranks activity: an agent that rang and is now
	// redrawing its prompt is still waiting.
	//
	// Except from a plain shell, where there is no agent to be waiting for
	// anything and the bell is the line editor complaining. Pressing TAB on an
	// ambiguous completion rings it and prints nothing — and the bell
	// character is not visible output, so it does not move lastOutput, and the
	// only thing that ever clears a bell is visible output arriving more than
	// bellGrace after it. Nothing was going to print. A scratch terminal where
	// somebody hit TAB therefore sat on an orange triangle indefinitely, and
	// waiting sorts to the top, so it sat there above the sessions that really
	// were asking for a human. See below for why that is the expensive
	// direction to be wrong in.
	// Cleared by output that moved the screen forward, not by any output at
	// all. An agent that rang and is animating is still waiting.
	//
	// bellGrace was meant to cover the redraw that follows the ring, and it
	// does — for two seconds. An agent whose TUI keeps moving defeats any
	// finite grace, because the test was "has anything printed since", and
	// something always has. Measured against the real binary, with a pane that
	// rings and then animates: waiting at three seconds, working from eight
	// onwards, and working for as long as it kept going. The one signal this
	// panel exists to surface, erased by a spinner.
	//
	// A line feed is the difference, and it is clean on the wire. Three seconds
	// of steady state, read off the PTY the panel actually sees:
	//
	//   spinner  480 bytes  LF=0     '\r|' over the same line
	//   lines    430 bytes  LF=22    the agent producing output
	//   box      105 bytes  LF=0     a full-screen repaint, cursor-addressed
	//
	// So "the screen advanced" separates an agent that went back to work from
	// one that is redrawing while it waits, and neither case needs a timer to
	// guess with.
	if !obs.ShellOnly && t.ringing(bellGrace) {
		return StateWaiting, SourceHeuristic
	}

	// What is actually running decides, not whether it happened to print.
	//
	// Silence used to mean done. So an agent thinking for four seconds, or
	// waiting on a slow tool call, or writing to a file instead of the screen,
	// was announced as finished — a green check against a session that was
	// mid-task. "Done" is a claim about completion, and the panel had no
	// evidence for it; all it knew was that nothing had printed lately.
	//
	// The evidence it does have is the foreground process. A pane running
	// `claude` has not finished anything: the agent is still there. A pane back
	// at a shell has, because the thing that was working exited. That is the
	// difference between the two, and it is the one tmux can answer.
	//
	// Not "waiting", though the temptation is real. An agent that is quiet is
	// either thinking or asking, and nothing here can tell which — guessing
	// "asking" would put a triangle on every session that paused, and a panel
	// that cries for attention it does not need is one people stop looking at.
	// Saying "working" is true of both, and the two signals that genuinely mean
	// a human is needed — the bell, and a hook report — are checked above.
	if !obs.ShellOnly {
		return StateWorking, SourceHeuristic
	}

	// A plain shell: whether it echoed a keystroke a moment ago changes
	// nothing worth showing.
	return StateDone, SourceHeuristic
}

// ringing reports whether a bell has rung and the screen has not moved forward
// since, beyond the redraw the ring itself caused.
func (t *tracker) ringing(grace time.Duration) bool {
	return !t.lastBell.IsZero() && !t.lastAdvance.After(t.lastBell.Add(grace))
}

// IsShellCommand reports whether a pane's foreground process is a plain shell.
//
// Lives here rather than in the tmux package because it is a judgement about
// what the state machine should conclude, not a fact about tmux.
func IsShellCommand(cmd string) bool {
	switch cmd {
	case "bash", "sh", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "tmux", "":
		return true
	}
	return false
}

// IsAgentCommand reports whether a pane's foreground process is one of the
// agents whose state the heuristic cannot read well.
//
// Not a general "is this an agent" test -- just the ones known to stop and wait
// without ringing the bell, which is the case the "states are guessed" notice
// is about.
//
// Matched against a live process name, because that is all there is. The panel
// never launches an agent itself: both places the frontend creates a session
// pass an empty command, so every session starts as a shell and the user types
// `claude` into it. There is no launch command to remember, and the poller
// overwrites the row's Command with #{pane_current_command} on every tick.
//
// So these strings are a fact about somebody else's packaging rather than
// about this repository, and the packaging varies. Measured on a throwaway
// socket: a script with a `#!/usr/bin/env node` line reports `node`, not its
// own name, and a `/bin/sh` wrapper that execs reports whatever it execed. A
// native binary reports its own name, which is what both agents happen to be
// on the machine this was written on -- Codex always, and Claude Code when
// installed as a binary rather than through npm.
//
// When it does not match, what is lost is silent and is the panel's own
// honesty: stateIsGuessed returns false, so the notice saying the states are
// inferred never appears, on precisely the sessions it is about. That is why
// `doctor` prints what tmux actually reports for every live pane -- a mismatch
// should be read off a diagnostic, not deduced from a notice that never came.
//
// Deliberately not widened to "any non-shell process": htop and a build are not
// agents, and a notice that fires on them is one people stop reading.
func IsAgentCommand(cmd string) bool {
	switch cmd {
	// pi and omp were missing, so a pi session was "not an agent": the notice
	// that its state is guessed never appeared on the sessions it was about.
	// Both report their own names -- pi sets process.title, omp is a native
	// binary -- measured with #{pane_current_command} on a throwaway socket.
	case "claude", "codex", "opencode", "kimi", "zcode", "agy", "pi", "omp":
		return true
	}
	return false
}

// SessionRunsAnAgent answers the same question for a whole session.
//
// It reads what the session was *started* as before what is in the pane now,
// and that ordering is the point. `pane_current_command` is a fact about this
// instant: the panel starts every command through a login shell -- so that a
// version manager's shims are on PATH, see internal/tmux -- and for the
// moment between the shell starting and its `exec`, the foreground process is
// the shell. A poll that lands there sees "bash" and concludes the session is
// a scratch terminal.
//
// The launch argv does not have that problem. It is what somebody asked to
// run, it is stored once, and it does not change under a poll.
//
// The current command still counts, because a session started as a plain shell
// that has `claude` running inside it is running an agent by any useful
// definition -- and that is the case the argv cannot see.
func SessionRunsAnAgent(launch []string, current string) bool {
	if IsAgentCommand(current) {
		return true
	}
	for _, a := range launch {
		// The basename: a profile's argv is an absolute path more often than
		// not, and `/home/x/.local/bin/claude` is claude.
		if IsAgentCommand(baseName(a)) {
			return true
		}
		// Only the program, not its arguments. `claude` appearing in a flag is
		// not the program being run, and `--model claude-opus-5` would match
		// on a substring test.
		break
	}
	return false
}

// PaneNotStarted reports whether the pane has not yet become what it was
// started as: the moment between tmux's fork and its exec, when
// #{pane_current_command} reads "tmux" (internal/tmux's Info.Command says
// about 200ms; on a loaded machine it is longer).
//
// IsShellCommand counts "tmux" as a shell, which is right for the name and
// for a nested client in a shell session, and wrong here. A session launched
// as `sleep 600` read as a shell for that one poll, and "a shell with nothing
// else to go on" is done: a green check, a "finished" webhook, then working
// again on the next tick. It never comes back to a shell later, either: the
// launch is `sh -lc 'exec …'` under remain-on-exit, so when the program ends
// the pane is dead, not at a prompt.
//
// Only "tmux", and only when the launch was something else. A session with no
// launch command becomes a shell, so "tmux" there is on its way to the right
// answer. The login shell's own moment before its exec ("bash" for up to a
// second or two) is not covered: a launched program can also leave a real
// subshell in the foreground (`nix develop`), and the name alone cannot tell
// those two apart. Agents have that covered by SessionRunsAnAgent.
func PaneNotStarted(launch []string, current string) bool {
	return current == "tmux" && len(launch) > 0 && baseName(launch[0]) != "tmux"
}

// baseName is filepath.Base without importing path/filepath for one call in a
// package that is otherwise about bytes on a wire.
func baseName(p string) string {
	if i := strings.LastIndexByte(p, '/'); i >= 0 {
		return p[i+1:]
	}
	return p
}
