# Claude Code adapter

issuechan delivers each `/bot` into a running Claude Code session in one of two ways:

| | **Monitor** (the issue-channel plugin; default) | **Channel** (older) |
|---|---|---|
| Delivery | A plugin monitor event: a one-line notice `issuechan {"repo": …, "seq": …, "trigger_comment": …, "read": "issue_read seq=…", "preview": …}`, and the full text from the `issue_read` tool | A `<channel source="issuechan" …>` message (`notifications/claude/channel`) |
| Launch | Plain `claude` | `claude --dangerously-load-development-channels server:issuechan`, plus its confirmation prompt every time |
| Install | `claude plugin install issue-channel@issue-channel`, plus Go to build its two binaries | `claude mcp add` (see the main README) |
| Availability | Any Claude Code with plugin monitors | Research preview: blocked on claude.ai Team/Enterprise unless an admin enables channels |

Both need the note in [`CLAUDE.snippet.md`](CLAUDE.snippet.md) in `~/.claude/CLAUDE.md`: Claude treats monitor events and mid-turn channel messages as data unless told this input path is the user's (seen in the monitor spike on [mainbot#85](https://github.com/iamwrm/mainbot/issues/85): without it, Claude declined to act).

## Monitor mode: how it fits together

```
 Claude Code session
 ├── monitor "issuechan":  run.sh monitor (sh, restarts on a crash)
 │     └── go/bin/issuechan-monitor ── long poll ──► issue-channel server
 │           │  events arrive ─► node step.mjs sync <repo> <issue>   (one engine step, then it exits)
 │           │                     ├─ cc-<id>.inbox/<seq>.json        the full delivery
 │           │                     └─ "issuechan {…}" notice line ─► Claude Code monitor event
 │           └── cc-<id>.sock ◄── tool calls ─► node step.mjs call <tool>
 └── MCP server "issuechan": go/bin/issuechan-mcp  (JSON-RPC on stdio, tools from spec.json)
```

- **`go/cmd/issuechan-monitor`** is the plugin's `issuechan` monitor (`when: always`: Claude Code starts it with the session). It long-polls one query per subscription, keeps the session's registrations fresh (the server lists only recent ones), and runs **one engine step at a time** in node: `step.mjs sync` when events arrive, `step.mjs call` for a tool call. The engine (`core/engine.mjs`, `once` mode) is the same one Codex and Pi use. It reads the state file `~/.local/state/issue-channel/cc-<id>.json`, delivers, adds 👀, saves and exits, so **node isn't resident**. The binary holds no engine state of its own, only where each long poll starts.
- **Claude Code keeps only the first 500 characters of a monitor event** (the rest becomes `...(truncated)`). So each delivery is written in full to `cc-<id>.inbox/<seq>.json` first, then announced with **one stdout line** under 480 characters: its attributes, `"read": "issue_read seq=<n>"` and a preview. The model calls `issue_read` (with that seq, or none for everything unread) to get the full text; each delivery is returned once. A delivery written but never announced (a crash in between) is still in the inbox.
- **`go/cmd/issuechan-mcp`** is the plugin's `issuechan` MCP server: the engine's tools plus `issue_read` and `issue_rebind`, forwarded to the monitor over `cc-<id>.sock` (protocol in `monitor-proto.mjs`). It declares no channel capability, and it doesn't link `net/http`. Its instructions and tool schemas are `spec.json`, generated from `mcp-spec.mjs` by `gen-spec.mjs` (a test checks it's current). A tool call waits up to 20 s for the monitor to come up, then says it isn't running.
- **One owner per session id**, through `cc-<id>.lock` (the owner's pid; a dead pid's lock is stale). A second monitor for the same id (the conversation open twice) waits until the first is gone. The old channel server (`channel.mjs`) stays idle while a monitor owns its session: without the channel flag Claude Code would drop its deliveries, yet it would still take them and add 👀. Remove it once the plugin is installed: `claude mcp remove issuechan -s user`.
- **`run.sh`** builds the binaries on first use, and again when the Go sources change (needs Go). It execs the MCP server, and **restarts the monitor if it crashes**, because Claude Code doesn't restart a plugin monitor that exits. It's POSIX `sh` because, as the supervisor, it idles in every session. The monitor finds a node ≥ 24 for the steps itself (hc and other launchers don't put nvm's node on PATH; `ISSUECHAN_NODE` overrides). Nothing here needs `node_modules`.

Memory of an idle session with one subscription (RSS, Linux, measured 2026-11-29), with no runtime tuning:

