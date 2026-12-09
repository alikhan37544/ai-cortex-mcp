#!/usr/bin/env node
/**
 * AI Cortex MCP bridge — setup and login.
 *
 * Zero dependencies. Works interactively, or fully non-interactive so a coding
 * agent can set it up for someone else:
 *
 *   node setup.mjs --email you@company.com                 # sends an OTP
 *   node setup.mjs --email you@company.com --code 123456   # stores the session JWT
 *   node setup.mjs --install-clients                       # wires every detected client
 *   node setup.mjs --verify --json                         # health check
 *
 * Config: $CORTEX_CONFIG or ~/.config/ai-cortex-mcp/config.json (0600).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "server.js");

// Prefer a stable node path: process.execPath can be a version-pinned Cellar
// path that breaks after a Homebrew upgrade.
function stableNode() {
  if (process.platform === "win32") return process.execPath;
  const candidates =
    process.platform === "darwin"
      ? ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]
      : ["/usr/bin/node", "/usr/local/bin/node"];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }
  return process.execPath;
}
const NODE = stableNode();
const DEFAULT_BASE = "https://cortex.example.com";

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const next = argv[i + 1];
  return next && !next.startsWith("--") ? next : true;
};
const has = (name) => argv.includes(`--${name}`);

const CONFIG_PATH =
  (typeof flag("config") === "string" ? flag("config") : null) ||
  process.env.CORTEX_CONFIG ||
  path.join(os.homedir(), ".config", "ai-cortex-mcp", "config.json");

if (has("help") || has("h")) {
  console.log(`AI Cortex MCP bridge setup

Usage: node setup.mjs [options]

Connection
  --base-url URL        Cortex base URL (default ${DEFAULT_BASE})
  --mcp-url URL         Retrieval MCP URL (default <base>/mcp/)
  --config PATH         Config file (default ${CONFIG_PATH})
  --pat TOKEN           Retrieval PAT (optional; only for knowledge graph, logs, DB)
  --no-pat              Clear a stored PAT
  --writes / --no-writes  Enable/disable write tools (still need confirm=true)

Login (email OTP -> session JWT; no PAT needed for Patch/Refine/admin)
  --email ADDRESS       Login email (defaults to the stored email / CORTEX_EMAIL)
  --code CODE           Complete the login with the emailed code
  --otp                 Interactive: ask for email, send OTP, ask for code
  --no-login            Skip the login prompt in interactive mode

Clients (stdio config, one shared credential file)
  --install-clients     Write configs for detected clients
  --clients LIST        all | claude,cursor,vscode,copilot,codex,opencode
  --dry-run             Show what would be written, change nothing
  --print-config WHICH  Print the snippet for one client (or "json") and exit

Other
  --verify              Check the session against /api/auth/me
  --json                Machine-readable output (for coding agents)
  --help                This text

Examples
  node setup.mjs --otp
  node setup.mjs --email me@corp.com
  node setup.mjs --email me@corp.com --code 481516 --writes --install-clients
  node setup.mjs --install-clients --dry-run --json
`);
  process.exit(0);
}

const asJson = has("json");
let log = (...a) => {
  if (!asJson) console.log(...a);
};
const result = {};

// ---------------------------------------------------------------- config I/O
let config = {};
try {
  config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
} catch {}
const saved = (k, v) => {
  config[k] = v;
};

function saveConfig() {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", {
    mode: 0o600,
  });
  try {
    fs.chmodSync(CONFIG_PATH, 0o600);
  } catch {}
}

function ask(question, def = "") {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return rl
    .question(`${question}${def ? ` [${def}]` : ""}: `)
    .then((a) => {
      rl.close();
      return a.trim() || def;
    });
}

async function askHidden(question) {
  if (!process.stdin.isTTY) return ask(question);
  return new Promise((resolve, reject) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.resume();
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    let value = "";
    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\u0003") {
          cleanup();
          process.stdout.write("\n");
          return reject(new Error("Cancelled"));
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stdout.write("\n");
          return resolve(value);
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length) {
            value = value.slice(0, -1);
            process.stdout.write("\b \b");
          }
          continue;
        }
        value += ch;
        process.stdout.write("*");
      }
    };
    stdin.on("data", onData);
  });
}

// -------------------------------------------------------------------- helpers
function baseUrl() {
  return String(
    flag("base-url") || config.baseUrl || process.env.CORTEX_BASE_URL || DEFAULT_BASE,
  ).replace(/\/+$/, "");
}
function mcpUrl() {
  let u =
    flag("mcp-url") ||
    config.mcpUrl ||
    process.env.CORTEX_MCP_URL ||
    `${baseUrl()}/mcp/`;
  if (!u.endsWith("/")) u += "/";
  return u;
}
async function api(pathname, body, token) {
  const res = await fetch(`${baseUrl()}/api${pathname}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { ok: res.ok, status: res.status, data };
}
function apiError(r) {
  return r?.data?.detail || r?.data?.message || r?.data?.code || `HTTP ${r?.status}`;
}
function decodeJwt(t) {
  try {
    const p = t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(Buffer.from(p, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

const entry = () => ({
  type: "stdio",
  command: NODE,
  args: [SERVER],
  env: { CORTEX_CONFIG: CONFIG_PATH },
});

// --------------------------------------------------------------- client wiring
const home = os.homedir();
const CLIENT_PATHS = {
  claude: path.join(home, ".claude.json"),
  cursor: path.join(home, ".cursor", "mcp.json"),
  copilot: path.join(home, ".copilot", "mcp-config.json"),
  vscode:
    process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Code", "User", "mcp.json")
      : process.platform === "win32"
        ? path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Code", "User", "mcp.json")
        : path.join(home, ".config", "Code", "User", "mcp.json"),
  codex: path.join(home, ".codex", "config.toml"),
  opencode: path.join(home, ".config", "opencode", "opencode.json"),
};

function backup(p) {
  if (fs.existsSync(p) && fs.statSync(p).size > 0) {
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    fs.copyFileSync(p, `${p}.bak-${ts}`);
  }
}

function snippetFor(client) {
  if (client === "codex") {
    return `[mcp_servers.cortex]
command = "${NODE}"
args = ["${SERVER}"]
startup_timeout_sec = 30
tool_timeout_sec = 600

[mcp_servers.cortex.env]
CORTEX_CONFIG = "${CONFIG_PATH}"
`;
  }
  if (client === "opencode") {
    return JSON.stringify(
      { mcp: { servers: { cortex: { type: "local", command: [NODE, SERVER], environment: { CORTEX_CONFIG: CONFIG_PATH } } } } },
      null,
      2,
    );
  }
  const key = client === "vscode" ? "servers" : "mcpServers";
  return JSON.stringify({ [key]: { cortex: entry() } }, null, 2);
}

function installClient(client, dryRun) {
  const p = CLIENT_PATHS[client];
  if (!p) return { client, skipped: "unknown client" };
  if (dryRun) return { client, path: p, wouldWrite: true, snippet: snippetFor(client) };

  if (client === "codex") {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const cur = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
    if (cur.includes("[mcp_servers.cortex]")) {
      return { client, path: p, unchanged: true };
    }
    backup(p);
    fs.appendFileSync(
      p,
      `\n# AI Cortex MCP bridge\n[mcp_servers.cortex]\ncommand = "${NODE}"\nargs = ["${SERVER}"]\nstartup_timeout_sec = 30\ntool_timeout_sec = 600\n\n[mcp_servers.cortex.env]\nCORTEX_CONFIG = "${CONFIG_PATH}"\n`,
    );
    return { client, path: p, written: true };
  }

  fs.mkdirSync(path.dirname(p), { recursive: true });
  let data = {};
  if (fs.existsSync(p) && fs.statSync(p).size > 0) {
    backup(p);
    try {
      data = JSON.parse(fs.readFileSync(p, "utf8"));
    } catch (e) {
      return { client, path: p, error: `unparseable JSON: ${e.message}` };
    }
  }
  if (client === "opencode") {
    data.mcp = data.mcp || {};
    data.mcp.servers = data.mcp.servers || {};
    data.mcp.servers.cortex = {
      type: "local",
      command: [NODE, SERVER],
      environment: { CORTEX_CONFIG: CONFIG_PATH },
    };
  } else {
    const key = client === "vscode" ? "servers" : "mcpServers";
    data[key] = data[key] || {};
    data[key].cortex = entry();
  }
  fs.writeFileSync(p, JSON.stringify(data, null, 2) + "\n");
  try {
    fs.chmodSync(p, 0o600);
  } catch {}
  return { client, path: p, written: true };
}

// ---------------------------------------------------------------------- login
async function requestOtp(email) {
  const r = await api("/auth/otp/request", { email });
  if (!r.ok) throw new Error(`OTP request failed: ${apiError(r)}`);
  return r;
}
async function verifyOtp(email, code) {
  const r = await api("/auth/otp/verify", { email, code, client: "cortex-mcp" });
  if (!r.ok) throw new Error(`OTP verify failed: ${apiError(r)}`);
  const token = r.data?.token;
  if (!token) throw new Error("AI Cortex did not return a session token.");
  saved("sessionToken", token);
  const jwt = decodeJwt(token);
  return {
    token,
    email: r.data?.user?.email || email,
    user: r.data?.user || null,
    expiresAt: jwt?.exp ? new Date(jwt.exp * 1000).toISOString() : null,
  };
}

// ------------------------------------------------------------------ main flow
try {
  saved("baseUrl", baseUrl());
  saved("mcpUrl", mcpUrl());
  saved("timeoutMs", config.timeoutMs || 120000);

  const patFlag = flag("pat");
  if (typeof patFlag === "string") saved("pat", patFlag);
  if (has("no-pat")) saved("pat", "");

  if (has("writes")) saved("enableWrites", true);
  if (has("no-writes")) saved("enableWrites", false);

  saveConfig();
  result.config = CONFIG_PATH;

  // ---- login. The email is never hardcoded: flag > stored default > env > prompt.
  let email =
    typeof flag("email") === "string"
      ? flag("email")
      : config.email || process.env.CORTEX_EMAIL || "";
  let code = typeof flag("code") === "string" ? flag("code") : "";

  if (has("otp")) {
    email = email || (await ask("AI Cortex account email", config.email || ""));
    code = "";
  }

  if (email && !code) {
    saved("email", email);
    saveConfig();
    await requestOtp(email);
    result.otpSent = email;
    log(`\nOTP sent to ${email}. Check the inbox.`);
    if (process.stdin.isTTY && !has("json")) {
      code = (await askHidden("OTP code: ")).trim();
    } else if (!has("json")) {
      log("Re-run with --code <code> to finish.");
    }
  }

  if (email && code) {
    const v = await verifyOtp(email, code);
    saved("email", v.email || email);
    saveConfig();
    result.loggedIn = { email: v.email, expiresAt: v.expiresAt, user: v.user };
    log(`\nSigned in as ${v.email}. Session JWT stored (0600).`);
    log(`Expires: ${v.expiresAt || "unknown"}`);
  }

  // ---- verify
  if (has("verify") && config.sessionToken) {
    const res = await fetch(`${baseUrl()}/api/auth/me`, {
      headers: { Authorization: `Bearer ${config.sessionToken}` },
    });
    result.session = {
      valid: res.ok,
      status: res.status,
      user: res.ok ? await res.json().catch(() => null) : null,
    };
    log(`Session check: ${res.ok ? "valid" : `INVALID (HTTP ${res.status})`}`);
  }

  // ---- clients
  if (has("install-clients") || has("print-config")) {
    const which = String(flag("clients") || "all");
    const clients =
      which === "all"
        ? ["claude", "cursor", "vscode", "copilot", "codex", "opencode"]
        : which.split(",").map((s) => s.trim()).filter(Boolean);

    if (has("print-config")) {
      const target = String(flag("print-config") || "json");
      if (target === "json") {
        console.log(JSON.stringify(entry(), null, 2));
      } else {
        console.log(snippetFor(target));
      }
      process.exit(0);
    }

    const dry = has("dry-run");
    result.clients = clients.map((c) => installClient(c, dry));
    for (const c of result.clients) {
      if (c.skipped) log(`- ${c.client}: skipped (${c.skipped})`);
      else if (c.error) log(`- ${c.client}: ERROR ${c.error}`);
      else if (c.unchanged) log(`- ${c.client}: already configured (${c.path})`);
      else if (c.wouldWrite) log(`- ${c.client}: would write ${c.path}`);
      else if (c.written) log(`- ${c.client}: configured ${c.path}`);
    }
  }

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    log(`\nConfig: ${CONFIG_PATH}`);
    log("Next: restart the client you use, then call auth_status.");
    if (!config.pat) log("Retrieval (knowledge graph, logs, DB) also needs a PAT; Patch/Refine/admin do not.");
  }
} catch (e) {
  if (asJson) console.log(JSON.stringify({ error: String(e.message || e) }, null, 2));
  else console.error(`\nSetup failed: ${e.message || e}`);
  process.exit(1);
}
