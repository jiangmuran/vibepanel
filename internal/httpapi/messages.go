package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/jiangmuran/vibepanel/internal/auth"
	"github.com/jiangmuran/vibepanel/internal/collab"
	"github.com/jiangmuran/vibepanel/internal/id"
	"github.com/jiangmuran/vibepanel/internal/session"
	"github.com/jiangmuran/vibepanel/internal/store"
	"github.com/jiangmuran/vibepanel/internal/ws"
)

// Messages between sessions, the owner and programs (docs/messages.md).
//
// Before this, an agent could speak to the person (`vibepanel me say`,
// `notify`) and to nobody else: two agents working on the two halves of one
// change coordinated by the person copying text between panes. This is the
// mail between them, and it is shaped by three decisions.
//
// **reach is the whole permission model, and it is one function.** Who may
// write to whom is decided there and nowhere else: a project is the unit of
// isolation, a link between two projects is the only way across, a session
// may close itself to other sessions, and anybody may be blocked. The owner,
// and a program holding the owner's token, are not subject to it: they can
// already type into every pane. Isolation is visibility too: an agent's list
// of peers is what reach allows and nothing more, so a session in another
// project is not a name it can learn.
//
// **Typing into another agent's prompt is opt-in, and only into a prompt.**
// A context message is pasted and submitted, which is one agent driving
// another. The recipient's owner turns it on per session, and even then it
// is typed only into a session whose agent reported, by hook, that it
// finished its turn: `waiting` may be a permission menu, where Enter is
// "yes", and a heuristic `done` may be a shell, where Enter runs the text.
// Anything else queues for the next such moment, and an hour later goes to
// the inbox instead. Every other mode is read by the recipient when it
// chooses.
//
// **The words are held to the terminal's rules, in every mode.** A message
// read with `vibepanel me msg inbox` is printed into the reader's pane, so
// ESC is as dangerous there as in a paste: collab's CleanText rules, which
// refuse rather than strip.

const (
	// msgRatePerMinute bounds what one sender writes. An agent in a loop is
	// the likeliest caller, as for notices.
	msgRatePerMinute = 30
	// msgStreamPerMinute is the stream mode's, which is a pipe of lines.
	msgStreamPerMinute = 240
	// msgFileMax is a file's size, the attachments' cap.
	msgFileMax = attachmentMaxBytes
	// msgQueueFor is how long a context message waits for a prompt before
	// it is delivered to the inbox instead.
	msgQueueFor = time.Hour
	// msgKeep is how long a conversation is kept.
	msgKeep = 14 * 24 * time.Hour
	// msgWaitMax is the longest a reader's wait holds the request. Under the
	// proxies' usual 60s idle timeout, with room.
	msgWaitMax = 25 * time.Second
	// msgWaitersPer bounds the waits one party may hold open.
	msgWaitersPer = 4
)

// Refusal reasons: what the sender is told, and what the graph shows.
const (
	whySelf         = "self"
	whyEnded        = "ended"
	whyClosedHere   = "project-closed"
	whyOtherProject = "other-project"
	whyNotAccepting = "not-accepting"
	whyBlocked      = "blocked"
	// Not refusals: where a message went when it did not go where asked.
	whyNoPrompt     = "no-prompt"     // the recipient takes no prompt input; in its inbox
	whyUntilDone    = "until-done"    // queued until its agent finishes a turn
	whyTimedOut     = "timed-out"     // waited an hour; in its inbox
	whyPasteFailed  = "paste-failed"  // the pane did not take it; in its inbox
	whyNotPromptNow = "accept-closed" // the recipient closed while it waited
)

type messageState struct {
	mu      sync.Mutex
	waiters map[string]chan struct{}
	nwait   map[string]int
	rate    map[string][]time.Time
	pruned  time.Time

	flushOnce sync.Once
	flush     chan string
}

// party is one end of a message.
type party struct {
	Kind, ID, Label, Project string
	// Row is the session, for a session.
	Row store.Session
}

func (p party) key() string {
	switch p.Kind {
	case store.PartyOwner:
		return "owner"
	case store.PartyProgram:
		// Not "p:", which is a project in a block.
		return "program:" + p.ID
	}
	return "s:" + p.ID
}

// privileged is the owner or a program: they can type into every pane
// already, so reach does not apply to them.
func (p party) privileged() bool { return p.Kind != store.PartySession }

func ownerParty() party {
	return party{Kind: store.PartyOwner, ID: "", Label: "you"}
}

func (s *Server) sessionParty(ctx context.Context, row store.Session) party {
	return party{Kind: store.PartySession, ID: row.ID, Label: collab.CleanLabel(row.Title), Project: row.ProjectID, Row: row}
}

// ── reach ─────────────────────────────────────────────────────────────────

func (s *Server) projectReach(ctx context.Context, projectID string) string {
	if v, _ := s.DB.MessageRule(ctx, store.RuleProjectReach, projectID); v == store.ReachClosed {
		return store.ReachClosed
	}
	return store.ReachProject
}

func (s *Server) sessionAccept(ctx context.Context, sessionID string) string {
	switch v, _ := s.DB.MessageRule(ctx, store.RuleSessionAccept, sessionID); v {
	case store.AcceptContext, store.AcceptClosed:
		return v
	}
	return store.AcceptInbox
}

