#!/usr/bin/env node
// issuechan for Claude Code, monitor mode: the issue-channel plugin's monitor (started by Claude Code with the
// session, run through run.sh, which restarts it if it crashes). It owns this session's issue engine: the long poll,
// cursors, state file and 👀. Each delivery is ONE stdout line, which Claude Code turns into a monitor event:
//   issuechan {"repo": "...", "issue": "...", "seq": "...", "trigger_comment": "...", ..., "read": "issue_read seq=...", "preview": "..."}
// Claude Code shows only the first 500 characters of an event, so the line is a notice (attributes, a preview, and
// "read": "issue_read seq=<n>"); the full delivery is written to the inbox first and issue_read returns it.
// The plugin's MCP server (mcp.mjs) sends tool calls here over the socket in monitor-proto.mjs.
import fs from 'node:fs'
import { stateDir as defaultStateDir } from '../../core/config.mjs'
import { resolveAgent } from '../../core/lib.mjs'
import { createIssueEngine } from '../../core/engine.mjs'
import { rebindTarget } from '../../core/issuechan.mjs'
import adapter from './adapter.mjs'
import path from 'node:path'
import { alive, eventLine, inboxDir, serve, socketPath } from './monitor-proto.mjs'

const log = (...a) => console.error('[issuechan monitor]', ...a)
const stateDir = defaultStateDir()
const RETRY_MS = Number(process.env.ISSUECHAN_MONITOR_RETRY_MS ?? 10000)

// Claude Code reads stdout until the session ends; a closed pipe means the session is gone.
process.stdout.on('error', e => { log(`stdout closed (${e.code}); exiting`); process.exit(0) })

// Durable first (the inbox file), then the notice. A crash in between leaves the delivery readable with issue_read.
async function deliver(payload) {
  const dir = inboxDir(stateDir, agent)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const f = path.join(dir, `${payload.meta.seq}.json`)
  fs.writeFileSync(f + '.tmp', JSON.stringify(payload), { mode: 0o600 })
  fs.renameSync(f + '.tmp', f)
  await new Promise((resolve, reject) => process.stdout.write(eventLine(payload), e => e ? reject(e) : resolve()))
}

// The full deliveries not read yet (or only `seq`), oldest first; each one returned is removed from the inbox.
function readInbox(seq) {
  const dir = inboxDir(stateDir, agent)
  let names = []
  try { names = fs.readdirSync(dir).filter(n => /^\d+\.json$/.test(n)) } catch (e) { if (e.code !== 'ENOENT') throw e }
  if (seq != null && seq !== '') names = names.filter(n => n === `${Number(seq)}.json`)
  names.sort((a, b) => parseInt(a) - parseInt(b))
  return names.map(n => {
    const p = path.join(dir, n), d = JSON.parse(fs.readFileSync(p, 'utf8'))
    fs.rmSync(p, { force: true })
    return d
  })
}

let agent = resolveAgent(process.env, adapter.agentEnv)
let engine, server, queue = Promise.resolve()
const serialized = fn => { const r = queue.then(fn); queue = r.catch(() => {}); return r }

function newEngine(a) {
  return createIssueEngine({ agent: a, stateDir, deliver, log,
    replyFooter: () => adapter.replyFooter({ agent: a }),
    onNoCompact: request => adapter.noCompact(request, { log }) })
}

async function handle(msg) {
  if (msg.op === 'status') return { agent: `${agent.agent}:${agent.id}`, pid: process.pid, subscriptions: engine ? engine.getStatus().subscriptions.map(s => `${s.repo}#${s.issue}`) : [] }
  if (!engine) throw new Error('the issue-channel monitor is switching sessions; try again in a moment')
  if (msg.op === 'read') return readInbox(msg.seq)
  if (msg.op === 'call') return serialized(() => engine.callTool(msg.name, msg.args ?? {}))
  if (msg.op === 'rebind') return serialized(() => rebind(msg.agent_id))
  throw new Error(`unknown op ${msg.op}`)
}

// One owner per session id: an exclusive lock file holding the owner's pid. A lock whose pid is gone is stale (a crash).
const lockPath = a => socketPath(stateDir, a).replace(/\.sock$/, '.lock')
function tryLock(a) {
  const lock = lockPath(a)
  try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 }); return true } catch (e) { if (e.code !== 'EEXIST') throw e }
  const pid = Number(fs.readFileSync(lock, 'utf8'))
  try { process.kill(pid, 0); return pid === process.pid } catch (e) { if (e.code === 'EPERM') return false }
  fs.rmSync(lock, { force: true }) // stale: take it on the next try
  return tryLock(a)
}
const unlock = a => { try { if (Number(fs.readFileSync(lockPath(a), 'utf8')) === process.pid) fs.rmSync(lockPath(a)) } catch {} }

// Take this agent's lock, listen on its socket and start its engine (which resumes its saved subscriptions). Another
// live owner of the same id (the same conversation still open in another window) wins: wait for it to go away.
async function own(a) {
  const sock = socketPath(stateDir, a)
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  while (!tryLock(a)) { log(`${a.agent}:${a.id} has another live owner; retrying in ${RETRY_MS / 1000} s`); await new Promise(r => setTimeout(r, RETRY_MS)) }
  fs.rmSync(sock, { force: true })
  server = await serve(sock, handle)
  fs.chmodSync(sock, 0o600)
  engine = newEngine(a)
  await engine.start()
  log(`owning ${a.agent}:${a.id} (${engine.getStatus().subscriptions.length} subscription(s)) on ${sock}`)
}

async function release() {
  const sock = server && socketPath(stateDir, agent)
  await engine?.stop(); engine = undefined
  await new Promise(r => server ? server.close(() => r()) : r()); server = undefined
  if (sock) fs.rmSync(sock, { force: true })
  unlock(agent)
}

async function rebind(agentId) {
  const a = rebindTarget(agentId, adapter.agentEnv)
  if (a.agent === agent.agent && a.id === agent.id) return `already bound to ${a.agent}:${a.id}; nothing to do`
  if (await alive(socketPath(stateDir, a)) || !tryLock(a)) throw new Error(`another live session already owns ${a.agent}:${a.id}; close it first`)
  unlock(a) // taken again by own() after the switch; this only checked that nobody else holds it
  const from = `${agent.agent}:${agent.id}`, had = engine.getStatus().subscriptions.length
  // Answer first, then switch: this request arrived on the socket that is about to close.
  setImmediate(() => serialized(async () => {
    await release()
    agent = a
    log(`rebound from ${from} to ${a.agent}:${a.id}`)
    await own(a)
  }).catch(e => log(`rebind: ${e.message}`)))
  return { from, to: `${a.agent}:${a.id}`, had }
}

if (!agent) {
  log('no CLAUDE_CODE_SESSION_ID: this Claude Code is too old for monitors, or this is not a Claude Code session')
  process.exit(0)
}
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { void release().finally(() => process.exit(0)) })
process.on('exit', () => unlock(agent))
await own(agent)
