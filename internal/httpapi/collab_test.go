package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/go-chi/chi/v5"

	"github.com/jiangmuran/vibepanel/internal/auth"
	"github.com/jiangmuran/vibepanel/internal/store"
)

// Red line 8's reasoning, applied to seats: the seat surface is a list, and
// a route added under either prefix is a line added here, out loud.
func TestACollabSeatReachesOnlyTheseRoutes(t *testing.T) {
	_, srv := newTestServer(t)
	want := []string{
		"GET /api/c/v1/{seat}/",
		"GET /api/c/v1/{seat}/screen",
		"POST /api/c/v1/claim",
		"POST /api/c/v1/invite",
		"POST /api/c/v1/{seat}/keys",
		"POST /api/c/v1/{seat}/proposals",
		"POST /api/c/v1/{seat}/send",
		// The guest page, which is not a credential and reads nothing.
		"GET /c",
		"GET /c/",
		"GET /c/{seat}",
	}
	var got []string
	err := chi.Walk(srv.Routes().(chi.Routes),
		func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
			if strings.HasPrefix(route, "/api/c/") || route == "/c" || strings.HasPrefix(route, "/c/") {
				got = append(got, method+" "+route)
			}
			return nil
		})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(got)
	sort.Strings(want)
	if !reflect.DeepEqual(got, want) {
		t.Errorf("the seat surface is\n  %s\nwant\n  %s\nA route added here is reachable by anybody holding a seat.",
			strings.Join(got, "\n  "), strings.Join(want, "\n  "))
	}
}

type collabInvite struct {
	Seat struct {
		ID         string `json:"id"`
		Level      string `json:"level"`
		ExpiresAt  int64  `json:"expiresAt"`
		OnlyOnline bool   `json:"onlyOnline"`
		HasCode    bool   `json:"hasCode"`
	} `json:"seat"`
	Path string `json:"path"`
	Code string `json:"code"`
}

func (i collabInvite) token() string { return strings.TrimPrefix(i.Path, "/c/#") }

// guest is a browser of its own: its own jar, no owner cookie.
type guest struct {
	t      *testing.T
	ts     *httptest.Server
	client *http.Client
	seat   string
}

func newGuest(t *testing.T, ts *httptest.Server) *guest {
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	return &guest{t: t, ts: ts, client: &http.Client{Jar: jar}}
}

func (g *guest) do(method, path, body string, header ...string) (int, []byte) {
	g.t.Helper()
	req, _ := http.NewRequest(method, g.ts.URL+path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for i := 0; i+1 < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	res, err := g.client.Do(req)
	if err != nil {
		g.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, b
}

func (g *guest) claim(inv collabInvite, code string) (int, []byte) {
	g.t.Helper()
	b, _ := json.Marshal(map[string]string{"invite": inv.token(), "code": code})
	status, body := g.do(http.MethodPost, "/api/c/v1/claim", string(b))
	if status == http.StatusOK {
		var out struct{ Seat string }
		_ = json.Unmarshal(body, &out)
		g.seat = out.Seat
	}
	return status, body
}

func (g *guest) at(rest string) string { return "/api/c/v1/" + g.seat + rest }

func (g *guest) hello() (int, seatStatus) {
	g.t.Helper()
	status, body := g.do(http.MethodGet, g.at("/"), "")
	var st seatStatus
	_ = json.Unmarshal(body, &st)
	return status, st
}

// collabSession is a session running cat, so what is typed into it shows on
// its screen.
func collabSession(t *testing.T, ts *httptest.Server) store.Session {
	t.Helper()
	project := postJSON[store.Project](t, ts, "/api/projects", `{"path":"`+t.TempDir()+`","name":"shared"}`)
	return postJSON[store.Session](t, ts, "/api/sessions", `{"projectId":"`+project.ID+`","command":["sh","-c","exec cat"]}`)
}

func inviteTo(t *testing.T, ts *httptest.Server, sessionID, body string) collabInvite {
	t.Helper()
	status, b := doJSON(t, ts, http.MethodPost, "/api/sessions/"+sessionID+"/collab", body)
	if status != http.StatusCreated {
		t.Fatalf("invite: %d %s", status, b)
	}
	var inv collabInvite
	if err := json.Unmarshal(b, &inv); err != nil {
		t.Fatal(err)
	}
	return inv
}

func seated(t *testing.T, ts *httptest.Server, sessionID, level string) *guest {
	t.Helper()
	return seatedOnline(t, ts, sessionID, level, false)
}

// seatedOnline is seated with the seat's "types only while the owner is
// here" set as given.
func seatedOnline(t *testing.T, ts *httptest.Server, sessionID, level string, onlyOnline bool) *guest {
	t.Helper()
	expiry := "day"
	inv := inviteTo(t, ts, sessionID, `{"level":"`+level+`","expiry":"`+expiry+`","onlyOnline":`+strconv.FormatBool(onlyOnline)+`}`)
	g := newGuest(t, ts)
	if status, body := g.claim(inv, ""); status != http.StatusOK {
		t.Fatalf("claim: %d %s", status, body)
	}
	return g
}

func setState(t *testing.T, srv *Server, sessionID, state string) {
	t.Helper()
	if _, err := srv.DB.SQL().Exec(`UPDATE sessions SET state = ? WHERE id = ?`, state, sessionID); err != nil {
		t.Fatal(err)
	}
}

func TestAnInviteOpensOneBrowserAndThenNothing(t *testing.T) {
	ts, _ := newTestServer(t)
	sess := collabSession(t, ts)
	inv := inviteTo(t, ts, sess.ID, `{"level":"view","expiry":"hour","label":"李四"}`)
	if !strings.HasPrefix(inv.Path, "/c/#") || len(inv.token()) < 40 {
		t.Fatalf("the invite is not in the fragment: %q", inv.Path)
	}

	// What it is for, before claiming: the session's name and the level, and
	// nothing about the directory or the command.
	g := newGuest(t, ts)
	status, body := g.do(http.MethodPost, "/api/c/v1/invite", `{"invite":"`+inv.token()+`"}`)
	if status != http.StatusOK || !strings.Contains(string(body), `"level":"view"`) {
		t.Fatalf("invite lookup: %d %s", status, body)
	}
	if strings.Contains(string(body), "/tmp") || strings.Contains(string(body), "exec cat") {
		t.Errorf("the invite says where the session runs or what it runs: %s", body)
	}

	if status, body := g.claim(inv, ""); status != http.StatusOK {
		t.Fatalf("claim: %d %s", status, body)
	}
	if status, st := g.hello(); status != http.StatusOK || st.Level != "view" {
		t.Fatalf("hello: %d %+v", status, st)
	}

	// The cookie: its own name, its own path, script cannot read it, no other
	// site sends it.
	u, _ := url.Parse(ts.URL + g.at("/"))
	var seatC *http.Cookie
	for _, c := range g.client.Jar.Cookies(u) {
		if c.Name == seatCookie {
			seatC = c
		}
	}
	if seatC == nil {
		t.Fatal("no seat cookie for the seat's routes")
	}
	other, _ := url.Parse(ts.URL + "/api/state")
	for _, c := range g.client.Jar.Cookies(other) {
		if c.Name == seatCookie {
			t.Error("the seat cookie is sent to the panel's own routes")
		}
	}

	// A second browser with the same link: nothing.
	late := newGuest(t, ts)
	if status, _ := late.claim(inv, ""); status != http.StatusGone {
		t.Errorf("second claim = %d, want 410", status)
	}
	// 410, or 429 because the failed claim just above counts against this
	// address: either way, nothing.
	if status, _ := late.do(http.MethodPost, "/api/c/v1/invite", `{"invite":"`+inv.token()+`"}`); status != http.StatusGone && status != http.StatusTooManyRequests {
		t.Errorf("used invite lookup = %d, want 410 or 429", status)
	}
	late.seat = g.seat
	if status, _ := late.hello(); status != http.StatusUnauthorized {
		t.Errorf("knowing the seat's id without its cookie = %d, want 401", status)
	}
}

// A seat is not a sign-in, presented any way a client might try.
func TestASeatIsNotACredentialAnywhereElse(t *testing.T) {
	ts, _ := newTestServer(t)
	sess := collabSession(t, ts)
	g := seated(t, ts, sess.ID, "drive")
	u, _ := url.Parse(ts.URL + g.at("/"))
	var value string
	for _, c := range g.client.Jar.Cookies(u) {
		if c.Name == seatCookie {
			value = c.Value
		}
	}
	if value == "" {
		t.Fatal("no cookie")
	}
	anon := anonymousClient(t)
	for _, path := range []string{"/api/state", "/api/collab", "/api/sessions/" + sess.ID + "/screen"} {
		for _, how := range []func(*http.Request){
			func(r *http.Request) { r.AddCookie(&http.Cookie{Name: auth.CookieName, Value: value}) },
			func(r *http.Request) { r.AddCookie(&http.Cookie{Name: seatCookie, Value: value}) },
			func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+value) },
		} {
			req, _ := http.NewRequest(http.MethodGet, ts.URL+path, nil)
			how(req)
			res, err := anon.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			res.Body.Close()
			if res.StatusCode != http.StatusUnauthorized {
				t.Errorf("%s with a seat cookie = %d, want 401", path, res.StatusCode)
			}
		}
	}
	// And the owner's own cookie is not a seat.
	status, _ := doJSON(t, ts, http.MethodGet, g.at("/"), "")
	if status != http.StatusUnauthorized {
		t.Errorf("the owner's session on a seat route = %d, want 401", status)
	}
	// Nor is a share link: share_links is another table.
	share := newShare(t, ts, `{"name":"wall","detail":"names"}`)
	req, _ := http.NewRequest(http.MethodGet, ts.URL+g.at("/"), nil)
	req.AddCookie(&http.Cookie{Name: seatCookie, Value: share.Token})
	res, err := anon.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Errorf("a share token as a seat cookie = %d, want 401", res.StatusCode)
	}
}