// reach says why from may not write to to, or "" when it may. The one place
// the rule is decided (docs/messages.md, "Who may write to whom").
func (s *Server) reach(ctx context.Context, from, to party) (string, error) {
	if to.Kind == store.PartySession && to.Row.Exited {
		return whyEnded, nil
	}
	if from.privileged() {
		return "", nil
	}
	// From here, from is a session.
	if s.projectReach(ctx, from.Project) == store.ReachClosed {
		return whyClosedHere, nil
	}
	if to.Kind == store.PartyOwner {
		blocked, err := s.DB.MessageBlocked(ctx, "owner", "s:"+from.ID, "p:"+from.Project)
		if err != nil {
			return "", err
		}
		if blocked {
			return whyBlocked, nil
		}
		return "", nil
	}
	if to.ID == from.ID {
		return whySelf, nil
	}
	if to.Project != from.Project {
		if s.projectReach(ctx, to.Project) == store.ReachClosed {
			return whyClosedHere, nil
		}
		linked, err := s.DB.MessageLinked(ctx, from.Project, to.Project)
		if err != nil {
			return "", err
		}
		if !linked {
			return whyOtherProject, nil
		}
	}
	if s.sessionAccept(ctx, to.ID) == store.AcceptClosed {
		return whyNotAccepting, nil
	}
	blocked, err := s.DB.MessageBlocked(ctx, to.ID, "s:"+from.ID, "p:"+from.Project)
	if err != nil {
		return "", err
	}
	if blocked {
		return whyBlocked, nil
	}
	return "", nil
}

// promptReady is a session that may be typed into now: its agent said, by
// hook, that it finished its turn.
func promptReady(row store.Session) bool {
	return !row.Exited && row.State == session.StateDone && row.StateSource == session.SourceHook
}

// ── sending ───────────────────────────────────────────────────────────────

type sendRequest struct {
	To      string `json:"to"`
	Text    string `json:"text"`
	Mode    string `json:"mode"`
	ReplyTo string `json:"replyTo"`
	// file is filled from a multipart upload, never from JSON.
	fileName string
	fileData []byte
}

// sendError is an answer the handler writes as it is.
type sendError struct {
	status int
	msg    string
	retry  int
}

func (e *sendError) Error() string { return e.msg }

func badSend(status int, format string, a ...any) *sendError {
	return &sendError{status: status, msg: fmt.Sprintf(format, a...)}
}

// readSend takes a send from JSON, or from a multipart form whose fields
// are the JSON's and whose "file" part is the file.
func readSend(w http.ResponseWriter, r *http.Request) (sendRequest, bool) {
	var req sendRequest
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "multipart/") {
		return req, decode(w, r, &req)
	}
	r.Body = http.MaxBytesReader(w, r.Body, msgFileMax+64<<10)
	mr, err := r.MultipartReader()
	if err != nil {
		writeErr(w, http.StatusBadRequest, "malformed upload")
		return req, false
	}
	for {
		part, perr := mr.NextPart()
		if errors.Is(perr, io.EOF) {
			break
		}
		if perr != nil {
			writeErr(w, http.StatusBadRequest, "malformed upload: "+perr.Error())
			return req, false
		}
		name := part.FormName()
		if name == "file" && part.FileName() != "" && req.fileData == nil {
			raw, rerr := io.ReadAll(io.LimitReader(part, msgFileMax+1))
			part.Close()
			if rerr != nil || len(raw) > msgFileMax {
				writeErr(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("a file is at most %d MiB", msgFileMax>>20))
				return req, false
			}
			req.fileName, req.fileData = safeAttachmentName(part.FileName()), raw
			continue
		}
		raw, _ := io.ReadAll(io.LimitReader(part, 64<<10))
		part.Close()
		switch name {
		case "to":
			req.To = string(raw)
		case "text":
			req.Text = string(raw)
		case "mode":
			req.Mode = string(raw)
		case "replyTo":
			req.ReplyTo = string(raw)
		}
	}
	if req.Mode == "" && req.fileData != nil {
		req.Mode = store.ModeFile
	}
	return req, true
}

// resolveTo names the recipient: "you" (or "owner") is the person, anything
// else a session id.
func (s *Server) resolveTo(ctx context.Context, to string) (party, error) {
	to = strings.TrimSpace(to)
	switch to {
	case "you", "owner":
		return ownerParty(), nil
	case "":
		return party{}, badSend(http.StatusBadRequest, `"to" is a session id, or "you"`)
	}
	row, err := s.DB.GetSession(ctx, to)
	if errors.Is(err, store.ErrNotFound) {
		return party{}, badSend(http.StatusNotFound, "no such session")
	}
	if err != nil {
		return party{}, err
	}
	return s.sessionParty(ctx, row), nil
}

func (s *Server) msgAdmit(from party, mode string) (int, bool) {
	if from.Kind == store.PartyOwner {
		return 0, true
	}
	limit, key := msgRatePerMinute, from.key()
	if mode == store.ModeStream {
		limit, key = msgStreamPerMinute, key+"/stream"
	}
	st := &s.msg
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.rate == nil {
		st.rate = map[string][]time.Time{}
	}
	now := time.Now()
	recent := st.rate[key][:0]
	for _, t := range st.rate[key] {
		if now.Sub(t) < time.Minute {
			recent = append(recent, t)
		}
	}
	if len(recent) >= limit {
		st.rate[key] = recent
		return int((time.Minute - now.Sub(recent[0])).Seconds()) + 1, false
	}
	st.rate[key] = append(recent, now)
	return 0, true
}

