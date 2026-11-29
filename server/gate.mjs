// Edge gate for the Cloudflare Worker: it runs in the stateless Worker, in front of the single Durable
// Object, and rejects what the core would reject anyway (unknown routes, oversized or unsigned webhooks,
// API calls without the key). So a flood of junk scales out across Worker isolates and never queues up
// in the one Durable Object that holds the event log and the long polls. The core checks again (the Node
// server runs it without this gate).
import { safeEqual, verifySignature, verifyLinearSignature } from './app.mjs'

// GitHub and Linear webhook payloads stay well under this (an issue or comment body is at most 65 536
// characters); the core's own cap is 5 MB.
export const WEBHOOK_MAX_BODY = 1024 * 1024

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } })
const reject = (status, error) => json(status, { error })

// The whole body, or null once it passes `max` bytes (read as a stream, so a chunked body can't go past it).
async function readCapped(req, max) {
  if (Number(req.headers.get('content-length')) > max) return null
  if (!req.body) return new Uint8Array(0)
  const reader = req.body.getReader(), parts = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > max) { await reader.cancel().catch(() => {}); return null }
    parts.push(value)
  }
  const raw = new Uint8Array(size)
  let off = 0
  for (const p of parts) { raw.set(p, off); off += p.length }
  return raw
}

// Returns a Response to send back at once, or the Request to forward to the Durable Object.
export function createGate({ webhookSecret, apiKey, linearSecret = null, maxBody = WEBHOOK_MAX_BODY }) {
  if (!webhookSecret || !apiKey) throw new Error('webhookSecret and apiKey are required')
  const bearer = `Bearer ${apiKey}`
  return async req => {
    const { pathname } = new URL(req.url)
    if (pathname.startsWith('/api/')) {
      return safeEqual(req.headers.get('authorization'), bearer) ? req : reject(401, 'unauthorized')
    }
    if (pathname === '/healthz' && req.method === 'GET') return json(200, { ok: true })
    const source = req.method === 'POST' && { '/webhook/github': 'github', '/webhook/linear': 'linear' }[pathname]
    if (!source) return reject(404, 'not found')
    if (source === 'linear' && !linearSecret) return reject(404, 'Linear webhooks are not configured (LINEAR_WEBHOOK_SECRET)')
    const raw = await readCapped(req, maxBody)
    if (!raw) return reject(413, 'body too large')
    const ok = source === 'linear'
      ? await verifyLinearSignature(linearSecret, raw, req.headers.get('linear-signature'))
      : await verifySignature(webhookSecret, raw, req.headers.get('x-hub-signature-256'))
    if (!ok) return reject(401, 'bad signature')
    return new Request(req.url, { method: 'POST', headers: req.headers, body: raw })
  }
}
