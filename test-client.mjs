#!/usr/bin/env node
/**
 * Tiny stdio MCP smoke test. Does not write to AI Cortex.
 * Usage: CORTEX_PAT=cortex_... node test-client.mjs
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-mcp-test-"));
const BASE = (process.env.CORTEX_BASE_URL || "https://cortex.example.com").replace(/\/+$/, "");
const configPath = path.join(dir, "config.json");
fs.writeFileSync(
  configPath,
  JSON.stringify(
    {
      baseUrl: BASE,
      mcpUrl: `${BASE}/mcp/`,
      pat: "",
      sessionToken: "",
      adminToken: "",
      enableWrites: false,
      timeoutMs: 60000,
    },
    null,
    2,
  ),
  { mode: 0o600 },
);

const child = spawn(process.execPath, ["server.js"], {
  cwd: path.dirname(new URL(import.meta.url).pathname),
  env: {
    ...process.env,
    CORTEX_CONFIG: configPath,
    CORTEX_PAT: process.env.CORTEX_PAT || "",
  },
  stdio: ["pipe", "pipe", "pipe"],
});

const pending = new Map();
let nextId = 1;

const rl = readline.createInterface({ input: child.stdout });
rl.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id && pending.has(message.id)) {
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(JSON.stringify(message.error)));
    else resolve(message.result);
  }
});

child.stderr.on("data", (chunk) => {
  const text = String(chunk).trim();
  if (text) console.error("[server]", text);
});

function request(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }
    }, 120000);
  });
}

function textOf(result) {
  return (result?.content || [])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

function preview(value, n = 700) {
  const s = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return s.length > n ? s.slice(0, n) + "…" : s;
}

try {
  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "cortex-mcp-test", version: "1.0.0" },
  });
  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
  );

  const tools = await request("tools/list", {});
  console.log(`tools: ${tools.tools.length}`);
  console.log(tools.tools.map((t) => t.name).join(", "));

  const status = await request("tools/call", {
    name: "auth_status",
    arguments: {},
  });
  console.log("\nauth_status:\n" + preview(textOf(status)));

  if (process.env.CORTEX_BASE_URL) {
    const journeys = await request("tools/call", {
      name: "api",
      arguments: { path: "/journeys" },
    });
    console.log("\napi /journeys:\n" + preview(textOf(journeys), 300));

    const openapi = await request("tools/call", {
      name: "openapi",
      arguments: { filter: "patch" },
    });
    console.log("\nopenapi filter=patch:\n" + preview(textOf(openapi), 500));
  } else {
    console.log("\n(no CORTEX_BASE_URL; skipped REST checks)");
  }

  if (process.env.CORTEX_PAT) {
    const mcpTools = await request("tools/call", {
      name: "mcp_tools",
      arguments: {},
    });
    console.log("\nmcp_tools:\n" + preview(textOf(mcpTools), 700));

    const list = await request("tools/call", {
      name: "mcp_call",
      arguments: { tool: "list_journeys", arguments: {} },
    });
    console.log("\nmcp list_journeys:\n" + preview(textOf(list), 300));
  } else {
    console.log("\n(no CORTEX_PAT set; skipped retrieval MCP calls)");
  }

  console.log("\nOK (handshake + tools list; REST/retrieval checks need CORTEX_BASE_URL/CORTEX_PAT)");
} finally {
  try { rl.close(); } catch {}
  try { child.kill("SIGKILL"); } catch {}
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
  process.exit(0);
}