// send is the one implementation behind the session's door and the owner's
// route. It returns the envelope as stored; a refusal is stored too, without
// its words, and returned with a nil error: the caller answers 403.
func (s *Server) send(ctx context.Context, from party, req sendRequest, ip string) (store.Message, error) {
	mode := req.Mode
	if mode == "" {
		mode = store.ModeInbox
	}
	switch mode {
	case store.ModeInbox, store.ModeContext, store.ModeStream:
		if req.fileData != nil {
			return store.Message{}, badSend(http.StatusBadRequest, "a file is sent with mode file")
		}
	case store.ModeFile:
		if req.fileData == nil {
			return store.Message{}, badSend(http.StatusBadRequest, "mode file needs a file")
		}
	default:
		return store.Message{}, badSend(http.StatusBadRequest, "mode is inbox, context, file or stream")
	}
	text := strings.TrimSpace(req.Text)
	if text != "" || mode != store.ModeFile {
		clean, ok := collab.CleanTextUpTo(req.Text, store.MaxMessageText)
		if !ok {
			return store.Message{}, badSend(http.StatusBadRequest,
				"a message is up to %d characters of text: no control characters but newline and tab, nothing invisible", store.MaxMessageText)
		}
		text = clean
	}
	to, err := s.resolveTo(ctx, req.To)
	if err != nil {
		return store.Message{}, err
	}
	if to.Kind == store.PartyOwner && mode != store.ModeInbox && mode != store.ModeStream {
		return store.Message{}, badSend(http.StatusBadRequest, "to you, a message is inbox or stream; a file is `vibepanel me send`")
	}
	if req.ReplyTo != "" {
		if _, err := s.DB.GetMessage(ctx, req.ReplyTo); err != nil {
			return store.Message{}, badSend(http.StatusBadRequest, "replyTo names no message")
		}
	}
	if retry, ok := s.msgAdmit(from, mode); !ok {
		return store.Message{}, &sendError{status: http.StatusTooManyRequests, msg: "too many messages in a minute", retry: retry}
	}
	s.msgHousekeep(ctx)

	m := store.Message{
		ID: id.New(), FromKind: from.Kind, FromID: from.ID, FromLabel: from.Label, FromProject: from.Project,
		ToKind: to.Kind, ToID: to.ID, ToLabel: to.Label, ToProject: to.Project,
		ReplyTo: req.ReplyTo, Mode: mode,
	}
	why, err := s.reach(ctx, from, to)
	if err != nil {
		return store.Message{}, err
	}
	if why != "" {
		m.Status, m.Why = store.MsgRefused, why
		if req.fileData != nil {
			m.FileName, m.FileBytes = req.fileName, int64(len(req.fileData))
		}
		if err := s.DB.AddMessage(ctx, &m); err != nil {
			return store.Message{}, err
		}
		s.audit(ctx, "message.refused", from.key(), ip, fmt.Sprintf("%s to %s: %s", from.key(), to.key(), why))
		s.emitMessage(m)
		return m, nil
	}

	m.Text, m.Status = text, store.MsgDelivered
	switch mode {
	case store.ModeFile:
		if from.Kind == store.PartySession {
			if retry, ok := s.attachmentAdmit(from.ID, int64(len(req.fileData))); !ok {
				return store.Message{}, &sendError{status: http.StatusTooManyRequests, msg: "this session has sent enough bytes for an hour", retry: retry}
			}
		}
		path, err := s.writeMessageFile(m.ID, req.fileName, req.fileData)
		if err != nil {
			return store.Message{}, err
		}
		m.FileName, m.FilePath, m.FileBytes = req.fileName, path, int64(len(req.fileData))
	case store.ModeContext:
		switch {
		case !from.privileged() && s.sessionAccept(ctx, to.ID) != store.AcceptContext:
			m.Mode, m.Why = store.ModeInbox, whyNoPrompt
		case promptReady(to.Row):
			// Typed after the row is written, so the reply line names an id
			// that exists by the time the agent runs it.
			m.Status = store.MsgQueued
		default:
			m.Status, m.Why = store.MsgQueued, whyUntilDone
		}
	}
	if err := s.DB.AddMessage(ctx, &m); err != nil {
		return store.Message{}, err
	}
	if m.Mode == store.ModeContext && m.Status == store.MsgQueued && m.Why == "" {
		m = s.typeIn(ctx, to.Row, m)
	}
	s.audit(ctx, "message.sent", from.key(), ip, fmt.Sprintf("%s to %s, %s, %d bytes", from.key(), to.key(), m.Mode, len(m.Text)+int(m.FileBytes)))
	s.wakeReader(to.key())
	s.emitMessage(m)
	return m, nil
}

// writeMessageFile puts a file where its recipient can read it: under the
// data directory, one directory per message, 0600. The recipient is told the
// path, which is a path on this machine its agent can open.
func (s *Server) writeMessageFile(msgID, name string, data []byte) (string, error) {
	dir := filepath.Join(s.Cfg.DataDir, "messages", msgID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		return "", err
	}
	return path, nil
}

