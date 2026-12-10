// Package config resolves runtime configuration from flags, environment and
// sensible defaults, in that order of precedence.
//
// Everything that touches the filesystem is overridable. A panel that can only
// run out of one hard-coded directory cannot be packaged, cannot run twice on
// one host for testing, and cannot be dropped into a container — all three of
// which this project needs.
package config

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// TLSMode selects how the server obtains its certificate.
type TLSMode string

const (
	// TLSOff serves plain HTTP. Passkeys will not work — WebAuthn requires a
	// secure context — so the login page falls back to password only.
	TLSOff TLSMode = "off"

	// TLSFiles uses an operator-supplied certificate and key, reloaded when the
	// files change so an external renewal cron does not require a restart.
	TLSFiles TLSMode = "files"

	// TLSACME obtains and renews a certificate automatically over ACME using a
	// DNS-01 challenge. DNS-01 rather than HTTP-01 because the panel is
	// expected to listen on a non-standard port, and HTTP-01 requires port 80.
	TLSACME TLSMode = "acme"
)

// Config is the fully resolved runtime configuration.
type Config struct {
	// DataDir holds the database, the generated tmux config and ACME state.
	DataDir string

	// EphemeralDir is where throwaway workspaces live (issue #57). Empty
	// means the default, a sibling of DataDir -- never inside it: the viewer
	// refuses writes under DataDir, and a workspace there would be a
	// workspace nobody can edit.
	EphemeralDir string

	// Addr is the listen address, e.g. ":18443" or "127.0.0.1:18443".
	Addr string

	// Domain is the public hostname. It doubles as the WebAuthn Relying Party
	// ID, which is why an IP address is rejected: the spec allows only
	// registrable domain names as RP IDs, so passkeys silently fail to register
	// against a bare address.
	Domain string

	TLSMode  TLSMode
	CertFile string
	KeyFile  string

	// ACMEEmail receives expiry warnings from the CA.
	ACMEEmail string
	// ACMEDirectory overrides the CA endpoint; empty means Let's Encrypt
	// production. Point it at the staging directory while testing so a broken
	// config cannot burn the real rate limit.
	ACMEDirectory string
	// ACMEDNSProvider names the DNS-01 provider, e.g. "cloudflare".
	ACMEDNSProvider string

	// TmuxSocket is the -L socket name. Dedicated by default so the panel can
	// never see, resize or kill the user's own tmux sessions.
	TmuxSocket string

	// Isolation is "auto" or "off". Auto moves the sessions into a systemd scope
	// of their own when the panel runs as a service; see internal/resources.
	// Off is for a host where something else already manages the cgroups the
	// panel would create, and for tests that must not create scopes.
	Isolation string

	// SessionsPrepared is set by the system unit, whose ExecStartPre builds the
	// sessions' scope as root. It tells the panel that a tmux server found
	// outside the scope is fixed by restarting, rather than by nothing.
	SessionsPrepared bool

	// StaticDir serves the frontend from disk instead of the embedded copy.
	// Used during development; empty means use the embedded build.
	StaticDir string

	// PublicOrigins lists extra `scheme://host[:port]` values a browser may
	// legitimately be on, for the case the panel cannot work out for itself.
	//
	// Behind a TLS-terminating proxy the request arrives as plain HTTP on
	// loopback while the browser is on https://<public name>, so a
	// state-changing request looks cross-origin and is refused. The configured
	// domain covers the ordinary case; this covers a second name, a different
	// public port, or anything else in front that the panel never sees.
	//
	// Not a way to switch the check off: each entry is one more origin that
	// may write, named by whoever runs the panel.
	PublicOrigins []string

	// PublicPort is the port people reach the panel on, when that is not the
	// port it listens on. Zero means they are the same.
	//
	// A proxy in front listens on 443 and forwards to 18443, so every URL the
	// panel builds for itself -- the one it prints at startup, and the WebAuthn
	// origin a passkey ceremony is checked against -- names a port nobody
	// browses to. 「我里外端口号不一样的」.
	PublicPort int

	// TrustedProxies lists CIDRs whose X-Forwarded-For header is believed.
	// Empty means trust nobody, which is correct when the panel is the edge.
	TrustedProxies []string

	// AllowFrom restricts which addresses may reach the panel at all. Empty
	// allows everything, which is the default — this is a way to narrow an
	// internet-facing deployment, not a requirement for a local one.
	AllowFrom []string

	// FleetGrants is the grants file `vibepanel host apply` writes for an
	// instance: what it was given, and the environment its sessions start
	// with. Empty, or a file that is not there, is a panel that is not part of
	// a fleet -- almost every panel. Set by vibepanel@.service, never by hand.
	FleetGrants string

	// UnknownEnv lists VIBEPANEL_* variables that nothing here reads. Not an
	// error — a future version may add names this build does not know — but
	// worth saying out loud, because the failure mode is a setting that
	// quietly does nothing, and the setting people misspell is the TLS one.
	UnknownEnv []string
}

