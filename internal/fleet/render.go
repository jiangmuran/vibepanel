package fleet

import (
	"fmt"
	"sort"
	"strings"
)

// NftInstance is what the firewall needs to know about one instance.
type NftInstance struct {
	Name   string
	UID    int
	Egress string
	Mark   uint32 // for via:<exit>
	// Port is the instance's own panel port: the one port in the panels'
	// range its user may connect to. 0 for a user with no panel (removed
	// and kept), which may connect to none of them.
	Port int
}

// NftTable is the one table the fleet owns. Nothing else in the ruleset is
// read or touched: a host has its own firewall (docker's, ufw's, the
// operator's), and a tool that flushes the ruleset to apply its own is a tool
// that took a production host off the network once already somewhere.
const NftTable = "vibepanel_fleet"

// PanelPortSpan is how many ports above listen_base are the panels'.
// Validate keeps the daemon's two ports out of it.
const PanelPortSpan = 1000

// Metadata endpoints every instance is refused, whatever its egress.
//
// A cloud VM's instance metadata service answers anything on the machine,
// with no credential: the machine's role credentials, and the user-data the
// VM was booted with -- which is where docs/fleet-vm.md used to suggest the
// AI key could go. "all" egress means the internet, not the host's own
// cloud account. 169.254.0.0/16 and fe80::/10 are link-local as a whole
// (AWS, GCP, Azure, OpenStack, DigitalOcean all answer at 169.254.169.254;
// AWS's IPv6 one is fd00:ec2::254); 100.100.100.200 is Alibaba Cloud's, which
// is outside both.
var (
	metadata4 = []string{"169.254.0.0/16", "100.100.100.200"}
	metadata6 = []string{"fe80::/10", "fd00:ec2::254"}
)

// RenderNft is the whole table, replaced in one transaction.
//
// "table; delete table; table {...}" is the idiom for an atomic replace: the
// first line makes the delete safe when the table does not exist yet, and nft
// applies the file as one transaction, so there is no moment with the old
// rules gone and the new ones not yet in.
//
// Matched on the socket's uid. Every process an instance runs -- its panel,
// its tmux server, every agent, every child of every agent -- is that user,
// and a uid survives everything a cgroup path does not (a restart, a scope
// recreated with another name, a process that double-forks out of tmux).
//
// listenBase is host.toml's listen_base: listenBase..+PanelPortSpan-1 is
// where every panel listens, now and later.
func RenderNft(insts []NftInstance, listenBase int) string {
	sort.Slice(insts, func(i, j int) bool { return insts[i].Name < insts[j].Name })
	var early, dns, filter, route []string
	for _, in := range insts {
		early = append(early,
			fmt.Sprintf("\t\tmeta skuid %d ip daddr { %s } counter reject with icmpx type admin-prohibited comment \"%s: cloud metadata\"",
				in.UID, strings.Join(metadata4, ", "), in.Name),
			fmt.Sprintf("\t\tmeta skuid %d ip6 daddr { %s } counter reject with icmpx type admin-prohibited comment \"%s: cloud metadata\"",
				in.UID, strings.Join(metadata6, ", "), in.Name))
		// Its own panel and nobody else's. Every instance's sessions
		// connect from 127.0.0.1, which every panel behind a reverse proxy
		// trusts for X-Forwarded-For (VIBEPANEL_TRUSTED_PROXIES): from
		// another instance's port, a session could be any address it liked
		// to that panel's login throttle, its --allow-from and its audit
		// log. The reverse proxy is another user and is not matched here.
		// The whole span, not the ports assigned today: the next instance
		// gets a port in it before this ruleset is written again.
		// "ct direction original": a reply from this instance's own panel
		// to a client whose ephemeral port happens to fall in the span is
		// not a connection it opened.
		own := ""
		if in.Port > 0 {
			own = fmt.Sprintf(" tcp dport != %d", in.Port)
		}
		early = append(early, fmt.Sprintf(
			"\t\tmeta skuid %d oifname \"lo\" ct direction original tcp dport %d-%d%s counter reject with tcp reset comment \"%s: other panels\"",
			in.UID, listenBase, listenBase+PanelPortSpan-1, own, in.Name))
		switch {
		case in.Egress == EgressNone || in.Egress == EgressAllowList:
			// A resolver on loopback (systemd-resolved's 127.0.0.53, a local
			// dnsmasq) is a way out by another name: a name looked up is a
			// question sent to whoever answers for that domain, and a tunnel
			// can be built from questions. Refused before loopback is
			// accepted. An allow-list instance does not need it: the proxy
			// resolves for it. The conntrack original port, not the
			// packet's: Docker's resolver at 127.0.0.11 is DNATed to a
			// random port by a nat hook that runs before this one, and
			// fleet-check caught "th dport 53" matching nothing there.
			dns = append(dns, fmt.Sprintf(
				"\t\tmeta skuid %d oifname \"lo\" meta l4proto { tcp, udp } ct original proto-dst { 53, 853 } counter reject comment \"%s: no resolver\"",
				in.UID, in.Name))
			// Every packet that is not loopback, in both directions. It
			// said "ct direction original" once, which let through the
			// replies on a connection that came in: a listener the
			// instance opened on 0.0.0.0 answered whoever connected, and
			// an answer carries data out as well as a request does. And
			// nothing accepts established traffic ahead of this, so a
			// connection opened while the egress was still "all" -- an
			// ssh tunnel, a reverse shell -- does not outlive the change.
			// An allow-list instance's way out is the egress proxy, on
			// loopback and running as another user.
			filter = append(filter, fmt.Sprintf(
				"\t\tmeta skuid %d counter reject with icmpx type admin-prohibited comment \"%s: egress %s\"",
				in.UID, in.Name, in.Egress))
		case strings.HasPrefix(in.Egress, egressVia):
			route = append(route, fmt.Sprintf(
				"\t\tmeta skuid %d meta mark set 0x%x comment \"%s: %s\"", in.UID, in.Mark, in.Name, in.Egress))
		}
	}
	var b strings.Builder
	fmt.Fprintf(&b, "# Written by `vibepanel host apply`. Replaced whole on every apply.\n")
	fmt.Fprintf(&b, "table inet %s\ndelete table inet %s\n", NftTable, NftTable)
	fmt.Fprintf(&b, "table inet %s {\n", NftTable)
	b.WriteString("\tchain output {\n\t\ttype filter hook output priority filter; policy accept;\n")
	for _, l := range append(early, dns...) {
		b.WriteString(l + "\n")
	}
	// Loopback is the host's: the instance's own panel, its hooks, the key
	// proxy and the egress proxy all live there. docs/fleet.md says what
	// this costs (a service bound to 127.0.0.1 is reachable from every
	// instance) and why it is the line drawn. The panels themselves are the
	// exception, refused above.
	b.WriteString("\t\toifname \"lo\" accept\n")
	for _, l := range filter {
		b.WriteString(l + "\n")
	}
	b.WriteString("\t}\n")
	b.WriteString("\tchain route {\n\t\ttype route hook output priority mangle; policy accept;\n")
	for _, l := range route {
		b.WriteString(l + "\n")
	}
	b.WriteString("\t}\n}\n")
	return b.String()
}