// contextFrame is what is typed above a context message: who it is from and
// how to answer. The label is cleaned again, because a session's title is
// whatever its agent called itself.
func contextFrame(m store.Message) string {
	from := m.FromLabel
	if m.FromKind == store.PartyOwner {
		from = "the owner"
	}
	return fmt.Sprintf("[vibepanel message %s from %q. Reply: vibepanel me msg reply %s \"...\"]\n%s",
		m.ID, collab.CleanLabel(from), m.ID, m.Text)
}

// typeIn pastes a queued context message into its session's prompt and
// submits it, or hands it to the inbox when the pane will not take it.
func (s *Server) typeIn(ctx context.Context, row store.Session, m store.Message) store.Message {
	if s.Tmux == nil {
		return m
	}
	err := s.Tmux.Paste(ctx, row.TmuxName, contextFrame(m))
	if err == nil {
		err = s.Tmux.Keys(ctx, row.TmuxName, "Enter")
	}
	status, why, mode := store.MsgDelivered, "", ""
	if err != nil {
		why, mode = whyPasteFailed, store.ModeInbox
		s.Log.Info("a message could not be typed in", "session", row.ID, "err", err)
	}
	if serr := s.DB.SetMessageStatus(ctx, m.ID, status, why, mode); serr == nil {
		m.Status, m.Why = status, why
		if mode != "" {
			m.Mode = mode
		}
	}
	return m
}

// msgSessionDone is told of every state change; the poller's goroutine
// calls it, so it is a non-blocking send and nothing else.
func (s *Server) msgSessionDone(row store.Session, st session.State, src session.Source) {
	if st != session.StateDone || src != session.SourceHook {
		return
	}
	select {
	case s.msgFlushChan() <- row.ID:
	default:
		// Full: the next finished turn tries again, and an hour hands the
		// message to the inbox whatever happens here.
	}
}

func (s *Server) msgFlushChan() chan string {
	s.msg.flushOnce.Do(func() {
		s.msg.flush = make(chan string, 64)
		go func() {
			for sid := range s.msg.flush {
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				s.typeQueued(ctx, sid)
				cancel()
			}
		}()
	})
	return s.msg.flush
}

// typeQueued types the oldest waiting context message into a session that
// has just finished a turn: one, because typing it starts the next turn.
func (s *Server) typeQueued(ctx context.Context, sessionID string) {
	m, ok, err := s.DB.OldestQueuedContext(ctx, sessionID)
	if err != nil || !ok {
		return
	}
	row, err := s.DB.GetSession(ctx, sessionID)
	if err != nil || !promptReady(row) {
		return
	}
	if m.FromKind == store.PartySession && s.sessionAccept(ctx, sessionID) != store.AcceptContext {
		if s.DB.SetMessageStatus(ctx, m.ID, store.MsgDelivered, whyNotPromptNow, store.ModeInbox) == nil {
			m.Status, m.Why, m.Mode = store.MsgDelivered, whyNotPromptNow, store.ModeInbox
		}
	} else {
		m = s.typeIn(ctx, row, m)
	}
	s.wakeReader("s:" + sessionID)
	s.emitMessage(m)
}

// msgHousekeep is the hourly sweep, on whatever request comes first: context
// messages that waited too long go to the inbox, and old conversations go.
// The hand-over is checked every time, because an hour is a promise to the
// sender.
func (s *Server) msgHousekeep(ctx context.Context) {
	now := time.Now()
	if who, err := s.DB.ExpireQueuedContext(ctx, now.Add(-msgQueueFor).Unix(), whyTimedOut); err == nil {
		for _, sid := range who {
			s.wakeReader("s:" + sid)
		}
	}
	s.msg.mu.Lock()
	due := now.Sub(s.msg.pruned) > time.Hour
	if due {
		s.msg.pruned = now
	}
	s.msg.mu.Unlock()
	if !due {
		return
	}
	files, err := s.DB.PruneMessages(ctx, now.Add(-msgKeep).Unix())
	if err != nil {
		return
	}
	root := filepath.Join(s.Cfg.DataDir, "messages")
	for _, p := range files {
		// Only what this file put there: a path the row names outside the
		// messages directory is not one to remove.
		if rel, err := filepath.Rel(root, p); err == nil && !strings.HasPrefix(rel, "..") {
			_ = os.RemoveAll(filepath.Dir(p))
		}
	}
}

// ── readers ───────────────────────────────────────────────────────────────

func (s *Server) readerChan(key string) chan struct{} {
	s.msg.mu.Lock()
	defer s.msg.mu.Unlock()
	if s.msg.waiters == nil {
		s.msg.waiters = map[string]chan struct{}{}
	}
	ch := s.msg.waiters[key]
	if ch == nil {
		ch = make(chan struct{})
		s.msg.waiters[key] = ch
	}
	return ch
}

func (s *Server) wakeReader(key string) {
	s.msg.mu.Lock()
	defer s.msg.mu.Unlock()
	if ch := s.msg.waiters[key]; ch != nil {
		close(ch)
		delete(s.msg.waiters, key)
	}
}

