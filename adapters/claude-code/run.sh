#!/bin/sh
# Start an issue-channel plugin part for Claude Code (POSIX sh: as the monitor's supervisor it idles in every
# session, and dash costs well under 1 MB where bash costs 3).
#   run.sh mcp       go/bin/issuechan-mcp, the MCP server (the tools)
#   run.sh monitor   go/bin/issuechan-monitor, the monitor (delivers /bot), restarted if it crashes: Claude Code
#                    does not restart a plugin monitor that exits.
# The binaries are built here on first use, and again when the Go sources change (needs Go). They run the engine
# with node (>= 24) one step at a time (step.mjs); ISSUECHAN_NODE points at it when it isn't on PATH or in ~/.nvm.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
BIN=$HERE/go/bin
mode=${1:-}
log() { echo "[issuechan run.sh] $*" >&2; }
fail() { # a monitor line too, so the session sees why nothing arrives; exit 0 so it isn't restarted in a loop
  log "$1"; [ "$mode" = monitor ] && echo "issuechan: $1"
  exit 0
}
case $mode in mcp|monitor) ;; *) echo "usage: $0 mcp|monitor" >&2; exit 2 ;; esac

find_go() {
  for g in "$(command -v go 2>/dev/null)" "$HOME/.local/go/bin/go" /usr/local/go/bin/go /opt/homebrew/bin/go; do
    [ -n "$g" ] && [ -x "$g" ] && { echo "$g"; return 0; }
  done
  return 1
}
stale() { # a binary missing, or older than a Go source or spec.json
  for b in issuechan-mcp issuechan-monitor; do
    [ -x "$BIN/$b" ] || return 0
    [ -n "$(find "$HERE/go" \( -name '*.go' -o -name spec.json -o -name go.mod \) -newer "$BIN/$b" 2>/dev/null | head -n 1)" ] && return 0
  done
  return 1
}
build() {
  stale || return 0
  GO=$(find_go) || return 1
  log "building $BIN with $GO"
  (cd "$HERE/go" && CGO_ENABLED=0 "$GO" build -trimpath -ldflags='-s -w' -o bin/ ./cmd/... >&2)
}
# mcp and monitor start together: one builds while the other waits (mkdir is atomic; macOS has no flock). A lock
# older than 10 minutes is left over from a killed build.
lock=$HERE/go/.build.lock i=0
while ! mkdir "$lock" 2>/dev/null; do
  [ -n "$(find "$lock" -maxdepth 0 -mmin +10 2>/dev/null)" ] && rmdir "$lock" 2>/dev/null
  i=$((i + 1)); [ $i -gt 600 ] && break
  sleep 1
done
build; rc=$?
rmdir "$lock" 2>/dev/null
[ -x "$BIN/issuechan-$mode" ] || {
  [ $rc -ne 0 ] && fail "no Go to build $BIN (install Go, then restart Claude Code)"
  fail "building $BIN failed; see the monitor output in /tasks"
}

[ "$mode" = mcp ] && exec "$BIN/issuechan-mcp"

# The monitor, supervised. Exit 0 is final (the session ended, or there is no session id); anything else is a crash.
child=''
trap '[ -n "$child" ] && kill "$child" 2>/dev/null; exit 0' TERM INT HUP
backoff=1
while :; do
  started=$(date +%s)
  "$BIN/issuechan-monitor" &
  child=$!
  wait "$child"; rc=$?
  child=''
  [ $rc -eq 0 ] && exit 0
  [ $(( $(date +%s) - started )) -gt 60 ] && backoff=1
  log "monitor exited $rc; restarting in ${backoff}s"
  sleep "$backoff"
  backoff=$((backoff * 2)); [ $backoff -gt 60 ] && backoff=60
done