// DefaultPort is the port the panel listens on when nothing says otherwise.
//
// 18443 rather than 8443. The low one is crowded -- it is the conventional
// second HTTPS port, and the machine this was first installed on already had a
// TLS proxy sitting on it, so the panel bound, failed, and was restarted every
// few seconds. A default that collides on an ordinary developer's box is a
// default that costs everybody the same twenty minutes.
//
// Three files state it and this is the one they are checked against:
// deploy/install.sh's fallback when there is no env file, and the
// VIBEPANEL_ADDR line in deploy/vibepanel.env. TestTheInstallerAgreesAboutThePort
// is what stops them drifting.
const DefaultPort = 18443

// Default returns the configuration used when nothing is specified.
// hookSessionVar reports whether a name is one the panel injects into a
// session for the state reporter to find.
//
// Kept as a function rather than four `||` in the loop so the test that
// compares it against hooks.SessionEnv has something to call.
func hookSessionVar(key string) bool {
	switch key {
	case "VIBEPANEL_SESSION_ID", "VIBEPANEL_PROJECT_ID", "VIBEPANEL_TOKEN", "VIBEPANEL_URL":
		return true
	}
	return false
}

func Default() Config {
	return Config{
		DataDir:    defaultDataDir(),
		Addr:       fmt.Sprintf(":%d", DefaultPort),
		TLSMode:    TLSOff,
		TmuxSocket: "vibepanel",
		Isolation:  "auto",
	}
}

func defaultDataDir() string {
	if d := os.Getenv("XDG_DATA_HOME"); d != "" {
		if abs, err := normalizePath(d); err == nil {
			d = abs
		}
		return filepath.Join(d, "vibepanel")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		// A daemon with no resolvable home still has to put its database
		// somewhere it can find again after a restart.
		return "/var/lib/vibepanel"
	}
	return filepath.Join(home, ".local", "share", "vibepanel")
}

// normalizePath expands a leading ~/ against the user's home directory and
// resolves a non-empty path to an absolute one, so callers and overlap checks
// never compare a relative path against an absolute one or break after chdir.
func normalizePath(p string) (string, error) {
	if p == "" {
		return "", nil
	}
	if p == "~" || strings.HasPrefix(p, "~/") {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if p == "~" {
				p = home
			} else {
				p = filepath.Join(home, p[2:])
			}
		}
	}
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", fmt.Errorf("config: resolve path %q: %w", p, err)
	}
	return abs, nil
}

const envPrefix = "VIBEPANEL_"

