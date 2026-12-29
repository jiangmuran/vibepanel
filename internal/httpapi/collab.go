package httpapi

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"path"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"

	"github.com/jiangmuran/vibepanel/internal/auth"
	"github.com/jiangmuran/vibepanel/internal/chat"
	"github.com/jiangmuran/vibepanel/internal/collab"
	"github.com/jiangmuran/vibepanel/internal/session"
	"github.com/jiangmuran/vibepanel/internal/store"
	"github.com/jiangmuran/vibepanel/internal/ws"
)

// Sharing a session with a person: docs/collab.md.
//
// Two surfaces, kept apart the way red line 8 keeps share links apart.
//
// The owner's routes are ordinary routes under the session cookie: making an
// invite, listing who has a seat, changing a level, taking a seat back,
// deciding a proposal. Nothing a guest holds reaches them.
//
// The seat routes are under /api/c/v1, outside RequireAuth, resolved against
// collab_seats and nothing else. Two of them need no seat -- looking an
// invite up and claiming it -- and take the invite in the body; the rest are
// under /api/c/v1/{seat}/ and take the seat's cookie, which is scoped to that
// path so a browser holding two seats sends each only to its own routes. The
// {seat} in the path names which seat is meant; it is not the credential,
// and a cookie for one seat presented under another's id is refused.
//
// Which of those routes a seat may use is collab.Can, applied by middleware
// per route. A handler does not read the level to decide what it may do.

// seatCookie is the seat's cookie name. Its own, so nothing that reads the
// session cookie can mistake one for the other.
const seatCookie = "vibepanel_seat"

// seatRoot is the path every seat route sits under, and the cookie's path is
// this plus the seat's id.
const seatRoot = "/api/c/v1/"

// Caps on how much sharing one panel holds. A panel has one owner, so these
// are per panel: enough for a team, not enough for a link farm.
const (
	maxLiveSeats       = 50
	maxSeatsPerSession = 20
	// maxPendingPerSeat is how many proposals one guest may have waiting. A
	// sixth while five are unanswered is not a suggestion, it is a queue the
	// owner did not ask for.
	maxPendingPerSeat = 5
	// maxCodeFailures is how many wrong codes burn an invite.
	maxCodeFailures = 5
)

type seatKey struct{}

type seatCtx struct {
	seat       store.CollabSeat
	cookieHash []byte
}

func seatFrom(r *http.Request) seatCtx {
	v, _ := r.Context().Value(seatKey{}).(seatCtx)
	return v
}

func (s *Server) registerCollabSeatRoutes(r chi.Router) {
	r.Route("/c/v1", func(r chi.Router) {
		r.Use(noStore)
		r.Post("/invite", s.handleCollabInvite)
		r.Post("/claim", s.handleCollabClaim)
		r.Route("/{seat}", func(r chi.Router) {
			r.Use(s.requireSeat)
			r.With(s.seatCan(collab.CapWatch)).Get("/", s.handleSeatHello)
			r.With(s.seatCan(collab.CapWatch)).Get("/screen", s.handleSeatScreen)
			r.With(s.seatCan(collab.CapKeys)).Post("/keys", s.handleSeatKeys)
			r.With(s.seatCan(collab.CapPropose)).Post("/proposals", s.handleSeatPropose)
			r.With(s.seatCan(collab.CapSend)).Post("/send", s.handleSeatSend)
		})
	})
}

func (s *Server) registerCollabOwnerRoutes(r chi.Router) {
	r.Get("/collab", s.handleCollabList)
	r.Delete("/collab", s.handleCollabRevokeAll)
	r.Post("/sessions/{id}/collab", s.handleCollabCreate)
	r.Patch("/collab/seats/{seat}", s.handleCollabPatchSeat)
	r.Delete("/collab/seats/{seat}", s.handleCollabRevoke)
	r.Post("/collab/seats/{seat}/takeover", s.handleCollabTakeover)
	r.Post("/collab/proposals/{proposal}/approve", s.handleCollabApprove)
	r.Post("/collab/proposals/{proposal}/reject", s.handleCollabReject)
}

// noStore keeps every answer on this surface out of caches: a seat's status
// names a session and whether its owner is here.
func noStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

