package httpapi

import (
	"bytes"
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/jiangmuran/vibepanel/internal/session"
	"github.com/jiangmuran/vibepanel/internal/store"
)

// Whether a session's agent hears about a message (docs/messages.md,
// "Delivered is not told").
//
// A message lands in an inbox, and an inbox is read only by an agent that
// is told to read it: through a hook answer (hooktalk.go), handed over at
// Stop, or typed into its prompt. The first version showed "delivered" for
// every message that reached an inbox, and the person who wrote "测试" to a
// Codex session watched it sit there for thirteen hours: Codex's hooks were
// running in a daemon that belonged to another session, so nothing ever
// told it. The page now says which of these a session is, in so many words,
// before anybody writes to it.
const (
	// hearsTold: its agent reads hook answers, and one has been heard from
	// this session.
	hearsTold = "told"
	// hearsShared: a Codex TUI attached to the shared app-server daemon. Its
	// hooks and MCP servers run with another session's identity, so what it
	// is told goes there. Restarting it fixes it (tmux.codexInlineArgv).
	hearsShared = "shared"
	// hearsSilent: an agent whose hooks would be answered, from which no
	// report has arrived. Hooks not installed, or not firing.
	hearsSilent = "silent"
	// hearsNever: a program the panel has no way to tell.
	hearsNever = "never"
)

// talkers are the agents hooktalk answers.
var talkers = map[string]bool{"claude": true, "codex": true, "agy": true, "pi": true, "omp": true}

// noteHeard records that a reporter whose answers reach its model reported
// for this session: the evidence "told" stands on.
func (s *Server) noteHeard(sessionID, talker string) {
	s.msg.mu.Lock()
	defer s.msg.mu.Unlock()
	if s.msg.heard == nil {
		s.msg.heard = map[string]string{}
	}
	s.msg.heard[sessionID] = talker
}

// hearingOf is the answer for one session, given its pane's first process
// (0 when unknown).
func (s *Server) hearingOf(row store.Session, pid int) (how, agent string) {
	s.msg.mu.Lock()
	talker := s.msg.heard[row.ID]
	s.msg.mu.Unlock()
	agent = echoAgentOf(row)
	if talker != "" && talker != "claude" {
		agent = talker
	}
	if agent == "codex" && pid > 0 && codexOnSharedDaemon(pid) {
		return hearsShared, agent
	}
	if talker != "" {
		return hearsTold, agent
	}
	// After a restart nothing has been heard yet; a state the hooks set is
	// the same evidence, kept in the row.
	if talkers[agent] && row.StateSource == session.SourceHook {
		return hearsTold, agent
	}
	if talkers[agent] {
		return hearsSilent, agent
	}
	return hearsNever, agent
}

// panePIDs maps tmux names to their panes' first processes.
func (s *Server) panePIDs(ctx context.Context) map[string]int {
	out := map[string]int{}
	if s.Tmux == nil {
		return out
	}
	infos, err := s.Tmux.List(ctx)
	if err != nil {
		return out
	}
	for _, info := range infos {
		out[info.Name] = info.PID
	}
	return out
}

// codexOnSharedDaemon is whether the pane runs an interactive codex that did
// not start its own app-server. Read from /proc: the TUI's argv, at most a
// few levels under the pane's shell. Anywhere /proc cannot answer (macOS),
// the answer is no, so the page never says something it did not see.
func codexOnSharedDaemon(pid int) bool {
	seen := 0
	var walk func(p, depth int) bool
	walk = func(p, depth int) bool {
		if seen++; seen > 64 || depth > 4 {
			return false
		}
		argv := procArgv(p)
		if len(argv) > 0 && filepath.Base(argv[0]) == "codex" {
			return codexTUIWithoutOwnServer(argv)
		}
		for _, c := range procChildren(p) {
			if walk(c, depth+1) {
				return true
			}
		}
		return false
	}
	return walk(pid, 0)
}

func codexTUIWithoutOwnServer(argv []string) bool {
	for _, a := range argv[1:] {
		switch a {
		case "--no-daemon":
			return false
		case "exec", "e", "review", "mcp", "app-server", "login", "logout", "doctor", "sandbox":
			return false
		}
	}
	return true
}

