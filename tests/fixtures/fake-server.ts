// Test fixture: a stdio MCP server with behaviors the hub must handle.
// Every instance gets a `--tag=<id>` argument so tests can count its processes.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { spawn } from 'node:child_process'
import { z } from 'zod'

const tag = process.argv.find(a => a.startsWith('--tag='))?.slice(6) ?? 'none'
const s = new McpServer({ name: 'fake', version: '1.0.0' })

s.tool('echo', 'Echo text back.', { text: z.string() }, async ({ text }) => ({
  content: [{ type: 'text', text: `echo[${process.pid}]: ${text}` }],
}))
s.tool('slow', 'Wait ms, then answer.', { ms: z.number() }, async ({ ms }) => {
  await new Promise(r => setTimeout(r, ms))
  return { content: [{ type: 'text', text: `slept ${ms}` }] }
})
s.tool('crash', 'Exit the process.', {}, async () => {
  setTimeout(() => process.exit(3), 10)
  return { content: [{ type: 'text', text: 'bye' }] }
})
s.tool('spawn_grandchild', 'Start a long-lived grandchild process.', {}, async () => {
  const g = spawn('bash', ['-c', `exec -a grandchild-${tag} sleep 300`], { stdio: 'ignore' })
  return { content: [{ type: 'text', text: String(g.pid) }] }
})
s.tool('add_tool', 'Add a tool named extra at runtime.', {}, async () => {
  s.tool('extra', 'Added at runtime.', {}, async () => ({ content: [{ type: 'text', text: 'extra!' }] }))
  return { content: [{ type: 'text', text: 'added' }] }
})
s.tool(
  'a_tool_with_a_really_quite_extraordinarily_long_name_for_testing',
  'Long name.',
  {},
  async () => ({ content: [{ type: 'text', text: 'long ok' }] }),
)

process.stderr.write(`fake server ${tag} up\n`)
await s.connect(new StdioServerTransport())