// requireSeat resolves the cookie to a live seat and checks it is the one the
// path names. Every refusal is the same 401: "no cookie", "wrong seat",
// "revoked" and "expired" are one answer to whoever is asking.
func (s *Server) requireSeat(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		// The same two refusals the owner's routes make ahead of anything
		// else: an address outside --allow-from, and a write from another
		// origin. SameSite=Strict does not separate ports, and a seat cookie
		// rides along to a page on another port of this host like any other.
		if s.refuseBlockedWrite(ctx, w, r) {
			return
		}
		c, err := r.Cookie(seatCookie)
		if err != nil || c.Value == "" {
			writeErrCode(w, http.StatusUnauthorized, "gone", "this seat is not open in this browser")
			return
		}
		hash := auth.HashToken(c.Value)
		now := time.Now()
		seat, err := s.DB.CollabSeatByCookie(ctx, hash, now.Unix())
		if err != nil || seat.ID != chi.URLParam(r, "seat") {
			if err != nil && !errors.Is(err, store.ErrNotFound) {
				s.writeStoreErr(w, err)
				return
			}
			writeErrCode(w, http.StatusUnauthorized, "gone", "this seat is not open in this browser")
			return
		}
		if s.touchCooldowns().Allow("collab-seat", seat.ID, now) {
			if err := s.DB.TouchCollabSeat(ctx, seat.ID, now.Unix()); err != nil {
				s.Log.Debug("touch collab seat", "err", err)
			}
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(ctx, seatKey{}, seatCtx{seat: seat, cookieHash: hash})))
	})
}

// seatCan is the capability table applied to one route.
func (s *Server) seatCan(c collab.Cap) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !collab.Can(collab.Level(seatFrom(r).seat.Level), c) {
				writeErrCode(w, http.StatusForbidden, "level", "this seat cannot do that")
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// ─── before a seat: the invite ─────────────────────────────────────────────

// inviteRequest carries the invite token in the body, never the path. The
// invite link puts it in the URL's fragment, which a browser does not send,
// so it reaches neither an access log nor a Referer.
type inviteRequest struct {
	Invite string `json:"invite"`
	Code   string `json:"code"`
}

// knock is the throttle both doors share: a wrong invite or a wrong code is
// a failure against the address, and an address that keeps failing waits.
func (s *Server) knock(w http.ResponseWriter, r *http.Request) (string, bool) {
	ip := s.clientIP(r)
	if s.refuseBlockedWrite(r.Context(), w, r) {
		return ip, false
	}
	if wait, blocked := s.collab.throttle().Delay(ip, time.Now()); blocked {
		w.Header().Set("Retry-After", fmt.Sprint(int(wait.Seconds())+1))
		writeErrCode(w, http.StatusTooManyRequests, "slow", "too many tries; wait a moment")
		return ip, false
	}
	return ip, true
}

func (s *Server) inviteFrom(w http.ResponseWriter, r *http.Request, ip string, req inviteRequest) (store.CollabSeat, bool) {
	if req.Invite == "" || len(req.Invite) > 128 {
		s.collab.throttle().Fail(ip, time.Now())
		writeErrCode(w, http.StatusGone, "gone", "this invitation does not work any more")
		return store.CollabSeat{}, false
	}
	seat, err := s.DB.CollabInviteByHash(r.Context(), auth.HashToken(req.Invite), time.Now().Unix())
	if errors.Is(err, store.ErrNotFound) {
		s.collab.throttle().Fail(ip, time.Now())
		writeErrCode(w, http.StatusGone, "gone", "this invitation does not work any more")
		return store.CollabSeat{}, false
	}
	if err != nil {
		s.writeStoreErr(w, err)
		return store.CollabSeat{}, false
	}
	return seat, true
}

// handleCollabInvite says what an invite is for, before it is claimed: the
// session's name, the level, whether a code is needed. Nothing the claim
// would not also give, and nothing about the owner.
func (s *Server) handleCollabInvite(w http.ResponseWriter, r *http.Request) {
	ip, ok := s.knock(w, r)
	if !ok {
		return
	}
	var req inviteRequest
	if !decode(w, r, &req) {
		return
	}
	seat, ok := s.inviteFrom(w, r, ip, req)
	if !ok {
		return
	}
	sess, err := s.DB.GetSession(r.Context(), seat.SessionID)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"session":   guestTitle(sess),
		"level":     seat.Level,
		"hasCode":   seat.HasCode,
		"expiresAt": seat.ExpiresAt,
	})
}

