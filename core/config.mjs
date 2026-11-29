// Where issue-channel keeps its files, and the KEY=value env files in them.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Secrets and credentials: .env (API_KEY, ISSUECHAN_URL, webhook secrets) and linear.env.
export const DATA_DIR = path.join(os.homedir(), '.local/share/issue-channel')
// Per-session subscription state.
export const stateDir = (env = process.env) => env.ISSUECHAN_STATE_DIR ?? path.join(os.homedir(), '.local/state/issue-channel')

export function readEnvFile(file) {
  try {
    return Object.fromEntries(fs.readFileSync(file, 'utf8').split('\n')
      .map(l => l.match(/^\s*([A-Z_][A-Z0-9_]*)=(.*)$/)).filter(Boolean).map(m => [m[1], m[2].trim()]))
  } catch { return {} }
}

export function writeEnvFile(file, values) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file + '.tmp', Object.entries(values).map(([k, v]) => `${k}=${v ?? ''}`).join('\n') + '\n', { mode: 0o600 })
  fs.renameSync(file + '.tmp', file)
}

export const csv = s => (s ?? '').split(',').map(x => x.trim()).filter(Boolean)
