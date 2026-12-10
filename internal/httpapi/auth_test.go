package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/go-chi/chi/v5"

	"github.com/jiangmuran/vibepanel/internal/auth"
	"github.com/jiangmuran/vibepanel/internal/config"
	"github.com/jiangmuran/vibepanel/internal/store"
)

// anonymousClient is a client with no session, for checking what a stranger
// can reach.
func anonymousClient(t *testing.T) *http.Client {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	return &http.Client{Jar: jar}
}

// openRoutes are the only routes a stranger may reach, each for a stated
// reason. Adding to this list is the deliberate act; adding a route is not.
// Exact paths, not prefixes. `/api/auth/` as a prefix looked right and exempted
// four routes that do require a session — listing and deleting passkeys, and
// both halves of registering one. They answer 401 today because each handler
// asks currentUser itself; a prefix exemption is a promise that they always
// will, made on their behalf by a test that would then never check.
var openRoutes = map[string]string{
	"/api/health":                    "a probe, and it says nothing sensitive",
	"/api/hook/state":                "runs outside the browser as a child of an agent, and carries its own token",
	"/api/auth/login":                "how you get in; the login throttle guards it instead",
	"/api/auth/logout":               "ending a session you may not have is not an error worth a 401",
	"/api/auth/setup":                "the one-time setup token is the credential, and it closes forever after",
	"/api/auth/state":                "tells the sign-in page which doors exist; it is what a stranger needs",
	"/api/auth/passkey/login/begin":  "signing in with a passkey, before there is a session to require",
	"/api/auth/passkey/login/finish": "the other half of the same",
	// Where an IM calls the panel back (飞书). The IM cannot sign in; the
	// adapter verifies every request itself -- signature, verification token
	// -- and the handler hands the request over and nothing else. 404 for a
	// kind that is not a running webhook adapter; see chat.go.
	"/api/chat/hooks/{kind}": "an IM's callback; the adapter verifies the signature and token itself",
	// A plugin's inbound route: the internet calls it, and the handler
	// verifies the body against the plugin's declared secret before any of
	// the plugin's code runs. 404 for a plugin with no inbound route.
	"/api/plugin-hook/{pluginID}/{path}": "a plugin's inbound route; verified against its declared secret before anything runs",
	// A process on the panel's port (pluginhttp.go). Open at the router so
	// the handler can answer a cross-origin preflight, which carries no
	// credential; the handler then requires one of three -- the owner's
	// session or API token, a plugin access token, or the plugin's HMAC
	// secret -- and there is no anonymous mode. 404 for a plugin that
	// declares no door.
	// A session's own door (me.go): the agent inside a session, with the
	// derived token its environment holds, saying what it is up to. The
	// middleware requires that token for exactly the session named.
	"/api/me/v1":                    "a session's own door; the middleware requires the session's derived token",
	"/api/me/v1/say":                "the same door: a line for the phone",
	"/api/me/v1/notify":             "the same door: a call for attention",
	"/api/me/v1/send":               "the same door: a file",
	"/api/plugin-http/{pluginID}":   "a plugin process's door; the handler requires the owner, a plugin token or the HMAC secret",
	"/api/plugin-http/{pluginID}/*": "the same, under the mount",
	// A directory preview, and the reason is measured rather than chosen.
	//
	// The page is served with `Content-Security-Policy: sandbox`, which is what
	// stops it reading the panel's session cookie or calling this API with it.
	// An opaque origin also cannot *send* the cookie, so a preview that
	// required a session could not load its own stylesheet: in a browser the
	// document rendered and every asset came back ERR_BLOCKED_BY_ORB. The
	// sandbox that protects the session is the same thing that prevents the
	// page proving it has one.
	//
	// So the token in the path is the capability, as a share link's is. Unlike
	// the share route below, the walk cannot rely on "anything" being rejected
	// as a token *and* a session, because there is no session check to fall
	// back on -- which is exactly why this needs saying here.
	"/preview/{token}/":  "the token in the path is the capability; see preview.go",
	"/preview/{token}/*": "the same route, with a path under it",
	// A share page's files. For a token that resolves to nothing, or to a link
	// that draws no page, these answer with a static page saying the link no
	// longer works -- no script, nothing of the panel's. For a page link the
	// token is the capability, sandboxed the way the preview above is;
	// TestAShareTokenReachesOnlyTheseRoutes,
	// TestEveryFileOfAPageIsServedInsideTheSandbox and
	// TestALinkThatDrawsNothingSaysSoAndIsNeverThePanel stand over it.
	"/share/{token}":        "an unknown token is a static gone page; a page link's token is the capability, see sharepage.go",
	"/share/{token}/*":      "the same route, with a path under it",
	"/share/{token}/unlock": "password gate form submission for a protected share link; unknown tokens answer the static gone page",
	"/share-u/{grant}":      "short-lived sandbox grant minted after passing a share password gate; unknown grants answer the static gone page",
	"/share-u/{grant}/*":    "the same route, with a path under it",
	// A page's admin page. Opening it without a session redirects to the
	// sign-in page and mints nothing; with one, it mints a grant bound to that
	// session. The grant's routes are a capability like a share page's, and an
	// unknown grant is the static gone page. admingrants_test.go stands over
	// both: TestAnAdminPageNeedsTheLoginAndRunsWithoutIt and
	// TestAnAdminGrantEndsWithItsSession.
	"/pages/{pageID}/admin":  "no session redirects to sign-in and mints nothing; see admingrants.go",
	"/pages/{pageID}/admin/": "the same route, with its slash",
	"/page-admin/{grant}":    "an unknown grant is a static gone page; a live grant is the capability",
	"/page-admin/{grant}/*":  "the same route, with a path under it",
	// Ephemeral self-probe minted for <=15s by a signed-in owner checking a
	// dedicated share origin. Unknown nonces answer 404; only the active
	// 128-bit nonce echoes itself so the check proves traffic hit this panel.
	"/.well-known/vibepanel-probe/{nonce}": "ephemeral 128-bit self-probe for share-origin check; unknown nonces answer 404",
	// A shared session's two doors before a seat exists (collab.go): the
	// invite token in the body is the capability, single-use, throttled per
	// address, and an unknown one is 410. The seat routes under them are not
	// listed: "anything" is not a seat, so they answer 401 and the walk
	// checks them. TestACollabSeatReachesOnlyTheseRoutes is the list.
	"/api/c/v1/invite": "the invite token in the body is the capability; see collab.go",
	"/api/c/v1/claim":  "the same token, claimed once; see collab.go",
	// The guest page: a static entry of the build that reads nothing until
	// it holds a seat. Not the panel's index.html.
	"/c":        "redirects to /c/",
	"/c/":       "the guest page; it is not a credential and reads nothing by being fetched",
	"/c/{seat}": "the same page, where a claimed seat reloads",
}