// handleCollabClaim turns the invite into a seat on this browser.
func (s *Server) handleCollabClaim(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	ip, ok := s.knock(w, r)
	if !ok {
		return
	}
	var req inviteRequest
	if !decode(w, r, &req) {
		return
	}
	seat, ok := s.inviteFrom(w, r, ip, req)
	if !ok {
		return
	}
	if seat.HasCode {
		// The try is spent before the code is checked, so a burst of
		// parallel guesses gets maxCodeFailures of them and no more.
		try, err := s.DB.SpendCollabCodeTry(ctx, seat.ID, maxCodeFailures)
		if errors.Is(err, store.ErrNotFound) {
			writeErrCode(w, http.StatusGone, "gone", "this invitation does not work any more")
			return
		}
		if err != nil {
			s.writeStoreErr(w, err)
			return
		}
		good, verr := auth.VerifyPassword(strings.TrimSpace(req.Code), seat.CodeHash())
		if verr != nil || !good {
			s.collab.throttle().Fail(ip, time.Now())
			burned := try >= maxCodeFailures
			if burned {
				if err := s.DB.BurnCollabInvite(ctx, seat.ID); err != nil {
					s.writeStoreErr(w, err)
					return
				}
			}
			s.auditFromOutside(ctx, "collab.claim_failed", "", ip, fmt.Sprintf("seat=%s wrong code try=%d burned=%v", seat.ID, try, burned))
			if burned {
				s.collabChanged(seat.SessionID, collabKindChanged, "", "")
				writeErrCode(w, http.StatusGone, "gone", "this invitation does not work any more")
				return
			}
			writeErrCode(w, http.StatusForbidden, "code", "that code is not right")
			return
		}
	}
	token, err := auth.NewToken()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "could not make a seat")
		return
	}
	device := collab.Device(r.UserAgent())
	if err := s.DB.ClaimCollabSeat(ctx, seat.ID, auth.HashToken(req.Invite), auth.HashToken(token), device, time.Now().Unix()); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			// Somebody else claimed it a moment ago.
			writeErrCode(w, http.StatusGone, "gone", "this invitation does not work any more")
			return
		}
		s.writeStoreErr(w, err)
		return
	}
	s.collab.throttle().Succeed(ip)
	http.SetCookie(w, &http.Cookie{
		Name:  seatCookie,
		Value: token,
		// Its own routes and nothing else. Not "/": the cookie would then
		// ride along to every panel route, where it is an unknown string --
		// harmless, and one more thing a reader of the request log has to
		// know is harmless.
		Path:     seatRoot + seat.ID,
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		Secure:   s.cookieSecureFor(r),
		Expires:  time.Unix(seat.ExpiresAt, 0),
		MaxAge:   int(time.Until(time.Unix(seat.ExpiresAt, 0)).Seconds()),
	})
	s.audit(ctx, "collab.claimed", "", ip, fmt.Sprintf("seat=%s session=%s level=%s device=%s", seat.ID, seat.SessionID, seat.Level, device))
	s.collabChanged(seat.SessionID, collabKindJoined, seat.Label, "")
	writeJSON(w, http.StatusOK, map[string]any{"seat": seat.ID})
}

// ─── a seat ────────────────────────────────────────────────────────────────

// guestTitle is what a guest is told the session is called: its title, or
// its command's name. Never the directory or the command line.
func guestTitle(sess store.Session) string {
	if t := strings.TrimSpace(sess.Title); t != "" {
		return t
	}
	return path.Base(sess.Command)
}

// seatStatus is everything the guest page draws besides the screen. Sent as
// the answer to hello and again over the screen socket whenever it changes.
type seatStatus struct {
	T          string          `json:"t"`
	Seat       string          `json:"seat"`
	Level      string          `json:"level"`
	Session    string          `json:"session"`
	State      string          `json:"state"`
	Exited     bool            `json:"exited"`
	OwnerHere  bool            `json:"ownerHere"`
	OnlyOnline bool            `json:"onlyOnline"`
	ExpiresAt  int64           `json:"expiresAt"`
	Proposals  []guestProposal `json:"proposals"`
	// Echo is the agent the pane runs, when it is one the page draws a
	// guest's typing ahead for (web/src/components/localEcho.ts), and only
	// to a seat that types. Without it every key a guest typed waited a
	// round trip to appear -- the owner's terminal has drawn ahead since
	// 「打字太卡了」, and a guest across an ocean was back to 300 ms a key.
	Echo string `json:"echo,omitempty"`
}

// echoAgentOf is echoAgent in web/src/components/localEcho.ts, which the
// owner's terminal uses for the same decision; TestEchoAgentMatchesTheClient
// holds the two to the same cases. The name of a program is all it says:
// never the argv, the profile or the path.
func echoAgentOf(sess store.Session) string {
	agents := []string{"claude", "codex", "opencode", "agy", "omp"}
	for _, a := range agents {
		if sess.LaunchProfileID == "builtin:"+a {
			return a
		}
	}
	if len(sess.LaunchCommand) > 0 {
		argv0 := sess.LaunchCommand[0]
		if i := strings.LastIndexByte(argv0, '/'); i >= 0 {
			argv0 = argv0[i+1:]
		}
		if slices.Contains(agents, argv0) {
			return argv0
		}
	}
	if sess.Command == "claude" || claudeVersionCommand.MatchString(sess.Command) {
		return "claude"
	}
	if slices.Contains(agents[1:], sess.Command) {
		return sess.Command
	}
	return ""
}

// claudeVersionCommand is how tmux names Claude Code's native install: the
// binary is named after its version.
var claudeVersionCommand = regexp.MustCompile(`^\d+\.\d+\.\d+$`)

// ownerHere is whether the owner has the panel open anywhere: a /ws socket
// is a signed-in page.
func (s *Server) ownerHere() bool {
	return s.Hub != nil && s.Hub.Connections() > 0
}