// envOverlay applies VIBEPANEL_* environment variables.
//
// Environment beats defaults but loses to explicit flags, so that a systemd
// unit can set a baseline while an operator debugging by hand can still
// override one value on the command line.
func (c *Config) envOverlay() {
	seen := map[string]bool{}
	// Both spellings for anything whose flag name does not map onto the
	// documented VIBEPANEL_<UPPER_SNAKE> convention. The originals came first
	// and are in the shipped env file; the conventional ones are what anyone
	// reading the flag table would guess, and guessing wrong used to mean the
	// setting was silently not applied — which for TLS means a panel serving
	// plaintext on a public port while its operator believes otherwise.
	str := func(dst *string, keys ...string) {
		for _, key := range keys {
			seen[key] = true
			if v, ok := os.LookupEnv(key); ok {
				*dst = v
			}
		}
	}
	str(&c.DataDir, "VIBEPANEL_DATA_DIR")
	str(&c.EphemeralDir, "VIBEPANEL_EPHEMERAL_DIR")
	str(&c.Addr, "VIBEPANEL_ADDR")
	str(&c.Domain, "VIBEPANEL_DOMAIN")
	str(&c.CertFile, "VIBEPANEL_CERT_FILE", "VIBEPANEL_TLS_CERT")
	str(&c.KeyFile, "VIBEPANEL_KEY_FILE", "VIBEPANEL_TLS_KEY")
	str(&c.ACMEEmail, "VIBEPANEL_ACME_EMAIL")
	str(&c.ACMEDirectory, "VIBEPANEL_ACME_DIRECTORY")
	str(&c.ACMEDNSProvider, "VIBEPANEL_ACME_DNS_PROVIDER", "VIBEPANEL_ACME_DNS")
	str(&c.TmuxSocket, "VIBEPANEL_TMUX_SOCKET")
	str(&c.StaticDir, "VIBEPANEL_STATIC_DIR")
	str(&c.Isolation, "VIBEPANEL_ISOLATION")
	str(&c.FleetGrants, "VIBEPANEL_FLEET_GRANTS")
	seen["VIBEPANEL_SESSIONS_PREPARED"] = true
	c.SessionsPrepared = os.Getenv("VIBEPANEL_SESSIONS_PREPARED") == "1"

	for _, key := range []string{"VIBEPANEL_TLS_MODE", "VIBEPANEL_TLS"} {
		seen[key] = true
		if v, ok := os.LookupEnv(key); ok {
			c.TLSMode = TLSMode(v)
		}
	}
	for _, key := range []string{"VIBEPANEL_TRUSTED_PROXIES"} {
		seen[key] = true
		if v, ok := os.LookupEnv(key); ok && v != "" {
			c.TrustedProxies = splitAndTrim(v)
		}
	}
	for _, key := range []string{"VIBEPANEL_PUBLIC_PORT"} {
		seen[key] = true
		if v, ok := os.LookupEnv(key); ok && strings.TrimSpace(v) != "" {
			if n, err := strconv.Atoi(strings.TrimSpace(v)); err == nil {
				c.PublicPort = n
			}
		}
	}
	for _, key := range []string{"VIBEPANEL_PUBLIC_ORIGINS"} {
		seen[key] = true
		if v, ok := os.LookupEnv(key); ok && v != "" {
			c.PublicOrigins = splitAndTrim(v)
		}
	}
	for _, key := range []string{"VIBEPANEL_ALLOW_FROM"} {
		seen[key] = true
		if v, ok := os.LookupEnv(key); ok && v != "" {
			c.AllowFrom = splitAndTrim(v)
		}
	}
	// Anything else starting with VIBEPANEL_ is almost certainly a typo or a
	// name from a newer version, and either way it is doing nothing. Silence
	// here is how a security setting gets to be inert without anyone knowing.
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		if !strings.HasPrefix(key, envPrefix) || seen[key] {
			continue
		}
		// Set by the panel inside every session it creates; not configuration.
		//
		// This list and hooks.SessionEnv are the same four names written down
		// twice, and they had already drifted: VIBEPANEL_PROJECT_ID was
		// missing, so anyone running `vibepanel` from a terminal *inside the
		// panel* -- which is how this project is developed -- was told at every
		// start that one of their own settings was not recognised. The same
		// stray variable failed two tests in internal/config for a reason that
		// had nothing to do with either of them.
		//
		// TestEveryHookVariableIsExemptHere reads the other list and compares.
		// VIBEPANEL_FLEET_* is the fleet host's: its grants file gives every
		// session VIBEPANEL_FLEET_INSTANCE, and the instance's environment
		// file VIBEPANEL_FLEET_NO_RESOLVER for `service prepare`. Neither is
		// this panel's configuration, and a `vibepanel` typed in such a
		// session was told at every start that it was not recognised.
		if hookSessionVar(key) || strings.HasPrefix(key, "VIBEPANEL_DEBUG_") ||
			strings.HasPrefix(key, "VIBEPANEL_FLEET_") {
			continue
		}
		c.UnknownEnv = append(c.UnknownEnv, key)
	}
	sort.Strings(c.UnknownEnv)
}