// waitFor holds a request until something arrives for p after seq, or the
// timeout: the stream mode's other half. What it returns is marked read.
func (s *Server) waitFor(w http.ResponseWriter, r *http.Request, p party) {
	ctx := r.Context()
	after, _ := strconv.ParseInt(r.URL.Query().Get("after"), 10, 64)
	timeout := msgWaitMax
	if v, err := strconv.Atoi(r.URL.Query().Get("timeout")); err == nil && v >= 0 && time.Duration(v)*time.Second < timeout {
		timeout = time.Duration(v) * time.Second
	}
	key := p.key()
	s.msg.mu.Lock()
	if s.msg.nwait == nil {
		s.msg.nwait = map[string]int{}
	}
	if s.msg.nwait[key] >= msgWaitersPer {
		s.msg.mu.Unlock()
		writeErr(w, http.StatusTooManyRequests, "this party already has enough readers waiting")
		return
	}
	s.msg.nwait[key]++
	s.msg.mu.Unlock()
	defer func() {
		s.msg.mu.Lock()
		s.msg.nwait[key]--
		s.msg.mu.Unlock()
	}()

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		// The channel before the read: a message arriving between the two
		// closes the one already held, rather than one nobody is holding.
		ch := s.readerChan(key)
		// Without a seq to resume from, what has not been read: a reader
		// starting is not asking for the history.
		list, err := s.DB.ListMessages(ctx, store.MessageFilter{ToKind: p.Kind, ToID: p.ID, After: after, Received: true, Unread: after == 0, Limit: 100})
		if err != nil {
			s.writeStoreErr(w, err)
			return
		}
		if len(list) > 0 {
			_, _ = s.DB.MarkMessagesRead(ctx, p.Kind, p.ID, list[len(list)-1].Seq)
			writeJSON(w, http.StatusOK, s.messageViews(list, p))
			return
		}
		select {
		case <-ch:
		case <-timer.C:
			writeJSON(w, http.StatusOK, []messageView{})
			return
		case <-ctx.Done():
			return
		}
	}
}

// messageView restates an envelope for whoever reads it. File is the path on
// the server, for the recipient only: a sender is told the name.
type messageView struct {
	store.Message
	File string `json:"file,omitempty"`
}

func (s *Server) messageViews(list []store.Message, reader party) []messageView {
	out := make([]messageView, 0, len(list))
	for _, m := range list {
		v := messageView{Message: m}
		if m.FilePath != "" && (reader.privileged() || (m.ToKind == reader.Kind && m.ToID == reader.ID)) {
			v.File = m.FilePath
		}
		out = append(out, v)
	}
	return out
}

// ── the page ──────────────────────────────────────────────────────────────

// messageEvent is what the owner's pages are told. The words only for a
// message to the owner, which is a toast; anything else is a refetch.
type messageEvent struct {
	T         string `json:"t"`
	ID        string `json:"id"`
	FromKind  string `json:"fromKind"`
	FromLabel string `json:"fromLabel"`
	ToKind    string `json:"toKind"`
	Status    string `json:"status"`
	Text      string `json:"text,omitempty"`
}

func (s *Server) emitMessage(m store.Message) {
	if s.Hub == nil {
		return
	}
	e := messageEvent{T: ws.MsgMessage, ID: m.ID, FromKind: m.FromKind, FromLabel: m.FromLabel, ToKind: m.ToKind, Status: m.Status}
	if m.ToKind == store.PartyOwner && m.Status == store.MsgDelivered {
		e.Text = m.Text
		if r := []rune(e.Text); len(r) > 160 {
			e.Text = string(r[:160]) + "…"
		}
	}
	payload, err := json.Marshal(e)
	if err != nil {
		return
	}
	// The owner's hub only: a guest's socket is on the collab hub.
	s.Hub.BroadcastEvent(payload)
}

func (s *Server) messagesChanged() {
	s.emitMessage(store.Message{})
}

// ── shared handlers ───────────────────────────────────────────────────────

func (s *Server) writeSendError(w http.ResponseWriter, err error) {
	var se *sendError
	if errors.As(err, &se) {
		if se.retry > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(se.retry))
		}
		writeErr(w, se.status, se.msg)
		return
	}
	s.writeStoreErr(w, err)
}

func (s *Server) answerSend(w http.ResponseWriter, from party, m store.Message, err error) {
	if err != nil {
		s.writeSendError(w, err)
		return
	}
	views := s.messageViews([]store.Message{m}, from)
	if m.Status == store.MsgRefused {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "refused: " + m.Why, "message": views[0]})
		return
	}
	writeJSON(w, http.StatusCreated, views[0])
}

// reject marks a message its recipient will not act on, and says so to its
// sender's outbox.
func (s *Server) reject(ctx context.Context, w http.ResponseWriter, r *http.Request, holder party) {
	m, err := s.DB.GetMessage(ctx, chi.URLParam(r, "msgID"))
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if !holder.privileged() && (m.ToKind != holder.Kind || m.ToID != holder.ID) {
		// Not 403: a message to somebody else is not one this reader knows of.
		writeErr(w, http.StatusNotFound, "no such message")
		return
	}
	if m.Status != store.MsgDelivered && m.Status != store.MsgRead && m.Status != store.MsgQueued {
		writeErr(w, http.StatusConflict, "that message is "+m.Status)
		return
	}
	var req struct {
		Why string `json:"why"`
	}
	if r.ContentLength > 0 && !decode(w, r, &req) {
		return
	}
	why := ""
	if strings.TrimSpace(req.Why) != "" {
		var ok bool
		if why, ok = collab.CleanTextUpTo(req.Why, 200); !ok {
			writeErr(w, http.StatusBadRequest, "a reason is up to 200 characters of plain text")
			return
		}
	}
	if err := s.DB.SetMessageStatus(ctx, m.ID, store.MsgRejected, why, ""); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.audit(ctx, "message.rejected", holder.key(), s.clientIP(r), m.ID)
	m.Status, m.Why = store.MsgRejected, why
	s.emitMessage(m)
	w.WriteHeader(http.StatusNoContent)
}

