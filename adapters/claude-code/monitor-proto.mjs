// The local protocol between the issue-channel plugin's monitor (monitor.mjs, owns the engine) and its MCP server
// (mcp.mjs, the tools): newline-delimited JSON over a unix socket named after the Claude Code session id.
//   request  {"op": "call", "name": "<tool>", "args": {…}} | {"op": "rebind", "agent_id": "cc:<id>"} | {"op": "status"}
//   response {"ok": true, "result": …} | {"ok": false, "error": "…"}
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

// Serve requests on `sock`: `handle(msg)` returns the result or throws. Resolves with the listening server.
export function serve(sock, handle) {
  const server = net.createServer(c => {
    let buf = ''
    c.on('data', async d => {
      buf += d
      const i = buf.indexOf('\n')
      if (i < 0) return
      const line = buf.slice(0, i); buf = ''
      let res
      try { res = { ok: true, result: await handle(JSON.parse(line)) } } catch (e) { res = { ok: false, error: e.message } }
      c.end(JSON.stringify(res) + '\n')
    })
    c.on('error', () => {})
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(sock, () => { server.off('error', reject); resolve(server) })
  })
}
