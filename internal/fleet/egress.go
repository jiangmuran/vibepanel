package fleet

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jiangmuran/vibepanel/internal/netguard"
)

// Egress is the allow-list proxy: CONNECT for https, and absolute-URI
// requests for plain http.
//
// An instance whose egress is allow-list cannot open a connection anywhere
// but loopback (the firewall's rule on its uid), so this is its only way out,
// and the list is decided here, by name. A firewall cannot decide by name --
// it sees addresses, and one CDN address serves ten thousand names -- which is
// why the list is a proxy's job and the "only through the proxy" is the
// firewall's.
type Egress struct {
	mu  sync.RWMutex
	pol *Policy
	// Resolve is net.DefaultResolver's, swappable for tests.
	Resolve func(ctx context.Context, host string) ([]netip.Addr, error)
	// Dial is net.Dialer's, swappable for tests.
	Dial func(ctx context.Context, network, addr string) (net.Conn, error)

	// Refused counts what each instance was refused, by host, so an operator
	// tuning a list sees "npm.pkg.github.com ×14" instead of guessing.
	refusedMu sync.Mutex
	Refused   map[string]map[string]int
}

// SetPolicy swaps in a new policy.
func (e *Egress) SetPolicy(p *Policy) {
	e.mu.Lock()
	e.pol = p
	e.mu.Unlock()
}

func (e *Egress) policy() *Policy {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.pol
}

func (e *Egress) resolve(ctx context.Context, host string) ([]netip.Addr, error) {
	if e.Resolve != nil {
		return e.Resolve(ctx, host)
	}
	return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
}

func (e *Egress) dial(ctx context.Context, addr string) (net.Conn, error) {
	if e.Dial != nil {
		return e.Dial(ctx, "tcp", addr)
	}
	d := net.Dialer{Timeout: 10 * time.Second}
	return d.DialContext(ctx, "tcp", addr)
}

// who reads Proxy-Authorization: Basic <instance>:<token>. The name must
// match the token's instance; a token alone would do, and the name is there
// so that a proxy URL pasted into a ticket says whose it is.
func (e *Egress) who(r *http.Request) *Desired {
	auth := r.Header.Get("Proxy-Authorization")
	raw, ok := strings.CutPrefix(auth, "Basic ")
	if !ok {
		return nil
	}
	dec, err := base64.StdEncoding.DecodeString(strings.TrimSpace(raw))
	if err != nil {
		return nil
	}
	name, token, ok := strings.Cut(string(dec), ":")
	if !ok {
		return nil
	}
	d := e.policy().Instance(token)
	if d == nil || subtle.ConstantTimeCompare([]byte(d.Name), []byte(name)) != 1 {
		return nil
	}
	return d
}

// ErrNotAllowed is a destination the instance's list does not name.
var ErrNotAllowed = errors.New("not on this instance's allow-list")

// ErrNotPublic is a listed name that resolves only to addresses that are not
// public. Distinct from ErrNotAllowed because the fix is different: the name
// is on the list already, and what is missing is a prefix covering where it
// points. `host usage` said "add to network.allow" for both, which sent the
// operator to add a name that was already there.
var ErrNotPublic = errors.New("resolves only to addresses that are not public, and no prefix on the list covers them")

// Check decides a destination and returns the address to dial: the checked
// one, never the name again, so the answer that was checked is the address
// that is used (a second lookup is where a rebinding resolver wins).
func (e *Egress) Check(ctx context.Context, d *Desired, host string, port int) (string, error) {
	if d.Egress != EgressAllowList {
		// An instance on all, none or an exit has no business here: all
		// does not need a proxy, and none must not be given one.
		return "", fmt.Errorf("this instance's egress is %s, not allow-list", d.Egress)
	}
	host = strings.TrimSuffix(strings.ToLower(strings.Trim(host, "[]")), ".")
	coveredBy := func(ip netip.Addr) bool {
		for _, a := range d.Allow {
			if a.MatchAddr(ip) {
				return true
			}
		}
		return false
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if !coveredBy(ip) {
			return "", ErrNotAllowed
		}
		return net.JoinHostPort(ip.Unmap().String(), strconv.Itoa(port)), nil
	}
	named := false
	for _, a := range d.Allow {
		if a.MatchName(host, port) {
			named = true
			break
		}
	}
	if !named {
		return "", ErrNotAllowed
	}
	rctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	addrs, err := e.resolve(rctx, host)
	if err != nil {
		return "", fmt.Errorf("cannot resolve %s: %w", host, err)
	}
	for _, ip := range addrs {
		if netguard.Public(ip) || coveredBy(ip) {
			return net.JoinHostPort(ip.Unmap().String(), strconv.Itoa(port)), nil
		}
	}
	// The addresses stay out of the answer: it goes to the instance, and
	// what an internal name resolves to is the host's to know.
	return "", fmt.Errorf("%s %w", host, ErrNotPublic)
}

