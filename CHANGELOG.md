# Changelog

Notable changes to issue-channel, newest first. Decisions behind them are in [`docs/DECISIONS.md`](docs/DECISIONS.md).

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
