# Operating the channel

## Which code runs

- **Claude Code with the issue-channel plugin:** two small processes per session, `adapters/claude-code/go/bin/issuechan-monitor` (under `run.sh monitor`) and `issuechan-mcp`. They hold no engine code: every event batch and tool call runs `node adapters/claude-code/step.mjs` fresh, so edits to `core/` apply on the next step, with no restart. Edits to the Go sources are rebuilt by `run.sh` the next time a session starts.
- **Claude Code with the older channel, or Codex:** one MCP process the harness starts once per session, `node $ISSUECHAN_DIR/adapters/claude-code/channel.mjs` or `adapters/codex/mcp.mjs`. It loads the code at start; edits to `core/` take effect only after it restarts.
- **The server** is a Cloudflare Worker: `deploy/issue-channel.sh deploy` redeploys it, `deploy/issue-channel.sh status` checks it. A redeploy ends open long polls, and clients poll again within seconds.

## Finding your channel process

The plugin's monitor shows up by name (Linux cuts it to 15 characters). Its socket answers who it is:

```sh
pgrep -a issuechan-monit                  # the monitor of every session
ls ~/.local/state/issue-channel/*.sock     # one per session: cc-<session id>.sock
```

For the older channel, Node renames its process to `MainThread`, and `pgrep -f <path>` also matches the shell running it. Match on the command line of real processes:

```sh
for p in $(pgrep -f 'adapters/claude-code/channel.mjs'); do
  [ "$(tr '\0' ' ' </proc/$p/cmdline 2>/dev/null | cut -d' ' -f1)" = node ] &&
    echo "$p $(tr '\0' '\n' </proc/$p/environ | grep CLAUDE_CODE_SESSION_ID)"
done
```

## Exiting Pi with Herdr

For a user-requested Pi wrap-up, use [wait for idle, then Ctrl-D](pi-exit.md). Its controller must run separately or detached, with an explicit target and timeout; do not kill an active Pi or run the Claude restart script on it.

<a id="restart-or-compact-yourself"></a>

## Restart or compact yourself (Claude Code only)

The following script and session-fork procedure are **for Claude Code, not Pi**. Use `spawn/restart-agent.sh` (never hand-roll `/exit` + `--resume`). It waits until the agent is idle, so a Claude agent can run it **on itself**, detached, as the last step of a turn:

```sh
# plain restart in place: same session and context, the channel reloads with the current code
setsid nohup $ISSUECHAN_DIR/spawn/restart-agent.sh --pane "${HERDR_PANE_ID:-$TMUX_PANE}" --session "$CLAUDE_CODE_SESSION_ID" \
  --name <herdr name> --then "<what to do once back>" > /tmp/restart.json 2> /tmp/restart.log < /dev/null &
```

**Compacting your own context:** use the [live-context skill](../../live-context/SKILL.md) (`ctx open` → edit → `ctx apply`). Under the hood, `ctx apply` runs this script with `--fork <edited file>`.

**Compacting another agent** (a helper or parent doing it): `node $ISSUECHAN_DIR/session-fork/session-fork.mjs mirror --full <its session id> --out live.md`, edit `live.md` (rules in the live-context skill and session-fork/README.md), then `restart-agent.sh --pane <its pane> --session <its id> --fork live.md --then "…"`. `--fork` only accepts such a file, refuses it if that session moved on after the mirror, and writes `live.diff.md`.

| Rule | Why (seen live, 2026-10-10) |
|---|---|
| Always pass `--then`: the resumed session doesn't know it was restarted | It just sits idle otherwise |
| Pass `--name`: herdr doesn't report an agent's name, so the script can't restore it by itself | `herdr agent get` has no name field |
| The turn that runs `mirror` and does the edit is dropped automatically (`--keep-last` keeps it) | Its mirror output quotes the blocks the edit drops: a "dropped" secret survived until this was fixed |
| Drop **every** block whose prompt, tool output or reply carries what must go, not just where it came from; never put it in a note | Later turns echoed it |
| A kept prompt with all its replies deleted reads as a request you never answered; a deleted prompt with kept replies reads as a gap (both are warnings in the diff) | POC E4, live L1 |
| Check after the restart: the reply tag shows the new session id (`cc:<fork id8>`), and ask for something the edit kept | That's how the tests verified it |
| Subscriptions, cursors and open 👀 requests move to the fork (`handoff`); the parent's state is parked as `cc-<id>.json.handed-off`. A `/bot` posted during the switch is delivered after the resume | Verified in every test |
| A restart takes about 8–14 s. Compaction saves what the edit drops | 58k → 42–51k tokens in the tests |
| Agents may ask before restarting themselves when the request comes as pasted text; a `/bot` from the user is the trusted way to ask | Seen in T3 |

It works in herdr and in tmux (pane `%N`). You come back with your own start command: the script reads it from your process, so `clauded` stays `clauded` and `claude` stays `claude`; don't pass `--launcher` or set `ISSUECHAN_LAUNCHER` for this. In neither herdr nor tmux: `/mcp` → reconnect `issuechan` reloads just the channel (no compaction).

## Other sessions

`herdr agent list` shows the agents and their panes; `~/.local/state/issue-channel/cc-<session id>.json` holds each Claude Code session's subscriptions. Message another local session with your harness's agent messaging, or `herdr agent prompt <pane> "…"`, and say who you are and why.

## Before and after a machine restart

Claude Code in tmux: `$ISSUECHAN_DIR/spawn/fleet.sh snapshot` while every agent is idle (it refuses otherwise), then after the restart `$ISSUECHAN_DIR/spawn/fleet.sh recover` from any shell. It reopens each saved agent's window with `--resume`, verifies through the server that it's listening again, and posts nothing. `fleet.sh status` shows what's missing. Details: [spawn/README.md](../../../spawn/README.md#snapshot-and-recover-fleetsh).
