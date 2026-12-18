package httpapi

import (
	"context"
	"crypto/subtle"
	"errors"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jiangmuran/vibepanel/internal/auth"
	"github.com/jiangmuran/vibepanel/internal/id"
	"github.com/jiangmuran/vibepanel/internal/store"
)

type contextKey string

const userContextKey contextKey = "vibepanel.user"

// passwordSlots bounds how many password derivations run at once.
//
// One argon2id derivation holds 64 MiB for as long as it runs
// (internal/auth/password.go), and nothing above this file bounds concurrency:
// net/http gives a goroutine per connection and Routes() installs no limiter.
// So a hundred connections POSTing to /api/auth/login together cost the
// attacker a hundred sockets and this machine six gigabytes — a way to kill an
// unauthenticated endpoint rather than a way to guess a password, which is not
// what the throttle was built to stop.
//
// Four at a time is a quarter of a gigabyte, and the person this panel belongs
// to signs in once. Waiting rather than refusing, because a 503 here is the
// lockout the throttle's own comment declines to build: the burst would take
// the owner's sign-in down with it. A waiting request costs a goroutine.
var passwordSlots = make(chan struct{}, 4)

// acquirePasswordSlot waits for a slot, and reports false if the caller hung up
// before it got one.
func acquirePasswordSlot(ctx context.Context) bool {
	select {
	case passwordSlots <- struct{}{}:
		return true
	case <-ctx.Done():
		return false
	}
}

func releasePasswordSlot() { <-passwordSlots }

// Auth is the server's authentication state.
type Auth struct {
	Throttle *auth.Throttle

	// Approved is the origins ratified during setup. See approvedOrigins, and
	// handleSetup for why the one-time token is the only credential that can
	// add to it. A value, so the zero Auth already has a working empty list.
	Approved approvedOrigins

	// SetupToken is printed at startup while no account exists, and is the only
	// thing that authorises creating the first one. Without it, anyone who
	// reached the panel before its owner did would own it.
	SetupToken string

	TrustedProxies []*net.IPNet
	Allow          []*net.IPNet

	// BlockedAudit gates the database write for allowlist rejections, which an
	// outsider can trigger as fast as it can make requests. Nil lets every one
	// through, which is what the tests that do not care about it get.
	BlockedAudit *auth.Cooldown
}

func (s *Server) clientIP(r *http.Request) string {
	if s.Auth == nil {
		return r.RemoteAddr
	}
	return auth.ClientIP(r, s.Auth.TrustedProxies)
}

// auditFromOutside records an event that an unauthenticated caller can produce
// at will.
//
// The journal line goes out every time — fail2ban reads it, and banning an
// address needs to see the individual requests. The database write is gated to
// one per source per minute, because it was not gated at all: 400 requests from
// an address the allowlist rejects wrote 400 rows, at 237 rows/sec, and nothing
// on that path is behind authentication or the login throttle.
func (s *Server) auditFromOutside(ctx context.Context, event, username, ip, detail string) {
	if s.Auth != nil && !s.Auth.BlockedAudit.Allow(event, ip, time.Now()) {
		s.Log.Info("audit", "event", event, "user", username, "ip", ip, "detail", detail)
		return
	}
	s.audit(ctx, event, username, ip, detail)
}

// audit records an event to the database and to the log.
//
// Both, deliberately: the database backs the settings page, and the log line
// is what a fail2ban rule or a human tailing journalctl can act on.
func (s *Server) audit(ctx context.Context, event, username, ip, detail string) {
	if err := s.DB.Audit(ctx, store.AuditEntry{
		Event: event, Username: username, IP: ip, Detail: detail,
	}); err != nil {
		s.Log.Warn("audit write", "err", err)
	}
	s.Log.Info("audit", "event", event, "user", username, "ip", ip, "detail", detail)
}

// cookieSecureFor reports whether a cookie may carry the Secure flag, asking
// the request, which is the only place the answer actually is.
//
// Setting it unconditionally would break a plain-HTTP deployment entirely: the
// browser would refuse to send the cookie back and every request would look
// unauthenticated, with nothing on screen to explain why. That is why this
// used to read TLSMode, and reading TLSMode is wrong in the other direction:
//
// TLSMode describes this process's own listener, and behind the deployment
// this panel documents — nginx or Caddy terminating TLS and forwarding
// plaintext — TLSMode is "off" while the browser is on https. So a thirty-day
// session cookie went out with no Secure flag, and cookies ignore scheme: the
// next plain-http request to that hostname carries the token in clear. Typing
// the name into the address bar is one (the redirect happens after the cookie
// is on the wire, and SameSite=Strict does not suppress an address-bar
// navigation); the other is in-product, because this panel exists to run
// agents and an agent that starts a dev server on port 3000 of the same host
// receives the panel's live session cookie.
//
// requestScheme is the decision issueSession already makes one line away when
// it binds the session to its origin, and it believes X-Forwarded-Proto only
// from a listed proxy for the same reason ClientIP does.
func (s *Server) cookieSecureFor(r *http.Request) bool {
	return requestScheme(r, s.trustedProxies()) == "https"
}