// RefusedNotPublic marks, in the refused counts, a listed name refused for
// where it resolves rather than for not being listed.
const RefusedNotPublic = "(listed, but not a public address)"

func (e *Egress) refuse(w http.ResponseWriter, d *Desired, host string, err error) {
	if d != nil {
		e.refusedMu.Lock()
		if e.Refused == nil {
			e.Refused = map[string]map[string]int{}
		}
		m := e.Refused[d.Name]
		if m == nil {
			m = map[string]int{}
			e.Refused[d.Name] = m
		}
		key := host
		if errors.Is(err, ErrNotPublic) {
			key = host + " " + RefusedNotPublic
		}
		if _, ok := m[key]; ok || len(m) < 200 {
			m[key]++
		}
		e.refusedMu.Unlock()
	}
	http.Error(w, "vibepanel egress proxy: "+host+": "+err.Error()+
		"\nAsk whoever runs this machine to add it to network.allow in this instance's profile.", http.StatusForbidden)
}

func (e *Egress) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	d := e.who(r)
	if d == nil {
		w.Header().Set("Proxy-Authenticate", `Basic realm="vibepanel"`)
		http.Error(w, "vibepanel egress proxy: this proxy needs the instance's credentials (they are in HTTPS_PROXY in every session)", http.StatusProxyAuthRequired)
		return
	}
	if r.Method == http.MethodConnect {
		e.connect(w, r, d)
		return
	}
	if r.URL.Scheme != "http" || r.URL.Host == "" {
		http.Error(w, "vibepanel egress proxy: send https through CONNECT, and http as an absolute URL", http.StatusBadRequest)
		return
	}
	host, port := r.URL.Hostname(), 80
	if p := r.URL.Port(); p != "" {
		port, _ = strconv.Atoi(p)
	}
	addr, err := e.Check(r.Context(), d, host, port)
	if err != nil {
		e.refuse(w, d, host, err)
		return
	}
	tr := &http.Transport{
		DialContext:       func(ctx context.Context, _, _ string) (net.Conn, error) { return e.dial(ctx, addr) },
		DisableKeepAlives: true,
		Proxy:             nil,
	}
	out := r.Clone(r.Context())
	out.RequestURI = ""
	out.Header.Del("Proxy-Authorization")
	out.Header.Del("Proxy-Connection")
	resp, err := tr.RoundTrip(out)
	if err != nil {
		// The name, not the error: a dial error carries the address it
		// dialled, and Check keeps what a name resolves to the host's.
		http.Error(w, "vibepanel egress proxy: "+host+" could not be reached", http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	for k, v := range resp.Header {
		w.Header()[k] = v
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

func (e *Egress) connect(w http.ResponseWriter, r *http.Request, d *Desired) {
	host, portS, err := net.SplitHostPort(r.Host)
	if err != nil {
		http.Error(w, "vibepanel egress proxy: CONNECT needs host:port", http.StatusBadRequest)
		return
	}
	port, _ := strconv.Atoi(portS)
	addr, err := e.Check(r.Context(), d, host, port)
	if err != nil {
		e.refuse(w, d, host, err)
		return
	}
	upstream, err := e.dial(r.Context(), addr)
	if err != nil {
		http.Error(w, "vibepanel egress proxy: "+host+" could not be reached", http.StatusBadGateway)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		upstream.Close()
		http.Error(w, "vibepanel egress proxy: cannot tunnel", http.StatusInternalServerError)
		return
	}
	client, buf, err := hj.Hijack()
	if err != nil {
		upstream.Close()
		return
	}
	_, _ = client.Write([]byte("HTTP/1.1 200 Connection established\r\n\r\n"))
	// Anything the client sent after the CONNECT line and before our answer
	// (a TLS ClientHello from an eager client) is already in the buffer.
	if n := buf.Reader.Buffered(); n > 0 {
		pre, _ := buf.Reader.Peek(n)
		_, _ = upstream.Write(pre)
	}
	// Either side ending ends both. Half-closing and waiting for the other
	// direction leaks a goroutine and a connection for as long as an idle
	// upstream keeps its end open after the client has gone.
	done := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(upstream, client)
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(client, upstream)
		done <- struct{}{}
	}()
	<-done
	client.Close()
	upstream.Close()
	<-done
}
