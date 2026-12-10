package fleet

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

// Policy is what the host daemon enforces, rebuilt from the files on every
// reload and swapped in whole, so a request is decided against one
// consistent view and never half of an old one.
type Policy struct {
	byToken  map[[32]byte]*Desired
	accounts map[string]brokerAccount
	// Skipped says which profiles could not be read, for the log.
	Skipped []string
	// KeyErrors says which keys could not be read, for the log.
	KeyErrors []string
}

type brokerAccount struct {
	kind     string
	upstream *url.URL
	keyFile  string
	k        *keyCell
}

// keyCell is an account's key, read again while it cannot be read.
//
// A key the daemon could not open when it loaded -- a directory above it it
// could not pass, a file made after it started -- was a 503 until something
// happened to reload it, and nothing did: apply's fingerprint is the key's
// content as root reads it, which a permission fix does not change. So a
// missing key is tried again at the next request, at most every
// keyRetry.
type keyCell struct {
	mu   sync.Mutex
	key  string
	last time.Time
}

const keyRetry = 2 * time.Second

func (a brokerAccount) key() string {
	if a.k == nil {
		return ""
	}
	a.k.mu.Lock()
	defer a.k.mu.Unlock()
	if a.k.key == "" && a.keyFile != "" && time.Since(a.k.last) >= keyRetry {
		a.k.last = time.Now()
		if k, err := ReadKeyFile(a.keyFile); err == nil {
			a.k.key = k
		}
	}
	return a.k.key
}

// LoadPolicy reads host.toml, every profile, the state and the key files.
func LoadPolicy(p Paths) (*Policy, error) {
	h, err := LoadHost(p)
	if err != nil {
		return nil, err
	}
	st, err := LoadState(p)
	if err != nil {
		return nil, err
	}
	pol := &Policy{byToken: map[[32]byte]*Desired{}, accounts: map[string]brokerAccount{}}
	names, err := ListProfiles(p)
	if err != nil {
		return nil, err
	}
	for _, n := range names {
		// One profile that no longer parses or resolves is one instance
		// whose token answers 401 until it is fixed, not a daemon that will
		// not start and takes every other instance's AI accounts and egress
		// proxy down with it after the next reboot.
		pr, err := LoadProfile(p, n)
		if err != nil {
			pol.Skipped = append(pol.Skipped, err.Error())
			continue
		}
		d, err := Resolve(h, n, pr)
		if err != nil {
			pol.Skipped = append(pol.Skipped, n+": "+err.Error())
			continue
		}
		is, ok := st.Instances[n]
		if !ok || is.Token == "" {
			continue // declared and never applied: it has no token to present
		}
		pol.byToken[hashToken(is.Token)] = d
	}
	for n, a := range h.Accounts {
		base := a.BaseURL
		if base == "" {
			base = DefaultUpstream(a.Kind)
		}
		u, _ := url.Parse(base)
		cell := &keyCell{last: time.Now()}
		// One unreadable key is one account that answers 503 (and is tried
		// again: keyCell), not a daemon that will not start and takes every
		// other account and the egress proxy down with it. Read as
		// ReadKeyFile reads: never through a link, a regular file only.
		if k, err := ReadKeyFile(a.KeyFile); err == nil {
			cell.key = k
		} else {
			pol.KeyErrors = append(pol.KeyErrors, "account "+n+": "+err.Error())
		}
		pol.accounts[n] = brokerAccount{kind: a.Kind, upstream: u, keyFile: a.KeyFile, k: cell}
	}
	return pol, nil
}

// Instance names the instance a token belongs to, or nil.
//
// Looked up by the token's hash: the map's own comparison is not constant
// time, and over a hash a timing difference says nothing about the token.
func (pol *Policy) Instance(token string) *Desired {
	if pol == nil || token == "" {
		return nil
	}
	return pol.byToken[hashToken(token)]
}

func hashToken(t string) [32]byte { return sha256.Sum256([]byte(t)) }

// Broker is the key proxy: /a/<account>/<the provider's path>.
//
// An instance presents its own token where the provider's key would go --
// x-api-key or Authorization: Bearer, whichever its client sends -- and the
// broker replaces it with the key. That one substitution is the whole of
// "shared but isolated" for AI accounts: every instance that may use an
// account uses it, none of them can take it away with them, the host can count
// each one's use and cut one off by editing one line, and an instance that
// was never given it gets 403 from a process it cannot read the memory of.
type Broker struct {
	mu    sync.RWMutex
	pol   *Policy
	Usage *Usage
}

// SetPolicy swaps in a new policy.
func (b *Broker) SetPolicy(p *Policy) {
	b.mu.Lock()
	b.pol = p
	b.mu.Unlock()
}