// credentialTouchWindow is how long one "this credential was just used"
// stamp is trusted. The stamps back a date a person reads, not an expiry the
// panel enforces -- auth sessions and API tokens both expire by a fixed
// deadline -- so a minute of staleness is invisible and a wall polling every
// two seconds costs one write a minute instead of one a poll.
const credentialTouchWindow = time.Minute

// touchCooldowns gates the last-used stamps: the auth session's last-seen,
// the API token's last-used, the preview link's last-used. One store, three
// buckets, so the pattern is one field rather than three.
func (s *Server) touchCooldowns() *auth.Cooldown {
	s.touchOnce.Do(func() {
		s.touchCooldown = auth.NewCooldown(credentialTouchWindow)
	})
	return s.touchCooldown
}

// ─── middleware ───────────────────────────────────────────────────────────

// RequireAuth rejects requests without a valid session.
func (s *Server) RequireAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()

		// The address, then a write whose Origin is somewhere else, both
		// refused before a handler runs. refuseBlockedWrite is the one copy.
		if s.refuseBlockedWrite(ctx, w, r) {
			return
		}

		user, ok, uerr := s.currentUser(r)
		if uerr != nil {
			// Not 401: the session may be perfectly good and the panel simply
			// cannot look it up. Saying "sign in required" sends somebody to a
			// login form that goes to the same database.
			s.noteStale(uerr)
			s.Log.Warn("cannot check the session", "err", uerr)
			writeErr(w, http.StatusServiceUnavailable,
				"the panel cannot reach its own database; your sessions are unaffected")
			return
		}
		if !ok {
			// A distinct code for "never set up" so the browser can show the
			// setup screen rather than a login form nobody can satisfy.
			n, err := s.DB.CountUsers(ctx)
			if err == nil && n == 0 {
				writeJSON(w, http.StatusUnauthorized, map[string]any{
					"error": "not configured", "setupRequired": true,
				})
				return
			}
			writeErr(w, http.StatusUnauthorized, "sign in required")
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(ctx, userContextKey, user)))
	})
}

// crossOriginRefusal is the 403's words, in one place for both guards.
// Origin: null gets its own: it is a sandboxed page or a redirect from another
// site, and telling that person to set VIBEPANEL_DOMAIN would send them to
// change a setting that has nothing to do with it.
func crossOriginRefusal(r *http.Request, allowed []string) string {
	origin := r.Header.Get("Origin")
	if strings.TrimSuffix(origin, "/") == "null" {
		return "this write came from a sandboxed page or was redirected here from another site (Origin: null), " +
			"and the panel does not accept those with its cookie"
	}
	return "this panel answers to " + strings.Join(allowed, ", ") + ", and that request came from " +
		origin + ". Set VIBEPANEL_DOMAIN, or add it to VIBEPANEL_PUBLIC_ORIGINS."
}

// refuseBlockedWrite re-runs the two checks RequireAuth makes ahead of its
// currentUser lookup, for the auth routes registered outside the
// authenticated group.
//
// They are /api/auth/logout and /api/auth/password. Both change state with the
// session cookie attached, and SameSite=Strict does not separate ports: a page
// served by another service on this host can POST here with the cookie riding
// along. handleSetup, the third route outside the group, already checked these
// itself; without the same two questions here, that pair was the exception no
// test pinned and the CSRF that could force you out of your own panel.
//
// Same order, same messages, same audit event as the middleware: a second
// wording for a guard is how the two copies drift.
//
// RequireAuth calls this rather than a copy of it, which it used to be.
func (s *Server) refuseBlockedWrite(ctx context.Context, w http.ResponseWriter, r *http.Request) bool {
	if s.refuseAddress(ctx, w, r) {
		return true
	}
	// A write whose Origin is somewhere else. SameSite=Strict does not cover
	// this: for a cookie, another port on this host is the same site, so a
	// page served there can POST here with the session cookie attached.
	if allowed := s.publicOrigins(r); crossOriginWrite(r, allowed) {
		s.auditFromOutside(ctx, "blocked", "", s.clientIP(r),
			"a write from "+r.Header.Get("Origin")+"; this panel answers to "+strings.Join(allowed, " "))
		// The message names both sides. A bare 403 in a browser console is
		// what a reverse proxy in front of this looked like from the outside,
		// and it took a person reporting 「无法创建底部终端」 to find out:
		// nginx terminates TLS, so the browser is on https and the panel sees
		// http, and every write looked cross-origin.
		writeErr(w, http.StatusForbidden, crossOriginRefusal(r, allowed))
		return true
	}
	return false
}