// One browser with seats on two sessions: each cookie reaches its own seat,
// and naming the other seat's id gets nothing.
func TestASeatReachesOnlyItsOwnSession(t *testing.T) {
	ts, _ := newTestServer(t)
	a := collabSession(t, ts)
	b := collabSession(t, ts)
	ga := seated(t, ts, a.ID, "drive")
	gb := seated(t, ts, b.ID, "view")

	// The guest of A, asking under B's seat id.
	ga.seat, gb.seat = gb.seat, ga.seat
	if status, _ := ga.hello(); status != http.StatusUnauthorized {
		t.Errorf("A's cookie under B's seat = %d, want 401", status)
	}
	ga.seat, gb.seat = gb.seat, ga.seat
	if status, st := ga.hello(); status != http.StatusOK || st.Level != "drive" {
		t.Errorf("A's own hello: %d %+v", status, st)
	}
	if status, _ := ga.do(http.MethodPost, "/api/c/v1/"+gb.seat+"/send", `{"text":"hi"}`); status != http.StatusUnauthorized {
		t.Errorf("A typing through B's seat = %d, want 401", status)
	}

	// The browser would not send A's cookie to B's path, which is why the
	// two checks above pass whether or not the server compares them. A
	// client that is not a browser sends what it likes: the seat in the path
	// must be the cookie's.
	u, _ := url.Parse(ts.URL + ga.at("/"))
	var raw string
	for _, c := range ga.client.Jar.Cookies(u) {
		if c.Name == seatCookie {
			raw = c.Value
		}
	}
	if raw == "" {
		t.Fatal("no seat cookie for A")
	}
	for _, path := range []string{"/", "/send"} {
		method := http.MethodGet
		var body io.Reader
		if path == "/send" {
			method, body = http.MethodPost, strings.NewReader(`{"text":"hi"}`)
		}
		req, _ := http.NewRequest(method, ts.URL+"/api/c/v1/"+gb.seat+path, body)
		req.Header.Set("Cookie", seatCookie+"="+raw)
		req.Header.Set("Origin", ts.URL)
		req.Header.Set("Content-Type", "application/json")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusUnauthorized {
			t.Errorf("A's cookie sent by hand to B's %s = %d, want 401", path, res.StatusCode)
		}
	}
}

// The capability table, through the routes: each level is refused exactly
// what it may not do.
func TestEachLevelReachesItsRoutesAndNoOthers(t *testing.T) {
	ts, srv := newTestServer(t)
	sess := collabSession(t, ts)
	setState(t, srv, sess.ID, "waiting")
	want := map[string]map[string]bool{
		"view":    {"keys": false, "proposals": false, "send": false},
		"keys":    {"keys": true, "proposals": false, "send": false},
		"propose": {"keys": true, "proposals": true, "send": false},
		"drive":   {"keys": true, "proposals": false, "send": true},
	}
	for level, routes := range want {
		g := seated(t, ts, sess.ID, level)
		for route, allowed := range routes {
			body := `{"text":"from ` + level + `"}`
			if route == "keys" {
				body = `{"key":"stop"}`
			}
			status, b := g.do(http.MethodPost, g.at("/"+route), body)
			if allowed && status == http.StatusForbidden {
				t.Errorf("%s %s refused: %s", level, route, b)
			}
			if !allowed && status != http.StatusForbidden {
				t.Errorf("%s %s = %d, want 403", level, route, status)
			}
		}
	}
}

func TestKeysWorkOnlyWhileTheAgentWaitsExceptStop(t *testing.T) {
	ts, srv := newTestServer(t)
	sess := collabSession(t, ts)
	g := seated(t, ts, sess.ID, "keys")

	setState(t, srv, sess.ID, "working")
	if status, _ := g.do(http.MethodPost, g.at("/keys"), `{"key":"y"}`); status != http.StatusConflict {
		t.Errorf("a key while working = %d, want 409", status)
	}

	setState(t, srv, sess.ID, "waiting")
	for _, k := range []string{"C-c", "a", "Escape", "-R", "", "Enter"} {
		if status, _ := g.do(http.MethodPost, g.at("/keys"), `{"key":"`+k+`"}`); status != http.StatusBadRequest {
			t.Errorf("key %q = %d, want 400", k, status)
		}
	}
	if status, b := g.do(http.MethodPost, g.at("/keys"), `{"key":"y"}`); status != http.StatusNoContent {
		t.Fatalf("y while waiting = %d %s", status, b)
	}
	waitForPane(t, srv, sess.TmuxName, "y")

	// Stop works whatever the state, through the agent's own profile: for a
	// shell that is Ctrl-C, which the tty echoes as "^C".
	//
	// Asserted as the key arriving, not as cat dying. This waited for "Pane
	// is dead" and failed on the release runner with "y^C" as the last
	// capture: the key had arrived, and what came after it raced the panel
	// noticing the exit and tidying the pane away, after which every
	// capture fails and the last good one is all there is to report.
	// Delivery is what the panel promises; what the program does with a
	// Ctrl-C is the program's.
	setState(t, srv, sess.ID, "working")
	if status, b := g.do(http.MethodPost, g.at("/keys"), `{"key":"stop"}`); status != http.StatusNoContent {
		t.Errorf("stop while working = %d %s", status, b)
	}
	waitForPane(t, srv, sess.TmuxName, "y^C")
}

func TestAProposalIsTypedOnlyWhenApprovedAndOnlyOnce(t *testing.T) {
	ts, srv := newTestServer(t)
	sess := collabSession(t, ts)
	g := seated(t, ts, sess.ID, "propose")

	status, body := g.do(http.MethodPost, g.at("/proposals"), `{"text":"echo proposed-line"}`)
	if status != http.StatusCreated {
		t.Fatalf("propose: %d %s", status, body)
	}
	var p store.CollabProposal
	_ = json.Unmarshal(body, &p)

	// Not typed yet.
	time.Sleep(200 * time.Millisecond)
	if out, _ := srv.Tmux.Capture(context.Background(), sess.TmuxName); strings.Contains(out, "proposed-line") {
		t.Fatalf("typed before approval:\n%s", out)
	}
	status, list := doJSON(t, ts, http.MethodGet, "/api/collab", "")
	if status != http.StatusOK || !strings.Contains(string(list), "proposed-line") {
		t.Fatalf("owner list: %d %s", status, list)
	}

	if status, b := doJSON(t, ts, http.MethodPost, "/api/collab/proposals/"+p.ID+"/approve", ""); status != http.StatusOK {
		t.Fatalf("approve: %d %s", status, b)
	}
	waitForPane(t, srv, sess.TmuxName, "echo proposed-line")
	if status, _ := doJSON(t, ts, http.MethodPost, "/api/collab/proposals/"+p.ID+"/approve", ""); status != http.StatusConflict {
		t.Errorf("second approve = %d, want 409", status)
	}
	if status, _ := doJSON(t, ts, http.MethodPost, "/api/collab/proposals/"+p.ID+"/reject", ""); status != http.StatusConflict {
		t.Errorf("reject after approve = %d, want 409", status)
	}
	_, st := g.hello()
	if len(st.Proposals) != 1 || st.Proposals[0].State != store.ProposalSent {
		t.Errorf("the guest is not told it was sent: %+v", st.Proposals)
	}

	// A rejected one is never typed.
	_, body = g.do(http.MethodPost, g.at("/proposals"), `{"text":"never-typed"}`)
	_ = json.Unmarshal(body, &p)
	if status, _ := doJSON(t, ts, http.MethodPost, "/api/collab/proposals/"+p.ID+"/reject", ""); status != http.StatusOK {
		t.Fatalf("reject: %d", status)
	}
	time.Sleep(200 * time.Millisecond)
	if out, _ := srv.Tmux.Capture(context.Background(), sess.TmuxName); strings.Contains(out, "never-typed") {
		t.Errorf("a rejected proposal was typed:\n%s", out)
	}
}

