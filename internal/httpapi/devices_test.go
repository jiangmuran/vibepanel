package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/jiangmuran/vibepanel/internal/auth"
	"github.com/jiangmuran/vibepanel/internal/id"
	"github.com/jiangmuran/vibepanel/internal/store"
)

const testPassword = `{"username":"tester","password":"a sufficiently long password"}`

// secondBrowser signs another browser in, with its own cookie jar and a
// browser's user agent.
func secondBrowser(t *testing.T, ts *httptest.Server, srv *Server, ua string) *http.Client {
	t.Helper()
	c := anonymousClient(t)
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/auth/login", strings.NewReader(testPassword))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", ua)
	res, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("second sign-in: %d", res.StatusCode)
	}
	srv.Auth.Throttle.Succeed("127.0.0.1")
	return c
}

func mintToken(t *testing.T, srv *Server, name string) string {
	t.Helper()
	ctx := context.Background()
	u, err := srv.DB.UserByName(ctx, "tester")
	if err != nil {
		t.Fatal(err)
	}
	tok, _ := auth.NewToken()
	if _, err := srv.DB.CreateAPIToken(ctx, id.New(), auth.HashToken(tok), tok[:8], name, u.ID); err != nil {
		t.Fatal(err)
	}
	return tok
}

func do(t *testing.T, c *http.Client, method, url, bearer, body string) (int, []byte) {
	t.Helper()
	req, _ := http.NewRequest(method, url, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	res, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, b
}

func devicesOf(t *testing.T, c *http.Client, ts *httptest.Server) []deviceView {
	t.Helper()
	code, b := do(t, c, http.MethodGet, ts.URL+"/api/settings/devices", "", "")
	if code != http.StatusOK {
		t.Fatalf("list: %d %s", code, b)
	}
	var out []deviceView
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

const phoneUA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"

func TestTheListNamesEveryWayIn(t *testing.T) {
	ts, srv := newTestServer(t)
	secondBrowser(t, ts, srv, phoneUA)
	api := mintToken(t, srv, "ci")
	mintToken(t, srv, "cli")
	// Used once, so there is somewhere it was used from.
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/state", nil)
	req.Header.Set("Authorization", "Bearer "+api)
	req.Header.Set("User-Agent", "curl/8.5.0")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()

	list := devicesOf(t, ts.Client(), ts)
	if len(list) != 4 {
		t.Fatalf("%d devices: %+v", len(list), list)
	}
	if !list[0].Current || list[0].Kind != deviceBrowser || list[0].Method != "setup" {
		t.Errorf("this browser is not first and marked: %+v", list[0])
	}
	by := map[string]deviceView{}
	for _, d := range list {
		by[d.Kind+"/"+d.Label] = d
	}
	phone := by["browser/Safari · iPhone"]
	if phone.ID == "" || phone.Current || phone.Method != "password" || phone.IP != "127.0.0.1" {
		t.Errorf("the phone: %+v", phone)
	}
	ci := by["api/ci"]
	if ci.IP != "127.0.0.1" || ci.Client != "curl/8.5.0" || ci.Method != "token" || ci.LastSeenAt == 0 || ci.Prefix == "" {
		t.Errorf("the token: %+v", ci)
	}
	if cli := by["cli/cli"]; cli.ID == "" || cli.LastSeenAt != 0 {
		t.Errorf("the command line: %+v", cli)
	}
	// Nothing one step from a credential.
	_, raw := do(t, ts.Client(), http.MethodGet, ts.URL+"/api/settings/devices", "", "")
	for _, a := range mustSessions(t, srv) {
		if strings.Contains(string(raw), string(a.TokenHash)) || strings.Contains(string(raw), hexOf(a.TokenHash)) {
			t.Error("the list carries a session's token hash")
		}
	}
}

func hexOf(b []byte) string {
	const digits = "0123456789abcdef"
	out := make([]byte, 0, len(b)*2)
	for _, c := range b {
		out = append(out, digits[c>>4], digits[c&15])
	}
	return string(out)
}

func mustSessions(t *testing.T, srv *Server) []store.AuthSession {
	t.Helper()
	u, err := srv.DB.UserByName(context.Background(), "tester")
	if err != nil {
		t.Fatal(err)
	}
	list, err := srv.DB.ListAuthSessions(context.Background(), u.ID)
	if err != nil {
		t.Fatal(err)
	}
	return list
}

// A token that could do any of this could lock the owner out with it.
func TestATokenCannotSeeOrRemoveDevices(t *testing.T) {
	ts, srv := newTestServer(t)
	other := secondBrowser(t, ts, srv, phoneUA)
	tok := mintToken(t, srv, "ci")
	victim := ""
	for _, d := range devicesOf(t, ts.Client(), ts) {
		if d.Kind == deviceBrowser && !d.Current {
			victim = d.ID
		}
	}
	bare := &http.Client{}
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodGet, "/api/settings/devices", ""},
		{http.MethodDelete, "/api/settings/devices/" + victim, ""},
		{http.MethodPost, "/api/settings/devices/remove-others", `{"tokens":true}`},
	} {
		if code, b := do(t, bare, tc.method, ts.URL+tc.path, tok, tc.body); code != http.StatusForbidden {
			t.Errorf("%s %s with a token: %d %s", tc.method, tc.path, code, b)
		}
		// And beside a cookie: the token is what was presented.
		if code, _ := do(t, ts.Client(), tc.method, ts.URL+tc.path, tok, tc.body); code != http.StatusForbidden {
			t.Errorf("%s %s with a token and a cookie: %d", tc.method, tc.path, code)
		}
	}
	if code, _ := do(t, other, http.MethodGet, ts.URL+"/api/state", "", ""); code != http.StatusOK {
		t.Errorf("the other browser was signed out by a token: %d", code)
	}
	if code, _ := do(t, bare, http.MethodGet, ts.URL+"/api/state", tok, ""); code != http.StatusOK {
		t.Errorf("the token was revoked by a token: %d", code)
	}
}

