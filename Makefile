# Common tasks. Everything here also works as a plain command; the Makefile is
# a place to remember them, not a build system.

BIN := vibepanel

.PHONY: build
build: web            ## Build the binary with the frontend embedded
	CGO_ENABLED=0 go build -o $(BIN) ./cmd/vibepanel

.PHONY: web
web:                  ## Build the frontend into internal/webui/dist
	cd web && npm run build

.PHONY: test
# Thirty minutes a package, not go's ten. internal/httpapi takes about two
# minutes here and took 500 s on the release runner (two cores, -race) at
# v1.28.0; the audit's tests pushed it past 600 s and v1.29.0's first build
# died in "panic: test timed out" with nothing wrong. A ceiling for a hung
# test, not a target: the package itself is the thing to make cheaper.
test:                 ## Go tests with the race detector, plus frontend units
	go test -race -timeout 30m ./...
	cd web && npm run test

.PHONY: lint
lint:                 ## vet, gofmt and eslint
	go vet ./...
	@# The release ships a darwin binary and nothing else here builds one: the
	@# fleet's O_PATH and mount calls broke v1.63.0's release build while every
	@# check passed on Linux.
	GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go vet ./...
	@out="$$(gofmt -l . | grep -v '^web/' | grep -v '^\.claude/' || true)"; \
	  if [ -n "$$out" ]; then echo "gofmt needed:"; echo "$$out"; exit 1; fi
	cd web && npx tsc -b && npx eslint .

.PHONY: check
check: lint test tmux-notice  ## Fast gate: vet, gofmt, eslint, Go tests, frontend units

# Last, so it is the final thing on screen rather than something that scrolled
# past twenty lines ago.
#
# Without tmux this gate goes green having run almost none of the Go code. Four
# test helpers call t.Skip("tmux not installed"), and each guards a whole suite
# -- internal/tmux, internal/session, internal/httpapi and cmd/vibepanel. `go
# test` without -v does not summarise skips, so every one of those packages
# prints `ok` and the run looks complete. Nothing in this file mentioned tmux as
# a prerequisite, and `check` is the gate people actually run before committing.
.PHONY: tmux-notice
tmux-notice:
	@command -v tmux >/dev/null 2>&1 || { \
	  echo ""; \
	  echo "  !! tmux is not installed, and this gate just passed without it."; \
	  echo "  !! internal/tmux, internal/session, internal/httpapi and"; \
	  echo "  !! cmd/vibepanel skip their whole suites when tmux is missing,"; \
	  echo "  !! and go test prints ok for a package that ran nothing."; \
	  echo "  !! Most of the Go code was not checked."; \
	  echo ""; \
	}

# No `build` prerequisite, and that is the point of it: the side panel is
# rendered on its own through panes-harness.html, so this needs no binary, no
# tmux and no database. Twenty seconds against the working tree.
.PHONY: panes-check
panes-check:          ## The side panel's pane layout: drag, drop, merge, restore
	cd web && npm run check:panes

.PHONY: first-run-check
first-run-check: build ## The setup wizard and the first project, in a browser
	cd web && npm run check:first-run

.PHONY: archive-check
archive-check: build  ## Archiving a project: the sidebar, the list, the picker, a phone
	cd web && npm run check:archive

.PHONY: drag-check
drag-check: build     ## Dragging in the sidebar: projects and sessions, mouse, touch, keyboard, Escape
	cd web && npm run check:drag

.PHONY: temp-check
temp-check: build     ## Temporary sessions: the picker, the group, the header chip and its card, end, keep and delete, a phone
	cd web && npm run check:temp

.PHONY: collab-check
collab-check: build   ## Sharing a session with a person: invite, code, the guest page, suggest, keys, co-drive, take back, phones
	cd web && npm run check:collab

.PHONY: motion-check
motion-check: build   ## Motion: the card, the sliding pill, a re-sort, a dialog leaving, a drawer and a sheet under a drag
	cd web && npm run check:motion

.PHONY: monitor-check
monitor-check: build  ## Many disks and many cores: the corner and the monitor, from made-up samples
	cd web && npm run check:monitor

.PHONY: render-check
render-check: build   ## Drive the real binary with a real browser
	cd web && npm run check:render

.PHONY: statusline-check
statusline-check: build ## A passive viewer keeps a full-screen footer across session switches
	cd web && npm run check:statusline

.PHONY: resume-check
resume-check: build   ## Back to a session that printed while you were away: one step, not a scroll, local and slow
	cd web && npm run check:resume

.PHONY: pages-check
pages-check: build    ## Share pages: the sandbox from inside a page, the editing loop, every template
	cd web && npm run check:pages

.PHONY: chat-check
chat-check: build     ## The Chat page: every adapter's card, rules, keys, the doors, layout at three widths
	cd web && npm run check:chat