func TestAProposalQueueHasAnEnd(t *testing.T) {
	ts, srv := newTestServer(t)
	sess := collabSession(t, ts)
	g := seated(t, ts, sess.ID, "propose")
	for i := range maxPendingPerSeat {
		if status, b := g.do(http.MethodPost, g.at("/proposals"), `{"text":"line `+string(rune('a'+i))+`"}`); status != http.StatusCreated {
			t.Fatalf("proposal %d: %d %s", i, status, b)
		}
	}
	// The bucket would refuse too; reset it so the queue is what answers.
	srv.collab.endSeat(g.seat, "")
	if status, _ := g.do(http.MethodPost, g.at("/proposals"), `{"text":"one too many"}`); status != http.StatusTooManyRequests {
		t.Errorf("a sixth waiting proposal = %d, want 429", status)
	}
}

func TestDriveTypesAtOnceButOnlyWhileTheOwnerIsHere(t *testing.T) {
	ts, srv := newTestServer(t)
	sess := collabSession(t, ts)
	inv := inviteTo(t, ts, sess.ID, `{"level":"drive","expiry":"day"}`)
	if !inv.Seat.OnlyOnline {
		t.Fatal("drive does not default to only while the owner is here")
	}
	g := newGuest(t, ts)
	if status, b := g.claim(inv, ""); status != http.StatusOK {
		t.Fatalf("claim: %d %s", status, b)
	}

	// Nobody has the panel open.
	if status, _ := g.do(http.MethodPost, g.at("/send"), `{"text":"while-away"}`); status != http.StatusConflict {
		t.Errorf("typing with the owner away = %d, want 409", status)
	}

	// The owner opens the panel.
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(ts.URL, "http")+"/ws", wsDialOptions(t, ts))
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	waitFor(t, "the owner's socket to count", 5000, srv.ownerHere)

	if status, b := g.do(http.MethodPost, g.at("/send"), `{"text":"echo drove-this"}`); status != http.StatusNoContent {
		t.Fatalf("send: %d %s", status, b)
	}
	waitForPane(t, srv, sess.TmuxName, "echo drove-this")

	for _, bad := range []string{`{"text":"\u001b[201~x"}`, `{"text":""}`, `{"text":"a\u202eb"}`, `{"text":"bell\u0007"}`} {
		if status, _ := g.do(http.MethodPost, g.at("/send"), bad); status != http.StatusBadRequest {
			t.Errorf("send %s = %d, want 400", bad, status)
		}
	}
}

func TestDriveIsADayAtMost(t *testing.T) {
	ts, _ := newTestServer(t)
	sess := collabSession(t, ts)
	if status, _ := doJSON(t, ts, http.MethodPost, "/api/sessions/"+sess.ID+"/collab", `{"level":"drive","expiry":"week"}`); status != http.StatusBadRequest {
		t.Errorf("a week of drive = %d, want 400", status)
	}
	for _, bad := range []string{`{"level":"admin","expiry":"day"}`, `{"level":"view","expiry":"forever"}`, `{"level":"view"}`} {
		if status, _ := doJSON(t, ts, http.MethodPost, "/api/sessions/"+sess.ID+"/collab", bad); status != http.StatusBadRequest {
			t.Errorf("%s = %d, want 400", bad, status)
		}
	}
	inv := inviteTo(t, ts, sess.ID, `{"level":"view","expiry":"week"}`)
	status, body := doJSON(t, ts, http.MethodPatch, "/api/collab/seats/"+inv.Seat.ID, `{"level":"drive"}`)
	if status != http.StatusOK {
		t.Fatalf("patch: %d %s", status, body)
	}
	var seat struct {
		ExpiresAt  int64 `json:"expiresAt"`
		OnlyOnline bool  `json:"onlyOnline"`
	}
	_ = json.Unmarshal(body, &seat)
	if seat.ExpiresAt > time.Now().Add(24*time.Hour+time.Minute).Unix() {
		t.Errorf("a week-long view seat made drive still lives %v", time.Until(time.Unix(seat.ExpiresAt, 0)))
	}
	if !seat.OnlyOnline {
		t.Error("becoming drive did not turn on only-while-here")
	}
}

func TestACodeIsAskedForAndWrongOnesEndTheInvite(t *testing.T) {
	ts, srv := newTestServer(t)
	// Fast enough to try six times in a test; the backoff is the throttle's
	// own business and has tests of its own.
	th := auth.NewThrottle()
	th.Base, th.Max = time.Millisecond, time.Millisecond
	srv.collab.init()
	srv.collab.claims = th

	sess := collabSession(t, ts)
	inv := inviteTo(t, ts, sess.ID, `{"level":"keys","expiry":"day","code":true}`)
	if len(inv.Code) != 6 || !inv.Seat.HasCode {
		t.Fatalf("code: %q %+v", inv.Code, inv.Seat)
	}
	g := newGuest(t, ts)
	if status, _ := g.claim(inv, ""); status != http.StatusForbidden {
		t.Errorf("no code = %d, want 403", status)
	}
	wrong := "000000"
	if inv.Code == wrong {
		wrong = "111111"
	}
	for i := 2; i < maxCodeFailures; i++ {
		time.Sleep(5 * time.Millisecond)
		if status, _ := g.claim(inv, wrong); status != http.StatusForbidden {
			t.Errorf("wrong code %d = %d, want 403", i, status)
		}
	}
	time.Sleep(5 * time.Millisecond)
	if status, _ := g.claim(inv, wrong); status != http.StatusGone {
		t.Errorf("the last wrong code = %d, want 410: the invite should be gone", status)
	}
	time.Sleep(5 * time.Millisecond)
	if status, _ := g.claim(inv, inv.Code); status != http.StatusGone {
		t.Errorf("the right code after the invite burned = %d, want 410", status)
	}

	inv = inviteTo(t, ts, sess.ID, `{"level":"keys","expiry":"day","code":true}`)
	time.Sleep(5 * time.Millisecond)
	if status, b := g.claim(inv, inv.Code); status != http.StatusOK {
		t.Errorf("the right code = %d %s", status, b)
	}
}

func TestAGuessedInviteIsThrottled(t *testing.T) {
	ts, _ := newTestServer(t)
	g := newGuest(t, ts)
	if status, _ := g.do(http.MethodPost, "/api/c/v1/invite", `{"invite":"guess"}`); status != http.StatusGone {
		t.Fatalf("a guess = %d, want 410", status)
	}
	if status, _ := g.do(http.MethodPost, "/api/c/v1/invite", `{"invite":"guess-again"}`); status != http.StatusTooManyRequests {
		t.Errorf("a second guess at once = %d, want 429", status)
	}
}

func TestASeatWriteFromAnotherOriginIsRefused(t *testing.T) {
	ts, srv := newTestServer(t)
	sess := collabSession(t, ts)
	setState(t, srv, sess.ID, "waiting")
	g := seated(t, ts, sess.ID, "keys")
	if status, _ := g.do(http.MethodPost, g.at("/keys"), `{"key":"y"}`, "Origin", "http://elsewhere.example"); status != http.StatusForbidden {
		t.Errorf("a key from another origin = %d, want 403", status)
	}
	if status, _ := g.do(http.MethodPost, g.at("/keys"), `{"key":"y"}`, "Origin", "null"); status != http.StatusForbidden {
		t.Errorf("a key from an opaque origin = %d, want 403", status)
	}
	// A form a page elsewhere could send without asking is not JSON.
	req, _ := http.NewRequest(http.MethodPost, ts.URL+g.at("/keys"), strings.NewReader(`{"key":"y"}`))
	req.Header.Set("Content-Type", "text/plain")
	res, err := g.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnsupportedMediaType {
		t.Errorf("text/plain = %d, want 415", res.StatusCode)
	}
}

func TestExpiryAndTheSessionEndingEndTheSeat(t *testing.T) {
	ts, srv := newTestServer(t)
	sess := collabSession(t, ts)
	g := seated(t, ts, sess.ID, "view")
	if _, err := srv.DB.SQL().Exec(`UPDATE collab_seats SET expires_at = ? WHERE id = ?`, time.Now().Unix()-1, g.seat); err != nil {
		t.Fatal(err)
	}
	if status, _ := g.hello(); status != http.StatusUnauthorized {
		t.Errorf("an expired seat = %d, want 401", status)
	}

	g2 := seated(t, ts, sess.ID, "view")
	if status, _ := doJSON(t, ts, http.MethodDelete, "/api/sessions/"+sess.ID, ""); status >= 300 {
		t.Fatalf("delete session: %d", status)
	}
	if status, _ := g2.hello(); status != http.StatusUnauthorized {
		t.Errorf("a seat on a deleted session = %d, want 401", status)
	}
}