func TestRemovingADeviceEndsItAndOnlyIt(t *testing.T) {
	ts, srv := newTestServer(t)
	phone := secondBrowser(t, ts, srv, phoneUA)
	tok := mintToken(t, srv, "ci")
	var phoneID, tokenID, mine string
	for _, d := range devicesOf(t, ts.Client(), ts) {
		switch {
		case d.Current:
			mine = d.ID
		case d.Kind == deviceBrowser:
			phoneID = d.ID
		default:
			tokenID = d.ID
		}
	}
	if code, _ := do(t, ts.Client(), http.MethodDelete, ts.URL+"/api/settings/devices/"+mine, "", ""); code != http.StatusConflict {
		t.Errorf("removing this browser: %d", code)
	}
	if code, _ := do(t, ts.Client(), http.MethodDelete, ts.URL+"/api/settings/devices/bnope", "", ""); code != http.StatusNotFound {
		t.Errorf("an unknown device: %d", code)
	}
	if code, _ := do(t, ts.Client(), http.MethodDelete, ts.URL+"/api/settings/devices/"+phoneID, "", ""); code != http.StatusNoContent {
		t.Fatalf("removing the phone: %d", code)
	}
	if code, _ := do(t, phone, http.MethodGet, ts.URL+"/api/state", "", ""); code != http.StatusUnauthorized {
		t.Errorf("the phone still gets in: %d", code)
	}
	bare := &http.Client{}
	if code, _ := do(t, bare, http.MethodGet, ts.URL+"/api/state", tok, ""); code != http.StatusOK {
		t.Errorf("removing the phone took the token with it: %d", code)
	}
	if code, _ := do(t, ts.Client(), http.MethodDelete, ts.URL+"/api/settings/devices/"+tokenID, "", ""); code != http.StatusNoContent {
		t.Fatalf("removing the token: %d", code)
	}
	if code, _ := do(t, bare, http.MethodGet, ts.URL+"/api/state", tok, ""); code != http.StatusUnauthorized {
		t.Errorf("the token still gets in: %d", code)
	}
	if code, _ := do(t, ts.Client(), http.MethodGet, ts.URL+"/api/state", "", ""); code != http.StatusOK {
		t.Errorf("this browser was signed out: %d", code)
	}
	// The phone tries to remove the owner's browser with its dead cookie.
	if code, _ := do(t, phone, http.MethodDelete, ts.URL+"/api/settings/devices/"+mine, "", ""); code == http.StatusNoContent {
		t.Error("a removed browser removed another")
	}
}

