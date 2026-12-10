#!/usr/bin/env bash
# Several panels on one machine, against real systemd, real users, real ACLs
# and a real nftables, with a second container standing in for the internet.
#
# What this proves, as root inside a container running systemd 252 (Debian 12):
#
#   apply      `host apply` makes users, homes, units, ACLs, links, a firewall
#              table and the host daemon; every panel answers; a second apply
#              finds nothing to change.
#   accounts   a session is handed the key proxy, never the key; the provider
#              sees the host's key; an instance the account was not given gets
#              403; a stranger's token gets 401; use is counted per instance.
#   egress     all reaches the internet; none reaches nothing (and the AI still
#              works); allow-list reaches only its names through the proxy,
#              refuses a listed name that resolves to a private address unless
#              a prefix covers it, and cannot go around the proxy; an exit marks
#              packets and installs its routing rule.
#   files      a writable volume, a read-only one, a private one; files one
#              instance makes are readable by another that shares the volume;
#              git works in a repository another instance owns; a read home file
#              follows the host, a seeded one does not, a private one is not
#              readable at all.
#   isolation  one instance cannot read another's home, grants file or token,
#              nor connect to another's panel; no instance reaches the cloud
#              metadata address; a restricted instance's sessions and panel
#              cannot reach the machine's resolver by a socket.
#   root       a key in a 0700 directory is made readable to the key proxy and
#              doctor asks as the proxy's user; a key that is a link, and a
#              volume under a directory anyone can write, are refused and not
#              touched; a binary others can change is not put in a unit.
#   firewall   instances do not start without it; restarting nftables, which
#              flushes it, loads it again.
#   limits     the sessions' scope carries the memory and CPU caps; the panel's
#              unit does not (red line 9).
#   lifecycle  a restart keeps the sessions; taking a share away is marked as
#              lossy in the plan; rm stops a panel, ends its sessions and drops
#              its firewall rule; a profile that does not resolve is refused by
#              `receive` with nothing written.
#   fleet      `vibepanel fleet` from outside the machine: status, push (a new
#              instance arrives and starts), run.
#   panel      the settings payload carries the instance's sentences; a
#              session's environment has the host's layer.
#
# Needs docker that can run a privileged container. Not part of `check`; run
# it whenever internal/fleet, cmd/vibepanel/host.go or fleetcmd.go changes.
set -uo pipefail
cd "$(dirname "$0")/.."

if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  echo "WARN no usable docker; this runs systemd in containers"
  echo "=== fleet check: 0 FAIL, 1 WARN ==="
  exit 0
fi

WORK=$(mktemp -d)
NET=vpfleet-net
HOSTC=vpfleet-host
OUTC=vpfleet-outside
cleanup() {
  docker rm -f "$HOSTC" "$OUTC" >/dev/null 2>&1
  docker network rm "$NET" >/dev/null 2>&1
  rm -rf "$WORK"
}
[ -n "${KEEP:-}" ] || trap cleanup EXIT
cleanup_quiet() { docker rm -f "$HOSTC" "$OUTC" >/dev/null 2>&1; docker network rm "$NET" >/dev/null 2>&1; }
cleanup_quiet

if ! CGO_ENABLED=0 go build -o "$WORK/vibepanel" ./cmd/vibepanel ||
   ! CGO_ENABLED=0 go build -o "$WORK/fake" scripts/fleetcheck/fake.go; then
  echo "=== fleet check: 1 FAIL, 0 WARN ==="
  exit 1
fi

TAG=vibepanel-fleet-check:debian-12
if ! docker image inspect "$TAG" >/dev/null 2>&1; then
  printf 'FROM debian:12\nRUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq systemd systemd-sysv dbus tmux procps curl acl nftables git iproute2 >/dev/null && rm -f /etc/systemd/system/*.wants/*\nCMD ["/sbin/init"]\n' \
    | docker build -q -t "$TAG" - >/dev/null || { echo "FAIL could not build $TAG"; echo "=== fleet check: 1 FAIL, 0 WARN ==="; exit 1; }
fi

docker network create --subnet 172.29.0.0/24 "$NET" >/dev/null
# The internet: a host that answers on 80 and 443 (plain http on both: the
# tunnel test only needs CONNECT to reach it) under two names, one listed and
# one not, and a third that a list names but that is not public.
docker run -d --name "$OUTC" --network "$NET" --ip 172.29.0.50 \
  --network-alias ok.test --network-alias no.test --network-alias rebind.test \
  -v "$WORK:/w:ro" "$TAG" /w/fake -addr 0.0.0.0:80,0.0.0.0:443 >/dev/null