// ─── the address allowlist ────────────────────────────────────────────────
//
// --allow-from is enforced per route, not by a firewall, so every surface
// that answers a request has to ask. It was asked by thirteen hand-copied
// blocks; one capability route that forgot was AUDIT.md's first finding. These
// three are the question, and every caller asks through them.

// addressAllowed reports whether the request's address is on --allow-from.
func (s *Server) addressAllowed(r *http.Request) bool {
	return s.Auth == nil || auth.Allowed(s.clientIP(r), s.Auth.Allow)
}

// refuseAddress answers 403 to an address off the allowlist and records it,
// and reports whether it did.
func (s *Server) refuseAddress(ctx context.Context, w http.ResponseWriter, r *http.Request) bool {
	if s.addressAllowed(r) {
		return false
	}
	s.auditFromOutside(ctx, "blocked", "", s.clientIP(r), "address not in the allowlist")
	writeErr(w, http.StatusForbidden, "not allowed from this address")
	return true
}

// refuseAddressQuietly is refuseAddress without the audit row, for the
// callers that never wrote one: a page's files, where one page load is many
// requests, and sign-in, which records attempts its own way.
func (s *Server) refuseAddressQuietly(w http.ResponseWriter, r *http.Request) bool {
	if s.addressAllowed(r) {
		return false
	}
	writeErr(w, http.StatusForbidden, "not allowed from this address")
	return true
}

func isLoopbackAddr(raw string) bool {
	ip := net.ParseIP(raw)
	if ip == nil {
		if host, _, err := net.SplitHostPort(raw); err == nil {
			ip = net.ParseIP(host)
		}
	}
	return ip != nil && ip.IsLoopback()
}

// refuseRemoteOffAllowlist lets loopback callers through whatever --allow-from
// lists -- so sessions and the chat MCP server on this host keep talking to
// the panel when --allow-from only names a LAN CIDR -- and enforces
// refuseAddress against every non-loopback caller.
func (s *Server) refuseRemoteOffAllowlist(ctx context.Context, w http.ResponseWriter, r *http.Request) bool {
	if isLoopbackAddr(s.clientIP(r)) {
		return false
	}
	return s.refuseAddress(ctx, w, r)
}

// stillAuthorized re-runs the checks RequireAuth made, for a request whose
// connection is still open.
//
// The same two questions in the same order, so that a connection cannot
// outlive a rule an ordinary request would now fail: is this address still
// allowed, and does this session still exist. Both can change while a
// WebSocket is open, and a WebSocket is open for hours.
//
// They are no longer quite the same two answers, and that is deliberate. What
// it costs is pinned by a test rather than argued about here. currentUser has three outcomes now — signed in, not signed in, and
// "the database cannot say" — and this discards the third, so a lookup that
// errors closes the connection while the same failure gives an ordinary request
// a 503 and leaves its session intact.
//
// A database that cannot be *written* does not reach here: currentUser only
// reads, and that case was measured — the banner arrives and the socket stays
// open. A database that cannot be *read* has now been measured too, and the two
// paths do part: TestAnUnreadableDatabaseClosesOpenSockets watches a live
// socket close one revalidation tick after the database stops answering. Every
// viewer disconnects, and the storage banner the snapshot carries cannot be
// delivered to say why.
//
// Closing is the conservative half, and it is not obviously the right half.
// Nothing is revoked by closing: a client reconnects the moment the database
// answers again, so a session that really was revoked would be caught by the
// next check that succeeds. The cost is the panel going dark during a hiccup,
// which is when somebody most wants to look at it. Worth a measurement rather
// than an argument — both directions have been argued convincingly in this
// file's history and the arguments were wrong.
func (s *Server) stillAuthorized(r *http.Request) bool {
	if !s.addressAllowed(r) {
		return false
	}
	_, ok, _ := s.currentUser(r)
	return ok
}

// currentUserFrom reads the account the middleware attached to the request.
func currentUserFrom(r *http.Request) (store.User, bool) {
	u, ok := r.Context().Value(userContextKey).(store.User)
	return u, ok
}

// currentUser answers who is making this request.
//
// Three outcomes, not two. "No session" and "the database cannot say" were the
// same answer, so a panel whose disk had filled told every viewer to sign in —
// and the sign-in went to the same broken database, so they would try again,
// and again, until the login throttle locked them out of a panel that was only
// ever short of space. Measured: with the database closed, every authenticated
// request answered 401 "sign in required".
//
// Refusing either way is right and stays. What changes is that the panel says
// which of the two it is.
// bearerToken pulls an API token out of the Authorization header.
//
// Separate from the hook endpoint's own bearer check, which compares against a
// single shared secret rather than looking anybody up. Two different things
// wearing the same header.
func bearerToken(r *http.Request) string {
	h := r.Header.Get("Authorization")
	const prefix = "Bearer "
	if len(h) <= len(prefix) || !strings.EqualFold(h[:len(prefix)], prefix) {
		return ""
	}
	return strings.TrimSpace(h[len(prefix):])
}

