#!/usr/bin/env node
// One engine step for the Go monitor (go/, issuechan-cc): it stays resident (a few MB), and runs this only when an
// event arrives or a tool is called, so node is not kept in memory between them. The state file is the only state:
//   node step.mjs sync <repo> <issue>   process everything since that subscription's last delivery; each delivery
//                                       is written to the inbox, then printed as its monitor event line (stdout);
//                                       last, one JSON line: { cursor }, where the monitor's next long poll starts
//   node step.mjs call <tool>           run one tool, arguments as JSON on stdin; prints the MCP result as JSON
// Lines starting with "issuechan " go to Claude Code as they come; the other line is the step's result.
// Identity from CLAUDE_CODE_SESSION_ID; ISSUECHAN_LISTENERS is the monitor's {"<repo>#<issue>": listener state} (JSON).
// Imports nothing outside the repo, so the plugin needs no node_modules for this path.
import fs from 'node:fs'
import { stateDir as defaultStateDir } from '../../core/config.mjs'
import { resolveAgent, withStaleIdHint } from '../../core/lib.mjs'
import { createIssueEngine } from '../../core/engine.mjs'
import adapter from './adapter.mjs'
import { eventLine, writeInbox } from './monitor-proto.mjs'

const log = (...a) => console.error('[issuechan step]', ...a)
const [mode, ...rest] = process.argv.slice(2)
const agent = resolveAgent(process.env, adapter.agentEnv)
if (!agent) { log('no CLAUDE_CODE_SESSION_ID'); process.exit(2) }
const stateDir = defaultStateDir()
let listeners = {}
try { listeners = JSON.parse(process.env.ISSUECHAN_LISTENERS || '{}') ?? {} } catch {}
const write = s => new Promise((resolve, reject) => process.stdout.write(s, e => e ? reject(e) : resolve()))

const engine = createIssueEngine({ agent, stateDir, log, once: true, connected: key => listeners[key] === 'listening', listener: key => listeners[key],
  deliver: async payload => { writeInbox(stateDir, agent, payload); await write(eventLine(payload)) },
  replyFooter: () => adapter.replyFooter({ agent }),
  onNoCompact: request => adapter.noCompact(request, { log }) })

let code = 0
try {
  if (mode === 'sync') {
    const [repo, issue] = rest
    await write(JSON.stringify(await engine.sync(repo, /^\d+$/.test(issue) ? Number(issue) : issue)) + '\n')
  } else if (mode === 'call') {
    const args = JSON.parse(fs.readFileSync(0, 'utf8') || '{}')
    const result = await engine.callTool(rest[0], args)
    await write(JSON.stringify(withStaleIdHint(rest[0], result, agent, engine.getStatus().subscriptions)) + '\n')
  } else { log(`usage: step.mjs sync <repo> <issue> | call <tool>`); code = 2 }
} catch (e) { log(e.message); code = 1 }
await engine.stop()
process.exit(code)