func TestTheOwnerCanTakeEverythingBack(t *testing.T) {
	ts, _ := newTestServer(t)
	sess := collabSession(t, ts)
	a := seated(t, ts, sess.ID, "view")
	b := seated(t, ts, sess.ID, "drive")
	status, body := doJSON(t, ts, http.MethodDelete, "/api/collab", "")
	if status != http.StatusOK || !strings.Contains(string(body), `"revoked":2`) {
		t.Fatalf("revoke all: %d %s", status, body)
	}
	for _, g := range []*guest{a, b} {
		if status, _ := g.hello(); status != http.StatusUnauthorized {
			t.Errorf("after revoke all = %d, want 401", status)
		}
	}
}

func TestTooManySeatsAreRefused(t *testing.T) {
	ts, _ := newTestServer(t)
	sess := collabSession(t, ts)
	for range maxSeatsPerSession {
		inviteTo(t, ts, sess.ID, `{"level":"view","expiry":"hour"}`)
	}
	if status, _ := doJSON(t, ts, http.MethodPost, "/api/sessions/"+sess.ID+"/collab", `{"level":"view","expiry":"hour"}`); status != http.StatusConflict {
		t.Errorf("one seat too many = %d, want 409", status)
	}
}

// screen opens a guest's screen socket.
func (g *guest) screen(ctx context.Context) (*websocket.Conn, error) {
	u, _ := url.Parse(g.ts.URL + g.at("/screen"))
	header := http.Header{}
	for _, c := range g.client.Jar.Cookies(u) {
		header.Add("Cookie", c.Name+"="+c.Value)
	}
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(g.ts.URL, "http")+g.at("/screen"), &websocket.DialOptions{HTTPHeader: header})
	return c, err
}

type screenMsg struct {
	T    string `json:"t"`
	Why  string `json:"why"`
	Cols int    `json:"cols"`
}

// readUntil reads frames until one of type want arrives, and returns it, and
// everything binary that came before it.
func readUntil(t *testing.T, ctx context.Context, c *websocket.Conn, want string) (screenMsg, string) {
	t.Helper()
	var out strings.Builder
	for {
		typ, data, err := c.Read(ctx)
		if err != nil {
			t.Fatalf("waiting for %q: %v (got %q)", want, err, out.String())
		}
		if typ == websocket.MessageBinary {
			out.Write(data)
			continue
		}
		var m screenMsg
		_ = json.Unmarshal(data, &m)
		if m.T == want {
			return m, out.String()
		}
	}
}

