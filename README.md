# issue-channel

Talk to a running Claude Code, Codex or **Pi** session through a GitHub or Linear issue. Comment `/bot …` on an issue the session listens to. The comment, plus every new or edited comment since the last delivery, is pushed into the session, whether the agent is idle or busy. Pi receives native **steer** messages and shows a small listening marker in its TUI. Design, decisions and validation: [`DESIGN.md`](DESIGN.md). Backlog: [`BACKLOG.md`](BACKLOG.md).

```
GitHub / Linear ──signed webhook──► Cloudflare Worker ──► Durable Object "hub" (SQLite)
                                                              ▲ long-poll /api (API key)
                    Claude Code ◄── stdio ── issuechan (MCP: core/ + adapters/claude-code, spawned by Claude Code)
```

- `server/app.mjs`: the dependency-free server core (Web `Request`/`Response`, Web Crypto). It verifies `X-Hub-Signature-256` (and Linear's signature), stores **every** event (raw payload plus extracted columns, deduplicated by delivery id), and serves a key-protected long-poll API with structured filters (no raw SQL). `worker/` runs it on Cloudflare in one SQLite-backed Durable Object; `server/server.mjs` runs the same core on Node 24 (`node:sqlite`) for local development and the tests.
- `core/`: the harness-neutral engine (`engine.mjs`, pure logic in `lib.mjs`, GitHub/Linear helpers), plus the MCP stdio wrapper (`issuechan.mjs`). Claude Code uses a [channel](https://code.claude.com/docs/en/channels-reference) ([setup and the `/resume` pitfall](adapters/claude-code/README.md)); Codex uses app-server user input ([setup](adapters/codex/README.md)); **Pi** uses a native extension with durable user steering ([setup and status marker](adapters/pi/README.md)). The same five issue tools manage subscriptions, replies and request completion. Replies carry bot markers and non-allowlisted authors are ignored. Legacy `channel/` paths remain shims.
- `session-fork/session-fork.mjs`: fork a Claude Code session log into an edited copy that `claude --resume <id>` loads (CLM-style context editing, applied offline). `mirror` prints the session as numbered turns; `mirror --full` writes the whole context as an editable file (one block per prompt, reply, tool call, output or signed reasoning), and `fork <session> <live.md>` turns the edited file into the new session (`fork <session> <plan.json>` still replaces or drops whole turns, for dispatch); and `handoff` copies the issuechan subscription state to the fork. Used by the "replace myself" and "dispatch" prompts in `PROMPTS.md`; details in [`session-fork/README.md`](session-fork/README.md).
- `spawn/spawn-agent.sh`: start a new agent in its own herdr tab or tmux window, launched with the required `claude` flags, and have it listen to an issue under its own session name. See [`spawn/README.md`](spawn/README.md).
- `deploy/issue-channel.sh`: deploy the Worker with `wrangler` (custom domain, secrets), add the GitHub/Linear webhooks, run the Worker locally.

## Quick start

You need Node 24, the [`gh` CLI](https://cli.github.com/) (logged in), `jq`, `openssl`, Claude Code, and a Cloudflare account with a domain (zone) on it. Each person self-hosts: one Worker per GitHub account, which every machine your agents run on connects to.

```sh
git clone <this repo> ~/issue-channel && cd ~/issue-channel
export ISSUECHAN_DIR=$PWD          # put this in your shell profile; PROMPTS.md and spawn use it
npm ci && node --test
```

Then: [deploy the server](#deploy), [add the webhook](#deploy) to each repo you want to talk through, and [connect Claude Code](#use-from-claude-code).

For Codex or ChatGPT.app, use the [Codex adapter setup](adapters/codex/README.md), including the opt-in macOS launcher for local ChatGPT builds that start their own stdio app-server. The MCP tools loading does not by itself verify incoming delivery.

For Pi 1.1.0+, install this checkout with `pi install "$ISSUECHAN_DIR"`, or try `pi -e "$ISSUECHAN_DIR/adapters/pi/index.ts"`. No MCP server is needed. See the [Pi adapter](adapters/pi/README.md) for GitHub/Linear subscriptions, `/bot` versus every-update mode, the compact TUI marker, verified startup flags and crash-safe resume.

## Deploy

The server is a Cloudflare Worker with one Durable Object ("hub") whose SQLite storage holds the event log and the subscriptions. There is no machine to keep up: GitHub and Linear post to the Worker, and every box with agents long-polls it.

```
 GitHub ──POST /webhook/github──┐   ┌─────────── Cloudflare ───────────┐
 Linear ──POST /webhook/linear──┼──►│ Worker ──► Durable Object "hub"  │
                                    │            SQLite: events,       │
 server box ──┐  /api/* (API_KEY)   │            subscriptions         │
 laptop ──────┴────────────────────►│            waiters (long polls)  │
                                    └──────────────────────────────────┘
```

```sh
npx wrangler login                                  # once
deploy/issue-channel.sh deploy <hostname>           # e.g. issue-channel.example.com, on a zone in your account
deploy/issue-channel.sh status                      # public /healthz + an API call with your key
deploy/issue-channel.sh webhook-add <owner/repo>    # GitHub webhook: issues + issue_comment, then a ping
```

- `deploy` creates `~/.local/share/issue-channel/.env` (mode 0600, never commit it) on the first run with `WEBHOOK_SECRET` and `API_KEY`, uploads them as Worker secrets, deploys to the custom domain, and writes `ISSUECHAN_URL=https://<hostname>` into the same `.env`, where the channel and `spawn/fleet.sh` read it with `API_KEY`. Run `deploy` without a hostname to redeploy after a code or secret change.
- A redeploy restarts the Durable Object: open long polls end, and the channels poll again within seconds. Nothing is lost.
- `webhook-add` on a repo that already has a webhook for this URL updates it to the current secret instead of adding a second one.
- `deploy/issue-channel.sh logs` streams the Worker's log (`wrangler tail`). Only comments by the repo owner are delivered unless you set `ISSUECHAN_ALLOWED_AUTHORS` (below).
- Cost: a long poll keeps the Durable Object active, which is billed by duration (about 11k GB-s a day for one always-polling instance, whatever the number of clients). That fits the free plan's daily Durable Object allowance and the Workers Paid plan's included monthly amount.
- Local server without Cloudflare: `WEBHOOK_SECRET=… API_KEY=… node server/server.mjs` (port 8787, DB in `~/.local/share/issue-channel/events.db`). It runs the same core; it needs your own way to receive webhooks.

### Flood protection

Every request used to reach the single Durable Object, so a flood of junk (unsigned 5 MB webhooks, wrong API keys, random paths) could saturate the one object that holds the event log and the long polls. Two layers stop that:

- **The Worker gates every request** (`server/gate.mjs`) before the Durable Object. It answers `/healthz` itself and returns 404 for any other route. It refuses webhooks over 1 MB, and webhooks without a valid GitHub or Linear signature, and `/api/*` calls without the key. Only a signed webhook or an authenticated API call reaches the hub. Worker isolates scale out across Cloudflare's edge, so a flood costs requests rather than availability.
- **A WAF rate-limiting rule** blocks a client that sends more than `ISSUECHAN_RATELIMIT` (default 100) requests to `/api/*` or `/webhook/*` within 10 s, for 10 s, at the edge, before the Worker runs. Blocked requests aren't billed as Worker or Durable Object requests. A blocked client gets 429 and retries with backoff. `wrangler login` can't edit WAF rules, so create an API token with **Zone > Zone WAF > Edit** and **Zone > Zone > Read** for your zone, then run:

  ```sh
  CLOUDFLARE_API_TOKEN=… deploy/issue-channel.sh ratelimit   # adds or updates its own rule, keeps the zone's others
  ```

  On the free plan this is the zone's one rate-limiting rule. It matches on the path only, so it also covers these paths on other hosts of the zone.

### Connect another machine

Keep the full `.env` on the deploy machine: `deploy` uploads its secrets to the Worker. Do not copy it to a client-only machine. It contains `WEBHOOK_SECRET` and, if configured, `LINEAR_WEBHOOK_SECRET`, neither of which the client needs.

Transfer only `ISSUECHAN_URL` and `API_KEY` over SSH. Save them in `~/.local/share/issue-channel/.env` for the account running the client, with mode `0600`. Alternatively, set `ISSUECHAN_URL` and `ISSUECHAN_API_KEY` in the client process environment.

```sh
# On the deploy machine: send only the two client lines (this overwrites the client's .env)
grep -E '^(ISSUECHAN_URL|API_KEY)=' ~/.local/share/issue-channel/.env \
  | ssh <host> 'mkdir -p -m 700 ~/.local/share/issue-channel && umask 077 && cat > ~/.local/share/issue-channel/.env'
# On the client: check the key with an authenticated request, without printing it
(set -a; . ~/.local/share/issue-channel/.env; curl -fsS -H "authorization: Bearer $API_KEY" "$ISSUECHAN_URL/api/cursor")
```

`/healthz` checks reachability, not authentication. The client also needs the credentials its agents reply with: a `gh` login for GitHub issues, and, if agents reply on Linear, `~/.local/share/issue-channel/linear.env` (mode `0600`; see [Linear issues](#linear-issues)). All clients share the same Worker, so `/bot <name>` reaches the session wherever it runs.

### Linear issues

A Linear issue works like a GitHub issue: comment `/bot …` on it, and the agent receives it and replies **in that comment's thread**. By default the agent **acts as you**, the way it uses your `gh` login on GitHub: its replies, 👀 and ✅ show as you.

| | GitHub | Linear |
|---|---|---|
| Ref in the tools | `repo: "owner/name"`, `issue: 12` | `repo: "linear:ENG"`, `issue: 123` (= ENG-123) |
| Webhook | `/webhook/github`, `X-Hub-Signature-256`, `WEBHOOK_SECRET` | `/webhook/linear`, `Linear-Signature` (hex HMAC of the body) + `webhookTimestamp` within 60 s, `LINEAR_WEBHOOK_SECRET` |
| Reply | new top-level comment, `<details>` toggle, bot marker `<!-- issue-channel:bot -->` | reply in the `/bot` comment's thread (`commentCreate` with `parentId` = thread root), Linear's collapsible section (`+++`), marker `[//]: # (issue-channel:bot)` (kept in the markdown, not rendered; Linear would show an HTML comment as text) |
| 👀 / done | reactions `eyes` → `rocket` | reactions `eyes` → `white_check_mark`; or resolve the thread (`ISSUECHAN_LINEAR_DONE=resolve` or `both`) |
| Who counts | the repo owner (or `ISSUECHAN_ALLOWED_AUTHORS`) | emails in `LINEAR_ALLOWED_AUTHORS` (in `linear.env`) or `ISSUECHAN_LINEAR_ALLOWED` |
| Self-filter | the bot marker | the marker; when acting as an app, also comments by the app user (`<uuid>@oauthapp.linear.app`) |

**Acting as you vs. as an app.** As you (default): replies look like yours, you can grant `admin` (so the agent can create webhooks and delete comments through the API), but Linear doesn't notify you about the agent's replies, since they are your own comments. As an OAuth app (`actor=app`): replies show as the app and notify you like any other commenter, but Linear refuses `admin` for app users, so webhooks go in the app's settings and other users' comments can't be deleted.

Setup:
1. **Log in:** create an OAuth application in Linear (Settings → API → OAuth applications), then run `node deploy/linear-login-local.mjs` ([below](#local-linear-oauth)). It serves a login page on `127.0.0.1` at a secret path and prints the **callback URL** to add to the app and the page to open. Linear has no device-code flow, so this is the equivalent. Approve, and the tokens land in `~/.local/share/issue-channel/linear.env` (0600); the page stops. Access tokens last 24 h; the channel refreshes them and writes the new pair back. Tick "act as the app" on the page for the app actor. Instead of OAuth, a personal API key works too: `LINEAR_API_KEY=lin_api_…` in `linear.env`.
2. **Allowlist:** `LINEAR_ALLOWED_AUTHORS=you@example.com` (comma-separated) in `linear.env`.
3. **Webhook** (events `Comment` and `Issue`, URL `https://<hostname>/webhook/linear`): acting as you with `admin`, `deploy/issue-channel.sh linear-webhook ENG` creates it for team `ENG`, stores a fresh `LINEAR_WEBHOOK_SECRET` in `.env` and redeploys to upload it. Or enable **Webhooks** in the OAuth app's settings and paste its signing secret on the login page (saved as `LINEAR_WEBHOOK_SECRET`), then run `deploy/issue-channel.sh deploy` to upload it.
4. Ask the agent: *"listen to Linear issue ENG-123"* (it calls `issue_subscribe` with `repo: "linear:ENG", issue: 123`).

<a id="local-linear-oauth"></a>
#### Local Linear OAuth

When the browser and channel run on the same computer, use the loopback PKCE helper:

```sh
node deploy/linear-login-local.mjs
```

It prints a local login page and the **exact callback URL** to add to your private Linear OAuth app. Add that callback, then open the login page on the same computer and authorize. The helper binds only to `127.0.0.1`, stores credentials in the usual `linear.env` with mode 0600, and stops shortly after a successful login (or after 30 minutes). Press Ctrl-C to cancel. A new run generates a new secret callback path; update the app's callback URL accordingly. Set `PORT` if 8795 is occupied.

It requests these scopes: acting as you, `read,write,comments:create,admin` (`admin` lets the agent create webhooks and delete comments); as the app, without `admin`, which Linear refuses for app users. For fewer scopes, set them explicitly, for example `LINEAR_LOGIN_SCOPES=read,write,comments:create node deploy/linear-login-local.mjs`.

Finish setup with the allowlist and the webhook as described above, then a new `/bot` and a reply visible in its Linear thread.

## Use from Claude Code

Install the issue-channel plugin. It brings the `issuechan` tools, the monitor that delivers each `/bot` into the session, and the [skill](#agent-skill). It needs [Go](https://go.dev/dl/) to build its two small binaries on first use (about 25 MB per session, together), and node ≥ 24, which runs the engine one step at a time:

```sh
claude plugin marketplace add iamwrm/issue-channel     # or a local checkout: claude plugin marketplace add "$ISSUECHAN_DIR"
claude plugin install issue-channel@issue-channel
claude mcp remove issuechan -s user                    # only if you set up the older channel below
```

Then add [`adapters/claude-code/CLAUDE.snippet.md`](adapters/claude-code/CLAUDE.snippet.md) to `~/.claude/CLAUDE.md`. It is **required**: Claude treats monitor events (and channel messages that arrive mid-turn) as data, and without this note it declines to act on them. The note is safe because only signed webhooks from allowlisted authors get through.

Start Claude Code as usual, with no extra flags: `claude --dangerously-skip-permissions`. The monitor starts with the session (`/tasks` lists it). How it works, and what it does on a crash or `/resume`: [Claude Code adapter](adapters/claude-code/README.md#monitor-mode-how-it-fits-together).

**Older: the development channel.** Without the plugin, register the channel server and start every session with the development flag (research preview, interactive sessions only, a confirmation prompt each time):

```sh
npm ci   # in the issue-channel checkout (skip if done in the quick start)
claude mcp add -s user issuechan -- node "$PWD/adapters/claude-code/channel.mjs"
claude --dangerously-skip-permissions --dangerously-load-development-channels server:issuechan
```

An older config that runs `…/channel/channel.mjs` keeps working through the shim. `spawn/spawn-agent.sh` and `restart-agent.sh` add the flag only when the plugin isn't enabled (`ISSUECHAN_CC_DELIVERY=monitor|channel` overrides).

If you start Claude Code through a wrapper, set `ISSUECHAN_LAUNCHER` to it so `spawn/spawn-agent.sh` uses it too (default `claude`).

Then say: *"create a new issue in <owner/repo> and listen to it"*. The repo needs the webhook (`webhook-add`). Ready-made prompts are in [`PROMPTS.md`](PROMPTS.md).

| Env (channel) | Default |
|---|---|
| `ISSUECHAN_URL` | `ISSUECHAN_URL` from `ISSUECHAN_ENV_FILE` (written by `deploy`), else `http://127.0.0.1:8787` (the local Node server) |
| `ISSUECHAN_API_KEY` | `API_KEY` from `ISSUECHAN_ENV_FILE` (`~/.local/share/issue-channel/.env`) |
| `ISSUECHAN_SESSION` | `default`; also settable via `issue_subscribe({session})` |
| `ISSUECHAN_ALLOWED_AUTHORS` | the repo owner |
| `ISSUECHAN_REACTION` | `eyes`: the channel adds 👀 to each delivered `/bot` comment through the local `gh` login; set it to empty to disable |
| `ISSUECHAN_DONE_REACTION` | `rocket`: replaces 👀 when the job is done (GitHub has no ✅ reaction); set it to empty to disable |
| `ISSUECHAN_RESUME_DELAY_MS` | `3000`: after `--resume` or `/mcp` reconnect, how long auto-resume waits after the MCP `initialized` handshake before delivering, because Claude Code drops channel notifications that arrive before it registers its listener |

### Agent skill

[`skills/issue-channel/`](skills/issue-channel/SKILL.md) teaches an agent to work through issuechan reliably, on GitHub and Linear issues. It supports Claude Code, Codex and Pi; the Pi package manifest includes it:

| Part | What |
|---|---|
| `SKILL.md` | Refs, what to do with every delivery (answer where it came from; `done` and `comment_ids`, so finishing one request doesn't close another), listening (a new subscription starts from "now", so check for an unanswered `/bot`; one home issue per agent; `/bot <word>` targeting), writing (open items as a table, markers, attachments), and backing up before changing or deleting |
| `reference/` | `consolidate.md` (the consolidation procedure, GitHub and Linear), `linear.md` (verified Linear behavior: threads, marker, admin, cascading deletes, webhooks), `ops.md` (which code runs, finding the channel process, reloading the channel or the session with herdr) |
| `scripts/` | `backup-issue.mjs <ref>` (issue + all comments to `~/.local/state/issue-channel/backups/`), `linear.mjs` (`issue`, `comment`, `delete-comment`, `set-description`, `set-state`, `whoami`), `attachment.sh <url> <out>` (GitHub and Linear attachments with the right token) |

Install it by linking it into the harness's skills directory (new sessions pick it up):

```sh
mkdir -p ~/.claude/skills && ln -sfn "$ISSUECHAN_DIR/skills/issue-channel" ~/.claude/skills/issue-channel   # Claude Code
mkdir -p ~/.codex/skills  && ln -sfn "$ISSUECHAN_DIR/skills/issue-channel" ~/.codex/skills/issue-channel    # Codex
```

[`skills/live-context/`](skills/live-context/SKILL.md) lets an agent compact its own context the way pi-clm does: `ctx open` writes the working context to a file (one block per request, reply, tool call, tool output; reasoning only as a keep-or-delete placeholder), the agent edits it with pi-clm's rules (surgical, keep conversational units, never print the whole file), and `ctx apply` checks the edit and switches to it when the turn ends. Under the hood that is `session-fork` + `spawn/restart-agent.sh --fork` (Claude Code in herdr only). The skill is worded neutrally on purpose: the agent works on "its working context" through the tool and never reads raw session logs itself; an earlier design that had it mirror its own Claude Code log was stopped by the model's safeguards three times. Install for Claude Code: `ln -sfn "$ISSUECHAN_DIR/skills/live-context" ~/.claude/skills/live-context`.

### Agent lifecycle

How to start, restart and compact agents (Claude Code in herdr or tmux; Codex and pi are in [BACKLOG.md](BACKLOG.md#b4-restart-and-live-context-for-codex-and-pi)). Why it works this way: [docs/DECISIONS.md](docs/DECISIONS.md). Measured results: [session-fork/RESULTS.md](session-fork/RESULTS.md).

| Task | How |
|---|---|
| Spawn a new agent on an issue | `spawn/spawn-agent.sh` ([spawn/README.md](spawn/README.md)): new herdr tab or tmux window, subscribes under its own session name |
| Restart an agent in place | `spawn/restart-agent.sh --pane <p> --session <id> [--then "<next>"]`: same session, the channel reloads with the current code |
| Bring all listening agents back after a machine/container restart | `spawn/fleet.sh snapshot` before, `spawn/fleet.sh recover` after (tmux; [spawn/README.md](spawn/README.md#snapshot-and-recover-fleetsh)) |
| An agent compacts **itself** | [`live-context`](skills/live-context/SKILL.md): `ctx open` → edit the file with one script → `ctx apply [--then "<next>"]` → the switch happens when the turn ends → `ctx report` for the API-measured before/after |
| Compact **another** agent | `session-fork.mjs mirror --full <its id> --out live.md` → edit → `spawn/restart-agent.sh --pane <p> --session <id> --fork live.md` ([session-fork/README.md](session-fork/README.md)) |
| Reset an idle agent's context **without a summary** (no-compact) | `/bot !no-compact [<name>]` on its issue, matched by code in the channel and never shown to the model; lines after it become the successor's first prompt. By hand: `spawn/restart-agent.sh --pane <p> --session <id> --no-compact` ([spawn/README.md](spawn/README.md#no-compact)) |
| Hand a task to a worker with a trimmed context | the "Dispatch" prompt in [PROMPTS.md](PROMPTS.md) |

After any restart, check `issue_subscriptions`: a session that was started fresh and then switched with `/resume` keeps the fresh id and loses its subscriptions ([BACKLOG.md](BACKLOG.md#b1-subscriptions-lost-after-resume-inside-the-tui)).

### `/bot` rules

- A **newly created** comment whose text starts with `/bot` triggers a delivery: the buffered new/edited comments (and issue-body edits) since the last delivery, in order. Edits never trigger, including edits of a `/bot` comment. They wait in the buffer for the next `/bot`.
- An edit of a comment the agent has already seen is delivered with a diff against the version the agent saw, plus the full new text. An edit that restores exactly what the agent saw is dropped. Deleting a comment the agent has already seen is reported. Deleting one it hasn't seen just drops it.
- `/bot <name>` (a single token on the first line) targets a named session. If `<name>` is not an active session on that issue, the comment counts as untargeted (for example `/bot hi`).
- `/bot !no-compact [<name>]` (exactly that first line) is a channel command, matched by code and never delivered to the model: every listening session (or only `<name>`; an unknown name means none) is swapped for a reset fork ([no-compact](spawn/README.md#no-compact)). Claude Code in herdr only; elsewhere it is posted as failed and delivered as a normal `/bot`.
- Idle session: the harness starts a new turn. Busy session: the message is native steering (Pi) or the harness adapter's channel/steer mechanism. Executing tools and already-streaming text are not forcibly interrupted; long tool waits delay model handling.
- Request lifecycle: 👀 when a `/bot` is delivered, 🚀 when the agent marks it done (`issue_reply` with `done` defaulting to true, or `issue_done`). Open requests are saved with the subscription. A deleted comment, or a 👀 that's already gone, is tolerated.
- Subscriptions are saved per agent session in `~/.local/state/issue-channel/`. Claude Code uses `CLAUDE_CODE_SESSION_ID`; Pi uses the current session manager identity and a durable delivery inbox. Resume/reload restores the saved cursor, so offline updates are not lost. Fresh sessions start empty. Pi additionally supports explicit per-subscription `mode: "updates"`; the default `/bot` policy is unchanged.

### Reply format

Every reply starts with `🤖 <tag> · <summary>`, so replies from different sessions on the same GitHub account can be told apart:

| issuechan session | agent session id | first line |
|---|---|---|
| `default` | Claude Code `c17a1e9d-…` | `🤖 cc:c17a1e9d · <summary>` |
| `extract` | Claude Code `c17a1e9d-…` | `🤖 extract · cc:c17a1e9d · <summary>` |
| `worker1` | Pi `c17a1e9d-…` | `🤖 worker1 · pi:c17a1e9d · <summary>` |
| `extract` | none | `🤖 extract · <summary>` |
| `default` | none | `🤖 <summary>` |

The name is what `/bot <name>` targets. `<agent>:<id8>` comes from `resolveAgent()` in `core/lib.mjs`: `ISSUECHAN_AGENT_ID=<agent>:<id>` if set, otherwise the first match in the adapter's `agentEnv` table (Claude Code: `cc` ← `CLAUDE_CODE_SESSION_ID`). A new harness declares its own in its adapter. The same id names the saved state file (`<agent>-<id>.json`). The bot marker stays the last line, so the self-filter is unaffected.

Below the collapsed full reply, a footer line shows the model, thinking level and context use, e.g. `cc/claude-opus-5-5:medium 18%/1M` (`<agent>/<model>:<thinking> <context used>/<context window>`). The adapter's optional `replyFooter()` supplies the numbers and unknown parts are left out, so a harness without one gets no footer.
- **Claude Code** reads them from what it already writes: model and context tokens from the last main-thread assistant turn in the session transcript (`~/.claude/projects/*/<id>.jsonl`), the effort level from `CLAUDE_EFFORT` or `modelSettings.<model>.effortLevel` / `effortLevel` in `~/.claude/settings.json`, and the window from the model id (1M for Claude 5 models and `[1m]` ids, 200k for other Claude models). `ISSUECHAN_CONTEXT_WINDOW=<tokens>` overrides the window.
- **Pi** uses its own `ctx.model`, `getThinkingLevel()` and `ctx.getContextUsage()`.

Comments posted with `gh` directly should use the same format: `node core/reply-format.mjs --summary "…" --body-file reply.md | gh issue comment N -R owner/name -F -`. For hand-written comments (such as a live status comment), start with the same `🤖 <tag> ·` prefix and end with the marker.

## API

All `/api/*` routes need `Authorization: Bearer $API_KEY`.

| Route | |
|---|---|
| `POST /webhook/github` | GitHub (`X-Hub-Signature-256`, `WEBHOOK_SECRET`) |
| `POST /webhook/linear` | Linear (`Linear-Signature` + `webhookTimestamp` within 60 s, `LINEAR_WEBHOOK_SECRET`) |
| `GET /healthz` | no auth |
| `GET /api/cursor` | `{seq}`: latest event |
| `POST /api/events/query` | `{since, timeout≤90, limit≤500, include_payload, filter}` → `{events, next}`; long-polls until a match or timeout |
| `GET /api/events?repo=&issue=&event=&action=&author=&since=&timeout=` | same, query-string form |
| `GET /api/events/:seq` | one event with its full payload |
| `GET/PUT/DELETE /api/subscriptions` | session registry used for `/bot <name>`; `GET` takes `repo`, `issue`, `active_within` (seconds, default 900) |

Filter keys: `repo`, `issue`, `event`/`action`/`author` (a string or a list), `title`/`body` as `{contains|like: "..."}`, and `exclude_body_contains`.

```sh
curl -s -H "Authorization: Bearer $API_KEY" "$(deploy/issue-channel.sh url)/api/events/query" \
  -d '{"since":0,"timeout":60,"filter":{"repo":"owner/repo","issue":10,"body":{"like":"/bot%"}}}'
```

## Test

```sh
npm ci && node --test                  # in the issue-channel checkout: server, core, adapters, session-fork
deploy/issue-channel.sh test-worker    # the server tests against the Worker under `wrangler dev` (workerd)
npm run check          # strict Pi extension typecheck
npm run test:pi        # durable inbox and actual-Pi model-free acceptance tests
```