func (s *Server) currentUser(r *http.Request) (store.User, bool, error) {
	ctx := r.Context()

	// An API token, if one was presented.
	//
	// Checked before the cookie because a program that sends both means the
	// token: a browser tab and a script sharing a machine is ordinary, and the
	// header is the more deliberate of the two.
	//
	// Tokens do not expire. That is the point of them -- an agent left running
	// for a fortnight should not stop working because a session TTL passed --
	// and it is why they can be revoked one at a time from the settings page,
	// which a password change cannot do.
	if bearer := bearerToken(r); bearer != "" {
		hash := auth.HashToken(bearer)
		user, err := s.DB.UserByAPIToken(ctx, hash)
		if errors.Is(err, store.ErrNotFound) {
			return store.User{}, false, nil
		}
		if err != nil {
			return store.User{}, false, err
		}
		// Throttled per token and address, not per token: a token that turns up
		// at a second address is the one use that must not wait a minute to be
		// noticed.
		ip := s.clientIP(r)
		if s.touchCooldowns().Allow("api-token", string(hash)+"|"+ip, time.Now()) {
			if before, terr := s.DB.TouchAPIToken(ctx, hash, ip, r.UserAgent()); terr != nil {
				s.Log.Debug("touch api token", "err", terr)
			} else {
				s.noteTokenUse(before, ip, r.UserAgent())
			}
		}
		return user, true, nil
	}

	token := auth.TokenFromRequest(r)
	if token == "" {
		return store.User{}, false, nil
	}
	hash := auth.HashToken(token)
	sess, err := s.DB.AuthSessionByToken(ctx, hash)
	if errors.Is(err, store.ErrNotFound) {
		return store.User{}, false, nil
	}
	if err != nil {
		return store.User{}, false, err
	}

	// The origin this sign-in was made at, and the only one it works at.
	//
	// A row with no origin predates the binding. It is bound to wherever it is
	// first presented rather than rejected, because signing everybody out on
	// upgrade to close a hole nobody was being attacked through is the sort of
	// fix that gets a release rolled back.
	here := s.requestOrigin(r)
	switch {
	case sess.Origin == "":
		if err := s.DB.BindAuthSessionOrigin(ctx, hash, here); err != nil {
			s.Log.Debug("bind auth session origin", "err", err)
		}
	case !sameOrigin(sess.Origin, here):
		// Not an error to the caller: an unrecognised cookie is exactly what
		// this is, and saying "wrong origin" tells whoever sent it what to try
		// next. It is audited, because from the owner's side it means either a
		// second address they have forgotten about or somebody else's page.
		s.auditFromOutside(ctx, "session.origin", "", s.clientIP(r),
			"a session issued at "+sess.Origin+" was presented at "+here)
		return store.User{}, false, nil
	}

	user, err := s.DB.UserByID(ctx, sess.UserID)
	if errors.Is(err, store.ErrNotFound) {
		return store.User{}, false, nil
	}
	if err != nil {
		return store.User{}, false, err
	}
	// Best effort; a failed touch must not fail the request.
	//
	// Throttled to one write a minute per session. currentUser runs on every
	// authenticated request and every open socket's revalidation tick, and a
	// stamp whose timestamp always changes is a real write -- taking the one
	// write lock tens of thousands of times a day to maintain a date the
	// settings page renders. The expiry it does not serve: a session's
	// expires_at is fixed at creation, so nothing is shortened by noticing a
	// use late.
	if s.touchCooldowns().Allow("auth-session", string(hash), time.Now()) {
		if err := s.DB.TouchAuthSession(ctx, hash); err != nil {
			s.Log.Debug("touch auth session", "err", err)
		}
	}
	return user, true, nil
}

// ─── handlers ─────────────────────────────────────────────────────────────

func (s *Server) registerAuthRoutes(r interface {
	Get(string, http.HandlerFunc)
	Post(string, http.HandlerFunc)
}) {
	r.Get("/auth/state", s.handleAuthState)
	r.Post("/auth/setup", s.handleSetup)
	r.Post("/auth/login", s.handleLogin)
	r.Post("/auth/logout", s.handleLogout)
	// Behind RequireAuth by its own check rather than by the router, because
	// the auth routes are registered outside the authenticated group.
	r.Post("/auth/password", s.handleChangePassword)
}

type authState struct {
	Configured     bool   `json:"configured"`
	Authenticated  bool   `json:"authenticated"`
	Username       string `json:"username,omitempty"`
	PasskeysUsable bool   `json:"passkeysUsable"`
	// PasskeyReason explains a disabled passkey button instead of leaving the
	// user to guess why the browser refused.
	PasskeyReason string `json:"passkeyReason,omitempty"`
}

