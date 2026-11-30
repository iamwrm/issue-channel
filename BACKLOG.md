# issue-channel backlog

Open work, with stable ids that issues link to ([D14](docs/DECISIONS.md#d14-the-repo-is-the-source-of-truth-issues-are-disposable-working-surfaces)). Mark an item **done** with a date instead of deleting it right away.

| Id | Item | Status |
|---|---|---|
| B1 | [Subscriptions lost after `/resume` inside the TUI](#b1-subscriptions-lost-after-resume-inside-the-tui) | Done 2026-10-11 (agent-side fix) |
| B2 | [`ctx report` right after the switch](#b2-ctx-report-right-after-the-switch) | Done 2026-10-11 |
| B3 | [Stronger self-compaction](#b3-stronger-self-compaction) | Done 2026-10-11 |
| B4 | [Restart and live-context for Codex and pi](#b4-restart-and-live-context-for-codex-and-pi) | Planned |
| B5 | [Agent spawning beyond restart and compaction](#b5-agent-spawning-beyond-restart-and-compaction) | Not specified |
| B6 | [Rebuild the server image from `main`](#b6-rebuild-the-server-image-from-main) | Done 2026-10-11 |
| B7 | [Codex support via app-server bridge](#b7-codex-support-via-app-server-bridge-turnstart--turnsteer) | Design |
| B8 | [Codex GUI live test](#b8-codex-gui-live-test-managed-daemon-done) | Done 2026-10-11 |
| B9 | [Hardening](#b9-hardening) | Open |
| B10 | [Go monitor and MCP server for Claude Code](#b10-go-monitor-and-mcp-server-for-claude-code) | Done 2026-11-30 ([#32](https://github.com/iamwrm/issue-channel/pull/32), [#36](https://github.com/iamwrm/issue-channel/pull/36), [#37](https://github.com/iamwrm/issue-channel/pull/37)) |
| B11 | [Prebuilt binaries for the Claude Code plugin](#b11-prebuilt-binaries-for-the-claude-code-plugin) | Open |
| B12 | [`fleet.sh: usage and missing snapshot` fails](#b12-fleetsh-usage-and-missing-snapshot-fails) | Open |
| B13 | [Flaky `launch.sh` wrapper-detection test](#b13-flaky-launchsh-wrapper-detection-test) | Open |
| B14 | [WAF rate-limiting rule for the Worker](#b14-waf-rate-limiting-rule-for-the-worker) | Open: needs a Cloudflare API token |
| B15 | [More flood hardening for the Worker](#b15-more-flood-hardening-for-the-worker) | Proposed, not chosen |
| B16 | [`issue_rebind` as one acknowledged handoff](#b16-issue_rebind-as-one-acknowledged-handoff) | Deferred (rare path) |

## B1. Subscriptions lost after `/resume` inside the TUI

**Done 2026-10-11:** new tool `issue_rebind` (`agent_id: "cc:<id>"`) switches a running channel to the agent's real session id and resumes that id's subscriptions from their saved cursors; an empty `issue_subscriptions` prints the channel's id and the hint; the skill says to rebind after any restart. Not automatic: the channel can't see a TUI `/resume` by itself.

A Claude Code session started fresh and then switched with `/resume` to an older conversation keeps the fresh session id in its issuechan channel, so the channel loads the fresh (empty) subscription state while the conversation continues under the old id. Seen three times on 2026-10-10/11 (bot_01 after a reboot, bot_02, bot_01 again). `restart-agent.sh` is not affected (it starts the process with `--resume <id>`). Details: [iamwrm/mainbot#43](https://github.com/iamwrm/mainbot/issues/43) and [`adapters/claude-code/README.md`](adapters/claude-code/README.md). Until it's fixed: after any restart, run `issue_subscriptions` and resubscribe from the old `cc-<id>.json`.

## B2. `ctx report` right after the switch

**Done 2026-10-11:** the `--then` text asks for the report after the first tool call, and the "not measured yet" message says why and what to do.

The new session's first request is only written to its log when it finishes, so `ctx report` run as the very first command after the switch says "not measured yet"; a second run a moment later works. Change the message to "run it again in a moment", and have the `--then` text ask for the report after one tool call.

## B3. Stronger self-compaction

**Done 2026-10-11:** the live-context skill now says finished tasks are the big win (drop their exploration whole, keep request + final reply + one note). Realistic test: 53,933 → 40,247 tokens (−25%, close to the ~40k fixed floor), all facts recalled ([RESULTS.md](session-fork/RESULTS.md#ctx-runs)).

The compactions so far kept every request and reply and only trimmed tool output (−45%, then −7%; dropping 190 reasoning blocks saved almost nothing). Larger savings need finished exploratory turns dropped whole, with one `[[NOTE]]` per finished task (results, PRs, commits). Add that as guidance to the live-context skill, with a realistic test.

## B4. Restart and live-context for Codex and pi

`spawn/restart-agent.sh` (restart in place, optionally into a CLM-compacted fork) and the `live-context` skill (`ctx`) support Claude Code only. Add **Codex** and **pi**: per harness, how to exit and resume a session in a pane, where its session log lives (for compaction a session-fork equivalent is needed), its startup dialogs, and how to find its issuechan process. Requested on Linear REN-108.

## B5. Agent spawning beyond restart and compaction

Open topic from Linear REN-108; not specified yet.

## B6. Rebuild the server image from `main`

**Done 2026-10-11:** built from `78795be` and restarted; `/app/server.mjs` now matches `main` (it lacked only #7's is-main check). Health checks pass locally and publicly.

Not needed for any change so far; optional so the running image matches `main`.


## B7. Codex support via app-server bridge (turn/start + turn/steer)

Follow-up to [`DESIGN.md`](DESIGN.md). Add Codex support to issue-channel through a **Codex app-server bridge**. Claude Code support uses a channel ([`DESIGN.md`](DESIGN.md)). Codex has no channel equivalent, and its background hooks can't wake an idle session ("Finishing a background hook doesn't start a new turn").

### Design

```
 GitHub ─► issue-channel server (Worker + SQLite, key)
                     │ long-poll /bot
                     ▼
            issuechan-codex bridge ───┐  JSON-RPC client #2
                                      ▼
   codex app-server --listen unix://   ◄─── codex --remote unix://   (user's TUI, client #1)
          thread thr_X
   bridge: thread/resume thr_X (subscribe) → track turn/started, turn/completed, thread/status/changed
     /bot arrives:
       idle    → turn/start  {threadId, input}
       active  → turn/steer  {threadId, input, expectedTurnId}
       steer fails ("no active turn") → retry as turn/start
```

- `turn/steer` appends **user input** to the in-flight turn, so the mid-turn trust problem seen with Claude channels probably doesn't apply.
- Bind a session by registering the thread id with the bridge when the agent creates or subscribes to the issue.

### Validate first
- [ ] Two clients on one thread: does the `--remote` TUI render turns started or steered by the bridge?
- [ ] Busy/idle/burst/long-idle matrix, as in the Claude validation in [`DESIGN.md`](DESIGN.md#validation-2026-10-08-claude-code-21284-via-claude-tmux) (tmux).
- [ ] `unix://` socket transport (WebSocket is "experimental and unsupported").

### Fallback
A Codex hook-based provider: a Stop hook that long-polls the issue-channel server for idle waits, plus an async `PostToolUse` hook for mid-turn steering. This is weaker. Idle waiting is bounded by the hook timeout, and the hooks need `/hooks` trust or `--dangerously-bypass-hook-trust`.

Refs: https://learn.chatgpt.com/docs/app-server · https://learn.chatgpt.com/docs/hooks

## B8. Codex GUI live test (managed daemon): done

**Status: done** (marked done by the user on Linear REN-107, 2026-10-11). The table below is kept as the checklist for re-testing.

The Codex adapter supports the managed app-server daemon that the Codex GUI and ChatGPT Remote attach to (#31, setup in [`adapters/codex/README.md`](adapters/codex/README.md#with-the-codex-gui-managed-daemon)). It has been checked live against a real `codex app-server`, but not with the GUI itself (#22, item 3).

| Step | What | Pass if |
|---|---|---|
| 1 | Merge #31, or check out `codex-managed-daemon` (the config points at the main checkout) | — |
| 2 | Add the `[mcp_servers.issuechan]` block from the README to `~/.codex/config.toml`, then `codex app-server daemon restart` | The daemon is up again (`codex app-server daemon version`) |
| 3 | Attach the GUI to this box (Remote SSH), open a thread, ask the agent to `issue_subscribe` | Listening reply tagged `codex:<id8>` |
| 4 | Post a `/bot` while the agent is idle | The GUI shows it live as a user message and the agent replies |
| 5 | Post a `/bot` while the agent is busy (e.g. running `sleep 25`) | Steered into the running turn and shown live, as in the TUI test (#29) |
| 6 | Optional: trigger an approval in the GUI | Your click decides it; issuechan no longer declines it first |
| 7 | Optional: `codex app-server daemon restart`, reopen the thread, post a `/bot` | Delivered without asking the agent to subscribe again |


## B9. Hardening

- Live-test `/bot <name>` targeting between two concurrent sessions.

## B10. Go monitor and MCP server for Claude Code

The plugin's monitor and MCP server ([D18](docs/DECISIONS.md#d18-claude-code-gets-issuechan-through-a-plugin-monitor-not-the-development-channel)) are two resident node processes, about **165 MB RSS per session** even with nothing subscribed. Measured on 2026-11-29: `monitor.mjs` 92 MB, `mcp.mjs` 70 MB, `run.sh` 3 MB. An idle node alone is about 43 MB, whatever the V8 flags. [#32](https://github.com/iamwrm/issue-channel/pull/32) replaces both with Go binaries that run the JS engine one step at a time: **24–26 MB** idle with no runtime tuning, which is under the 30 MB target set on [mainbot#85](https://github.com/iamwrm/mainbot/issues/85). Its D19 records the choice and the measurements.

**Done 2026-11-30:** #32 merged. A review by a second model ([D21](docs/DECISIONS.md#d21-keep-the-claude-code-plugins-process-shape-simplify-only-the-glue)) led to the glue cleanups in [#36](https://github.com/iamwrm/issue-channel/pull/36) (idle 21.7 MiB, no CPU), and [#37](https://github.com/iamwrm/issue-channel/pull/37) made the listener state unambiguous ([D22](docs/DECISIONS.md#d22-the-listener-state-is-reported-in-words-by-whoever-polls)).

## B11. Prebuilt binaries for the Claude Code plugin

After B10, the plugin builds its binaries with Go on first use, so a machine without Go can't run it. Build `issuechan-monitor` and `issuechan-mcp` for linux-amd64, linux-arm64 and darwin-arm64 in CI, attach them to a release, and have `run.sh` download the matching pair (checksummed) when there's no Go.

## B12. `fleet.sh: usage and missing snapshot` fails

`node --test spawn/fleet.test.mjs`: the test expects exit code 2 and gets 1, on `main` as of 2026-11-29 (seen on this machine, where tmux isn't installed, so the other fleet test is skipped). Not caused by recent changes: it fails the same way before #31.

## B13. Flaky `launch.sh` wrapper-detection test

`launch.sh: a wrapper that runs claude as a child is repeated as typed` times out finding the fake agent's process under load: it passed 1 run in 3 on `main` on 2026-11-29. The retry loop in `detect()` (25 × 200 ms) is probably too short when the machine is busy.

## B14. WAF rate-limiting rule for the Worker

`deploy/issue-channel.sh ratelimit` ([#34](https://github.com/iamwrm/issue-channel/pull/34)) adds a per-IP rule for `/api/*` and `/webhook/*` (100 requests per 10 s, then a 10 s block) that blocks before the Worker is billed. It hasn't been run yet: the `wrangler login` OAuth token has only `zone (read)`, so it needs a `CLOUDFLARE_API_TOKEN` with **Zone > Zone WAF > Edit** and **Zone > Zone > Read** for `ren15.com`. The expression (path `wildcard` only, to stay within the free plan's limits) hasn't been checked against Cloudflare: run it once, then confirm a burst gets 429.

## B15. More flood hardening for the Worker

Proposed on [mainbot#85](https://github.com/iamwrm/mainbot/issues/85) together with the gate ([D20](docs/DECISIONS.md#d20-the-worker-gates-requests-before-the-durable-object)) and B14, but not chosen yet:
- **Webhooks only from GitHub's and Linear's IPs:** a WAF custom rule using GitHub's `hooks` ranges (`api.github.com/meta`) and Linear's sender IPs, refreshed by `deploy`. Blocked requests aren't billed.
- **`/api/*` behind Cloudflare Access** (a service token or mTLS) in addition to the bearer key.
- **Billing:** a usage notification. On the free plan the failure mode is an outage after 100k requests a day; on Workers Paid it's a bill.
- **Catch-up after an outage:** GitHub doesn't retry a failed delivery, so a `/bot` posted while the Worker was down is lost. On reconnect, the engine could list subscribed issues' comments since the cursor through the GitHub API. (Not checked whether it already does.)

## B16. `issue_rebind` as one acknowledged handoff

Today the monitor checks the target id's lock, drops it, answers, sleeps 50 ms and takes it again (`go/cmd/issuechan-monitor/owner.go`, `rebind`); the MCP server then switches its id and polls until the new socket answers. Better: reserve the target's lock **and** listener before releasing the old owner, serialize the switch against engine steps, and answer on the connection already accepted, with the new subscription list; the MCP server switches only on success. About 10–25 lines, medium risk; idle use unchanged. Deferred on [mainbot#85](https://github.com/iamwrm/mainbot/issues/85) (2026-11-30) because rebind is rare. Needs tests for competing owners and a failed target setup.