var blockTarget = regexp.MustCompile(`^(s|p):[A-Za-z0-9_-]{1,64}$`)

// blockKey reads who to block: a session id, "project:<id>", or the stored
// form itself.
func blockKey(who string) (string, bool) {
	who = strings.TrimSpace(who)
	if rest, ok := strings.CutPrefix(who, "project:"); ok {
		who = "p:" + rest
	} else if rest, ok := strings.CutPrefix(who, "session:"); ok {
		who = "s:" + rest
	} else if !strings.HasPrefix(who, "s:") && !strings.HasPrefix(who, "p:") {
		who = "s:" + who
	}
	return who, blockTarget.MatchString(who)
}

// ── the owner's routes ────────────────────────────────────────────────────

func (s *Server) registerMessageRoutes(r chi.Router) {
	r.Get("/messages/graph", s.handleMessageGraph)
	r.Get("/messages", s.handleListMessages)
	r.Post("/messages", s.handleOwnerSend)
	r.Post("/messages/read", s.handleOwnerRead)
	r.Post("/messages/{msgID}/reject", s.handleOwnerReject)
	r.Post("/messages/blocks", s.handleOwnerBlock)
	r.Post("/messages/rules", s.handleMessageRule)
	r.Post("/messages/links", s.handleMessageLink)
}

// ownerSender is the person, or the program whose token is on the request.
func (s *Server) ownerSender(r *http.Request) party {
	if bearer := bearerToken(r); bearer != "" {
		if tid, name, err := s.DB.APITokenName(r.Context(), auth.HashToken(bearer)); err == nil {
			return party{Kind: store.PartyProgram, ID: tid, Label: collab.CleanLabel(name)}
		}
	}
	return ownerParty()
}

type graphSession struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	ProjectID   string `json:"projectId"`
	State       string `json:"state"`
	StateSource string `json:"stateSource"`
	Accept      string `json:"accept"`
	Unread      int    `json:"unread"`
}

type graphProject struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Reach string `json:"reach"`
}

type messageGraph struct {
	Projects []graphProject       `json:"projects"`
	Sessions []graphSession       `json:"sessions"`
	Links    []store.MessageLink  `json:"links"`
	Blocks   []store.MessageBlock `json:"blocks"`
	Edges    []store.MessageEdge  `json:"edges"`
	Unread   int                  `json:"unread"`
	Since    int64                `json:"since"`
}

func (s *Server) handleMessageGraph(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	s.msgHousekeep(ctx)
	hours, _ := strconv.Atoi(r.URL.Query().Get("hours"))
	if hours <= 0 || hours > 24*14 {
		hours = 24
	}
	since := time.Now().Add(-time.Duration(hours) * time.Hour).Unix()
	projects, err := s.DB.ListProjects(ctx)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	sessions, err := s.DB.ListSessions(ctx)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	reach, _ := s.DB.MessageRules(ctx, store.RuleProjectReach)
	accept, _ := s.DB.MessageRules(ctx, store.RuleSessionAccept)
	g := messageGraph{Projects: []graphProject{}, Sessions: []graphSession{}, Since: since}
	for _, p := range projects {
		if p.ArchivedAt != nil {
			continue
		}
		rv := reach[p.ID]
		if rv != store.ReachClosed {
			rv = store.ReachProject
		}
		g.Projects = append(g.Projects, graphProject{ID: p.ID, Name: p.Name, Reach: rv})
	}
	for _, row := range sessions {
		if row.Exited {
			continue
		}
		av := accept[row.ID]
		if av != store.AcceptContext && av != store.AcceptClosed {
			av = store.AcceptInbox
		}
		n, _ := s.DB.CountUnread(ctx, store.PartySession, row.ID)
		g.Sessions = append(g.Sessions, graphSession{ID: row.ID, Title: row.Title, ProjectID: row.ProjectID,
			State: string(row.State), StateSource: string(row.StateSource), Accept: av, Unread: n})
	}
	if g.Links, err = s.DB.ListMessageLinks(ctx); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if g.Blocks, err = s.DB.ListMessageBlocks(ctx); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if g.Edges, err = s.DB.MessageEdges(ctx, since); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	g.Unread, _ = s.DB.CountUnread(ctx, store.PartyOwner, "")
	writeJSON(w, http.StatusOK, g)
}

// partyParam reads "owner" or a session id from the query.
func partyParam(v string) (kind, id string) {
	if v == "" || v == "owner" || v == "you" {
		return store.PartyOwner, ""
	}
	if rest, ok := strings.CutPrefix(v, "program:"); ok {
		return store.PartyProgram, rest
	}
	return store.PartySession, v
}

// handleListMessages is one party's conversation, or the one between two.
func (s *Server) handleListMessages(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	q := r.URL.Query()
	kind, pid := partyParam(q.Get("party"))
	f := store.MessageFilter{ToKind: kind, ToID: pid, Either: true, Newest: true, Limit: 200}
	if peer := q.Get("peer"); peer != "" {
		f.PeerKind, f.PeerID = partyParam(peer)
	}
	list, err := s.DB.ListMessages(ctx, f)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.messageViews(list, ownerParty()))
}