func splitAndTrim(s string) []string {
	parts := strings.Split(s, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// DBPath is where the SQLite database lives.
func (c Config) DBPath() string { return filepath.Join(c.DataDir, "vibepanel.db") }

// TmuxDir holds the generated tmux config.
func (c Config) TmuxDir() string { return filepath.Join(c.DataDir, "tmux") }

// ACMEDir holds cached certificates and account keys.
func (c Config) ACMEDir() string { return filepath.Join(c.DataDir, "acme") }

// PagesDir is where a share page's directory goes when nobody names one:
// <DataDir>/pages/page-<slug>, beside the pasted screenshots rather than in
// the home directory. A page is a project in the panel, so it is not lost when
// this directory is -- the published versions are in the database, and
// opening the page from the settings writes the published one back here.
func (c Config) PagesDir() string { return filepath.Join(c.DataDir, "pages") }

// RestoreDir holds the scrollback handed to a pane being rebuilt.
//
// A file rather than an argument or an environment variable: the archive is a
// couple of hundred kilobytes, and both of those routes go through the process
// argument space. The pane's own first command reads it and deletes it, so a
// file here means either a restore that is still in flight or one whose pane
// never started.
func (c Config) RestoreDir() string { return filepath.Join(c.DataDir, "restore") }

// PasskeysUsable reports whether WebAuthn registration can succeed with this
// configuration. The login page uses it to explain why the passkey button is
// disabled rather than letting the browser fail with an opaque error.
func (c Config) PasskeysUsable() bool { return c.PasskeyBlocker() == "" }

// PasskeyBlocker names what is stopping passkeys, or "" if nothing is.
//
// A code rather than a sentence, because the sentence has to be written twice
// -- the login page and the settings page both say it -- and in two languages.
// It used to be an English string built in the handler and interpolated into a
// Chinese UI.
//
// The three are worth distinguishing. "No domain at all" is the common one and
// the fix is one field; "the domain is an IP" is a fix nothing in the panel can
// do for you, because a Relying Party ID has to be a name; "TLS is off" is a
// working configuration that just cannot carry a passkey.
func (c Config) PasskeyBlocker() string {
	if c.Domain == "" {
		return "no-domain"
	}
	// An IP address is never a valid Relying Party ID.
	if net.ParseIP(c.Domain) != nil {
		return "ip-domain"
	}
	// Deliberately no TLS check.
	//
	// It had one, and it was wrong for the deployment this panel is most often
	// in: nginx terminates TLS and forwards over plaintext, so `TLSMode` is
	// `off` while the browser is on https -- and the panel disabled passkeys
	// for a setup where they work perfectly. 「我可能通过nginx配置了https 你是否
	// 支持passkey要通过实际请求协议来看」.
	//
	// The secure-context requirement is real and is not the server's to
	// answer. Only the browser knows what scheme it is on, and it already
	// refuses: outside a secure context `window.PublicKeyCredential` does not
	// exist, so the frontend disables the button and says why. What is left
	// here is the part only the server knows -- whether there is a name that
	// can be a Relying Party ID.
	return ""
}

// EphemeralRoot is where throwaway workspaces live: the configured directory,
// or the default sibling of the data dir.
func (c Config) EphemeralRoot() string {
	if c.EphemeralDir != "" {
		return c.EphemeralDir
	}
	return filepath.Join(filepath.Dir(c.DataDir), "vibepanel-scratch")
}

// Validate checks for combinations that cannot work, so the process fails at
// startup with a clear message instead of at first request with a vague one.
func (c Config) Validate() error {
	if c.DataDir == "" {
		return errors.New("config: data dir must not be empty")
	}
	if !filepath.IsAbs(c.DataDir) {
		return fmt.Errorf("config: data dir %q must be an absolute path", c.DataDir)
	}
	if c.EphemeralDir != "" && !filepath.IsAbs(c.EphemeralDir) {
		return fmt.Errorf("config: ephemeral-dir %q must be an absolute path", c.EphemeralDir)
	}
	// The ephemeral root must not sit inside the data dir: the file viewer
	// refuses writes there (the live database, secrets.key), so an ephemeral
	// workspace under it would be one whose files nobody could edit or save.
	if rel, err := filepath.Rel(c.DataDir, c.EphemeralRoot()); err == nil &&
		rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return errors.New("config: ephemeral-dir must not be inside the data dir")
	}
	if _, _, err := net.SplitHostPort(c.Addr); err != nil {
		return fmt.Errorf("config: invalid addr %q: %w", c.Addr, err)
	}
	switch c.TLSMode {
	case TLSOff:
	case TLSFiles:
		if c.CertFile == "" || c.KeyFile == "" {
			return errors.New("config: tls mode 'files' needs both --tls-cert and --tls-key")
		}
	case TLSACME:
		if c.Domain == "" {
			return errors.New("config: tls mode 'acme' needs --domain")
		}
		if c.ACMEDNSProvider == "" {
			return errors.New("config: tls mode 'acme' needs --acme-dns (HTTP-01 cannot work on a non-standard port)")
		}
	default:
		return fmt.Errorf("config: unknown tls mode %q", c.TLSMode)
	}
	switch c.Isolation {
	case "auto", "off":
	default:
		return fmt.Errorf("config: --isolation must be auto or off, not %q", c.Isolation)
	}
	if c.Domain != "" && net.ParseIP(c.Domain) != nil {
		return fmt.Errorf("config: --domain must be a hostname, not the IP %q; "+
			"WebAuthn rejects IP addresses as Relying Party IDs", c.Domain)
	}
	for _, cidr := range c.TrustedProxies {
		if _, _, err := net.ParseCIDR(cidr); err != nil {
			return fmt.Errorf("config: trusted proxy %q is not a CIDR: %w", cidr, err)
		}
	}
	for _, cidr := range c.AllowFrom {
		if _, _, err := net.ParseCIDR(cidr); err != nil {
			return fmt.Errorf("config: allow-from %q is not a CIDR: %w", cidr, err)
		}
	}
	return nil
}

// EnsureDirs creates the directory tree with owner-only permissions.
//
// 0700 throughout: the database holds password hashes and passkey material,
// and the panel is frequently run as a normal user on a shared box.
func (c Config) EnsureDirs() error {
	for _, dir := range []string{c.DataDir, c.TmuxDir(), c.ACMEDir(), c.RestoreDir()} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return fmt.Errorf("config: create %s: %w", dir, err)
		}
	}
	return nil
}

