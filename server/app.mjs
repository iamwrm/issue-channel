// issue-channel server core: signed webhook receiver + SQLite event log + long-poll API.
// Runtime-neutral (Web Request/Response, Web Crypto): the Cloudflare Worker (worker/index.mjs, one
// Durable Object with SQLite storage) and the local Node server (server.mjs) both run this file.
//
// `db` is a tiny SQL interface over the runtime's SQLite:
//   db.exec(script)              run DDL (several statements)
//   db.all(sql, ...params)       run one statement, return its rows as objects

const MAX_BODY = 5 * 1024 * 1024
// Cloudflare closes proxied requests that send no response for ~100s, so cap waits below that.
const MAX_WAIT_S = 90
const MAX_LIMIT = 500
// Linear asks receivers to reject a webhook whose webhookTimestamp is older than a minute (replay guard).
const LINEAR_MAX_SKEW_MS = 60 * 1000
// Webhook sources: where the delivery id and event name live.
const SOURCES = {
  github: { delivery: 'x-github-delivery', event: 'x-github-event' },
  linear: { delivery: 'linear-delivery', event: 'linear-event' },
}

export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY,
    delivery_id TEXT NOT NULL UNIQUE,
    event TEXT NOT NULL,
    action TEXT,
    repo TEXT,
    issue INTEGER,
    comment_id INTEGER,
    author TEXT,
    title TEXT,
    body TEXT,
    created_at TEXT,
    updated_at TEXT,
    received_at TEXT NOT NULL,
    payload TEXT NOT NULL,
    parent_id TEXT,
    bot_actor TEXT
  );
  CREATE INDEX IF NOT EXISTS events_repo_issue ON events (repo, issue, seq);
  CREATE INDEX IF NOT EXISTS events_event ON events (event, action);
  CREATE TABLE IF NOT EXISTS subscriptions (
    repo TEXT NOT NULL,
    issue INTEGER NOT NULL,
    session TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (repo, issue, session)
  );
