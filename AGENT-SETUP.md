# Set this up (for a coding agent or a human)

AI Cortex MCP bridge — 29 tools for Cortex retrieval, Patch AI, Refine AI Code
and admin APIs, over one stdio MCP server.

## What you need

- Node.js 18 or newer (`node --version`).
- An AI Cortex account on the target server (email + OTP). A PAT is **optional**
  and only adds knowledge-graph, logs and DB retrieval.

## 1. Unzip and place it

```sh
unzip ai-cortex-mcp-*.zip
mv ai-cortex-mcp ~/ai-cortex-mcp        # any stable path works
cd ~/ai-cortex-mcp
node setup.mjs --help
```

`node_modules` is bundled, so there is nothing to install. If you prefer a clean
install instead: `npm install --omit=dev`.

## 2. Log in (email OTP → session JWT, no PAT)

Interactive:

```sh
node setup.mjs --otp
```

Fully non-interactive (what a coding agent should do):

```sh
# sends the code to the inbox
node setup.mjs --email you@company.com --json

# after the human reads the email
node setup.mjs --email you@company.com --code 123456 --json
```

This writes `~/.config/ai-cortex-mcp/config.json` (mode 0600) with the session
JWT. Patch AI, Refine AI Code, the runner and admin tools work immediately.
Retrieval tools still need a PAT: `node setup.mjs --pat cortex_...`.

Check it:

```sh
node setup.mjs --verify --json
# or, from inside a client, call auth_status
```

## 3. Wire it into the clients you use

```sh
node setup.mjs --install-clients --json
```

It detects and configures **Claude Code, Cursor, VS Code / GitHub Copilot,
GitHub Copilot CLI, Codex CLI and OpenCode** using this machine's absolute node
and server paths, merging into existing files and backing them up first. Dry run:

```sh
node setup.mjs --install-clients --dry-run --json
```

Pick specific clients:

```sh
node setup.mjs --install-clients --clients claude,codex --json
```

Snippets for clients that are not installed (Claude Desktop, Windsurf, Zed,
JetBrains) are in `CLIENTS.md`. Print one directly:

```sh
node setup.mjs --print-config claude
node setup.mjs --print-config codex
node setup.mjs --print-config json
```

Restart the client after wiring; most read MCP config at startup.

## 4. Verify without a client

```sh
node test-client.mjs        # spawns the server and runs a read-only handshake
```

## Rules

- The config file is a credential. Keep it 0600, never commit it, never paste
  the JWT or PAT into chat.
- Writes are off by default. `--writes` enables them; every write tool still
  requires `confirm: true`.
- One config serves every client: log in once, all of them share the session.
- The bridge is stdio-only. Hosted clients (Claude web, ChatGPT connectors) need
  the remote endpoint instead; see `CLIENTS.md`.

## The delivery skill

`skills/cortex-refine-delivery/SKILL.md` documents the orchestration that ships
one phased PR through Refine AI Code. Copy it into `~/.claude/skills/`,
`~/.config/opencode/skills/` or paste into `AGENTS.md` /
`.github/copilot-instructions.md` if you want it always available.

## From a git clone

`node_modules` is not committed (to keep the repo small). Run `npm install` (or
`npm ci`) once before `node setup.mjs`.