// IngressInstance is one published instance.
type IngressInstance struct {
	Name string
	Port int
}

// RenderCaddy is a Caddyfile for every published instance. Caddy obtains the
// certificates itself; websockets need nothing said.
func RenderCaddy(domain string, insts []IngressInstance) string {
	var b strings.Builder
	b.WriteString("# Written by `vibepanel host ingress --format caddy`.\n")
	b.WriteString("# Each instance is its own origin: passkeys, cookies and the share pages'\n# sandbox all assume the panel is at the root of its host, so never a path prefix.\n\n")
	for _, in := range insts {
		fmt.Fprintf(&b, "%s.%s {\n\treverse_proxy 127.0.0.1:%d\n}\n\n", in.Name, domain, in.Port)
	}
	return b.String()
}

// RenderNginx is the same for nginx. Certificates are the operator's; the
// paths are placeholders for a wildcard certificate, which is what one name
// per instance wants.
func RenderNginx(domain string, insts []IngressInstance) string {
	var b strings.Builder
	b.WriteString("# Written by `vibepanel host ingress --format nginx`.\n")
	b.WriteString("# One server per instance: each is its own origin, never a path prefix.\n")
	b.WriteString("map $http_upgrade $vp_connection { default upgrade; '' close; }\n\n")
	for _, in := range insts {
		fmt.Fprintf(&b, `server {
	listen 443 ssl;
	listen [::]:443 ssl;
	http2 on;
	server_name %s.%s;
	ssl_certificate     /etc/ssl/vibepanel/fullchain.pem;
	ssl_certificate_key /etc/ssl/vibepanel/privkey.pem;
	client_max_body_size 0;
	location / {
		proxy_pass http://127.0.0.1:%d;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header Upgrade $http_upgrade;
		proxy_set_header Connection $vp_connection;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto https;
		proxy_read_timeout 1d;
		proxy_send_timeout 1d;
		proxy_buffering off;
	}
}

`, in.Name, domain, in.Port)
	}
	return b.String()
}

