import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolListChangedNotificationSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { expand, loadConfig, type HubConfig, type ServerConfig } from './config.ts'
import { log } from './log.ts'

export const VERSION = '1.1.0'
const SEP = '__'
/** Anthropic's limit on a tool name, and what Claude Code puts before ours (`mcp__hub__`, longer when installed as a plugin). */
const NAME_LIMIT = 64
const PREFIX = process.env.MCP_HUB_PREFIX ?? 'mcp__hub__'
const PREFIX_LEN = Number(process.env.MCP_HUB_PREFIX_LEN ?? PREFIX.length)
const STDERR_LINES = 40

type Child = {
  name: string
  cfg: ServerConfig
  client: Client
  transport: StdioClientTransport
  pid: number | null
  tools: Tool[]
  /** exposed name → the child's own tool name */
  names: Map<string, string>
  startedAt: number
  lastUsed: number
  inflight: number
  stderr: string[]
  stopping: boolean
}

type CacheEntry = { updatedAt: string; tools: { name: string; description: string }[] }

function cacheFile(): string {
  const base = process.env.MCP_HUB_CACHE_DIR ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'mcp-hub')
  return join(base, 'tools.json')
}

function firstLine(s: string | undefined, max = 110): string {
  const line = (s ?? '').trim().split('\n')[0] ?? ''
  return line.length > max ? line.slice(0, max - 1) + '…' : line
}

function hasSetsid(): boolean {
  if (process.platform !== 'linux') return false
  return (process.env.PATH ?? '').split(delimiter).some(dir => existsSync(join(dir, 'setsid')))
}

/** `<server>__<tool>`, cut with a short hash when the full name would pass the API limit. */
export function exposedName(server: string, tool: string): string {
  const clean = tool.replace(/[^A-Za-z0-9_-]/g, '_')
  const full = `${server}${SEP}${clean}`
  if (PREFIX_LEN + full.length <= NAME_LIMIT) return full
  const hash = createHash('sha1').update(tool).digest('hex').slice(0, 6)
  return full.slice(0, NAME_LIMIT - PREFIX_LEN - 7) + '_' + hash
}

const text = (t: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text: t }], isError })

export class Hub {
  readonly server: Server
  private config: HubConfig
  private readonly children = new Map<string, Child>()
  private readonly starting = new Map<string, Promise<Child>>()
  private readonly useSetsid = hasSetsid()
  private reaper: ReturnType<typeof setInterval> | null = null

