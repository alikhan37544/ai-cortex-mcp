#!/usr/bin/env node
/**
 * AI Cortex full-capability MCP bridge.
 *
 * - PAT  -> AI Cortex MCP retrieval server (knowledge graph, logs, DB)
 * - JWT  -> AI Cortex REST API (Patch AI, Refine AI Code, runner, admin)
 *
 * The server never logs or returns the PAT or session JWT.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const DEFAULT_BASE_URL = "https://cortex.example.com";
const DEFAULT_MCP_URL = "https://cortex.example.com/mcp/";
const CONFIG_PATH =
  process.env.CORTEX_CONFIG ||
  path.join(os.homedir(), ".config", "ai-cortex-mcp", "config.json");

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return {};
  }
}

let config = loadConfig();
let configMtime = 0;
try {
  configMtime = fs.statSync(CONFIG_PATH).mtimeMs;
} catch {}

function refreshConfig() {
  try {
    const stat = fs.statSync(CONFIG_PATH);
    if (stat.mtimeMs !== configMtime) {
      config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      configMtime = stat.mtimeMs;
    }
  } catch {}
}

function saveConfig(patch) {
  config = { ...config, ...patch };
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", {
    mode: 0o600,
  });
  try {
    fs.chmodSync(CONFIG_PATH, 0o600);
    configMtime = fs.statSync(CONFIG_PATH).mtimeMs;
  } catch {}
}

function baseUrl() {
  return (
    process.env.CORTEX_BASE_URL ||
    config.baseUrl ||
    DEFAULT_BASE_URL
  ).replace(/\/+$/, "");
}

function mcpUrl() {
  let u = process.env.CORTEX_MCP_URL || config.mcpUrl || DEFAULT_MCP_URL;
  if (!u.endsWith("/")) u += "/";
  return u;
}

function pat() {
  return process.env.CORTEX_PAT || config.pat || "";
}

function sessionToken() {
  return process.env.CORTEX_SESSION_TOKEN || config.sessionToken || "";
}

function loginEmail() {
  return process.env.CORTEX_EMAIL || config.email || "";
}

function adminToken() {
  return process.env.CORTEX_ADMIN_TOKEN || config.adminToken || "";
}

function writesEnabled() {
  const raw =
    process.env.CORTEX_ENABLE_WRITES ?? config.enableWrites ?? "false";
  return ["1", "true", "yes", "on"].includes(String(raw).toLowerCase());
}

function timeoutMs() {
  const n = Number(process.env.CORTEX_TIMEOUT_MS || config.timeoutMs || 120000);
  return Number.isFinite(n) && n > 0 ? n : 120000;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function truncate(value, limit = 80000) {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  if (s.length <= limit) return s;
  return s.slice(0, limit) + `\n… [truncated ${s.length - limit} chars]`;
}

function redact(value) {
  let s = typeof value === "string" ? value : JSON.stringify(value);
  s = s.replace(/cortex_[A-Za-z0-9_-]{10,}/g, "cortex_***");
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{10,}/gi, "Bearer ***");
  s = s.replace(
    /("?(?:api_key|token|sessionToken|pat|password|secret|authorization)"?\s*[:=]\s*")[^"]+(")/gi,
    "$1***$2",
  );
  return s;
}

function textResult(text, isError = false) {
  return {
    content: [{ type: "text", text: truncate(text, 100000) }],
    ...(isError ? { isError: true } : {}),
  };
}

function ok(value) {
  return textResult(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

function fail(message) {
  return textResult("Error: " + redact(message), true);
}

function decodeJwt(token) {
  try {
    const parts = String(token).split(".");
    if (parts.length < 2) return null;
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function pick(obj, keys) {
  const out = {};
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== "") {
      out[key] = obj[key];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// HTTP / REST
// ---------------------------------------------------------------------------

async function fetchWithTimeout(url, options = {}, timeout = timeoutMs()) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {}
    return {
      status: response.status,
      ok: response.ok,
      data,
      text,
    };
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error(`Request timed out after ${timeout} ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function needsSession(apiPath) {
  const p = apiPath.split("?")[0];
  return (
    /^\/(admin|keys|ingestion|source-connections|users|runner|patch|refine-code|ado-ext|skills)/.test(
      p,
    ) ||
    /^\/journeys\/[^/]+\/(keys|settings|credentials|connector-credentials|sources|sync|sync-jobs|audit-logs|contracts|subgraph|graph|knowledge)/.test(
      p,
    )
  );
}

function authForPath(apiPath) {
  const p = apiPath.split("?")[0];
  if (
    p === "/health" ||
    p === "/health/deps" ||
    p === "/auth/config" ||
    p === "/openapi.json" ||
    p.startsWith("/auth/otp/")
  ) {
    return "";
  }
  if (needsSession(p)) return sessionToken() || adminToken() || "";
  return sessionToken() || "";
}

async function rest(apiPath, options = {}) {
  const {
    method = "GET",
    query = {},
    body,
    auth,
    timeout,
  } = options;

  let cleanPath = apiPath;
  if (!cleanPath.startsWith("/")) {
    throw new Error(`API path must start with "/": ${cleanPath}`);
  }
  if (cleanPath.startsWith("/api/")) cleanPath = cleanPath.slice(4);
  if (cleanPath.includes("://") || cleanPath.startsWith("//") || cleanPath.includes("..")) {
    throw new Error(`Invalid API path: ${cleanPath}`);
  }

  const url = new URL(baseUrl() + "/api" + cleanPath);
  const mergedQuery = { ...query };
  if (cleanPath.includes("?")) {
    const [pathOnly, qs] = cleanPath.split("?");
    cleanPath = pathOnly;
    for (const [k, v] of new URLSearchParams(qs)) mergedQuery[k] = v;
  }
  for (const [k, v] of Object.entries(mergedQuery)) {
    if (v !== undefined && v !== null && v !== "") {
      url.searchParams.set(k, String(v));
    }
  }

  const token = auth === undefined ? authForPath(cleanPath) : auth;
  const headers = {
    Accept: "application/json",
    "User-Agent": "ai-cortex-mcp/1.0",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  return fetchWithTimeout(
    url.toString(),
    {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    },
    timeout || timeoutMs(),
  );
}

function apiError(response) {
  let detail =
    response.data?.detail ?? response.data?.message ?? response.text ?? "";
  if (typeof detail !== "string") detail = JSON.stringify(detail);
  let message = `AI Cortex API ${response.status}: ${detail}`;
  if (response.status === 401) {
    message +=
      "\nHint: this endpoint needs a user session. Run auth_request_otp, then auth_verify_otp; or put a session JWT in sessionToken.";
  } else if (response.status === 403) {
    message +=
      "\nHint: your account or role lacks permission for this action.";
  }
  return redact(message);
}

// ---------------------------------------------------------------------------
// AI Cortex MCP retrieval server (SSE JSON-RPC)
// ---------------------------------------------------------------------------

async function mcpRpc(method, params = {}) {
  const key = pat();
  if (!key) {
    throw new Error(
      `No AI Cortex PAT configured. Put it in "pat" in ${CONFIG_PATH}, or set CORTEX_PAT.`,
    );
  }

  const url = new URL(mcpUrl());
  url.searchParams.set("api_key", key);
  const id = Date.now() + Math.floor(Math.random() * 1000);
  const payload = { jsonrpc: "2.0", id, method, params };

  const response = await fetchWithTimeout(
    url.toString(),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": "ai-cortex-mcp/1.0",
      },
      body: JSON.stringify(payload),
    },
    Math.max(timeoutMs(), 120000),
  );

  if (!response.ok) {
    throw new Error(
      `AI Cortex MCP HTTP ${response.status}: ${redact(response.text).slice(0, 500)}`,
    );
  }

  let parsed = null;
  const events = response.text.split(/\r?\n\r?\n/);
  for (const event of events) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice(6))
      .join("\n");
    if (!data) continue;
    try {
      const obj = JSON.parse(data);
      if (String(obj.id) === String(id)) {
        parsed = obj;
        break;
      }
      if (obj.result || obj.error) {
        parsed = obj;
      }
    } catch {}
  }

  if (!parsed) {
    try {
      parsed = JSON.parse(response.text);
    } catch {
      throw new Error(
        "Could not parse AI Cortex MCP response: " +
          redact(response.text).slice(0, 500),
      );
    }
  }

  if (parsed.error) {
    throw new Error(
      `AI Cortex MCP error ${parsed.error.code}: ${parsed.error.message}`,
    );
  }
  return parsed.result;
}

function mcpText(result) {
  if (!result) return "";
  const parts = (result.content || [])
    .filter((item) => item.type === "text")
    .map((item) => item.text);
  if (parts.length) return parts.join("\n");
  if (result.structuredContent) return JSON.stringify(result.structuredContent);
  return JSON.stringify(result);
}

async function mcpCall(tool, args = {}) {
  const result = await mcpRpc("tools/call", {
    name: tool,
    arguments: { ...args, api_key: pat() },
  });
  const text = mcpText(result);
  if (result.isError) {
    throw new Error(text || `AI Cortex MCP tool ${tool} failed`);
  }
  return text;
}

async function mcpTools(name) {
  const result = await mcpRpc("tools/list", {});
  const tools = result.tools || [];
  if (name) {
    const found = tools.find((tool) => tool.name === name);
    if (!found) throw new Error(`Unknown AI Cortex MCP tool: ${name}`);
    return found;
  }
  return tools.map((tool) => ({
    name: tool.name,
    description: (tool.description || "").split("\n")[0],
    required: tool.inputSchema?.required || [],
  }));
}

// ---------------------------------------------------------------------------
// OpenAPI cache
// ---------------------------------------------------------------------------

let specCache = { at: 0, spec: null };

async function getSpec() {
  if (specCache.spec && Date.now() - specCache.at < 5 * 60 * 1000) {
    return specCache.spec;
  }
  const response = await rest("/openapi.json", { auth: "" });
  if (!response.ok) throw new Error(apiError(response));
  specCache = { at: Date.now(), spec: response.data };
  return response.data;
}

function resolveRefs(node, spec, depth = 0) {
  if (depth > 6 || node === null || typeof node !== "object") return node;
  if (node.$ref) {
    const pointer = node.$ref.replace(/^#\//, "").split("/");
    let current = spec;
    for (const part of pointer) current = current?.[part];
    return resolveRefs(current, spec, depth + 1);
  }
  if (Array.isArray(node)) {
    return node.map((item) => resolveRefs(item, spec, depth + 1));
  }
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    out[key] = resolveRefs(value, spec, depth + 1);
  }
  return out;
}

function compactOperation(spec, pathKey, method, operation) {
  return {
    path: pathKey,
    method: method.toUpperCase(),
    summary: operation.summary,
    tags: operation.tags,
    parameters: (operation.parameters || []).map((p) => ({
      name: p.name,
      in: p.in,
      required: !!p.required,
      schema: resolveRefs(p.schema || {}, spec),
    })),
    requestBody: operation.requestBody
      ? resolveRefs(operation.requestBody, spec)
      : undefined,
    responses: Object.fromEntries(
      Object.entries(operation.responses || {}).map(([code, response]) => [
        code,
        {
          description: response.description,
          schema: response.content?.["application/json"]?.schema
            ? resolveRefs(response.content["application/json"].schema, spec)
            : undefined,
        },
      ]),
    ),
  };
}

// ---------------------------------------------------------------------------
// Admin helpers
// ---------------------------------------------------------------------------

function safeSettingValue(row) {
  if (row.secret) return row.is_set ? "[set]" : "[unset]";
  const value = row.value;
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean" || typeof value === "number") return value;
  const s = typeof value === "string" ? value : JSON.stringify(value);
  if (
    /(^|[._-])(secret|token|password|passwd|credential|private|api[_-]?key|pat)([._-]|$)/i.test(
      row.key || "",
    )
  ) {
    return row.is_set ? "[set]" : "[unset]";
  }
  return s.length > 300 ? s.slice(0, 300) + "…" : s;
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: "auth_status",
    description:
      "Show AI Cortex auth state: PAT configured, session JWT configured, user/role/expiry, writes enabled. Never reveals secrets.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "auth_request_otp",
    description:
      "Send an AI Cortex email OTP to sign in and obtain a user session JWT (needed for Patch AI, Refine AI Code, runner and admin). Ask the user for the code, then call auth_verify_otp.",
    inputSchema: {
      type: "object",
      properties: {
        email: { type: "string", description: "Work email on an allowed domain." },
      },
      required: ["email"],
      additionalProperties: false,
    },
  },
  {
    name: "auth_verify_otp",
    description:
      "Verify the AI Cortex email OTP and store the resulting session JWT in the local config (0600). Does not return the token.",
    inputSchema: {
      type: "object",
      properties: {
        email: { type: "string" },
        code: { type: "string" },
        client: { type: "string", description: "Defaults to opencode." },
      },
      required: ["email", "code"],
      additionalProperties: false,
    },
  },
  {
    name: "auth_logout",
    description: "Clear the stored AI Cortex session JWT.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "api",
    description:
      "Call any AI Cortex REST endpoint under /api. GET is read-only. POST/PUT/PATCH/DELETE require enableWrites=true and confirm=true. Use openapi to discover paths and request bodies.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path relative to /api, e.g. /journeys or /admin/users.",
        },
        method: {
          type: "string",
          enum: ["GET", "POST", "PUT", "PATCH", "DELETE"],
          description: "Defaults to GET.",
        },
        query: {
          type: "object",
          additionalProperties: true,
          description: "Query parameters.",
        },
        body: {
          type: "object",
          additionalProperties: true,
          description: "JSON body for POST/PUT/PATCH/DELETE.",
        },
        confirm: {
          type: "boolean",
          description: "Must be true for any non-GET request.",
        },
        timeout_ms: {
          type: "integer",
          description: "Request timeout in milliseconds (max 600000).",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "openapi",
    description:
      "Discover AI Cortex REST capabilities from /api/openapi.json. With filter, lists matching paths. With path+method, returns the full operation with resolved request/response schemas.",
    inputSchema: {
      type: "object",
      properties: {
        filter: {
          type: "string",
          description: "Case-insensitive substring to match paths/summaries.",
        },
        path: { type: "string", description: "Exact path, e.g. /admin/users." },
        method: { type: "string", description: "HTTP method for path lookup." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mcp_tools",
    description:
      "List the tools exposed by the AI Cortex retrieval MCP server (knowledge graph, logs, DB). Pass name for the full schema.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Optional tool name." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mcp_call",
    description:
      "Call any AI Cortex retrieval MCP tool by name with arguments. The PAT is injected automatically. Use mcp_tools to discover names.",
    inputSchema: {
      type: "object",
      properties: {
        tool: { type: "string" },
        arguments: {
          type: "object",
          additionalProperties: true,
          description: "Tool arguments (api_key is injected).",
        },
      },
      required: ["tool"],
      additionalProperties: false,
    },
  },
  {
    name: "list_journeys",
    description:
      "List AI Cortex journeys (repos, branches, source counts). Uses the retrieval MCP when a PAT is present, otherwise the public /journeys API.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Filter by name, slug or repo." },
        repo_key: { type: "string", description: "Filter by repo name." },
        limit: { type: "integer", description: "Default 50, max 200." },
        filter_to_workspace: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "retrieve",
    description:
      "Run knowledge-graph retrieval for one journey (AI Cortex MCP retrieve_journey_context).",
    inputSchema: {
      type: "object",
      properties: {
        journey_id: { type: "string" },
        query: { type: "string" },
        context_budget: { type: "integer", description: "Default 8000." },
        seed_top_k: { type: "integer", description: "Default 20." },
        hop_limit: { type: "integer", description: "Default 2." },
      },
      required: ["journey_id", "query"],
      additionalProperties: false,
    },
  },
  {
    name: "retrieve_repo",
    description:
      "Resolve a repo URL to its journeys and retrieve merged context (AI Cortex MCP retrieve_repo_context).",
    inputSchema: {
      type: "object",
      properties: {
        repo_url: { type: "string" },
        query: { type: "string" },
        context_budget: { type: "integer" },
        seed_top_k: { type: "integer" },
        hop_limit: { type: "integer" },
        max_journeys: { type: "integer" },
      },
      required: ["repo_url", "query"],
      additionalProperties: false,
    },
  },
  {
    name: "blast_radius",
    description:
      "Compute the blast radius of changed files or a commit across connected journeys (AI Cortex MCP blast_radius).",
    inputSchema: {
      type: "object",
      properties: {
        repo_url: { type: "string" },
        commit_sha: { type: "string" },
        file_paths: { type: "array", items: { type: "string" } },
        journey_id: { type: "string" },
      },
      required: ["repo_url"],
      additionalProperties: false,
    },
  },
  {
    name: "logs_query",
    description:
      "Run a read-only tool on a production log/trace store (AI Cortex MCP logs_query). Use mcp_call logs_sources first for source ids and tools.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "e.g. s1" },
        tool: {
          type: "string",
          description: "e.g. list_services, search_errors, get_trace, find_traces_by_value, run_select_query.",
        },
        arguments: { type: "object", additionalProperties: true },
        environment: { type: "string" },
      },
      required: ["source", "tool"],
      additionalProperties: false,
    },
  },
  {
    name: "db_query",
    description:
      "Run a read-only tool on a journey's live database (AI Cortex MCP db_query). Use mcp_call db_sources first for source ids and tools.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "e.g. d1" },
        tool: { type: "string", description: "e.g. describe_table, query, find, aggregate, count." },
        arguments: { type: "object", additionalProperties: true },
        repo_url: { type: "string" },
        journey_id: { type: "string" },
      },
      required: ["source", "tool"],
      additionalProperties: false,
    },
  },
  {
    name: "list_patch_runs",
    description:
      "List Patch AI runs. Requires a session JWT (auth_verify_otp).",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string" },
        q: { type: "string" },
        limit: { type: "integer" },
        cursor: { type: "string" },
        who: { type: "string" },
        place: { type: "string" },
        since: { type: "string" },
        until: { type: "string" },
        page: { type: "integer" },
        pr_status: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_patch_run",
    description: "Get one Patch AI run, optionally with context. Requires a session JWT.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
        after: { type: "integer" },
        context: { type: "boolean" },
      },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
  {
    name: "get_patch_run_changes",
    description: "Get the code changes of a Patch AI run. Requires a session JWT.",
    inputSchema: {
      type: "object",
      properties: { run_id: { type: "string" } },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_refine_code_runs",
    description:
      "List Refine AI Code runs. Requires a session JWT (auth_verify_otp).",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string" },
        q: { type: "string" },
        limit: { type: "integer" },
        cursor: { type: "string" },
        ado_org: { type: "string" },
        work_item_id: { type: "integer" },
        refine_session_id: { type: "string" },
        who: { type: "string" },
        place: { type: "string" },
        since: { type: "string" },
        until: { type: "string" },
        page: { type: "integer" },
        pr_status: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_refine_code_run",
    description: "Get one Refine AI Code run, optionally with context. Requires a session JWT.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
        after: { type: "integer" },
        context: { type: "boolean" },
      },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
  {
    name: "start_refine_code_run",
    description:
      "Start a Refine AI Code run from a Refine session. executor=central runs Claude Code on AI Cortex (server-side) and creates a draft PR. Requires a session JWT, enableWrites=true and confirm=true.",
    inputSchema: {
      type: "object",
      properties: {
        journey_id: { type: "string" },
        refine_session_id: { type: "string" },
        session_id: { type: "string", description: "Alias for refine_session_id." },
        note: { type: "string" },
        branches: { type: "array", items: { type: "string" } },
        executor: {
          type: "string",
          enum: ["central", "local", "choice"],
          description: "Defaults to central.",
        },
        device_id: { type: "string" },
        tests: { type: "boolean" },
        model: { type: "string" },
        skills: { type: "boolean" },
        confirm: { type: "boolean" },
      },
      required: ["journey_id"],
      additionalProperties: false,
    },
  },
  {
    name: "start_patch_from_pr",
    description:
      "Start Patch AI on Azure DevOps PR comment threads. executor=central runs Claude Code on AI Cortex and creates a ready PR. Requires a session JWT, enableWrites=true and confirm=true.",
    inputSchema: {
      type: "object",
      properties: {
        repository_id: { type: "string" },
        pr_id: { type: "string" },
        thread_ids: { type: "array", items: { type: "integer" } },
        note: { type: "string" },
        executor: {
          type: "string",
          enum: ["central", "local", "choice"],
          description: "Defaults to central.",
        },
        device_id: { type: "string" },
        confirm: { type: "boolean" },
      },
      required: ["repository_id", "pr_id", "thread_ids"],
      additionalProperties: false,
    },
  },
  {
    name: "start_ado_automate",
    description:
      "Start AI Cortex automation from an Azure DevOps work item. Requires a session JWT, enableWrites=true and confirm=true.",
    inputSchema: {
      type: "object",
      properties: {
        ado_org: { type: "string", description: "e.g. my-ado-org" },
        work_item_id: { type: "integer" },
        work_item_type: { type: "string", description: "e.g. Bug, User Story" },
        note: { type: "string" },
        project_id: { type: "string" },
        project_name: { type: "string" },
        title: { type: "string" },
        device_id: { type: "string" },
        confirm: { type: "boolean" },
      },
      required: ["ado_org", "work_item_id", "work_item_type"],
      additionalProperties: false,
    },
  },
  {
    name: "admin_overview",
    description:
      "Read the AI Cortex org overview (journeys, counts). Requires a session JWT for an admin user, or an admin token.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "admin_users",
    description:
      "Read AI Cortex users (filtered, max 50 by default). Requires an admin session/token.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Filter by email/name/role." },
        limit: { type: "integer", description: "Default 50, max 200." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "admin_keys",
    description:
      "List org API keys (names, prefixes, scopes; never secrets). Requires an admin session/token.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "admin_settings",
    description:
      "Read global AI Cortex settings (filtered, secrets redacted). Requires an admin session/token.",
    inputSchema: {
      type: "object",
      properties: {
        filter: { type: "string", description: "Substring of the setting key/category." },
        limit: { type: "integer", description: "Default 100, max 300." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "admin_connectors",
    description:
      "List connector credential status (configured or not; never secrets). Requires an admin session/token.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "admin_quota",
    description:
      "Read quota for the current user or a given user id. Requires an admin session/token.",
    inputSchema: {
      type: "object",
      properties: { user_id: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "help",
    description:
      "Return a concise capability cheat sheet and safety rules for this AI Cortex MCP bridge.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

// ---------------------------------------------------------------------------
// Tool handlers
// ---------------------------------------------------------------------------

function requireConfirm(args, action) {
  if (!writesEnabled()) {
    throw new Error(
      `Writes are disabled. Set "enableWrites": true in ${CONFIG_PATH} (or CORTEX_ENABLE_WRITES=1).`,
    );
  }
  if (args.confirm !== true) {
    throw new Error(
      `Confirmation required for ${action}. Re-run with confirm: true. This starts a real AI Cortex run/write.`,
    );
  }
}

function requireAdminAuth() {
  if (!sessionToken() && !adminToken()) {
    throw new Error(
      "Admin access requires a session JWT for an admin user, or an admin token. Run auth_request_otp then auth_verify_otp.",
    );
  }
}

function requireSession() {
  if (!sessionToken()) {
    throw new Error(
      "This endpoint requires a user session JWT. Run auth_request_otp then auth_verify_otp, or put a JWT in sessionToken.",
    );
  }
}

async function handleApi(args) {
  const method = String(args.method || "GET").toUpperCase();
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    throw new Error(`Unsupported method: ${method}`);
  }
  let apiPath = String(args.path || "");
  if (!apiPath.startsWith("/")) throw new Error("path must start with /");
  if (apiPath.startsWith("/api/")) apiPath = apiPath.slice(4);

  const query = { ...(args.query || {}) };
  if (apiPath.includes("?")) {
    const [pathOnly, qs] = apiPath.split("?");
    apiPath = pathOnly;
    for (const [k, v] of new URLSearchParams(qs)) query[k] = v;
  }

  if (method !== "GET") {
    if (!writesEnabled()) {
      throw new Error(
        `Writes are disabled. Set "enableWrites": true in ${CONFIG_PATH} (or CORTEX_ENABLE_WRITES=1).`,
      );
    }
    if (args.confirm !== true) {
      throw new Error(
        `Confirmation required: ${method} ${apiPath}. Re-run with confirm: true.`,
      );
    }
  }

  if (needsSession(apiPath) && !sessionToken() && !adminToken()) {
    throw new Error(
      "This endpoint needs a session JWT (or admin token). Run auth_request_otp then auth_verify_otp.",
    );
  }

  const response = await rest(apiPath, {
    method,
    query,
    body: args.body,
    timeout: args.timeout_ms
      ? Math.min(Number(args.timeout_ms), 600000)
      : undefined,
  });
  if (!response.ok) throw new Error(apiError(response));
  const payload = response.data ?? response.text;
  return textResult(
    `HTTP ${response.status}\n` +
      (typeof payload === "string"
        ? payload
        : JSON.stringify(payload, null, 2)),
  );
}

async function handleOpenapi(args) {
  const spec = await getSpec();
  if (args.path) {
    const method = String(args.method || "GET").toLowerCase();
    const operation = spec.paths?.[args.path]?.[method];
    if (!operation) {
      throw new Error(`No operation ${method.toUpperCase()} ${args.path}`);
    }
    return ok(compactOperation(spec, args.path, method, operation));
  }

  const filter = String(args.filter || "").toLowerCase();
  const matches = [];
  for (const [pathKey, pathItem] of Object.entries(spec.paths || {})) {
    for (const [method, operation] of Object.entries(pathItem || {})) {
      if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
      const haystack = `${pathKey} ${operation.summary || ""} ${(operation.tags || []).join(" ")}`.toLowerCase();
      if (filter && !haystack.includes(filter)) continue;
      matches.push({
        path: pathKey,
        method: method.toUpperCase(),
        summary: operation.summary,
        tags: operation.tags,
      });
    }
  }

  if (filter) {
    return ok({
      filter: args.filter,
      count: matches.length,
      matches: matches.slice(0, 120),
    });
  }

  const tagCounts = {};
  for (const match of matches) {
    for (const tag of match.tags || ["untagged"]) {
      tagCounts[tag] = (tagCounts[tag] || 0) + 1;
    }
  }
  return ok({
    title: spec.info?.title,
    version: spec.info?.version,
    pathCount: Object.keys(spec.paths || {}).length,
    operationCount: matches.length,
    tags: tagCounts,
    hint: "Call openapi with filter to list paths, or path+method for full schemas.",
  });
}

async function handleListJourneys(args) {
  let data;
  if (pat()) {
    const raw = await mcpCall("list_journeys", {
      query: args.query || "",
      repo_key: args.repo_key || "",
      filter_to_workspace: args.filter_to_workspace === true,
    });
    try {
      data = JSON.parse(raw);
    } catch {
      return textResult(raw);
    }
  } else {
    const response = await rest("/journeys", { auth: "" });
    if (!response.ok) throw new Error(apiError(response));
    data = {
      total_journeys_found: Array.isArray(response.data)
        ? response.data.length
        : 0,
      journeys: (response.data || []).map((j) => ({
        journey_id: j.id,
        journey_name: j.name,
        journey_slug: j.slug,
        status: j.status,
        source_count: j.source_count,
        repos: [],
      })),
    };
  }

  let journeys = data.journeys || [];
  if (args.query) {
    const q = String(args.query).toLowerCase();
    journeys = journeys.filter((j) =>
      `${j.journey_name} ${j.journey_slug} ${(j.repos || []).join(" ")}`
        .toLowerCase()
        .includes(q),
    );
  }
  if (args.repo_key) {
    const q = String(args.repo_key).toLowerCase();
    journeys = journeys.filter((j) =>
      (j.repos || []).some((repo) => String(repo).toLowerCase().includes(q)),
    );
  }

  const limit = Math.max(1, Math.min(Number(args.limit || 50), 200));
  return ok({
    total_journeys_found: data.total_journeys_found ?? journeys.length,
    matched: journeys.length,
    journeys: journeys.slice(0, limit).map((j) => ({
      journey_id: j.journey_id,
      journey_name: j.journey_name,
      journey_slug: j.journey_slug,
      status: j.status,
      source_count: j.source_count,
      repos: (j.repos || []).slice(0, 20),
    })),
  });
}

async function handleAdminUsers(args) {
  requireAdminAuth();
  const response = await rest("/admin/users");
  if (!response.ok) throw new Error(apiError(response));
  let users = Array.isArray(response.data) ? response.data : [];
  if (args.query) {
    const q = String(args.query).toLowerCase();
    users = users.filter((u) =>
      `${u.email || ""} ${u.name || ""} ${u.role || ""} ${u.business_unit || ""}`
        .toLowerCase()
        .includes(q),
    );
  }
  const limit = Math.max(1, Math.min(Number(args.limit || 50), 200));
  return ok({
    total: users.length,
    users: users.slice(0, limit).map((u) => ({
      id: u.id,
      email: u.email,
      name: u.name,
      role: u.role,
      status: u.status,
      business_unit: u.business_unit,
      created_at: u.created_at,
    })),
  });
}

async function handleAdminSettings(args) {
  requireAdminAuth();
  const response = await rest("/admin/settings");
  if (!response.ok) throw new Error(apiError(response));
  let rows = Array.isArray(response.data) ? response.data : [];
  if (args.filter) {
    const f = String(args.filter).toLowerCase();
    rows = rows.filter(
      (row) =>
        String(row.key || "").toLowerCase().includes(f) ||
        String(row.category || "").toLowerCase().includes(f),
    );
  }
  const limit = Math.max(1, Math.min(Number(args.limit || 100), 300));
  return ok({
    total: rows.length,
    settings: rows.slice(0, limit).map((row) => ({
      key: row.key,
      category: row.category,
      value: safeSettingValue(row),
      type: row.value_type,
      editable_per_journey: row.editable_per_journey,
      secret: !!row.secret,
      is_set: row.is_set,
    })),
  });
}

async function handleAdminQuota(args) {
  requireAdminAuth();
  let userId = args.user_id;
  let me = null;
  if (!userId) {
    const meResponse = await rest("/auth/me");
    if (!meResponse.ok) throw new Error(apiError(meResponse));
    me = meResponse.data;
    userId = me?.id;
  }
  if (!userId) throw new Error("Could not determine current user id.");
  const response = await rest(`/admin/users/${encodeURIComponent(userId)}/quota`);
  if (!response.ok) throw new Error(apiError(response));
  return ok({ user_id: userId, email: me?.email, quota: response.data });
}

async function handleHelp() {
  return textResult(`# AI Cortex MCP — capability cheat sheet

## Auth
- PAT: used only for the AI Cortex retrieval MCP (knowledge graph, logs, DB).
- Session JWT: required for Patch AI, Refine AI Code, runner, keys, admin. Get it with:
  1. auth_request_otp { email }
  2. auth_verify_otp { email, code }
- Check with auth_status. Never put a PAT or JWT in chat.

## Knowledge base / retrieval
- list_journeys { query?, repo_key? }
- retrieve { journey_id, query }
- retrieve_repo { repo_url, query }
- blast_radius { repo_url, commit_sha?/file_paths? }
- mcp_tools -> list all retrieval MCP tools
- mcp_call { tool, arguments } -> any of: resolve_repo_journeys, retrieve_journey_context,
  retrieve_journey_context_balanced, retrieve_repo_context, merge_retrieval_results,
  blast_radius, check_file_impact, analyze_workspace_patch, list_journeys,
  logs_sources, logs_query, db_sources, db_query, retrieval_explorer

## Production logs / DB
- logs_query { source:"s1", tool:"list_services" }
- logs_query { source:"s1", tool:"search_errors", arguments:{ service:"...", since_minutes:60 } }
- mcp_call { tool:"logs_sources", arguments:{} }
- mcp_call { tool:"db_sources", arguments:{ repo_url:"..." } }
- db_query { source:"d1", tool:"query", arguments:{ ... } }

## Patch AI (central Claude Code, ready PRs)
- list_patch_runs / get_patch_run / get_patch_run_changes
- start_patch_from_pr { repository_id, pr_id, thread_ids:[...], confirm:true }
- start_ado_automate { ado_org:"my-ado-org", work_item_id, work_item_type, confirm:true }
- Central executor is configured server-side (claude-opus-5-5, branch cortex/patch).

## Refine AI Code (central or local, draft PRs)
- list_refine_code_runs / get_refine_code_run
- start_refine_code_run { journey_id, refine_session_id, executor:"central", confirm:true }

## Admin (session must be an admin user, or set adminToken)
- admin_overview, admin_users, admin_keys, admin_settings, admin_connectors, admin_quota
- Generic: api { path:"/admin/users", method:"GET" }
- Writes: api { path:"/keys", method:"POST", body:{name:"..."}, confirm:true }
- Other admin writes: PUT /admin/connector-credentials/{kind}, PUT /admin/users/{id}/role,
  PUT /admin/users/{id}/agent-access, POST /admin/agents/{agent}/output-connectors,
  POST /ingestion/repos, POST /ingestion/repos/{id}/sync.
- Use openapi { filter:"admin" } and openapi { path, method } for request schemas.

## Full API
- openapi { filter:"..." } -> discover paths
- openapi { path:"/admin/users", method:"PUT" } -> resolved body schema
- api { path, method, query?, body?, confirm? } -> any endpoint under /api

## Safety
- Writes require enableWrites=true AND confirm=true.
- The bridge never falls back to the retrieval PAT for admin calls.
- Rotate any PAT/JWT pasted into chat.`);
}

const HANDLERS = {
  auth_status: async () => {
    const session = sessionToken();
    const jwt = session ? decodeJwt(session) : null;
    let user = null;
    let sessionError = null;
    if (session) {
      const response = await rest("/auth/me", { auth: session });
      if (response.ok) user = response.data;
      else sessionError = apiError(response);
    }
    return ok({
      baseUrl: baseUrl(),
      mcpUrl: mcpUrl(),
      configPath: CONFIG_PATH,
      email: loginEmail() || null,
      patConfigured: !!pat(),
      sessionConfigured: !!session,
      adminTokenConfigured: !!adminToken(),
      writesEnabled: writesEnabled(),
      session: jwt
        ? {
            sub: jwt.sub,
            email: jwt.email,
            exp: jwt.exp ? new Date(jwt.exp * 1000).toISOString() : null,
          }
        : null,
      user,
      sessionError,
    });
  },

  auth_request_otp: async (args) => {
    const email = String(args.email || loginEmail()).trim();
    if (!email || !email.includes("@")) {
      throw new Error(
        "A valid email is required. Pass {email}, store a default with setup.mjs --email, or set CORTEX_EMAIL.",
      );
    }
    if (email !== config.email) saveConfig({ email });
    const response = await rest("/auth/otp/request", {
      method: "POST",
      body: { email },
      auth: "",
    });
    if (!response.ok) throw new Error(apiError(response));
    return ok({
      ok: true,
      message: `OTP requested for ${email}. Check the inbox, then call auth_verify_otp with the code.`,
      response: response.data,
    });
  },

  auth_verify_otp: async (args) => {
    const email = String(args.email || loginEmail()).trim();
    const code = String(args.code || "").trim();
    if (!email || !code) throw new Error("email and code are required. The email can come from config.email.");
    const response = await rest("/auth/otp/verify", {
      method: "POST",
      body: { email, code, client: args.client || "opencode" },
      auth: "",
    });
    if (!response.ok) throw new Error(apiError(response));
    const token = response.data?.token;
    if (!token) throw new Error("AI Cortex did not return a session token.");
    saveConfig({ sessionToken: token, email: response.data?.user?.email || email });
    const jwt = decodeJwt(token);
    return ok({
      ok: true,
      email: response.data?.user?.email || email,
      user: response.data?.user,
      expiresAt: jwt?.exp ? new Date(jwt.exp * 1000).toISOString() : null,
      storedAt: CONFIG_PATH,
      message:
        "Session JWT stored with 0600 permissions. Patch/Refine/admin tools are now available.",
    });
  },

  auth_logout: async () => {
    saveConfig({ sessionToken: "" });
    return ok({ ok: true, message: "Stored session JWT cleared." });
  },

  api: handleApi,
  openapi: handleOpenapi,
  mcp_tools: async (args) => ok(await mcpTools(args.name)),
  mcp_call: async (args) => {
    if (!args.tool) throw new Error("tool is required.");
    return textResult(await mcpCall(args.tool, args.arguments || {}));
  },
  list_journeys: handleListJourneys,

  retrieve: async (args) => {
    if (!args.journey_id || !args.query) throw new Error("journey_id and query are required.");
    return textResult(
      await mcpCall("retrieve_journey_context", {
        journey_id: args.journey_id,
        query: args.query,
        context_budget: args.context_budget ?? 8000,
        seed_top_k: args.seed_top_k ?? 20,
        hop_limit: args.hop_limit ?? 2,
      }),
    );
  },

  retrieve_repo: async (args) => {
    if (!args.repo_url || !args.query) throw new Error("repo_url and query are required.");
    return textResult(
      await mcpCall("retrieve_repo_context", {
        repo_url: args.repo_url,
        query: args.query,
        context_budget: args.context_budget ?? 8000,
        seed_top_k: args.seed_top_k ?? 20,
        hop_limit: args.hop_limit ?? 2,
        max_journeys: args.max_journeys ?? 5,
      }),
    );
  },

  blast_radius: async (args) => {
    if (!args.repo_url) throw new Error("repo_url is required.");
    return textResult(
      await mcpCall("blast_radius", {
        repo_url: args.repo_url,
        commit_sha: args.commit_sha,
        file_paths: args.file_paths,
        journey_id: args.journey_id,
      }),
    );
  },

  logs_query: async (args) => {
    if (!args.source || !args.tool) throw new Error("source and tool are required.");
    return textResult(
      await mcpCall("logs_query", {
        source: args.source,
        tool: args.tool,
        arguments: args.arguments || {},
        environment: args.environment || "",
      }),
    );
  },

  db_query: async (args) => {
    if (!args.source || !args.tool) throw new Error("source and tool are required.");
    return textResult(
      await mcpCall("db_query", {
        source: args.source,
        tool: args.tool,
        arguments: args.arguments || {},
        repo_url: args.repo_url || "",
        journey_id: args.journey_id || "",
      }),
    );
  },

  list_patch_runs: async (args) => {
    requireSession();
    const response = await rest("/patch/runs", {
      query: pick(args, [
        "status",
        "q",
        "limit",
        "cursor",
        "who",
        "place",
        "since",
        "until",
        "page",
        "pr_status",
      ]),
    });
    if (!response.ok) throw new Error(apiError(response));
    return ok(response.data);
  },

  get_patch_run: async (args) => {
    requireSession();
    if (!args.run_id) throw new Error("run_id is required.");
    const response = await rest(
      `/patch/runs/${encodeURIComponent(args.run_id)}`,
      { query: pick(args, ["after", "context"]) },
    );
    if (!response.ok) throw new Error(apiError(response));
    return ok(response.data);
  },

  get_patch_run_changes: async (args) => {
    requireSession();
    if (!args.run_id) throw new Error("run_id is required.");
    const response = await rest(
      `/patch/runs/${encodeURIComponent(args.run_id)}/changes`,
    );
    if (!response.ok) throw new Error(apiError(response));
    return ok(response.data);
  },

  list_refine_code_runs: async (args) => {
    requireSession();
    const response = await rest("/refine-code/runs", {
      query: pick(args, [
        "status",
        "q",
        "limit",
        "cursor",
        "ado_org",
        "work_item_id",
        "refine_session_id",
        "who",
        "place",
        "since",
        "until",
        "page",
        "pr_status",
      ]),
    });
    if (!response.ok) throw new Error(apiError(response));
    return ok(response.data);
  },

  get_refine_code_run: async (args) => {
    requireSession();
    if (!args.run_id) throw new Error("run_id is required.");
    const response = await rest(
      `/refine-code/runs/${encodeURIComponent(args.run_id)}`,
      { query: pick(args, ["after", "context"]) },
    );
    if (!response.ok) throw new Error(apiError(response));
    return ok(response.data);
  },

  start_refine_code_run: async (args) => {
    requireSession();
    requireConfirm(args, "start_refine_code_run");
    const journeyId = args.journey_id;
    const sessionId = args.refine_session_id || args.session_id;
    if (!journeyId || !sessionId) {
      throw new Error("journey_id and refine_session_id (or session_id) are required.");
    }
    const body = {
      executor: args.executor || "central",
    };
    if (args.note !== undefined) body.note = args.note;
    if (args.branches !== undefined) body.branches = args.branches;
    if (args.device_id !== undefined) body.device_id = args.device_id;
    if (args.tests !== undefined) body.tests = args.tests;
    if (args.model !== undefined) body.model = args.model;
    if (args.skills !== undefined) body.skills = args.skills;

    const response = await rest(
      `/journeys/${encodeURIComponent(journeyId)}/refine/code/sessions/${encodeURIComponent(sessionId)}/runs`,
      { method: "POST", body },
    );
    if (!response.ok) throw new Error(apiError(response));
    return ok(response.data);
  },

  start_patch_from_pr: async (args) => {
    requireSession();
    requireConfirm(args, "start_patch_from_pr");
    if (!args.repository_id || !args.pr_id) {
      throw new Error("repository_id and pr_id are required.");
    }
    if (!Array.isArray(args.thread_ids) || !args.thread_ids.length) {
      throw new Error("thread_ids must be a non-empty array of integers.");
    }
    const body = {
      thread_ids: args.thread_ids.map(Number),
      executor: args.executor || "central",
    };
    if (args.note !== undefined) body.note = args.note;
    if (args.device_id !== undefined) body.device_id = args.device_id;

    const response = await rest(
      `/ado-ext/pr/${encodeURIComponent(args.repository_id)}/${encodeURIComponent(args.pr_id)}/fix`,
      { method: "POST", body },
    );
    if (!response.ok) throw new Error(apiError(response));
    return ok(response.data);
  },

  start_ado_automate: async (args) => {
    requireSession();
    requireConfirm(args, "start_ado_automate");
    if (!args.ado_org || !args.work_item_id || !args.work_item_type) {
      throw new Error("ado_org, work_item_id and work_item_type are required.");
    }
    const body = {
      ado_org: args.ado_org,
      work_item_id: Number(args.work_item_id),
      work_item_type: args.work_item_type,
      note: args.note || "",
      project_id: args.project_id || "",
      project_name: args.project_name || "",
      title: args.title || "",
      device_id: args.device_id || null,
    };
    const response = await rest("/ado-ext/automate", { method: "POST", body });
    if (!response.ok) throw new Error(apiError(response));
    return ok(response.data ?? response.text);
  },

  admin_overview: async () => {
    requireAdminAuth();
    const response = await rest("/admin/org-overview");
    if (!response.ok) throw new Error(apiError(response));
    return ok(response.data);
  },

  admin_users: handleAdminUsers,
  admin_keys: async () => {
    requireAdminAuth();
    const response = await rest("/keys");
    if (!response.ok) throw new Error(apiError(response));
    const keys = (Array.isArray(response.data) ? response.data : []).map((k) => ({
      id: k.id,
      name: k.name,
      prefix: k.prefix,
      scopes: k.scopes,
      journey_id: k.journey_id,
      created_at: k.created_at,
      last_used_at: k.last_used_at,
    }));
    return ok({ total: keys.length, keys });
  },
  admin_settings: handleAdminSettings,
  admin_connectors: async () => {
    requireAdminAuth();
    const response = await rest("/admin/connector-credentials");
    if (!response.ok) throw new Error(apiError(response));
    return ok(response.data);
  },
  admin_quota: handleAdminQuota,
  help: handleHelp,
};

// ---------------------------------------------------------------------------
// MCP server
// ---------------------------------------------------------------------------

const server = new Server(
  { name: "cortex", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  refreshConfig();
  const name = request.params?.name;
  const args = request.params?.arguments || {};
  const handler = HANDLERS[name];
  if (!handler) return fail(`Unknown tool: ${name}`);
  try {
    return await handler(args);
  } catch (error) {
    return fail(error?.message || String(error));
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(
  `[ai-cortex-mcp] ready config=${CONFIG_PATH} pat=${pat() ? "yes" : "no"} session=${sessionToken() ? "yes" : "no"} writes=${writesEnabled() ? "yes" : "no"}`,
);