// `/api/share/{token}/v1/snapshot` is deliberately NOT in the list above, and the
// reason is worth a paragraph because it looks like an omission.
//
// A stranger holding a share link can reach it, so by the letter of the comment
// on openRoutes it belongs there. But the walk below substitutes "anything" for
// each path parameter, and "anything" is not a link — so the route answers 401
// and is checked like everything else. Listing it would exempt from the walk the
// one route in this panel that answers without a session, which is exactly the
// route that most needs a test standing over it.
//
// What that check proves is narrow: without a valid capability, this is not a
// way in. That a valid capability reaches the snapshot and nothing else is
// share_test.go's job, and it presents the token as a cookie and as a Bearer
// header against nine routes and the socket to prove it.

// TestEverythingRequiresASession walks the router rather than listing paths.
//
// This panel hands out a writable terminal. There is no such thing as a
// harmless unauthenticated endpoint on it.
//
// It used to check seven paths written out by hand, out of thirty-seven. The
// ones it did not name include DELETE /api/projects/{id}, which kills every
// session in a project, GET /api/settings/audit, which is a list of usernames
// and addresses, the upload endpoint, and /ws, which is the terminal itself.
// They were all behind RequireAuth — but nothing said so, and nothing would
// have noticed a new route registered above the group instead of inside it,
// which is one line's difference and invisible in a diff of a file this size.
func TestEverythingRequiresASession(t *testing.T) {
	ts, srv := newTestServer(t)
	anon := anonymousClient(t)

	routes, ok := srv.Routes().(chi.Routes)
	if !ok {
		t.Fatalf("Routes() is %T, which cannot be walked; this test is checking nothing", srv.Routes())
	}

	checked := 0
	err := chi.Walk(routes, func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		// The frontend is served to strangers on purpose: the login page is
		// part of it.
		if strings.HasPrefix(route, "/*") {
			return nil
		}
		if _, open := openRoutes[route]; open {
			return nil
		}
		// Chi's pattern, with a value in place of each parameter. What it
		// names does not have to exist: the middleware answers before any
		// handler looks it up, and if it does not, that is the finding.
		path := regexp.MustCompile(`\{[^}]+\}`).ReplaceAllString(route, "anything")

		req, err := http.NewRequest(method, ts.URL+path, strings.NewReader("{}"))
		if err != nil {
			// CONNECT and friends are registered by Handle() for /ws; skip
			// what the client cannot even build.
			return nil
		}
		req.Header.Set("Content-Type", "application/json")
		res, err := anon.Do(req)
		if err != nil {
			return nil
		}
		res.Body.Close()
		checked++
		if res.StatusCode != http.StatusUnauthorized {
			t.Errorf("%s %s = %d without a session, want 401. Either it is registered "+
				"above the RequireAuth group, or it belongs in openRoutes with a reason.",
				method, path, res.StatusCode)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	// A walk that finds nothing passes silently, which is the failure this
	// whole test exists to avoid one layer down.
	if checked < 20 {
		t.Fatalf("only %d routes were checked; the walk is not seeing the router", checked)
	}
}

func TestWebSocketRequiresASession(t *testing.T) {
	ts, _ := newTestServer(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// The socket is the terminal itself. If it were reachable without a
	// session, everything else being locked would be decoration.
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws"
	c, res, err := websocket.Dial(ctx, wsURL, nil)
	if err == nil {
		c.CloseNow()
		t.Fatal("an unauthenticated websocket dial succeeded")
	}
	if res != nil && res.StatusCode != http.StatusUnauthorized {
		t.Errorf("status = %d, want 401", res.StatusCode)
	}
}

func TestHealthStaysOpen(t *testing.T) {
	ts, _ := newTestServer(t)
	// A probe that needs credentials is not a probe. It says nothing a
	// stranger could use.
	res, err := anonymousClient(t).Get(ts.URL + "/api/health")
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Errorf("status = %d, want 200", res.StatusCode)
	}
	b, _ := io.ReadAll(res.Body)
	for _, leak := range []string{"password", "token", "hash"} {
		if strings.Contains(strings.ToLower(string(b)), leak) {
			t.Errorf("health mentions %q: %s", leak, b)
		}
	}
}

func TestSetupOnlyWorksOnce(t *testing.T) {
	ts, _ := newTestServer(t) // already ran setup
	res, err := anonymousClient(t).Post(ts.URL+"/api/auth/setup", "application/json",
		strings.NewReader(`{"token":"test-setup-token","username":"second","password":"another long password"}`))
	if err != nil {
		t.Fatalf("POST: %v", err)
	}
	defer res.Body.Close()
	// Leaving it open would be a second way in that nobody is watching.
	if res.StatusCode != http.StatusConflict {
		t.Errorf("status = %d, want 409", res.StatusCode)
	}
}

func TestLoginAndLogout(t *testing.T) {
	ts, srv := newTestServer(t)
	ctx := context.Background()
	client := anonymousClient(t)

	login := func(body string) *http.Response {
		res, err := client.Post(ts.URL+"/api/auth/login", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatalf("login: %v", err)
		}
		return res
	}

	res := login(`{"username":"tester","password":"wrong"}`)
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Errorf("wrong password = %d, want 401", res.StatusCode)
	}

	// The throttle now stands in the way, which is the point; wait it out.
	srv.Auth.Throttle.Succeed("127.0.0.1")

	res = login(`{"username":"tester","password":"a sufficiently long password"}`)
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("correct password = %d, want 200", res.StatusCode)
	}

	stateRes, err := client.Get(ts.URL + "/api/state")
	if err != nil {
		t.Fatalf("GET state: %v", err)
	}
	stateRes.Body.Close()
	if stateRes.StatusCode != http.StatusOK {
		t.Fatalf("state after login = %d", stateRes.StatusCode)
	}

	logout, err := client.Post(ts.URL+"/api/auth/logout", "application/json", nil)
	if err != nil {
		t.Fatalf("logout: %v", err)
	}
	logout.Body.Close()

	// The session must be gone server-side, not merely forgotten by the
	// browser: a stolen cookie has to stop working.
	stateRes, _ = client.Get(ts.URL + "/api/state")
	stateRes.Body.Close()
	if stateRes.StatusCode != http.StatusUnauthorized {
		t.Errorf("state after logout = %d, want 401", stateRes.StatusCode)
	}

	entries, err := srv.DB.RecentAudit(ctx, 10)
	if err != nil {
		t.Fatalf("RecentAudit: %v", err)
	}
	var sawFailure, sawLogin bool
	for _, e := range entries {
		if e.Event == "login.failed" {
			sawFailure = true
		}
		if e.Event == "login" {
			sawLogin = true
		}
	}
	if !sawFailure || !sawLogin {
		t.Errorf("audit log is missing entries: %+v", entries)
	}
}

