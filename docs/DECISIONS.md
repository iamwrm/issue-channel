# Decisions

The durable decisions behind issue-channel's agent tooling. One entry per decision, newest last. When a decision is replaced, the old entry stays and is marked **Superseded by Dn**. Issues (GitHub, Linear) link here; they don't hold decisions themselves (D14).

Dates are HKT.

## D1. A Linear issue the agent listens to goes In Progress
2026-10-10 · [#4](https://github.com/iamwrm/issue-channel/pull/4)

When the agent creates or subscribes to a Linear issue at the user's request, it sets the issue to **In Progress** (`linear.mjs create … --state in-progress`, or after subscribing unless already started or closed). Both "In Progress" and "In Review" have type `started` in team REN; the first by the team's order wins.

## D2. Comment edits never wake the agent
2026-10-10

Edits to issue comments (GitHub or Linear) are buffered and delivered with the next `/bot` as a diff against what the agent saw. Only a newly created `/bot` comment wakes the agent, even if an edit adds `/bot`.

## D3. One script restarts an agent in place, optionally into a compacted fork
2026-10-10 · [#5](https://github.com/iamwrm/issue-channel/pull/5)

`spawn/restart-agent.sh` restarts in the **same pane**. With `--fork <file>` it resumes an edited fork that takes over the subscriptions, cursors and open requests. A self-restart runs detached so the agent's turn can end; `--then` tells the resumed agent what to do next. A `/bot` from the user is the trusted way to ask an agent to restart itself.

## D4. The turn that does the edit is never part of the fork
2026-10-10 · [#5](https://github.com/iamwrm/issue-channel/pull/5)

That turn quotes what it drops; in testing, a dropped secret leaked through it. `--keep-last` opts out.

## D5. CLM-compact is a real edit of the full context
2026-10-10 · [#8](https://github.com/iamwrm/issue-channel/pull/8)

The agent edits its whole context block by block (keep, trim, drop, add notes). Replacing everything with one handoff note is allowed only as an explicit choice and is reported as "summary only". Before this, both of bot_01's self-restarts had replaced every turn with one note.

## D6. The edit happens in the old session, before the switch
2026-10-10 · [#8](https://github.com/iamwrm/issue-channel/pull/8)

The old session still has its full context (including its reasoning) when it decides what to keep. The fork is built from the edited file and resumed in the same pane.

## D7. Reasoning blocks are keep-or-delete placeholders
2026-10-10 · [#8](https://github.com/iamwrm/issue-channel/pull/8)

The mirror never shows reasoning text. A rewritten reasoning text is accepted by the API and ignored (the signature is the real content), so editing it would only mislead. See [`session-fork/RESULTS.md`](../session-fork/RESULTS.md).

## D8. Self-compaction goes through the neutral `live-context` skill
2026-10-10 · [#9](https://github.com/iamwrm/issue-channel/pull/9)

An agent compacts **itself** with `ctx open → edit → ctx apply`, which presents the context as an ordinary file to tidy. It never runs `session-fork mirror --full` on its own session: that tripped the model's `[reasoning_extraction]` safeguard 3 times out of 3. `mirror --full` remains for compacting **another** agent. See [DESIGN.md](../DESIGN.md#self-compaction-and-model-safeguards).

## D9. Context sizes are reported from API usage only
2026-10-11 · [#14](https://github.com/iamwrm/issue-channel/pull/14)

`ctx report` compares the API usage (input + cache read + cache write) of the old session's last request with the new session's first request. The chars/4 estimate in the restart log is labelled as an estimate and is never reported as the result (it once said −16% where the API said −45%).

## D10. Tests use realistic work
2026-10-10

Agent tooling is tested with realistic tasks (log triage, design-doc comparison, debugging, ops checks), never secret-word or hide-and-reveal games, which can look malicious. Small POC runs with throwaway `clauded` sessions come before a proposed design.

## D11. One restart per pane; one pending switch per session
2026-10-11 · [#14](https://github.com/iamwrm/issue-channel/pull/14)

`restart-agent.sh` holds a per-pane lock. A second `ctx apply` in the same turn replaces the first; an edit that leaves nothing is refused.

## D12. The issuechan state moves only after the old session has exited
2026-10-11 · [#11](https://github.com/iamwrm/issue-channel/pull/11)

`/exit` is retried after Escape (a dialog left open swallowed it once), and the subscriptions are handed to the fork only after the exit is confirmed, so a failed exit no longer leaves the running session listening to nothing.

## D13. PRs in this repo are one commit, merged by rebase
2026-10-10

Squash to one commit when asked; `gh pr merge --rebase`.

## D14. The repo is the source of truth; issues are disposable working surfaces
2026-10-11

Decisions go here, results next to the code they test ([`session-fork/RESULTS.md`](../session-fork/RESULTS.md)), open work in [`BACKLOG.md`](../BACKLOG.md), how-tos in the READMEs. An issue holds links, the request being worked on and short-lived discussion, so it can be consolidated or wiped at any time. Consolidating an issue starts by moving anything durable into the repo through a PR ([`skills/issue-channel/reference/consolidate.md`](../skills/issue-channel/reference/consolidate.md)).

## D15. Every reply shows model, thinking level and context use, below the collapsed text
2026-10-23

A footer line `cc/claude-opus-5-5:medium 18%/1M` (`<agent>/<model>:<thinking> <context used>/<window>`) sits below the collapsed **Full reply**, so context pressure is visible on every reply without expanding it, and helps decide when to consolidate, compact or reload. Plain text, no emoji. Chosen over a footer inside the toggle (hidden until expanded) and stats in the toggle label (crowded, percentage only). Adapters supply the numbers and unknown parts are dropped; Claude Code's window is inferred from the model id (Claude 5 = 1M), with `ISSUECHAN_CONTEXT_WINDOW` as the override. [#25](https://github.com/iamwrm/issue-channel/pull/25); discussed on [mainbot#66](https://github.com/iamwrm/mainbot/issues/66).

## D16. A consolidate request clears the whole procedure, including the merge
2026-10-23

Consolidation is low-risk: it moves docs, backs up first, and the backup restores anything deleted. So "consolidate" is the clearance to commit, merge the consolidation PR (`--rebase`), rewrite the description and delete the comments without stopping to ask. It covers only that PR; every other merge still needs an explicit "merge" ([D13](#d13-prs-in-this-repo-are-one-commit-merged-by-rebase)). Asked on [mainbot#66](https://github.com/iamwrm/mainbot/issues/66).

## D17. The server is a Cloudflare Worker with one Durable Object
2026-11-28

The VPS that ran the server container and its tunnel is gone, so the server moved to Cloudflare: a Worker in front of one SQLite-backed Durable Object ("hub") that holds the event log, the subscriptions and the waiting long polls. One instance serves every client, so the in-memory wake-up of the Node server carries over unchanged, and the HTTP API stays the same: clients only need the new `ISSUECHAN_URL` (written into `.env` by `deploy`). The core (`server/app.mjs`) uses Web `Request`/`Response` and Web Crypto, so the Worker and the Node server (local development, tests) run the same code; `deploy/issue-channel.sh test-worker` runs the server tests under `wrangler dev`.

Removed with it: peers and the outbox (they existed because every box ran its own server; all boxes now share one), Docker and the tunnel scripts, and the `regex` filter (a Durable Object's SQLite can't register functions; the core never used it). Event `seq` starts at 10 000 001 in the Worker, above any cursor a client saved against the old database, so a stale cursor can't hide new events. Kept: GitHub and Linear webhooks, long polls up to 90 s (chosen over WebSocket hibernation to keep the clients unchanged; the cost is Durable Object duration while a poll is open, within the included amounts).

## D18. Claude Code gets issuechan through a plugin monitor, not the development channel
2026-11-29

Custom channels are a research preview: `--dangerously-load-development-channels server:issuechan` and its confirmation prompt on every launch, blocked on claude.ai Team/Enterprise unless an admin enables channels, and a protocol that may change. A plugin monitor (`monitors` in the issue-channel plugin, `when: always`) needs none of that: Claude Code starts it with the session, and each stdout line wakes the session as a monitor event. So the plugin's monitor (`adapters/claude-code/monitor.mjs`) owns the engine and the MCP server (`mcp.mjs`) only forwards the tools to it over a socket. Found while building it, on Claude Code 2.1.332: **events are cut at 500 characters**, so an event is a notice and the full delivery comes from the new `issue_read` tool (written to an inbox file first, so a crash loses nothing). **A monitor that exits is not restarted**, so `run.sh` supervises it. Monitors keep the startup session id across a TUI `/resume`, like the channel, so `issue_rebind` stays. And Claude treats monitor output as data unless told otherwise, so the `CLAUDE.md` note and the MCP instructions name the monitor as the user's input path. Chosen over the agent arming the Monitor tool itself (30-minute deadline, a turn to re-arm each time). The channel entry stays for setups without the plugin, and idles while a monitor owns its session. Planned and tested on [mainbot#85](https://github.com/iamwrm/mainbot/issues/85).

## D19. The resident Claude Code parts are Go; node runs one engine step at a time
2026-11-29

With [D18](#d18-claude-code-gets-issuechan-through-a-plugin-monitor-not-the-development-channel), every Claude Code session kept two node processes resident, the monitor and the MCP server, at about 165 MB RSS, even with nothing subscribed. An idle node is about 43 MB on its own, whatever the V8 flags, so the resident parts became two small Go binaries (`adapters/claude-code/go`): `issuechan-monitor` long-polls and keeps the registrations fresh, `issuechan-mcp` serves the tools. The engine stays in JavaScript, shared with Codex and Pi: in `once` mode, `step.mjs` loads the state file, does one sync or one tool call, saves and exits (about 50 ms to start). Measured idle total: 24–26 MB RSS. Kept simple on purpose, with no runtime tuning tied to one machine: disabling transparent huge pages with a re-exec, HTTP/1.1 only, forced GCs and `GOMAXPROCS=1` together saved about 7 MB more, and were dropped. What did stay: the MCP server is its own binary so it doesn't link `net/http`, and the supervisor is a POSIX `sh` loop (0.3 MB PSS) rather than a second Go process. The node monitor and MCP server were removed, so the plugin needs Go to build, and needs no `node_modules`. Asked on [mainbot#85](https://github.com/iamwrm/mainbot/issues/85).

## D20. The Worker gates requests before the Durable Object
2026-11-29

(D19 is taken by the Go monitor in [#32](https://github.com/iamwrm/issue-channel/pull/32).) The Worker used to forward every request to the one Durable Object "hub", including unsigned webhooks, wrong API keys and random paths. The DO read up to 5 MB and computed the HMAC before rejecting a webhook, so a moderate flood of junk, needing no secret, could saturate the single object that holds the event log and every long poll. Now `server/gate.mjs` runs in the stateless Worker, which scales out across the edge. It answers `/healthz` itself and refuses unknown routes (404), webhooks over 1 MB (413, also counted on the stream), bad GitHub or Linear signatures (401), and `/api/*` without the key (401). Only valid requests reach the DO, which still checks everything again, so the Node server needs no gate. Checked in production after the deploy: a correctly signed 1.5 MB webhook got 413, and a real GitHub ping got 201. Chosen first among the options on [mainbot#85](https://github.com/iamwrm/mainbot/issues/85), because it needs no credentials beyond `wrangler login` and costs nothing. A WAF rate limit is [B14](../BACKLOG.md#b14-waf-rate-limiting-rule-for-the-worker); the other options are [B15](../BACKLOG.md#b15-more-flood-hardening-for-the-worker). [#34](https://github.com/iamwrm/issue-channel/pull/34).

## D21. Keep the Claude Code plugin's process shape; simplify only the glue
2026-11-30

Asked whether the plugin ([D19](#d19-the-resident-claude-code-parts-are-go-node-runs-one-engine-step-at-a-time)) could be simpler without losing features or its low idle RAM and CPU, a second model (pi, gpt-6.2-astra:high) reviewed it read-only. Its answer: keep the processes, because Claude Code gives the monitor stdout for notices and the MCP server stdio for tools, and those are different jobs. Rejected: a resident JS monitor (gives back D19's memory saving), starting JS on every empty poll (idle CPU), porting the engine to Go (it would split from Codex and Pi), a Go supervisor instead of `run.sh` (another resident process), and a single binary for both parts (still launches twice, and the MCP side would link `net/http`). Done instead in [#36](https://github.com/iamwrm/issue-channel/pull/36): the MCP server passes tool results through, a step has one result format, and there is one keys helper. Two fixes were also made: `issue_read` removes a delivery only after its reply is sent, and the monitor test waits for a status answer. Idle use was 21.7 MiB and 0 CPU ticks over 20 s, before and after. Making rebind one handoff is deferred as [B16](../BACKLOG.md#b16-issue_rebind-as-one-acknowledged-handoff). Asked on [mainbot#85](https://github.com/iamwrm/mainbot/issues/85).

## D22. The listener state is reported in words, by whoever polls
2026-11-30

`connected=false` in `issue_subscribe` read like a fault when nothing was wrong. The Go monitor set the flag only when a poll returned, and its first poll was a 50 s long poll; the subscribe result was written by the node step before the monitor had even started that poller. Now the poller's first query, and the first after a failure, doesn't wait. The monitor, which owns the poller, keeps a state per subscription and passes it to the step (`ISSUECHAN_LISTENERS`), and `issue_subscribe` waits up to 3 s for the first query. The tools show `listener=listening`, `starting`, `retrying (<error>), next try in …` or `restoring`; `getStatus().connected` stays for Pi and Codex. Asked on [mainbot#85](https://github.com/iamwrm/mainbot/issues/85); [#37](https://github.com/iamwrm/issue-channel/pull/37).
