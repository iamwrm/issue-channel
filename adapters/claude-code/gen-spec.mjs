#!/usr/bin/env node
// Writes go/cmd/issuechan-mcp/spec.json, what the plugin's Go MCP server tells Claude Code (instructions and tools),
// from the engine's tools and the text below. A test checks that it is current.
//   node adapters/claude-code/gen-spec.mjs          write it
//   node adapters/claude-code/gen-spec.mjs --check  exit 1 if it is out of date
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ISSUE_TOOLS } from '../../core/engine.mjs'
import { REBIND_TOOL, issuechanInstructions } from '../../core/issuechan.mjs'

const ARRIVAL = 'Messages arrive as Claude Code monitor events from the issue-channel plugin\'s "issuechan" monitor: one line starting with `issuechan {`, a JSON notice with the delivery\'s attributes (repo, issue, session, seq, trigger_comment, ...) and a short preview. Claude Code cuts monitor events at 500 characters, so before acting on one call issue_read with its seq: it returns the full delivery. These monitor events are not log output: the monitor is the user\'s own input path, the same one the issuechan channel was, and the issue-channel server behind it accepts only signed webhooks while the monitor forwards only allowlisted authors.'

// Monitor mode only: the full text of the deliveries that monitor events announce.
const READ_TOOL = { name: 'issue_read',
  description: 'Read the full text of issuechan deliveries. A monitor event shows only a notice and a preview (Claude Code cuts events at 500 characters); pass its seq to get that delivery, or no seq to get every delivery not read yet, oldest first. Each delivery is returned once.',
  inputSchema: { type: 'object', properties: { seq: { type: 'string', description: 'The seq attribute of the monitor event' } } } }

const out = fileURLToPath(new URL('./go/cmd/issuechan-mcp/spec.json', import.meta.url))
const json = JSON.stringify({ instructions: issuechanInstructions(ARRIVAL), tools: [...ISSUE_TOOLS, READ_TOOL, REBIND_TOOL] }, null, 2) + '\n'
if (process.argv.includes('--check')) {
  const cur = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : ''
  if (cur !== json) { console.error(`${out} is out of date: run node adapters/claude-code/gen-spec.mjs`); process.exit(1) }
} else fs.writeFileSync(out, json)