docker run -d --name "$HOSTC" --hostname fleethost --network "$NET" --ip 172.29.0.10 --privileged --cgroupns=private \
  --tmpfs /run --tmpfs /run/lock -v "$WORK:/w:ro" "$TAG" >/dev/null
for _ in $(seq 1 60); do
  docker exec "$HOSTC" systemctl is-system-running 2>/dev/null | grep -qE 'running|degraded' && break
  sleep 0.5
done

cat > "$WORK/inside.sh" <<'INSIDE'
set -u
FAILS=0
ok()   { echo "  ok   $*"; }
fail() { echo "  FAIL $*"; FAILS=$((FAILS + 1)); }
expect() { # description, command...  -- passes when the command succeeds
  local d=$1; shift
  local out
  if out=$("$@" 2>&1); then ok "$d"; else fail "$d"; echo "$out" | tail -8 | sed 's/^/        /'; fi
}
refuse() { # description, command...  -- passes when the command fails
  local d=$1; shift
  if "$@" >/dev/null 2>&1; then fail "$d"; else ok "$d"; fi
}
waitfor() { local end=$((SECONDS + $1)); shift; until "$@" >/dev/null 2>&1; do [ $SECONDS -ge $end ] && return 1; sleep 0.3; done; }

install -m 755 /w/vibepanel /usr/local/bin/vibepanel
install -m 755 /w/fake /usr/local/bin/vibepanel-fake
# The AI provider, on the host's loopback: only the key proxy may reach it,
# and only the key proxy knows the key it checks for.
cat > /etc/systemd/system/fake-provider.service <<'U'
[Service]
ExecStart=/usr/local/bin/vibepanel-fake -addr 127.0.0.1:9999
U
systemctl start fake-provider

mkdir -p /etc/vibepanel/instances /etc/vibepanel/home/.ssh /etc/vibepanel/home/.claude/skills/review
# 0700, as setup makes it and as `install -d -m 0700` would: the key proxy's
# user cannot pass it until apply gives its group traverse, and every session
# got 503 while doctor and plan said all was well.
install -d -m 0700 /etc/vibepanel/secrets
( umask 077; echo "sk-team-real" > /etc/vibepanel/secrets/team.key )
printf '[user]\n\tname = Shared\n' > /etc/vibepanel/home/.gitconfig
printf 'Host *\n  ServerAliveInterval 30\n' > /etc/vibepanel/home/.ssh/config
echo "review skill" > /etc/vibepanel/home/.claude/skills/review/SKILL.md
cat > /etc/vibepanel/host.toml <<'H'
domain = "panel.test"

[volumes.monorepo]
path = "/srv/vibepanel/volumes/monorepo"
team = "write"

[volumes.datasets]
path = "/srv/vibepanel/volumes/datasets"

[accounts.team]
kind = "anthropic"
key_file = "/etc/vibepanel/secrets/team.key"
base_url = "http://127.0.0.1:9999"

[home]
".gitconfig" = "read"
".ssh/config" = "seed"
".claude/skills" = "read"

[exits.hk]
mark = 256
table = 100
H
cat > /etc/vibepanel/instances/alice.toml <<'P'
preset = "team"
login = "alice"
memory = "1G"
cpu = "150%"
[network]
egress = "allow-list"
allow = ["ok.test", "rebind.test", "172.29.0.0/24"]
P
cat > /etc/vibepanel/instances/bob.toml <<'P'
preset = "team"
[volumes]
monorepo = "read"
[network]
egress = "none"
P
cat > /etc/vibepanel/instances/dave.toml <<'P'
[network]
egress = "allow-list"
allow = ["ok.test", "rebind.test"]
P
cat > /etc/vibepanel/instances/erin.toml <<'P'
[volumes]
monorepo = "write"
[network]
egress = "via:hk"
P
ip route add default via 172.29.0.1 table 100 2>/dev/null

echo "-- doctor and apply"
expect "host doctor passes" vibepanel host doctor
expect "host init applies everything" vibepanel host init
expect "host add declares and applies an isolated instance" vibepanel host add carol --login carol
for n in alice bob carol dave erin; do
  waitfor 30 systemctl is-active "vibepanel@$n" && ok "vibepanel@$n is active" || { fail "vibepanel@$n is not active"; journalctl -u "vibepanel@$n" --no-pager | tail -5; }
