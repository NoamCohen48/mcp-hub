import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function stateDir(): string {
  return process.env.MCP_HUB_STATE_DIR ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'mcp-hub')
}

const MAX_BYTES = 5 * 1024 * 1024
let file: string | null = null

/**
 * One JSON line per event in `<state>/hub.jsonl`, shared by every hub (each
 * line carries its pid). O_APPEND keeps concurrent lines whole; at 5 MB the
 * file rolls to `hub.jsonl.1`. Also mirrored to stderr, which Claude Code
 * keeps in its MCP logs. Never throws.
 */
export function log(event: string, data: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ t: new Date().toISOString(), pid: process.pid, event, ...data })
  process.stderr.write(`[mcp-hub] ${line}\n`)
  try {
    if (!file) {
      mkdirSync(stateDir(), { recursive: true })
      file = join(stateDir(), 'hub.jsonl')
    }
    try {
      if (statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`)
    } catch {
      // not there yet
    }
    appendFileSync(file, line + '\n')
  } catch {
    // logging must never break the hub
  }
}
