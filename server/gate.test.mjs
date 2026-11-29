import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { createGate } from './gate.mjs'

const SECRET = 's'.repeat(40), KEY = 'k'.repeat(40), LINEAR = 'l'.repeat(40)
const gate = createGate({ webhookSecret: SECRET, apiKey: KEY, linearSecret: LINEAR, maxBody: 1000 })
const hmac = (s, b) => crypto.createHmac('sha256', s).update(b).digest('hex')
const req = (path, init) => new Request(`https://h.example${path}`, init)
const status = async r => { const out = await gate(r); return out instanceof Response ? out.status : 'forward' }

test('gate: API calls need the key and are forwarded untouched', async () => {
  assert.equal(await status(req('/api/cursor')), 401)
  assert.equal(await status(req('/api/cursor', { headers: { authorization: 'Bearer nope' } })), 401)
  const r = req('/api/events/query', { method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: '{}' })
  assert.equal(await gate(r), r)
})

test('gate: /healthz is answered without the Durable Object; other routes are 404', async () => {
  const h = await gate(req('/healthz'))
  assert.equal(h.status, 200)
  assert.deepEqual(await h.json(), { ok: true })
  for (const [p, m] of [['/', 'GET'], ['/webhook/github', 'GET'], ['/webhook/other', 'POST'], ['/healthz', 'POST']]) {
    assert.equal(await status(req(p, { method: m })), 404, `${m} ${p}`)
  }
  const off = createGate({ webhookSecret: SECRET, apiKey: KEY })
  assert.equal((await off(req('/webhook/linear', { method: 'POST', body: '{}' }))).status, 404)
})

test('gate: webhooks are forwarded only when signed, with the same body and headers', async () => {
  const body = JSON.stringify({ action: 'created' })
  assert.equal(await status(req('/webhook/github', { method: 'POST', body })), 401)
  assert.equal(await status(req('/webhook/github', { method: 'POST', body, headers: { 'x-hub-signature-256': 'sha256=' + hmac('wrong', body) } })), 401)
  const out = await gate(req('/webhook/github', { method: 'POST', body, headers: { 'x-hub-signature-256': 'sha256=' + hmac(SECRET, body), 'x-github-event': 'issue_comment' } }))
  assert.ok(out instanceof Request)
  assert.equal(await out.text(), body)
  assert.equal(out.headers.get('x-github-event'), 'issue_comment')
  assert.equal(await status(req('/webhook/linear', { method: 'POST', body, headers: { 'linear-signature': hmac(SECRET, body) } })), 401)
  assert.equal(await status(req('/webhook/linear', { method: 'POST', body, headers: { 'linear-signature': hmac(LINEAR, body) } })), 'forward')
})

test('gate: an oversized webhook is refused before its signature is checked, even without content-length', async () => {
  const big = 'x'.repeat(1001)
  assert.equal(await status(req('/webhook/github', { method: 'POST', body: big, headers: { 'x-hub-signature-256': 'sha256=' + hmac(SECRET, big) } })), 413)
  const chunked = new ReadableStream({ pull(c) { c.enqueue(new TextEncoder().encode('y'.repeat(400))); } })
  assert.equal(await status(req('/webhook/github', { method: 'POST', body: chunked, duplex: 'half' })), 413)
})
