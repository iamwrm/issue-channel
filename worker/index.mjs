// issue-channel on Cloudflare: the Worker hands every request to one Durable Object ("hub") whose SQLite
// storage holds the event log. One instance serves every client, so a webhook wakes the long polls
// waiting in the same isolate, the way the single Node server did.
import { DurableObject } from 'cloudflare:workers'
import { createHandler } from '../server/app.mjs'
import { createGate } from '../server/gate.mjs'

// Above any cursor a client saved against the old VPS database (see createHandler's seqBase).
const SEQ_BASE = 10_000_000

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    const sql = ctx.storage.sql
    this.handle = createHandler({
      db: { exec: s => sql.exec(s), all: (q, ...p) => sql.exec(q, ...p).toArray() },
      webhookSecret: env.WEBHOOK_SECRET, apiKey: env.API_KEY, linearSecret: env.LINEAR_WEBHOOK_SECRET || null,
      seqBase: SEQ_BASE, log: console.log,
    })
  }

  fetch(request) { return this.handle(request) }
}

// The gate runs in the Worker, before the Durable Object: only signed webhooks and API calls with the key
// reach the hub (server/gate.mjs). One gate per isolate, rebuilt if the secrets change.
let gate, gateEnv
export default {
  async fetch(request, env) {
    if (gateEnv !== env) {
      gate = createGate({ webhookSecret: env.WEBHOOK_SECRET, apiKey: env.API_KEY, linearSecret: env.LINEAR_WEBHOOK_SECRET || null })
      gateEnv = env
    }
    const next = await gate(request)
    return next instanceof Response ? next : env.HUB.get(env.HUB.idFromName('hub')).fetch(next)
  },
}