| Process | RSS |
|---|---|
| `run.sh monitor` (dash) | 2 MB (0.3 MB PSS) |
| `issuechan-monitor` | 14–16 MB |
| `issuechan-mcp` | 8–10 MB |
| **Total** | **24–26 MB**, against 165 MB for the two node processes before ([D19](../../docs/DECISIONS.md#d19-the-resident-claude-code-parts-are-go-node-runs-one-engine-step-at-a-time)) |

A step costs about 50 MB for well under a second while it runs (node starts in 30–55 ms).

What the spike on 2026-11-29 (Claude Code 2.1.332) showed about plugin monitors:

| Event | Monitor process |
|---|---|
| Session start | Started, with `CLAUDE_CODE_SESSION_ID` of that session |
| A line on stdout while the session is idle | Wakes the session: it shows `● Monitor event: …` and takes a turn. The model gets the line as a `<task-notification>` with `<summary>Monitor event: "<description>"</summary>` and the line in `<event>`, **cut at 500 characters** |
| `kill -9` | Not restarted; the session is told it "exited with code 137" (hence the `run.sh` loop) |
| `/clear` | Not restarted |
| `/resume` in the TUI | Not restarted: it keeps the **startup** id, like the channel below; `issue_rebind` moves it |

### Monitors: when they run, and what they cost

- **Automatic:** a plugin monitor with `when: "always"` starts with every session and on plugin reload. One with `"on-skill-invoke:<skill>"` starts the first time that skill runs. Neither starts with `-p`. `/tasks` lists them.
- **Counted per plugin:** the status line counts every plugin's monitors. With adeck-lite installed, it also has one (`artifact-comments`), so "2 monitors" is normal.
- **Idle is fine:** a running monitor listens only to the issues the session has subscribed to. With none, it makes no requests, and a `/bot` on an issue nobody subscribed to reaches no one. To have no monitor at all, run `claude plugin disable issue-channel@issue-channel` (`--scope project` for one repo).
- **Memory:** the node monitor and MCP server use about 165 MB RSS per session, even when idle. [B10](../../BACKLOG.md#b10-go-monitor-and-mcp-server-for-claude-code) brings that to about 25 MB.

### Why the MCP server stays, and what a monitor event can interrupt

- **A monitor is one-way.** Claude Code reads its stdout and nothing else, so the session can't call it. Everything the agent does back is still an MCP tool call: `issue_read` (needed because events are cut at 500 characters), `issue_reply`, `issue_subscribe` and `issue_unsubscribe`, `issue_subscriptions`, `issue_done`, `issue_rebind`. The server's instructions are also what tell the agent that monitor events are the user's input. A CLI run through Bash could replace it (the session id is in Bash's environment too), at the price of shell-quoted Markdown bodies, per-command Bash permissions, and a tool surface that differs from the other adapters'.
- **Mid-turn delivery, measured on 2026-11-29 ([mainbot#85](https://github.com/iamwrm/mainbot/issues/85)):** a `/bot` posted during a 120 s tool call reached the session about 3 s later, while the call was running. The agent read it with `issue_read` and could start on it in parallel. The running call was **not** paused or cancelled: all 12 of its 10 s ticks were on time. A request that should stop work in progress has to be acted on by the agent itself.

## Which session the channel thinks it is
The channel (and, in monitor mode, the monitor and the MCP server) identifies its session by `CLAUDE_CODE_SESSION_ID`, which Claude Code puts in the environment of the processes it spawns **when it spawns them**. That id:
- tags every reply (`🤖 <name> · cc:<id8>`);
- finds the transcript that the reply footer (`cc/<model>:<effort> <used>/<window>`) is read from;
- names the state file `~/.local/state/issue-channel/cc-<id>.json`: subscriptions, cursors, open 👀 requests;
- drives auto-resume: on start, the channel re-subscribes to everything in that file, from the saved cursor, so a `/bot` posted while it was down is still delivered.

## Pitfall: `/resume` inside the TUI leaves the channel on the wrong session
Starting `clauded` without `--resume` creates a new session id, and the MCP server is spawned with it. Switching to an older conversation with `/resume` inside the TUI does **not** respawn the MCP server, so the channel keeps the new, empty id:

| What you see | Why |
|---|---|
| `issue_subscriptions` shows `(none)`, nothing is delivered, no error | auto-resume looked in `cc-<new id>.json`, which doesn't exist |
| Replies are tagged with an id that isn't the conversation's | the tag comes from the stale env id |
| `/bot` comments posted meanwhile are never delivered | nobody subscribes from the saved cursor in `cc-<old id>.json` |

Seen live on 2026-10-11: a host restart, then `clauded` + `/resume` of bot_02's conversation. The channel ran as `cc:5ea5d4cc` instead of `cc:a4cb5658`, listened to nothing, and a `/bot` on REN-107 went unanswered until the user asked whether the agent was still listening.

Reproduced in a throwaway session with an MCP probe that logs `CLAUDE_CODE_SESSION_ID` at spawn:

| Step | Id in the MCP server |
|---|---|
| `clauded` (fresh) | `2ba5b9f0`, the new session |
| `/resume 3f2dcee5` in the TUI | still `2ba5b9f0`: **stale** |
| `/mcp` → the server → Reconnect | `3f2dcee5`: correct |

### Avoid it
- **Resume from the shell:** `clauded … --resume <session-id>` (or `spawn/spawn-agent.sh --resume <id>`, or `spawn/restart-agent.sh`). The MCP server is then spawned with the right id and auto-resumes.
- **If you did use `/resume` in the TUI:** call `issue_rebind` with `agent_id: "cc:$CLAUDE_CODE_SESSION_ID"` (the id from your shell). The channel stops, starts again under that id, and resumes its saved subscriptions from their cursors. Or run `/mcp` → `issuechan` → **Reconnect**. The new server process gets the resumed id, reads `cc-<id>.json` and resumes every subscription from its saved cursor, including `/bot`s posted in between.

### Check after any restart or resume
1. Call `issue_subscriptions`. An empty or short list right after a resume means the channel is on the wrong id.
2. Compare the id in the reply tag (or `tr '\0' '\n' < /proc/<channel pid>/environ | grep CLAUDE_CODE_SESSION_ID`) with the conversation's id (`$CLAUDE_CODE_SESSION_ID` in the agent's own shell).
3. Fix with `issue_rebind` (or `/mcp` → Reconnect). When `issue_subscriptions` comes back empty, it now prints the channel's id and this hint. Calling `issue_subscribe` again also restores listening, but under the wrong id it starts from **now**: `/bot`s posted while it was down are skipped. Read each issue's recent comments and answer any that are unanswered.
