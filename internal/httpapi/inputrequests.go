package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/jiangmuran/vibepanel/internal/chat"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/jiangmuran/vibepanel/internal/collab"
	"github.com/jiangmuran/vibepanel/internal/id"
	"github.com/jiangmuran/vibepanel/internal/store"
	"github.com/jiangmuran/vibepanel/internal/ws"
)

// Input requests: an agent asking to type into another session's terminal,
// and the owner answering on the panel (docs/messages.md, "Typing into
// another session").
//
// A message is framed and quoted, and lands in a prompt only where its
// recipient's owner allowed that. Some things a message cannot do: answer a
// permission menu with "1", press Enter on a half-typed line, drive a REPL.
// Those are keystrokes, and keystrokes into a pane are the owner's
// (`vibepanel session send`). Measured: Codex, asked to ask another session
// a question, reached for `session send` first, and from a shell that is a
// session that command ran with the owner's own token. So from inside a
// session it asks instead, and what it typed is the owner's decision, made
// with the exact text in front of them.
//
// Three things make the answer the owner's and not the agent's:
//
//   - Answering takes a signed-in browser's cookie (currentUserBySessionOnly),
//     never a token. An agent runs as the owner's Unix user and can mint
//     itself the owner's CLI token from the data directory; with a token
//     accepted here, the agent that asked could also say yes.
//   - The panel types, at the moment of the yes, the text the card showed:
//     the request is the text, and nothing the agent sends later changes it.
//   - A "yes for this pair" lasts thirty minutes and is one pair, one
//     direction, and listed with a way to take it back.
//
// Nothing here is in the database. A request is minutes old at most and
// means nothing after a restart; the audit log has every one and its answer.

// Variables so a test can shorten them.
var (
	inputWait     = 10 * time.Minute // a request nobody answered
	inputGrantFor = 30 * time.Minute // "allow this pair"
)

const (
	inputMaxText = 8000 // runes; a card has to show all of it
	inputPending = 3    // per asking session
	inputPerHour = 30   // per asking session
)

// Input request states. pending is the only one that changes.
const (
	inputAsked   = "pending"
	inputTyped   = "done"
	inputDenied  = "denied"
	inputExpired = "expired"
	inputFailed  = "failed"
)

type inputRequest struct {
	ID          string `json:"id"`
	From        string `json:"from"`
	FromTitle   string `json:"fromTitle"`
	FromProject string `json:"fromProject"`
	To          string `json:"to"`
	ToTitle     string `json:"toTitle"`
	ToProject   string `json:"toProject"`
	Text        string `json:"text"`
	Enter       bool   `json:"enter"`
	CreatedAt   int64  `json:"createdAt"`
	ExpiresAt   int64  `json:"expiresAt"`
	Status      string `json:"status"`
	// Why: what failed, for failed; who answered is in the audit log.
	Why string `json:"why,omitempty"`

	settled chan struct{}
	// claimed: a yes is being typed. Two pages pressing allow at once is one
	// typing, and a request being typed does not run out halfway.
	claimed bool
}

type inputGrant struct {
	From      string `json:"from"`
	FromTitle string `json:"fromTitle"`
	To        string `json:"to"`
	ToTitle   string `json:"toTitle"`
	Until     int64  `json:"until"`
}

type inputState struct {
	mu     sync.Mutex
	byID   map[string]*inputRequest
	grants map[[2]string]inputGrant
	asked  map[string][]time.Time
}

func (st *inputState) init() {
	if st.byID == nil {
		st.byID = map[string]*inputRequest{}
		st.grants = map[[2]string]inputGrant{}
		st.asked = map[string][]time.Time{}
	}
}

// sweep settles what has run out, and forgets what has been settled for
// long enough that its asker has had its answer. Called with mu held.
func (st *inputState) sweep(now time.Time) (expired []*inputRequest) {
	for k, g := range st.grants {
		if now.Unix() >= g.Until {
			delete(st.grants, k)
		}
	}
	for id, q := range st.byID {
		if q.Status == inputAsked && !q.claimed && now.Unix() >= q.ExpiresAt {
			q.Status = inputExpired
			close(q.settled)
			expired = append(expired, q)
		}
		if q.Status != inputAsked && now.Unix() >= q.ExpiresAt+int64(inputWait/time.Second) {
			delete(st.byID, id)
		}
	}
	return expired
}

func (s *Server) inputsChanged(id, status string) {
	if s.Hub == nil {
		return
	}
	payload, err := json.Marshal(map[string]string{"t": ws.MsgInputRequest, "id": id, "status": status})
	if err != nil {
		return
	}
	// The owner's hub only: the text is not on the event, and a page that
	// wants it asks the cookie-only route.
	s.Hub.BroadcastEvent(payload)
}

