#!/usr/bin/env bun
/**
 * mcp-hub: one MCP server that starts other MCP servers only when the model
 * asks, exposes their real tools while they run, and stops them when idle.
 * See README.md.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { Hub } from './hub.ts'
import { log } from './log.ts'

const hub = new Hub()
let exiting = false

async function shutdown(why: string): Promise<void> {
  if (exiting) return
  exiting = true
  log('shutdown', { why })
  // Never hang on the way out: children get at most ~4s.
  setTimeout(() => process.exit(0), 5000).unref()
  await hub.stopAll(why)
  process.exit(0)
}

process.stdin.on('end', () => void shutdown('stdin closed (client exited)'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGHUP', () => void shutdown('SIGHUP'))

// If the client dies without closing our stdin, we are re-parented: stop too.
const parent = process.ppid
setInterval(() => {
  if (process.ppid !== parent) void shutdown(`parent ${parent} exited`)
}, 2000).unref()

process.on('uncaughtException', err => log('uncaught', { err: String(err), stack: err.stack?.slice(0, 500) }))
process.on('unhandledRejection', err => log('unhandled', { err: String(err) }))

await hub.server.connect(new StdioServerTransport())
