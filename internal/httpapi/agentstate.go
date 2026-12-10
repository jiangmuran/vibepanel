package httpapi

import (
	"context"
	"sync"
	"time"

	"github.com/jiangmuran/vibepanel/internal/hooks"
	"github.com/jiangmuran/vibepanel/internal/session"
	"github.com/jiangmuran/vibepanel/internal/store"
	"github.com/jiangmuran/vibepanel/internal/tmux"
)

// agentScreens remembers what each session's agent last showed on its screen
// or in its title, and since when.
//
// The detector is told only when that changes. A screen is read every tick,
// and a statement re-dated every tick would be newer than every hook report
// there is: the hook that says a subagent is still working, read two seconds
// before a screen that has said "done" since the main turn ended, would lose
// to it on every tick. Dated from the change, the two are ordered by what
// happened when -- the screen moved, then the hook spoke -- and whichever is
// later stands, which is the rule the detector already applies to a log.
type agentScreens struct {
	mu   sync.Mutex
	seen map[string]screenSeen
}

type screenSeen struct {
	agent string
	state session.State
	since time.Time
}

// see records st for the session and returns when it began. forgot is true
// when the session's agent is not the one that said the last thing.
func (a *agentScreens) see(id, agent string, st session.State, now time.Time) (since time.Time, forgot bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.seen == nil {
		a.seen = map[string]screenSeen{}
	}
	prev, ok := a.seen[id]
	forgot = ok && prev.agent != agent
	if ok && !forgot && prev.state == st {
		return prev.since, false
	}
	a.seen[id] = screenSeen{agent: agent, state: st, since: now}
	return now, forgot
}

// drop forgets the session and says whether there was anything to forget.
func (a *agentScreens) drop(id string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	_, ok := a.seen[id]
	delete(a.seen, id)
	return ok
}

func (a *agentScreens) retain(ids []string) {
	keep := make(map[string]bool, len(ids))
	for _, id := range ids {
		keep[id] = true
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	for id := range a.seen {
		if !keep[id] {
			delete(a.seen, id)
		}
	}
}

// readAgentScreen hands the detector what agy's or pi's screen, or omp's
// title, says the agent is doing. On the poller, like the Codex rollout: a
// capture is a tmux call, and the request path must not make one.
//
// It runs whether or not a hook is installed, on purpose. Without one it is the
// only thing that ever says done or waiting for these three. With one it is
// still the only thing that sees agy's permission and question dialogs, which
// fire no hook at all, and the recency rule keeps the two in order.
func (s *Server) readAgentScreen(ctx context.Context, row store.Session, info tmux.Info, now time.Time) {
	agent := info.Command
	var (
		st session.State
		ok bool
	)
	switch {
	case info.Dead:
	case session.ReadsScreen(agent):
		cctx, cancel := context.WithTimeout(ctx, pollTmuxBudget)
		screen, err := s.Tmux.Screen(cctx, row.TmuxName, false)
		cancel()
		if err != nil {
			return
		}
		st, ok = session.ScreenState(agent, screen)
		if !ok {
			// A picker, a menu, a layout not known: says nothing, and what
			// was said before stands.
			return
		}
	default:
		st, ok = session.TitleState(agent, info.Title)
	}
	if !ok {
		// Not an agent whose screen is read, or one that has gone. What it
		// said is over.
		if s.agentScreens.drop(row.ID) {
			s.Detector.ForgetLog(row.ID)
		}
		return
	}
	since, forgot := s.agentScreens.see(row.ID, agent, st, now)
	if forgot {
		s.Detector.ForgetLog(row.ID)
	}
	s.Detector.ReportLog(row.ID, st, since)
}

// agyMains remembers each session's main agy conversation, learned from the
// SessionStart that only the main conversation fires.
type agyMains struct {
	mu   sync.Mutex
	main map[string]string
}

func (a *agyMains) set(id, conversation string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.main == nil {
		a.main = map[string]string{}
	}
	a.main[id] = conversation
}

func (a *agyMains) get(id string) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.main[id]
}

func (a *agyMains) retain(ids []string) {
	keep := make(map[string]bool, len(ids))
	for _, id := range ids {
		keep[id] = true
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	for id := range a.main {
		if !keep[id] {
			delete(a.main, id)
		}
	}
}

// agySubagent says whether an agy hook report came from a subagent rather than
// the session's main conversation.
//
// agy runs subagents in its own process and fires every hook for them, Stop
// included, with their own conversationId. Measured on 1.5.27: the main
// conversation stopped, its subagent went on calling tools, the subagent's
// message woke the main conversation, and the subagent's Stop arrived while the
// main one was working again -- which, read as the session's Stop, put a green
// check on a session mid-turn.
//
// The main conversation is the last one that fired SessionStart, which a
// subagent never does; where none has since the panel started, the one whose
// presence lock the agy process holds, read from /proc by the poller. In that
// order: the lock is read at most once a tick, and not at all once the
// session's title is somebody's, so after /new it can name the conversation
// before, and every report of the new one would be a subagent's. Neither known means every
// report is taken as the main conversation's, which is what happened before.
func (s *Server) agySubagent(sessionID string, r hooks.Reading) bool {
	if r.Conversation == "" {
		return false
	}
	if r.Starts {
		s.agyMains.set(sessionID, r.Conversation)
		return false
	}
	main := s.agyMains.get(sessionID)
	if main == "" {
		main = s.agyLogs.Conversation(sessionID)
	}
	return main != "" && r.Conversation != main
}

// redate says the screen's standing statement again, as of now.
//
// A subagent's Stop is dropped, so it cannot end the main turn. But the
// subagent's working reports stand until something newer speaks, and when
// the main conversation had already finished, the screen said done before
// they arrived and has not changed since: nothing newer would ever come, and
// the session would show working until the next prompt. Re-dated, what the
// screen shows now is what holds -- done if the main conversation is at rest,
// working or waiting if it is not.
func (a *agentScreens) redate(id string, now time.Time) (session.State, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	prev, ok := a.seen[id]
	if !ok {
		return "", false
	}
	prev.since = now
	a.seen[id] = prev
	return prev.state, true
}