// Port extracts the numeric port from Addr, for messages that need to print a
// usable URL.
func (c Config) Port() int {
	_, portStr, err := net.SplitHostPort(c.Addr)
	if err != nil {
		return 0
	}
	p, _ := strconv.Atoi(portStr)
	return p
}

// BindHost is the single interface the listener is bound to, or "" when it
// listens on all of them.
//
// The wildcard forms — ":8443", "0.0.0.0:8443", "[::]:8443" — all include the
// loopback interface, so callers that just want to reach the panel from this
// machine can use 127.0.0.1. A specific address means they cannot: nothing is
// listening on loopback, and the difference is invisible until something that
// assumed otherwise stops working.
func (c Config) BindHost() string {
	host, _, err := net.SplitHostPort(c.Addr)
	if err != nil {
		return ""
	}
	switch host {
	case "", "0.0.0.0", "::":
		return ""
	}
	return host
}

// PlaintextOnANetwork reports whether the panel is about to serve a terminal,
// and the form you type your password into, unencrypted on an interface other
// people can reach.
//
// The defaults make this the out-of-the-box state: `:18443` is every interface,
// and `--tls off` is the default mode. Nothing said so. The banner prints
// `url http://…`, and one letter is the whole warning — easy to read past on
// the run where you also copy the setup token.
//
// Not a refusal. Plaintext on a trusted LAN, or behind a reverse proxy that
// terminates TLS itself, is a legitimate way to run this, and a panel that
// refused to start would be worked around within the minute. It just has to be
// said out loud, where the operator is already looking.
func (c Config) PlaintextOnANetwork() bool {
	if c.TLSMode != TLSOff {
		return false
	}
	host := c.BindHost()
	if host == "" {
		return true // wildcard: every interface this machine has
	}
	if host == "localhost" {
		return false
	}
	ip := net.ParseIP(host)
	// An unparseable host is a name, and a name that is not "localhost" is
	// something this machine is reachable by.
	return ip == nil || !ip.IsLoopback()
}

