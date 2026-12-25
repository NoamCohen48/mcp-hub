import { afterEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import { execSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const MAIN = join(ROOT, 'src', 'main.ts')
const FAKE = join(ROOT, 'tests', 'fixtures', 'fake-server.ts')

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
/** Processes whose command line carries this tag (anchored so no shell matches itself). */
function count(pattern: string): number {
  try {
    return Number(execSync(`pgrep -fc -- '${pattern}'`).toString().trim())
  } catch {
    return 0
  }
}
const servers = (tag: string) => count(`^bun [^ ]*fake-server[.]ts --tag=${tag}$`)
async function until(fn: () => boolean, ms = 4000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return true
    await sleep(50)
  }
  return fn()
}

type Ctx = { client: Client; dir: string; tag: string; changes: () => number; text: (n: string, a?: object) => Promise<string> }
const open: Client[] = []

async function hub(opts: { idleMinutes?: number; extra?: object; env?: Record<string, string> } = {}): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-hub-test-'))
  const tag = Math.random().toString(36).slice(2, 10)
  const cfg = {
    idleMinutes: opts.idleMinutes ?? 15,
    servers: {
      fake: { command: 'bun', args: [FAKE, `--tag=${tag}`], description: 'test fixture' },
      ...(opts.extra ?? {}),
    },
  }
  writeFileSync(join(dir, 'servers.json'), JSON.stringify(cfg))
  let n = 0
  const client = new Client({ name: 'test', version: '1' })
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    n++
  })
  await client.connect(
    new StdioClientTransport({
      command: 'bun',
      args: [MAIN],
      stderr: 'ignore',
      env: {
        ...(process.env as Record<string, string>),
        MCP_HUB_CONFIG: join(dir, 'servers.json'),
        MCP_HUB_STATE_DIR: join(dir, 'state'),
        MCP_HUB_CACHE_DIR: join(dir, 'cache'),
        ...(opts.env ?? {}),
      },
    }),
  )
  open.push(client)
  const text = async (name: string, args: object = {}) => {
    const r = (await client.callTool({ name, arguments: args as Record<string, unknown> })) as { content: { text: string }[] }
    return r.content.map(c => c.text).join('\n')
  }
  return { client, dir, tag, changes: () => n, text }
}
const names = async (c: Client) => (await c.listTools()).tools.map(t => t.name)

afterEach(async () => {
  await Promise.all(open.splice(0).map(c => c.close().catch(() => {})))
})

describe('lazy start', () => {
  test('starts nothing; the hub tools describe what is available', async () => {
    const h = await hub()
    const list = (await h.client.listTools()).tools
    expect(list.map(t => t.name)).toEqual(['hub_discover', 'hub_enable', 'hub_disable', 'hub_call'])
    expect(list[1]!.description).toContain('fake (test fixture)')
    // The system prompt carries instructions; tools are deferred names only.
    const instructions = h.client.getInstructions() ?? ''
    expect(instructions).toContain('- fake: test fixture')
    expect(instructions).toContain('mcp__hub__hub_enable')
    expect(await h.text('hub_discover')).toContain('fake — stopped')
    expect(servers(h.tag)).toBe(0)
  })

  test('enable starts one process, announces list_changed, exposes real tools', async () => {
    const h = await hub()
    const out = await h.text('hub_enable', { server: 'fake' })
    expect(out).toContain('mcp__hub__fake__echo')
    expect(servers(h.tag)).toBe(1)
    expect(await until(() => h.changes() >= 1)).toBe(true)
    expect(await names(h.client)).toContain('fake__echo')
    expect(await h.text('fake__echo', { text: 'hi' })).toMatch(/^echo\[\d+\]: hi$/)
  })

  test('concurrent enables share one process', async () => {
    const h = await hub()
    await Promise.all([1, 2, 3, 4].map(() => h.text('hub_enable', { server: 'fake' })))
    expect(servers(h.tag)).toBe(1)
  })
})

describe('stopping', () => {
  test('disable ends the process and its tools; a stale call explains itself', async () => {
    const h = await hub()
    await h.text('hub_enable', { server: 'fake' })
    expect(await h.text('hub_disable', { server: 'fake' })).toBe('fake stopped.')
    expect(await until(() => servers(h.tag) === 0)).toBe(true)
    expect(await names(h.client)).not.toContain('fake__echo')
    expect(await h.text('fake__echo', { text: 'x' })).toContain('Call hub_enable with server="fake"')
  })

  test('disable also ends grandchildren (process group)', async () => {
    const h = await hub()
    await h.text('hub_enable', { server: 'fake' })
    await h.text('fake__spawn_grandchild')
    expect(await until(() => count(`^grandchild-${h.tag} 300$`) === 1)).toBe(true)
    await h.text('hub_disable', { server: 'fake' })
    expect(await until(() => count(`^grandchild-${h.tag} 300$`) === 0)).toBe(true)
  })

  test('idle servers stop on their own, but never mid-call', async () => {
    const h = await hub({ idleMinutes: 0.01, env: { MCP_HUB_REAP_MS: '100' } }) // 0.6s
    await h.text('hub_enable', { server: 'fake' })
    expect(await h.text('fake__slow', { ms: 1500 })).toBe('slept 1500') // longer than idle
    expect(await until(() => servers(h.tag) === 0, 3000)).toBe(true)
    expect(await names(h.client)).not.toContain('fake__echo')
  })

  test('client exit leaves nothing running', async () => {
    const h = await hub()
    await h.text('hub_enable', { server: 'fake' })
    await h.text('fake__spawn_grandchild')
    expect(await until(() => count(`^grandchild-${h.tag} 300$`) === 1)).toBe(true)
    await h.client.close()
    expect(await until(() => servers(h.tag) === 0 && count(`^grandchild-${h.tag} 300$`) === 0)).toBe(true)
  })
})

