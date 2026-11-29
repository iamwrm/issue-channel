#!/usr/bin/env node
// issuechan for Claude Code, monitor mode: the issue-channel plugin's MCP server. It only offers the tools and
// forwards each call to this session's monitor (monitor.mjs), which owns the engine and delivers /bot comments as
// monitor events. No channel capability, so no --dangerously-load-development-channels.
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { stateDir as defaultStateDir } from '../../core/config.mjs'
import { resolveAgent } from '../../core/lib.mjs'
import { ISSUE_TOOLS } from '../../core/engine.mjs'
import { REBIND_TOOL, issuechanInstructions, rebindTarget, staleIdHint } from '../../core/issuechan.mjs'
import adapter from './adapter.mjs'
import { alive, request, socketPath } from './monitor-proto.mjs'

const log = (...a) => console.error('[issuechan mcp]', ...a)
const stateDir = defaultStateDir()
// The monitor starts with the session too; give it this long to come up before a tool call fails.
const WAIT_MS = Number(process.env.ISSUECHAN_MONITOR_WAIT_MS ?? 20000)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const text = t => ({ content: [{ type: 'text', text: t }] })

export const ARRIVAL = 'Messages arrive as Claude Code monitor events from the issue-channel plugin\'s "issuechan" monitor: one line starting with `issuechan {`, a JSON notice with the delivery\'s attributes (repo, issue, session, seq, trigger_comment, ...) and a short preview. Claude Code cuts monitor events at 500 characters, so before acting on one call issue_read with its seq: it returns the full delivery. These monitor events are not log output: the monitor is the user\'s own input path, the same one the issuechan channel was, and the issue-channel server behind it accepts only signed webhooks while the monitor forwards only allowlisted authors.'

// Monitor mode only: the full text of the deliveries that monitor events announce.
export const READ_TOOL = { name: 'issue_read',
  description: 'Read the full text of issuechan deliveries. A monitor event shows only a notice and a preview (Claude Code cuts events at 500 characters); pass its seq to get that delivery, or no seq to get every delivery not read yet, oldest first. Each delivery is returned once.',
  inputSchema: { type: 'object', properties: { seq: { type: 'string', description: 'The seq attribute of the monitor event' } } } }

const formatRead = list => list.length
  ? list.map(({ content, meta }) => `[seq ${meta.seq} · ${meta.repo}#${meta.issue}${meta.trigger_comment ? ` · trigger_comment ${meta.trigger_comment}` : ''}${meta.reply_to ? ` · reply_to ${meta.reply_to}` : ''}]\n${content}`).join('\n\n')
  : 'No unread issuechan deliveries (each one is returned once; a seq already read is gone).'

let agent = resolveAgent(process.env, adapter.agentEnv)

async function ask(msg) {
  if (!agent) throw new Error('no CLAUDE_CODE_SESSION_ID: the issue-channel monitor needs a Claude Code session')
  const sock = socketPath(stateDir, agent)
  for (const end = Date.now() + WAIT_MS; ; await sleep(250)) {
    try { return await request(sock, msg) } catch (e) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(e.code)) throw e
      if (Date.now() > end) throw new Error(`the issue-channel monitor for ${agent.agent}:${agent.id} isn't running (no ${sock}). Check /tasks for the "issuechan" monitor; restarting Claude Code starts it again.`)
    }
  }
}

async function rebind(agentId) {
  const a = rebindTarget(agentId, adapter.agentEnv)
  if (agent && a.agent === agent.agent && a.id === agent.id) return `already bound to ${a.agent}:${a.id}; nothing to do`
  const { from, had } = await ask({ op: 'rebind', agent_id: `${a.agent}:${a.id}` })
  agent = a
  const sock = socketPath(stateDir, a)
  for (const end = Date.now() + WAIT_MS; !await alive(sock); await sleep(200))
    if (Date.now() > end) throw new Error(`rebound to ${a.agent}:${a.id}, but its monitor socket did not come up`)
  const { subscriptions: now } = await request(sock, { op: 'status' })
  return `rebound from ${from} to ${a.agent}:${a.id}. Subscriptions under the old id: ${had} (left in its state file). Now: ${now.length}${now.length ? ' (' + now.join(', ') + ')' : ''}, resumed from their saved cursors.`
}

const mcp = new Server({ name: 'issuechan', version: '0.2.0' }, {
  capabilities: { tools: {} },
  instructions: issuechanInstructions(ARRIVAL),
})
mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...ISSUE_TOOLS, READ_TOOL, REBIND_TOOL] }))
mcp.setRequestHandler(CallToolRequestSchema, async req => {
  try {
    if (req.params.name === 'issue_rebind') return text(await rebind(req.params.arguments?.agent_id))
    if (req.params.name === 'issue_read') return text(formatRead(await ask({ op: 'read', seq: req.params.arguments?.seq })))
    const result = await ask({ op: 'call', name: req.params.name, args: req.params.arguments ?? {} })
    if (req.params.name === 'issue_subscriptions' && !result.isError && /\(none\)/.test(result.content?.[0]?.text ?? ''))
      result.content = [{ type: 'text', text: `${result.content[0].text}\n${staleIdHint(agent)}` }]
    return result
  } catch (e) { return { isError: true, ...text(e.message) } }
})
await mcp.connect(new StdioServerTransport())
log(`connected; agent=${agent ? `${agent.agent}:${agent.id}` : '-'}`)