func (s *Server) sweepInputs(ctx context.Context) {
	st := &s.inputs
	st.mu.Lock()
	st.init()
	expired := st.sweep(time.Now())
	st.mu.Unlock()
	for _, q := range expired {
		s.audit(ctx, "input_request.expired", "", "", fmt.Sprintf("%s into %s", q.From, q.To))
		s.inputsChanged(q.ID, q.Status)
	}
}

// ── the session's side ───────────────────────────────────────────────────

func (s *Server) registerMeInputRoutes(r chi.Router) {
	with := r.With(s.requireSessionToken)
	with.Post("/me/v1/input", s.handleMeInputAsk)
	with.Get("/me/v1/input/{reqID}", s.handleMeInputGet)
}

func (s *Server) handleMeInputAsk(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	me := meFrom(r)
	var req struct {
		To    string `json:"to"`
		Text  string `json:"text"`
		Enter bool   `json:"enter"`
	}
	if !decode(w, r, &req) {
		return
	}
	to, err := s.inputTarget(ctx, req.To)
	if err != nil {
		writeErr(w, http.StatusNotFound, err.Error())
		return
	}
	if to.ID == me.ID {
		writeErr(w, http.StatusBadRequest, "a session does not ask to type into itself")
		return
	}
	if to.Exited {
		writeErr(w, http.StatusConflict, "that session has ended")
		return
	}
	text := req.Text
	if text != "" {
		clean, ok := collab.CleanTextUpTo(text, inputMaxText)
		if !ok {
			writeErr(w, http.StatusBadRequest, fmt.Sprintf("text is up to %d characters: no control characters but newline and tab; a key is --enter", inputMaxText))
			return
		}
		text = clean
	}
	if text == "" && !req.Enter {
		writeErr(w, http.StatusBadRequest, "nothing to type: give text, --enter, or both")
		return
	}
	now := time.Now()
	q := &inputRequest{
		ID: id.New(), From: me.ID, FromTitle: collab.CleanLabel(me.Title), To: to.ID, ToTitle: collab.CleanLabel(to.Title),
		FromProject: s.projectLabel(ctx, me.ProjectID), ToProject: s.projectLabel(ctx, to.ProjectID),
		Text: text, Enter: req.Enter, CreatedAt: now.Unix(), ExpiresAt: now.Add(inputWait).Unix(),
		Status: inputAsked, settled: make(chan struct{}),
	}

	st := &s.inputs
	st.mu.Lock()
	st.init()
	expired := st.sweep(now)
	pending := 0
	for _, o := range st.byID {
		if o.From == me.ID && o.Status == inputAsked {
			pending++
		}
	}
	recent := st.asked[me.ID][:0]
	for _, t := range st.asked[me.ID] {
		if now.Sub(t) < time.Hour {
			recent = append(recent, t)
		}
	}
	st.asked[me.ID] = recent
	_, granted := st.grants[[2]string{me.ID, to.ID}]
	switch {
	case pending >= inputPending:
		st.mu.Unlock()
		writeErr(w, http.StatusTooManyRequests, fmt.Sprintf("%d requests are already waiting for the owner; wait for an answer", pending))
		return
	case len(recent) >= inputPerHour:
		st.mu.Unlock()
		writeErr(w, http.StatusTooManyRequests, fmt.Sprintf("%d requests in the last hour; say what you need with vibepanel me msg send you instead", len(recent)))
		return
	}
	st.asked[me.ID] = append(st.asked[me.ID], now)
	q.claimed = granted
	st.byID[q.ID] = q
	st.mu.Unlock()
	for _, e := range expired {
		s.inputsChanged(e.ID, e.Status)
	}

	s.audit(ctx, "input_request.asked", "s:"+me.ID, s.clientIP(r), fmt.Sprintf("%s into %s: %d bytes", me.ID, to.ID, len(text)))
	if granted {
		// The owner said yes to this pair a moment ago, with a deadline.
		s.typeRequest(ctx, q, "a standing yes")
	} else {
		s.inputsChanged(q.ID, q.Status)
		s.pushInputRequest(q)
	}
	writeJSON(w, http.StatusCreated, s.inputView(q))
}

// handleMeInputGet is the asker's answer, waited for up to ?wait= seconds.
func (s *Server) handleMeInputGet(w http.ResponseWriter, r *http.Request) {
	me := meFrom(r)
	st := &s.inputs
	st.mu.Lock()
	st.init()
	q, ok := st.byID[chi.URLParam(r, "reqID")]
	st.mu.Unlock()
	// Somebody else's request is not a thing this session can know exists.
	if !ok || q.From != me.ID {
		writeErr(w, http.StatusNotFound, "no such request (an answered one is kept for ten minutes)")
		return
	}
	wait, _ := strconv.Atoi(r.URL.Query().Get("wait"))
	if wait > 0 {
		if wait > 30 {
			wait = 30
		}
		left := time.Until(time.Unix(q.ExpiresAt, 0))
		d := time.Duration(wait) * time.Second
		if left < d {
			d = left + 50*time.Millisecond
		}
		timer := time.NewTimer(max(d, 0))
		select {
		case <-q.settled:
		case <-timer.C:
			s.sweepInputs(r.Context())
		case <-r.Context().Done():
		}
		timer.Stop()
	}
	writeJSON(w, http.StatusOK, s.inputView(q))
}

