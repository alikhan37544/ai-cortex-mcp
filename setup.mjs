#!/usr/bin/env node
/**
 * AI Cortex MCP bridge — setup and login.
 *
 * Zero dependencies. Works interactively, and fully non-interactively so a
 * coding agent can set it up for someone else:
 *
 *   node setup.mjs                                  # guided first run (TTY)
 *   node setup.mjs --email you@company.com          # send an OTP
 *   node setup.mjs --email you@company.com --code 123456
 *   node setup.mjs --install-clients                # detected clients only
 *   node setup.mjs --install-clients --clients all
 *   node setup.mjs --project /path/to/repo
 *   node setup.mjs --verify --json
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
const DEFAULT_BASE = "https://cortex.example.com";

// ---------------------------------------------------------------- args & paths
const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const next = argv[i + 1];
  return next && !next.startsWith("--") ? next : true;
};
const has = (name) => argv.includes(`--${name}`);
const asJson = has("json");

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

const CONFIG_PATH = path.resolve(
  expandHome(
    (typeof flag("config") === "string" ? flag("config") : null) ||
      process.env.CORTEX_CONFIG ||
      path.join(os.homedir(), ".config", "ai-cortex-mcp", "config.json"),
  ),
);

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

if (has("help") || has("h") || argv.includes("-h")) {
  console.log(`AI Cortex MCP bridge setup

Usage: node setup.mjs [options]

Guided first run
  node setup.mjs                asks base URL, email, OTP, then wires clients

Connection
  --base-url URL        Cortex base URL (stored; required for this install)
  --mcp-url URL         Retrieval MCP URL (default <base>/mcp/)
  --config PATH         Config file (default ${CONFIG_PATH})
  --pat TOKEN           Retrieval PAT (optional; knowledge graph, logs, DB)
  --no-pat              Clear a stored PAT
  --writes / --no-writes  Enable/disable write tools (still need confirm=true)

Login (email OTP -> session JWT; no PAT needed for Patch/Refine/admin)
  --email ADDRESS       Send an OTP to this address (must be explicit)
  --set-email ADDRESS   Store the login email only; sends nothing
  --code CODE           Complete the login (needs --email or a stored email)
  --otp                 Interactive: email + code prompts (TTY only)

Clients (stdio config, one shared credential file)
  --install-clients     Configure detected clients; --clients all for every one
  --clients LIST        all | claude,claude-desktop,cursor,vscode,copilot,codex,opencode
  --project [DIR]       Project scope (.mcp.json, .vscode/mcp.json, .cursor/mcp.json,
                        .codex/config.toml) in DIR, default cwd
  --dry-run             Show what would change; no disk writes, no network
  --print-config WHICH  Print one client's snippet (or "json") and exit

Other
  --verify              Check the stored session against /api/auth/me
  --json                Machine-readable output
  --help, -h            This text

Notes
  Setup only sends an OTP when you pass --email or --otp. Other commands never
  log in. Writes are off by default. The config file is a credential (0600).
`);
  process.exit(0);
}

let log = (...a) => {
  if (!asJson) console.log(...a);
};
const result = { config: CONFIG_PATH, errors: [] };
const fail = (msg) => {
  throw new Error(msg);
};

// ------------------------------------------------------------ config read/write
let config = {};
try {
  config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
} catch {}

function writeAtomic(p, content, mode = 0o600) {
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, p);
  try {
    fs.chmodSync(p, mode);
  } catch {}
}

function saveConfig() {
  const next = JSON.stringify(config, null, 2) + "\n";
  let prev = null;
  try {
    prev = fs.readFileSync(CONFIG_PATH, "utf8");
  } catch {}
  if (prev === next) return false;
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
  writeAtomic(CONFIG_PATH, next, 0o600);
  return true;
}

function backup(p) {
  if (!fs.existsSync(p) || fs.statSync(p).size === 0) return;
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const dst = `${p}.bak-${ts}`;
  fs.copyFileSync(p, dst);
  try {
    fs.chmodSync(dst, 0o600);
  } catch {}
  const dir = path.dirname(p);
  const prefix = `${path.basename(p)}.bak-`;
  const olds = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith(prefix))
    .sort();
  while (olds.length > 3) {
    try {
      fs.unlinkSync(path.join(dir, olds.shift()));
    } catch {}
  }
}

// ------------------------------------------------------------------ JSON / TOML
function sanitizeJsonc(text) {
  let out = "";
  let i = 0;
  let str = false;
  let esc = false;
  let line = false;
  let block = false;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (line) {
      if (c === "\n") {
        line = false;
        out += c;
      }
      i++;
      continue;
    }
    if (block) {
      if (c === "*" && n === "/") {
        block = false;
        i += 2;
      } else i++;
      continue;
    }
    if (str) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') str = false;
      i++;
      continue;
    }
    if (c === '"') {
      str = true;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && n === "/") {
      line = true;
      i += 2;
      continue;
    }
    if (c === "/" && n === "*") {
      block = true;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  // drop trailing commas outside strings
  let res = "";
  let s2 = false;
  let e2 = false;
  for (let j = 0; j < out.length; j++) {
    const c = out[j];
    if (s2) {
      res += c;
      if (e2) e2 = false;
      else if (c === "\\") e2 = true;
      else if (c === '"') s2 = false;
      continue;
    }
    if (c === '"') {
      s2 = true;
      res += c;
      continue;
    }
    if (c === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k++;
      if (out[k] === "}" || out[k] === "]") continue;
    }
    res += c;
  }
  return res;
}
const hasJsoncMarkers = (t) => /(^|\s)\/\/|\/\*/.test(t);