func (b *Broker) policy() *Policy {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.pol
}

func presentedToken(r *http.Request) string {
	if k := r.Header.Get("X-Api-Key"); k != "" {
		return k
	}
	if a := r.Header.Get("Authorization"); len(a) > 7 && strings.EqualFold(a[:7], "bearer ") {
		return strings.TrimSpace(a[7:])
	}
	return ""
}

func (b *Broker) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	pol := b.policy()
	rest, ok := strings.CutPrefix(r.URL.Path, "/a/")
	if !ok {
		http.Error(w, "vibepanel key proxy: the path is /a/<account>/...", http.StatusNotFound)
		return
	}
	account, path, _ := strings.Cut(rest, "/")
	// The rest of the path is appended to the account's base URL, so a dot
	// segment would climb out of it: with base_url pointing at a gateway's
	// /team-a, "/a/acct/../../key/generate" is the gateway's admin route
	// with the account's key attached.
	if !cleanPath(path) {
		writeProviderError(w, http.StatusBadRequest, "vibepanel key proxy: that path is not one a provider serves")
		return
	}
	d := pol.Instance(presentedToken(r))
	if d == nil {
		writeProviderError(w, http.StatusUnauthorized, "vibepanel key proxy: this is not an instance token")
		return
	}
	acct, known := pol.accounts[account]
	if !known || !d.Uses(account) {
		// The same answer for "no such account" and "not yours": an
		// instance is not told the names of accounts it was not given.
		writeProviderError(w, http.StatusForbidden, "vibepanel key proxy: this instance may not use the account "+account)
		return
	}
	key := acct.key()
	if key == "" || acct.upstream == nil {
		// Counted: `host usage` is where an operator looks first, and an
		// account failing every request there showed nothing at all.
		b.Usage.record(d.Name, account, http.StatusServiceUnavailable, 0, 0)
		writeProviderError(w, http.StatusServiceUnavailable, "vibepanel key proxy: the account "+account+" has no readable key on this host")
		return
	}

	up := acct.upstream
	rp := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(up)
			pr.Out.URL.Path = strings.TrimSuffix(up.Path, "/") + "/" + path
			pr.Out.URL.RawPath = ""
			pr.Out.Host = up.Host
			h := pr.Out.Header
			for _, k := range []string{"X-Api-Key", "Authorization", "Proxy-Authorization", "Cookie", "X-Forwarded-For", "Forwarded"} {
				h.Del(k)
			}
			switch acct.kind {
			case "anthropic":
				h.Set("X-Api-Key", key)
			default:
				h.Set("Authorization", "Bearer "+key)
			}
		},
		// Streaming responses are the normal case: flush every write, or an
		// agent waits for a whole answer before seeing its first token.
		FlushInterval: -1,
		ModifyResponse: func(resp *http.Response) error {
			stream := strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream")
			resp.Body = b.Usage.meter(d.Name, account, resp.StatusCode, resp.Body, stream)
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			b.Usage.record(d.Name, account, http.StatusBadGateway, 0, 0)
			writeProviderError(w, http.StatusBadGateway, "vibepanel key proxy: the provider could not be reached")
		},
	}
	rp.ServeHTTP(w, r)
}

// cleanPath refuses empty, "." and ".." segments, decoded or not.
func cleanPath(p string) bool {
	if p == "" {
		return true
	}
	for _, seg := range strings.Split(p, "/") {
		switch seg {
		case "", ".", "..":
			return false
		}
		if strings.ContainsAny(seg, "\\%") {
			return false
		}
	}
	return true
}

// writeProviderError answers in the shape both providers' clients print, so
// an agent shows the sentence rather than "unexpected response".
func writeProviderError(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"type":  "error",
		"error": map[string]string{"type": "vibepanel_proxy", "message": msg},
	})
}

// Usage counts each instance's use of each account.
type Usage struct {
	mu    sync.Mutex
	Since int64                         `json:"since"`
	By    map[string]map[string]*Counts `json:"by"` // instance -> account -> counts
	dirty bool
}

// Counts is one instance's use of one account.
type Counts struct {
	Requests int64 `json:"requests"`
	Errors   int64 `json:"errors"`
	Input    int64 `json:"inputTokens"`
	Output   int64 `json:"outputTokens"`
	Last     int64 `json:"last"`
}

// NewUsage starts counting, or continues from a saved file.
func NewUsage(path string) *Usage {
	u := &Usage{Since: time.Now().Unix(), By: map[string]map[string]*Counts{}}
	if raw, err := os.ReadFile(path); err == nil {
		_ = json.Unmarshal(raw, u)
		if u.By == nil {
			u.By = map[string]map[string]*Counts{}
		}
	}
	return u
}

