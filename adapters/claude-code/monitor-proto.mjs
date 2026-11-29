// What the issue-channel plugin's parts share, on the node side: the monitor event line and inbox that step.mjs
// writes, and the socket the Go monitor (go/cmd/issuechan-monitor) serves, newline-delimited JSON:
//   request  {"op": "call", "name": "<tool>", "args": {…}} | {"op": "read", "seq": "…"} | {"op": "rebind", "agent_id": "cc:<id>"} | {"op": "status"}
//   response {"ok": true, "result": …} | {"ok": false, "error": "…"}
// adapter.mjs uses alive() so the old channel server stays out of a monitor-owned session.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

// Every monitor event line starts with this, so Claude (and the instructions) can tell issuechan events apart.
export const EVENT_PREFIX = 'issuechan '

// Claude Code keeps only the first 500 characters of a monitor event (the rest becomes "...(truncated)"; seen in
// 2.1.332), so the event is a notice: the delivery's attributes, a preview, and where to read it in full
// (issue_read, from the inbox file the monitor wrote first). Kept under `limit` characters.
export const EVENT_LIMIT = 480
export function eventLine({ content, meta }, limit = EVENT_LIMIT) {
  const attrs = { ...meta, read: `issue_read seq=${meta.seq}` }
  const flat = content.replace(/\s+/g, ' ').trim()
  const build = n => EVENT_PREFIX + JSON.stringify({ ...attrs, preview: n < flat.length ? flat.slice(0, Math.max(0, n - 1)) + '…' : flat })
  let n = flat.length, line = build(n)
  // Escapes make the JSON longer than the text: shrink until it fits.
  while (line.length > limit && n > 0) { n = Math.max(0, n - Math.max(1, line.length - limit)); line = build(n) }
  return line + '\n'
}

// The full deliveries, one file per seq, written before the notice is printed and removed once issue_read returns it.
export const inboxDir = (stateDir, agent) => path.join(stateDir, `${agent.agent}-${agent.id}.inbox`)

// Write a delivery to the inbox (atomically) before its notice is printed, so a crash in between loses nothing.
export function writeInbox(stateDir, agent, payload) {
  const dir = inboxDir(stateDir, agent)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const f = path.join(dir, `${payload.meta.seq}.json`)
  fs.writeFileSync(f + '.tmp', JSON.stringify(payload), { mode: 0o600 })
  fs.renameSync(f + '.tmp', f)
}

export const socketPath = (stateDir, agent) => path.join(stateDir, `${agent.agent}-${agent.id}.sock`)

// One request on a fresh connection; rejects with ECONNREFUSED/ENOENT when no monitor listens there.
export function request(sock, msg, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const c = net.connect(sock)
    let buf = ''
    const timer = setTimeout(() => { c.destroy(); reject(new Error(`no answer from the issue-channel monitor in ${timeoutMs / 1000} s`)) }, timeoutMs)
    c.on('connect', () => c.write(JSON.stringify(msg) + '\n'))
    c.on('data', d => {
      buf += d
      const i = buf.indexOf('\n')
      if (i < 0) return
      clearTimeout(timer); c.end()
      try {
        const res = JSON.parse(buf.slice(0, i))
        res.ok ? resolve(res.result) : reject(new Error(res.error))
      } catch (e) { reject(e) }
    })
    c.on('error', e => { clearTimeout(timer); reject(e) })
  })
}

// Whether a live monitor answers on this socket (a stale file left by a crash does not count).
export async function alive(sock) {
  try { await request(sock, { op: 'status' }, { timeoutMs: 2000 }); return true } catch { return false }
}