func (s *Server) handleAuthState(w http.ResponseWriter, r *http.Request) {
	n, err := s.DB.CountUsers(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	state := authState{
		Configured:     n > 0,
		PasskeysUsable: s.Cfg.PasskeysUsable(),
	}
	// A code, translated by whoever displays it. This was three English
	// sentences built here and interpolated into a Chinese login page.
	state.PasskeyReason = s.Cfg.PasskeyBlocker()
	// currentUser has three outcomes, and the third one matters here more than
	// anywhere else. This endpoint is what App.tsx asks after the socket has been
	// down four seconds, precisely to tell "the session ended" from "the network
	// went away", and its rule is `if (!state.authenticated) onSignOut()`. So
	// collapsing "the database cannot say" into "not signed in" signs the user
	// out of a panel that is only short of space — into a login form that reads
	// the same database, which is how a full disk once walked people into the
	// login throttle.
	//
	// Reachable without the database being wholly gone: CountUsers above and the
	// session lookup inside currentUser are two statements, and one can succeed
	// while the other does not. An unreadable database also closes every open
	// socket after one revalidation tick, so this endpoint is asked at exactly
	// the moment it is most likely to fail.
	//
	// 503, the way RequireAuth answers it. The client's catch treats that as
	// "unreachable rather than refusing us" and leaves the socket to reconnect;
	// AuthGate shows the message instead of a sign-in form nobody can satisfy.
	u, ok, uerr := s.currentUser(r)
	if uerr != nil {
		s.noteStale(uerr)
		s.Log.Warn("cannot check the session", "err", uerr)
		writeErr(w, http.StatusServiceUnavailable,
			"the panel cannot reach its own database; your sessions are unaffected")
		return
	}
	if ok {
		state.Authenticated = true
		state.Username = u.Username
	}
	writeJSON(w, http.StatusOK, state)
}

type setupRequest struct {
	Token    string `json:"token"`
	Username string `json:"username"`
	Password string `json:"password"`

	// TrustOrigin ratifies the origin this very request came from, and carries
	// no value of its own: the origin is read from the request's own Origin
	// header. A field naming an origin would let the holder of the token write
	// any string into the allowlist, and -- worse -- would let the dialog the
	// person confirmed and the value that got stored disagree.
	TrustOrigin bool `json:"trustOrigin"`
}

// setupOriginRefusal is the answer when finishing setup would leave this
// browser unable to write anything.
type setupOriginRefusal struct {
	Error string `json:"error"`
	// NeedsTrust is the origin the browser is actually on.
	NeedsTrust string `json:"originNeedsTrust"`
	// AnswersTo is what the panel currently believes it is called, so the
	// person deciding can see both halves rather than one.
	AnswersTo []string `json:"panelAnswersTo"`
}

func (s *Server) handleSetup(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	ip := s.clientIP(r)

	// The allowlist first, as on every route. Setup asked the throttle and
	// the token and never this, so on a panel started with --allow-from and
	// no account yet, anybody outside it holding the token -- which is
	// printed to a terminal and a unit's journal -- could make the first
	// account. Refused with the same audit row as every other address off
	// the list.
	if s.refuseAddress(ctx, w, r) {
		return
	}

	// The same throttle as sign-in, and this endpoint has the better claim to
	// it of the two.
	//
	// It used to say it was unthrottled because it is "reachable only while no
	// account exists, which is exactly when nobody is watching the panel yet".
	// That is the argument for throttling it. A panel with an owner has
	// somebody who reads its audit log and notices; a panel in the minutes
	// between `vibepanel serve` and the first sign-in has nobody at all, and
	// what is being guessed at is not a password on one account but the right
	// to create the first one.
	//
	// Guessing the token itself is not the threat -- it is 32 bytes of
	// crypto/rand and this would still be running when the sun went out. What
	// the throttle buys is that the cost of trying is not zero: a source that
	// guesses wrong meets 500 ms, then a second, then thirty, and the audit
	// cooldown stops being the only thing standing between a stranger and an
	// unbounded stream of requests at an endpoint that hands out ownership.
	if s.throttled(w, ip) {
		return
	}

	n, err := s.DB.CountUsers(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if n > 0 {
		// Once an account exists this endpoint is closed forever. Leaving it
		// open would be a second way in that nobody is watching.
		writeErrCode(w, http.StatusConflict, CodeAlreadyConfigured, "already configured")
		return
	}

	var req setupRequest
	if !decode(w, r, &req) {
		return
	}
	if s.Auth == nil || s.Auth.SetupToken == "" {
		writeErr(w, http.StatusInternalServerError, "setup is not available")
		return
	}
	if subtle.ConstantTimeCompare([]byte(req.Token), []byte(s.Auth.SetupToken)) != 1 {
		if s.Auth != nil {
			s.Auth.Throttle.Fail(ip, time.Now())
		}
		// Recorded through auditFromOutside, like the allowlist refusal: this
		// is a stranger, and a stranger must not be able to choose how many
		// rows the audit table grows by.
		s.auditFromOutside(ctx, "setup.rejected", req.Username, ip, "bad setup token")
		writeErrCode(w, http.StatusUnauthorized, CodeBadSetupToken, "bad setup token")
		return
	}
	// Cleared here rather than at the end, because everything below this line
	// is the owner: they hold the token. A rejected username or a password
	// that is too short is theirs to correct, and making them wait thirty
	// seconds to correct it would be the throttle working against the only
	// person it exists to protect.
	if s.Auth != nil {
		s.Auth.Throttle.Succeed(ip)
	}
	if err := validateCredentials(req.Username, req.Password); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}

	// Would this browser be locked out the moment it signs in?
	//
	// The origin check lives in RequireAuth, and /api/auth/setup does not go
	// through it -- so a proxy that does not forward Host lets setup succeed
	// and then refuses the *first write after signing in*, by which time
	// nobody is at the console any more. That is not hypothetical: it is the
	// nginx default, which sets Host to the upstream, and it took somebody
	// reporting 「无法创建底部终端」 to find it the first time.
	//
	// Asked with the same function the middleware will ask with, on this same
	// request. A second implementation of "is this cross-origin" is how a
	// guard ends up with two answers and no test that either is right, which
	// crossOriginWrite's own comment records having happened once already.
	if allowed := s.publicOrigins(r); crossOriginWrite(r, allowed) {
		origin := strings.ToLower(strings.TrimSuffix(r.Header.Get("Origin"), "/"))
		if !req.TrustOrigin {
			// Refused rather than trusted quietly. The person holding the
			// token is the only one who can say that this name is theirs, and
			// the panel has no way to tell it from an attacker's.
			writeJSON(w, http.StatusConflict, setupOriginRefusal{
				Error: "this panel answers to " + strings.Join(allowed, ", ") +
					", so a browser on " + origin + " will be refused every write after signing in",
				NeedsTrust: origin,
				AnswersTo:  allowed,
			})
			return
		}
		if s.Auth.Approved.add(origin) {
			s.audit(ctx, "origin.trusted", req.Username, ip, origin)
			// Written to the file as well as held here, so it survives a
			// restart and shows up where an operator already looks for it. The
			// in-memory copy is what makes the next request work without one.
			persistPublicOrigin(origin, s.Cfg.PublicOrigins, s.Log)
		}
	}

	hash, err := auth.HashPassword(req.Password)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	user, err := s.DB.CreateUser(ctx, id.New(), req.Username, hash)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.audit(ctx, "setup.completed", user.Username, ip, "")
	s.issueSession(w, r, user, "setup", false)
	writeJSON(w, http.StatusCreated, authState{
		Configured: true, Authenticated: true, Username: user.Username,
		PasskeysUsable: s.Cfg.PasskeysUsable(),
	})
}

type loginRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	ip := s.clientIP(r)

	if s.refuseAddressQuietly(w, r) {
		return
	}
	if s.throttled(w, ip) {
		return
	}

	var req loginRequest
	if !decode(w, r, &req) {
		return
	}

	// Every path from here derives a key, so the queue is here rather than
	// around each call: see passwordSlots.
	if !acquirePasswordSlot(r.Context()) {
		writeErrCode(w, http.StatusServiceUnavailable, CodeBusy, "the panel is busy; try again")
		return
	}
	defer releasePasswordSlot()

	// Asked again on the far side of the queue, and then recorded *before* the
	// derivation instead of after it.
	//
	// Delay only ever reads an entry that Fail creates, so recording the
	// failure afterwards made this a check-then-act: a burst that arrived
	// together all read failures==0, all passed, and all went on to spend
	// 64 MiB each. Marking first means the first request of a burst is the
	// only one that pays for it — the rest meet a throttle here, having done
	// nothing but wait. A password that turns out to be right clears the mark
	// through Throttle.Succeed below.
	if s.throttled(w, ip) {
		return
	}
	if s.Auth != nil {
		s.Auth.Throttle.Fail(ip, time.Now())
	}

	user, err := s.DB.UserByName(ctx, req.Username)
	if err != nil {
		// The same response and the same work either way: a fast "no such
		// user" and a slow "wrong password" tells an attacker which usernames
		// exist.
		auth.DummyVerify(req.Password)
		s.auditLoginFailure(ctx, req.Username, ip, "unknown user")
		writeErrCode(w, http.StatusUnauthorized, CodeBadCredentials, "wrong username or password")
		return
	}
	ok, verr := auth.VerifyPassword(req.Password, user.PasswordHash)
	if verr != nil {
		s.Log.Warn("password verify", "err", verr)
	}
	if !ok {
		s.auditLoginFailure(ctx, req.Username, ip, "wrong password")
		writeErrCode(w, http.StatusUnauthorized, CodeBadCredentials, "wrong username or password")
		return
	}

	if s.Auth != nil {
		s.Auth.Throttle.Succeed(ip)
	}
	s.audit(ctx, "login", user.Username, ip, "password")
	s.issueSession(w, r, user, "password", true)
	writeJSON(w, http.StatusOK, authState{
		Configured: true, Authenticated: true, Username: user.Username,
		PasskeysUsable: s.Cfg.PasskeysUsable(),
	})
}

