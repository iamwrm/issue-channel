#!/usr/bin/env node
// issue-channel server for Node (>= 24, node:sqlite): the same core as the Cloudflare Worker (app.mjs),
// served over node:http. Used for local development and by the tests; the deployment is worker/.
import { pathToFileURL } from 'node:url'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { createHandler } from './app.mjs'

export { extract, extractLinear, compileFilter, verifySignature, verifyLinearSignature } from './app.mjs'

// node:sqlite behind the `db` interface that app.mjs expects.
export function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
  const stmts = new Map()
  return {
    exec: sql => db.exec(sql),
    all: (sql, ...params) => {
      let s = stmts.get(sql)
      if (!s) stmts.set(sql, s = db.prepare(sql))
      return s.all(...params)
    },
    close: () => db.close(),
  }
}

// A node:http handler around the fetch-style core. A closed connection aborts the request (ends a long poll).
export function createApp(options) {
  const handler = createHandler(options)
  return async (req, res) => {
    const ac = new AbortController()
    res.on('close', () => ac.abort())
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Readable.toWeb(req)
    const request = new Request(new URL(req.url, `http://${req.headers.host ?? 'localhost'}`), {
      method: req.method, headers: req.headers, body, duplex: 'half', signal: ac.signal,
    })
    const response = await handler(request)
    if (res.destroyed) return
    const out = Buffer.from(await response.arrayBuffer())
    res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json', 'content-length': out.length })
    res.end(out)
  }
}

function requireEnv(name) {
  const v = process.env[name]
  if (!v || v.length < 32) {
    console.error(`${name} must be set (at least 32 characters)`)
    process.exit(2)
  }
  return v
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const db = openDb(process.env.DB_PATH ?? path.join(process.env.HOME ?? '.', '.local/share/issue-channel/events.db'))
  const app = createApp({ db, webhookSecret: requireEnv('WEBHOOK_SECRET'), apiKey: requireEnv('API_KEY'), linearSecret: process.env.LINEAR_WEBHOOK_SECRET || null })
  const port = Number(process.env.PORT ?? 8787)
  const host = process.env.HOST ?? '127.0.0.1'
  const server = http.createServer(app)
  server.requestTimeout = 0
  server.listen(port, host, () => console.error(`issue-channel listening on ${host}:${port}`))
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(); db.close(); process.exit(0) })
}
