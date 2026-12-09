# AI Cortex MCP bridge

Full-capability MCP server for AI Cortex, designed for OpenCode.

It exposes the AI Cortex retrieval MCP (knowledge graph, production logs/traces,
live databases) **and** the REST API (Patch AI, Refine AI Code, runner,
ingestion, keys, admin) through one local stdio MCP server.

Two credentials are used independently:

| Credential | Used for | Where it goes |
| --- | --- | --- |
| **PAT** (`cortex_...`) | AI Cortex retrieval MCP only (`/mcp/?api_key=...`) | `pat` in config, or `CORTEX_PAT` |
| **Session JWT** (`cortex-auth-token`) | Patch AI, Refine AI Code, runner, keys, admin | `sessionToken` in config, or `CORTEX_SESSION_TOKEN`; obtain via OTP tools |
| **Admin org key** (optional) | Admin REST without a user session | `adminToken` in config, or `CORTEX_ADMIN_TOKEN` |

The bridge **never** falls back to the retrieval PAT for admin calls. If a call
needs a session and none is present, it tells you to log in instead of relying
on the PAT scope mismatch.


> Not using OpenCode? See [CLIENTS.md](CLIENTS.md) for Claude Code, Claude Desktop, Codex CLI, GitHub Copilot (VS Code and CLI), Cursor, Windsurf and Zed configs.

## Install

```sh
cd ~/ai-cortex-mcp
npm install            # bundled in release zips
node setup.mjs         # guided: base URL, email, OTP, then clients
```

Non-interactive: `node setup.mjs --base-url https://your-host --email you@company.com`,
then `--email you@company.com --code 123456`.

Wire every detected client in one shot:

```sh
node setup.mjs --install-clients
```

Full, agent-friendly instructions are in [AGENT-SETUP.md](AGENT-SETUP.md).

`setup.mjs` writes `~/.config/ai-cortex-mcp/config.json` with `0600`
permissions. You can also edit that file directly:

```json
{
  "baseUrl": "https://cortex.example.com",
  "mcpUrl": "https://cortex.example.com/mcp/",
  "pat": "PASTE_NEW_PAT_HERE",
  "sessionToken": "",
  "adminToken": "",
  "enableWrites": true,
  "timeoutMs": 120000
}
```

## OpenCode configuration

The server is already added to `~/.config/opencode/opencode.json` as a local
MCP server named `cortex`:

```jsonc
{
  "mcp": {
    "servers": {
      "cortex": {
        "type": "local",
        "command": ["/opt/homebrew/bin/node", "/Users/you/ai-cortex-mcp/server.js"],
        "cwd": "/Users/you",
        "pool": true,
        "environment": {
          "CORTEX_CONFIG": "/Users/you/.config/ai-cortex-mcp/config.json"
        },
        "timeout": {
          "startup": 30000,
          "catalog": 30000,
          "execution": 600000
        }
      }
    }
  }
}
```

Check it:

```sh
opencode mcp list
```

Under Code Mode the tools are available as `tools.cortex.*`; with
`"codemode": false` they appear directly as `cortex_*`.

## Login (session JWT)

From OpenCode/Code Mode:

```js
await tools.cortex.auth_request_otp({ email: "you@company.com" })
// read the email, then
await tools.cortex.auth_verify_otp({ email: "you@company.com", code: "123456" })
await tools.cortex.auth_status({})
```

The email is never hardcoded: pass it per call, store a default with
`node setup.mjs --email you@company.com`, or set `CORTEX_EMAIL`. After a
successful login the address is remembered in the config and both tools can be
called with `{}`.

The JWT is stored in the config with `0600` and is never returned to the model.
It expires; re-run the OTP flow when `auth_status` reports a 401.

Alternative: put `cortex-auth-token` from the web app's localStorage into
`sessionToken`. Do not paste it into chat.

## What you can call

### Knowledge base