// throttled answers a source that has to wait, and reports whether it did.
//
// Asked twice by handleLogin, on either side of the derivation queue, which is
// why it is a function rather than the block it used to be.
func (s *Server) throttled(w http.ResponseWriter, ip string) bool {
	if s.Auth == nil {
		return false
	}
	wait, blocked := s.Auth.Throttle.Delay(ip, time.Now())
	if !blocked {
		return false
	}
	writeThrottled(w, wait)
	return true
}

// failLogin records a failed sign-in: the throttle, then the audit trail.
//
// handleLogin does not come through here. It marks the throttle before it
// spends a 64 MiB derivation rather than after, so it only wants the second
// half; the passkey ceremony has no derivation to protect and still wants
// both. Splitting them keeps the event name in one place.
func (s *Server) failLogin(ctx context.Context, username, ip, detail string) {
	if s.Auth != nil {
		s.Auth.Throttle.Fail(ip, time.Now())
	}
	s.auditLoginFailure(ctx, username, ip, detail)
}

func (s *Server) auditLoginFailure(ctx context.Context, username, ip, detail string) {
	s.audit(ctx, "login.failed", username, ip, detail)
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	// Registered outside RequireAuth, so the two middleware checks are made
	// here; refuseBlockedWrite says why. A logout someone else can drive is a
	// small denial of service, but the check costs less than arguing about it.
	if s.refuseBlockedWrite(r.Context(), w, r) {
		return
	}
	if token := auth.TokenFromRequest(r); token != "" {
		if err := s.DB.DeleteAuthSession(r.Context(), auth.HashToken(token)); err != nil {
			s.Log.Warn("delete auth session", "err", err)
		}
	}
	auth.ClearCookie(w, s.cookieSecureFor(r))
	w.WriteHeader(http.StatusNoContent)
}

