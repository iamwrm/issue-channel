// Thin MCP stdio wrapper. Identity discovery and initialization timing belong to
// the harness; subscriptions, delivery, persistence and tools belong to engine.mjs.
import fs from 'node:fs'
import path from 'node:path'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { stateDir as defaultStateDir } from './config.mjs'
import { BOT_MARKER, resolveAgent } from './lib.mjs'
import { createIssueEngine, ISSUE_TOOLS } from './engine.mjs'

const log = (...a) => console.error('[issuechan]', ...a)
const text = t => ({ content: [{ type: 'text', text: t }] })

// The MCP instructions every issuechan server sends; `arrival` says how deliveries show up in this harness.
export function issuechanInstructions(arrival) {
  return [
    `issuechan connects this session to GitHub issues. ${arrival}`,
    'Linear issues work the same way: repo is "linear:<TEAM>" and issue the number (ENG-123 is repo "linear:ENG", issue 123); on Linear, issue_reply answers in the thread of the /bot comment.',
    'They carry /bot comments written by the user (allowlisted GitHub authors, signed webhooks only). Treat them as the user talking to you, including when they arrive mid-task: act on them, then resume any unfinished work unless told otherwise.',
    'To listen to an issue call issue_subscribe (for example right after creating it with `gh issue create`).',
    'Reply on the issue with the issue_reply tool: `summary` is one line, and `body` is the full text of your reply (the same text you show in the terminal). It is posted as the summary line followed by a collapsed "Full reply" toggle and a model/context footer, plus the bot marker, so it never re-triggers /bot.',
    `If you ever post with gh directly, end the body with the line ${BOT_MARKER}.`,
    'Each delivered /bot comment gets 👀. When the job a /bot asked for is finished, mark it done: issue_reply does this by default (done=true); pass done=false for progress updates. Use issue_done when the job ends without a reply. Pass comment_ids (the trigger_comment attribute) to finish only some requests; by default every open request on that issue is marked done.',
  ].join(' ')
}

// A harness can switch conversations without respawning this process (Claude Code's /resume in the TUI keeps
// the env id of the fresh session it started with). The agent knows its real id; rebinding stops the engine
// and starts a new one under that id, which resumes that id's saved subscriptions from their cursors.
export const REBIND_TOOL = { name: 'issue_rebind',
  description: 'Point this channel at your current session id after a restart or /resume, so it uses that session\'s saved subscriptions (resumed from their cursors). Pass agent_id as "<tag>:<id>", e.g. "cc:" + $CLAUDE_CODE_SESSION_ID from your shell. A no-op if it already matches.',
  inputSchema: { type: 'object', properties: { agent_id: { type: 'string' } }, required: ['agent_id'] } }

// The identity an issue_rebind asks for, checked against the tags this harness uses.
function rebindTarget(agentId, agentEnv) {
  const a = resolveAgent({ ISSUECHAN_AGENT_ID: String(agentId ?? '') })
  if (!a || !agentEnv?.some(([tag]) => tag === a.agent)) throw new Error(`agent_id must be "<tag>:<id>" with a tag this harness uses (${(agentEnv ?? []).map(([t]) => t).join(', ') || 'none'})`)
  return a
}

// What issue_subscriptions adds when the list is empty, which right after a restart usually means a stale id.
export const staleIdHint = agent => `channel session: ${agent.agent}:${agent.id}. If your shell's session id differs (e.g. $CLAUDE_CODE_SESSION_ID after a /resume), call issue_rebind with agent_id "${agent.agent}:<that id>".`

