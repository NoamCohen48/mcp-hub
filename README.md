# mcp-hub

One MCP server that starts your other MCP servers **only when the model needs
them**, exposes their real tools while they run, and stops them when idle.

Without it, every Claude Code session starts every configured server (e.g.
Maestro's JVM ~250 MB, Playwright's npx + node) whether or not it is used. With
it, a session starts one ~90 MB hub and nothing else until asked.

## How the model uses it

At session start the model sees four tools and, in its system prompt, the list
of servers the hub can start (from each server's `description`):

| Tool | What it does |
| --- | --- |
| `hub_discover {filter?}` | servers, running or not, and their tools (from the last run); starts nothing |
| `hub_enable {server}` | starts the server; its tools appear as `mcp__hub__<server>__<tool>` |
| `hub_disable {server}` | stops it; its tools disappear |
| `hub_call {server, tool, arguments}` | fallback for a client that ignores tool-list changes |

New tools are announced with MCP `tools/list_changed`; Claude Code picks them up
mid-session and the model loads them with ToolSearch.

**Prompt cache:** measured on Claude Code 2.1.318 — enabling, calling,
disabling and re-enabling servers mid-conversation never reset the prompt cache
(cache reads only grew; each step wrote ~100–270 new tokens). This relies on
MCP tools being deferred behind ToolSearch, Claude Code's default.

## Config: `~/.config/mcp-hub/servers.json`

Read fresh on every call — edits apply without restarting anything.

```json
{
  "idleMinutes": 15,
  "servers": {
    "maestro": {
      "command": "maestro",
      "args": ["mcp"],
      "description": "Mobile UI automation for Android/iOS devices…",
      "callTimeoutSec": 900
    },
    "playwright": {
      "command": "npx",
      "args": ["@playwright/mcp@latest"],
      "description": "Browser automation with Playwright…",
      "startupTimeoutSec": 180
    }
  }
}
```

Per server: `command` (required), `args`, `env`, `cwd` (all expand `${VAR}` and
`${VAR:-default}`), `description` (what the model reads — make it say when to
use the server), `idleMinutes` (0 = never stop), `startupTimeoutSec` (default
120), `callTimeoutSec` (default 300; progress notifications extend it),
`disabled`. A top-level `mcpServers` key is accepted too, so a block copied from
Claude Code's config works as-is. The server list in the system prompt is fixed
when a session starts; `hub_discover` always reflects the current file.

## Lifecycle guarantees

- Nothing starts until `hub_enable`/`hub_call`; concurrent enables share one process.
- Each server runs in its own process group (`setsid`), so stopping it also
  ends what it spawned (npx → node → browser).
- Stops on: `hub_disable`, idle timeout (never during a call), the client
  exiting (stdin EOF), the hub being re-parented, SIGTERM/SIGINT/SIGHUP.
  SIGTERM first, SIGKILL after 3 s. A SIGKILLed hub still leaves nothing:
  children see their stdin close.
- A crashed server's tools are withdrawn; `hub_enable` starts it again.
- A server that changes its own tools (`list_changed`) is followed.
- Tool names are cut with a short hash where `mcp__hub__<server>__<tool>`
  would pass the 64-character API limit.

## Debugging

- `~/.local/state/mcp-hub/hub.jsonl` — one JSON line per event, from every hub
  (each line has its `pid`): `ready`, `start`, `started` (ms, tool count),
  `start-failed` (with stderr tail), `call` (ms, isError), `call-failed`,
  `stop` (why), `crashed` (stderr tail), `child-tools-changed`, `sigkill`,
  `shutdown`. Rolls to `hub.jsonl.1` at 5 MB.
  `jq -c 'select(.event=="start-failed" or .event=="crashed")' ~/.local/state/mcp-hub/hub.jsonl`
- `~/.cache/mcp-hub/tools.json` — tool lists from the last run (for `hub_discover`).
- `claude mcp list` — whether the hub itself connects.

## Install

```sh
git clone https://github.com/NoamCohen48/mcp-hub && cd mcp-hub && bun install
claude mcp add --scope user hub -- bun "$PWD/src/main.ts"
```

Registered at user scope as `hub` so tool names stay short:
a plugin's server would prefix every tool with `mcp__plugin_<plugin>_<server>__`.

Or install it as a plugin, which updates with Claude Code's plugins:

```sh
claude plugin marketplace add NoamCohen48/claude-toolbox
claude plugin install mcp-hub@claude-toolbox
```

Its tools are then named `mcp__plugin_mcp-hub_hub__…`. Use one way or the other,
not both. The first start downloads the dependencies.

Then remove the servers it now manages from Claude Code (`claude mcp remove
<name> -s user`, or disable the plugin that provides one).

**Permissions:** rules match the hub's names — `mcp__hub__maestro__*`, not
`mcp__maestro__*`.

## Develop

```sh
bun test          # 16 tests: lifecycle, process groups, idle, crashes, config, cache, log
bun run typecheck
```

Runs on Bun (~90 MB idle; Node 26 runs the same files but used ~109 MB).
