#!/usr/bin/env bash
# Deploy issue-channel as a Cloudflare Worker (worker/: one Durable Object with SQLite storage).
#
#   issue-channel.sh deploy <hostname>         create secrets (first run), deploy the Worker on a custom domain
#                                              of a zone in your Cloudflare account, upload the secrets
#   issue-channel.sh deploy                    redeploy (hostname from deploy.env) and re-upload the secrets
#   issue-channel.sh status | url | logs       public /healthz + API check / the base URL / live logs (wrangler tail)
#   issue-channel.sh webhook-add <owner/repo>  create the GitHub webhook (issues + issue_comment), or point an
#                                              existing one for this URL at the current WEBHOOK_SECRET
#   issue-channel.sh linear-webhook <TEAM>     create a Linear webhook for team key <TEAM> (needs an admin token
#                                              in linear.env); stores LINEAR_WEBHOOK_SECRET and redeploys
#   issue-channel.sh ratelimit                 add or update the zone's WAF rate-limiting rule for /api and /webhook
#                                              (per IP; needs CLOUDFLARE_API_TOKEN with Zone WAF Edit, see README)
#   issue-channel.sh dev [port]                run the Worker locally (wrangler dev, fresh state, test secrets)
#   issue-channel.sh test-worker               run server/server.test.mjs against `dev`
#
# Log in to Cloudflare once with: npx wrangler login
# State lives in $ISSUECHAN_STATE (default ~/.local/share/issue-channel):
#   .env         WEBHOOK_SECRET, API_KEY, LINEAR_WEBHOOK_SECRET (0600, never commit): uploaded as Worker secrets;
#                ISSUECHAN_URL=https://<hostname>: read by the clients (channel, fleet.sh) with API_KEY
#   deploy.env   HOSTNAME
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
STATE="${ISSUECHAN_STATE:-$HOME/.local/share/issue-channel}"
WRANGLER="${WRANGLER:-npx -y wrangler@4.159.0}"

die() { echo "error: $*" >&2; exit 1; }
wr() { (cd "$ROOT/worker" && $WRANGLER "$@"); }
load() {
  [[ -f "$STATE/deploy.env" ]] || die "run: $0 deploy <hostname>"
  # shellcheck disable=SC1091
  source "$STATE/deploy.env"
}
public_url() { load; echo "https://$HOSTNAME"; }
env_get() { sed -n "s/^$1=//p" "$STATE/.env"; }