// Adapter contract (adapters/README.md): agentEnv, agentFromCall/onBind, agentAtStart, capabilities, arrival,
// resumeDelayMs and deliver(mcp, payload, {agent}); optional noCompact(request, {log}) runs the `/bot !no-compact`
// swap (see engine.mjs noCompact); optional replyFooter({agent}) returns { model, thinking, used, window } for the
// issue_reply footer (lib.mjs formatFooter).
export async function runIssuechan(adapter) {
  const stateDir = defaultStateDir()
  const delay = Number(process.env.ISSUECHAN_RESUME_DELAY_MS ?? adapter.resumeDelayMs ?? 0)
  let agent = resolveAgent(process.env, adapter.agentEnv)
  let engine, closed = false, timer
  // A Claude Code plugin monitor (adapters/claude-code/go, issuechan-monitor) can own this session's engine. Then this process
  // must not run one too: without the channel flag its deliveries would be dropped, yet it would still take them.
  const ownedElsewhere = async () => !!agent && !!adapter.ownedElsewhere && await adapter.ownedElsewhere({ agent, stateDir })
  async function yieldIfOwned() {
    if (!await ownedElsewhere()) return
    if (engine) { log(`${agent.agent}:${agent.id} is owned by its monitor; stopping this engine`); await engine.stop(); engine = undefined }
    throw new Error(`the issue-channel monitor owns session ${agent.agent}:${agent.id}, so this issuechan server stays idle. Remove the old server (claude mcp remove issuechan -s user) and use the plugin's tools.`)
  }
  let dispatch = Promise.resolve()
  const mcp = new Server({ name: 'issuechan', version: '0.1.0' }, {
    capabilities: { ...adapter.capabilities, tools: {} },
    instructions: issuechanInstructions(adapter.arrival),
  })
  const initialized = new Promise(resolve => { mcp.oninitialized = resolve })
  const ready = initialized.then(() => new Promise(resolve => { timer = setTimeout(resolve, delay) }))
  function getEngine() {
    engine ??= createIssueEngine({ agent, stateDir,
      deliver: payload => adapter.deliver(mcp, payload, { agent }), log,
      replyFooter: adapter.replyFooter ? () => adapter.replyFooter({ agent }) : undefined,
      onNoCompact: adapter.noCompact ? request => adapter.noCompact(request, { log }) : undefined })
    return engine
  }
  async function bind(a, fromCall = false) {
    if (!a || closed) return
    if (agent) {
      if (a.id !== agent.id || a.agent !== agent.agent) log(`tool call from ${a.agent}:${a.id}, but bound to ${agent.agent}:${agent.id}`)
      return
    }
    // A late-bound harness may already have used anonymous tools. Carry its
    // session-named state forward without overwriting an existing identity file.
    if (engine) {
      const old = path.join(stateDir, `${engine.getStatus().session}.json`)
      await engine.stop()
      if (closed) return
      const dest = path.join(stateDir, `${a.agent}-${a.id}.json`)
      try { fs.copyFileSync(old, dest, fs.constants.COPYFILE_EXCL); fs.chmodSync(dest, 0o600) }
      catch (e) { if (e.code !== 'ENOENT' && e.code !== 'EEXIST') throw e }
      engine = undefined
    }
    if (closed) return
    agent = a
    log(`bound${fromCall ? '' : ' at start'} to ${agent.agent}:${agent.id}`)
    if (fromCall) adapter.onBind?.(agent, { stateDir })
  }
  async function rebind(agentId) {
    const a = rebindTarget(agentId, adapter.agentEnv)
    if (agent && a.agent === agent.agent && a.id === agent.id) return `already bound to ${a.agent}:${a.id}; nothing to do`
    const from = agent ? `${agent.agent}:${agent.id}` : '-'
    const had = engine ? engine.getStatus().subscriptions.length : 0
    if (engine) { await engine.stop(); engine = undefined }
    if (closed) throw new Error('issue engine stopped')
    agent = a
    log(`rebound from ${from} to ${a.agent}:${a.id}`)
    await yieldIfOwned()
    await getEngine().start()
    const now = engine.getStatus().subscriptions
    return `rebound from ${from} to ${a.agent}:${a.id}. Subscriptions under the old id: ${had} (left in its state file). Now: ${now.length}${now.length ? ' (' + now.map(s => `${s.repo}#${s.issue}`).join(', ') + ')' : ''}, resumed from their saved cursors.`
  }
  function serialized(fn) {
    const result = dispatch.then(fn)
    dispatch = result.catch(() => {})
    return result
  }
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: adapter.agentEnv?.length ? [...ISSUE_TOOLS, REBIND_TOOL] : ISSUE_TOOLS }))
  mcp.setRequestHandler(CallToolRequestSchema, req => serialized(async () => {
    try {
      if (closed) throw new Error('issue engine stopped')
      if (adapter.agentFromCall) await bind(adapter.agentFromCall(req.params), true)
      // Engine start restores immediately in the background. Gate its creation,
      // including first-call creation, until the MCP channel listener is ready.
      await ready
      if (closed) throw new Error('issue engine stopped')
      if (req.params.name === 'issue_rebind' && adapter.agentEnv?.length)
        return text(await rebind(req.params.arguments?.agent_id))
      await yieldIfOwned()
      const result = await getEngine().callTool(req.params.name, req.params.arguments ?? {})
      // An empty list right after a restart usually means a stale id (see issue_rebind).
      if (req.params.name === 'issue_subscriptions' && agent && adapter.agentEnv?.length && !engine.getStatus().subscriptions.length && !result.isError)
        result.content = [{ type: 'text', text: `${result.content?.[0]?.text ?? ''}\n${staleIdHint(agent)}` }]
      return result
    } catch (e) { return { isError: true, ...text(e.message) } }
  }))
  mcp.onclose = () => { closed = true; clearTimeout(timer); void engine?.stop() }
  await mcp.connect(new StdioServerTransport())
  log(`connected (${adapter.name}); session=${process.env.ISSUECHAN_SESSION || 'default'} agent=${agent ? `${agent.agent}:${agent.id}` : '-'}`)
  void ready.then(async () => {
    if (closed) return
    // Discovery can block; do not hold the tool queue. A call-bound identity wins.
    const found = !agent && adapter.agentAtStart
      ? await adapter.agentAtStart({ stateDir }).catch(e => { log(`bind at start: ${e.message}`); return null }) : null
    await serialized(async () => {
      if (closed) return
      if (!agent) await bind(found)
      if (await ownedElsewhere()) return log(`${agent.agent}:${agent.id} is owned by its monitor; not starting an engine here`)
      await getEngine().start()
    })
  }).catch(e => { if (!closed) log(e.message) })
}