func (s *Server) handleOwnerSend(w http.ResponseWriter, r *http.Request) {
	req, ok := readSend(w, r)
	if !ok {
		return
	}
	from := s.ownerSender(r)
	m, err := s.send(r.Context(), from, req, s.clientIP(r))
	s.answerSend(w, from, m, err)
}

func (s *Server) handleOwnerRead(w http.ResponseWriter, r *http.Request) {
	var req struct {
		UpTo int64 `json:"upTo"`
	}
	if !decode(w, r, &req) {
		return
	}
	n, err := s.DB.MarkMessagesRead(r.Context(), store.PartyOwner, "", req.UpTo)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if n > 0 {
		s.messagesChanged()
	}
	writeJSON(w, http.StatusOK, map[string]int64{"read": n})
}

func (s *Server) handleOwnerReject(w http.ResponseWriter, r *http.Request) {
	s.reject(r.Context(), w, r, ownerParty())
}

// handleOwnerBlock blocks a sender for a session, or for the owner
// ("holder": "owner").
func (s *Server) handleOwnerBlock(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		Holder string `json:"holder"`
		Who    string `json:"who"`
		On     bool   `json:"on"`
	}
	if !decode(w, r, &req) {
		return
	}
	holder := strings.TrimSpace(req.Holder)
	if holder == "" || holder == "you" {
		holder = "owner"
	}
	if holder != "owner" {
		if _, err := s.DB.GetSession(ctx, holder); err != nil {
			s.writeStoreErr(w, err)
			return
		}
	}
	who, ok := blockKey(req.Who)
	if !ok || who == "s:"+holder {
		writeErr(w, http.StatusBadRequest, `"who" is a session id or "project:<id>"`)
		return
	}
	u, _ := currentUserFrom(r)
	if err := s.DB.SetMessageBlock(ctx, holder, who, u.Username, req.On); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.audit(ctx, "message.block", u.Username, s.clientIP(r), fmt.Sprintf("%s %s: %v", holder, who, req.On))
	s.messagesChanged()
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleMessageRule(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		Kind  string `json:"kind"`
		ID    string `json:"id"`
		Value string `json:"value"`
	}
	if !decode(w, r, &req) {
		return
	}
	var kind, value string
	switch req.Kind {
	case "project":
		if _, err := s.DB.GetProject(ctx, req.ID); err != nil {
			s.writeStoreErr(w, err)
			return
		}
		kind = store.RuleProjectReach
		switch req.Value {
		case store.ReachClosed:
			value = store.ReachClosed
		case store.ReachProject:
		default:
			writeErr(w, http.StatusBadRequest, "a project's reach is project or closed")
			return
		}
	case "session":
		if _, err := s.DB.GetSession(ctx, req.ID); err != nil {
			s.writeStoreErr(w, err)
			return
		}
		kind = store.RuleSessionAccept
		switch req.Value {
		case store.AcceptContext, store.AcceptClosed:
			value = req.Value
		case store.AcceptInbox:
		default:
			writeErr(w, http.StatusBadRequest, "a session accepts inbox, context or closed")
			return
		}
	default:
		writeErr(w, http.StatusBadRequest, `"kind" is project or session`)
		return
	}
	if err := s.DB.SetMessageRule(ctx, kind, req.ID, value); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	u, _ := currentUserFrom(r)
	s.audit(ctx, "message.rule", u.Username, s.clientIP(r), fmt.Sprintf("%s %s: %s", req.Kind, req.ID, req.Value))
	s.messagesChanged()
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleMessageLink(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		A  string `json:"a"`
		B  string `json:"b"`
		On bool   `json:"on"`
	}
	if !decode(w, r, &req) {
		return
	}
	if req.A == req.B {
		writeErr(w, http.StatusBadRequest, "a link is between two projects")
		return
	}
	for _, pid := range []string{req.A, req.B} {
		if _, err := s.DB.GetProject(ctx, pid); err != nil {
			s.writeStoreErr(w, err)
			return
		}
	}
	if err := s.DB.SetMessageLink(ctx, req.A, req.B, req.On); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	u, _ := currentUserFrom(r)
	s.audit(ctx, "message.link", u.Username, s.clientIP(r), fmt.Sprintf("%s %s: %v", req.A, req.B, req.On))
	s.messagesChanged()
	w.WriteHeader(http.StatusNoContent)
}

// ── the session's door ────────────────────────────────────────────────────

// meMessageRoutes are added to /api/me/v1 by registerMeRoutes, and pinned
// with the rest of that door by TestASessionTokenReachesOnlyTheseRoutes.
func (s *Server) registerMeMessageRoutes(r chi.Router) {
	with := r.With(s.requireSessionToken)
	with.Get("/me/v1/peers", s.handleMePeers)
	with.Get("/me/v1/msg", s.handleMeList)
	with.Post("/me/v1/msg", s.handleMeSend)
	with.Get("/me/v1/msg/wait", s.handleMeWait)
	with.Post("/me/v1/msg/read", s.handleMeRead)
	with.Post("/me/v1/msg/{msgID}/reject", s.handleMeReject)
	with.Put("/me/v1/msg/blocks/{who}", s.handleMeBlock)
	with.Delete("/me/v1/msg/blocks/{who}", s.handleMeBlock)
}

func (s *Server) meParty(r *http.Request) party {
	return s.sessionParty(r.Context(), meFrom(r))
}