func (s *Server) inputTarget(ctx context.Context, to string) (store.Session, error) {
	to = strings.TrimSpace(to)
	if row, err := s.DB.GetSession(ctx, to); err == nil {
		return row, nil
	}
	// A title, if exactly one live session has it: what an agent read off
	// a screen or was told. Two is a question for the agent, not a guess.
	rows, err := s.DB.ListSessions(ctx)
	if err != nil {
		return store.Session{}, err
	}
	var hit []store.Session
	for _, row := range rows {
		if !row.Exited && row.Title == to {
			hit = append(hit, row)
		}
	}
	if len(hit) == 1 {
		return hit[0], nil
	}
	if len(hit) > 1 {
		return store.Session{}, fmt.Errorf("%d sessions are titled %q; give its id", len(hit), to)
	}
	return store.Session{}, fmt.Errorf("no session %q", to)
}

func (s *Server) projectLabel(ctx context.Context, projectID string) string {
	if p, err := s.DB.GetProject(ctx, projectID); err == nil {
		return collab.CleanLabel(p.Name)
	}
	return ""
}

// inputView copies a request out from under the lock.
func (s *Server) inputView(q *inputRequest) inputRequest {
	s.inputs.mu.Lock()
	defer s.inputs.mu.Unlock()
	v := *q
	v.settled = nil
	return v
}

// typeRequest types an allowed request into its pane and settles it. The
// text is the request's: what the card showed is what is typed.
func (s *Server) typeRequest(ctx context.Context, q *inputRequest, by string) {
	status, why := inputTyped, ""
	row, err := s.DB.GetSession(ctx, q.To)
	switch {
	case err != nil:
		status, why = inputFailed, "the session is gone"
	case row.Exited:
		status, why = inputFailed, "the session has ended"
	case s.Tmux == nil:
		status, why = inputFailed, "no terminal here"
	default:
		if q.Text != "" {
			if err := s.Tmux.Paste(ctx, row.TmuxName, q.Text); err != nil {
				status, why = inputFailed, "the pane did not take the text"
			}
			s.msgNoteKey(row.ID)
		}
		if status == inputTyped && q.Enter {
			if err := s.Tmux.Keys(ctx, row.TmuxName, "Enter"); err != nil {
				status, why = inputFailed, "the pane did not take Enter"
			}
		}
	}
	s.inputs.mu.Lock()
	if q.Status == inputAsked {
		q.Status, q.Why = status, why
		close(q.settled)
	}
	s.inputs.mu.Unlock()
	if status == inputTyped {
		s.audit(ctx, "session.input", "", "", fmt.Sprintf("%d bytes into %s, asked by session %s, allowed by %s", len(q.Text), q.To, q.From, by))
	}
	s.inputsChanged(q.ID, status)
}

// ── the owner's side ─────────────────────────────────────────────────────

func (s *Server) registerInputRoutes(r chi.Router) {
	r.Get("/input-requests", s.handleInputList)
	r.Post("/input-requests/{reqID}", s.handleInputAnswer)
	r.Post("/input-grants/revoke", s.handleInputRevoke)
}

// inputOwner is the signed-in browser, or a refusal already written.
func (s *Server) inputOwner(w http.ResponseWriter, r *http.Request) (store.User, bool) {
	u, ok, err := s.currentUserBySessionOnly(r)
	if err != nil {
		s.writeStoreErr(w, err)
		return store.User{}, false
	}
	if !ok {
		writeErr(w, http.StatusForbidden, "requests to type into a session are answered from a signed-in browser, not with a token")
		return store.User{}, false
	}
	return u, true
}

type inputList struct {
	Pending []inputRequest `json:"pending"`
	Grants  []inputGrant   `json:"grants"`
}

