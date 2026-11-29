#!/usr/bin/env node
// Writes go/cmd/issuechan-mcp/spec.json (what the Go MCP server sends: instructions and tools) from mcp-spec.mjs.
//   node adapters/claude-code/gen-spec.mjs          write it
//   node adapters/claude-code/gen-spec.mjs --check  exit 1 if it is out of date
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { INSTRUCTIONS, STALE_ID_HINT, TOOLS } from './mcp-spec.mjs'

const out = fileURLToPath(new URL('./go/cmd/issuechan-mcp/spec.json', import.meta.url))
const json = JSON.stringify({ instructions: INSTRUCTIONS, stale_id_hint: STALE_ID_HINT, tools: TOOLS }, null, 2) + '\n'
if (process.argv.includes('--check')) {
  const cur = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : ''
  if (cur !== json) { console.error(`${out} is out of date: run node adapters/claude-code/gen-spec.mjs`); process.exit(1) }
} else fs.writeFileSync(out, json)
