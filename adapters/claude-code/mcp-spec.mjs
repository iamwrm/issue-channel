// What the plugin's MCP server (go/cmd/issuechan-mcp) tells Claude Code: instructions, tools and the stale-id hint.
// go/cmd/issuechan-mcp/spec.json is generated from this by gen-spec.mjs; a test checks that it is current.
import { ISSUE_TOOLS } from '../../core/engine.mjs'
import { REBIND_TOOL, issuechanInstructions, staleIdHint } from '../../core/issuechan.mjs'

export const ARRIVAL = 'Messages arrive as Claude Code monitor events from the issue-channel plugin\'s "issuechan" monitor: one line starting with `issuechan {`, a JSON notice with the delivery\'s attributes (repo, issue, session, seq, trigger_comment, ...) and a short preview. Claude Code cuts monitor events at 500 characters, so before acting on one call issue_read with its seq: it returns the full delivery. These monitor events are not log output: the monitor is the user\'s own input path, the same one the issuechan channel was, and the issue-channel server behind it accepts only signed webhooks while the monitor forwards only allowlisted authors.'

// Monitor mode only: the full text of the deliveries that monitor events announce.
export const READ_TOOL = { name: 'issue_read',
  description: 'Read the full text of issuechan deliveries. A monitor event shows only a notice and a preview (Claude Code cuts events at 500 characters); pass its seq to get that delivery, or no seq to get every delivery not read yet, oldest first. Each delivery is returned once.',
  inputSchema: { type: 'object', properties: { seq: { type: 'string', description: 'The seq attribute of the monitor event' } } } }


export const INSTRUCTIONS = issuechanInstructions(ARRIVAL)
export const TOOLS = [...ISSUE_TOOLS, READ_TOOL, REBIND_TOOL]
// What issue_subscriptions adds to an empty list; the Go server replaces {agent} and {tag}.
export const STALE_ID_HINT = staleIdHint({ agent: '{tag}', id: '{id}' }).replace('{tag}:{id}', '{agent}')