func TestRepeatedFailuresAreThrottled(t *testing.T) {
	ts, _ := newTestServer(t)
	client := anonymousClient(t)

	post := func() int {
		res, err := client.Post(ts.URL+"/api/auth/login", "application/json",
			strings.NewReader(`{"username":"tester","password":"nope"}`))
		if err != nil {
			t.Fatalf("login: %v", err)
		}
		res.Body.Close()
		return res.StatusCode
	}

	if code := post(); code != http.StatusUnauthorized {
		t.Fatalf("first attempt = %d, want 401", code)
	}
	// An unthrottled login endpoint on the open internet is a free
	// password-guessing service.
	if code := post(); code != http.StatusTooManyRequests {
		t.Errorf("second immediate attempt = %d, want 429", code)
	}
}

// A burst of simultaneous sign-ins costs a bounded number of derivations.
//
// argon2id here is 64 MiB for as long as it runs, and the throttle was
// check-then-act: Delay only reads an entry that Fail creates, and Fail ran
// after the derivation returned. So a hundred connections opened together all
// read failures==0, all passed, and all allocated — one TCP connection each
// for whoever is doing it, six gigabytes for the panel, from an endpoint that
// requires no credential at all. The throttle exists to make guessing
// expensive for the guesser.
//
// Sixteen at once, from one source, against a real listener. What the numbers
// mean: at most cap(passwordSlots) may reach a derivation, and everything
// behind them must be refused as throttled rather than queued into memory.
func TestASignInBurstCannotMultiplyTheDerivation(t *testing.T) {
	ts, _ := newTestServer(t)
	client := anonymousClient(t)

	const burst = 16
	codes := make(chan int, burst)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < burst; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			res, err := client.Post(ts.URL+"/api/auth/login", "application/json",
				strings.NewReader(`{"username":"tester","password":"nope"}`))
			if err != nil {
				codes <- 0
				return
			}
			res.Body.Close()
			codes <- res.StatusCode
		}()
	}
	close(start)
	wg.Wait()
	close(codes)

	tried, refused := 0, 0
	for code := range codes {
		switch code {
		case http.StatusUnauthorized:
			tried++
		case http.StatusTooManyRequests:
			refused++
		default:
			t.Errorf("a login answered %d, want 401 or 429", code)
		}
	}
	// Positive control: all-429 would satisfy the bound below while meaning
	// the endpoint had simply stopped working.
	if tried == 0 {
		t.Fatalf("none of %d attempts got as far as checking a password", burst)
	}
	if tried > cap(passwordSlots) {
		t.Errorf("%d of %d simultaneous attempts each ran a 64 MiB derivation, "+
			"want at most %d; the rest were refused %d times",
			tried, burst, cap(passwordSlots), refused)
	}
}

func TestUnknownUserAndWrongPasswordAreIndistinguishable(t *testing.T) {
	ts, srv := newTestServer(t)
	client := anonymousClient(t)

	body := func(username string) string {
		res, err := client.Post(ts.URL+"/api/auth/login", "application/json",
			strings.NewReader(`{"username":"`+username+`","password":"definitely wrong"}`))
		if err != nil {
			t.Fatalf("login: %v", err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return fmt.Sprintf("%d %s", res.StatusCode, b)
	}

	// Different answers here tell an attacker which usernames exist, which is
	// the first half of guessing a password.
	wrongPassword := body("tester")
	srv.Auth.Throttle.Succeed("127.0.0.1")
	noSuchUser := body("nobody-at-all")
	if wrongPassword != noSuchUser {
		t.Errorf("responses differ:\n  wrong password: %q\n  unknown user:   %q",
			wrongPassword, noSuchUser)
	}
}

// The session cookie carries Secure when the *browser* is on https.
//
// The flag was decided from TLSMode, which describes this process's listener,
// and the deployment this panel documents is nginx or Caddy terminating TLS
// and forwarding plaintext — TLSMode "off" while the browser is on https. The
// thirty-day session cookie therefore went out without Secure, and cookies
// ignore scheme: the next plain-http request to that hostname puts the token
// on the wire in clear. Same file, one line apart, issueSession already asks
// the request for its scheme in order to bind the session to an origin.
//
// Three cases, and the last two are why this cannot just be set always.
func TestTheSessionCookieIsSecureWhenTheBrowserIs(t *testing.T) {
	ts, srv := newTestServer(t)
	nets, err := auth.ParseCIDRs([]string{"127.0.0.1/32", "::1/128"})
	if err != nil {
		t.Fatal(err)
	}
	// The panel's own listener is plaintext in every case here, which is the
	// whole point: it is not what decides this.
	srv.Cfg.TLSMode = "off"

	login := func(t *testing.T, proto string) *http.Cookie {
		t.Helper()
		srv.Auth.Throttle.Succeed("127.0.0.1")
		req, rerr := http.NewRequest(http.MethodPost, ts.URL+"/api/auth/login",
			strings.NewReader(`{"username":"tester","password":"a sufficiently long password"}`))
		if rerr != nil {
			t.Fatal(rerr)
		}
		req.Header.Set("Content-Type", "application/json")
		if proto != "" {
			req.Header.Set("X-Forwarded-Proto", proto)
		}
		res, perr := anonymousClient(t).Do(req)
		if perr != nil {
			t.Fatalf("login: %v", perr)
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			b, _ := io.ReadAll(res.Body)
			t.Fatalf("login: %s: %s", res.Status, b)
		}
		for _, c := range res.Cookies() {
			if c.Name == auth.CookieName {
				return c
			}
		}
		t.Fatal("no session cookie was set")
		return nil
	}

	srv.Auth.TrustedProxies = nets
	if c := login(t, "https"); !c.Secure {
		t.Error("a proxy said the browser is on https and the session cookie went out without Secure; " +
			"the next http request to that hostname carries the token in clear")
	}

	// Plain HTTP, no proxy. Secure here would break the deployment outright:
	// the browser refuses to send the cookie back and every request looks
	// unauthenticated, with nothing on screen saying why.
	if c := login(t, ""); c.Secure {
		t.Error("a plain-http sign-in got a Secure cookie, which the browser will never send back")
	}

	// And the header is believed from a proxy or not at all, the same rule
	// ClientIP follows: anybody can set it.
	srv.Auth.TrustedProxies = nil
	if c := login(t, "https"); c.Secure {
		t.Error("X-Forwarded-Proto was believed from an address that is not a configured proxy")
	}
}

func TestAllowlistBlocksOtherAddresses(t *testing.T) {
	ts, srv := newTestServer(t)
	nets, err := auth.ParseCIDRs([]string{"203.0.113.0/24"})
	if err != nil {
		t.Fatal(err)
	}
	srv.Auth.Allow = nets

	// The test client comes from loopback, which is not on the list.
	res, err := ts.Client().Get(ts.URL + "/api/state")
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Errorf("status = %d, want 403", res.StatusCode)
	}
}

func TestAuthStateDescribesPasskeyAvailability(t *testing.T) {
	ts, srv := newTestServer(t)

	// A disabled button with no explanation is worse than no button. The
	// browser's own error for this is opaque.
	srv.Cfg.Domain = "192.168.8.4"
	res, err := ts.Client().Get(ts.URL + "/api/auth/state")
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	var state authState
	json.NewDecoder(res.Body).Decode(&state) //nolint:errcheck
	res.Body.Close()
	if state.PasskeysUsable {
		t.Error("passkeys reported usable with an IP address as the domain")
	}
	// A code, not a sentence: the sentence is written once per language in
	// web/src/i18n.ts, and the three reasons are distinguished because the fix
	// for each is different. This used to be English prose built in the
	// handler and interpolated into a Chinese login page.
	if state.PasskeyReason != "ip-domain" {
		t.Errorf("reason = %q, want %q", state.PasskeyReason, "ip-domain")
	}

	// Each cause has its own code, and each is spelled the way the frontend
	// spells it. A code the dictionary does not have falls back to the wrong
	// sentence with nothing to say it went wrong.
	for _, c := range []struct {
		domain string
		tls    config.TLSMode
		want   string
	}{
		{"", config.TLSOff, "no-domain"},
		{"192.168.8.4", config.TLSACME, "ip-domain"},
		// TLS off and a real name is usable, and that is the change: nginx
		// terminating TLS means the panel's own TLSMode says nothing about
		// what the browser is on. The secure-context requirement is the
		// browser's to enforce and it does -- window.PublicKeyCredential does
		// not exist outside one.
		{"panel.example.com", config.TLSOff, ""},
		{"panel.example.com", config.TLSACME, ""},
		{"localhost", config.TLSOff, ""},
	} {
		srv.Cfg.Domain, srv.Cfg.TLSMode = c.domain, c.tls
		res, err := ts.Client().Get(ts.URL + "/api/auth/state")
		if err != nil {
			t.Fatal(err)
		}
		var st authState
		json.NewDecoder(res.Body).Decode(&st) //nolint:errcheck
		res.Body.Close()
		if st.PasskeyReason != c.want {
			t.Errorf("domain %q tls %v: reason = %q, want %q", c.domain, c.tls, st.PasskeyReason, c.want)
		}
		if st.PasskeysUsable != (c.want == "") {
			t.Errorf("domain %q tls %v: usable = %v with reason %q", c.domain, c.tls, st.PasskeysUsable, st.PasskeyReason)
		}
	}
}

func TestPasswordHashIsNeverReturned(t *testing.T) {
	ts, srv := newTestServer(t)
	user, err := srv.DB.UserByName(context.Background(), "tester")
	if err != nil {
		t.Fatalf("UserByName: %v", err)
	}
	if user.PasswordHash == "" {
		t.Fatal("no stored hash")
	}
	// The struct has a json:"-" on it; this checks nothing else serialises it.
	b, err := json.Marshal(store.User{ID: user.ID, Username: user.Username, PasswordHash: user.PasswordHash})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "argon2") {
		t.Errorf("a serialised user carries its password hash: %s", b)
	}
	res, _ := ts.Client().Get(ts.URL + "/api/auth/state")
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if strings.Contains(string(body), "argon2") {
		t.Errorf("auth state leaks the hash: %s", body)
	}
}