  constructor() {
    this.config = loadConfig()
    this.server = new Server(
      { name: 'mcp-hub', version: VERSION },
      { capabilities: { tools: { listChanged: true } }, instructions: this.instructions() },
    )
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.listTools() }))
    this.server.setRequestHandler(CallToolRequestSchema, async req =>
      this.callTool(req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>),
    )
    this.reaper = setInterval(() => this.reapIdle(), Number(process.env.MCP_HUB_REAP_MS ?? 30_000))
    this.reaper.unref()
    log('ready', { version: VERSION, servers: Object.keys(this.config.servers), errors: this.config.errors })
  }

  // ---------- tools the model sees ----------

  /**
   * Claude Code puts a server's instructions in the system prompt, while its
   * tools sit behind ToolSearch as bare names. So this is where the model
   * learns which servers exist and when to reach for them.
   */
  instructions(): string {
    const rows = Object.entries(this.config.servers).map(
      ([n, c]) => `- ${n}: ${c.description ?? '(no description)'}`,
    )
    return [
      'mcp-hub gives access to these MCP servers, which are NOT running until you start one:',
      ...(rows.length ? rows : ['- (none configured)']),
      '',
      'When a task needs one of them, prefer it over other approaches (web search, shell workarounds): ' +
        `call ${PREFIX}hub_enable with {"server": "<name>"}. Its tools then appear as ` +
        `${PREFIX}<server>__<tool> (load them with ToolSearch). ${PREFIX}hub_discover lists servers and their known tools ` +
        `without starting anything. Call ${PREFIX}hub_disable when finished; idle servers also stop on their own.`,
    ].join('\n')
  }

  private serverSummary(): string {
    const names = Object.entries(this.config.servers)
    if (names.length === 0) return 'No servers are configured yet.'
    return names.map(([n, c]) => `${n}${c.description ? ` (${c.description})` : ''}`).join('; ')
  }

  listTools(): Tool[] {
    this.config = loadConfig()
    const hubTools: Tool[] = [
      {
        name: 'hub_discover',
        description:
          `List the MCP servers the hub can start, whether each is running, and the tools each offers (from the last run; nothing is started). ` +
          `Available: ${this.serverSummary()}`,
        inputSchema: { type: 'object', properties: { filter: { type: 'string', description: 'Optional: only servers or tools matching this word' } } },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'hub_enable',
        description:
          `Start an MCP server so its tools become available as ${PREFIX}<server>__<tool>. Servers: ${this.serverSummary()}`,
        inputSchema: { type: 'object', properties: { server: { type: 'string' } }, required: ['server'] },
      },
      {
        name: 'hub_disable',
        description: 'Stop a running hub server to free its memory; its tools disappear. Idle servers also stop on their own.',
        inputSchema: { type: 'object', properties: { server: { type: 'string' } }, required: ['server'] },
      },
      {
        name: 'hub_call',
        description:
          `Call a tool of a hub server by its own name (starts the server if needed). Prefer the server's ${PREFIX}<server>__<tool> tools; use this only when those are not available.`,
        inputSchema: {
          type: 'object',
          properties: { server: { type: 'string' }, tool: { type: 'string' }, arguments: { type: 'object' } },
          required: ['server', 'tool'],
        },
      },
    ]
    const dynamic: Tool[] = []
    for (const c of this.children.values()) {
      for (const t of c.tools) {
        const exposed = [...c.names].find(([, own]) => own === t.name)?.[0] ?? exposedName(c.name, t.name)
        dynamic.push({ ...t, name: exposed, description: `[${c.name}] ${t.description ?? ''}` })
      }
    }
    return [...hubTools, ...dynamic]
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    try {
      switch (name) {
        case 'hub_discover':
          return text(this.discover(typeof args.filter === 'string' ? args.filter : ''))
        case 'hub_enable': {
          const c = await this.start(String(args.server ?? ''))
          return text(
            `${c.name} is running (${c.tools.length} tools). Call them as:\n` +
              [...c.names].map(([exposed, own]) => {
                const t = c.tools.find(x => x.name === own)
                return `- ${PREFIX}${exposed}: ${firstLine(t?.description)}`
              }).join('\n') +
              '\nIf a tool is deferred, load it with ToolSearch first.',
          )
        }
        case 'hub_disable': {
          const server = String(args.server ?? '')
          return text((await this.stop(server, 'hub_disable')) ? `${server} stopped.` : `${server} was not running.`)
        }
        case 'hub_call': {
          const c = await this.start(String(args.server ?? ''))
          return await this.forward(c, String(args.tool ?? ''), (args.arguments ?? {}) as Record<string, unknown>)
        }
      }
      for (const c of this.children.values()) {
        const own = c.names.get(name)
        if (own !== undefined) return await this.forward(c, own, args)
      }
      const server = name.split(SEP)[0] ?? ''
      return text(
        this.config.servers[server]
          ? `${name}: server "${server}" is not running (it may have stopped while idle). Call hub_enable with server="${server}" first.`
          : `${name} is not a hub tool. Call hub_discover to see what is available.`,
        true,
      )
    } catch (err) {
      log('tool-error', { tool: name, err: String(err) })
      return text(`mcp-hub: ${(err as Error).message ?? String(err)}`, true)
    }
  }

  private discover(filter: string): string {
    this.config = loadConfig()
    const cache = this.readCache()
    const f = filter.toLowerCase()
    const rows: string[] = []
    for (const [name, cfg] of Object.entries(this.config.servers)) {
      const c = this.children.get(name)
      const known = c ? c.tools.map(t => ({ name: t.name, description: firstLine(t.description, 80) })) : cache[name]?.tools
      const hay = `${name} ${cfg.description ?? ''} ${(known ?? []).map(t => `${t.name} ${t.description}`).join(' ')}`.toLowerCase()
      if (f && !hay.includes(f)) continue
      const state = c ? `RUNNING, ${c.tools.length} tools, idle ${Math.round((Date.now() - c.lastUsed) / 60000)}m` : 'stopped'
      rows.push(`## ${name} — ${state}${cfg.description ? `\n${cfg.description}` : ''}`)
      if (known?.length) {
        const shown = known.slice(0, 40).map(t => `  - ${t.name}: ${t.description}`)
        if (known.length > 40) shown.push(`  … ${known.length - 40} more`)
        rows.push((c ? 'Tools:' : `Tools (from the last run${cache[name] ? `, ${cache[name]!.updatedAt.slice(0, 10)}` : ''}):`) + '\n' + shown.join('\n'))
      } else {
        rows.push('Tools: unknown until first enabled.')
      }
    }
    if (this.config.errors.length) rows.push(`Config problems:\n${this.config.errors.map(e => `  - ${e}`).join('\n')}`)
    if (rows.length === 0) return filter ? `No server matches "${filter}".` : 'No servers configured.'
    return rows.join('\n\n') + '\n\nStart one with hub_enable.'
  }

  // ---------- children ----------

  async start(name: string): Promise<Child> {
    const have = this.children.get(name)
    if (have && !have.stopping) return have
    const inflight = this.starting.get(name)
    if (inflight) return inflight
    this.config = loadConfig()
    const cfg = this.config.servers[name]
    if (!cfg) {
      throw new Error(`unknown server "${name}". Configured: ${Object.keys(this.config.servers).join(', ') || '(none)'}`)
    }
    const p = this.spawn(name, cfg).finally(() => this.starting.delete(name))
    this.starting.set(name, p)
    return p
  }

  private async spawn(name: string, cfg: ServerConfig): Promise<Child> {
    const t0 = Date.now()
    const command = expand(cfg.command)
    const args = (cfg.args ?? []).map(a => expand(a))
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
    for (const [k, v] of Object.entries(cfg.env ?? {})) env[k] = expand(v)
    // Own process group, so stopping also ends what it spawned (npx → node → browser).
    const transport = new StdioClientTransport({
      command: this.useSetsid ? 'setsid' : command,
      args: this.useSetsid ? [command, ...args] : args,
      env,
      cwd: cfg.cwd ? expand(cfg.cwd) : undefined,
      stderr: 'pipe',
    })
    const stderr: string[] = []
    transport.stderr?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (line.trim() === '') continue
        stderr.push(line.slice(0, 300))
        if (stderr.length > STDERR_LINES) stderr.shift()
      }
    })
    const client = new Client({ name: 'mcp-hub', version: VERSION })
    const timeoutMs = (cfg.startupTimeoutSec ?? 120) * 1000
    log('start', { server: name, command, args, setsid: this.useSetsid })
    let child: Child | null = null
    try {
      await withTimeout(client.connect(transport), timeoutMs, `${name} did not start within ${timeoutMs / 1000}s`)
      const { tools } = await withTimeout(client.listTools(), timeoutMs, `${name} did not list its tools`)
      child = {
        name,
        cfg,
        client,
        transport,
        pid: transport.pid,
        tools,
        names: this.nameMap(name, tools),
        startedAt: Date.now(),
        lastUsed: Date.now(),
        inflight: 0,
        stderr,
        stopping: false,
      }
    } catch (err) {
      log('start-failed', { server: name, err: String(err), stderr: stderr.slice(-10) })
      await client.close().catch(() => {})
      await killGroup(transport.pid, this.useSetsid)
      const tail = stderr.slice(-8).join('\n')
      throw new Error(`could not start ${name}: ${(err as Error).message}${tail ? `\nLast stderr:\n${tail}` : ''}`)
    }
    const c = child
    this.children.set(name, c)
    transport.onclose = () => {
      if (this.children.get(name) !== c) return
      this.children.delete(name)
      if (!c.stopping) log('crashed', { server: name, pid: c.pid, stderr: c.stderr.slice(-10) })
      void this.notifyChanged()
    }
    // A child that changes its own tools: follow it.
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      try {
        const { tools } = await client.listTools()
        c.tools = tools
        c.names = this.nameMap(name, tools)
        log('child-tools-changed', { server: name, tools: tools.length })
        this.writeCache(name, tools)
        await this.notifyChanged()
      } catch (err) {
        log('child-tools-error', { server: name, err: String(err) })
      }
    })
    this.writeCache(name, c.tools)
    log('started', { server: name, pid: c.pid, tools: c.tools.length, ms: Date.now() - t0 })
    await this.notifyChanged()
    return c
  }

  private nameMap(server: string, list: Tool[]): Map<string, string> {
    const m = new Map<string, string>()
    for (const t of list) m.set(exposedName(server, t.name), t.name)
    return m
  }

  private async forward(c: Child, tool: string, args: Record<string, unknown>): Promise<CallToolResult> {
    if (!c.tools.some(t => t.name === tool)) {
      return text(`${c.name} has no tool "${tool}". It has: ${c.tools.map(t => t.name).join(', ')}`, true)
    }
    c.inflight++
    c.lastUsed = Date.now()
    const t0 = Date.now()
    try {
      const r = (await c.client.callTool({ name: tool, arguments: args }, undefined, {
        timeout: (c.cfg.callTimeoutSec ?? 300) * 1000,
        resetTimeoutOnProgress: true,
      })) as CallToolResult
      log('call', { server: c.name, tool, ms: Date.now() - t0, isError: r.isError === true })
      return r
    } catch (err) {
      log('call-failed', { server: c.name, tool, ms: Date.now() - t0, err: String(err) })
      throw new Error(`${c.name}.${tool} failed: ${(err as Error).message}`)
    } finally {
      c.inflight--
      c.lastUsed = Date.now()
    }
  }

  async stop(name: string, why: string): Promise<boolean> {
    const c = this.children.get(name)
    if (!c) return false
    c.stopping = true
    this.children.delete(name)
    log('stop', { server: name, why, pid: c.pid, ranMin: Math.round((Date.now() - c.startedAt) / 60000) })
    await c.client.close().catch(() => {})
    await killGroup(c.pid, this.useSetsid)
    await this.notifyChanged()
    return true
  }

  async stopAll(why: string): Promise<void> {
    await Promise.all([...this.children.keys()].map(n => this.stop(n, why)))
  }

  private reapIdle(): void {
    const now = Date.now()
    for (const c of this.children.values()) {
      const minutes = c.cfg.idleMinutes ?? this.config.idleMinutes
      if (minutes > 0 && c.inflight === 0 && now - c.lastUsed > minutes * 60_000) {
        void this.stop(c.name, `idle ${minutes}m`)
      }
    }
  }

  private async notifyChanged(): Promise<void> {
    try {
      await this.server.sendToolListChanged()
    } catch {
      // not connected (tests, shutdown)
    }
  }

  // ---------- tool cache for hub_discover ----------

  private readCache(): Record<string, CacheEntry> {
    try {
      return JSON.parse(readFileSync(cacheFile(), 'utf8')) as Record<string, CacheEntry>
    } catch {
      return {}
    }
  }

  private writeCache(name: string, list: Tool[]): void {
    try {
      const all = this.readCache()
      all[name] = {
        updatedAt: new Date().toISOString(),
        tools: list.map(t => ({ name: t.name, description: firstLine(t.description, 80) })),
      }
      const file = cacheFile()
      mkdirSync(join(file, '..'), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(all, null, 1))
      renameSync(tmp, file)
    } catch (err) {
      log('cache-error', { err: String(err) })
    }
  }
}

/** SIGTERM the child's process group, wait up to 3s, then SIGKILL whatever is left. */
async function killGroup(pid: number | null | undefined, grouped: boolean): Promise<void> {
  if (!pid) return
  const target = grouped ? -pid : pid
  const send = (sig: NodeJS.Signals | 0) => {
    try {
      process.kill(target, sig)
      return true
    } catch {
      return false // already gone
    }
  }
  if (!send('SIGTERM')) return
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 100))
    if (!send(0)) return
  }
  log('sigkill', { pid, grouped })
  send('SIGKILL')
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
    }),
  ])
}
