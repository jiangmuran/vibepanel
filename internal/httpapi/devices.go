package httpapi

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/jiangmuran/vibepanel/internal/auth"
	"github.com/jiangmuran/vibepanel/internal/store"
	"github.com/jiangmuran/vibepanel/internal/ws"
)

// Who is in, and the way to put them out.
//
// The panel hands out a terminal. Until this file, the only answer to "is
// somebody else signed in" was the activity log, which records that a sign-in
// happened and cannot say whether it is still live; and the only way to end one
// was to change the password, which ends all of them and cannot touch a token.
//
// Three things are listed as one, because they are one question: browsers
// (auth_sessions), API tokens, and the command line, which is an API token
// named "cli" that the CLI mints for itself (cmd/vibepanel/client.go).
//
// A new one is announced to every page that is open, with the button that
// removes it. That is the half that matters: a list is read by somebody who
// already suspects something.
//
// Everything here needs the session cookie and refuses a bearer token. A token
// that could sign the owner's browsers out, or revoke the other tokens, is a
// token that can lock the owner out with one request; and one that could read
// the list has every address the owner signs in from.

// Kinds of device.
const (
	deviceBrowser = "browser"
	deviceAPI     = "api"
	deviceCLI     = "cli"
)

// cliTokenName is the name the CLI gives the token it mints.
const cliTokenName = "cli"

// deviceView is one way in, as the page and the announcement show it.
type deviceView struct {
	// ID is "b" and a digest of the session's token hash, or "t" and the
	// token's id. Not the hash itself: it is what the cookie hashes to, and
	// the list is no place for something one step from a credential.
	ID   string `json:"id"`
	Kind string `json:"kind"`
	// Label is the browser and system for a browser, the token's name
	// otherwise. Client is what the program called itself.
	Label  string `json:"label"`
	Client string `json:"client"`
	IP     string `json:"ip"`
	// Method is password, passkey or setup for a browser, token otherwise;
	// empty when the sign-in predates its being recorded.
	Method     string `json:"method"`
	Prefix     string `json:"prefix,omitempty"`
	CreatedAt  int64  `json:"createdAt"`
	LastSeenAt int64  `json:"lastSeenAt"`
	// Current is the browser asking.
	Current bool `json:"current"`
}

// deviceState is what is remembered between requests.
type deviceState struct {
	mu sync.Mutex
	// seen is the addresses each token has been used from since the panel
	// started. A token used from two machines alternates addresses, and
	// last_ip alone would announce it on every request.
	seen map[string]map[string]struct{}
}

// seenAddrs bounds what one token can make the panel remember.
const seenAddrs = 64

func browserDeviceID(tokenHash []byte) string {
	sum := sha256.Sum256(append([]byte("vibepanel device "), tokenHash...))
	return "b" + hex.EncodeToString(sum[:10])
}

func browserDevice(a store.AuthSession, current []byte) deviceView {
	return deviceView{
		ID: browserDeviceID(a.TokenHash), Kind: deviceBrowser,
		Label: describeUserAgent(a.UserAgent), Client: clipTo(a.UserAgent, 200),
		IP: a.IP, Method: a.Method, CreatedAt: a.CreatedAt, LastSeenAt: a.LastSeenAt,
		Current: len(current) > 0 && string(current) == string(a.TokenHash),
	}
}

func tokenDevice(t store.APIToken) deviceView {
	kind := deviceAPI
	if t.Name == cliTokenName {
		kind = deviceCLI
	}
	return deviceView{
		ID: "t" + t.ID, Kind: kind, Label: t.Name, Client: clipTo(t.LastUserAgent, 200),
		IP: t.LastIP, Method: "token", Prefix: t.Prefix, CreatedAt: t.CreatedAt, LastSeenAt: t.LastUsedAt,
	}
}