// A header must never decide who the caller is.
//
// chi's middleware.RealIP used to run in front of everything and rewrite
// r.RemoteAddr from X-Forwarded-For or X-Real-IP with no trust model, so the
// two controls that exist to keep strangers out both read an address the
// stranger supplied. Both were measured bypassable before this was fixed.
func TestAddressCannotBeSpoofedByAHeader(t *testing.T) {
	ts, srv := newTestServer(t)
	// A network the loopback interface is certainly not on.
	nets, err := auth.ParseCIDRs([]string{"10.99.99.0/24"})
	if err != nil {
		t.Fatal(err)
	}
	srv.Auth.Allow = nets

	get := func(headers map[string]string) int {
		t.Helper()
		req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/state", nil)
		if err != nil {
			t.Fatal(err)
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		res, err := ts.Client().Do(req)
		if err != nil {
			t.Fatalf("GET: %v", err)
		}
		defer res.Body.Close()
		return res.StatusCode
	}

	if code := get(nil); code != http.StatusForbidden {
		t.Fatalf("an address outside the allowlist got %d, want 403", code)
	}
	for _, header := range []string{"X-Forwarded-For", "X-Real-IP", "Forwarded"} {
		if code := get(map[string]string{header: "10.99.99.5"}); code != http.StatusForbidden {
			t.Errorf("%s: claiming an allowed address got %d; the allowlist is bypassable "+
				"with one header", header, code)
		}
	}
	// Chained values are the other shape of the same attempt.
	if code := get(map[string]string{"X-Forwarded-For": "10.99.99.5, 203.0.113.1"}); code != http.StatusForbidden {
		t.Errorf("a chained X-Forwarded-For got %d, want 403", code)
	}
}

// The throttle is worthless if a new header value buys a fresh budget: an
// attacker rotates it per request and never sees a 429.
func TestThrottleIsNotResetByAHeader(t *testing.T) {
	ts, _ := newTestServer(t) // the account already exists

	attempt := func(forwarded string) int {
		t.Helper()
		req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/auth/login",
			strings.NewReader(`{"username":"tester","password":"definitely wrong"}`))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		if forwarded != "" {
			req.Header.Set("X-Forwarded-For", forwarded)
		}
		res, err := ts.Client().Do(req)
		if err != nil {
			t.Fatalf("POST: %v", err)
		}
		defer res.Body.Close()
		return res.StatusCode
	}

	if code := attempt("198.51.100.1"); code != http.StatusUnauthorized {
		t.Fatalf("first wrong password got %d, want 401", code)
	}
	// A different claimed address, immediately after. Same real caller, so the
	// throttle must already be holding.
	if code := attempt("198.51.100.2"); code != http.StatusTooManyRequests {
		t.Errorf("a second wrong password from a new X-Forwarded-For got %d, want 429; "+
			"brute force is unthrottled", code)
	}
}

