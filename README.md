# statelode-bridge

[![npm version](https://img.shields.io/npm/v/statelode-bridge)](https://www.npmjs.com/package/statelode-bridge)
[![npm downloads](https://img.shields.io/npm/dm/statelode-bridge)](https://www.npmjs.com/package/statelode-bridge)
[![license](https://img.shields.io/npm/l/statelode-bridge)](./LICENSE)
[![MCP Registry](https://img.shields.io/badge/MCP_Registry-dev.statelode%2Fstatelode-1B1024)](https://registry.modelcontextprotocol.io)

`statelode-bridge` lets stdio-first MCP clients talk to StateLode's hosted Streamable HTTP
MCP endpoint.

```bash
npx statelode-bridge --token statelode_live_...
```

Prefer environment variables in checked-in IDE config:

```bash
STATELODE_TOKEN=statelode_live_... npx statelode-bridge
```

The bridge forwards newline-delimited JSON-RPC from stdio to `POST /mcp`, keeps
the `Mcp-Session-Id` header in sync, and relays `GET /mcp` server-sent events
back to stdio as JSON-RPC notifications.

## Teaching agents to use StateLode

Different IDEs auto-load different instruction files, so the bridge writes the
StateLode rules where each agent will actually see them. There are two commands.

### `setup` — once per machine

```bash
npx statelode-bridge setup        # add --dry-run to preview
```

Installs a **global** StateLode protocol into each installed IDE's global
instruction file — `~/.claude/CLAUDE.md` (Claude Code), `~/.codex/AGENTS.md`
(Codex), `~/.codeium/windsurf/memories/global_rules.md` (Windsurf) — and prints a
block to paste into the IDEs that keep global rules in app settings (Cursor → User
Rules; VS Code → Copilot instructions). It only touches IDEs that are installed,
and upserts a delimited block so it never clobbers your existing rules.

After setup, any agent:

- uses a repo's StateLode project when the repo has a `statelode.json`, and
- **offers to set one up (with your permission)** when it doesn't — so you don't
  have to initialize every project up front.

### `init` — pin one repo to a project

```bash
npx statelode-bridge init <project-slug>   # defaults to the directory name
```

Writes `statelode.json` (the marker that maps this repo to a StateLode project)
and a `## StateLode` block into every IDE's repo guide file so the project is in
context even without the global setup:

| File | IDE |
| --- | --- |
| `AGENTS.md` | Codex, Cursor |
| `CLAUDE.md` | Claude Code |
| `.github/copilot-instructions.md` | VS Code (Copilot) |
| `.cursor/rules/statelode.mdc` | Cursor (project rule, `alwaysApply`) |

Re-running is the refresh path: `npx statelode-bridge@latest init` rewrites every
guide block with the latest rules (we add agent hints over time) and keeps this
repo's existing pin — no need to pass the slug again. Use `@latest` so npx doesn't
serve a cached older bridge. For the global block, re-run `setup` the same way.
`--no-agents` writes only the marker.

> Keep your token in `STATELODE_TOKEN` (or the MCP server config) — never in
> `statelode.json` or any of the guide files.

## Marketplace manifests

StateLode's hosted server (`https://api.statelode.dev/mcp`, OAuth sign-in in the
browser) is described for each agent marketplace from this repo:

| File | Marketplace |
| --- | --- |
| `.cursor-plugin/plugin.json` + `mcp.json` | Grok Build (formerly Cursor) plugin marketplace |
| `gemini-extension.json` | Gemini CLI extensions gallery |
| `plugins/devin/.devin-plugin/plugin.json` | Devin marketplace (wrapped by CognitionAI/devin-marketplace) |
| `llms-install.md` | Setup steps agents such as Cline follow from the marketplace |
