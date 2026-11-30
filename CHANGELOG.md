# Changelog

Notable changes to issue-channel, newest first. Decisions behind them are in [`docs/DECISIONS.md`](docs/DECISIONS.md).

## 2026-11-30: the listener state in words, with no false `connected=false`

[#37](https://github.com/iamwrm/issue-channel/pull/37)

- **`listener=` replaces `connected=`** in `issue_subscribe` and `issue_subscriptions`: `listening`, `starting`, `retrying (<error>), next try in …` or `restoring`.
- **Claude Code monitor:** the poller's first query (and the first after a failure) doesn't wait, so a quiet issue reads `listening` within milliseconds instead of `false` for a whole 50-second long poll. `issue_subscribe` waits up to 3 s (`ISSUECHAN_SUBSCRIBE_WAIT_MS`) for that first query and reports its outcome; before, the result was written before the poller even started, so it always said `false`.

## 2026-11-30: smaller Claude Code plugin glue; issue_read keeps a delivery until it is sent

[#36](https://github.com/iamwrm/issue-channel/pull/36)

- **issue_read:** the monitor removes an inbox file only after its reply is written, so a reader that goes away mid-read no longer loses the delivery.
- **Simpler:** the MCP server passes tool results through unchanged; `step.mjs` adds the stale-id hint (shared with the node server, `core/lib.mjs`). An engine step has one result line instead of a separate `issuechan-step` report. `mcp-spec.mjs` is folded into `gen-spec.mjs`. Same idle use: 21.7 MiB and no CPU, before and after.

## 2026-11-29: the Claude Code plugin idles at about 25 MB instead of 165 MB

[#32](https://github.com/iamwrm/issue-channel/pull/32) · [D19](docs/DECISIONS.md#d19-the-resident-claude-code-parts-are-go-node-runs-one-engine-step-at-a-time)

- **Go binaries:** the monitor and the MCP server are now two small Go binaries, `issuechan-monitor` and `issuechan-mcp`. `run.sh` builds them on first use, and node runs the engine only for one step at a time (`step.mjs`). An idle session uses about 25 MB for issue-channel, down from 165 MB.
- **Same behaviour:** same tools, notices, `issue_read`, rebind and crash restart. The engine gains a `once` mode, and `issue_subscriptions` reports the monitor's connection state.
- **Removed:** the node `monitor.mjs` and `mcp.mjs`. The plugin no longer installs `node_modules`.
- **Upgrade:** install Go (`brew install go`, or from go.dev), then restart Claude Code.

## 2026-11-29: flood protection for the Worker

[#34](https://github.com/iamwrm/issue-channel/pull/34) · [D20](docs/DECISIONS.md#d20-the-worker-gates-requests-before-the-durable-object)

- **Gate in the Worker:** `server/gate.mjs` runs before the Durable Object. It answers `/healthz` itself and refuses unknown routes, webhooks over 1 MB or with a bad signature, and API calls without the key, so junk never queues up in the one Durable Object.
- **WAF rate limit:** `deploy/issue-channel.sh ratelimit` adds a per-IP rate-limiting rule for `/api/*` and `/webhook/*` (100 requests per 10 s by default) that blocks at the edge, before the Worker is billed. It needs a `CLOUDFLARE_API_TOKEN` with Zone WAF Edit.
- **Upgrade:** `deploy/issue-channel.sh deploy`, then optionally `CLOUDFLARE_API_TOKEN=… deploy/issue-channel.sh ratelimit`.

## 2026-11-29: Claude Code gets /bot through a plugin monitor

[D18](docs/DECISIONS.md#d18-claude-code-gets-issuechan-through-a-plugin-monitor-not-the-development-channel)

- **No development flag:** the repo is now a Claude Code plugin (`issue-channel@issue-channel`). Its `issuechan` monitor delivers each `/bot` into the session as a monitor event, so sessions start with plain `claude`: no `--dangerously-load-development-channels server:issuechan` and no confirmation prompt.
- **`issue_read`:** Claude Code cuts monitor events at 500 characters, so an event is a notice (attributes and a preview) and the new `issue_read` tool returns the full delivery.
- **Robust:** `run.sh` restarts the monitor if it crashes (Claude Code doesn't), finds node itself (no nvm on PATH needed) and installs the dependencies on first use. One monitor owns a session id at a time.
- **Launch scripts:** `spawn-agent.sh` and `restart-agent.sh` add the channel flag only when the plugin isn't enabled (`ISSUECHAN_CC_DELIVERY=monitor|channel` overrides).
- **Upgrade:**
  1. `claude plugin marketplace add iamwrm/issue-channel` and `claude plugin install issue-channel@issue-channel`.
  2. `claude mcp remove issuechan -s user`. Until you do, the old server stays idle in sessions the monitor owns.
  3. Replace the issue-channel block in `~/.claude/CLAUDE.md` with the new [`CLAUDE.snippet.md`](adapters/claude-code/CLAUDE.snippet.md).
  4. Start new sessions without the channel flag.

## 2026-11-28: the server is a Cloudflare Worker

[#28](https://github.com/iamwrm/issue-channel/pull/28) · [D17](docs/DECISIONS.md#d17-the-server-is-a-cloudflare-worker-with-one-durable-object)

- **Serverless:** the server now runs as a Cloudflare Worker with one SQLite-backed Durable Object, on a custom domain. It replaces the VPS container and its Cloudflare tunnel. Deploy with `deploy/issue-channel.sh deploy <hostname>`.
- **Same API:** clients only need the new URL. `deploy` writes `ISSUECHAN_URL` into `~/.local/share/issue-channel/.env` next to `API_KEY`, and the channel and `spawn/fleet.sh` read it from there.
- **One core, two runtimes:** `server/app.mjs` runs both in the Worker and in the Node server (`server/server.mjs`), which is kept for local development and the tests. `deploy/issue-channel.sh test-worker` runs the server tests under `wrangler dev`.
- **Removed:**
  - Peers and the outbox. They existed because every machine ran its own server; all machines now share one.
  - The Docker and tunnel deployment.
  - The `regex` filter. Use `contains` or `like` instead.
- **Upgrade:**
  1. Run `deploy/issue-channel.sh deploy <hostname>`.
  2. Run `deploy/issue-channel.sh webhook-add <owner/repo>` for each repo.
  3. Copy `.env` to every machine with agents.

  Event `seq` starts at 10 000 001, so cursors saved against an old database still see new events.
