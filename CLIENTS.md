# Using this MCP from any client

The bridge is a **standard stdio MCP server**. Any MCP-capable client can run it:

```
command: /opt/homebrew/bin/node
args:    ["/Users/you/ai-cortex-mcp/server.js"]
env:     CORTEX_CONFIG=/Users/you/.config/ai-cortex-mcp/config.json
```

All credentials (PAT, session JWT, admin token, writes flag) live in that one
`0600` config file, so **one login serves every client**. Obtain the session JWT
with `auth_request_otp` + `auth_verify_otp` (or `node setup.mjs`) in whichever
client you use first; the others pick it up automatically.

Verified against the protocol with `node test-client.mjs` (prints `OK`).


> Snippets below use `/Users/you/...` because MCP clients do **not** expand `~`.
> For your real absolute paths run `node setup.mjs --print-config <client>`, or
> let `node setup.mjs --install-clients` write them for you.

## Where each client reads its config

| Client | File | Key | Written here |
| --- | --- | --- | --- |
| OpenCode | `~/.config/opencode/opencode.json` | `mcp.servers` | yes |
| Claude Code (CLI) | `~/.claude.json` (user) or `.mcp.json` (project) | `mcpServers` | yes |
| Cursor | `~/.cursor/mcp.json` | `mcpServers` | yes |
| VS Code / GitHub Copilot agent | `~/Library/Application Support/Code/User/mcp.json` | `servers` | yes |
| GitHub Copilot CLI | `~/.copilot/mcp-config.json` | `mcpServers` | yes |
| Codex (CLI **and** the Codex GUI app) | `~/.codex/config.toml` | `[mcp_servers.cortex]` | yes |
| Claude Desktop (GUI) | `~/Library/Application Support/Claude/claude_desktop_config.json` | `mcpServers` | yes |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | `mcpServers` | snippet below |
| Cline / Roo (VS Code ext.) | extension MCP settings | `mcpServers` | same JSON |
| Zed | `~/.config/zed/settings.json` | `context_servers` | snippet below |
| JetBrains AI | Settings → MCP | stdio command | same values |

Restart the client after changing its config; most load MCP servers once at
startup.

## GUI and CLI, per product

The same server backs both surfaces; only the config file differs.

| Product | CLI | GUI | Shared? |
| --- | --- | --- | --- |
| Claude | Claude Code → `~/.claude.json`, project `.mcp.json` | Claude Desktop → `claude_desktop_config.json` | separate files, same entry |
| Codex | `codex` CLI | Codex app (`ChatGPT.app`, bundle id `com.openai.codex`) | **yes** — both read `~/.codex/config.toml` (the app runs its bundled CLI) |
| Copilot | Copilot CLI → `~/.copilot/mcp-config.json` | VS Code agent mode → user `mcp.json`, workspace `.vscode/mcp.json` | separate files |
| OpenCode | TUI/CLI → `~/.config/opencode/opencode.json` | desktop app, when installed | same file on macOS/Linux |
| Cursor / Windsurf / Zed | — | their own `mcp.json` / settings | GUI only |

Project scope, for teams that want the server committed with the repo:

```sh
node setup.mjs --project            # writes .mcp.json, .vscode/mcp.json, .codex/config.toml
node setup.mjs --project ../repo
```

Codex only trusts project `.codex/config.toml` in a repository marked trusted.

## Claude Code

Already in `~/.claude.json`. Equivalent CLI:

```sh
claude mcp add --scope user ai-cortex -- /opt/homebrew/bin/node /Users/you/ai-cortex-mcp/server.js
claude mcp add --scope user ai-cortex --env CORTEX_CONFIG=/Users/you/.config/ai-cortex-mcp/config.json -- /opt/homebrew/bin/node /Users/you/ai-cortex-mcp/server.js
```

Project-scoped variant (`.mcp.json` at the repo root):

```json
{
  "mcpServers": {
    "cortex": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/Users/you/ai-cortex-mcp/server.js"],
      "env": { "CORTEX_CONFIG": "/Users/you/.config/ai-cortex-mcp/config.json" }
    }
  }
}
```

## Claude Desktop

`~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "cortex": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/Users/you/ai-cortex-mcp/server.js"],
      "env": { "CORTEX_CONFIG": "/Users/you/.config/ai-cortex-mcp/config.json" }
    }
  }
}
```

Desktop only launches at login, so quit and reopen it.

## Codex CLI

`~/.codex/config.toml` (already appended):

```toml
[mcp_servers.cortex]
command = "/opt/homebrew/bin/node"
args = ["/Users/you/ai-cortex-mcp/server.js"]
startup_timeout_sec = 30
tool_timeout_sec = 600

[mcp_servers.cortex.env]
CORTEX_CONFIG = "/Users/you/.config/ai-cortex-mcp/config.json"
```

## GitHub Copilot (VS Code agent mode)

`~/Library/Application Support/Code/User/mcp.json` (already added next to
`vercel`):

```json
{
  "servers": {
    "cortex": {
      "type": "stdio",
      "command": "/opt/homebrew/bin/node",
      "args": ["/Users/you/ai-cortex-mcp/server.js"],
      "env": { "CORTEX_CONFIG": "/Users/you/.config/ai-cortex-mcp/config.json" }
    }
  }
}
```

Project-scoped variant: `.vscode/mcp.json` with the same shape.

## GitHub Copilot CLI

`~/.copilot/mcp-config.json`:

```json
{
  "mcpServers": {
    "cortex": {
      "type": "stdio",
      "command": "/opt/homebrew/bin/node",
      "args": ["/Users/you/ai-cortex-mcp/server.js"],
      "env": { "CORTEX_CONFIG": "/Users/you/.config/ai-cortex-mcp/config.json" }
    }
  }
}
```

## Windsurf

`~/.codeium/windsurf/mcp_config.json` uses the same `mcpServers` object as
Claude Desktop.

## Zed

`~/.config/zed/settings.json`:

```json
{
  "context_servers": {
    "cortex": {
      "command": {
        "path": "/opt/homebrew/bin/node",
        "args": ["/Users/you/ai-cortex-mcp/server.js"],
        "env": { "CORTEX_CONFIG": "/Users/you/.config/ai-cortex-mcp/config.json" }
      }
    }
  }
}
```

## Remote / hosted clients

The bridge is stdio-only. Hosted clients (Claude web connectors, Copilot
Workspace, ChatGPT connectors) need a remote Streamable-HTTP MCP endpoint with
OAuth. AI Cortex already serves one at `https://cortex.example.com/mcp/`
(PAT via `?api_key=`); point those clients there instead of at this bridge. The
bridge adds Patch/Refine/admin REST tools that the plain retrieval endpoint does
not expose.

## The delivery skill

`cortex-refine-delivery` documents the orchestration used to ship one phased
PR. Copies live in:

- `~/.config/opencode/skills/cortex-refine-delivery/SKILL.md` (OpenCode)
- `~/.claude/skills/cortex-refine-delivery/SKILL.md` (Claude Code)
- AI Cortex → Skills → Personal (a run skill, attach with `skills: true`)

Codex and Copilot do not use `SKILL.md`; paste the same content into their repo
`AGENTS.md` / `.github/copilot-instructions.md` if you want it always on.

## Troubleshooting

- `node` not found in a GUI app: use the absolute `/opt/homebrew/bin/node` (all
  configs here do).
- Tool calls say "not signed in": run `auth_status`, then `auth_request_otp` and
  `auth_verify_otp` in any client.
- Writes refused: `enableWrites` must be `true` in the shared config.
- Multiple clients at once are fine; each spawns its own process and reads the
  same config.
