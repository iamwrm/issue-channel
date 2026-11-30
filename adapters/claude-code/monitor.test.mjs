// Integration tests for the issue-channel plugin's Claude Code parts, started the way the plugin starts them: run.sh
// with go/bin/issuechan-{monitor,mcp}, which run step.mjs per event batch and per tool call. Against the real server
// (in-memory db); no GitHub calls. Skipped when the binaries aren't built (sh run.sh builds them if Go is installed).
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { KEY, REPO, sleep, until, startServer } from '../testkit.mjs'
import { EVENT_PREFIX, alive, eventLine, request, socketPath } from './monitor-proto.mjs'

const here = f => fileURLToPath(new URL(f, import.meta.url))
const RUN = here('./run.sh')
const built = fs.existsSync(here('./go/bin/issuechan-monitor')) && fs.existsSync(here('./go/bin/issuechan-mcp'))
const skip = !built && 'go/bin is not built (sh adapters/claude-code/run.sh mcp builds it when Go is installed)'
const IMPL_ENV = { ISSUECHAN_NODE: process.execPath, ISSUECHAN_POLL_TIMEOUT_S: '5' }
let t
before(async () => { t = await startServer() })
after(() => t.close())

const env = id => ({ PATH: process.env.PATH, HOME: process.env.HOME, ISSUECHAN_URL: t.base, ISSUECHAN_API_KEY: KEY, ISSUECHAN_STATE_DIR: t.stateDir,
  ISSUECHAN_ALLOWED_AUTHORS: 'me', ISSUECHAN_REACTION: '', ISSUECHAN_DONE_REACTION: '', CLAUDE_CODE_SESSION_ID: id })

// What Claude Code does with a plugin monitor: run the command and turn each stdout line into an event.
function monitor(id, { extra = {} } = {}) {
  const p = spawn('sh', [RUN, 'monitor'], { env: { ...env(id), ...IMPL_ENV, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] })
  const events = [], lines = []
  let buf = '', err = ''
  p.stdout.on('data', d => {
    buf += d
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      const line = buf.slice(0, i); lines.push(line)
      if (line.startsWith(EVENT_PREFIX)) events.push(JSON.parse(line.slice(EVENT_PREFIX.length)))
    }
  })
  p.stderr.on('data', d => { err += d })
  const sock = socketPath(t.stateDir, { agent: 'cc', id })
  return { p, events, lines, sock, stderr: () => err, up: () => until(() => alive(sock), 10000), // ready = answers status, not just a socket file
    close: () => new Promise(r => { if (p.exitCode !== null) return r(); p.once('exit', r); p.kill('SIGTERM') }) }
}
test('eventLine: one line under 500 characters (Claude Code cuts events there): attributes, where to read it, a preview', () => {
  const short = eventLine({ content: 'a\nb', meta: { repo: REPO, issue: '9', seq: '7', trigger_comment: '5' } })
  assert.equal(short, 'issuechan {"repo":"o/r","issue":"9","seq":"7","trigger_comment":"5","read":"issue_read seq=7","preview":"a b"}\n')
  for (const body of ['x'.repeat(5000), '"\\'.repeat(2000), 'ü日本'.repeat(800)]) {
    const line = eventLine({ content: body, meta: { repo: REPO, issue: '9', seq: '8', trigger_comment: '5' } })
    assert.ok(line.length <= 481, `${line.length} characters`)
    const ev = JSON.parse(line.slice(EVENT_PREFIX.length))
    assert.equal(ev.read, 'issue_read seq=8'); assert.match(ev.preview, /…$/)
  }
})

const mcp = (id, extra = {}) => t.start(RUN, { ...env(id), ...IMPL_ENV, ISSUECHAN_MONITOR_WAIT_MS: '3000', ...extra }, { command: 'sh', args: [RUN, 'mcp'] })