// UnitTemplate is vibepanel@.service.
//
// It is the system unit (deploy/vibepanel-system.service) with the account
// replaced by the instance's user, and it keeps every property that file
// argues for -- the root ExecStartPre that builds the sessions' own scope
// (red line 9), KillMode=process so a restart leaves the sessions alone (red
// line 2), the OOM score. TestTheTemplateKeepsTheSystemUnitsProperties holds it
// to that file line by line, so a property added there is added here or the
// build says why not.
func UnitTemplate(bin, instancesRoot, etc string) string {
	return fmt.Sprintf(`# Written by `+"`vibepanel host init`"+`. One panel per instance: vibepanel@<name>.
[Unit]
Description=vibepanel instance %%i
Documentation=https://github.com/jiangmuran/vibepanel/blob/main/docs/fleet.md
# The firewall is what makes an instance's egress, its panel port and the
# cloud metadata closed. Requires=, not After= alone: with only an ordering, a
# "host firewall" that failed (a ruleset nft refuses) left every instance
# starting with no rules at all. A firewall unit that is not active is an
# instance that does not start.
Requires=vibepanel-firewall.service
After=network-online.target vibepanel-firewall.service vibepanel-host.service
Wants=network-online.target

[Service]
Type=exec
User=vp-%%i
Environment=HOME=%[2]s/%%i
EnvironmentFile=%[3]s/instances/%%i.env
ExecStartPre=-+%[1]s service prepare --as vp-%%i --hide-procs
Environment=VIBEPANEL_SESSIONS_PREPARED=1
ExecStart=%[1]s serve
WorkingDirectory=%[2]s/%%i
Restart=always
RestartSec=3
SuccessExitStatus=143
TimeoutStopSec=20
KillMode=process
OOMScoreAdjust=-500
ManagedOOMPreference=avoid
CPUWeight=1000
IOWeight=1000
MemoryAccounting=yes
MemoryMax=95%%
MemorySwapMax=0
OOMPolicy=continue
# Other instances' processes are not in this one's /proc. The panel starts
# sessions with "tmux new-session -e NAME=value", so a session's environment
# -- the instance's token among it -- is on a command line for the moment
# that tmux client runs, and a command line is readable by every user who can
# see the process. This covers the panel; the tmux server, and so every
# session, is started by the "+" ExecStartPre above, which systemd runs
# outside this namespace -- --hide-procs gives it a /proc of the same kind.
ProtectProc=invisible

[Install]
WantedBy=multi-user.target
`, bin, instancesRoot, etc)
}

// HostUnit is vibepanel-host.service: the key proxy and the egress proxy.
//
// It runs as its own user, not root, and holds no privilege beyond reading
// the key files. Loading the firewall is FirewallUnit's, which this requires.
func HostUnit(bin, stateDir string) string {
	return fmt.Sprintf(`# Written by `+"`vibepanel host init`"+`.
[Unit]
Description=vibepanel host: the AI key proxy and the egress proxy for instances
Documentation=https://github.com/jiangmuran/vibepanel/blob/main/docs/fleet.md
Requires=vibepanel-firewall.service
After=network-online.target vibepanel-firewall.service
Wants=network-online.target

[Service]
Type=exec
User=vibepanel-host
ExecStart=%[1]s host serve
ExecReload=/bin/kill -HUP $MAINPID
Restart=always
RestartSec=2
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=%[2]s/usage

[Install]
WantedBy=multi-user.target
`, bin, stateDir)
}

// FirewallUnit is vibepanel-firewall.service: the applied ruleset and the
// exits' routing rules, loaded as root, before any instance starts.
//
// A unit of its own because three things have to hold and none of them did
// while it was an ExecStartPre of the host daemon:
//
//   - An instance does not start without it (vibepanel@.service Requires=
//     it). The ExecStartPre failing failed the daemon, and instances were
//     ordered after the daemon but did not need it, so they started open.
//   - `systemctl restart nftables` (or reload) runs a configuration that
//     begins with "flush ruleset" on most distributions, which takes this
//     table with it. PartOf= and ReloadPropagatedFrom= load it again after
//     either; without them the instances ran with no rules until the next
//     apply.
//   - Restarting the proxies, which apply and upgrade do, is not a reason to
//     reload the firewall, nor the firewall a reason to restart the proxies.
func FirewallUnit(bin string) string {
	return fmt.Sprintf(`# Written by `+"`vibepanel host init`"+`.
[Unit]
Description=vibepanel host: the instances' firewall table and exit routes
Documentation=https://github.com/jiangmuran/vibepanel/blob/main/docs/fleet.md
After=nftables.service network-pre.target
PartOf=nftables.service
ReloadPropagatedFrom=nftables.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=%[1]s host firewall
ExecReload=%[1]s host firewall

[Install]
WantedBy=multi-user.target
`, bin)
}
