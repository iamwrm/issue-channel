// issue-channel on Cloudflare: the Worker hands every request to one Durable Object ("hub") whose SQLite
// storage holds the event log. One instance serves every client, so a webhook wakes the long polls
// waiting in the same isolate, the way the single Node server did.
import { DurableObject } from 'cloudflare:workers'
import { createHandler } from '../server/app.mjs'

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

export default {
  fetch(request, env) { return env.HUB.get(env.HUB.idFromName('hub')).fetch(request) },
}