func clipTo(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

// describeUserAgent is a browser and a system, from the string a browser
// sends. It is what the browser says about itself and is shown as that: good
// enough to tell the phone from the laptop, and nothing to rely on.
//
// Order matters, because every browser claims to be the ones before it: Edge
// says Chrome and Safari, Chrome says Safari.
func describeUserAgent(ua string) string {
	if ua == "" {
		return ""
	}
	browser := ""
	for _, b := range [][2]string{
		{"Edg", "Edge"}, {"OPR/", "Opera"}, {"Firefox/", "Firefox"}, {"FxiOS", "Firefox"},
		{"CriOS", "Chrome"}, {"Chrome/", "Chrome"}, {"Safari/", "Safari"},
	} {
		if strings.Contains(ua, b[0]) {
			browser = b[1]
			break
		}
	}
	system := ""
	for _, o := range [][2]string{
		{"iPhone", "iPhone"}, {"iPad", "iPad"}, {"Android", "Android"}, {"Windows", "Windows"},
		{"Mac OS X", "macOS"}, {"CrOS", "ChromeOS"}, {"Linux", "Linux"},
	} {
		if strings.Contains(ua, o[0]) {
			system = o[1]
			break
		}
	}
	switch {
	case browser != "" && system != "":
		return browser + " · " + system
	case browser != "":
		return browser
	case system != "":
		return system
	}
	// A program: curl/8.5.0, Go-http-client/1.1.
	if i := strings.IndexAny(ua, " ("); i > 0 {
		ua = ua[:i]
	}
	return clipTo(ua, 40)
}

func (s *Server) registerDeviceRoutes(r chi.Router) {
	r.Get("/settings/devices", s.handleListDevices)
	r.Delete("/settings/devices/{deviceID}", s.handleRemoveDevice)
	r.Post("/settings/devices/remove-others", s.handleRemoveOtherDevices)
}

// deviceOwner is the account asking and its own session's hash, or a refusal
// already written: these routes take a browser's cookie and nothing else.
func (s *Server) deviceOwner(w http.ResponseWriter, r *http.Request) (store.User, []byte, bool) {
	u, ok, err := s.currentUserBySessionOnly(r)
	if err != nil {
		s.writeStoreErr(w, err)
		return store.User{}, nil, false
	}
	if !ok {
		writeErr(w, http.StatusForbidden, "devices are managed from a signed-in browser, not with a token")
		return store.User{}, nil, false
	}
	return u, auth.HashToken(auth.TokenFromRequest(r)), true
}

func (s *Server) listDevices(r *http.Request, u store.User, current []byte) ([]deviceView, error) {
	ctx := r.Context()
	sessions, err := s.DB.ListAuthSessions(ctx, u.ID)
	if err != nil {
		return nil, err
	}
	tokens, err := s.DB.ListAPITokens(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]deviceView, 0, len(sessions)+len(tokens))
	for _, a := range sessions {
		d := browserDevice(a, current)
		if d.Current {
			out = append([]deviceView{d}, out...)
			continue
		}
		out = append(out, d)
	}
	for _, t := range tokens {
		out = append(out, tokenDevice(t))
	}
	return out, nil
}