func (s *Server) handleInputList(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.inputOwner(w, r); !ok {
		return
	}
	s.sweepInputs(r.Context())
	st := &s.inputs
	st.mu.Lock()
	out := inputList{Pending: []inputRequest{}, Grants: []inputGrant{}}
	for _, q := range st.byID {
		if q.Status == inputAsked {
			v := *q
			v.settled = nil
			out.Pending = append(out.Pending, v)
		}
	}
	for _, g := range st.grants {
		out.Grants = append(out.Grants, g)
	}
	st.mu.Unlock()
	sort.Slice(out.Pending, func(i, j int) bool { return out.Pending[i].CreatedAt < out.Pending[j].CreatedAt })
	sort.Slice(out.Grants, func(i, j int) bool { return out.Grants[i].Until < out.Grants[j].Until })
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleInputAnswer(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	u, ok := s.inputOwner(w, r)
	if !ok {
		return
	}
	var req struct {
		Answer string `json:"answer"`
	}
	if !decode(w, r, &req) {
		return
	}
	v, code, msg := s.answerInput(ctx, chi.URLParam(r, "reqID"), req.Answer, u.Username, s.clientIP(r))
	switch {
	case code == http.StatusConflict:
		writeJSON(w, code, v)
	case code != http.StatusOK:
		writeErr(w, code, msg)
	default:
		writeJSON(w, code, v)
	}
}

// answerInput is the owner's answer to a request, from a browser or a chat
// contact (StartChat's AnswerTyping): the one place a request is allowed,
// refused, or found already answered. by is who, for the audit log.
func (s *Server) answerInput(ctx context.Context, reqID, answer, by, ip string) (inputRequest, int, string) {
	switch answer {
	case "allow", "allow-pair", "deny":
	default:
		return inputRequest{}, http.StatusBadRequest, "answer is allow, allow-pair or deny"
	}
	s.sweepInputs(ctx)
	st := &s.inputs
	st.mu.Lock()
	st.init()
	q, found := st.byID[reqID]
	if !found {
		st.mu.Unlock()
		return inputRequest{}, http.StatusNotFound, "no such request"
	}
	if q.Status != inputAsked || q.claimed {
		// Answered on another page, or run out: the card says which.
		v := *q
		v.settled = nil
		st.mu.Unlock()
		return v, http.StatusConflict, ""
	}
	if answer == "deny" {
		q.Status = inputDenied
		close(q.settled)
	} else {
		q.claimed = true
	}
	if answer == "allow-pair" {
		st.grants[[2]string{q.From, q.To}] = inputGrant{From: q.From, FromTitle: q.FromTitle, To: q.To, ToTitle: q.ToTitle,
			Until: time.Now().Add(inputGrantFor).Unix()}
	}
	st.mu.Unlock()

	pair := fmt.Sprintf("%s into %s", q.From, q.To)
	switch answer {
	case "allow":
		s.audit(ctx, "input_request.allowed", by, ip, pair)
	case "allow-pair":
		s.audit(ctx, "input_request.allowed_pair", by, ip, pair)
	case "deny":
		s.audit(ctx, "input_request.denied", by, ip, pair)
	}
	if answer == "deny" {
		s.inputsChanged(q.ID, inputDenied)
	} else {
		s.typeRequest(ctx, q, by)
	}
	return s.inputView(q), http.StatusOK, ""
}

func (s *Server) handleInputRevoke(w http.ResponseWriter, r *http.Request) {
	u, ok := s.inputOwner(w, r)
	if !ok {
		return
	}
	var req struct {
		From string `json:"from"`
		To   string `json:"to"`
	}
	if !decode(w, r, &req) {
		return
	}
	st := &s.inputs
	st.mu.Lock()
	st.init()
	delete(st.grants, [2]string{req.From, req.To})
	st.mu.Unlock()
	s.audit(r.Context(), "input_request.revoked", u.Username, s.clientIP(r), fmt.Sprintf("%s into %s", req.From, req.To))
	s.inputsChanged("", "")
	w.WriteHeader(http.StatusNoContent)
}

// pushInputRequest puts a request on the owner's phone as well, through the
// chat bridge, when one runs: a request nobody sees runs out in ten minutes,
// and the person most likely not to be looking at a page is the one with a
// phone. Off the request's goroutine, since an IM can take seconds.
func (s *Server) pushInputRequest(q *inputRequest) {
	if s.Chat == nil {
		return
	}
	v := s.inputView(q)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		s.Chat.AskToType(ctx, chat.TypingRequest{
			ID: v.ID, From: v.From, FromTitle: v.FromTitle, FromProject: v.FromProject,
			To: v.To, ToTitle: v.ToTitle, ToProject: v.ToProject, Text: v.Text, Enter: v.Enter, ExpiresAt: v.ExpiresAt,
		})
	}()
}

// chatAnswerTyping is the bridge's way to answer: a paired contact is the
// owner on another screen, as the chat bridge already treats them when it
// types a reply into a session.
func (s *Server) chatAnswerTyping(ctx context.Context, reqID, answer, by string) (string, error) {
	v, code, msg := s.answerInput(ctx, reqID, answer, by, "")
	switch code {
	case http.StatusOK:
		return v.Status, nil
	case http.StatusConflict:
		return v.Status, chat.ErrTypingAnswered
	case http.StatusNotFound:
		return "", chat.ErrTypingGone
	}
	return "", errors.New(msg)
}
