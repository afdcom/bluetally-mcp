# BlueTally MCP Server

A [Model Context Protocol](https://modelcontextprotocol.io) server that exposes the
[BlueTally](https://bluetally.com) asset-management API to MCP clients such as Claude
Desktop, Claude Code, and Cursor.

It generates **one tool per API operation** (91 in total) directly from BlueTally's
published OpenAPI definitions, covering assets, accessories, components, consumables,
licenses, employees, departments, locations, categories, manufacturers, suppliers,
products, statuses, depreciations, audits, maintenances, activity, tenants, and all
check-in / check-out flows.

## How it works

BlueTally doesn't publish a single consolidated OpenAPI document — each endpoint's
reference page embeds its own fragment. [`scripts/build-spec.mjs`](scripts/build-spec.mjs)
discovers every endpoint from the docs index, extracts the fragments, and merges them
into [`spec/openapi.json`](spec/openapi.json). The server
([`src/index.mjs`](src/index.mjs)) loads that bundled spec at startup and registers a
tool for each operation. Every BlueTally input is a path or query parameter (there are
no JSON request bodies), so each tool's input schema maps 1:1 to the operation's
parameters.

## Setup

```bash
npm install
```

The bundled spec is already committed. To refresh it against the latest BlueTally docs:

```bash
npm run build-spec
```

## Configuration

Set these environment variables (see [`.env.example`](.env.example)):

| Variable | Required | Description |
| --- | --- | --- |
| `BLUETALLY_API_KEY` | ✅ | Your API key (BlueTally web app → **Settings → API Keys**). Sent as a Bearer token. |
| `BLUETALLY_TENANT_ID` | | Default `tenant_id` for multi-tenant accounts; auto-added to every request that accepts it. |
| `BLUETALLY_READONLY` | | `true` to expose only read (`GET`) operations. |
| `BLUETALLY_TOOLS` | | Comma-separated allowlist of operationIds (e.g. `list-assets,get-asset`). |
| `BLUETALLY_BASE_URL` | | Override the API base URL (default `https://app.bluetallyapp.com/api/v1`). |

## Usage with Claude Desktop / Claude Code

Add to your MCP client config (e.g. `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "bluetally": {
      "command": "node",
      "args": ["D:\\Bluetally-MCP\\src\\index.mjs"],
      "env": {
        "BLUETALLY_API_KEY": "your-api-key-here"
      }
    }
  }
}
```

For Claude Code you can also run:

```bash
claude mcp add bluetally --env BLUETALLY_API_KEY=your-api-key-here -- node D:\\Bluetally-MCP\\src\\index.mjs
```

## Tool naming

Tools use BlueTally's `operationId`s. Examples:

- `list-assets`, `get-asset`, `create-asset`, `update-asset`, `delete-asset`
- `check-out-asset`, `check-in-asset`
- `list-employees`, `list-licenses`, `list-accessories`, `list-activity`
- `list-tenants-for-multi-tenant-users`

Each tool's description includes its HTTP method and path, e.g.
`List Assets — Returns all assets. [GET /assets]`.

## Rate limits

BlueTally allows up to 10,000 requests/hour and up to 1,000 results per request.

## License

MIT
