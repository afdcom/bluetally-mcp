#!/usr/bin/env node
/**
 * BlueTally MCP server.
 *
 * Exposes the BlueTally asset-management REST API as Model Context Protocol
 * tools. Tools are generated dynamically from the bundled OpenAPI spec
 * (`spec/openapi.json`, produced by `scripts/build-spec.mjs`) — one tool per
 * operation. The BlueTally API takes all inputs as path or query parameters
 * (no JSON request bodies), which keeps the mapping straightforward.
 *
 * Configuration (environment variables):
 *   BLUETALLY_API_KEY    (required) API key, used as a Bearer token.
 *   BLUETALLY_TENANT_ID  (optional) Default tenant_id for multi-tenant accounts.
 *   BLUETALLY_BASE_URL   (optional) Override the API base URL.
 *   BLUETALLY_READONLY   (optional) "true" to expose only GET (read) operations.
 *   BLUETALLY_TOOLS      (optional) Comma-separated allowlist of operationIds.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const API_KEY = process.env.BLUETALLY_API_KEY;
const DEFAULT_TENANT_ID = process.env.BLUETALLY_TENANT_ID;
const READONLY = /^(1|true|yes)$/i.test(process.env.BLUETALLY_READONLY || "");
const TOOL_ALLOWLIST = (process.env.BLUETALLY_TOOLS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

if (!API_KEY) {
  console.error(
    "[bluetally-mcp] Missing BLUETALLY_API_KEY. Set it to your BlueTally API key " +
      "(Settings → API Keys in the BlueTally web app)."
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Load + index the bundled OpenAPI spec
// ---------------------------------------------------------------------------
const spec = JSON.parse(
  await readFile(join(__dirname, "..", "spec", "openapi.json"), "utf8")
);

const BASE_URL = (
  process.env.BLUETALLY_BASE_URL ||
  spec.servers?.[0]?.url ||
  "https://app.bluetallyapp.com/api/v1"
).replace(/\/+$/, "");

/**
 * Flatten the spec into a list of operations the server can serve.
 * Each entry: { name, method, path, description, parameters, inputSchema }.
 */
function buildOperations() {
  const ops = [];
  for (const [path, methods] of Object.entries(spec.paths || {})) {
    for (const [method, op] of Object.entries(methods)) {
      const name = op.operationId;
      if (!name) continue;
      if (READONLY && method.toLowerCase() !== "get") continue;
      if (TOOL_ALLOWLIST.length && !TOOL_ALLOWLIST.includes(name)) continue;

      const parameters = op.parameters || [];
      const properties = {};
      const required = [];
      for (const p of parameters) {
        const schema = { ...(p.schema || { type: "string" }) };
        if (p.description) schema.description = p.description;
        properties[p.name] = schema;
        // tenant_id is satisfied by BLUETALLY_TENANT_ID when configured, so
        // never force the caller to provide it.
        if (p.required && p.name !== "tenant_id") required.push(p.name);
      }

      const summary = op.summary || name;
      const description = [summary, op.description && op.description !== summary ? op.description : null]
        .filter(Boolean)
        .join(" — ");

      ops.push({
        name,
        method: method.toUpperCase(),
        path,
        description: `${description} [${method.toUpperCase()} ${path}]`,
        parameters,
        inputSchema: {
          type: "object",
          properties,
          required,
          additionalProperties: false,
        },
      });
    }
  }
  ops.sort((a, b) => a.name.localeCompare(b.name));
  return ops;
}

const OPERATIONS = buildOperations();
const OPERATIONS_BY_NAME = new Map(OPERATIONS.map((o) => [o.name, o]));

// ---------------------------------------------------------------------------
// Request execution
// ---------------------------------------------------------------------------
async function callBlueTally(op, args) {
  const input = { ...(args || {}) };

  // Substitute path parameters (e.g. /assets/{id}).
  let path = op.path;
  for (const p of op.parameters) {
    if (p.in === "path") {
      if (input[p.name] === undefined || input[p.name] === null) {
        throw new Error(`Missing required path parameter "${p.name}"`);
      }
      path = path.replace(
        new RegExp(`\\{${p.name}\\}`, "g"),
        encodeURIComponent(String(input[p.name]))
      );
      delete input[p.name];
    }
  }

  const url = new URL(BASE_URL + path);

  // Apply a default tenant_id for multi-tenant accounts unless overridden.
  if (
    DEFAULT_TENANT_ID &&
    input.tenant_id === undefined &&
    op.parameters.some((p) => p.name === "tenant_id")
  ) {
    input.tenant_id = DEFAULT_TENANT_ID;
  }

  // Remaining inputs are query parameters.
  const queryNames = new Set(
    op.parameters.filter((p) => p.in === "query").map((p) => p.name)
  );
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    if (!queryNames.has(key)) continue; // ignore unknown keys defensively
    url.searchParams.set(
      key,
      typeof value === "object" ? JSON.stringify(value) : String(value)
    );
  }

  const res = await fetch(url, {
    method: op.method,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      Accept: "application/json",
    },
  });

  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }

  if (!res.ok) {
    const detail =
      parsed && typeof parsed === "object"
        ? JSON.stringify(parsed)
        : String(parsed ?? "");
    throw new Error(`BlueTally API ${res.status} ${res.statusText}: ${detail}`);
  }

  return parsed;
}

// ---------------------------------------------------------------------------
// MCP server wiring
// ---------------------------------------------------------------------------
const server = new Server(
  { name: "bluetally-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: OPERATIONS.map((op) => ({
    name: op.name,
    description: op.description,
    inputSchema: op.inputSchema,
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const op = OPERATIONS_BY_NAME.get(request.params.name);
  if (!op) {
    return {
      isError: true,
      content: [{ type: "text", text: `Unknown tool: ${request.params.name}` }],
    };
  }
  try {
    const result = await callBlueTally(op, request.params.arguments || {});
    return {
      content: [
        { type: "text", text: JSON.stringify(result, null, 2) },
      ],
    };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: "text", text: err.message }],
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(
  `[bluetally-mcp] Ready. ${OPERATIONS.length} tools${
    READONLY ? " (read-only)" : ""
  } against ${BASE_URL}.`
);
