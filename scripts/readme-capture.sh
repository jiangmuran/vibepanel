#!/usr/bin/env bash
# The README's terminal, recorded from a real Claude Code run.
#
#   scripts/readme-capture.sh            # widths: 109 (desktop) and 42-48 (phones)
#   WIDTHS="109 45" scripts/readme-capture.sh
#   SID=<session id> scripts/readme-capture.sh   # re-record a conversation, no new run
#
# The pictures used to show a transcript typed into this repository by hand:
# tool calls that never ran, a diff nobody made. The owner asked for the
# real thing, so this runs Claude Code on a real task in a small repository,
# then opens that conversation again with --resume in a light pane and a dark
# pane at every width a picture needs, and records each screen with its
# colours (capture-pane -e) into docs/images/capture. web/scripts/readme-shots.mjs
# plays them back in the session the pictures open on.
#
# Why --resume rather than recording the run itself: the hero is the light
# and the dark theme of one moment laid on top of each other and cut on a
# diagonal, so both must say exactly the same thing, and two runs never do.
# Each is opened under a config directory of its own whose theme is set to
# light or dark: Claude Code's "auto" asks the terminal (OSC 11), and a pane
# with no client attached answers nothing, so both came out dark -- and so
# did a pane with a light window-style, and COLORFGBG is ignored. The copies
# hold the login (0600 in a 0700 directory) and are removed on exit; the
# plugin folder is linked rather than copied, or the footer says plugins
# changed.
#
# It needs a logged-in `claude` on PATH and spends a little of that account.
# It runs in /tmp/gateway-core so no home directory, user name or path of
# this machine is in the recording -- the links Claude Code prints carry the
# absolute path. Its own tmux socket (red line 1), killed at the end.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT="$ROOT/docs/images/capture"
WORK=/tmp/gateway-core
SOCK="vpreadme-cap-$$"
WIDTHS=${WIDTHS:-"109 42 43 44 45 46 47 48"}
t() { tmux -L "$SOCK" "$@"; }
SID_GIVEN=${SID:-}
CFG=$(mktemp -d)
trap 't kill-server 2>/dev/null || true; rm -rf "$CFG"' EXIT

if [ -z "${SID:-}" ]; then
# The repository: the bucket committed, nothing else.
rm -rf "$WORK"
mkdir -p "$WORK/ratelimit"
cp "$OUT/gateway-core/go.mod" "$WORK/"
cp "$OUT/gateway-core/ratelimit/bucket.go" "$WORK/ratelimit/"
git -C "$WORK" init -q -b main
git -C "$WORK" add -A
git -C "$WORK" -c user.name=dev -c user.email=dev@example.invalid commit -q -m 'ratelimit: token bucket'

# The run. A trust prompt comes first in a new directory; Down + Enter
# answers it. "Two short sentences" so the screen shows the work and not a
# wall of summary.
t -f /dev/null new-session -d -s run -x 109 -y 38 -c "$WORK" "sleep 0.5; env -u TMUX claude"
t set -t =run: window-style 'bg=#21211f,fg=#e8e6e1'
sleep 9
if t capture-pane -p -t =run: | grep -q 'trust this folder'; then
  t send-keys -t =run: Down Enter
  sleep 5
fi
t send-keys -t =run: -l "The gateway keeps one ratelimit.Bucket per client forever. Add a Limiter that evicts buckets idle longer than a TTL, test it with a fake clock, run go test -race ./..., and answer in two short sentences."
sleep 1
t send-keys -t =run: Enter
until t capture-pane -p -t =run: | grep -Eq 'for [0-9ms ]+ · done'; do sleep 5; done
t kill-session -t =run:

SID=$(basename "$(ls -t "$HOME/.claude/projects/-tmp-gateway-core/"*.jsonl | head -1)" .jsonl)
fi

for th in light dark; do
  d="$CFG/$th"
  mkdir -p -m 700 "$d/projects/-tmp-gateway-core"
  cp -p "$HOME/.claude/.credentials.json" "$d/"
  ln -s "$HOME/.claude/plugins" "$d/plugins"
  cp "$HOME/.claude/projects/-tmp-gateway-core/$SID.jsonl" "$d/projects/-tmp-gateway-core/"
  python3 -I -c 'import json, sys; d = json.load(open(sys.argv[1])); d["theme"] = sys.argv[3]; json.dump(d, open(sys.argv[2], "w"))' \
    "$HOME/.claude.json" "$d/.claude.json" "$th"
  chmod 600 "$d/.claude.json"
  # settings.json can name a theme too, and it wins over .claude.json's.
  python3 -I -c 'import json, sys; d = json.load(open(sys.argv[1])); d["theme"] = sys.argv[3]; json.dump(d, open(sys.argv[2], "w"))' \
    "$HOME/.claude/settings.json" "$d/settings.json" "$th"
done

# The same conversation, light and dark, at every width.
for w in $WIDTHS; do
  h=$([ "$w" = 109 ] && echo 38 || echo 44)
  for th in light dark; do
    t -f /dev/null new-session -d -s "$th-$w" -x "$w" -y "$h" -c "$WORK" "sleep 0.5; env -u TMUX CLAUDE_CONFIG_DIR='$CFG/$th' claude --resume $SID"
  done
  sleep 14
  for th in light dark; do
    t capture-pane -e -p -t "=$th-$w:" > "$OUT/$th-$w.ansi"
    t kill-session -t "=$th-$w:"
  done
done

# What the agent wrote, as it left it, for the file tree beside it.
[ -n "${SID_GIVEN:-}" ] || cp "$WORK/ratelimit/"*.go "$OUT/gateway-core/ratelimit/"
if grep -l "$HOME\|/home/" "$OUT"/*.ansi; then
  echo "a recording names a home directory; not keeping it" >&2
  exit 1
fi
echo "recorded $SID into $OUT"