`

export function extract(event, payload) {
  const issue = payload.issue ?? payload.pull_request ?? null
  const comment = payload.comment ?? null
  return {
    event,
    action: payload.action ?? null,
    repo: payload.repository?.full_name ?? null,
    issue: issue?.number ?? null,
    comment_id: comment?.id ?? null,
    author: comment?.user?.login ?? payload.sender?.login ?? null,
    title: issue?.title ?? null,
    body: comment ? (comment.body ?? null) : (issue?.body ?? null),
    created_at: (comment ?? issue)?.created_at ?? null,
    updated_at: (comment ?? issue)?.updated_at ?? null,
  }
}

// Linear: a Comment or Issue webhook mapped onto the GitHub-shaped event model, so the core treats both alike.
// The issue ref is repo "linear:<TEAM>" + the issue number, e.g. ENG-123 -> ("linear:ENG", 123).
const LINEAR_ACTIONS = { Comment: { create: 'created', update: 'edited', remove: 'deleted' }, Issue: { create: 'opened', update: 'edited', remove: 'deleted' } }
export function extractLinear(type, payload) {
  const d = payload.data ?? {}
  const ref = id => { const m = String(id ?? '').match(/^([A-Za-z0-9]+)-(\d+)$/); return m ? { repo: `linear:${m[1].toUpperCase()}`, issue: Number(m[2]) } : { repo: null, issue: null } }
  const actorOf = u => u?.email ?? (u?.name ? `app:${u.name}` : null)
  const map = LINEAR_ACTIONS[type]
  let action = map?.[payload.action] ?? payload.action ?? null
  // An update that doesn't touch the text (reactions, resolving, moving) is not an edit for the agent.
  const from = payload.updatedFrom ?? {}
  if (payload.action === 'update' && type === 'Comment' && !('body' in from)) action = 'updated'
  if (payload.action === 'update' && type === 'Issue' && !('description' in from) && !('title' in from)) action = 'updated'
  if (type === 'Comment') {
    // Comments posted with an OAuth app token (actor=app) come from the app's user, whose email is
    // <uuid>@oauthapp.linear.app; botActor stays null for them (seen live), so the email marks them too.
    const appUser = /@oauthapp\.linear\.app$/i.test(d.user?.email ?? '') ? JSON.stringify({ app: d.user.name ?? null, id: d.user.id ?? null }) : null
    return {
      event: 'issue_comment', action, ...ref(d.issue?.identifier), comment_id: d.id ?? null,
      author: d.botActor ? `app:${(typeof d.botActor === 'object' ? d.botActor.name : null) ?? 'bot'}` : (d.user?.email ?? actorOf(payload.actor)),
      title: d.issue?.title ?? null, body: d.body ?? null, created_at: d.createdAt ?? null, updated_at: d.updatedAt ?? null,
      parent_id: d.parentId ?? null, bot_actor: d.botActor ? (typeof d.botActor === 'string' ? d.botActor : JSON.stringify(d.botActor)) : appUser,
    }
  }
  if (type === 'Issue') {
    return {
      event: 'issues', action, ...ref(d.identifier ?? (d.team?.key && d.number != null ? `${d.team.key}-${d.number}` : null)), comment_id: null,
      author: actorOf(payload.actor), title: d.title ?? null, body: d.description ?? null, created_at: d.createdAt ?? null, updated_at: d.updatedAt ?? null,
      parent_id: null, bot_actor: payload.actor?.type === 'oauthClient' || payload.actor?.type === 'app' || /@oauthapp\.linear\.app$/i.test(payload.actor?.email ?? '')
        ? JSON.stringify({ app: payload.actor.name ?? null, id: payload.actor.id ?? null }) : null,
    }
  }
  return { event: `linear:${type}`, action, repo: null, issue: null, comment_id: d.id ?? null, author: actorOf(payload.actor), title: null, body: null,
    created_at: d.createdAt ?? null, updated_at: d.updatedAt ?? null, parent_id: null, bot_actor: null }
}

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('')

export async function hmacHex(secret, raw) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return hex(await crypto.subtle.sign('HMAC', key, raw))
}

// Constant time for equal lengths; the length itself is not secret (fixed-size digests and keys).
export function safeEqual(a, b) {
  a = String(a ?? ''); b = String(b ?? '')
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export async function verifySignature(secret, raw, header) {
  if (typeof header !== 'string' || !header.startsWith('sha256=')) return false
  return safeEqual(header, 'sha256=' + await hmacHex(secret, raw))
}

export async function verifyLinearSignature(secret, raw, header) {
  if (typeof header !== 'string' || !/^[0-9a-f]{64}$/i.test(header)) return false
  return safeEqual(header.toLowerCase(), await hmacHex(secret, raw))
}

const TEXT_FIELDS = ['title', 'body']
const LIST_FIELDS = ['event', 'action', 'author']

// Compile a structured filter into a parameterized WHERE clause. Never accepts raw SQL.
export function compileFilter(filter = {}) {
  if (filter === null || typeof filter !== 'object' || Array.isArray(filter)) throw new HttpError(400, 'filter must be an object')
  const where = []
  const params = []
  for (const key of Object.keys(filter)) {
    if (![...TEXT_FIELDS, ...LIST_FIELDS, 'repo', 'issue', 'exclude_body_contains'].includes(key)) {
      throw new HttpError(400, `unknown filter key: ${key}`)
    }
  }
  if (filter.repo != null) { where.push('repo = ?'); params.push(String(filter.repo)) }
  if (filter.issue != null) {
    const n = Number(filter.issue)
    if (!Number.isInteger(n)) throw new HttpError(400, 'issue must be an integer')
    where.push('issue = ?'); params.push(n)
  }
  for (const key of LIST_FIELDS) {
    if (filter[key] == null) continue
    const values = (Array.isArray(filter[key]) ? filter[key] : [filter[key]]).map(String)
    if (values.length === 0) throw new HttpError(400, `${key} must not be empty`)
    where.push(`${key} IN (${values.map(() => '?').join(', ')})`)
    params.push(...values)
  }
  for (const key of TEXT_FIELDS) {
    const m = filter[key]
    if (m == null) continue
    const ops = typeof m === 'object' ? Object.keys(m) : []
    if (ops.length !== 1 || !['contains', 'like'].includes(ops[0])) {
      throw new HttpError(400, `${key} matcher must be exactly one of {contains|like}`)
    }
    const v = String(m[ops[0]])
    if (ops[0] === 'contains') { where.push(`instr(${key}, ?) > 0`); params.push(v) }
    if (ops[0] === 'like') { where.push(`${key} LIKE ?`); params.push(v) }
  }
  if (filter.exclude_body_contains != null) {
    where.push('(body IS NULL OR instr(body, ?) = 0)'); params.push(String(filter.exclude_body_contains))
  }
  return { where, params }
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

const SUMMARY_COLS = 'seq, delivery_id, event, action, repo, issue, comment_id, author, title, body, created_at, updated_at, received_at, parent_id, bot_actor'

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } })

async function readBody(req) {
  if (Number(req.headers.get('content-length')) > MAX_BODY) throw new HttpError(413, 'body too large')
  const raw = new Uint8Array(await req.arrayBuffer())
  if (raw.length > MAX_BODY) throw new HttpError(413, 'body too large')
  return raw
}

async function readJson(req) {
  const raw = await readBody(req)
  if (raw.length === 0) return {}
  try { return JSON.parse(new TextDecoder().decode(raw)) } catch { throw new HttpError(400, 'body must be JSON') }
}

// seqBase: the first event gets seq seqBase + 1. A fresh deployment can start above any cursor that
// clients saved against an older database, so their next `seq > since` query still sees new events.
export function createHandler({ db, webhookSecret, apiKey, linearSecret = null, seqBase = 0,
  now = () => new Date().toISOString(), log = console.error, clock = Date.now }) {
  if (!webhookSecret || !apiKey) throw new Error('webhookSecret and apiKey are required')
  db.exec(SCHEMA)
  const waiters = new Set()
  const bearer = `Bearer ${apiKey}`

  function queryEvents({ since = 0, limit = 100, filter = {}, include_payload = false }) {
    const { where, params } = compileFilter(filter)
    where.unshift('seq > ?'); params.unshift(Number(since) || 0)
    const n = Math.min(Math.max(Number(limit) || 100, 1), MAX_LIMIT)
    const cols = include_payload ? `${SUMMARY_COLS}, payload` : SUMMARY_COLS
    const rows = db.all(`SELECT ${cols} FROM events WHERE ${where.join(' AND ')} ORDER BY seq LIMIT ?`, ...params, n)
    if (include_payload) for (const r of rows) r.payload = JSON.parse(r.payload)
    return rows
  }

  const maxSeq = () => db.all('SELECT COALESCE(MAX(seq), ?) AS seq FROM events', seqBase)[0].seq

  async function longPoll(req, q) {
    const timeout = Math.min(Math.max(Number(q.timeout) || 0, 0), MAX_WAIT_S)
    const deadline = Date.now() + timeout * 1000
    for (;;) {
      const events = queryEvents(q)
      const remaining = deadline - Date.now()
      if (events.length || remaining <= 0 || req.signal?.aborted) {
        // When nothing matched, still advance the cursor past non-matching rows.
        const next = events.length ? events.at(-1).seq : Math.max(Number(q.since) || 0, maxSeq())
        return json(200, { events, next })
      }
      await new Promise(resolve => {
        const w = () => { clearTimeout(t); waiters.delete(w); req.signal?.removeEventListener('abort', w); resolve() }
        const t = setTimeout(w, remaining)
        waiters.add(w)
        req.signal?.addEventListener('abort', w)
      })
    }
  }

  async function webhook(req, source) {
    const src = SOURCES[source]
    const raw = await readBody(req)
    const ok = source === 'linear'
      ? await verifyLinearSignature(linearSecret, raw, req.headers.get('linear-signature'))
      : await verifySignature(webhookSecret, raw, req.headers.get('x-hub-signature-256'))
    if (!ok) throw new HttpError(401, 'bad signature')
    const delivery = req.headers.get(src.delivery)
    const event = req.headers.get(src.event)
    if (!delivery || !event) throw new HttpError(400, `missing ${source} headers`)
    const text = new TextDecoder().decode(raw)
    let payload
    try { payload = JSON.parse(text) } catch { throw new HttpError(400, 'payload must be JSON') }
    if (source === 'linear' && !(Math.abs(clock() - Number(payload.webhookTimestamp)) <= LINEAR_MAX_SKEW_MS)) {
      throw new HttpError(401, 'stale or missing webhookTimestamp')
    }
    const e = source === 'linear' ? extractLinear(event, payload) : extract(event, payload)
    const stored = db.all(`
      INSERT INTO events (seq, delivery_id, event, action, repo, issue, comment_id, author, title, body, created_at, updated_at, received_at, payload, parent_id, bot_actor)
      VALUES ((SELECT COALESCE(MAX(seq), ?) + 1 FROM events), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (delivery_id) DO NOTHING RETURNING seq`,
    seqBase, delivery, e.event, e.action, e.repo, e.issue, e.comment_id, e.author, e.title, e.body,
    e.created_at, e.updated_at, now(), text, e.parent_id ?? null, e.bot_actor ?? null).length > 0
    if (stored) for (const w of [...waiters]) w()
    log(`webhook ${source === 'linear' ? 'linear:' : ''}${event}.${e.action ?? '-'} ${e.repo ?? '-'}#${e.issue ?? '-'} delivery=${delivery} ${stored ? 'stored' : 'duplicate'}`)
    // Linear counts anything but 200 as a failed delivery.
    return json(stored && source === 'github' ? 201 : 200, { stored, duplicate: !stored })
  }

  async function subscriptions(req, url) {
    if (req.method === 'GET') {
      const p = url.searchParams
      const within = Number(p.get('active_within') ?? 900)
      const cutoff = new Date(Date.now() - within * 1000).toISOString()
      const repo = p.get('repo'), issue = p.has('issue') ? Number(p.get('issue')) : null
      const rows = db.all(`SELECT repo, issue, session, updated_at FROM subscriptions
        WHERE (? IS NULL OR repo = ?) AND (? IS NULL OR issue = ?) AND updated_at >= ? ORDER BY repo, issue, session`,
      repo, repo, issue, issue, cutoff)
      return json(200, { subscriptions: rows })
    }
    const b = await readJson(req)
    if (typeof b.repo !== 'string' || !Number.isInteger(b.issue) || typeof b.session !== 'string' || !b.session) {
      throw new HttpError(400, 'repo (string), issue (integer), session (string) required')
    }
    if (req.method === 'PUT') {
      db.all(`INSERT INTO subscriptions (repo, issue, session, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (repo, issue, session) DO UPDATE SET updated_at = excluded.updated_at`, b.repo, b.issue, b.session, now())
      return json(200, { ok: true })
    }
    if (req.method === 'DELETE') {
      db.all('DELETE FROM subscriptions WHERE repo = ? AND issue = ? AND session = ?', b.repo, b.issue, b.session)
      return json(200, { ok: true })
    }
    throw new HttpError(405, 'method not allowed')
  }

  async function handle(req) {
    const url = new URL(req.url)
    const route = `${req.method} ${url.pathname}`

    if (route === 'GET /healthz') return json(200, { ok: true })

    if (route === 'POST /webhook/github') return webhook(req, 'github')
    if (route === 'POST /webhook/linear') {
      if (!linearSecret) throw new HttpError(404, 'Linear webhooks are not configured (LINEAR_WEBHOOK_SECRET)')
      return webhook(req, 'linear')
    }

    if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'not found')
    if (!safeEqual(req.headers.get('authorization'), bearer)) throw new HttpError(401, 'unauthorized')

    if (route === 'GET /api/cursor') return json(200, { seq: maxSeq() })

    if (route === 'GET /api/events') {
      const p = url.searchParams
      const filter = {}
      for (const k of ['repo', 'issue', 'event', 'action', 'author']) if (p.has(k)) filter[k] = p.getAll(k).length > 1 ? p.getAll(k) : p.get(k)
      return longPoll(req, { since: p.get('since'), timeout: p.get('timeout'), limit: p.get('limit'), filter, include_payload: p.get('include_payload') === '1' })
    }

    if (route === 'POST /api/events/query') return longPoll(req, await readJson(req))

    const one = url.pathname.match(/^\/api\/events\/(\d+)$/)
    if (req.method === 'GET' && one) {
      const [row] = db.all(`SELECT ${SUMMARY_COLS}, payload FROM events WHERE seq = ?`, Number(one[1]))
      if (!row) throw new HttpError(404, 'no such event')
      row.payload = JSON.parse(row.payload)
      return json(200, row)
    }

    if (url.pathname === '/api/subscriptions') return subscriptions(req, url)

    throw new HttpError(404, 'not found')
  }

  return async req => {
    try {
      return await handle(req)
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500
      if (status === 500) log(`error ${req.method} ${req.url}: ${err.stack ?? err}`)
      return json(status, { error: status === 500 ? 'internal error' : err.message })
    }
  }
}