func TestRemovingTheOthersKeepsThisOneAndAsksAboutTokens(t *testing.T) {
	ts, srv := newTestServer(t)
	a := secondBrowser(t, ts, srv, phoneUA)
	b := secondBrowser(t, ts, srv, "Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/140.0")
	tok := mintToken(t, srv, "ci")
	bare := &http.Client{}

	code, body := do(t, ts.Client(), http.MethodPost, ts.URL+"/api/settings/devices/remove-others", "", `{}`)
	if code != http.StatusOK || !strings.Contains(string(body), `"browsers":2`) || !strings.Contains(string(body), `"tokens":0`) {
		t.Fatalf("%d %s", code, body)
	}
	for _, c := range []*http.Client{a, b} {
		if code, _ := do(t, c, http.MethodGet, ts.URL+"/api/state", "", ""); code != http.StatusUnauthorized {
			t.Errorf("another browser still gets in: %d", code)
		}
	}
	if code, _ := do(t, ts.Client(), http.MethodGet, ts.URL+"/api/state", "", ""); code != http.StatusOK {
		t.Fatalf("this browser was signed out: %d", code)
	}
	if code, _ := do(t, bare, http.MethodGet, ts.URL+"/api/state", tok, ""); code != http.StatusOK {
		t.Errorf("a token was revoked without being asked for: %d", code)
	}
	code, body = do(t, ts.Client(), http.MethodPost, ts.URL+"/api/settings/devices/remove-others", "", `{"tokens":true}`)
	if code != http.StatusOK || !strings.Contains(string(body), `"tokens":1`) {
		t.Fatalf("%d %s", code, body)
	}
	if code, _ := do(t, bare, http.MethodGet, ts.URL+"/api/state", tok, ""); code != http.StatusUnauthorized {
		t.Errorf("the token still gets in: %d", code)
	}
	if n := len(devicesOf(t, ts.Client(), ts)); n != 1 {
		t.Errorf("%d devices left", n)
	}
}

// deviceEvents reads the socket's device messages into a channel.
func deviceEvents(t *testing.T, ts *httptest.Server) <-chan deviceEvent {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(ts.URL, "http")+"/ws", wsDialOptions(t, ts))
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { cancel(); c.CloseNow() })
	out := make(chan deviceEvent, 16)
	go func() {
		for {
			_, b, err := c.Read(ctx)
			if err != nil {
				return
			}
			var e deviceEvent
			if json.Unmarshal(b, &e) == nil && e.T == "device" {
				out <- e
			}
		}
	}()
	return out
}

func next(t *testing.T, ch <-chan deviceEvent, what string) deviceEvent {
	t.Helper()
	select {
	case e := <-ch:
		return e
	case <-time.After(5 * time.Second):
		t.Fatalf("no announcement: %s", what)
		return deviceEvent{}
	}
}

func quiet(t *testing.T, ch <-chan deviceEvent, what string) {
	t.Helper()
	select {
	case e := <-ch:
		t.Fatalf("%s was announced: %+v %+v", what, e, e.Device)
	case <-time.After(300 * time.Millisecond):
	}
}

func waitForViewer(t *testing.T, srv *Server) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); srv.Hub.Connections() == 0; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the page never connected")
		}
	}
}

