#!/usr/bin/env bash
# Start an issue-channel plugin entry for Claude Code:
#   run.sh mcp       the MCP server (tools), mcp.mjs
#   run.sh monitor   the monitor (owns the engine, prints deliveries), monitor.mjs, restarted if it crashes:
#                    Claude Code does not restart a plugin monitor that exits.
# It finds a node >= 24 itself (launchers such as hc don't put nvm's node on PATH; ISSUECHAN_NODE overrides) and
# installs the runtime dependencies on first use, since a plugin install copies the repo without node_modules.
set -uo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
mode=${1:-}
log() { echo "[issuechan run.sh] $*" >&2; }

major() { "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
find_node() {
  local c
  for c in "${ISSUECHAN_NODE:-}" "$(command -v node 2>/dev/null)" \
      $(ls -d "$HOME"/.nvm/versions/node/v*/bin/node 2>/dev/null | sort -rV) \
      "$HOME"/.volta/bin/node /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    [[ -n $c && -x $c ]] && (( $(major "$c") >= 24 )) && { echo "$c"; return 0; }
  done
  return 1
}

ensure_deps() {
  [[ -f $ROOT/node_modules/@modelcontextprotocol/sdk/package.json ]] && return 0
  local npm; npm="$(dirname "$NODE")/npm"; [[ -x $npm ]] || npm=$(command -v npm) || { log "npm not found next to $NODE"; return 1; }
  log "installing runtime dependencies in $ROOT"
  # mcp and monitor start together: one installs, the other waits on the lock (mkdir: macOS has no flock) and then
  # finds them installed. A lock older than 10 minutes is left over from a killed install.
  local lock=$ROOT/.npm-install.lock i
  for ((i = 0; i < 600; i++)); do
    mkdir "$lock" 2>/dev/null && break
    [[ -n $(find "$lock" -maxdepth 0 -mmin +10 2>/dev/null) ]] && rmdir "$lock" 2>/dev/null
    sleep 1
  done
  [[ -f $ROOT/node_modules/@modelcontextprotocol/sdk/package.json ]] ||
    (cd "$ROOT" && PATH="$(dirname "$NODE"):$PATH" "$npm" ci --omit=dev --ignore-scripts --no-audit --no-fund >&2)
  local rc=$?; rmdir "$lock" 2>/dev/null; return $rc
}

NODE=$(find_node) || {
  msg='issuechan: no node >= 24 found (PATH, ~/.nvm, Homebrew, /usr/local); set ISSUECHAN_NODE to its path and restart Claude Code'
  log "$msg"; [[ $mode == monitor ]] && echo "$msg"   # a monitor line, so the session sees why nothing arrives
  exit 0
}
ensure_deps || { [[ $mode == monitor ]] && echo 'issuechan: installing the plugin dependencies failed; see the monitor output in /tasks'; exit 0; }

case $mode in
  mcp) exec "$NODE" "$ROOT/adapters/claude-code/mcp.mjs" ;;
  monitor)
    # Exit 0 is final (stdout closed: the session ended; or no session id). Anything else is a crash: restart.
    backoff=1
    while true; do
      started=$SECONDS
      "$NODE" "$ROOT/adapters/claude-code/monitor.mjs"; rc=$?
      (( rc == 0 )) && exit 0
      (( SECONDS - started > 60 )) && backoff=1
      log "monitor.mjs exited $rc; restarting in ${backoff}s"
      sleep "$backoff"; (( backoff = backoff * 2 > 60 ? 60 : backoff * 2 ))
    done ;;
  *) echo "usage: $0 mcp|monitor" >&2; exit 2 ;;
esac