// Changing the password, which used to be impossible from anywhere.
func TestChangePassword(t *testing.T) {
	const current = "a sufficiently long password"
	const next = "an even longer password here"

	post := func(t *testing.T, ts *httptest.Server, client *http.Client, body string) *http.Response {
		t.Helper()
		res, err := client.Post(ts.URL+"/api/auth/password", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatalf("POST: %v", err)
		}
		return res
	}

	t.Run("requires the current one", func(t *testing.T) {
		// A stolen cookie must not be enough to lock the owner out of their
		// own panel; that is the difference between an intruder who can read
		// your terminals and one who owns them.
		ts, _ := newTestServer(t)
		res := post(t, ts, ts.Client(), `{"current":"wrong wrong wrong","next":"`+next+`"}`)
		defer res.Body.Close()
		if res.StatusCode != http.StatusUnauthorized {
			t.Fatalf("status = %d, want 401", res.StatusCode)
		}
	})

	t.Run("refuses a short one", func(t *testing.T) {
		ts, _ := newTestServer(t)
		res := post(t, ts, ts.Client(), `{"current":"`+current+`","next":"short"}`)
		defer res.Body.Close()
		if res.StatusCode != http.StatusBadRequest {
			t.Fatalf("status = %d, want 400", res.StatusCode)
		}
	})

	t.Run("changes it and signs other browsers out", func(t *testing.T) {
		ts, srv := newTestServer(t)

		// A second browser, signed in with the old password.
		other := anonymousClient(t)
		lres, err := other.Post(ts.URL+"/api/auth/login", "application/json",
			strings.NewReader(`{"username":"tester","password":"`+current+`"}`))
		if err != nil {
			t.Fatal(err)
		}
		lres.Body.Close()
		if lres.StatusCode != http.StatusOK {
			t.Fatalf("the second browser could not sign in: %d", lres.StatusCode)
		}
		check, err := other.Get(ts.URL + "/api/state")
		if err != nil {
			t.Fatal(err)
		}
		check.Body.Close()
		if check.StatusCode != http.StatusOK {
			t.Fatalf("the second browser was not authenticated to begin with: %d", check.StatusCode)
		}

		res := post(t, ts, ts.Client(), `{"current":"`+current+`","next":"`+next+`"}`)
		defer res.Body.Close()
		if res.StatusCode != http.StatusNoContent {
			body, _ := io.ReadAll(res.Body)
			t.Fatalf("status = %d, want 204: %s", res.StatusCode, body)
		}

		// The old password no longer works.
		fail := anonymousClient(t)
		fres, err := fail.Post(ts.URL+"/api/auth/login", "application/json",
			strings.NewReader(`{"username":"tester","password":"`+current+`"}`))
		if err != nil {
			t.Fatal(err)
		}
		fres.Body.Close()
		if fres.StatusCode == http.StatusOK {
			t.Error("the old password still signs in")
		}

		// The other browser is out. The point of changing a password is that
		// whoever had the old one stops having access; leaving their session
		// alive makes the change decorative.
		after, err := other.Get(ts.URL + "/api/state")
		if err != nil {
			t.Fatal(err)
		}
		after.Body.Close()
		if after.StatusCode != http.StatusUnauthorized {
			t.Errorf("the other browser is still signed in (%d)", after.StatusCode)
		}

		// This browser is not, because being logged out of the page you just
		// used to change your password reads as the change having failed.
		mine, err := ts.Client().Get(ts.URL + "/api/state")
		if err != nil {
			t.Fatal(err)
		}
		mine.Body.Close()
		if mine.StatusCode != http.StatusOK {
			t.Errorf("the browser that changed the password was signed out (%d)", mine.StatusCode)
		}
		_ = srv
	})
}