done
expect "the host daemon is active" systemctl is-active vibepanel-host
port() { sed -n "/\"$1\"/,/}/s/.*\"port\": \([0-9]*\).*/\1/p" /var/lib/vibepanel-host/state.json; }
for n in alice bob carol; do
  waitfor 30 curl -sf "http://127.0.0.1:$(port $n)/api/health" && ok "$n's panel answers on $(port $n)" || fail "$n's panel does not answer"
done
out=$(vibepanel host plan)
[ "$out" = "Nothing to change." ] && ok "a second apply finds nothing to change" || { fail "a second apply would change things:"; echo "$out" | sed 's/^/        /'; }

H() { getent passwd "vp-$1" | cut -d: -f6; }
as() { local n=$1; shift; runuser -u "vp-$n" -- env -i HOME="$(H $n)" PATH=/usr/local/bin:/usr/bin:/bin "$@"; }
# A session's environment, as the panel would start one: the grants file's env.
asenv() { local n=$1; shift
  # An array, not a word-split string: one of the values is a glob (/srv/.../*).
  local -a envs
  mapfile -t envs < <(as "$n" sed -n 's/^    "\([A-Za-z_0-9]*\)": "\(.*\)",\{0,1\}$/\1=\2/p' "/etc/vibepanel/instances/$n.grants.json")
  runuser -u "vp-$n" -- env -i HOME="$(H $n)" PATH=/usr/local/bin:/usr/bin:/bin "${envs[@]}" "$@"; }

echo "-- isolation"
# Every instance's sessions connect from 127.0.0.1, which a published panel
# trusts for X-Forwarded-For: from another instance's port they could be
# anybody to that panel's login throttle and audit log.
refuse "bob cannot connect to alice's panel" as bob curl -s --max-time 5 "http://127.0.0.1:$(port alice)/api/health"
expect "bob reaches his own panel" as bob curl -sf --max-time 5 "http://127.0.0.1:$(port bob)/api/health"
expect "root (the reverse proxy's side) reaches alice's panel" curl -sf --max-time 5 "http://127.0.0.1:$(port alice)/api/health"
# The cloud's metadata service answers anything on the machine; "all" is the
# internet, not the host's cloud account. Asked of the rule's counter, since
# this container has no metadata service to fail to reach.
as carol curl -s --max-time 3 http://169.254.169.254/ >/dev/null 2>&1
nft list table inet vibepanel_fleet | grep 'carol: cloud metadata' | grep -q 'ip daddr.*packets [1-9]' \
  && ok "carol (egress all) is refused the cloud metadata address" || fail "carol's metadata request was not refused by the fleet table"
refuse "bob cannot list alice's home" as bob ls "$(H alice)"
refuse "bob cannot read alice's grants file (her token)" as bob cat /etc/vibepanel/instances/alice.grants.json
expect "alice can read her own grants file" as alice cat /etc/vibepanel/instances/alice.grants.json
refuse "alice cannot read the key" as alice cat /etc/vibepanel/secrets/team.key
refuse "alice cannot list the secrets directory" as alice ls /etc/vibepanel/secrets
expect "the key proxy's user can open the key" runuser -u vibepanel-host -- test -r /etc/vibepanel/secrets/team.key
refuse "alice cannot read the host's state (every token)" as alice cat /var/lib/vibepanel-host/state.json
[ "$(stat -c %a "$(H alice)")" = 700 ] && ok "alice's home is 0700" || fail "alice's home is $(stat -c %a "$(H alice)")"