func (s *Server) seatStatus(ctx context.Context, seat store.CollabSeat) (seatStatus, error) {
	sess, err := s.DB.GetSession(ctx, seat.SessionID)
	if err != nil {
		return seatStatus{}, err
	}
	st := seatStatus{
		T: "status", Seat: seat.ID, Level: seat.Level,
		Session: guestTitle(sess), State: string(sess.State), Exited: sess.Exited,
		OwnerHere: s.ownerHere(), OnlyOnline: seat.OnlyOnline, ExpiresAt: seat.ExpiresAt,
		Proposals: []guestProposal{},
	}
	if collab.Can(collab.Level(seat.Level), collab.CapType) {
		st.Echo = echoAgentOf(sess)
	}
	if collab.Can(collab.Level(seat.Level), collab.CapPropose) {
		props, err := s.DB.SeatProposals(ctx, seat.ID, 3, time.Now().Unix())
		if err != nil {
			return seatStatus{}, err
		}
		for _, p := range props {
			st.Proposals = append(st.Proposals, guestProposalOf(p))
		}
	}
	return st, nil
}

// guestProposal is a proposal as its author sees it. Restated rather than
// the store's row, the way share.go restates what a link discloses: the row
// carries the panel's real session and seat ids, and the owner's label for
// the guest, none of which the guest has any use for.
type guestProposal struct {
	ID        string `json:"id"`
	Text      string `json:"text"`
	State     string `json:"state"`
	CreatedAt int64  `json:"createdAt"`
}

func guestProposalOf(p store.CollabProposal) guestProposal {
	return guestProposal{ID: p.ID, Text: p.Text, State: p.State, CreatedAt: p.CreatedAt}
}

func (s *Server) handleSeatHello(w http.ResponseWriter, r *http.Request) {
	seat := seatFrom(r).seat
	st, err := s.seatStatus(r.Context(), seat)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	// Whether one more screen would be refused. Only here: a refused
	// WebSocket handshake tells a browser nothing, and the page asks this
	// to tell "open in too many tabs" from a dropped connection.
	writeJSON(w, http.StatusOK, struct {
		seatStatus
		Full bool `json:"full"`
	}{st, s.collab.screens(seat.ID) >= maxScreensPerSeat})
}

// seatSession is the seat's session as it is now, and the profile its keys
// go through.
func (s *Server) seatSession(ctx context.Context, w http.ResponseWriter, seat store.CollabSeat) (store.Session, chat.ToolProfile, bool) {
	sess, err := s.DB.GetSession(ctx, seat.SessionID)
	if err != nil {
		s.writeStoreErr(w, err)
		return store.Session{}, chat.ToolProfile{}, false
	}
	if sess.Exited {
		writeErrCode(w, http.StatusConflict, "exited", "the session has ended")
		return store.Session{}, chat.ToolProfile{}, false
	}
	raw, _ := s.DB.GetSetting(ctx, chat.ToolsKey, "")
	prof := chat.ParseTools(raw)[chat.AgentFor(sess.LaunchCommand, sess.Command)]
	if len(prof.Submit) == 0 {
		prof.Submit = []string{"Enter"}
	}
	if len(prof.Interrupt) == 0 {
		prof.Interrupt = []string{"Escape"}
	}
	return sess, prof, true
}

// handleSeatKeys presses one key from the fixed set. Every key but stop only
// while the agent waits for an answer; stop at any time, through the agent's
// own profile.
func (s *Server) handleSeatKeys(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	sc := seatFrom(r)
	var req struct {
		Key collab.Key `json:"key"`
	}
	if !decode(w, r, &req) {
		return
	}
	var keys []string
	if req.Key != collab.KeyStop {
		name, ok := collab.TmuxKey(req.Key)
		if !ok {
			writeErrCode(w, http.StatusBadRequest, "key", "not a key a seat may press")
			return
		}
		keys = []string{name}
	}
	sess, prof, ok := s.seatSession(ctx, w, sc.seat)
	if !ok {
		return
	}
	if req.Key == collab.KeyStop {
		keys = prof.Interrupt
	} else if collab.KeyNeedsWaiting(req.Key) && sess.State != session.StateWaiting {
		writeErrCode(w, http.StatusConflict, "busy", "the agent is not waiting for an answer")
		return
	}
	// After the refusals that cost nothing: a key pressed at a busy agent
	// is refused, and should not also spend the guest's budget.
	if !s.collab.allow(sc.seat.ID, "keys", time.Now()) {
		writeErrCode(w, http.StatusTooManyRequests, "slow", "too many keys; wait a moment")
		return
	}
	if err := s.Tmux.Keys(ctx, sess.TmuxName, keys...); err != nil {
		s.Log.Warn("collab keys", "session", sess.ID, "err", err)
		writeErrCode(w, http.StatusBadGateway, "failed", "the session did not take the key")
		return
	}
	s.audit(ctx, "collab.keys", "", s.clientIP(r), fmt.Sprintf("seat=%s session=%s %s key=%s", sc.seat.ID, sess.ID, seatName(sc.seat), req.Key))
	s.collabKeys(sc.seat, []string{seatKeyGlyph(string(req.Key))}, time.Now())
	w.WriteHeader(http.StatusNoContent)
}