func (u *Usage) record(inst, account string, status int, in, out int64) {
	if u == nil {
		return
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	m := u.By[inst]
	if m == nil {
		m = map[string]*Counts{}
		u.By[inst] = m
	}
	c := m[account]
	if c == nil {
		c = &Counts{}
		m[account] = c
	}
	c.Requests++
	if status >= 400 {
		c.Errors++
	}
	c.Input += in
	c.Output += out
	c.Last = time.Now().Unix()
	u.dirty = true
}

// Save writes the counts if they changed.
func (u *Usage) Save(path string) error {
	u.mu.Lock()
	if !u.dirty {
		u.mu.Unlock()
		return nil
	}
	raw, err := json.MarshalIndent(u, "", "  ")
	u.dirty = false
	u.mu.Unlock()
	if err == nil {
		err = WriteAtomic(path, raw, 0o644)
	}
	if err != nil {
		u.mu.Lock()
		u.dirty = true // try again on the next tick
		u.mu.Unlock()
	}
	return err
}

// meter reads token counts out of a response as it passes, and records them
// when it ends.
//
// Both providers put the counts in a "usage" object: once at the end of a
// plain response; spread over a stream (Anthropic's message_start carries the
// input, message_delta the running output). Each field is the largest value
// seen, not a sum, because the stream's output count is cumulative. Best
// effort by design: a response this cannot parse still reaches the agent
// unchanged, and is counted as a request with no tokens.
//
// A stream is read line by line. Anything else is read whole (to a cap) and
// parsed once at the end: a plain response may be pretty-printed over many
// lines, and OpenAI's is.
func (u *Usage) meter(inst, account string, status int, body io.ReadCloser, stream bool) io.ReadCloser {
	return &meterBody{rc: body, whole: !stream, done: func(in, out int64) { u.record(inst, account, status, in, out) }}
}

type meterBody struct {
	rc      io.ReadCloser
	whole   bool
	pending []byte
	in, out int64
	done    func(in, out int64)
	once    sync.Once
}

func (m *meterBody) Read(p []byte) (int, error) {
	n, err := m.rc.Read(p)
	if n > 0 {
		m.scan(p[:n])
	}
	if err != nil {
		m.finish()
	}
	return n, err
}

func (m *meterBody) Close() error {
	m.finish()
	return m.rc.Close()
}

func (m *meterBody) finish() {
	m.once.Do(func() {
		if m.whole && len(m.pending) > 0 {
			m.line(bytes.ReplaceAll(m.pending, []byte("\n"), []byte(" ")))
			m.pending = nil
		}
		if len(m.pending) > 0 {
			m.line(m.pending)
			m.pending = nil
		}
		m.done(m.in, m.out)
	})
}

// scan splits on newlines; a plain JSON response is one long "line".
func (m *meterBody) scan(b []byte) {
	if m.whole {
		if len(m.pending)+len(b) <= 4<<20 {
			m.pending = append(m.pending, b...)
		}
		return
	}
	m.pending = append(m.pending, b...)
	for {
		i := bytes.IndexByte(m.pending, '\n')
		if i < 0 {
			break
		}
		m.line(m.pending[:i])
		m.pending = m.pending[i+1:]
	}
	if len(m.pending) > 4<<20 {
		m.pending = nil // a body this large with no newline has no usage worth the memory
	}
}

func (m *meterBody) line(l []byte) {
	l = bytes.TrimSpace(bytes.TrimPrefix(bytes.TrimSpace(l), []byte("data:")))
	if len(l) == 0 || l[0] != '{' || !bytes.Contains(l, []byte(`"usage"`)) {
		return
	}
	var v any
	if json.Unmarshal(l, &v) != nil {
		return
	}
	walkUsage(v, func(in, out int64) {
		m.in = max(m.in, in)
		m.out = max(m.out, out)
	})
}

func walkUsage(v any, f func(in, out int64)) {
	switch t := v.(type) {
	case map[string]any:
		if u, ok := t["usage"].(map[string]any); ok {
			num := func(k string) int64 {
				x, _ := u[k].(float64)
				return int64(x)
			}
			in := num("input_tokens") + num("cache_read_input_tokens") + num("cache_creation_input_tokens") + num("prompt_tokens")
			out := num("output_tokens") + num("completion_tokens")
			f(in, out)
		}
		for k, x := range t {
			if k != "usage" {
				walkUsage(x, f)
			}
		}
	case []any:
		for _, x := range t {
			walkUsage(x, f)
		}
	}
}