// peerView is another session as an agent may know it. Restated, not
// store.Session: a peer is a title and a project, never a path or a command.
type peerView struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Project   string `json:"project"`
	ProjectID string `json:"projectId"`
	State     string `json:"state"`
	// Prompt: a context message would be typed into it (when it finishes a
	// turn), rather than left in its inbox.
	Prompt bool `json:"prompt"`
	// Refuses is why a message would be refused, for a peer in the same
	// project; peers in other projects are listed only when they can be
	// written to.
	Refuses string `json:"refuses,omitempty"`
	Blocked bool   `json:"blocked"`
}

func (s *Server) handleMePeers(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	me := s.meParty(r)
	sessions, err := s.DB.ListSessions(ctx)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	names := map[string]string{}
	if projects, err := s.DB.ListProjects(ctx); err == nil {
		for _, p := range projects {
			names[p.ID] = p.Name
		}
	}
	out := []peerView{}
	for _, row := range sessions {
		if row.ID == me.ID || row.Exited {
			continue
		}
		to := s.sessionParty(ctx, row)
		why, err := s.reach(ctx, me, to)
		if err != nil {
			s.writeStoreErr(w, err)
			return
		}
		// Isolation is visibility: a session in another project that cannot
		// be written to is not a name this agent learns.
		if why != "" && row.ProjectID != me.Project {
			continue
		}
		blocked, _ := s.DB.MessageBlocked(ctx, me.ID, "s:"+row.ID, "p:"+row.ProjectID)
		out = append(out, peerView{ID: row.ID, Title: collab.CleanLabel(row.Title), Project: names[row.ProjectID],
			ProjectID: row.ProjectID, State: string(row.State), Prompt: s.sessionAccept(ctx, row.ID) == store.AcceptContext,
			Refuses: why, Blocked: blocked})
	}
	youWhy, err := s.reach(ctx, me, ownerParty())
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"me":     map[string]string{"id": me.ID, "project": names[me.Project], "projectId": me.Project, "accept": s.sessionAccept(ctx, me.ID)},
		"you":    map[string]string{"refuses": youWhy},
		"peers":  out,
		"closed": s.projectReach(ctx, me.Project) == store.ReachClosed,
	})
}

// handleMeList is the inbox (box=in, the default), what this session sent
// (box=out) or both.
func (s *Server) handleMeList(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	me := s.meParty(r)
	s.msgHousekeep(ctx)
	q := r.URL.Query()
	after, _ := strconv.ParseInt(q.Get("after"), 10, 64)
	limit, _ := strconv.Atoi(q.Get("limit"))
	f := store.MessageFilter{After: after, Limit: limit, Newest: after == 0}
	switch q.Get("box") {
	case "out":
		f.FromKind, f.FromID = me.Kind, me.ID
	case "all":
		f.ToKind, f.ToID, f.Either = me.Kind, me.ID, true
	default:
		f.ToKind, f.ToID, f.Received, f.Unread = me.Kind, me.ID, true, q.Get("unread") == "1"
	}
	list, err := s.DB.ListMessages(ctx, f)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if f.Either {
		// Both directions, but not what was refused on the way in: the
		// sender knows; the recipient was never handed it.
		kept := list[:0]
		for _, m := range list {
			if m.ToID == me.ID && m.ToKind == me.Kind && (m.Status == store.MsgRefused || m.Status == store.MsgQueued) {
				continue
			}
			kept = append(kept, m)
		}
		list = kept
	}
	writeJSON(w, http.StatusOK, s.messageViews(list, me))
}

func (s *Server) handleMeSend(w http.ResponseWriter, r *http.Request) {
	req, ok := readSend(w, r)
	if !ok {
		return
	}
	from := s.meParty(r)
	m, err := s.send(r.Context(), from, req, s.clientIP(r))
	s.answerSend(w, from, m, err)
}

func (s *Server) handleMeWait(w http.ResponseWriter, r *http.Request) {
	s.waitFor(w, r, s.meParty(r))
}

func (s *Server) handleMeRead(w http.ResponseWriter, r *http.Request) {
	var req struct {
		UpTo int64 `json:"upTo"`
	}
	if !decode(w, r, &req) {
		return
	}
	me := s.meParty(r)
	n, err := s.DB.MarkMessagesRead(r.Context(), me.Kind, me.ID, req.UpTo)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if n > 0 {
		s.messagesChanged()
	}
	writeJSON(w, http.StatusOK, map[string]int64{"read": n})
}

func (s *Server) handleMeReject(w http.ResponseWriter, r *http.Request) {
	s.reject(r.Context(), w, r, s.meParty(r))
}

// handleMeBlock is a session refusing a sender (PUT) or taking that back
// (DELETE). A session may block for itself and nobody else; it may not open
// itself to prompt input, which is the owner's to decide.
func (s *Server) handleMeBlock(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	me := s.meParty(r)
	who, ok := blockKey(chi.URLParam(r, "who"))
	if !ok || who == "s:"+me.ID {
		writeErr(w, http.StatusBadRequest, "block a session id or project:<id>")
		return
	}
	on := r.Method == http.MethodPut
	if err := s.DB.SetMessageBlock(ctx, me.ID, who, me.key(), on); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.audit(ctx, "message.block", me.key(), s.clientIP(r), fmt.Sprintf("%s %s: %v", me.ID, who, on))
	s.messagesChanged()
	w.WriteHeader(http.StatusNoContent)
}