// collabKeys shows a seat's keys on the owner's pages, gathered per seat.
func (s *Server) collabKeys(seat store.CollabSeat, glyphs []string, now time.Time) {
	s.collab.keys.add(seat.ID, seat.SessionID, seat.Label, glyphs, now, func(sessionID, label string, g []string) {
		s.collabTell(sessionID, collabKindKeys, label, strings.Join(g, "\n"))
	})
}

func seatName(seat store.CollabSeat) string {
	if seat.Label == "" {
		return "(unnamed)"
	}
	return fmt.Sprintf("%q", seat.Label)
}

// preview is a line as it goes into the activity log: whole up to a point,
// because "what did they type" is the question that row answers.
func preview(text string) string {
	const n = 300
	if utf8.RuneCountInString(text) <= n {
		return text
	}
	return string([]rune(text)[:n]) + "…"
}

func (s *Server) seatText(w http.ResponseWriter, r *http.Request) (string, bool) {
	var req struct {
		Text string `json:"text"`
	}
	if !decode(w, r, &req) {
		return "", false
	}
	// Long is said apart from the rest, because the two are fixed
	// differently and the guest page says which.
	if utf8.RuneCountInString(req.Text) > collab.MaxText {
		writeErrCode(w, http.StatusBadRequest, "long", "longer than a line may be")
		return "", false
	}
	text, ok := collab.CleanText(req.Text)
	if !ok {
		writeErrCode(w, http.StatusBadRequest, "text", "empty, or holding a character that cannot be sent")
		return "", false
	}
	if !s.collab.allow(seatFrom(r).seat.ID, "text", time.Now()) {
		writeErrCode(w, http.StatusTooManyRequests, "slow", "too many; wait a moment")
		return "", false
	}
	return text, true
}

func (s *Server) handleSeatPropose(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	seat := seatFrom(r).seat
	text, ok := s.seatText(w, r)
	if !ok {
		return
	}
	now := time.Now().Unix()
	p, err := s.DB.CreateCollabProposal(ctx, seat.ID, seat.SessionID, text, now, maxPendingPerSeat)
	if errors.Is(err, store.ErrProposalQueueFull) {
		writeErrCode(w, http.StatusTooManyRequests, "queue", "wait for an answer to what you sent")
		return
	}
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.audit(ctx, "collab.proposed", "", s.clientIP(r), fmt.Sprintf("seat=%s session=%s %s: %s", seat.ID, seat.SessionID, seatName(seat), preview(text)))
	s.collabChanged(seat.SessionID, collabKindProposal, seat.Label, text)
	s.collab.wakeSeat(seat.ID)
	writeJSON(w, http.StatusCreated, guestProposalOf(p))
}

// handleSeatSend types a drive seat's line into the session at once. The
// owner's "only while I am here" is checked on every line, not at the claim:
// it is a rule about now.
func (s *Server) handleSeatSend(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	seat := seatFrom(r).seat
	if seat.OnlyOnline && !s.ownerHere() {
		writeErrCode(w, http.StatusConflict, "away", "typing waits until the owner is here")
		return
	}
	text, ok := s.seatText(w, r)
	if !ok {
		return
	}
	sess, prof, ok := s.seatSession(ctx, w, seat)
	if !ok {
		return
	}
	if _, err := s.typeLine(ctx, sess, prof, text); err != nil {
		s.Log.Warn("collab send", "session", sess.ID, "err", err)
		writeErrCode(w, http.StatusBadGateway, "failed", "the session did not take the line")
		return
	}
	s.audit(ctx, "collab.sent", "", s.clientIP(r), fmt.Sprintf("seat=%s session=%s %s: %s", seat.ID, sess.ID, seatName(seat), preview(text)))
	s.collabChanged(seat.SessionID, collabKindSent, seat.Label, text)
	w.WriteHeader(http.StatusNoContent)
}

// typeLine pastes a line and submits it with the agent's own keys, the same
// two steps the chat bridge takes. pasted says whether the text reached the
// pane, which matters when the submit after it fails: the line is there, and
// typing it again would put it there twice.
func (s *Server) typeLine(ctx context.Context, sess store.Session, prof chat.ToolProfile, text string) (pasted bool, err error) {
	if err := s.Tmux.Paste(ctx, sess.TmuxName, text); err != nil {
		return false, err
	}
	s.msgNoteKey(sess.ID)
	return true, s.Tmux.Keys(ctx, sess.TmuxName, prof.Submit...)
}

// collabChanged tells every signed-in page that something about sharing
// changed, and wakes the guests of that session. kind is "changed",
// "joined", "proposal" or "sent"; the last two carry the words, so the page
// can say who wrote what without fetching.
// collabKind is what a MsgCollab event says happened. The owner's page
// rebuilds every event from checked fields and drops a kind it does not
// know, in silence -- which is how "a guest started typing" and "a guest
// asks to take over" first went nowhere. COLLAB_KINDS in wire.ts is that
// list; TestCollabKindsMatchTheClient compares the two.
type collabKind string