- `list_journeys`
- `retrieve` (`retrieve_journey_context`)
- `retrieve_repo` (`retrieve_repo_context`)
- `blast_radius`
- `mcp_tools` / `mcp_call` for the full retrieval surface:
  `resolve_repo_journeys`, `retrieve_journey_context`,
  `retrieve_journey_context_balanced`, `retrieve_repo_context`,
  `merge_retrieval_results`, `blast_radius`, `check_file_impact`,
  `analyze_workspace_patch`, `list_journeys`, `logs_sources`, `logs_query`,
  `db_sources`, `db_query`, `retrieval_explorer`.

### Production logs / databases

```js
await tools.cortex.mcp_call({ tool: "logs_sources", arguments: {} })
await tools.cortex.logs_query({ source: "s1", tool: "list_services" })
await tools.cortex.mcp_call({ tool: "db_sources", arguments: { repo_url: "..." } })
await tools.cortex.db_query({ source: "d1", tool: "describe_table", arguments: { table: "..." } })
```

Read-only and subject to the server's PII redaction.

### Patch AI (central Claude Code, ready PRs)

The platform is configured with `executor=central`, `model=claude-opus-5-5`,
branch prefix `cortex/patch`, and `pr_draft=false`.

- `list_patch_runs`, `get_patch_run`, `get_patch_run_changes`
- `start_patch_from_pr` — start from Azure DevOps PR comment threads
- `start_ado_automate` — start from an Azure DevOps work item

Writes require `enableWrites: true` **and** `confirm: true`.

### Refine AI Code (central or local, draft PRs)

The platform is configured with branch prefix `cortex/build` and
`pr_draft=true`.

- `list_refine_code_runs`, `get_refine_code_run`
- `start_refine_code_run` — `executor: "central"` uses server-side Claude Code

### Admin

Requires a session JWT for an admin user (or `adminToken`):

- `admin_overview`, `admin_users`, `admin_keys`, `admin_settings`,
  `admin_connectors`, `admin_quota`
- Any other admin endpoint through `api`, e.g.:

```js
await tools.cortex.api({ path: "/admin/users", method: "GET" })
await tools.cortex.api({
  path: "/keys",
  method: "POST",
  body: { name: "OpenCode" },
  confirm: true
})
```

### Full API surface

```js
await tools.cortex.openapi({ filter: "admin" })
await tools.cortex.openapi({ path: "/admin/users", method: "PUT" })
await tools.cortex.api({ path: "/journeys/48fd.../query", method: "POST", body: { query: "..." } })
```

`api` accepts any path under `https://cortex.example.com/api` and enforces
`enableWrites` + `confirm` for non-GET methods.

## Notes on “200%”

There is no literal 200% of a product; this bridge exposes the **full documented
REST surface** (226 OpenAPI paths) plus all retrieval MCP tools and the
undocumented Refine Code run endpoint used by the web UI. That is the practical
maximum. What you can actually do is still bounded by your account, role, the
target repo/work item, and the server's quotas.

## Security

- The config file is `0600`. It contains the PAT and possibly a JWT.
- Do not commit `config.json`, `.env`, or logs containing tokens.
- Writes are gated by `enableWrites` and a per-call `confirm: true`.
- The bridge redacts `cortex_...` tokens and bearer headers from errors.
- Never paste a PAT or JWT into chat; store credentials only in the 0600 config
  in `pat`. The old key expires 2027-01-06 but should be revoked sooner.
- The MCP-scoped key was accepted by the admin REST gate. This bridge does not
  rely on that; admin calls use the session JWT/admin token.

## Troubleshooting

- **`No AI Cortex PAT configured`** — put the new PAT in `pat` or export
  `CORTEX_PAT`.
- **`401 ... needs a user session`** — run `auth_request_otp` +
  `auth_verify_otp`; the JWT may have expired.
- **`403 ... lacks permission`** — the session's role cannot perform the action.
- **MCP server not listed in OpenCode** — check
  `~/.config/opencode/opencode.json` and run `opencode mcp list`; look at
  `~/.local/share/opencode/log/opencode.log` for `cortex`.
- **PAT works for retrieval but not admin** — expected. Use a session JWT or an
  admin-scoped org key in `adminToken`.