func TestASignInIsAnnouncedToThePagesAlreadyOpen(t *testing.T) {
	ts, srv := newTestServer(t)
	events := deviceEvents(t, ts)
	waitForViewer(t, srv)

	secondBrowser(t, ts, srv, phoneUA)
	e := next(t, events, "a browser signing in")
	if e.Event != "new" || e.Device == nil {
		t.Fatalf("%+v", e)
	}
	d := *e.Device
	if d.Kind != deviceBrowser || d.Label != "Safari · iPhone" || d.IP != "127.0.0.1" || d.Method != "password" || d.Current {
		t.Errorf("announced as %+v", d)
	}
	// The id in the announcement is the one the button removes.
	if code, _ := do(t, ts.Client(), http.MethodDelete, ts.URL+"/api/settings/devices/"+d.ID, "", ""); code != http.StatusNoContent {
		t.Fatalf("removing the announced device: %d", code)
	}
	if e := next(t, events, "the list changing"); e.Event != "changed" || e.Device != nil {
		t.Errorf("%+v", e)
	}
	// A wrong password is nobody arriving.
	c := anonymousClient(t)
	res, _ := c.Post(ts.URL+"/api/auth/login", "application/json", strings.NewReader(`{"username":"tester","password":"wrong wrong wrong"}`))
	res.Body.Close()
	quiet(t, events, "a failed sign-in")
}

func TestATokenUsedSomewhereNewIsAnnouncedOnce(t *testing.T) {
	ts, srv := newTestServer(t)
	events := deviceEvents(t, ts)
	waitForViewer(t, srv)
	tok := mintToken(t, srv, "cli")
	bare := &http.Client{}

	do(t, bare, http.MethodGet, ts.URL+"/api/state", tok, "")
	e := next(t, events, "a token's first use")
	if e.Device == nil || e.Device.Kind != deviceCLI || e.Device.IP != "127.0.0.1" || e.Device.Method != "token" {
		t.Fatalf("%+v %+v", e, e.Device)
	}
	do(t, bare, http.MethodGet, ts.URL+"/api/state", tok, "")
	quiet(t, events, "the same token from the same address")

	// The same row, seen from other addresses.
	row := store.APIToken{ID: "x", Name: "ci", LastIP: "10.0.0.1", LastUsedAt: 5}
	srv.noteTokenUse(row, "10.0.0.2", "curl/8")
	if e := next(t, events, "a second address"); e.Device.IP != "10.0.0.2" || e.Device.Kind != deviceAPI {
		t.Errorf("%+v", e.Device)
	}
	// Back and forth between the two is two machines, already announced.
	row.LastIP = "10.0.0.2"
	srv.noteTokenUse(row, "10.0.0.1", "curl/8")
	next(t, events, "the first address, not seen since the panel started")
	row.LastIP = "10.0.0.1"
	srv.noteTokenUse(row, "10.0.0.2", "curl/8")
	quiet(t, events, "an address already seen")

	// In use before addresses were recorded: its first use after the upgrade
	// says nothing new.
	srv.noteTokenUse(store.APIToken{ID: "old", Name: "old", LastUsedAt: 5}, "10.0.0.9", "curl/8")
	quiet(t, events, "a token from before the upgrade")
}

func TestDescribeUserAgent(t *testing.T) {
	for ua, want := range map[string]string{
		phoneUA: "Safari · iPhone",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36":             "Chrome · macOS",
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0":     "Edge · Windows",
		"Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0":                                                            "Firefox · Linux",
		"Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36":             "Chrome · Android",
		"Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.0.0 Mobile/15E148 Safari/604.1": "Chrome · iPad",
		"curl/8.5.0":         "curl/8.5.0",
		"Go-http-client/1.1": "Go-http-client/1.1",
		"":                   "",
	} {
		if got := describeUserAgent(ua); got != want {
			t.Errorf("%q: %q, want %q", ua, got, want)
		}
	}
}