// PublicURL renders the address a user should open. Best-effort: it is used in
// log lines and the setup message, never for anything security-sensitive.
// PublicPortOr is the port to name in a URL: the public one when it differs,
// otherwise the one being listened on.
func (c Config) PublicPortOr() int {
	if c.PublicPort > 0 {
		return c.PublicPort
	}
	return c.Port()
}

func (c Config) PublicURL() string {
	scheme := "http"
	if c.TLSMode != TLSOff {
		scheme = "https"
	}
	host := c.Domain
	if host == "" {
		host = "localhost"
	}
	port := c.PublicPortOr()
	if (scheme == "https" && port == 443) || (scheme == "http" && port == 80) {
		return scheme + "://" + host
	}
	return fmt.Sprintf("%s://%s:%d", scheme, host, port)
}

// LoopbackURL is where a hook running inside a session posts its state.
//
// Always loopback, never the public URL: the hook runs beside the panel, and
// sending its reports out to the internet and back would put a secret on the
// wire for no reason. From this machine to this machine, which is why the
// script that uses it passes --insecure — under TLS the certificate is issued
// for the public hostname and will never match a local address.
//
// Loopback only when the panel is actually listening there. Bound to one
// interface — "--addr 192.168.8.20:8443", which is an ordinary way to narrow
// exposure — nothing answers on 127.0.0.1, and the hook script suppresses every
// error by design. The result is hooks that report nothing, a settings page
// that says they are installed, and states that stay guessed with no
// explanation available anywhere.
//
// It lives on Config rather than on the server because the admin CLI creates
// sessions too, and it was building a different, shorter set of hook variables
// — so a session started with `vibepanel session new` could never report its
// state. One definition, two callers.
func (c Config) LoopbackURL() string {
	port := c.Port()
	if port == 0 {
		port = DefaultPort
	}
	scheme := "http"
	if c.TLSMode != TLSOff {
		scheme = "https"
	}
	host := "127.0.0.1"
	if bound := c.BindHost(); bound != "" {
		host = bound
	}
	// An IPv6 literal needs brackets before it can go in a URL.
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	return fmt.Sprintf("%s://%s:%d", scheme, host, port)
}