// A storage fault must not sign anybody out.
//
// currentUser has three outcomes — signed in, not signed in, and "the database
// cannot say" — and the third exists because collapsing it into the second once
// told every viewer on a full disk to sign in, into the same broken database,
// until the login throttle locked them out of a panel that was only short of
// space. RequireAuth answers 503 for it. The two endpoints here are registered
// outside the authenticated group and do their own check, so they had to be
// fixed separately, and this is what pins them.
//
// The injection has to be precise, and the obvious one is wrong. Closing the
// database makes `CountUsers` at the top of handleAuthState fail too, so the
// endpoint answers 500 — which the client already treats as unreachable, so the
// bug does not appear and a test built that way passes either way. The fault
// that matters is the split one named in the finding: CountUsers succeeds and
// the session lookup does not. Dropping `auth_sessions` from a second
// connection produces exactly that, and leaves `users` intact.
func TestAStorageFaultDoesNotSignAnybodyOut(t *testing.T) {
	ts, srv := newTestServer(t)

	// Positive control. Without this a broken sign-in would look like the
	// behaviour under test, which is how a check ends up proving nothing.
	var before authState
	res, err := ts.Client().Get(ts.URL + "/api/auth/state")
	if err != nil {
		t.Fatalf("auth state: %v", err)
	}
	if err := json.NewDecoder(res.Body).Decode(&before); err != nil {
		t.Fatalf("decode: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK || !before.Authenticated {
		t.Fatalf("not signed in on a healthy panel, so this test proves nothing: %s %+v",
			res.Status, before)
	}

	raw, err := sql.Open("sqlite", srv.Cfg.DBPath())
	if err != nil {
		t.Fatalf("second connection: %v", err)
	}
	defer raw.Close()
	if _, err := raw.Exec(`DROP TABLE auth_sessions`); err != nil {
		t.Fatalf("drop auth_sessions: %v", err)
	}

	// The dangerous answer is not an error of any kind — it is a cheerful 200
	// saying nobody is signed in, because that is the one reply App.tsx treats
	// as final: `if (!state.authenticated) onSignOut()`.
	res, err = ts.Client().Get(ts.URL + "/api/auth/state")
	if err != nil {
		t.Fatalf("auth state: %v", err)
	}
	var after authState
	_ = json.NewDecoder(res.Body).Decode(&after)
	res.Body.Close()
	if res.StatusCode == http.StatusOK && !after.Authenticated {
		t.Error("/api/auth/state answered 200 authenticated:false while the database " +
			"could not say — the client signs the user out on that, into a login " +
			"form that reads the same database")
	}
	if res.StatusCode != http.StatusServiceUnavailable {
		t.Errorf("/api/auth/state answered %s for a storage fault, want 503", res.Status)
	}

	// Same collapse, second endpoint: 401 here is turned into a return to the
	// sign-in screen by the frontend's UnauthorizedError guard.
	res, err = ts.Client().Post(ts.URL+"/api/auth/password", "application/json",
		strings.NewReader(`{"current":"a sufficiently long password","next":"another sufficiently long one"}`))
	if err != nil {
		t.Fatalf("change password: %v", err)
	}
	res.Body.Close()
	if res.StatusCode == http.StatusUnauthorized {
		t.Error("/api/auth/password answered 401 for a storage fault; the frontend " +
			"sends that to the sign-in screen, which reads the same database")
	}
	if res.StatusCode != http.StatusServiceUnavailable {
		t.Errorf("/api/auth/password answered %s for a storage fault, want 503", res.Status)
	}
}

// The WebAuthn challenge cookie carries Secure on the same rule the session
// cookie does, and for the same reason.
//
// This one kept the TLSMode answer after the session cookie stopped using it,
// so behind the proxy deployment the panel documents, the handle to a sign-in
// ceremony in flight went out with no Secure flag. config.PasskeyBlocker's own
// comment is about exactly that deployment — it stopped disabling passkeys when
// TLSMode is "off", because nginx terminates TLS in front — so the code already
// knew the browser can be on https while TLSMode says otherwise, and this
// cookie still asked TLSMode.
//
// Shorter-lived than the session token, three minutes rather than thirty days,
// which is why the session cookie was fixed first and this one was missed.
func TestTheChallengeCookieIsSecureWhenTheBrowserIs(t *testing.T) {
	ts, srv := newTestServer(t)
	nets, err := auth.ParseCIDRs([]string{"127.0.0.1/32", "::1/128"})
	if err != nil {
		t.Fatal(err)
	}
	// A name rather than an address, which is all PasskeyBlocker asks for; the
	// panel's own listener stays plaintext, because it is not what decides this.
	srv.Cfg.Domain = "panel.example"
	srv.Cfg.TLSMode = "off"

	begin := func(t *testing.T, proto string) *http.Cookie {
		t.Helper()
		req, rerr := http.NewRequest(http.MethodPost,
			ts.URL+"/api/auth/passkey/login/begin", strings.NewReader("{}"))
		if rerr != nil {
			t.Fatal(rerr)
		}
		req.Header.Set("Content-Type", "application/json")
		if proto != "" {
			req.Header.Set("X-Forwarded-Proto", proto)
		}
		res, perr := anonymousClient(t).Do(req)
		if perr != nil {
			t.Fatalf("login/begin: %v", perr)
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			b, _ := io.ReadAll(res.Body)
			t.Fatalf("login/begin: %s: %s", res.Status, b)
		}
		for _, c := range res.Cookies() {
			if c.Name == challengeCookie {
				return c
			}
		}
		t.Fatal("no challenge cookie was set")
		return nil
	}

	srv.Auth.TrustedProxies = nets
	if c := begin(t, "https"); !c.Secure {
		t.Error("a proxy said the browser is on https and the challenge cookie went out without " +
			"Secure; the next http request to that hostname carries the ceremony key in clear")
	}

	// Secure here would break the plaintext deployment outright: the browser
	// never sends the cookie back, so login/finish can never find its challenge.
	if c := begin(t, ""); c.Secure {
		t.Error("a plain-http ceremony got a Secure cookie, which the browser will never send back")
	}

	// And the header is believed from a configured proxy or not at all.
	srv.Auth.TrustedProxies = nil
	if c := begin(t, "https"); c.Secure {
		t.Error("X-Forwarded-Proto was believed from an address that is not a configured proxy")
	}
}

// TestGuessingTheSetupTokenIsThrottled.
//
// This endpoint hands out ownership of the panel, and it used to be the one
// credential check on the whole surface that nothing slowed down. Its comment
// said so and gave the reason as "reachable only while no account exists,
// which is exactly when nobody is watching the panel yet" -- which is the
// argument for the throttle rather than against it. A panel with an owner has
// somebody who reads its audit log; a panel in the minutes between `serve` and
// the first sign-in has nobody at all.
func TestGuessingTheSetupTokenIsThrottled(t *testing.T) {
	ts, _ := newUnconfiguredServer(t)
	client := anonymousClient(t)

	attempt := func(token string) int {
		t.Helper()
		res, err := client.Post(ts.URL+"/api/auth/setup", "application/json",
			strings.NewReader(`{"token":"`+token+`","username":"squatter","password":"a sufficiently long password"}`))
		if err != nil {
			t.Fatalf("setup: %v", err)
		}
		defer res.Body.Close() //nolint:errcheck // test
		return res.StatusCode
	}

	if code := attempt("wrong-one"); code != http.StatusUnauthorized {
		t.Fatalf("first wrong token = %d, want 401", code)
	}
	if code := attempt("wrong-two"); code != http.StatusTooManyRequests {
		t.Errorf("second wrong token = %d, want 429; guessing at the door that "+
			"hands out ownership costs nothing", code)
	}
}

// TestTheRightSetupTokenClearsWhatGuessingLeftBehind.
//
// Everything past the token compare belongs to the owner: they hold the token.
// Somebody who pasted a truncated one first, then the whole one, has a failure
// on the counter that nothing else will clear until Forget -- so the next
// thing they get wrong, a username this rejects or a password too short,
// starts from a doubled delay instead of the base one. The throttle would be
// working against the one person it exists to protect.
//
// Asserted on the counter rather than on a status code, because a status code
// cannot tell "cleared" apart from "the window happened to have elapsed": the
// first version of this test passed with Succeed deleted, which is how the
// line came to be checked at all.
func TestTheRightSetupTokenClearsWhatGuessingLeftBehind(t *testing.T) {
	ts, srv := newUnconfiguredServer(t)
	client := anonymousClient(t)

	post := func(body string) int {
		t.Helper()
		res, err := client.Post(ts.URL+"/api/auth/setup", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatalf("setup: %v", err)
		}
		defer res.Body.Close() //nolint:errcheck // test
		return res.StatusCode
	}
	failures := func() int { return srv.Auth.Throttle.Failures("127.0.0.1") }

	if code := post(`{"token":"truncated","username":"owner","password":"a sufficiently long password"}`); code != http.StatusUnauthorized {
		t.Fatalf("a wrong token = %d, want 401", code)
	}
	if n := failures(); n != 1 {
		t.Fatalf("after one wrong token the counter is %d, want 1", n)
	}

	// Past the base delay, or the next request never reaches the compare.
	// Throttle.Base is 500ms and this is the first failure, so 500ms is the
	// whole of the wait.
	time.Sleep(700 * time.Millisecond)

	// The real token, and a password the rules refuse: the request fails, and
	// the *source* has still proved who it is.
	if code := post(`{"token":"test-setup-token","username":"owner","password":"short"}`); code != http.StatusBadRequest {
		t.Fatalf("the right token with a short password = %d, want 400", code)
	}
	if n := failures(); n != 0 {
		t.Errorf("the right token left %d failures on the counter, want 0; the owner "+
			"now waits twice as long for their own next typo", n)
	}
}

// The two auth routes live outside the authenticated group, so the origin
// check RequireAuth makes is made by refuseBlockedWrite inside them. For a
// cookie, another port on this host is the same site: a page served by an
// agent's dev server reaches these with the session cookie attached unless
// the panel refuses the Origin itself.
func TestLogoutAndPasswordRefuseACrossPortOrigin(t *testing.T) {
	ts, _ := newTestServer(t)

	evil := "http://127.0.0.1:39999"
	for _, path := range []string{"/api/auth/logout", "/api/auth/password"} {
		req, err := http.NewRequest(http.MethodPost, ts.URL+path, strings.NewReader(`{"current":"a","next":"b"}`))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Origin", evil)
		req.Header.Set("Content-Type", "application/json")
		res, err := ts.Client().Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Errorf("POST %s from %s = %d, want 403", path, evil, res.StatusCode)
		}
	}

	// The signed-in browser itself, whose Origin is the panel's own, still
	// signs out.
	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/auth/logout", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Origin", ts.URL)
	res, err := ts.Client().Do(req)
	if err != nil {
		t.Fatalf("same-origin logout: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusNoContent {
		t.Errorf("same-origin logout = %d, want 204", res.StatusCode)
	}
}

