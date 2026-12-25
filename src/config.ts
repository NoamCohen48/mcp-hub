import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** One server the hub can start, in the shape Claude Code's `mcpServers` uses, plus hub options. */
export type ServerConfig = {
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  /** What it is for; shown to the model before anything starts. */
  description?: string
  /** Stop after this many idle minutes; 0 keeps it running. Default: the file's `idleMinutes`. */
  idleMinutes?: number
  /** How long starting may take (first `npx` run downloads). Default 120. */
  startupTimeoutSec?: number
  /** How long one tool call may take; progress notifications extend it. Default 300. */
  callTimeoutSec?: number
  /** Kept in the file but not offered. */
  disabled?: boolean
}

export type HubConfig = {
  idleMinutes: number
  servers: Record<string, ServerConfig>
  /** Problems found while loading; the hub reports them instead of failing. */
  errors: string[]
}

export const NAME_RE = /^[A-Za-z0-9_-]{1,32}$/

export function configPath(): string {
  return process.env.MCP_HUB_CONFIG ?? join(homedir(), '.config', 'mcp-hub', 'servers.json')
}

/** `${VAR}` and `${VAR:-default}`, as Claude Code expands them. */
export function expand(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, k: string, d?: string) => env[k] ?? d ?? '')
}

/** Read fresh on every use, so edits apply without restarting anything. */
export function loadConfig(path = configPath()): HubConfig {
  const out: HubConfig = { idleMinutes: 15, servers: {}, errors: [] }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    out.errors.push(`cannot read ${path}: ${(err as Error).message}`)
    return out
  }
  if (typeof raw !== 'object' || raw === null) {
    out.errors.push(`${path}: expected a JSON object`)
    return out
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.idleMinutes === 'number' && obj.idleMinutes >= 0) out.idleMinutes = obj.idleMinutes
  const servers = (obj.servers ?? obj.mcpServers ?? {}) as Record<string, unknown>
  for (const [name, value] of Object.entries(servers)) {
    if (!NAME_RE.test(name)) {
      out.errors.push(`server "${name}": names are 1-32 of A-Z a-z 0-9 _ -`)
      continue
    }
    const c = value as ServerConfig
    if (typeof c?.command !== 'string' || c.command === '') {
      out.errors.push(`server "${name}": "command" is required`)
      continue
    }
    if (c.args !== undefined && !(Array.isArray(c.args) && c.args.every(a => typeof a === 'string'))) {
      out.errors.push(`server "${name}": "args" must be a list of strings`)
      continue
    }
    if (c.disabled) continue
    out.servers[name] = c
  }
  return out
}