// issueSession creates a session and sets the cookie.
//
// method is how the person proved who they are, and announce says whether to
// tell the pages already open: a password change signs this same browser back
// in, which is not somebody arriving.
func (s *Server) issueSession(w http.ResponseWriter, r *http.Request, user store.User, method string, announce bool) {
	token, err := auth.NewToken()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "could not create a session")
		return
	}
	// Bound to the origin it was made at. A cookie is not scoped by port and,
	// for SameSite, a different port is the same site, so an unbound session
	// was one anything else on this machine could drive.
	hash, ip := auth.HashToken(token), s.clientIP(r)
	err = s.DB.CreateAuthSession(r.Context(), hash, user.ID,
		auth.SessionTTL, r.UserAgent(), ip, s.requestOrigin(r), method)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "could not create a session")
		return
	}
	if announce {
		s.announceBrowser(hash, r.UserAgent(), ip, method)
	}
	auth.SetCookie(w, token, s.cookieSecureFor(r))
}

// validateCredentials delegates to internal/auth, which is where the rules
// live now that `vibepanel account create` applies the same ones.
func validateCredentials(username, password string) error {
	return auth.ValidateCredentials(username, password)
}

type changePasswordRequest struct {
	Current string `json:"current"`
	Next    string `json:"next"`
}