describe('robustness', () => {
  test('a crashed server drops its tools and can be enabled again', async () => {
    const h = await hub()
    await h.text('hub_enable', { server: 'fake' })
    await h.text('fake__crash')
    expect(await until(() => servers(h.tag) === 0)).toBe(true)
    await sleep(100)
    expect(await names(h.client)).not.toContain('fake__echo')
    await h.text('hub_enable', { server: 'fake' })
    expect(await h.text('fake__echo', { text: 'again' })).toContain('again')
  })

  test("a server's own list_changed is followed", async () => {
    const h = await hub()
    await h.text('hub_enable', { server: 'fake' })
    await h.text('fake__add_tool')
    expect(await until(() => h.changes() >= 2)).toBe(true)
    await sleep(100)
    expect(await names(h.client)).toContain('fake__extra')
    expect(await h.text('fake__extra')).toBe('extra!')
  })

  test('start failures come back as errors with the cause', async () => {
    const h = await hub({
      extra: {
        missing: { command: 'definitely-not-a-command-xyz' },
        dies: { command: 'sh', args: ['-c', 'echo boom-on-stderr >&2; exit 1'] },
        hangs: { command: 'sleep', args: ['30'], startupTimeoutSec: 1 },
      },
    })
    expect(await h.text('hub_enable', { server: 'missing' })).toContain('could not start missing')
    expect(await h.text('hub_enable', { server: 'dies' })).toContain('boom-on-stderr')
    expect(await h.text('hub_enable', { server: 'hangs' })).toContain('did not start within 1s')
    expect(count('^sleep 30$')).toBe(0)
    expect(await h.text('hub_enable', { server: 'nope' })).toContain('unknown server "nope"')
  })

  test('hub_call works without the dynamic tools; unknown tools are listed', async () => {
    const h = await hub()
    expect(await h.text('hub_call', { server: 'fake', tool: 'echo', arguments: { text: 'fb' } })).toContain('fb')
    expect(await h.text('hub_call', { server: 'fake', tool: 'nope' })).toContain('It has: echo')
    expect(await h.text('random_tool')).toContain('not a hub tool')
  })

  test('long tool names are cut to fit the 64-character API limit and still route', async () => {
    const h = await hub()
    await h.text('hub_enable', { server: 'fake' })
    const long = (await names(h.client)).find(n => n.startsWith('fake__a_tool_with'))!
    expect(('mcp__hub__' + long).length).toBeLessThanOrEqual(64)
    expect(await h.text(long)).toBe('long ok')
  })
})

describe('config, cache and log', () => {
  test('config edits apply without a restart; problems are reported', async () => {
    const h = await hub()
    const file = join(h.dir, 'servers.json')
    const cfg = JSON.parse(readFileSync(file, 'utf8'))
    cfg.servers.second = { command: 'bun', args: [FAKE, `--tag=${h.tag}-2`] }
    cfg.servers['bad name!'] = { command: 'x' }
    cfg.servers.nocmd = {}
    writeFileSync(file, JSON.stringify(cfg))
    const d = await h.text('hub_discover')
    expect(d).toContain('second — stopped')
    expect(d).toContain('Config problems')
    expect(d).toContain('"nocmd": "command" is required')
    await h.text('hub_enable', { server: 'second' })
    expect(await names(h.client)).toContain('second__echo')
  })

  test('discover shows tools from the last run without starting, across hubs', async () => {
    const a = await hub()
    await a.text('hub_enable', { server: 'fake' })
    await a.text('hub_disable', { server: 'fake' })
    expect(await a.text('hub_discover')).toContain('- spawn_grandchild')
    expect(await a.text('hub_discover', { filter: 'grandchild' })).toContain('fake')
    expect(await a.text('hub_discover', { filter: 'zzz-nothing' })).toContain('No server matches')
    expect(servers(a.tag)).toBe(0)
  })

  test('every decision lands in the JSONL log', async () => {
    const h = await hub()
    await h.text('hub_enable', { server: 'fake' })
    await h.text('fake__echo', { text: 'x' })
    await h.text('hub_disable', { server: 'fake' })
    const events = readFileSync(join(h.dir, 'state', 'hub.jsonl'), 'utf8')
      .trim().split('\n').map(l => JSON.parse(l).event)
    expect(events).toEqual(['ready', 'start', 'started', 'call', 'stop'])
  })
})

describe('the hub process', () => {
  test('a killed hub (SIGKILL) does not leave servers behind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-hub-kill-'))
    const tag = Math.random().toString(36).slice(2, 10)
    writeFileSync(join(dir, 'servers.json'), JSON.stringify({ servers: { fake: { command: 'bun', args: [FAKE, `--tag=${tag}`] } } }))
    const p = spawn('bun', [MAIN], {
      env: { ...process.env, MCP_HUB_CONFIG: join(dir, 'servers.json'), MCP_HUB_STATE_DIR: dir, MCP_HUB_CACHE_DIR: dir },
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const send = (msg: object) => p.stdin!.write(JSON.stringify(msg) + '\n')
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hub_enable', arguments: { server: 'fake' } } })
    expect(await until(() => servers(tag) === 1, 8000)).toBe(true)
    p.kill('SIGKILL')
    expect(await until(() => servers(tag) === 0, 6000)).toBe(true)
  })
})