function parseLoose(text) {
  try {
    return { data: JSON.parse(text), jsonc: false };
  } catch (e1) {
    if (!hasJsoncMarkers(text)) throw e1;
    return { data: JSON.parse(sanitizeJsonc(text)), jsonc: true };
  }
}

const tomlString = (v) =>
  v.includes("'") ? `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : `'${v}'`;

function codexBlock(extraMain = [], extraEnv = []) {
  return [
    "[mcp_servers.cortex]",
    `command = ${tomlString(NODE)}`,
    `args = [${tomlString(SERVER)}]`,
    ...extraMain,
    "",
    "[mcp_servers.cortex.env]",
    `CORTEX_CONFIG = ${tomlString(CONFIG_PATH)}`,
    ...extraEnv,
    "",
  ].join("\n");
}

function stripCortexTables(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let skip = false;
  for (const line of lines) {
    const h = line.match(/^\s*\[([^\]]+)\]/);
    if (h) {
      const name = h[1].replace(/"/g, "").trim();
      skip = name === "mcp_servers.cortex" || name === "mcp_servers.cortex.env";
      if (skip) continue;
    } else if (skip) {
      continue;
    }
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

// Merge our keys into an existing cortex block and keep the user's extras
// (enabled, cwd, extra env). Reject layouts a text edit cannot merge safely.
function upsertCodex(text) {
  if (
    /^\s*mcp_servers\.cortex\s*=/m.test(text) ||
    /^\s*mcp_servers\.cortex\./m.test(text) ||
    /^\s*cortex\s*=\s*\{/m.test(text)
  ) {
    return {
      error:
        "config.toml uses an inline/dotted cortex table that cannot be merged safely; edit it by hand.",
    };
  }
  const lines = text.split(/\r?\n/);
  let sec = null;
  const main = [];
  const env = [];
  for (const line of lines) {
    const h = line.match(/^\s*\[([^\]]+)\]/);
    if (h) {
      const name = h[1].replace(/"/g, "").trim();
      sec =
        name === "mcp_servers.cortex"
          ? "main"
          : name === "mcp_servers.cortex.env"
            ? "env"
            : null;
      continue;
    }
    if (sec === "main") main.push(line);
    else if (sec === "env") env.push(line);
  }
  const keepMain = main.filter(
    (l) => l.trim() !== "" && !/^\s*(command|args)\s*=/.test(l),
  );
  const keepEnv = env.filter(
    (l) => l.trim() !== "" && !/^\s*CORTEX_CONFIG\s*=/.test(l),
  );
  const block = codexBlock(keepMain, keepEnv);
  const base = stripCortexTables(text);
  return { text: `${base ? `${base}\n\n` : ""}${block}` };
}

// -------------------------------------------------------------------- transport
function baseUrl() {
  return String(
    (typeof flag("base-url") === "string" ? flag("base-url") : null) ||
      config.baseUrl ||
      process.env.CORTEX_BASE_URL ||
      DEFAULT_BASE,
  ).replace(/\/+$/, "");
}
function mcpUrl() {
  let u =
    (typeof flag("mcp-url") === "string" ? flag("mcp-url") : null) ||
    config.mcpUrl ||
    process.env.CORTEX_MCP_URL ||
    `${baseUrl()}/mcp/`;
  if (!u.endsWith("/")) u += "/";
  return u;
}
function validateBase(u) {
  let url;
  try {
    url = new URL(u);
  } catch {
    fail(`Invalid base URL: "${u}". Pass --base-url https://your-cortex-host.`);
  }
  if (!/^https?:$/.test(url.protocol)) fail("Base URL must be http(s).");
  if (url.hostname.includes("example.com")) {
    fail(
      "The default host is a placeholder. Pass --base-url https://your-cortex-host (or set CORTEX_BASE_URL).",
    );
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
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

// --------------------------------------------------------------------- prompts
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

// -------------------------------------------------------------------- clients
const home = os.homedir();
const CLIENT_PATHS = {
  claude: path.join(home, ".claude.json"),
  "claude-desktop":
    process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : process.platform === "win32"
        ? path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json")
        : path.join(home, ".config", "Claude", "claude_desktop_config.json"),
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
const ALL_CLIENTS = [
  "claude",
  "claude-desktop",
  "cursor",
  "vscode",
  "copilot",
  "codex",
  "opencode",
];

function clientDetected(c) {
  const p = CLIENT_PATHS[c];
  if (!p) return false;
  if (fs.existsSync(p)) return true;
  if (c === "claude") return fs.existsSync(path.join(home, ".claude"));
  return fs.existsSync(path.dirname(p));
}

const entry = () => ({
  type: "stdio",
  command: NODE,
  args: [SERVER],
  env: { CORTEX_CONFIG: CONFIG_PATH },
});

function snippetFor(client) {
  if (client === "codex") return codexBlock();
  if (client === "opencode") {
    return JSON.stringify(
      {
        mcp: {
          servers: {
            cortex: {
              type: "local",
              command: [NODE, SERVER],
              environment: { CORTEX_CONFIG: CONFIG_PATH },
            },
          },
        },
      },
      null,
      2,
    );
  }
  const key = client === "vscode" ? "servers" : "mcpServers";
  return JSON.stringify({ [key]: { cortex: entry() } }, null, 2);
}

function canWrite(p) {
  try {
    if (fs.existsSync(p)) fs.accessSync(p, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function installClient(client, dryRun) {
  const p = CLIENT_PATHS[client];
  if (!p) return { client, error: `unknown client "${client}"` };

  if (client === "codex") {
    const cur = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
    const up = upsertCodex(cur);
    if (up.error) return { client, path: p, error: up.error };
    const next = up.text;
    if (next === cur.trimEnd() + "\n" || next === cur) {
      return { client, path: p, unchanged: true };
    }
    if (dryRun) return { client, path: p, wouldWrite: true };
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (!canWrite(p)) return { client, path: p, error: `not writable: ${p}` };
    backup(p);
    writeAtomic(p, next.endsWith("\n") ? next : `${next}\n`, 0o600);
    return { client, path: p, written: true };
  }

  const raw = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  let data = {};
  let jsonc = false;
  if (raw.trim()) {
    try {
      const parsed = parseLoose(raw);
      data = parsed.data;
      jsonc = parsed.jsonc;
    } catch (e) {
      return { client, path: p, error: `unparseable JSON: ${e.message}` };
    }
  }

  let target;
  if (client === "opencode") {
    data.mcp = data.mcp || {};
    data.mcp.servers = data.mcp.servers || {};
    target = {
      type: "local",
      command: [NODE, SERVER],
      environment: { CORTEX_CONFIG: CONFIG_PATH },
    };
    if (JSON.stringify(data.mcp.servers.cortex) === JSON.stringify(target)) {
      return { client, path: p, unchanged: true };
    }
    if (dryRun) return { client, path: p, wouldWrite: true, jsonc };
    data.mcp.servers.cortex = target;
  } else {
    const key = client === "vscode" ? "servers" : "mcpServers";
    data[key] = data[key] || {};
    target = entry();
    if (JSON.stringify(data[key].cortex) === JSON.stringify(target)) {
      return { client, path: p, unchanged: true };
    }
    if (dryRun) return { client, path: p, wouldWrite: true, jsonc };
    data[key].cortex = target;
  }

  fs.mkdirSync(path.dirname(p), { recursive: true });
  if (!canWrite(p)) return { client, path: p, error: `not writable: ${p}` };
  backup(p);
  writeAtomic(p, `${JSON.stringify(data, null, 2)}\n`, 0o600);
  return { client, path: p, written: true, jsonc };
}

function installProject(dir, dryRun) {
  const out = [];
  const targets = [
    [".mcp.json", "mcpServers"],
    [path.join(".vscode", "mcp.json"), "servers"],
    [path.join(".cursor", "mcp.json"), "mcpServers"],
  ];
  for (const [rel, key] of targets) {
    const p = path.join(dir, rel);
    const raw = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
    let data = {};
    if (raw.trim()) {
      try {
        data = parseLoose(raw).data;
      } catch (e) {
        out.push({ file: p, error: `unparseable JSON: ${e.message}` });
        continue;
      }
    }
    data[key] = data[key] || {};
    if (JSON.stringify(data[key].cortex) === JSON.stringify(entry())) {
      out.push({ file: p, unchanged: true });
      continue;
    }
    if (dryRun) {
      out.push({ file: p, wouldWrite: true });
      continue;
    }
    data[key].cortex = entry();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (!canWrite(p)) { out.push({ file: p, error: `not writable: ${p}` }); continue; }
    backup(p);
    writeAtomic(p, `${JSON.stringify(data, null, 2)}\n`, 0o644);
    out.push({ file: p, written: true });
  }

  return out;
}

// ---------------------------------------------------------------------- login
async function requestOtp(email) {
  validateBase(baseUrl());
  const r = await api("/auth/otp/request", { email });
  if (!r.ok) throw new Error(`OTP request failed: ${apiError(r)}`);
  return r;
}
async function verifyOtp(email, code) {
  validateBase(baseUrl());
  const r = await api("/auth/otp/verify", { email, code, client: "cortex-mcp" });
  if (!r.ok) throw new Error(`OTP verify failed: ${apiError(r)}`);
  const token = r.data?.token;
  if (!token) throw new Error("AI Cortex did not return a session token.");
  const jwt = decodeJwt(token);
  return {
    token,
    email: r.data?.user?.email || email,
    user: r.data?.user || null,
    expiresAt: jwt?.exp ? new Date(jwt.exp * 1000).toISOString() : null,
  };
}

function sessionInfo() {
  const t = config.sessionToken;
  if (!t) return null;
  const j = decodeJwt(t);
  return {
    token: t,
    email: j?.email || config.email || null,
    valid: !!(j && j.exp && j.exp * 1000 > Date.now() + 60_000),
    expiresAt: j?.exp ? new Date(j.exp * 1000).toISOString() : null,
  };
}

// ------------------------------------------------------------------- main flow
const ACTION_FLAGS = [
  "email", "set-email", "code", "otp", "install-clients", "print-config", "verify", "project",
  "writes", "no-writes", "pat", "no-pat", "base-url", "mcp-url", "config",
];
const hasAction = ACTION_FLAGS.some(has);

function clientList() {
  const which = flag("clients");
  if (which === "all") return ALL_CLIENTS;
  if (typeof which === "string") {
    return which
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((c) => (c === "claude_desktop" ? "claude-desktop" : c));
  }
  return ALL_CLIENTS.filter(clientDetected);
}

try {
  // Print-only path: no config load, no save, no network.
  if (has("print-config")) {
    const target = String(flag("print-config") || "json");
    if (target === "json") console.log(JSON.stringify(entry(), null, 2));
    else if (!CLIENT_PATHS[target] && target !== "codex" && target !== "opencode") {
      console.error(`Unknown client "${target}".`);
      process.exit(2);
    } else console.log(snippetFor(target));
    process.exit(0);
  }

  const dryRun = has("dry-run");
  let mutated = false;

  // ---- guided first run
  if (!hasAction && process.stdin.isTTY && !asJson) {
    console.log("\nAI Cortex MCP bridge setup\n");
    const current =
      config.baseUrl && !config.baseUrl.includes("example.com") ? config.baseUrl : "";
    const base = validateBase(
      await ask("Cortex base URL (e.g. https://ai-cortex.your-company.com)", current),
    );
    config.baseUrl = base;
    config.mcpUrl = `${base}/mcp/`;
    saveConfig();

    const sess = sessionInfo();
    let relog = !sess || !sess.valid;
    if (!relog) {
      console.log(`Already signed in as ${sess.email || "this account"} (expires ${sess.expiresAt}).`);
      relog = /^y/i.test(await ask("Sign in again anyway? (y/N)", "n"));
    }
    if (relog) {
      const stored = config.email || process.env.CORTEX_EMAIL || "";
      const email = await ask(
        `Email for OTP sign-in${stored ? ` (Enter keeps ${stored}, or type another address)` : ""}`,
        stored,
      );
      if (!email) fail("An email is required for sign-in.");
      const confirm = await ask(`Send the OTP to ${email}? (Y/n)`, "y");
      if (!/^y/i.test(confirm)) fail("Cancelled. Nothing was sent.");
      config.email = email;
      saveConfig();
      await requestOtp(email);
      console.log(`\nOTP sent to ${email}. Check the inbox.`);
      const code = (await askHidden("OTP code: ")).trim();
      if (!code) fail("No OTP code entered.");
      const v = await verifyOtp(email, code);
      config.sessionToken = v.token;
      config.email = v.email || email;
      saveConfig();
      console.log(`\nSigned in as ${v.email}. Expires ${v.expiresAt || "unknown"}.`);
      config.enableWrites = /^y/i.test(
        await ask("Enable write tools? Each write still needs confirm=true (y/N)", "n"),
      );
      saveConfig();
    }

    const detected = ALL_CLIENTS.filter(clientDetected);
    if (detected.length) {
      const yn = await ask(`Configure these clients now: ${detected.join(", ")}? (Y/n)`, "y");
      if (/^y/i.test(yn)) {
        for (const c of detected) {
          const r = installClient(c, false);
          if (r.written) console.log(`  configured ${c} (${r.path})${r.jsonc ? " — comments were removed" : ""}`);
          else if (r.unchanged) console.log(`  ${c} already configured`);
          else console.log(`  ${c}: ${r.error}`);
        }
      }
    }
    console.log(`\nDone. Config: ${CONFIG_PATH}`);
    console.log("Restart the client, then call auth_status.\n");
    process.exit(0);
  }

  // ---- validate flag shapes before touching anything
  if (flag("email") === true) fail("--email needs a value.");
  if (flag("set-email") === true) fail("--set-email needs a value.");
  if (flag("base-url") === true) fail("--base-url needs a value.");
  if (has("code") && typeof flag("code") !== "string") fail("--code needs a value.");
  if (has("verify") && !config.sessionToken) fail("No stored session. Sign in first with --email/--otp.");
  if (has("otp") && asJson) fail("--otp is interactive; use --email and --code with --json.");
  if (has("code") && typeof flag("email") !== "string" && !config.email) {
    fail("--code needs --email (or a stored email from a previous login).");
  }

  // ---- connection settings
  if (typeof flag("base-url") === "string") {
    config.baseUrl = validateBase(flag("base-url"));
    if (typeof flag("mcp-url") !== "string") config.mcpUrl = `${config.baseUrl}/mcp/`;
    mutated = true;
  }
  if (typeof flag("mcp-url") === "string") {
    if (!/^https?:\/\//.test(flag("mcp-url"))) fail("--mcp-url must be an http(s) URL.");
    config.mcpUrl = flag("mcp-url");
    mutated = true;
  }
  if (has("writes")) {
    config.enableWrites = true;
    mutated = true;
  }
  if (has("no-writes")) {
    config.enableWrites = false;
    mutated = true;
  }
  if (typeof flag("set-email") === "string") {
    const e = String(flag("set-email")).trim();
    if (!e.includes("@")) fail("--set-email needs a valid email address.");
    config.email = e;
    mutated = true;
  }
  if (typeof flag("pat") === "string") {
    config.pat = flag("pat");
    mutated = true;
  }
  if (has("no-pat")) {
    config.pat = "";
    mutated = true;
  }

  // ---- login (only when explicitly asked)
  let explicitEmail = typeof flag("email") === "string" ? flag("email") : "";
  let explicitCode = typeof flag("code") === "string" ? flag("code") : "";

  if (has("otp")) {
    if (asJson || !process.stdin.isTTY) {
      fail("--otp is interactive only. Use --email and --code instead.");
    }
    explicitEmail =
      explicitEmail || config.email || (await ask("Email for OTP sign-in", config.email || ""));
    if (!explicitEmail) fail("An email is required for sign-in.");
  }

  if (explicitEmail) {
    config.email = explicitEmail;
    mutated = true;
  }

  if (explicitEmail && !explicitCode) {
    if (dryRun) {
      result.otpWouldSend = explicitEmail;
      log(`Would send an OTP to ${explicitEmail} (dry run, nothing sent).`);
    } else {
      await requestOtp(explicitEmail);
      result.otpSent = explicitEmail;
      if (has("otp")) log(`\nOTP sent to ${explicitEmail}. Enter it below.`);
      else log(`\nOTP sent to ${explicitEmail}. Re-run with --code <code> to finish.`);
    }
  }

  if (has("otp") && !explicitCode && !dryRun) {
    explicitCode = (await askHidden("OTP code: ")).trim();
    if (!explicitCode) fail("No OTP code entered.");
  }

  if (explicitCode) {
    if (dryRun) {
      result.wouldVerify = explicitEmail || config.email;
    } else {
      const emailForCode = explicitEmail || config.email;
      const v = await verifyOtp(emailForCode, explicitCode);
      config.sessionToken = v.token;
      config.email = v.email || emailForCode;
      mutated = true;
      result.loggedIn = { email: v.email, expiresAt: v.expiresAt, user: v.user };
      log(`\nSigned in as ${v.email}. Session JWT stored (0600).`);
      log(`Expires: ${v.expiresAt || "unknown"}`);
    }
  }

  if (mutated && !dryRun) saveConfig();

  // ---- verify
  if (has("verify") && dryRun) {
    result.wouldVerify = true;
  } else if (has("verify")) {
    validateBase(baseUrl());
    const res = await fetch(`${baseUrl()}/api/auth/me`, {
      headers: { Authorization: `Bearer ${config.sessionToken}` },
    });
    result.session = {
      valid: res.ok,
      status: res.status,
      user: res.ok ? await res.json().catch(() => null) : null,
    };
    log(`Session check: ${res.ok ? "valid" : `INVALID (HTTP ${res.status})`}`);
    if (!res.ok) process.exitCode = 2;
  }

  // ---- clients
  if (has("install-clients")) {
    const clients = clientList();
    result.clients = clients.map((c) => installClient(c, dryRun));
    for (const c of result.clients) {
      if (c.error) {
        log(`- ${c.client}: ERROR ${c.error}`);
        result.errors.push(`${c.client}: ${c.error}`);
      } else if (c.unchanged) log(`- ${c.client}: already configured (${c.path})`);
      else if (c.wouldWrite) log(`- ${c.client}: would write ${c.path}`);
      else if (c.written) {
        log(`- ${c.client}: configured ${c.path}${c.jsonc ? " (comments removed)" : ""}`);
        if (c.jsonc) result.warnings = [...(result.warnings || []), `${c.client}: JSONC comments were removed`];
      }
    }
  }

  // ---- project scope
  if (has("project")) {
    const dir =
      typeof flag("project") === "string" ? path.resolve(expandHome(flag("project"))) : process.cwd();
    result.project = installProject(dir, dryRun);
    for (const r of result.project) {
      if (r.error) {
        log(`- project ${r.file}: ERROR ${r.error}`);
        result.errors.push(`${r.file}: ${r.error}`);
      } else if (r.unchanged) log(`- project ${r.file}: already configured`);
      else if (r.wouldWrite) log(`- project ${r.file}: would write`);
      else if (r.written) log(`- project ${r.file}: configured`);
    }
  }

  if (result.errors.length) process.exitCode = 2;

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    log(`\nConfig: ${CONFIG_PATH}`);
    const sess = sessionInfo();
    if (!sess) {
      log("No session yet. Sign in with:");
      log("  node setup.mjs --email you@company.com      # sends the OTP");
      log("  node setup.mjs --email you@company.com --code 123456");
      log("  node setup.mjs                              # guided, in a terminal");
    } else {
      log(
        `Session: ${sess.valid ? "valid" : "EXPIRED"} (${sess.email || "account"}) until ${sess.expiresAt || "unknown"}.`,
      );
    }
    if (!config.pat) log("Retrieval (knowledge graph, logs, DB) also needs a PAT; Patch/Refine/admin do not.");
  }
} catch (e) {
  if (asJson) console.log(JSON.stringify({ error: String(e.message || e) }, null, 2));
  else console.error(`\nSetup failed: ${e.message || e}`);
  process.exit(1);
}
