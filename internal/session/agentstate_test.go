package session

import (
	"testing"
	"time"
)

// agy, measured: the main conversation's "Run this command?" is on the screen
// while a subagent goes on calling tools. The dialog is only on the screen, so
// the screen's waiting has to outlast the subagent's newer working reports,
// as a hook's waiting already does.
func TestASubagentDoesNotAnswerAPromptOnTheScreen(t *testing.T) {
	d := NewDetector()
	d.Hook("s", HookReport{State: StateWorking}, at(0))
	d.ReportLog("s", StateWaiting, at(2*time.Second))
	d.Hook("s", HookReport{State: StateWorking, Agent: "2f5031e0-sub"}, at(5*time.Second))
	if st, _ := d.Evaluate("s", Observation{}, at(6*time.Second)); st != StateWaiting {
		t.Errorf("a subagent's tool call hid the main conversation's dialog: %q", st)
	}
	// The main conversation's own report is the answer: the person approved
	// and the tool ran.
	d.Hook("s", HookReport{State: StateWorking}, at(9*time.Second))
	if st, _ := d.Evaluate("s", Observation{}, at(10*time.Second)); st != StateWorking {
		t.Errorf("the main conversation's report after the dialog read as %q", st)
	}
}

// The screen speaks when it changes, so a hook after the change outranks it
// and a change after the hook outranks that.
func TestTheScreenAndTheHooksTakeTurnsByTime(t *testing.T) {
	d := NewDetector()
	d.Hook("s", HookReport{State: StateDone}, at(0))                 // main Stop
	d.ReportLog("s", StateDone, at(time.Second))                     // screen: at rest
	d.Hook("s", HookReport{State: StateWorking}, at(20*time.Second)) // a subagent's tool, main unknown
	d.ReportLog("s", StateDone, at(time.Second))                     // the screen has not moved
	if st, _ := d.Evaluate("s", Observation{}, at(21*time.Second)); st != StateWorking {
		t.Errorf("an unchanged screen outranked a newer hook: %q", st)
	}
	d.ReportLog("s", StateWaiting, at(30*time.Second)) // a dialog appears
	if st, _ := d.Evaluate("s", Observation{}, at(31*time.Second)); st != StateWaiting {
		t.Errorf("a newer dialog lost to an older hook: %q", st)
	}
}

// A pane that ran agy and now runs an agent with nothing to read must not go
// on showing agy's last word.
func TestForgetLogDropsTheLastAgentsWord(t *testing.T) {
	d := NewDetector()
	d.ReportLog("s", StateDone, at(0))
	if st, _ := d.Evaluate("s", Observation{}, at(time.Second)); st != StateDone {
		t.Fatalf("state = %q", st)
	}
	d.ForgetLog("s")
	if st, src := d.Evaluate("s", Observation{}, at(2*time.Second)); st != StateWorking || src != SourceHeuristic {
		t.Errorf("after ForgetLog: %q from %q, want the heuristic's working", st, src)
	}
	d.ForgetLog("never-seen") // no tracker made
	if d.Tracked() != 1 {
		t.Errorf("ForgetLog created a tracker")
	}
}