.PHONY: plugins-check
plugins-check: build  ## Plugins: arrive, the install screen in both languages, grants withheld, settings, the theme, layout at three widths
	cd web && npm run check:plugins

.PHONY: devices-check
devices-check: build ## Signed-in devices: the list, a sign-in arriving as a card, signing out one and all
	cd web && npm run check:devices

.PHONY: messages-check
messages-check: build ## Messages between sessions: shells writing to each other, the rules from the page, prompt input, a stream, MCP
	cd web && npm run check:messages

.PHONY: agents-check
agents-check: build ## The Agents page: review before a write, on and off, a foreign entry, what reported, layout, agents off --all
	cd web && npm run check:agents

.PHONY: mounts-check
mounts-check: build ## A folder from the browser's machine: live FUSE read/write from a session, refusals, undo, a tab closing, a copy, layout
	cd web && npm run check:mounts

.PHONY: resources-check
resources-check: build ## The Resources tab and a session that really runs out of memory
	cd web && npm run check:resources

.PHONY: stress-check
stress-check: build   ## Wide characters, full-screen programs, floods, dropouts
	cd web && npm run check:stress

.PHONY: preview-check
preview-check: build  ## The file viewer: every kind of file, three widths, both themes, the keys, 50,000 lines
	cd web && npm run check:preview

.PHONY: restart-check
restart-check: build  ## Kill the backend and check the sessions outlive it
	cd web && npm run check:restart

.PHONY: scale-check
scale-check: build    ## Two dozen sessions: snapshot size, sidebar, poller
	cd web && npm run check:scale

.PHONY: tls-check
tls-check: build      ## Serve over its own TLS: wss, Secure cookie, cert swap
	node scripts/tls-check.mjs ./$(BIN)

# Everything, in the order that fails fastest.
#
# `check` used to be described as "everything a change should pass before it
# lands", and it is not: it never starts a browser. The checks that drive the
# real binary have found the majority of the defects in this project — a note
# discarded by clicking the next tab, a phone rendering a desktop's grid at
# four pixels, a panel telling every link where it lived — and none of them are
# reachable from a unit test.
#
# `head-check` is second, right after `check`, because everything below it
# drives a binary built from the working tree and is therefore silent about the
# difference between "my tree works" and "what I committed works". They were
# not the same: HEAD had not compiled for some time, while every check passed.
#
# Not merged into `check`, because this takes twenty minutes and a gate people
# stop running is worse than a slow one they run deliberately.
.PHONY: verify
verify:               ## Every check there is (~20 min)
	scripts/verify.sh

.PHONY: release
release:              ## Cross-compiled archives in dist/
	scripts/build-release.sh

.PHONY: release-check
release-check:        ## Build the archives and run one from a throwaway HOME
	scripts/release-check.sh

# Seconds, and no build: it installs a stub binary, because the installer never
# runs what it installs. Kept out of `check` only because `check` is the Go and
# frontend gate; run it whenever deploy/ changes.
.PHONY: install-check
install-check:        ## Drive deploy/install.sh down every branch it has
	scripts/install-check.sh

# A minute or two, and docker: the elevated upgrade against real sudo and
# sudo-rs, in containers, down every sudoers variant it handles. No build: it
# compiles the httpapi test binary and runs that. Run it whenever
# internal/httpapi/elevate.go changes.
.PHONY: sudo-check
sudo-check:           ## The elevated upgrade against real sudo and sudo-rs, every sudoers variant
	scripts/sudo-check.sh

# A few minutes, and docker: sessions in a scope of their own against real
# systemd 249, 252 and 259 as PID 1 -- a fresh system unit, an upgrade from the
# old layout, the root step failing, and a user unit. Run it whenever
# internal/resources, internal/cgroup, cmd/vibepanel/prepare.go or deploy/
# changes.
.PHONY: isolation-check
isolation-check:      ## Sessions moved into their own scope, against real systemd in containers
	scripts/isolation-check.sh

# A minute or two, and docker: several panels on one machine against real
# systemd, users, ACLs and nftables, with a second container as the internet.
# Run it whenever internal/fleet, cmd/vibepanel/host.go, fleetcmd.go or the
# panel's reading of the grants file changes.
.PHONY: fleet-check
fleet-check:          ## Several panels on one machine: users, shares, firewall, proxies, in containers
	scripts/fleet-check.sh

.PHONY: head-check
head-check:           ## Build and test a clean worktree at HEAD, not this tree
	scripts/head-check.sh

.PHONY: clean
clean:
	rm -rf $(BIN) dist internal/webui/dist/assets internal/webui/dist/index.html

.PHONY: help
help:
	@grep -hE '^[a-z-]+:.*?## ' $(MAKEFILE_LIST) | \
	  awk -F':.*?## ' '{printf "  \033[36m%-14s\033[0m %s\n", $$1, $$2}'