func (s *Server) handleListDevices(w http.ResponseWriter, r *http.Request) {
	u, current, ok := s.deviceOwner(w, r)
	if !ok {
		return
	}
	list, err := s.listDevices(r, u, current)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleRemoveDevice(w http.ResponseWriter, r *http.Request) {
	u, current, ok := s.deviceOwner(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	id := chi.URLParam(r, "deviceID")
	if tokenID, isToken := strings.CutPrefix(id, "t"); isToken {
		if err := s.DB.DeleteAPIToken(ctx, tokenID); err != nil {
			s.writeStoreErr(w, err)
			return
		}
		s.audit(ctx, "token.revoked", u.Username, s.clientIP(r), tokenID)
		s.devicesChanged()
		w.WriteHeader(http.StatusNoContent)
		return
	}
	sessions, err := s.DB.ListAuthSessions(ctx, u.ID)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	for _, a := range sessions {
		if browserDeviceID(a.TokenHash) != id {
			continue
		}
		// Signing this browser out is what Sign out is for, and it clears the
		// cookie too. Here it would leave a page with a dead one.
		if string(a.TokenHash) == string(current) {
			writeErr(w, http.StatusConflict, "that is this browser; use Sign out")
			return
		}
		if err := s.DB.DeleteAuthSession(ctx, a.TokenHash); err != nil {
			s.writeStoreErr(w, err)
			return
		}
		s.audit(ctx, "device.removed", u.Username, s.clientIP(r), describeUserAgent(a.UserAgent)+" "+a.IP)
		s.devicesChanged()
		w.WriteHeader(http.StatusNoContent)
		return
	}
	writeErr(w, http.StatusNotFound, "no such device")
}

// handleRemoveOtherDevices signs out every browser but this one and, when
// asked, revokes every token.
//
// Tokens only when asked, because they are not the same kind of loss. A
// browser signs in again. A token is in some agent's configuration, and
// revoking it stops that agent until somebody mints another and puts it there;
// the command line is the one exception, which mints itself a new one on its
// next run -- it has the database, so this was never a boundary against it.
func (s *Server) handleRemoveOtherDevices(w http.ResponseWriter, r *http.Request) {
	u, current, ok := s.deviceOwner(w, r)
	if !ok {
		return
	}
	var req struct {
		Tokens bool `json:"tokens"`
	}
	if !decode(w, r, &req) {
		return
	}
	ctx := r.Context()
	browsers, err := s.DB.DeleteOtherAuthSessions(ctx, u.ID, current)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	var tokens int64
	if req.Tokens {
		if tokens, err = s.DB.DeleteUserAPITokens(ctx, u.ID); err != nil {
			s.writeStoreErr(w, err)
			return
		}
	}
	detail := "browsers"
	if req.Tokens {
		detail = "browsers and tokens"
	}
	s.audit(ctx, "device.removed_others", u.Username, s.clientIP(r), detail)
	s.devicesChanged()
	writeJSON(w, http.StatusOK, map[string]int64{"browsers": browsers, "tokens": tokens})
}

// deviceEvent is what is pushed: a device that has just appeared, or nothing
// but the news that the list changed.
type deviceEvent struct {
	T      string      `json:"t"`
	Event  string      `json:"event"`
	Device *deviceView `json:"device,omitempty"`
}

func (s *Server) emitDevice(e deviceEvent) {
	if s.Hub == nil {
		return
	}
	e.T = ws.MsgDevice
	payload, err := json.Marshal(e)
	if err != nil {
		return
	}
	// Only the owner's pages are on this hub. A guest's socket is on the
	// collab hub and a share page has none, so an address never reaches one.
	s.Hub.BroadcastEvent(payload)
}

func (s *Server) devicesChanged() { s.emitDevice(deviceEvent{Event: "changed"}) }

// announceBrowser tells every open page that a browser has just signed in.
// The browser itself has no page open yet, so it is not among them.
func (s *Server) announceBrowser(tokenHash []byte, userAgent, ip, method string) {
	n := time.Now().Unix()
	d := browserDevice(store.AuthSession{TokenHash: tokenHash, UserAgent: userAgent, IP: ip,
		Method: method, CreatedAt: n, LastSeenAt: n}, nil)
	s.emitDevice(deviceEvent{Event: "new", Device: &d})
}

// noteTokenUse announces a token used from an address it has not been used
// from. before is the row as it was.
//
// Not announced: the address it was last used from; one already seen since
// the panel started; and the first use after an upgrade of a token that was in
// use before addresses were recorded, which would otherwise be every token
// the owner has, at once, announcing nothing.
func (s *Server) noteTokenUse(before store.APIToken, ip, userAgent string) {
	s.dev.mu.Lock()
	if s.dev.seen == nil {
		s.dev.seen = map[string]map[string]struct{}{}
	}
	addrs := s.dev.seen[before.ID]
	if addrs == nil {
		addrs = map[string]struct{}{}
		s.dev.seen[before.ID] = addrs
	}
	_, known := addrs[ip]
	if !known && len(addrs) < seenAddrs {
		addrs[ip] = struct{}{}
	}
	s.dev.mu.Unlock()
	if known || before.LastIP == ip || (before.LastIP == "" && before.LastUsedAt > 0) {
		return
	}
	after := before
	after.LastIP, after.LastUserAgent, after.LastUsedAt = ip, userAgent, time.Now().Unix()
	d := tokenDevice(after)
	s.emitDevice(deviceEvent{Event: "new", Device: &d})
}