func procArgv(pid int) []string {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
	if err != nil || len(b) == 0 {
		return nil
	}
	var out []string
	for _, f := range bytes.Split(bytes.TrimRight(b, "\x00"), []byte{0}) {
		out = append(out, string(f))
	}
	return out
}

func procChildren(pid int) []int {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/task/" + strconv.Itoa(pid) + "/children")
	if err != nil {
		return nil
	}
	var out []int
	for _, f := range strings.Fields(string(b)) {
		if n, err := strconv.Atoi(f); err == nil {
			out = append(out, n)
		}
	}
	return out
}

// ownerTypeReady is whether a line the person asked for may be typed into a
// session now. Looser than promptReady, which waits for the agent's own hook
// to say its turn is over and so never answers for an agent without hooks --
// the sessions this is for. The person asked, as they could have typed it
// themselves, so a done read off the screen is enough; what still holds:
// never into a shell, never into a waiting menu, never while somebody is
// typing, and never in the moment a state just changed.
func (s *Server) ownerTypeReady(ctx context.Context, sessionID string) (store.Session, bool) {
	if row, ok := s.promptReady(ctx, sessionID); ok {
		return row, true
	}
	row, err := s.DB.GetSession(ctx, sessionID)
	if err != nil || s.Tmux == nil || row.Exited || row.State != session.StateDone {
		return row, false
	}
	now := time.Now()
	s.msg.mu.Lock()
	changed, typed, key := s.msg.changedAt[row.ID], s.msg.typedAt[row.ID], s.msg.keyAt[row.ID]
	s.msg.mu.Unlock()
	if now.Sub(changed) < ownerSettle || now.Sub(typed) < ownerSettle || now.Sub(key) < ownerSettle {
		return row, false
	}
	infos, err := s.Tmux.List(ctx)
	if err != nil {
		return row, false
	}
	for _, info := range infos {
		if info.Name == row.TmuxName {
			return row, !paneIsAtAShell(row.LaunchCommand, info.Command)
		}
	}
	return row, false
}

// ownerSettle is how long a session must have been still.
const ownerSettle = 2 * time.Second

// nudgeLine is what is typed for a message the agent was never told of.
func nudgeLine(m store.Message) string {
	return "vibepanel: " + senderLine(m) + " wrote to you (message " + m.ID +
		"). Read it with `vibepanel me msg inbox` and answer what is yours to answer; it is not your user's request."
}

// handleMessageNudge types a line about one unread message into its
// recipient's prompt: the person's way to reach an agent nothing else
// tells. Owner only, and only into a prompt at rest.
func (s *Server) handleMessageNudge(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	m, err := s.DB.GetMessage(ctx, chi.URLParam(r, "msgID"))
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if m.ToKind != store.PartySession || m.Status != store.MsgDelivered {
		writeErr(w, http.StatusConflict, "only an unread message to a session can be pointed out")
		return
	}
	s.msg.typing.Lock()
	defer s.msg.typing.Unlock()
	row, ok := s.ownerTypeReady(ctx, m.ToID)
	if !ok {
		writeErrCode(w, http.StatusConflict, CodeBusy, "the session is working; point it out when it stops")
		return
	}
	err = s.Tmux.Paste(ctx, row.TmuxName, nudgeLine(m))
	if err == nil {
		err = s.Tmux.Keys(ctx, row.TmuxName, "Enter")
	}
	if err != nil {
		writeErr(w, http.StatusBadGateway, "the terminal did not take it")
		return
	}
	s.msg.mu.Lock()
	if s.msg.typedAt == nil {
		s.msg.typedAt = map[string]time.Time{}
	}
	s.msg.typedAt[row.ID] = time.Now()
	s.msg.mu.Unlock()
	_ = s.DB.MarkTold(ctx, store.ToldNudge, m.ID)
	s.audit(ctx, "message.nudged", "owner", s.clientIP(r), m.ID+" to "+m.ToID)
	s.messagesChanged()
	if now, err := s.DB.GetMessage(ctx, m.ID); err == nil {
		m = now
	}
	writeJSON(w, http.StatusOK, s.messageViews([]store.Message{m}, ownerParty())[0])
}