echo "-- accounts"
resp=$(asenv alice sh -c 'curl -s -X POST -H "Authorization: Bearer $ANTHROPIC_AUTH_TOKEN" "$ANTHROPIC_BASE_URL/v1/messages" -d "{}"')
echo "$resp" | grep -q '"apiKey":"sk-team-real"' && ok "the provider sees the host's key" || fail "the provider saw: $resp"
echo "$resp" | grep -q '"auth":""' && ok "the instance's token does not reach the provider" || fail "the provider saw: $resp"
echo "$resp" | grep -q '"path":"/v1/messages"' && ok "the path arrives intact" || fail "path: $resp"
code=$(asenv bob sh -c 'curl -s -o /dev/null -w %{http_code} -X POST -H "Authorization: Bearer $ANTHROPIC_AUTH_TOKEN" "$ANTHROPIC_BASE_URL/v1/messages"')
[ "$code" = 200 ] && ok "bob, with egress none, still reaches the AI" || fail "bob's AI: $code"
ctok=$(sed -n '/"carol"/,/}/s/.*"token": "\(.*\)".*/\1/p' /var/lib/vibepanel-host/state.json)
code=$(as carol curl -s -o /dev/null -w %{http_code} -H "X-Api-Key: $ctok" http://127.0.0.1:19090/a/team/v1/messages)
[ "$code" = 403 ] && ok "carol (isolated) is refused the team account" || fail "carol got $code"
code=$(as carol curl -s -o /dev/null -w %{http_code} -H "X-Api-Key: sk-team-real" http://127.0.0.1:19090/a/team/v1/messages)
[ "$code" = 401 ] && ok "the key itself is not a token" || fail "the key as a token got $code"
systemctl restart vibepanel-host
waitfor 10 systemctl is-active vibepanel-host
u=$(vibepanel host usage --json)
echo "$u" | grep -q '"inputTokens": 7' && ok "use is counted per instance, tokens included" || fail "usage: $u"

echo "-- egress"
expect "carol (all) reaches the internet" as carol curl -sf --max-time 5 http://ok.test/
refuse "bob (none) reaches nothing" as bob curl -sf --max-time 5 http://ok.test/
refuse "bob (none) cannot use the proxy either" as bob curl -sf --max-time 5 -x http://127.0.0.1:19091 http://ok.test/
expect "alice reaches a listed name through the proxy" asenv alice curl -sf --max-time 5 http://ok.test/
expect "alice tunnels to a listed name with CONNECT" asenv alice curl -sf --max-time 5 -p http://ok.test:443/
code=$(asenv alice curl -s -o /dev/null -w %{http_code} --max-time 5 http://no.test/)
[ "$code" = 403 ] && ok "alice is refused a name not on her list" || fail "alice to no.test: $code"
refuse "alice cannot go around the proxy" asenv alice curl -sf --max-time 5 --noproxy '*' http://ok.test/
code=$(asenv dave curl -s -o /dev/null -w %{http_code} --max-time 5 http://rebind.test/)
[ "$code" = 403 ] && ok "dave: a listed name that resolves to a private address is refused" || fail "dave to rebind.test: $code"
code=$(asenv alice curl -s -o /dev/null -w %{http_code} --max-time 5 http://rebind.test/)
[ "$code" = 200 ] && ok "alice: the same name is allowed when a prefix on her list covers the address" || fail "alice to rebind.test: $code"
systemctl restart vibepanel-host
vibepanel host usage | grep -q 'no.test' && ok "the refusal is listed for the operator" || fail "refusals not listed"
nft list table inet vibepanel_fleet | grep -q "skuid $(id -u vp-erin) meta mark set 0x00000100" && ok "erin's packets are marked for the exit" || fail "no mark rule for erin"
ip rule show | grep -q 'fwmark 0x100 lookup 100' && ok "the exit's routing rule is installed" || fail "no ip rule for the exit"
expect "erin still reaches the internet through the exit" as erin curl -sf --max-time 5 http://ok.test/
# Docker's resolver is on loopback (127.0.0.11), as systemd-resolved's is on
# most hosts: a way out by questions alone unless it is refused before
# loopback is accepted.
expect "carol (all) resolves names" as carol getent hosts ok.test
refuse "bob (none) cannot ask the loopback resolver" as bob getent hosts ok.test
# A listener the instance opens answers whoever connects, and an answer
# carries data out as well as a request does: the outside tries both below.
runuser -u vp-bob -- setsid /usr/local/bin/vibepanel-fake -addr 0.0.0.0:7777 >/dev/null 2>&1 < /dev/null &
runuser -u vp-carol -- setsid /usr/local/bin/vibepanel-fake -addr 0.0.0.0:7778 >/dev/null 2>&1 < /dev/null &

echo "-- files"
# umask 077, as ssh, editors' swap files and many tools create things: without
# the volume's default ACL entries these would be alice's alone.
expect "alice writes to monorepo" as alice sh -c 'umask 077; echo from-alice > ~/volumes/monorepo/a.txt; mkdir ~/volumes/monorepo/sub'
expect "bob reads what alice wrote" as bob grep -q from-alice "$(H bob)/volumes/monorepo/a.txt"
expect "erin, the other writer, writes into the directory alice made" as erin sh -c 'echo from-erin > ~/volumes/monorepo/sub/e.txt'
refuse "bob, a reader, cannot write into it" as bob sh -c 'echo x > ~/volumes/monorepo/sub/b.txt'
refuse "bob cannot write monorepo (read)" as bob sh -c 'echo x > ~/volumes/monorepo/b.txt'
refuse "carol cannot see monorepo (private)" as carol ls /srv/vibepanel/volumes/monorepo
[ ! -e "$(H carol)/volumes" ] && ok "carol has no volume links" || fail "carol has volume links"
# The volume is the repository, as a monorepo volume is: safe.directory for a
# path below the volume's top needs git 2.46, and Debian 12 has 2.39. The top
# is root's, so even alice needs the host's layer to use it.
expect "alice makes monorepo a git repository" asenv alice sh -c 'cd ~/volumes/monorepo && git init -q . && git -c user.email=a@b -c user.name=a commit -q --allow-empty -m one'
refuse "without the host's layer, git refuses bob the repository alice owns" as bob git -C /srv/vibepanel/volumes/monorepo log -1
expect "with it, git works for bob" asenv bob git -C /srv/vibepanel/volumes/monorepo log -1
# What a writer of a volume would try: a link out of it, then wait for root's
# next walk. The walk goes by descriptor and does not follow links, so /etc
# gets nothing; the entry taken off a.txt makes apply walk for real.
as alice ln -s /etc "$(H alice)/volumes/monorepo/escape"
setfacl -x u:vp-bob /srv/vibepanel/volumes/monorepo/a.txt
vibepanel host apply >/dev/null
getfacl -cp /etc 2>/dev/null | grep -q vp- && fail "root's walk followed a link out of the volume onto /etc" || ok "a link planted in a volume does not lead root's walk out of it"
expect "and the walk did run: bob reads a.txt again" as bob cat /srv/vibepanel/volumes/monorepo/a.txt
rm -f /srv/vibepanel/volumes/monorepo/escape
[ -L "$(H alice)/.gitconfig" ] && ok "alice's .gitconfig is a link" || fail "alice's .gitconfig is not a link"
expect "alice reads the shared .gitconfig" as alice grep -q Shared "$(H alice)/.gitconfig"
expect "alice reads the shared skills" as alice cat "$(H alice)/.claude/skills/review/SKILL.md"
refuse "alice cannot change the shared .gitconfig" as alice sh -c 'echo x >> ~/.gitconfig'
refuse "carol cannot read the host's .gitconfig" as carol cat /etc/vibepanel/home/.gitconfig
[ "$(stat -c %U "$(H alice)/.ssh/config")" = vp-alice ] && ok "the seeded .ssh/config is alice's own" || fail "seeded file owner $(stat -c %U "$(H alice)/.ssh/config")"
echo "  ProxyJump changed" >> /etc/vibepanel/home/.ssh/config
vibepanel host apply >/dev/null
refuse "a seeded file does not follow the host" grep -q ProxyJump "$(H alice)/.ssh/config"

echo "-- the panel"
pw=$(cat /etc/vibepanel/instances/alice.password)
AP=$(port alice)
code=$(curl -s -o /dev/null -w %{http_code} -c /tmp/jar -H 'Content-Type: application/json' \
  -d "{\"username\":\"alice\",\"password\":\"$pw\"}" "http://127.0.0.1:$AP/api/auth/login")
[ "$code" = 200 ] && ok "the generated account signs in" || fail "sign-in: $code"
s=$(curl -s -b /tmp/jar "http://127.0.0.1:$AP/api/settings")
echo "$s" | grep -q '"fleet":{"instance":"alice"' && ok "the settings payload carries the instance" || fail "settings: ${s:0:300}"
echo "$s" | grep -q '共享目录 monorepo' && ok "with its sentences in both languages" || fail "no Chinese sentence"
echo "$s" | grep -q 'datasets' && ok "the sentences name a read volume (datasets, team preset)" || fail "datasets missing"
echo "$s" | grep -q 'vpf_' && fail "the settings page carries the token" || ok "the settings page does not carry the token"
mkdir -p "$(H alice)/proj" && chown vp-alice: "$(H alice)/proj"
as alice vibepanel project add "$(H alice)/proj" --name proj >/dev/null 2>&1
as alice vibepanel session new --project proj -- sleep 3600 >/dev/null 2>&1
tses=$(as alice tmux -L vibepanel ls -F '#{session_name}' 2>/dev/null | grep '^vp_' | head -1)
envs=$(as alice tmux -L vibepanel show-environment -t "=$tses" 2>/dev/null)
echo "$envs" | grep -q '^ANTHROPIC_BASE_URL=http://127.0.0.1:19090/a/team' && ok "a session starts with the key proxy" || fail "session env: $(echo "$envs" | head -3)"
echo "$envs" | grep -q '^HTTPS_PROXY=http://alice:vpf_' && ok "and with the egress proxy" || fail "no HTTPS_PROXY in the session"
echo "$envs" | grep -q 'sk-team-real' && fail "a session carries the key" || ok "no session carries the key"
# The token is on a tmux client's command line for a moment at every session
# start; where an instance's panel and sessions run, other instances'
# processes are not there. Both namespaces are asked: the panel's, which
# ProtectProc= makes, and the tmux server's, which is where every session is
# and which prepare makes. This looked only at the panel's once, and passed
# while every session could list every other instance's processes.
seen() { for d in /proc/[0-9]*; do stat -c %U "$d" 2>/dev/null; done | grep -c "^vp-$1\$"; }
BP=$(systemctl show -p MainPID --value vibepanel@bob)
BT=$(as bob tmux -L vibepanel display-message -p '#{pid}' 2>/dev/null)
n_out=$(runuser -u vp-bob -- bash -c "$(declare -f seen); seen alice")
for where in "panel:$BP" "sessions:$BT"; do
  pid=${where#*:}
  [ -n "$pid" ] || { fail "no ${where%%:*} process for bob"; continue; }
  n_in=$(nsenter -t "$pid" -m runuser -u vp-bob -- bash -c "$(declare -f seen); seen alice")
  n_own=$(nsenter -t "$pid" -m runuser -u vp-bob -- bash -c "$(declare -f seen); seen bob")
  [ "$n_out" -gt 0 ] && [ "$n_in" = 0 ] && [ "$n_own" -gt 0 ] && ok "where bob's ${where%%:*} run, alice's processes are not in /proc ($n_out outside); bob's own are" \
    || fail "alice's processes seen where bob's ${where%%:*} run: $n_in (outside: $n_out, bob's own: $n_own)"
done
# And the host's own /proc is untouched: the namespace prepare mounts in must
# not have been the machine's.
grep -q 'hidepid' /proc/self/mountinfo && fail "the host's /proc has hidepid on it" || ok "the host's /proc is as it was"
# The machine's resolver by a socket: systemd-resolved's varlink and D-Bus,
# nscd. bob's egress is none; his sessions and his panel must not have them,
# and neither by /proc/<his panel>/root from a session. carol's is all.
if [ -S /run/dbus/system_bus_socket ]; then
  CT=$(as carol tmux -L vibepanel display-message -p '#{pid}' 2>/dev/null)
  nsenter -t "$BT" -m test -e /run/dbus/system_bus_socket && fail "bob's sessions can reach the system bus" || ok "bob's sessions cannot reach the system bus (resolved's other door)"
  nsenter -t "$BP" -m test -e /run/dbus/system_bus_socket && fail "bob's panel can reach the system bus" || ok "bob's panel cannot reach the system bus"
  nsenter -t "$BT" -m runuser -u vp-bob -- test -e "/proc/$BP/root/run/dbus/system_bus_socket" && fail "a session of bob's reaches the bus through his panel's /proc root" || ok "nor through his panel's /proc root"
  [ -n "$CT" ] && nsenter -t "$CT" -m test -e /run/dbus/system_bus_socket && ok "carol (egress all) keeps the system bus" || fail "carol's sessions lost the system bus"
else
  fail "no system bus in the container to mask; the resolver checks did not run"
fi

echo "-- limits"
AU=$(id -u vp-alice)
mm=$(systemctl show -p MemoryMax --value "vibepanel-sessions-$AU.scope")
[ "$mm" = 1073741824 ] && ok "alice's sessions are capped at 1G" || fail "sessions' MemoryMax is $mm"
cq=$(systemctl show -p CPUQuotaPerSecUSec --value "vibepanel-sessions-$AU.scope")
[ "$cq" = 1.500000s ] && ok "and at 1.5 CPUs" || fail "sessions' CPU quota is $cq"
pm=$(systemctl show -p MemoryMax --value vibepanel@alice)
[ "$pm" != 1073741824 ] && ok "the panel's own unit is not under the sessions' cap (red line 9)" || fail "the panel is under the sessions' cap"

echo "-- lifecycle"
tp=$(as alice tmux -L vibepanel display-message -p '#{pid}')
vibepanel host restart alice >/dev/null
waitfor 20 curl -sf "http://127.0.0.1:$AP/api/health"
[ "$(as alice tmux -L vibepanel display-message -p '#{pid}')" = "$tp" ] && ok "a restart keeps alice's sessions" || fail "the tmux server changed across a restart"
sed -i 's/monorepo = "read"/monorepo = "private"/' /etc/vibepanel/instances/bob.toml
vibepanel host plan | grep -q '^! *bob .*monorepo' && ok "taking a share away is marked as lossy" || { fail "the plan does not mark the loss"; vibepanel host plan | sed 's/^/        /'; }
vibepanel host apply >/dev/null
refuse "bob has lost monorepo" as bob ls /srv/vibepanel/volumes/monorepo
[ ! -e "$(H bob)/volumes/monorepo" ] && ok "and its link" || fail "bob's link remains"
DU=$(id -u vp-dave)
refuse "rm without --yes does nothing" vibepanel host rm dave
vibepanel host rm dave | grep -q 'with no network' && ok "rm's plan says the kept user has no network" || fail "rm's plan does not say what the kept user keeps"
expect "rm --yes" vibepanel host rm dave --yes
refuse "dave's panel is stopped" systemctl is-active vibepanel@dave
nft list table inet vibepanel_fleet | grep "skuid $DU " | grep -q '"dave: egress none"' && ok "dave's kept user reaches nothing" || fail "dave's kept user has the machine's egress"
out=$(vibepanel host restart nosuch 2>&1)
echo "$out" | grep -q 'no instance named "nosuch"' && ok "restart of an instance nobody declared says so" || fail "restart nosuch: $out"
# nftables' own unit begins with "flush ruleset" on Debian and most others.
systemctl restart nftables
waitfor 10 sh -c "nft list table inet vibepanel_fleet | grep -q 'skuid $(id -u vp-bob)'" && ok "restarting nftables loads the fleet's table again" || fail "the fleet's table is gone after nftables restarted"
for n in alice bob carol erin; do waitfor 30 systemctl is-active "vibepanel@$n" || fail "vibepanel@$n did not come back after nftables restarted"; done
# Fails closed: a firewall that will not load is instances that do not start.
cp /var/lib/vibepanel-host/fleet.nft /tmp/fleet.nft.good
echo "this is not nft" >> /var/lib/vibepanel-host/fleet.nft
systemctl restart vibepanel-firewall >/dev/null 2>&1
systemctl restart vibepanel@carol >/dev/null 2>&1
refuse "carol does not start while the firewall cannot load" systemctl is-active vibepanel@carol
cp /tmp/fleet.nft.good /var/lib/vibepanel-host/fleet.nft
vibepanel host apply >/dev/null 2>&1
for n in alice bob carol erin; do waitfor 30 systemctl is-active "vibepanel@$n" || fail "vibepanel@$n did not come back with the firewall"; done
expect "and they all start again with it" systemctl is-active vibepanel@carol

echo "-- root and paths"
# A key that is a link: root would chown what it names and the daemon would
# send it upstream as the key.
mv /etc/vibepanel/secrets/team.key /etc/vibepanel/secrets/team.key.real
ln -s /etc/shadow /etc/vibepanel/secrets/team.key
shadow=$(stat -c '%a %U:%G' /etc/shadow)
vibepanel host plan | grep -q '^x.*team.key' && ok "a key that is a link is refused in the plan" || fail "the plan accepts a key that is a link"
vibepanel host apply >/dev/null 2>&1
[ "$(stat -c '%a %U:%G' /etc/shadow)" = "$shadow" ] && ok "and apply did not touch what it names" || fail "/etc/shadow is now $(stat -c '%a %U:%G' /etc/shadow)"
rm /etc/vibepanel/secrets/team.key
mv /etc/vibepanel/secrets/team.key.real /etc/vibepanel/secrets/team.key
# A volume under a directory any user can write: anybody can put a link
# there first.
mkdir -p /srv/open && chmod 1777 /srv/open
cp /etc/vibepanel/host.toml /tmp/host.toml.good
printf '\n[volumes.open]\npath = "/srv/open/vol"\n' >> /etc/vibepanel/host.toml
vibepanel host plan | grep -q '^x.*/srv/open/vol' && ok "a volume under a world-writable directory is refused in the plan" || { fail "the plan accepts a volume under /srv/open"; vibepanel host plan | sed 's/^/        /'; }
vibepanel host apply >/dev/null 2>&1
[ ! -e /srv/open/vol ] && ok "and apply did not make it" || fail "apply made /srv/open/vol"
cp /tmp/host.toml.good /etc/vibepanel/host.toml
vibepanel host apply >/dev/null 2>&1
# The units run the binary as root: one others can change is refused.
chmod 775 /usr/local/bin/vibepanel
refuse "a binary its group can write is refused" vibepanel host plan
chmod 755 /usr/local/bin/vibepanel && chmod 777 /usr/local/bin
refuse "a binary in a directory others can write is refused" vibepanel host plan
chmod 755 /usr/local/bin
expect "host doctor passes with everything running" vibepanel host doctor
# Doctor asks as the key proxy's user: the traverse taken away, it says so.
setfacl -x g:vibepanel-host /etc/vibepanel/secrets
refuse "host doctor fails when the key proxy cannot pass the secrets directory" vibepanel host doctor
vibepanel host apply >/dev/null 2>&1
expect "and apply gives it back" runuser -u vibepanel-host -- test -r /etc/vibepanel/secrets/team.key
mkdir -p /tmp/r/instances && printf '[volumes]\nscratch = "read"\n' > /tmp/r/instances/zed.toml
refuse "receive refuses a profile that does not resolve" sh -c 'tar -C /tmp/r -cf - instances | vibepanel host receive'
[ ! -e /etc/vibepanel/instances/zed.toml ] && ok "and writes nothing" || fail "a refused profile was written"
vibepanel host ingress --format caddy | grep -q 'alice.panel.test' && ok "the Caddy config names alice" || fail "no Caddy block for alice"
vibepanel host ingress --format nginx | grep -q "proxy_pass http://127.0.0.1:$AP" && ok "the nginx config forwards to her port" || fail "no nginx block"
out=$(vibepanel host plan)
[ "$out" = "Nothing to change." ] && ok "still nothing to change after all of that" || { fail "apply is not idempotent:"; echo "$out" | sed 's/^/        /'; }

vibepanel host list
echo
echo "INSIDE_FAILS=$FAILS"
INSIDE

docker exec "$HOSTC" bash /w/inside.sh 2>&1 | tee "$WORK/inside.log"
FAILS=$(sed -n 's/^INSIDE_FAILS=//p' "$WORK/inside.log")
FAILS=${FAILS:-1}

echo "-- fleet, from outside the machine"
fok()   { echo "  ok   $*"; }
ffail() { echo "  FAIL $*"; FAILS=$((FAILS + 1)); }
# The listeners bob (none) and carol (all) opened on 0.0.0.0, asked from the
# internet's side: bob's answer must not leave the machine.
docker exec "$OUTC" curl -s --max-time 5 -o /dev/null http://172.29.0.10:7777/ \
  && ffail "bob (none) answered a connection from outside" || fok "bob (none) cannot answer a connection from outside"
docker exec "$OUTC" curl -sf --max-time 5 -o /dev/null http://172.29.0.10:7778/ \
  && fok "carol (all) can, as she may" || ffail "carol's listener did not answer: the check above proves nothing"
mkdir -p "$WORK/inv/hosts/one/instances"
cat > "$WORK/inv/fleet.toml" <<EOF
[[host]]
name = "one"
exec = ["docker", "exec", "-i", "$HOSTC"]
bin = "/usr/local/bin/vibepanel"
EOF
printf 'preset = "isolated"\nlogin = "frank"\n' > "$WORK/inv/hosts/one/instances/frank.toml"
st=$("$WORK/vibepanel" fleet status --json --inventory "$WORK/inv/fleet.toml")
echo "$st" | grep -q '"name": "alice"' && fok "status lists the machine's instances" || ffail "status: ${st:0:300}"
echo "$st" | grep -q '"sessions": 1' && fok "with alice's session counted" || ffail "no session counted"
if "$WORK/vibepanel" fleet push --inventory "$WORK/inv/fleet.toml" >"$WORK/push.log" 2>&1; then
  fok "push sends and applies"
else
  ffail "push failed"; sed 's/^/        /' "$WORK/push.log"
fi
docker exec "$HOSTC" systemctl is-active vibepanel@frank >/dev/null 2>&1 && fok "the pushed instance is running" || ffail "frank is not running"
"$WORK/vibepanel" fleet run --inventory "$WORK/inv/fleet.toml" -- show frank --lang zh | grep -q '不能访问\|可以访问' && fok "run reaches every machine" || ffail "run"

echo "=== fleet check: $FAILS FAIL, 0 WARN ==="
[ "$FAILS" -eq 0 ]