init_state() {
  mkdir -p "$STATE"; chmod 700 "$STATE"
  if [[ ! -f "$STATE/.env" ]]; then
    (umask 077; printf 'WEBHOOK_SECRET=%s\nAPI_KEY=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > "$STATE/.env")
    echo "generated secrets in $STATE/.env"
  fi
}

cmd_deploy() {
  local host="${1:-}"
  init_state
  if [[ -n $host ]]; then printf 'HOSTNAME=%s\n' "$host" > "$STATE/deploy.env"; fi
  load
  sed -i.bak '/^ISSUECHAN_URL=/d' "$STATE/.env" && rm -f "$STATE/.env.bak"
  printf 'ISSUECHAN_URL=https://%s\n' "$HOSTNAME" >> "$STATE/.env"
  # Only the server's own keys become Worker secrets (in the 0700 state dir, never in /tmp).
  (umask 077; grep -E '^(WEBHOOK_SECRET|API_KEY|LINEAR_WEBHOOK_SECRET)=' "$STATE/.env" > "$STATE/.secrets.env")
  wr deploy --domain "$HOSTNAME" --secrets-file "$STATE/.secrets.env"
  rm -f "$STATE/.secrets.env"
  wait_healthy
}

wait_healthy() {
  local i url; url="$(public_url)"
  for i in $(seq 1 30); do curl -fsS --max-time 5 "$url/healthz" >/dev/null 2>&1 && { echo "up: $url"; return 0; }; sleep 2; done
  echo "warning: $url/healthz is not reachable yet (a new custom domain can take a minute)" >&2
}

cmd_status() {
  local url; url="$(public_url)"
  printf '/healthz:    '; curl -fsS --max-time 10 "$url/healthz" || echo FAIL; echo
  printf '/api/cursor: '; curl -fsS --max-time 10 -H "authorization: Bearer $(env_get API_KEY)" "$url/api/cursor" || echo FAIL; echo
}

cmd_webhook_add() {
  local repo="${1:-}"; [[ -n "$repo" ]] || die "usage: $0 webhook-add <owner/repo>"
  local url secret id
  url="$(public_url)/webhook/github"
  secret="$(env_get WEBHOOK_SECRET)"
  id="$(gh api "repos/$repo/hooks" --jq ".[] | select(.config.url == \"$url\") | .id" | head -1)"
  if [[ -n $id ]]; then
    jq -n --arg url "$url" --arg secret "$secret" '{active: true, events: ["issues", "issue_comment"], config: {url: $url, content_type: "json", secret: $secret, insecure_ssl: "0"}}' \
      | gh api -X PATCH "repos/$repo/hooks/$id" --input - --jq '"updated webhook \(.id) on '"$repo"' -> \(.config.url)"'
  else
    jq -n --arg url "$url" --arg secret "$secret" \
      '{name: "web", active: true, events: ["issues", "issue_comment"], config: {url: $url, content_type: "json", secret: $secret, insecure_ssl: "0"}}' \
      | gh api -X POST "repos/$repo/hooks" --input - --jq '"created webhook \(.id) on '"$repo"' -> \(.config.url)"'
    id="$(gh api "repos/$repo/hooks" --jq ".[] | select(.config.url == \"$url\") | .id" | head -1)"
  fi
  gh api -X POST "repos/$repo/hooks/$id/pings" >/dev/null && echo "sent a ping; check it with: gh api repos/$repo/hooks/$id --jq .last_response"
}

# Linear: create a webhook pointing at /webhook/linear for one team, with a fresh signing secret.
cmd_linear_webhook() {
  local team="${1:-}" lenv="${ISSUECHAN_LINEAR_ENV_FILE:-$STATE/linear.env}" token url secret tid q
  [[ -n "$team" ]] || die "usage: $0 linear-webhook <TEAM key, e.g. ENG>"
  token="$(sed -n 's/^LINEAR_ACCESS_TOKEN=//p' "$lenv")"; [[ -n $token ]] && token="Bearer $token" || token="$(sed -n 's/^LINEAR_API_KEY=//p' "$lenv")"
  [[ -n $token ]] || die "no Linear token in $lenv (log in first, see README: Linear)"
  lgql() { curl -fsS https://api.linear.app/graphql -H "authorization: $token" -H 'content-type: application/json' -d "$1"; }
  tid="$(lgql "$(jq -nc --arg k "$team" '{query: "query($k: String!) { teams(filter: {key: {eq: $k}}) { nodes { id name } } }", variables: {k: $k}}')" | jq -r '.data.teams.nodes[0].id // empty')"
  [[ -n $tid ]] || die "Linear team $team not found"
  url="$(public_url)/webhook/linear"
  secret="$(env_get LINEAR_WEBHOOK_SECRET)"
  [[ -n $secret ]] || { secret="$(openssl rand -hex 32)"; printf 'LINEAR_WEBHOOK_SECRET=%s\n' "$secret" >> "$STATE/.env"; }
  q='mutation($input: WebhookCreateInput!) { webhookCreate(input: $input) { success webhook { id url enabled } } }'
  lgql "$(jq -nc --arg q "$q" --arg url "$url" --arg tid "$tid" --arg s "$secret" \
    '{query: $q, variables: {input: {url: $url, teamId: $tid, resourceTypes: ["Comment", "Issue"], secret: $s, label: "issue-channel"}}}')" |
    jq -e '.data.webhookCreate.success' >/dev/null || die "webhookCreate failed (admin scope needed)"
  echo "Linear webhook for team $team -> $url; redeploying to upload LINEAR_WEBHOOK_SECRET"
  cmd_deploy
}

# A WAF rate-limiting rule blocks a flood at Cloudflare's edge, before the Worker runs, so it isn't billed
# as Worker or Durable Object requests. It replaces only its own rule (by ref) in the zone's
# http_ratelimit phase and keeps any others. The free plan allows one such rule: a 10 s period, counted
# per IP and data center, matched on the path only (so it also covers these paths on other hosts of the zone).
RL_REF=issue_channel_ratelimit
cmd_ratelimit() {
  local token="${CLOUDFLARE_API_TOKEN:-}" n="${ISSUECHAN_RATELIMIT:-100}" host zone zid cur rules expr
  [[ -n $token ]] || die "set CLOUDFLARE_API_TOKEN to a token with Zone > Zone WAF > Edit and Zone > Zone > Read for the zone"
  load; host="$HOSTNAME"
  cf() { curl -sS -H "authorization: Bearer $token" -H 'content-type: application/json' "$@"; }
  # The zone is the longest suffix of the hostname that Cloudflare knows.
  zone="$host"
  while :; do
    zid="$(cf "https://api.cloudflare.com/client/v4/zones?name=$zone" | jq -r '.result[0].id // empty')"
    [[ -n $zid || $zone != *.*.* ]] && break
    zone="${zone#*.}"
  done
  [[ -n $zid ]] || die "no Cloudflare zone found for $host (is the token scoped to it?)"
  expr='(http.request.uri.path wildcard "/api/*" or http.request.uri.path wildcard "/webhook/*")'
  cur="$(cf "https://api.cloudflare.com/client/v4/zones/$zid/rulesets/phases/http_ratelimit/entrypoint")"
  rules="$(jq -c --arg ref "$RL_REF" --arg expr "$expr" --argjson n "$n" '
    [(.result.rules // [])[] | select(.ref != $ref) | {id, ref, description, expression, action, action_parameters, ratelimit, enabled}
      | with_entries(select(.value != null))]
    + [{ref: $ref, description: "issue-channel: per-IP limit on /api and /webhook", expression: $expr, action: "block",
        ratelimit: {characteristics: ["cf.colo.id", "ip.src"], period: 10, requests_per_period: $n, mitigation_timeout: 10}}]' <<<"$cur")"
  local res
  res="$(jq -n --argjson rules "$rules" '{rules: $rules}' |
    cf -X PUT "https://api.cloudflare.com/client/v4/zones/$zid/rulesets/phases/http_ratelimit/entrypoint" --data @-)"
  jq -e --arg ref "$RL_REF" '.success and any(.result.rules[]; .ref == $ref)' <<<"$res" >/dev/null ||
    die "updating the rate-limiting rule failed: $(jq -c '.errors // .' <<<"$res")"
  echo "rate limit on $zone: $n requests per 10 s per IP for /api/* and /webhook/*, then blocked for 10 s"
}

# Local Worker with throwaway state and the fixed secrets of server/server.test.mjs.
cmd_dev() {
  local port="${1:-8788}" state
  state="$(mktemp -d)"
  trap 'rm -rf "$state"' EXIT
  wr dev --port "$port" --ip 127.0.0.1 --persist-to "$state" --show-interactive-dev-session=false \
    --var "WEBHOOK_SECRET:$(printf 's%.0s' {1..40})" --var "API_KEY:$(printf 'k%.0s' {1..40})"
}

cmd_test_worker() {
  local port=8788 i
  set -m # own process group, so the cleanup also stops wrangler's workerd children
  cmd_dev "$port" >/dev/null 2>&1 &
  DEV_PID=$!
  set +m
  trap 'kill -- -$DEV_PID 2>/dev/null; wait $DEV_PID 2>/dev/null' EXIT
  for i in $(seq 1 60); do curl -fsS --max-time 2 "http://127.0.0.1:$port/healthz" >/dev/null 2>&1 && break; sleep 1; done
  ISSUECHAN_TEST_URL="http://127.0.0.1:$port" node --test "$ROOT/server/server.test.mjs"
}

case "${1:-}" in
  deploy) shift; cmd_deploy "$@" ;;
  status) cmd_status ;;
  url) public_url ;;
  logs) wr tail --format pretty ;;
  webhook-add) shift; cmd_webhook_add "$@" ;;
  linear-webhook) shift; cmd_linear_webhook "$@" ;;
  ratelimit) cmd_ratelimit ;;
  dev) shift; cmd_dev "$@" ;;
  test-worker) cmd_test_worker ;;
  *) sed -n '2,22p' "$0"; exit 1 ;;
esac