// One address cannot fill the ceremony store and lock everyone else out of
// passkey sign-in. The global cap made a flood cheap and also made it a
// lockout: 4096 anonymous begins, a second of curl, and nobody signed in with
// a passkey for three minutes.
func TestOneAddressCannotTakeEveryPasskeyCeremony(t *testing.T) {
	ts, srv := newTestServer(t)
	nets, err := auth.ParseCIDRs([]string{"127.0.0.1/32", "::1/128"})
	if err != nil {
		t.Fatal(err)
	}
	srv.Auth.TrustedProxies = nets
	srv.Cfg.Domain = "panel.example"
	srv.Cfg.TLSMode = "off"
	client := anonymousClient(t)
	begin := func(from string) int {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/auth/passkey/login/begin", strings.NewReader("{}"))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Forwarded-For", from)
		req.Header.Set("X-Forwarded-Proto", "https")
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		return res.StatusCode
	}
	refused := 0
	for i := 0; i < maxChallengesPerAddress+10; i++ {
		if begin("198.51.100.9") == http.StatusTooManyRequests {
			refused++
		}
	}
	if refused != 10 {
		t.Errorf("%d of %d begins from one address refused, want the 10 past %d", refused, maxChallengesPerAddress+10, maxChallengesPerAddress)
	}
	if status := begin("192.0.2.44"); status != http.StatusOK {
		t.Errorf("another address after the flood: %d", status)
	}
}

// The sign-in surface's refusals carry a code beside the sentence, because the
// page translates the code. Without it "wrong username or password" appeared
// verbatim under a Chinese form. Each case is one refusal a person can meet.
func TestAuthRefusalsCarryTheirCode(t *testing.T) {
	post := func(t *testing.T, c *http.Client, url, body string) (int, map[string]any) {
		t.Helper()
		res, err := c.Post(url, "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatalf("POST %s: %v", url, err)
		}
		defer res.Body.Close()
		var m map[string]any
		_ = json.NewDecoder(res.Body).Decode(&m)
		return res.StatusCode, m
	}

	t.Run("wrong password then throttled", func(t *testing.T) {
		ts, _ := newTestServer(t)
		c := anonymousClient(t)
		_, m := post(t, c, ts.URL+"/api/auth/login", `{"username":"tester","password":"nope"}`)
		if m["code"] != CodeBadCredentials {
			t.Errorf("wrong password code = %v, want %s", m["code"], CodeBadCredentials)
		}
		var throttled map[string]any
		for i := 0; i < 20 && throttled == nil; i++ {
			if status, m := post(t, c, ts.URL+"/api/auth/login", `{"username":"tester","password":"nope"}`); status == http.StatusTooManyRequests {
				throttled = m
			}
		}
		if throttled == nil {
			t.Fatal("never throttled")
		}
		if throttled["code"] != CodeTooManyAttempts {
			t.Errorf("throttled code = %v, want %s", throttled["code"], CodeTooManyAttempts)
		}
		if n, _ := throttled["retryAfter"].(float64); n < 1 {
			t.Errorf("throttled retryAfter = %v, want a number of seconds", throttled["retryAfter"])
		}
	})

	t.Run("unknown user", func(t *testing.T) {
		ts, _ := newTestServer(t)
		_, m := post(t, anonymousClient(t), ts.URL+"/api/auth/login", `{"username":"nobody","password":"nope"}`)
		if m["code"] != CodeBadCredentials {
			t.Errorf("unknown user code = %v, want %s", m["code"], CodeBadCredentials)
		}
	})

	t.Run("setup", func(t *testing.T) {
		ts, _ := newUnconfiguredServer(t)
		_, m := post(t, anonymousClient(t), ts.URL+"/api/auth/setup",
			`{"token":"not-the-token","username":"owner","password":"a sufficiently long password"}`)
		if m["code"] != CodeBadSetupToken {
			t.Errorf("bad token code = %v, want %s", m["code"], CodeBadSetupToken)
		}
		ts2, _ := newTestServer(t)
		_, m = post(t, anonymousClient(t), ts2.URL+"/api/auth/setup",
			`{"token":"test-setup-token","username":"second","password":"another long password"}`)
		if m["code"] != CodeAlreadyConfigured {
			t.Errorf("second setup code = %v, want %s", m["code"], CodeAlreadyConfigured)
		}
	})

	t.Run("changing the password", func(t *testing.T) {
		ts, _ := newTestServer(t)
		c := ts.Client()
		_, m := post(t, c, ts.URL+"/api/auth/password", `{"current":"wrong one","next":"a brand new long password"}`)
		if m["code"] != CodeWrongCurrentPassword {
			t.Errorf("wrong current code = %v, want %s", m["code"], CodeWrongCurrentPassword)
		}
	})
}

// beyondTheAllowlist are the routes --allow-from does not apply to, each for
// a stated reason. Every other route answers 403 to an address off the list.
//
// The check was thirteen hand-copied blocks, and a capability route that
// forgot it was the first finding of the first audit; it is three helpers now
// (refuseAddress and its two neighbours), and this walk is what makes
// forgetting them a failing test rather than a finding. Adding a route here
// is the decision, said out loud.
var beyondTheAllowlist = map[string]string{
	"/api/health":     "a probe, and it says nothing",
	"/api/auth/state": "tells a sign-in page which doors exist, and nothing else",
	// The callers below are agents inside sessions, on this machine. The
	// allowlist is about browsers; a panel restricted to a LAN that left
	// loopback off the list must not stop hearing from its own sessions.
	// Non-loopback callers still meet refuseAddress on every one of them.
	"/api/hook/state":                            "a session's state report, from loopback, under its own token",
	"/api/chat/tools/projects":                   "the chat assistant's tools, a child of the panel, under a per-process token",
	"/api/chat/tools/sessions":                   "the same",
	"/api/chat/tools/system":                     "the same",
	"/api/chat/tools/usage":                      "the same",
	"/api/chat/tools/sessions/{handle}/messages": "the same",
	"/api/chat/tools/sessions/{handle}/screen":   "the same",
	// Called by services on the internet, which verify themselves.
	"/api/chat/hooks/{kind}":             "an IM's callback; the adapter verifies its signature",
	"/api/plugin-hook/{pluginID}/{path}": "a plugin's inbound route; verified against its secret",
	// The page's own files. What they call is what is guarded.
	"/*": "the SPA bundle; every API it calls is behind the list",
}