const (
	collabKindChanged  collabKind = "changed"
	collabKindJoined   collabKind = "joined"
	collabKindProposal collabKind = "proposal"
	collabKindSent     collabKind = "sent"
	collabKindTyping   collabKind = "typing"
	collabKindTakeover collabKind = "takeover"
	// collabKindKeys carries a guest's keys as glyphs, one per line
	// (collabkeys.go), at most every keysEvery per seat.
	collabKindKeys collabKind = "keys"
)

var allCollabKinds = []collabKind{
	collabKindChanged, collabKindJoined, collabKindProposal, collabKindSent, collabKindTyping, collabKindTakeover, collabKindKeys,
}

func (s *Server) collabChanged(sessionID string, kind collabKind, label, text string) {
	if sessionID != "" {
		s.collab.wakeSession(sessionID)
	}
	s.collabTell(sessionID, kind, label, text)
}

// collabTell tells the owner's pages without waking the session's guests:
// for what changes nothing a guest's status shows, a guest's keys above all,
// where waking every guest re-reads every seat a dozen times a second.
func (s *Server) collabTell(sessionID string, kind collabKind, label, text string) {
	if s.Hub == nil {
		return
	}
	payload, err := json.Marshal(map[string]string{
		"t": ws.MsgCollab, "kind": string(kind), "sessionId": sessionID, "label": label, "text": text,
	})
	if err == nil {
		s.Hub.BroadcastEvent(payload)
	}
}

// ─── the owner ─────────────────────────────────────────────────────────────

// ownerSeat is a seat as the owner's list shows it: the row and whether the
// guest has the screen open now.
type ownerSeat struct {
	store.CollabSeat
	Here bool `json:"here"`
	// Asking is a takeover request waiting for the owner; Driving is the
	// grid held by the owner's leave.
	Asking  bool `json:"asking"`
	Driving bool `json:"driving"`
}

func (s *Server) handleCollabList(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	now := time.Now().Unix()
	seats, err := s.DB.ListCollabSeats(ctx, now)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	props, err := s.DB.PendingCollabProposals(ctx, now)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	out := make([]ownerSeat, 0, len(seats))
	for _, seat := range seats {
		out = append(out, ownerSeat{
			CollabSeat: seat, Here: s.collab.here(seat.ID),
			Asking: s.collab.asking(seat.ID, time.Now()), Driving: s.collab.drivingConn(seat.ID) != nil,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"seats": out, "proposals": props})
}

// handleCollabCreate makes an invite. The token and the code are in this
// answer and nowhere else: the row holds their hashes.
func (s *Server) handleCollabCreate(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	u, _ := currentUserFrom(r)
	var req struct {
		Level      collab.Level  `json:"level"`
		Expiry     collab.Expiry `json:"expiry"`
		Label      string        `json:"label"`
		Code       bool          `json:"code"`
		OnlyOnline *bool         `json:"onlyOnline"`
	}
	if !decode(w, r, &req) {
		return
	}
	if !collab.Valid(req.Level) {
		writeErr(w, http.StatusBadRequest, "level is view, keys, propose or drive")
		return
	}
	life, ok := collab.Life(req.Expiry, req.Level)
	if !ok {
		writeErr(w, http.StatusBadRequest, "expiry is hour, day or week, and drive is a day at most")
		return
	}
	sess, err := s.DB.GetSession(ctx, chi.URLParam(r, "id"))
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	now := time.Now()
	all, here, err := s.DB.CountLiveCollabSeats(ctx, sess.ID, now.Unix())
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if all >= maxLiveSeats || here >= maxSeatsPerSession {
		writeErrCode(w, http.StatusConflict, "full", fmt.Sprintf("at most %d people per session and %d in all; take some back first", maxSeatsPerSession, maxLiveSeats))
		return
	}
	token, err := auth.NewToken()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "could not make an invite")
		return
	}
	var code, codeHash string
	if req.Code {
		code, err = sixDigits()
		if err == nil {
			codeHash, err = auth.HashPassword(code)
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "could not make a code")
			return
		}
	}
	// Drive defaults to "only while I am here"; the other levels have no
	// typing for it to hold back, so it is stored off for them.
	onlyOnline := req.Level == collab.Drive
	if req.OnlyOnline != nil && req.Level == collab.Drive {
		onlyOnline = *req.OnlyOnline
	}
	seat, err := s.DB.CreateCollabSeat(ctx, store.NewCollabSeat{
		SessionID: sess.ID, Level: string(req.Level), Label: collab.CleanLabel(req.Label),
		InviteHash: auth.HashToken(token), CodeHash: codeHash, OnlyOnline: onlyOnline,
		ClaimBy: now.Add(collab.ClaimWindow).Unix(), ExpiresAt: now.Add(life).Unix(), Now: now.Unix(),
	})
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.audit(ctx, "collab.invited", u.Username, s.clientIP(r),
		fmt.Sprintf("seat=%s session=%s level=%s expiry=%s code=%v onlyOnline=%v %s", seat.ID, sess.ID, seat.Level, req.Expiry, req.Code, onlyOnline, seatName(seat)))
	s.collabChanged(sess.ID, collabKindChanged, "", "")
	writeJSON(w, http.StatusCreated, map[string]any{
		"seat": ownerSeat{CollabSeat: seat},
		// The token in the fragment: see inviteRequest.
		"path": "/c/#" + token,
		"code": code,
	})
}