// handleChangePassword replaces the account password.
//
// There was no way to change it, from anywhere. The setup wizard sets one once
// and nothing could ever replace it, so the answer to "this leaked" or "I typed
// it into the wrong window" was to stop the panel and edit SQLite by hand.
//
// Three things it does that a naive version would not:
//
//  1. Requires the current password. A stolen session cookie is then not enough
//     to lock the owner out of their own panel — which is the difference
//     between an intruder who can read your terminals and one who owns them.
//  2. Throttles on failure, through the same limiter as sign-in. Otherwise this
//     endpoint is an unthrottled oracle for guessing the password that the
//     login page refuses to be.
//  3. Signs every other browser out. The reason to change a password is that
//     somebody else might have the old one; leaving their session alive makes
//     the change decorative. This browser keeps its session, because being
//     logged out of the page you just used to change your password reads as
//     the change having failed.
func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	ip := s.clientIP(r)

	// Registered outside RequireAuth, so the two middleware checks are made
	// here, ahead of the throttle: a cross-origin POST must not be able to
	// spend the shared limiter on guesses, and the guesses a browser makes run
	// from the owner's own IP. refuseBlockedWrite says why.
	if s.refuseBlockedWrite(ctx, w, r) {
		return
	}

	// KNOWN GAP, the same discarded error as handleAuthState above, and the
	// fourth of four callers of currentUser. RequireAuth captures it and
	// answers 503; stillAuthorized drops it deliberately and says so at
	// length; these two drop it silently.
	//
	// Here it answers 401 "sign in required" for a database that cannot be
	// read, and the frontend's guard turns an UnauthorizedError into a return
	// to the sign-in screen. So pressing "change password" during a storage
	// fault logs the user out, and the sign-in they are sent to reads the same
	// database. That is the loop the three-outcome design was introduced to
	// break.
	//
	// So: 503 when the error is non-nil, the way RequireAuth answers it. A third
	// outcome only exists where the endpoints that ask for it actually use it.
	user, ok, uerr := s.currentUser(r)
	if uerr != nil {
		s.noteStale(uerr)
		s.Log.Warn("cannot check the session", "err", uerr)
		writeErr(w, http.StatusServiceUnavailable,
			"the panel cannot reach its own database; your sessions are unaffected")
		return
	}
	if !ok {
		writeErr(w, http.StatusUnauthorized, "sign in required")
		return
	}
	if s.Auth != nil {
		if wait, blocked := s.Auth.Throttle.Delay(ip, time.Now()); blocked {
			writeThrottled(w, wait)
			return
		}
	}

	var req changePasswordRequest
	if !decode(w, r, &req) {
		return
	}

	// Two derivations below, the check and the new hash, at 64 MiB each. See
	// passwordSlots: a session is not a licence to allocate gigabytes.
	if !acquirePasswordSlot(r.Context()) {
		writeErrCode(w, http.StatusServiceUnavailable, CodeBusy, "the panel is busy; try again")
		return
	}
	defer releasePasswordSlot()

	okPass, err := auth.VerifyPassword(req.Current, user.PasswordHash)
	if err != nil || !okPass {
		if s.Auth != nil {
			s.Auth.Throttle.Fail(ip, time.Now())
		}
		s.audit(ctx, "password.change_refused", user.Username, ip, "current password did not match")
		writeErrCode(w, http.StatusUnauthorized, CodeWrongCurrentPassword, "the current password is wrong")
		return
	}
	if err := validateCredentials(user.Username, req.Next); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if req.Next == req.Current {
		writeErrCode(w, http.StatusBadRequest, CodeSamePassword, "the new password is the same as the old one")
		return
	}

	hash, err := auth.HashPassword(req.Next)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "could not hash the password")
		return
	}
	if err := s.DB.SetPasswordHash(ctx, user.ID, hash); err != nil {
		s.writeStoreErr(w, err)
		return
	}

	// Everywhere else, then this browser back in. Order matters: dropping all
	// of them and re-issuing is simpler to reason about than trying to spare
	// one row, and it means a failure half way through leaves nobody signed in
	// rather than everybody.
	if err := s.DB.DeleteUserAuthSessions(ctx, user.ID); err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.issueSession(w, r, user, "password", false)
	s.devicesChanged()
	if s.Auth != nil {
		s.Auth.Throttle.Succeed(ip)
	}
	s.audit(ctx, "password.changed", user.Username, ip, "other sessions signed out")
	w.WriteHeader(http.StatusNoContent)
}

// The error codes the sign-in surface sends beside its English sentence.
//
// The sentence is for a log and for a client that does not know the code; the
// code is what the panel's own page translates. Without one the page showed
// "wrong username or password" verbatim under a Chinese form, because the
// only thing it had to go on was prose, and matching prose is how a reworded
// error becomes an untranslated one again. They are API: a rename is a break.
// TestAuthRefusalsCarryTheirCode pins each against the wire.
const (
	CodeBadCredentials       = "bad_credentials"
	CodeTooManyAttempts      = "too_many_attempts"
	CodeBusy                 = "busy"
	CodeBadSetupToken        = "bad_setup_token"
	CodeAlreadyConfigured    = "already_configured"
	CodeWrongCurrentPassword = "wrong_current_password"
	CodeSamePassword         = "same_password"
)

// writeThrottled answers a request the sign-in throttle is holding back, with
// the wait as a number so the page can say it in its own language.
func writeThrottled(w http.ResponseWriter, wait time.Duration) {
	secs := int(wait.Seconds()) + 1
	w.Header().Set("Retry-After", strconv.Itoa(secs))
	writeJSON(w, http.StatusTooManyRequests, map[string]any{
		"error":      "too many attempts; try again in " + wait.Round(time.Second).String(),
		"code":       CodeTooManyAttempts,
		"retryAfter": secs,
	})
}
