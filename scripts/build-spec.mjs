#!/usr/bin/env node
/**
 * Builds a single bundled OpenAPI spec for the BlueTally API.
 *
 * The BlueTally developer portal does not publish one consolidated OpenAPI
 * document. Instead, every endpoint's reference page (`/reference/<slug>.md`)
 * embeds a self-contained OpenAPI fragment in a ```json code block. This script
 * discovers every endpoint slug from the docs index (`/llms.txt`), fetches each
 * page, extracts the embedded fragment, and merges all of them into a single
 * `spec/openapi.json` that the MCP server consumes at runtime.
 *
 * Re-run with `npm run build-spec` whenever BlueTally changes their API.
 */
import { writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

const DOCS_BASE = "https://developer.bluetally.com";
const LLMS_INDEX = `${DOCS_BASE}/llms.txt`;

/** Fetch a URL as text with a basic retry. */
async function fetchText(url, attempt = 1) {
  try {
    const res = await fetch(url, { headers: { "user-agent": "bluetally-mcp-spec-builder" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } catch (err) {
    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, 500 * attempt));
      return fetchText(url, attempt + 1);
    }
    throw new Error(`Failed to fetch ${url}: ${err.message}`);
  }
}

/** Pull the first ```json ... ``` block out of a markdown document. */
function extractJsonBlock(md) {
  const match = md.match(/```json\s*\n([\s\S]*?)\n```/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

async function main() {
  console.error("Fetching docs index…");
  const index = await fetchText(LLMS_INDEX);

  // Collect every /reference/<slug> link, excluding the prose getting-started page.
  const slugs = [
    ...new Set(
      [...index.matchAll(/https:\/\/developer\.bluetally\.com\/reference\/([a-z0-9-]+)/g)].map(
        (m) => m[1]
      )
    ),
  ].filter((slug) => slug !== "getting-started-with-your-api");

  console.error(`Found ${slugs.length} endpoint pages. Fetching…`);

  const spec = {
    openapi: "3.1.0",
    info: { title: "bluetally-api", version: "1.0" },
    servers: [{ url: "https://app.bluetallyapp.com/api/v1" }],
    components: { schemas: {}, securitySchemes: {} },
    security: [],
    paths: {},
  };

  let ok = 0;
  const failures = [];

  // Fetch in small batches to be polite to the docs host.
  const BATCH = 8;
  for (let i = 0; i < slugs.length; i += BATCH) {
    const batch = slugs.slice(i, i + BATCH);
    const results = await Promise.all(
      batch.map(async (slug) => {
        try {
          const md = await fetchText(`${DOCS_BASE}/reference/${slug}.md`);
          return { slug, frag: extractJsonBlock(md) };
        } catch (err) {
          return { slug, error: err.message };
        }
      })
    );

    for (const { slug, frag, error } of results) {
      if (error || !frag || !frag.paths) {
        failures.push(slug);
        continue;
      }
      // Merge paths (one operation per page; never clobber an existing method).
      for (const [path, methods] of Object.entries(frag.paths)) {
        spec.paths[path] = spec.paths[path] || {};
        for (const [method, op] of Object.entries(methods)) {
          if (!spec.paths[path][method]) {
            if (!op.operationId) op.operationId = slug;
            spec.paths[path][method] = op;
          }
        }
      }
      // Merge any shared component schemas / security schemes.
      Object.assign(spec.components.schemas, frag.components?.schemas || {});
      Object.assign(spec.components.securitySchemes, frag.components?.securitySchemes || {});
      if (Array.isArray(frag.security) && spec.security.length === 0) spec.security = frag.security;
      ok++;
    }
  }

  const operationCount = Object.values(spec.paths).reduce(
    (n, methods) => n + Object.keys(methods).length,
    0
  );

  await mkdir(join(ROOT, "spec"), { recursive: true });
  await writeFile(join(ROOT, "spec", "openapi.json"), JSON.stringify(spec, null, 2) + "\n");

  console.error(
    `\nDone. Pages merged: ${ok}/${slugs.length}. Operations: ${operationCount}. Paths: ${
      Object.keys(spec.paths).length
    }.`
  );
  if (failures.length) console.error(`Pages skipped (no usable fragment): ${failures.join(", ")}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