// sixDigits is a claim code: short enough to read out over a call, and
// worth having only because maxCodeFailures ends the invite long before it
// could be guessed.
func sixDigits() (string, error) {
	n, err := rand.Int(rand.Reader, big.NewInt(1_000_000))
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%06d", n.Int64()), nil
}

func (s *Server) handleCollabPatchSeat(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	u, _ := currentUserFrom(r)
	var req struct {
		Level      *collab.Level `json:"level"`
		OnlyOnline *bool         `json:"onlyOnline"`
	}
	if !decode(w, r, &req) {
		return
	}
	seat, err := s.DB.CollabSeatByID(ctx, chi.URLParam(r, "seat"))
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	now := time.Now()
	if seat.ExpiresAt <= now.Unix() {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	level := collab.Level(seat.Level)
	if req.Level != nil {
		if !collab.Valid(*req.Level) {
			writeErr(w, http.StatusBadRequest, "level is view, keys, propose or drive")
			return
		}
		level = *req.Level
	}
	expires := seat.ExpiresAt
	onlyOnline := seat.OnlyOnline
	if level == collab.Drive {
		// A day from becoming drive, at most, whatever the seat had left: the
		// cap is on how long somebody can type, not on how long they could
		// watch.
		expires = min(expires, now.Add(collab.MaxDriveLife).Unix())
		if collab.Level(seat.Level) != collab.Drive {
			onlyOnline = true
		}
	} else {
		onlyOnline = false
	}
	if req.OnlyOnline != nil && level == collab.Drive {
		onlyOnline = *req.OnlyOnline
	}
	if err := s.DB.SetCollabSeatLevel(ctx, seat.ID, string(level), expires, onlyOnline); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.audit(ctx, "collab.level_changed", u.Username, s.clientIP(r),
		fmt.Sprintf("seat=%s session=%s %s→%s onlyOnline=%v %s", seat.ID, seat.SessionID, seat.Level, level, onlyOnline, seatName(seat)))
	s.collab.wakeSeat(seat.ID)
	s.collabChanged(seat.SessionID, collabKindChanged, "", "")
	updated, err := s.DB.CollabSeatByID(ctx, seat.ID)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, ownerSeat{CollabSeat: updated, Here: s.collab.here(seat.ID)})
}

func (s *Server) handleCollabRevoke(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	u, _ := currentUserFrom(r)
	seat, err := s.DB.CollabSeatByID(ctx, chi.URLParam(r, "seat"))
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.collab.markEnding(seat.ID, "revoked", time.Now())
	if err := s.DB.DeleteCollabSeat(ctx, seat.ID); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.collab.endSeat(seat.ID, "revoked")
	s.audit(ctx, "collab.revoked", u.Username, s.clientIP(r), fmt.Sprintf("seat=%s session=%s %s", seat.ID, seat.SessionID, seatName(seat)))
	s.collabChanged(seat.SessionID, collabKindChanged, "", "")
	w.WriteHeader(http.StatusNoContent)
}