func TestTheScreenShowsThePaneAndClosesTheMomentTheSeatIsTakenBack(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.collab.recheck = time.Hour // only the revoke may end it; see the sweep's test
	sess := collabSession(t, ts)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	// Something on the screen before the guest arrives, typed by the owner.
	if status, _ := doJSON(t, ts, http.MethodPost, "/api/sessions/"+sess.ID+"/input", `{"text":"before-guest","submit":true}`); status != http.StatusNoContent {
		t.Fatalf("input: %d", status)
	}
	waitForPane(t, srv, sess.TmuxName, "before-guest")

	g := seated(t, ts, sess.ID, "view")
	c, err := g.screen(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	readUntil(t, ctx, c, "status")
	reset, _ := readUntil(t, ctx, c, "reset")
	if reset.Cols <= 0 {
		t.Errorf("reset without a grid: %+v", reset)
	}
	// The replay, then live output.
	var seen strings.Builder
	deadline := time.Now().Add(10 * time.Second)
	sentLive := false
	for !strings.Contains(seen.String(), "after-guest") && time.Now().Before(deadline) {
		if !sentLive && strings.Contains(seen.String(), "before-guest") {
			sentLive = true
			doJSON(t, ts, http.MethodPost, "/api/sessions/"+sess.ID+"/input", `{"text":"after-guest","submit":true}`)
		}
		rctx, rcancel := context.WithTimeout(ctx, 2*time.Second)
		typ, data, err := c.Read(rctx)
		rcancel()
		if err == nil && typ == websocket.MessageBinary {
			seen.Write(data)
		}
	}
	if !strings.Contains(seen.String(), "before-guest") || !strings.Contains(seen.String(), "after-guest") {
		t.Fatalf("the screen did not carry the pane: %q", seen.String())
	}
	if !srv.collab.here(g.seat) {
		t.Error("the owner is not told the guest is here")
	}

	// Taken back: the socket says so and closes, without the guest doing
	// anything.
	start := time.Now()
	if status, _ := doJSON(t, ts, http.MethodDelete, "/api/collab/seats/"+g.seat, ""); status != http.StatusNoContent {
		t.Fatalf("revoke: %d", status)
	}
	ended, _ := readUntil(t, ctx, c, "ended")
	if ended.Why != "revoked" {
		t.Errorf("ended because %q, want revoked", ended.Why)
	}
	if time.Since(start) > time.Second {
		t.Errorf("the screen took %v to close after the seat was taken back", time.Since(start))
	}
	if _, _, err := c.Read(ctx); err == nil {
		t.Error("the socket is still open")
	}
	waitFor(t, "the guest to be gone", 2000, func() bool { return !srv.collab.here(g.seat) })
}

func TestAGuestNeverTakesTheGrid(t *testing.T) {
	ts, srv := newTestServer(t)
	sess := collabSession(t, ts)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	g := seated(t, ts, sess.ID, "drive")
	c, err := g.screen(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	readUntil(t, ctx, c, "reset")
	live, ok := srv.Manager.Get(sess.ID)
	if !ok {
		t.Fatal("not attached")
	}
	// Nobody had ever driven this session, which is exactly when a viewer
	// that may claim is handed the grid.
	if ctl := live.Controller(); strings.HasPrefix(ctl, "collab:") {
		t.Errorf("the guest holds the grid: %q", ctl)
	}
}

// Only a seat that may type has an input side. Any other seat's first frame
// closes the socket, keystrokes included; a drive seat's frame that is not
// one of the three it may send closes it too.
func TestAFrameFromTheGuestClosesTheScreen(t *testing.T) {
	ts, srv := newTestServer(t)
	sess := collabSession(t, ts)
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	for _, tc := range []struct {
		level string
		typ   websocket.MessageType
		frame string
	}{
		{"view", websocket.MessageBinary, "echo smuggled\r"},
		{"keys", websocket.MessageBinary, "echo smuggled\r"},
		{"propose", websocket.MessageBinary, "echo smuggled\r"},
		{"propose", websocket.MessageText, `{"t":"takeover"}`},
		{"drive", websocket.MessageText, `{"t":"paste","text":"echo smuggled"}`},
	} {
		g := seated(t, ts, sess.ID, tc.level)
		c, err := g.screen(ctx)
		if err != nil {
			t.Fatal(err)
		}
		readUntil(t, ctx, c, "reset")
		_ = c.Write(ctx, tc.typ, []byte(tc.frame))
		// The server closes it, and soon: a socket that ignored the frame and
		// stayed open would also keep the pane clean, and would be a socket
		// with an input side nobody meant it to have.
		rctx, rcancel := context.WithTimeout(ctx, 5*time.Second)
		var rerr error
		for {
			if _, _, rerr = c.Read(rctx); rerr != nil {
				break
			}
		}
		if rctx.Err() != nil {
			t.Errorf("%s: the screen stayed open after %q: %v", tc.level, tc.frame, rerr)
		} else if st := websocket.CloseStatus(rerr); st != websocket.StatusPolicyViolation {
			t.Errorf("%s: closed with %v (%v), want a policy violation", tc.level, st, rerr)
		}
		rcancel()
		c.CloseNow()
	}
	time.Sleep(300 * time.Millisecond)
	if out, _ := srv.Tmux.Capture(context.Background(), sess.TmuxName); strings.Contains(out, "smuggled") {
		t.Errorf("a frame from the guest reached the pane:\n%s", out)
	}
	live, _ := srv.Manager.Get(sess.ID)
	if live != nil && strings.HasPrefix(live.Controller(), guestClientPrefix) {
		t.Errorf("a seat below drive holds the grid: %q", live.Controller())
	}
}

// ownerOnline opens a signed-in page's socket, which is what "the owner is
// here" counts.
func ownerOnline(t *testing.T, ctx context.Context, ts *httptest.Server, srv *Server) *websocket.Conn {
	t.Helper()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(ts.URL, "http")+"/ws", wsDialOptions(t, ts))
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the owner's socket to count", 5000, srv.ownerHere)
	return c
}

func auditCount(t *testing.T, srv *Server, action string) int {
	t.Helper()
	entries, err := srv.DB.RecentAudit(context.Background(), 500)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, e := range entries {
		if e.Event == action {
			n++
		}
	}
	return n
}

// A drive seat is one more keyboard on the session: what it types reaches
// the pane as typed, Ctrl and all, while the owner is here -- and the owner
// is told when it starts, not at every key.
func TestDriveTypesIntoTheTerminalLikeAnotherDevice(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.collab.recheck = 200 * time.Millisecond
	sess := collabSession(t, ts)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	// The dialog's default for drive: only while the owner is here.
	inv := inviteTo(t, ts, sess.ID, `{"level":"drive","expiry":"day"}`)
	g := newGuest(t, ts)
	if status, b := g.claim(inv, ""); status != http.StatusOK {
		t.Fatalf("claim: %d %s", status, b)
	}
	c, err := g.screen(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	readUntil(t, ctx, c, "reset")

	// Nobody has the panel open, and the seat is only-while-I-am-here.
	_ = c.Write(ctx, websocket.MessageBinary, []byte("echo while-away\r"))
	if m, _ := readUntil(t, ctx, c, "refused"); m.Why != "away" {
		t.Errorf("refused because %q, want away", m.Why)
	}

	owner := ownerOnline(t, ctx, ts, srv)
	defer owner.CloseNow()
	for _, b := range []string{"echo typed-", "by-guest", "\r"} {
		if err := c.Write(ctx, websocket.MessageBinary, []byte(b)); err != nil {
			t.Fatal(err)
		}
	}
	waitForPane(t, srv, sess.TmuxName, "typed-by-guest")
	// A control key is a key: Ctrl-U clears what was typed after it.
	_ = c.Write(ctx, websocket.MessageBinary, []byte("echo half\x15echo whole\r"))
	waitForPane(t, srv, sess.TmuxName, "whole")
	if out, _ := srv.Tmux.Capture(ctx, sess.TmuxName); strings.Contains(out, "halfecho") {
		t.Errorf("Ctrl-U did not reach the pane as a key:\n%s", out)
	}
	if out, _ := srv.Tmux.Capture(ctx, sess.TmuxName); strings.Contains(out, "while-away") {
		t.Errorf("keys typed while the owner was away reached the pane:\n%s", out)
	}
	if n := auditCount(t, srv, "collab.typing"); n != 1 {
		t.Errorf("%d typing entries in the log, want one for the burst", n)
	}

	// A burst bigger than a person types is dropped whole, and said so.
	big := strings.Repeat(strings.Repeat("#", 79)+"\n", 512)
	_ = c.Write(ctx, websocket.MessageBinary, []byte(big))
	_ = c.Write(ctx, websocket.MessageBinary, []byte(big))
	if m, _ := readUntil(t, ctx, c, "refused"); m.Why != "slow" {
		t.Errorf("refused because %q, want slow", m.Why)
	}
}

// A guest flooding a pane whose program never reads is still ended at once
// by a revoke. Measured: the write goes to the attached tmux client, which
// keeps reading, so this has not been seen to block; removing the queue
// in front of the write does not turn this red (docs/collab.md section 9).
// It holds the behaviour, not the mechanism.
func TestAPaneThatDoesNotReadCannotHoldTheGuest(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.collab.recheck = time.Hour
	project := postJSON[store.Project](t, ts, "/api/projects", `{"path":"`+t.TempDir()+`","name":"stuck"}`)
	sess := postJSON[store.Session](t, ts, "/api/sessions", `{"projectId":"`+project.ID+`","command":["sh","-c","sleep 600"]}`)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	g := seated(t, ts, sess.ID, "drive")
	c, err := g.screen(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	readUntil(t, ctx, c, "reset")
	// Far more than the terminal will hold (its line buffer and the pty's
	// 64 KiB behind it) and the queue in front of it, which the rate limit
	// would otherwise spread over minutes: lifted here, so what is tested is
	// the queue and not the limit.
	saved := collabLimits["input"]
	collabLimits["input"] = struct {
		rate  float64
		burst float64
	}{rate: 1 << 30, burst: 1 << 30}
	defer func() { collabLimits["input"] = saved }()
	chunk := []byte(strings.Repeat("x", 4000))
	for range 200 {
		_ = c.Write(ctx, websocket.MessageBinary, chunk)
	}
	time.Sleep(300 * time.Millisecond)
	start := time.Now()
	if st, _ := doJSON(t, ts, http.MethodDelete, "/api/collab/seats/"+g.seat, ""); st != http.StatusNoContent {
		t.Fatalf("revoke: %d", st)
	}
	if m, _ := readUntil(t, ctx, c, "ended"); m.Why != "revoked" {
		t.Errorf("ended because %q, want revoked", m.Why)
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Errorf("the revoke took %v to reach a guest typing into a stuck pane", d)
	}
}

type takeoverMsg struct {
	T     string `json:"t"`
	State string `json:"state"`
}

func readTakeover(t *testing.T, ctx context.Context, c *websocket.Conn) string {
	t.Helper()
	for {
		typ, data, err := c.Read(ctx)
		if err != nil {
			t.Fatalf("waiting for a takeover state: %v", err)
		}
		if typ != websocket.MessageText {
			continue
		}
		var m takeoverMsg
		if json.Unmarshal(data, &m) == nil && m.T == "takeover" {
			return m.State
		}
	}
}

func listSeat(t *testing.T, ts *httptest.Server, seatID string) ownerSeat {
	t.Helper()
	_, body := doJSON(t, ts, http.MethodGet, "/api/collab", "")
	var list struct {
		Seats []ownerSeat `json:"seats"`
	}
	_ = json.Unmarshal(body, &list)
	for _, s := range list.Seats {
		if s.ID == seatID {
			return s
		}
	}
	t.Fatalf("seat %s not listed", seatID)
	return ownerSeat{}
}

// A takeover is asked for and allowed, each time; while it holds, the grid is
// the guest's window; and however it ends, the grid goes straight back to the
// owner's window rather than freezing at the guest's size.
func TestATakeoverIsAllowedByTheOwnerAndEndsWithTheGridBack(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.collab.recheck = 200 * time.Millisecond
	sess := collabSession(t, ts)
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	owner := ownerOnline(t, ctx, ts, srv)
	defer owner.CloseNow()

	g := seated(t, ts, sess.ID, "drive")
	c, err := g.screen(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	readUntil(t, ctx, c, "reset")
	live, ok := srv.Manager.Get(sess.ID)
	if !ok {
		t.Fatal("not attached")
	}
	desk, _ := live.Subscribe("owner-desk")
	defer live.Unsubscribe(desk)
	if err := live.TakeControl("owner-desk", 120, 40); err != nil {
		t.Fatal(err)
	}
	send := func(v string) {
		t.Helper()
		if err := c.Write(ctx, websocket.MessageText, []byte(v)); err != nil {
			t.Fatal(err)
		}
	}
	answer := func(action string) int {
		status, _ := doJSON(t, ts, http.MethodPost, "/api/collab/seats/"+g.seat+"/takeover", `{"action":"`+action+`"}`)
		return status
	}

	// Nothing to answer yet.
	if st := answer("allow"); st != http.StatusConflict {
		t.Errorf("allowing with no request = %d, want 409", st)
	}

	send(`{"t":"size","cols":70,"rows":20}`)
	send(`{"t":"takeover"}`)
	if st := readTakeover(t, ctx, c); st != "asked" {
		t.Fatalf("state %q, want asked", st)
	}
	if !listSeat(t, ts, g.seat).Asking {
		t.Error("the owner's list does not show the request")
	}
	// Asking is not having.
	if ctl := live.Controller(); ctl != "owner-desk" {
		t.Fatalf("controller = %q before the owner answered", ctl)
	}

	if st := answer("deny"); st != http.StatusNoContent {
		t.Fatalf("deny = %d", st)
	}
	if st := readTakeover(t, ctx, c); st != "denied" {
		t.Fatalf("state %q, want denied", st)
	}
	if ctl := live.Controller(); ctl != "owner-desk" {
		t.Fatalf("controller = %q after a deny", ctl)
	}
	// One answer per request.
	if st := answer("allow"); st != http.StatusConflict {
		t.Errorf("allowing an answered request = %d, want 409", st)
	}

	takeOver := func() {
		t.Helper()
		send(`{"t":"takeover"}`)
		if st := readTakeover(t, ctx, c); st != "asked" {
			t.Fatalf("state %q, want asked", st)
		}
		if st := answer("allow"); st != http.StatusNoContent {
			t.Fatalf("allow = %d", st)
		}
		if st := readTakeover(t, ctx, c); st != "on" {
			t.Fatalf("state %q, want on", st)
		}
	}
	// The rate limit allows two asks in a burst and one every ten seconds;
	// the test asks four times, so it is given room.
	srv.collab.mu.Lock()
	delete(srv.collab.buckets, g.seat+"|takeover")
	srv.collab.mu.Unlock()
	takeOver()
	if ctl := live.Controller(); !strings.HasPrefix(ctl, guestClientPrefix) {
		t.Fatalf("controller = %q after the owner allowed it", ctl)
	}
	if cols, rows := live.Size(); cols != 70 || rows != 20 {
		t.Errorf("grid %dx%d, want the guest's 70x20", cols, rows)
	}
	if !listSeat(t, ts, g.seat).Driving {
		t.Error("the owner's list does not show the takeover")
	}
	send(`{"t":"size","cols":90,"rows":24}`)
	waitFor(t, "the grid to follow the guest's window", 3000, func() bool {
		cols, rows := live.Size()
		return cols == 90 && rows == 24
	})

	// The owner ends it from the card.
	if st := answer("end"); st != http.StatusNoContent {
		t.Fatalf("end = %d", st)
	}
	if st := readTakeover(t, ctx, c); st != "taken" {
		t.Fatalf("state %q, want taken", st)
	}
	if ctl := live.Controller(); ctl != "owner-desk" {
		t.Fatalf("controller = %q after the owner ended it, want the owner's window", ctl)
	}
	// Once ended, the guest's window moves nothing.
	send(`{"t":"size","cols":60,"rows":18}`)
	time.Sleep(300 * time.Millisecond)
	if cols, _ := live.Size(); cols == 60 {
		t.Error("the guest's window still sizes the grid after the takeover ended")
	}

	srv.collab.mu.Lock()
	delete(srv.collab.buckets, g.seat+"|takeover")
	srv.collab.mu.Unlock()
	// The owner presses take-control on their own terminal.
	takeOver()
	if err := live.TakeControl("owner-desk", 120, 40); err != nil {
		t.Fatal(err)
	}
	if st := readTakeover(t, ctx, c); st != "taken" {
		t.Fatalf("state %q after the owner took the grid on their terminal, want taken", st)
	}
	waitFor(t, "the list to drop the takeover", 2000, func() bool { return !listSeat(t, ts, g.seat).Driving })

	srv.collab.mu.Lock()
	delete(srv.collab.buckets, g.seat+"|takeover")
	srv.collab.mu.Unlock()
	// The guest closes the page while holding it.
	takeOver()
	c.Close(websocket.StatusNormalClosure, "")
	waitFor(t, "the grid to go back when the guest left", 3000, func() bool { return live.Controller() == "owner-desk" })
}

// The agent in the pane draws for the palette of whoever drives the grid, and
// a guest given the grid is the one driving. The guest's page never said
// which theme it was in, so a guest on the light theme took over a session
// the owner drives in dark and got an agent drawing for dark on a light page.
func TestATakeoverTakesTheGuestsPaletteAndGivesItBack(t *testing.T) {
	ts, srv := newTestServer(t)
	sess := collabSession(t, ts)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	owner := ownerOnline(t, ctx, ts, srv)
	defer owner.CloseNow()

	g := seated(t, ts, sess.ID, "drive")
	c, err := g.screen(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	readUntil(t, ctx, c, "reset")
	live, ok := srv.Manager.Get(sess.ID)
	if !ok {
		t.Fatal("not attached")
	}
	desk, _ := live.Subscribe("owner-desk")
	defer live.Unsubscribe(desk)
	if err := live.TakeControl("owner-desk", 120, 40); err != nil {
		t.Fatal(err)
	}
	live.SetScheme("owner-desk", true)
	send := func(v string) {
		t.Helper()
		if err := c.Write(ctx, websocket.MessageText, []byte(v)); err != nil {
			t.Fatal(err)
		}
	}
	answer := func(action string) {
		t.Helper()
		if st, _ := doJSON(t, ts, http.MethodPost, "/api/collab/seats/"+g.seat+"/takeover", `{"action":"`+action+`"}`); st != http.StatusNoContent {
			t.Fatalf("%s = %d", action, st)
		}
	}

	send(`{"t":"scheme","dark":false}`)
	// Watching, the guest's palette is nobody's business but its own.
	time.Sleep(200 * time.Millisecond)
	if !live.Dark() {
		t.Fatal("a guest who only watches repainted the owner's session light")
	}

	send(`{"t":"takeover"}`)
	if st := readTakeover(t, ctx, c); st != "asked" {
		t.Fatalf("state %q, want asked", st)
	}
	answer("allow")
	if st := readTakeover(t, ctx, c); st != "on" {
		t.Fatalf("state %q, want on", st)
	}
	if live.Dark() {
		t.Error("the guest on the light theme took the grid and the agent still draws for dark")
	}

	// A theme switched on the guest's page while it drives.
	send(`{"t":"scheme","dark":true}`)
	waitFor(t, "the guest's switch to dark", 2000, live.Dark)
	send(`{"t":"scheme","dark":false}`)
	waitFor(t, "the guest's switch back to light", 2000, func() bool { return !live.Dark() })

	answer("end")
	if st := readTakeover(t, ctx, c); st != "taken" {
		t.Fatalf("state %q, want taken", st)
	}
	if !live.Dark() {
		t.Error("the owner took the grid back and the session kept the guest's light palette")
	}
}

// A seat the owner let type while they are away keeps a takeover while they
// are away. It was handed back the moment the owner's page closed, so a guest
// the owner had trusted with the session alone lost it as soon as they were.
func TestATakeoverOnASeatThatTypesAloneOutlastsTheOwner(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.collab.recheck = 200 * time.Millisecond
	srv.collab.awayGrace = 300 * time.Millisecond
	sess := collabSession(t, ts)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	owner := ownerOnline(t, ctx, ts, srv)

	g := seatedOnline(t, ts, sess.ID, "drive", false)
	c, err := g.screen(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	readUntil(t, ctx, c, "reset")
	live, _ := srv.Manager.Get(sess.ID)
	desk, _ := live.Subscribe("owner-desk")
	defer live.Unsubscribe(desk)
	_ = live.TakeControl("owner-desk", 120, 40)

	_ = c.Write(ctx, websocket.MessageText, []byte(`{"t":"takeover"}`))
	if st := readTakeover(t, ctx, c); st != "asked" {
		t.Fatalf("state %q, want asked", st)
	}
	if st, _ := doJSON(t, ts, http.MethodPost, "/api/collab/seats/"+g.seat+"/takeover", `{"action":"allow"}`); st != http.StatusNoContent {
		t.Fatalf("allow = %d", st)
	}
	if st := readTakeover(t, ctx, c); st != "on" {
		t.Fatalf("state %q, want on", st)
	}

	owner.Close(websocket.StatusNormalClosure, "")
	waitFor(t, "the owner to be gone", 3000, func() bool { return !srv.ownerHere() })
	time.Sleep(1200 * time.Millisecond) // the grace four times over, six rechecks
	if ctl := live.Controller(); !strings.HasPrefix(ctl, guestClientPrefix) {
		t.Fatalf("controller = %q with the owner away, want the guest still", ctl)
	}
	_ = c.Write(ctx, websocket.MessageBinary, []byte("echo alone-typed\r"))
	waitForPane(t, srv, sess.TmuxName, "alone-typed")
}

// A guest in control whose screen falls behind is subscribed again, and still
// in control. The drop handed the grid back, so on a slow link a busy screen
// took the session from the guest and the owner had to be asked again.
func TestAGuestInControlWhoFallsBehindKeepsTheGrid(t *testing.T) {
	ts, srv := newTestServer(t)
	sess := collabSession(t, ts)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	owner := ownerOnline(t, ctx, ts, srv)
	defer owner.CloseNow()
	g := seated(t, ts, sess.ID, "drive")
	c, err := g.screen(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	readUntil(t, ctx, c, "reset")
	live, _ := srv.Manager.Get(sess.ID)
	desk, _ := live.Subscribe("owner-desk")
	defer live.Unsubscribe(desk)
	_ = live.TakeControl("owner-desk", 120, 40)

	_ = c.Write(ctx, websocket.MessageText, []byte(`{"t":"takeover"}`))
	if st := readTakeover(t, ctx, c); st != "asked" {
		t.Fatalf("state %q, want asked", st)
	}
	if st, _ := doJSON(t, ts, http.MethodPost, "/api/collab/seats/"+g.seat+"/takeover", `{"action":"allow"}`); st != http.StatusNoContent {
		t.Fatalf("allow = %d", st)
	}
	if st := readTakeover(t, ctx, c); st != "on" {
		t.Fatalf("state %q, want on", st)
	}
	guestID := live.Controller()

	// Dropped with a size still queued, several times over: the size is read
	// after the drop released the grid, and "nobody" then is not the owner
	// taking it.
	for i := 0; i < 4; i++ {
		_ = live.Resize(guestID, 100+i, 30)
		live.FallBehindForTest(guestID)
		// Subscribed again: the screen restarts, and nothing is said about
		// the takeover, because nothing about it changed.
		for {
			_, b, err := c.Read(ctx)
			if err != nil {
				t.Fatal(err)
			}
			var m struct{ T, State string }
			if json.Unmarshal(b, &m) != nil {
				continue
			}
			if m.T == "takeover" {
				t.Fatalf("round %d: the guest was told %q about its takeover when it fell behind", i, m.State)
			}
			if m.T == "reset" {
				break
			}
		}
		waitFor(t, "the guest to hold the grid again", 3000, func() bool { return live.Controller() == guestID })
	}

	// The owner pressing take-control while the guest is between
	// subscriptions is the owner taking it.
	live.FallBehindForTest(guestID)
	if err := live.TakeControl("owner-desk", 120, 40); err != nil {
		t.Fatal(err)
	}
	if st := readTakeover(t, ctx, c); st != "taken" {
		t.Fatalf("state %q after the owner took the grid while the guest was dropped, want taken", st)
	}
	if ctl := live.Controller(); ctl != "owner-desk" {
		t.Errorf("controller = %q, want the owner's", ctl)
	}
}

// Output to a guest is gathered rather than sent a chunk at a time. Two
// seconds of an agent redrawing one line reached a guest that spends a
// millisecond on each frame in 9,600 frames over twelve seconds: the guest's
// screen "froze" and jumped. Gathered, it is a handful of frames, on time.
func TestAGuestScreenKeepsUpWithAChattyPane(t *testing.T) {
	ts, srv := newTestServer(t)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	owner := ownerOnline(t, ctx, ts, srv)
	defer owner.CloseNow()
	project := postJSON[store.Project](t, ts, "/api/projects", `{"path":"`+t.TempDir()+`","name":"chatty"}`)
	sess := postJSON[store.Session](t, ts, "/api/sessions", `{"projectId":"`+project.ID+`","command":["sh","-c","read x; i=0; while [ $i -lt 20000 ]; do printf '\\033[H\\033[2Kspinner %d ' $i; i=$((i+1)); done; echo DONE-CHATTING; exec cat"]}`)
	g := seated(t, ts, sess.ID, "drive")
	c, err := g.screen(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	c.SetReadLimit(1 << 24)
	readUntil(t, ctx, c, "reset")
	time.Sleep(300 * time.Millisecond)
	_ = c.Write(ctx, websocket.MessageBinary, []byte("go\r"))
	start := time.Now()
	frames := 0
	var tail string
	for !strings.Contains(tail, "DONE-CHATTING") {
		typ, b, err := c.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if typ != websocket.MessageBinary {
			continue
		}
		time.Sleep(time.Millisecond) // a browser drawing each frame
		frames++
		tail += string(b)
		if len(tail) > 64 {
			tail = tail[len(tail)-64:]
		}
	}
	// The pane makes it in about a second; a guest a frame per chunk behind
	// is ten. The bound is loose against a slow machine, not against that.
	if took := time.Since(start); frames > 2000 || took > 6*time.Second {
		t.Errorf("%d frames over %v for a pane's burst of small redraws", frames, took.Round(time.Millisecond))
	}
}

// A takeover holds only while its reasons do: the owner here, the seat drive.
func TestATakeoverEndsWhenTheOwnerLeavesOrTheLevelDrops(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.collab.recheck = 200 * time.Millisecond
	srv.collab.awayGrace = 1500 * time.Millisecond
	sess := collabSession(t, ts)
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	owner := ownerOnline(t, ctx, ts, srv)

	// A seat that types only while the owner is here.
	g := seatedOnline(t, ts, sess.ID, "drive", true)
	c, err := g.screen(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	readUntil(t, ctx, c, "reset")
	live, _ := srv.Manager.Get(sess.ID)
	desk, _ := live.Subscribe("owner-desk")
	defer live.Unsubscribe(desk)
	_ = live.TakeControl("owner-desk", 120, 40)

	grant := func() {
		t.Helper()
		_ = c.Write(ctx, websocket.MessageText, []byte(`{"t":"takeover"}`))
		if st := readTakeover(t, ctx, c); st != "asked" {
			t.Fatalf("state %q, want asked", st)
		}
		if st, _ := doJSON(t, ts, http.MethodPost, "/api/collab/seats/"+g.seat+"/takeover", `{"action":"allow"}`); st != http.StatusNoContent {
			t.Fatalf("allow = %d", st)
		}
		if st := readTakeover(t, ctx, c); st != "on" {
			t.Fatalf("state %q, want on", st)
		}
	}
	grant()
	// The owner's page reconnecting is not the owner leaving: gone for
	// less than the grace, the takeover stands.
	owner.Close(websocket.StatusNormalClosure, "")
	time.Sleep(600 * time.Millisecond)
	owner = ownerOnline(t, ctx, ts, srv)
	time.Sleep(1500 * time.Millisecond)
	if ctl := live.Controller(); !strings.HasPrefix(ctl, guestClientPrefix) {
		t.Fatalf("controller = %q after the owner's page reconnected, want the guest still", ctl)
	}
	owner.Close(websocket.StatusNormalClosure, "")
	if st := readTakeover(t, ctx, c); st != "away" {
		t.Fatalf("state %q after the owner left, want away", st)
	}
	if ctl := live.Controller(); ctl != "owner-desk" {
		t.Errorf("controller = %q after the owner left, want it handed back", ctl)
	}
	// With the owner away there is nobody to ask.
	_ = c.Write(ctx, websocket.MessageText, []byte(`{"t":"takeover"}`))
	if st := readTakeover(t, ctx, c); st != "away" {
		t.Errorf("asking with the owner away = %q, want away", st)
	}

	owner = ownerOnline(t, ctx, ts, srv)
	defer owner.CloseNow()
	srv.collab.mu.Lock()
	delete(srv.collab.buckets, g.seat+"|takeover")
	srv.collab.mu.Unlock()
	grant()
	if st, _ := doJSON(t, ts, http.MethodPatch, "/api/collab/seats/"+g.seat, `{"level":"propose"}`); st != http.StatusOK {
		t.Fatalf("patch: %d", st)
	}
	if st := readTakeover(t, ctx, c); st != "none" {
		t.Fatalf("state %q after the seat dropped to propose, want none", st)
	}
	if ctl := live.Controller(); ctl != "owner-desk" {
		t.Errorf("controller = %q after the level dropped", ctl)
	}
	// The socket was a keyboard when it opened: it is told why its keys go
	// nowhere now, and they do.
	_ = c.Write(ctx, websocket.MessageBinary, []byte("echo after-drop\r"))
	if m, _ := readUntil(t, ctx, c, "refused"); m.Why != "level" {
		t.Errorf("refused because %q, want level", m.Why)
	}
	time.Sleep(300 * time.Millisecond)
	if out, _ := srv.Tmux.Capture(ctx, sess.TmuxName); strings.Contains(out, "after-drop") {
		t.Errorf("a lowered seat's keys reached the pane:\n%s", out)
	}
	if st, _ := doJSON(t, ts, http.MethodPost, "/api/collab/seats/"+g.seat+"/takeover", `{"action":"allow"}`); st != http.StatusConflict {
		t.Errorf("allowing a propose seat = %d, want 409", st)
	}
}

func TestAScreenFromAnotherSiteIsRefused(t *testing.T) {
	ts, _ := newTestServer(t)
	sess := collabSession(t, ts)
	g := seated(t, ts, sess.ID, "view")
	u, _ := url.Parse(ts.URL + g.at("/screen"))
	header := http.Header{"Origin": {"http://elsewhere.example"}}
	for _, c := range g.client.Jar.Cookies(u) {
		header.Add("Cookie", c.Name+"="+c.Value)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(ts.URL, "http")+g.at("/screen"), &websocket.DialOptions{HTTPHeader: header}); err == nil {
		c.CloseNow()
		t.Error("a page on another site opened a guest's screen")
	}
}

func TestOneSeatHoldsAFewScreensAtMost(t *testing.T) {
	ts, _ := newTestServer(t)
	sess := collabSession(t, ts)
	g := seated(t, ts, sess.ID, "view")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	for range maxScreensPerSeat {
		c, err := g.screen(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer c.CloseNow()
		readUntil(t, ctx, c, "status")
	}
	if c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(ts.URL, "http")+g.at("/screen"), nil); err == nil {
		c.CloseNow()
		t.Error("an extra screen opened without a cookie")
	}
	if c, err := g.screen(ctx); err == nil {
		c.CloseNow()
		t.Errorf("screen %d opened", maxScreensPerSeat+1)
	}
}

func TestTheGuestPageIsItsOwnRoot(t *testing.T) {
	ts, _ := newTestServer(t)
	for _, p := range []string{"/c/", "/c/anything"} {
		res, _ := anonGET(t, ts, p)
		// The test server has no build; what matters is that it is not the
		// SPA fallback serving index.html for a path under /c/.
		if res.StatusCode == http.StatusOK && res.Header.Get("Cache-Control") != "no-cache" {
			t.Errorf("%s cached: %q", p, res.Header.Get("Cache-Control"))
		}
		if res.Header.Get("X-Frame-Options") != "DENY" {
			t.Errorf("%s can be framed", p)
		}
	}
}

func TestTheSweepEndsExpiredSeatsAndTheirScreens(t *testing.T) {
	ts, srv := newTestServer(t)
	// Only the sweep may end it: the screen's own look at the seat would
	// find it gone two seconds later and hide a sweep that forgot to say so.
	srv.collab.recheck = time.Hour
	sess := collabSession(t, ts)
	g := seated(t, ts, sess.ID, "view")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	c, err := g.screen(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	readUntil(t, ctx, c, "status")
	if _, err := srv.DB.SQL().Exec(`UPDATE collab_seats SET expires_at = ? WHERE id = ?`, time.Now().Unix()-1, g.seat); err != nil {
		t.Fatal(err)
	}
	srv.sweepCollab(ctx)
	ended, _ := readUntil(t, ctx, c, "ended")
	if ended.Why != "expired" {
		t.Errorf("ended because %q, want expired", ended.Why)
	}
	if _, err := srv.DB.CollabSeatByID(ctx, g.seat); err == nil {
		t.Error("the sweep left the expired seat")
	}
}

// A screen that looks at its seat between the owner's delete and endSeat
// finds no row. It used to tell the guest "ended"; the reason is recorded
// before the delete so it tells them what happened.
func TestAScreenLookingDuringARevokeSaysRevoked(t *testing.T) {
	ts, srv := newTestServer(t)
	srv.collab.recheck = time.Hour
	sess := collabSession(t, ts)
	g := seated(t, ts, sess.ID, "view")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	c, err := g.screen(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	readUntil(t, ctx, c, "status")
	// The revoke's first two steps, and a look in between, with no endSeat.
	srv.collab.markEnding(g.seat, "revoked", time.Now())
	if _, err := srv.DB.SQL().Exec(`DELETE FROM collab_seats WHERE id = ?`, g.seat); err != nil {
		t.Fatal(err)
	}
	srv.collab.wakeSeat(g.seat)
	if ended, _ := readUntil(t, ctx, c, "ended"); ended.Why != "revoked" {
		t.Errorf("ended because %q, want revoked", ended.Why)
	}
}

// Opening the screen attaches to the pane and may capture its history; a
// seat doing it in a loop is refused before any of that.
func TestOpeningTheScreenInALoopIsRefused(t *testing.T) {
	ts, _ := newTestServer(t)
	sess := collabSession(t, ts)
	g := seated(t, ts, sess.ID, "view")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	refused := false
	for i := 0; i < 12 && !refused; i++ {
		c, err := g.screen(ctx)
		if err != nil {
			refused = true
			break
		}
		readUntil(t, ctx, c, "status")
		c.Close(websocket.StatusNormalClosure, "")
	}
	if !refused {
		t.Error("twelve screens opened back to back, none refused")
	}
}

// A refused WebSocket handshake tells the page nothing, so hello says when
// the seat has as many screens open as it may.
func TestHelloSaysWhenTheSeatIsOpenEverywhereItMayBe(t *testing.T) {
	ts, _ := newTestServer(t)
	sess := collabSession(t, ts)
	g := seated(t, ts, sess.ID, "view")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	full := func() bool {
		_, body := g.do(http.MethodGet, g.at("/"), "")
		var st struct{ Full bool }
		_ = json.Unmarshal(body, &st)
		return st.Full
	}
	if full() {
		t.Error("full with nothing open")
	}
	for range maxScreensPerSeat {
		c, err := g.screen(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer c.CloseNow()
		readUntil(t, ctx, c, "status")
	}
	if !full() {
		t.Error("not full with every screen open")
	}
}

// The guest's own proposals come back without the panel's ids or the
// owner's label for them.
func TestAGuestSeesItsProposalsAndNothingAboutThePanel(t *testing.T) {
	ts, _ := newTestServer(t)
	sess := collabSession(t, ts)
	g := seated(t, ts, sess.ID, "propose")
	status, created := g.do(http.MethodPost, g.at("/proposals"), `{"text":"run the tests"}`)
	if status != http.StatusCreated {
		t.Fatalf("propose = %d %s", status, created)
	}
	_, hello := g.do(http.MethodGet, g.at("/"), "")
	for name, body := range map[string][]byte{"created": created, "hello": hello} {
		// The label is the owner's word for the guest, not the guest's.
		for _, leak := range []string{sess.ID, "seatId", "sessionId", `"label"`} {
			if strings.Contains(string(body), leak) {
				t.Errorf("%s carries %q: %s", name, leak, body)
			}
		}
	}
	var st struct {
		Proposals []map[string]any
	}
	_ = json.Unmarshal(hello, &st)
	if len(st.Proposals) != 1 || st.Proposals[0]["text"] != "run the tests" || st.Proposals[0]["state"] != "pending" {
		t.Errorf("proposals: %+v", st.Proposals)
	}
	for k := range st.Proposals[0] {
		if k != "id" && k != "text" && k != "state" && k != "createdAt" {
			t.Errorf("a proposal carries %q", k)
		}
	}
}

// The owner's page keeps a list of the event kinds it understands and drops
// any other in silence. Two new kinds were added here and not there, and the
// owner was never asked about a takeover; this compares the lists.
func TestCollabKindsMatchTheClient(t *testing.T) {
	const path = "../../web/src/protocol/wire.ts"
	src, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("cannot read %s, so the two ends were not compared: %v", path, err)
	}
	m := regexp.MustCompile(`export const COLLAB_KINDS = \[([^\]]*)\]`).FindSubmatch(src)
	if m == nil {
		t.Fatalf("COLLAB_KINDS not found in %s; this test is no longer comparing anything", path)
	}
	var client []string
	for _, q := range regexp.MustCompile(`'([a-z]+)'`).FindAllSubmatch(m[1], -1) {
		client = append(client, string(q[1]))
	}
	var server []string
	for _, k := range allCollabKinds {
		server = append(server, string(k))
	}
	if !reflect.DeepEqual(client, server) {
		t.Errorf("the page understands %v, the server sends %v", client, server)
	}

	// And nothing sends a kind outside the list: every call names one of
	// the constants, never a bare string.
	files, _ := filepath.Glob("*.go")
	bare := regexp.MustCompile(`collabChanged\([^,]+, "`)
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, _ := os.ReadFile(f)
		if loc := bare.FindIndex(b); loc != nil {
			t.Errorf("%s sends a collab event with a bare kind: %s", f, b[loc[0]:min(loc[1]+20, len(b))])
		}
	}
}

// The guest's page draws typing ahead for the agents the owner's does, and
// the server decides which for the guest: the same cases as localEcho.test.ts.
func TestEchoAgentMatchesTheClient(t *testing.T) {
	const path = "../../web/src/components/echoAgentCases.json"
	src, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("cannot read %s, so the two ends were not compared: %v", path, err)
	}
	var f struct {
		Cases []struct {
			LaunchProfileID string   `json:"launchProfileId"`
			LaunchCommand   []string `json:"launchCommand"`
			Command         string   `json:"command"`
			Want            string   `json:"want"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(src, &f); err != nil || len(f.Cases) == 0 {
		t.Fatalf("no cases in %s: %v", path, err)
	}
	for _, c := range f.Cases {
		got := echoAgentOf(store.Session{LaunchProfileID: c.LaunchProfileID, LaunchCommand: c.LaunchCommand, Command: c.Command})
		if got != c.Want {
			t.Errorf("%+v: %q, want %q", c, got, c.Want)
		}
	}
}

// A seat that types is told which agent it types into, so its page can draw
// the keys ahead of the round trip as the owner's does; one that cannot type
// is not told, and a pane that is not one of those agents says nothing.
func TestOnlyASeatThatTypesIsToldTheAgent(t *testing.T) {
	ts, srv := newTestServer(t)
	sess := collabSession(t, ts)
	drive := seated(t, ts, sess.ID, "drive")
	if _, st := drive.hello(); st.Echo != "" {
		t.Fatalf("a pane running cat is %q to the guest", st.Echo)
	}
	if _, err := srv.DB.SQL().Exec(`UPDATE sessions SET launch_command = ? WHERE id = ?`, `["/usr/local/bin/claude","--dangerously-skip-permissions"]`, sess.ID); err != nil {
		t.Fatal(err)
	}
	status, st := drive.hello()
	if status != http.StatusOK || st.Echo != "claude" {
		t.Fatalf("a drive seat on Claude Code: %d echo=%q", status, st.Echo)
	}
	for _, level := range []string{"view", "keys", "propose"} {
		g := seated(t, ts, sess.ID, level)
		if _, st := g.hello(); st.Echo != "" {
			t.Errorf("a %s seat is told the agent: %q", level, st.Echo)
		}
		_, body := g.do(http.MethodGet, g.at("/"), "")
		if strings.Contains(string(body), "dangerously") || strings.Contains(string(body), "/usr/local") {
			t.Errorf("a %s seat sees the command line: %s", level, body)
		}
	}
	_, body := drive.do(http.MethodGet, drive.at("/"), "")
	if strings.Contains(string(body), "dangerously") || strings.Contains(string(body), "/usr/local") {
		t.Errorf("the drive seat sees more than the agent's name: %s", body)
	}
}