test('a /bot is one monitor event line; the tools work through the plugin MCP server, which has no channel capability', { skip }, async () => {
  const id = crypto.randomUUID()
  const m = monitor(id)
  const c = await mcp(id)
  try {
    assert.ok(await m.up(), 'the monitor serves its socket')
    assert.equal(c.client.getServerCapabilities().experimental, undefined, 'no claude/channel capability: no dev-channel flag needed')
    assert.match(c.client.getInstructions(), /Messages arrive as Claude Code monitor events .*issuechan \{/)
    const sub = await c.call('issue_subscribe', { repo: REPO, issue: 11 })
    assert.match(sub, /subscribed to o\/r#11/)
    assert.match(sub, /listener=listening/, 'the monitor reports its first query, not "starting"')
    const cid = await t.comment(11, '/bot hello\nsecond line')
    assert.ok(await until(() => m.events.length === 1), 'delivered as a monitor event')
    const ev = m.events[0]
    assert.equal(ev.trigger_comment, String(cid))
    assert.equal(ev.repo, REPO); assert.equal(ev.issue, '11'); assert.equal(ev.is_request, 'true')
    assert.equal(ev.read, `issue_read seq=${ev.seq}`)
    assert.match(ev.preview, /\/bot hello second line/)
    assert.equal(m.lines.filter(l => l.startsWith(EVENT_PREFIX)).length, 1, 'a multi-line delivery is still one line')
    const full = await c.call('issue_read', { seq: ev.seq })
    assert.match(full, new RegExp(`^\\[seq ${ev.seq} · o/r#11 · trigger_comment ${cid}\\]\\n`))
    assert.match(full, /\/bot hello\nsecond line/, 'the full delivery, newlines kept')
    assert.match(await c.call('issue_read', { seq: ev.seq }), /No unread issuechan deliveries/, 'returned once')
    const cid2 = await t.comment(11, '/bot numeric seq')
    assert.ok(await until(() => m.events.length === 2))
    assert.match(await c.call('issue_read', { seq: Number(m.events[1].seq) }), /\/bot numeric seq/, 'a numeric seq works too')
    assert.equal(m.events[1].trigger_comment, String(cid2))
    assert.match(await c.call('issue_subscriptions', {}), /o\/r#11 .*listener=listening/)
    await c.call('issue_unsubscribe', { repo: REPO, issue: 11 })
  } finally { await c.close(); await m.close() }
})

test('a long delivery: the notice stays under 500 characters and issue_read returns all of it, even after a restart', { skip }, async () => {
  const id = crypto.randomUUID()
  let m = monitor(id)
  const c = await mcp(id)
  try {
    assert.ok(await m.up())
    await c.call('issue_subscribe', { repo: REPO, issue: 15 })
    const long = '/bot ' + 'long request. '.repeat(400) + 'THE END'
    await t.comment(15, long)
    assert.ok(await until(() => m.events.length === 1))
    assert.ok(m.lines[0].length <= 480, `notice is ${m.lines[0].length} characters`)
    const seq = m.events[0].seq
    await m.close()
    m = monitor(id) // a restart before the session read it: the inbox file is still there
    assert.ok(await m.up())
    const full = await c.call('issue_read', {})
    assert.match(full, new RegExp(`^\\[seq ${seq} `)); assert.match(full, /THE END/)
    await c.call('issue_unsubscribe', { repo: REPO, issue: 15 })
  } finally { await c.close(); await m.close() }
})

test('the monitor resumes saved subscriptions from their cursors at start', { skip }, async () => {
  const id = crypto.randomUUID()
  const { seq } = await t.api('GET', '/api/cursor')
  fs.writeFileSync(path.join(t.stateDir, `cc-${id}.json`), JSON.stringify({ session: 'default', subs: { [`${REPO}#12`]: { repo: REPO, issue: 12, flushed: seq, open: [] } } }))
  const missed = await t.comment(12, '/bot posted while the session was down')
  const m = monitor(id)
  try {
    assert.ok(await until(() => m.events.length === 1), 'the backlog is delivered')
    assert.equal(m.events[0].trigger_comment, String(missed))
  } finally { await m.close() }
})

test('issue_rebind moves the monitor to the real session id (TUI /resume) and resumes that id\'s subscriptions', { skip }, async () => {
  const fresh = crypto.randomUUID(), real = crypto.randomUUID()
  const { seq } = await t.api('GET', '/api/cursor')
  fs.writeFileSync(path.join(t.stateDir, `cc-${real}.json`), JSON.stringify({ session: 'default', subs: { [`${REPO}#13`]: { repo: REPO, issue: 13, flushed: seq, open: [] } } }))
  const missed = await t.comment(13, '/bot posted while the monitor was on the wrong id')
  const m = monitor(fresh)
  const c = await mcp(fresh)
  try {
    assert.ok(await m.up())
    assert.match(await c.call('issue_subscriptions', {}), new RegExp(`channel session: cc:${fresh}.*issue_rebind`, 's'))
    assert.match(await c.call('issue_rebind', { agent_id: 'bogus' }), /agent_id must be/)
    assert.match(await c.call('issue_rebind', { agent_id: `cc:${real}` }), new RegExp(`rebound from cc:${fresh} to cc:${real}.*Now: 1 \\(o/r#13\\)`, 's'))
    assert.ok(await until(() => m.events.length === 1), 'the /bot posted meanwhile is delivered')
    assert.equal(m.events[0].trigger_comment, String(missed))
    assert.ok(!fs.existsSync(socketPath(t.stateDir, { agent: 'cc', id: fresh })), 'the old socket is gone')
    assert.match(await c.call('issue_subscriptions', {}), /o\/r#13/, 'tool calls follow the rebind')
    assert.match(await c.call('issue_rebind', { agent_id: `cc:${real}` }), /nothing to do/)
    await c.call('issue_unsubscribe', { repo: REPO, issue: 13 })
  } finally { await c.close(); await m.close() }
})

test('the old channel server stays idle while a monitor owns the session, so it cannot take its deliveries', { skip }, async () => {
  const id = crypto.randomUUID()
  const m = monitor(id)
  try {
    assert.ok(await m.up())
    const old = await t.start(here('./channel.mjs'), { ...env(id), ISSUECHAN_RESUME_DELAY_MS: '200' })
    const c = await mcp(id)
    try {
      assert.match(await old.call('issue_subscribe', { repo: REPO, issue: 14 }), /monitor owns session cc:.*claude mcp remove issuechan -s user/)
      await c.call('issue_subscribe', { repo: REPO, issue: 14 })
      await t.comment(14, '/bot only the monitor gets this')
      assert.ok(await until(() => m.events.length === 1))
      await sleep(500)
      assert.equal(old.got.length, 0, 'no channel notification from the old server')
      await c.call('issue_unsubscribe', { repo: REPO, issue: 14 })
    } finally { await c.close(); await old.close() }
  } finally { await m.close() }
})

test('a server it cannot reach reads "retrying (…)", not a bare false', { skip }, async () => {
  const id = crypto.randomUUID()
  fs.writeFileSync(path.join(t.stateDir, `cc-${id}.json`), JSON.stringify({ session: 'default', subs: { [`${REPO}#16`]: { repo: REPO, issue: 16, flushed: 0, open: [] } } }))
  const m = monitor(id, { extra: { ISSUECHAN_URL: 'http://127.0.0.1:9' } })
  try {
    assert.ok(await m.up())
    let s
    assert.ok(await until(async () => /^retrying \(.+\), next try in \d/.test((s = await request(m.sock, { op: 'status' })).listeners[`${REPO}#16`])), JSON.stringify(s))
    assert.deepEqual(s.connected, [])
  } finally { await m.close() }
})

test('a tool call without a running monitor says so instead of hanging', { skip }, async () => {
  const c = await mcp(crypto.randomUUID(), { ISSUECHAN_MONITOR_WAIT_MS: '300' })
  try { assert.match(await c.call('issue_subscriptions', {}), /issue-channel monitor for cc:.* isn't running/) } finally { await c.close() }
})

test('two monitors for the same id: one owns it, the other waits and takes over when the first is gone', { skip }, async () => {
  const id = crypto.randomUUID()
  const fast = { ISSUECHAN_MONITOR_RETRY_MS: '200' }
  const a = monitor(id, { extra: fast }), b = monitor(id, { extra: fast })
  try {
    assert.ok(await a.up() || await b.up(), 'someone serves the socket')
    assert.ok(await until(() => /another live owner/.test(a.stderr() + b.stderr())), 'the other one reports the live owner')
    const owner = (await request(a.sock, { op: 'status' })).owner_pid // the process Claude Code started
    const [first, second] = owner === a.p.pid ? [a, b] : [b, a]
    assert.equal(owner, first.p.pid)
    await first.close()
    let took
    for (const end = Date.now() + 4000; Date.now() < end && !took; await sleep(100))
      took = (await request(a.sock, { op: 'status' }).catch(() => ({}))).owner_pid === second.p.pid
    assert.ok(took, 'the waiting monitor takes over')
  } finally { await a.close(); await b.close() }
})

test('run.sh restarts a crashed issuechan-monitor (Claude Code does not)', { skip }, async () => {
  const id = crypto.randomUUID()
  const m = monitor(id)
  try {
    assert.ok(await m.up(), 'up')
    const { pid } = await request(m.sock, { op: 'status' })
    process.kill(pid, 'SIGKILL')
    let next
    for (const end = Date.now() + 8000; Date.now() < end && !next; await sleep(200)) {
      const s = await request(m.sock, { op: 'status' }).catch(() => null)
      if (s && s.pid !== pid) next = s.pid
    }
    assert.ok(next, `a new issuechan-monitor answers after the crash (stderr: ${m.stderr().slice(-300)})`)
    assert.equal(m.p.exitCode, null, 'run.sh is still running')
  } finally { await m.close() }
})

test('go test ./... (when Go is installed)', async t => {
  const go = [process.env.GO, path.join(process.env.HOME ?? '', '.local/go/bin/go'), '/usr/local/go/bin/go', '/opt/homebrew/bin/go']
    .find(g => g && fs.existsSync(g)) ?? (spawnSync('sh', ['-c', 'command -v go'], { encoding: 'utf8' }).stdout.trim() || null)
  if (!go) return t.skip('no Go')
  const r = spawnSync(go, ['test', './...'], { cwd: here('./go'), encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
})

test('go/cmd/issuechan-mcp/spec.json is generated by gen-spec.mjs and current', () => {
  const r = spawnSync(process.execPath, [here('./gen-spec.mjs'), '--check'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
})