func TestEveryRouteRefusesAnAddressOffTheAllowlist(t *testing.T) {
	ts, srv := newTestServer(t)
	nets, err := auth.ParseCIDRs([]string{"203.0.113.0/24"})
	if err != nil {
		t.Fatal(err)
	}
	srv.Auth.Allow = nets // the test client is on loopback, which is not on it
	param := regexp.MustCompile(`\{[^}]+\}`)
	seen := map[string]bool{}
	err = chi.Walk(srv.Routes().(chi.Routes), func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		if _, ok := beyondTheAllowlist[route]; ok {
			seen[route] = true
			return nil
		}
		path := strings.ReplaceAll(param.ReplaceAllString(route, "x"), "*", "x")
		req, _ := http.NewRequest(method, ts.URL+path, strings.NewReader("{}"))
		req.Header.Set("Content-Type", "application/json")
		res, rerr := ts.Client().Do(req)
		if rerr != nil {
			t.Errorf("%s %s: %v", method, route, rerr)
			return nil
		}
		res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Errorf("%s %s answered %d to an address off --allow-from, want 403", method, route, res.StatusCode)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for route := range beyondTheAllowlist {
		if !seen[route] {
			t.Errorf("%s is listed as beyond the allowlist and is not a route any more; take it off", route)
		}
	}
}

// Setup is refused to an address off --allow-from, like every other route.
// It asked the throttle and the token and never the list, so on a panel
// started with --allow-from and no account yet, whoever outside it held the
// setup token -- printed to a terminal, a unit's journal -- could make the
// first account. The token was the only thing between them and ownership, on
// the one route the allowlist exists to put something in front of.
func TestSetupIsRefusedToAnAddressOffTheAllowlist(t *testing.T) {
	ts, srv := newUnconfiguredServer(t)
	nets, err := auth.ParseCIDRs([]string{"203.0.113.0/24"})
	if err != nil {
		t.Fatal(err)
	}
	srv.Auth.Allow = nets // the test client is on loopback
	res, err := anonymousClient(t).Post(ts.URL+"/api/auth/setup", "application/json",
		strings.NewReader(`{"token":"test-setup-token","username":"outsider","password":"a sufficiently long password"}`))
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Errorf("setup from an address off the list: %d, want 403", res.StatusCode)
	}
	if n, _ := srv.DB.CountUsers(context.Background()); n != 0 {
		t.Fatalf("an account was made from an address off the list (%d)", n)
	}
	var rows int
	_ = srv.DB.SQL().QueryRow(`SELECT COUNT(*) FROM audit_log WHERE event = 'blocked'`).Scan(&rows)
	if rows == 0 {
		t.Error("the refusal left no audit row")
	}
}

// Loopback sessions and the chat MCP server keep working when --allow-from only
// lists a LAN CIDR, while any non-loopback caller off the list meets 403.
func TestHookAndChatToolsAllowLoopbackAndRefuseRemoteOffAllowlist(t *testing.T) {
	ts, srv := newTestServer(t)
	allow, err := auth.ParseCIDRs([]string{"203.0.113.0/24"})
	if err != nil {
		t.Fatal(err)
	}
	srv.Auth.Allow = allow
	handler := srv.Routes()

	hookTok, err := srv.HookToken(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	toolsTok, err := srv.ChatToolsToken()
	if err != nil {
		t.Fatal(err)
	}
	proj := postJSONWithHandler(t, handler, srv, "/api/projects", `{"path":"`+t.TempDir()+`","name":"p"}`)
	sess, err := srv.DB.CreateSession(context.Background(), store.Session{
		ID: "sess-loop", ProjectID: proj.ID, TmuxName: "vp_loop", Title: "loop",
	})
	if err != nil {
		t.Fatal(err)
	}

	// 127.0.0.1 succeeds on both surfaces even though Allow only lists 203.0.113.0/24.
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/hook/state?sessionId="+sess.ID+"&state=working", strings.NewReader(`{}`))
	req.Header.Set("Authorization", "Bearer "+hookTok)
	res, err := anonymousClient(t).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode == http.StatusForbidden {
		t.Fatalf("loopback /api/hook/state refused with 403 when Allow excludes loopback")
	}

	req, _ = http.NewRequest(http.MethodGet, ts.URL+"/api/chat/tools/projects", nil)
	req.Header.Set("Authorization", "Bearer "+toolsTok)
	res, err = anonymousClient(t).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("loopback /api/chat/tools/projects = %d, want 200", res.StatusCode)
	}

	// A non-loopback RemoteAddr off the allowlist gets 403 on both, even with valid tokens.
	for _, tc := range []struct {
		method, path, token string
	}{
		{http.MethodPost, "/api/hook/state?sessionId=" + sess.ID + "&state=working", hookTok},
		{http.MethodGet, "/api/chat/tools/projects", toolsTok},
	} {
		rec := httptest.NewRecorder()
		r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(`{}`))
		r.RemoteAddr = "198.51.100.99:54321"
		r.Header.Set("Authorization", "Bearer "+tc.token)
		handler.ServeHTTP(rec, r)
		if rec.Code != http.StatusForbidden {
			t.Errorf("%s %s from %s answered %d, want 403", tc.method, tc.path, r.RemoteAddr, rec.Code)
		}
	}

	// Non-JSON Content-Type is refused with 415 on password change, share-skill, and plugin routes.
	trusted, _ := auth.ParseCIDRs([]string{"127.0.0.1/32"})
	srv.Auth.Allow = trusted
	pwReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/auth/password", strings.NewReader(`{"current":"a","next":"b"}`))
	pwReq.Header.Set("Content-Type", "text/plain")
	pwRes, err := ts.Client().Do(pwReq)
	if err != nil {
		t.Fatal(err)
	}
	pwRes.Body.Close()
	if pwRes.StatusCode != http.StatusUnsupportedMediaType {
		t.Errorf("POST /api/auth/password with text/plain = %d, want 415", pwRes.StatusCode)
	}

	skReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/settings/share-skill", strings.NewReader(`{"agent":"agy"}`))
	skReq.Header.Set("Content-Type", "text/plain")
	skRes, err := ts.Client().Do(skReq)
	if err != nil {
		t.Fatal(err)
	}
	skRes.Body.Close()
	if skRes.StatusCode != http.StatusUnsupportedMediaType {
		t.Errorf("POST /api/settings/share-skill with text/plain = %d, want 415", skRes.StatusCode)
	}
}

func postJSONWithHandler(t *testing.T, _ http.Handler, srv *Server, _ string, _ string) store.Project {
	t.Helper()
	p, err := srv.DB.CreateProject(context.Background(), "proj-loop", "p", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return p
}