// handleCollabTakeover is the owner's word on a guest's grid: allow or deny
// a request, or end a takeover. Only through here: a guest's socket asks,
// and nothing a guest sends can answer.
func (s *Server) handleCollabTakeover(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	u, _ := currentUserFrom(r)
	var req struct {
		Action string `json:"action"`
	}
	if !decode(w, r, &req) {
		return
	}
	seat, err := s.DB.CollabSeatByID(ctx, chi.URLParam(r, "seat"))
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	now := time.Now()
	switch req.Action {
	case "allow", "deny":
		if req.Action == "allow" && !collab.Can(collab.Level(seat.Level), collab.CapTakeover) {
			writeErrCode(w, http.StatusConflict, "level", "this seat cannot take the session over")
			return
		}
		if !s.collab.answer(seat.ID, req.Action, now) {
			writeErrCode(w, http.StatusConflict, "gone", "no request is waiting")
			return
		}
	case "end":
		conn := s.collab.drivingConn(seat.ID)
		if conn == nil {
			writeErrCode(w, http.StatusConflict, "gone", "this seat does not hold the session")
			return
		}
		conn.signal("end")
	default:
		writeErrCode(w, http.StatusBadRequest, "action", "allow, deny or end")
		return
	}
	// One literal per action, in the call: the audit list is read from the
	// source, and a name built at run time is one nothing can check.
	detail := fmt.Sprintf("seat=%s session=%s %s", seat.ID, seat.SessionID, seatName(seat))
	switch req.Action {
	case "allow":
		s.audit(ctx, "collab.takeover_allow", u.Username, s.clientIP(r), detail)
	case "deny":
		s.audit(ctx, "collab.takeover_deny", u.Username, s.clientIP(r), detail)
	default:
		s.audit(ctx, "collab.takeover_end", u.Username, s.clientIP(r), detail)
	}
	s.collabChanged(seat.SessionID, collabKindChanged, "", "")
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleCollabRevokeAll(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	u, _ := currentUserFrom(r)
	s.collab.markOpenEnding("revoked", time.Now())
	ids, err := s.DB.DeleteAllCollabSeats(ctx)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	for _, id := range ids {
		s.collab.endSeat(id, "revoked")
	}
	s.audit(ctx, "collab.revoked", u.Username, s.clientIP(r), fmt.Sprintf("all: %d seats", len(ids)))
	s.collabChanged("", collabKindChanged, "", "")
	writeJSON(w, http.StatusOK, map[string]int{"revoked": len(ids)})
}

// handleCollabApprove types a proposal. The proposal leaves "pending" before
// anything is typed, in a statement only one caller can win, so a double
// click types it once. If the paste fails it goes back to pending rather
// than saying it was sent; if the paste worked and only the submit failed it
// stays sent, because the words are in the pane.
func (s *Server) handleCollabApprove(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	u, _ := currentUserFrom(r)
	p, err := s.DB.DecideCollabProposal(ctx, chi.URLParam(r, "proposal"), store.ProposalSent, time.Now().Unix())
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusConflict, "already answered, or no longer waiting")
			return
		}
		s.writeStoreErr(w, err)
		return
	}
	seat, err := s.DB.CollabSeatByID(ctx, p.SeatID)
	if err != nil {
		_ = s.DB.UndecideCollabProposal(ctx, p.ID)
		s.writeStoreErr(w, err)
		return
	}
	sess, prof, ok := s.seatSession(ctx, w, seat)
	if !ok {
		_ = s.DB.UndecideCollabProposal(ctx, p.ID)
		return
	}
	if pasted, err := s.typeLine(ctx, sess, prof, p.Text); err != nil {
		s.Log.Warn("collab approve", "session", sess.ID, "pasted", pasted, "err", err)
		if !pasted {
			_ = s.DB.UndecideCollabProposal(ctx, p.ID)
			writeErr(w, http.StatusBadGateway, "the session did not take the line")
			return
		}
		// In the pane and not submitted: it stays "sent", because approving
		// it again would paste it a second time. The owner can press Enter.
		s.audit(ctx, "collab.approved", u.Username, s.clientIP(r), fmt.Sprintf("proposal=%s seat=%s session=%s %s (not submitted): %s", p.ID, seat.ID, sess.ID, seatName(seat), preview(p.Text)))
		s.collab.wakeSeat(seat.ID)
		s.collabChanged(sess.ID, collabKindChanged, "", "")
		writeErr(w, http.StatusBadGateway, "the line is in the terminal but was not submitted")
		return
	}
	s.audit(ctx, "collab.approved", u.Username, s.clientIP(r), fmt.Sprintf("proposal=%s seat=%s session=%s %s: %s", p.ID, seat.ID, sess.ID, seatName(seat), preview(p.Text)))
	s.collab.wakeSeat(seat.ID)
	s.collabChanged(sess.ID, collabKindChanged, "", "")
	writeJSON(w, http.StatusOK, p)
}

func (s *Server) handleCollabReject(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	u, _ := currentUserFrom(r)
	p, err := s.DB.DecideCollabProposal(ctx, chi.URLParam(r, "proposal"), store.ProposalRejected, time.Now().Unix())
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusConflict, "already answered, or no longer waiting")
			return
		}
		s.writeStoreErr(w, err)
		return
	}
	s.audit(ctx, "collab.rejected", u.Username, s.clientIP(r), fmt.Sprintf("proposal=%s seat=%s session=%s", p.ID, p.SeatID, p.SessionID))
	s.collab.wakeSeat(p.SeatID)
	s.collabChanged(p.SessionID, collabKindChanged, "", "")
	writeJSON(w, http.StatusOK, p)
}

// sweepCollab deletes what can no longer be used and closes whatever those
// seats still had open. On the audit trim's tick: the queries are already
// filtered by expiry, so the sweep is housekeeping, not the boundary.
func (s *Server) sweepCollab(ctx context.Context) {
	now := time.Now()
	if due, err := s.DB.DueCollabSeats(ctx, now.Unix()); err == nil {
		for _, id := range due {
			s.collab.markEnding(id, "expired", now)
		}
	}
	gone, err := s.DB.SweepCollab(ctx, now.Unix())
	if err != nil {
		if ctx.Err() == nil {
			s.Log.Warn("sweep collab", "err", err)
		}
		return
	}
	for _, id := range gone {
		s.collab.endSeat(id, "expired")
	}
	if len(gone) > 0 {
		s.collabChanged("", collabKindChanged, "", "")
	}
}
