# NimbleBrain

[![CI](https://github.com/NimbleBrainInc/nimblebrain/actions/workflows/ci.yml/badge.svg)](https://github.com/NimbleBrainInc/nimblebrain/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://github.com/NimbleBrainInc/nimblebrain/blob/main/LICENSE)
[![Bun](https://img.shields.io/badge/runtime-Bun-f9f1e1?logo=bun)](https://bun.sh)
[![MCP](https://img.shields.io/badge/protocol-MCP-8A2BE2)](https://modelcontextprotocol.io)

NimbleBrain Platform is the open-source runtime that runs agents and [MCP apps](https://modelcontextprotocol.io/extensions/apps/overview) on your systems, in your own infrastructure, with any model. Install an MCP app and you get more than tools: an interactive UI in the sidebar with live agent-UI data sync. Run the agent on demand or on a cron schedule. Full [ext-apps](https://apps.extensions.modelcontextprotocol.io/api/) host support on top of an agentic loop with skill-driven prompt composition.

Ships as container images on GHCR (`ghcr.io/nimblebraininc/nimblebrain-runtime`, `ghcr.io/nimblebraininc/nimblebrain-web`). Also exposes itself as an MCP server via Streamable HTTP so external MCP clients can consume the aggregated toolset.

## Quick Start

### Option 1: Docker (recommended)

```bash
# Prerequisites: Docker
export ANTHROPIC_API_KEY=sk-ant-...

# The identity provider. `dev` signs every request in as one local developer,
# with no login: keep it on your own machine.
echo '{"auth":{"adapter":"dev"}}' > instance.json

docker compose up
# Pulls ghcr.io/nimblebraininc/nimblebrain-runtime, nimblebrain-agent + nimblebrain-web
# Web UI:  http://localhost:27246
# API:     http://localhost:27246/v1/health
```

Every turn runs on the `agent` service, a [nimblebrain-agent](https://github.com/NimbleBrainInc/nimblebrain-agent) worker beside the runtime on Compose's internal network. Your model keys stay in the runtime's environment: the worker holds none, and the runtime hands each session the providers to call over its connection, which the worker accepts only when signed with the run key the runtime makes on first boot.

Open `http://localhost:27246` in your browser. The runtime does not start without `instance.json`; for a real identity provider (`oidc` or `workos`), see [instance.json](https://docs.nimblebrain.ai/config/instance-json/).

To build from source instead of pulling (e.g. when developing against local changes), run `docker compose up --build`.

**Apple Silicon and other arm64 hosts:** the images are published for `linux/amd64` and `linux/arm64`, so `docker compose up` pulls a native image on either.

### Option 2: Local development

```bash
# Prerequisites: Bun (https://bun.sh), Node.js 22+
export ANTHROPIC_API_KEY=sk-ant-...

bun install
bun run dev
# API on http://localhost:27247 (auto-restarts on file changes)
# Web on http://localhost:27246 (Vite HMR, proxies /v1/* to :27247)
```

One command, one terminal. Output is prefixed `[api]` / `[web]`. Ctrl+C stops both. The dev launchers write `{"auth":{"adapter":"dev"}}` to the workdir's `instance.json` when it has none.

For API-only development (no web client):

```bash
bun run dev:api
```

## How It Works

```
User message
    │
    ▼
┌─────────────────────────────────────────┐
│ Runtime.chat()                          │
│                                         │
│  1. Skill matching (triggers → keywords)│
│  2. System prompt composition           │
│  3. Tool filtering (per-skill scoping)  │
│  4. Run on the agent worker:            │
│     LLM call → tool execution → repeat  │
│  5. Conversation persistence            │
└─────────────────────────────────────────┘
    │
    ▼
ChatResult { response, toolCalls, tokens, ... }
```

The agent loops until the model stops calling tools, hits the iteration limit (default 10, max 25), or exceeds the token budget.

## How to Test and Verify

```bash
bun install
bun run verify           # lint → typecheck → test → test:web → test:integration

# Or individually:
bun run test             # Unit + integration tests
bun run lint             # Biome linter
bun run check            # TypeScript strict mode

# Web client — build verification
cd web && bun install
bun run build            # TypeScript + Vite build → dist/

# Docker — validate configs
docker compose config    # Validate compose file
```

## HTTP API

All endpoints require authentication (Bearer token or session cookie) unless noted. Auth is configured via `instance.json` — see the identity system docs.

A route that acts on a workspace names it in its path, `/v1/workspaces/:wsId/…`, and admits only a member of it: a malformed, unknown or non-member id gets `404 workspace_error`. Every other route acts on the caller, or on a file its own id locates, and names no workspace ([ADR-0037](./adr/0037-a-workspace-is-addressed-by-url-on-every-surface.md)). The path is the only way to name a workspace: a `ws_<id>-` qualified server, app or tool name is refused with `400`, and a `conversationId` on a chat or upload must be one of the caller's conversations in the path's workspace, or the request gets `404 conversation_not_found`, the same answer as for an id that does not exist.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | /v1/health | No | Health check |
| GET | /v1/bootstrap | Yes | Bootstrap workspace context (user, workspaces, shell config) |
| POST | /v1/workspaces/:wsId/chat/start | Yes | Start a turn that runs to completion on the server |
| GET | /v1/workspaces/:wsId/conversations/:id/events | Yes | Watch a conversation's turns (SSE) |
| POST | /v1/workspaces/:wsId/conversations/:id/cancel | Yes | Stop a conversation's in-flight turn |
| GET | /v1/workspaces/:wsId/apps/:name/resources/:path | Yes | Fetch app UI resource |
| POST | /v1/workspaces/:wsId/tools/call | Yes | Direct tool invocation |
| POST | /v1/workspaces/:wsId/resources/read | Yes | Read an MCP resource |
| POST | /v1/workspaces/:wsId/resources | Yes | Upload files (multipart) |
| GET | /v1/workspaces/:wsId/files/:fileId | Yes | Serve a stored file (one `Range` honoured) |
| GET | /v1/workspaces/:wsId/shell | Yes | Shell configuration (placements, endpoints) |
| GET | /v1/events | Yes | SSE workspace event stream |
| GET | /v1/auth/authorize | No | OAuth authorization redirect |
| GET | /v1/auth/callback | No | OAuth callback handler |
| POST | /v1/auth/logout | No | Clear session and refresh cookies (requires `Content-Type: application/json`) |
| POST | /v1/auth/refresh | No | Refresh access token |
| GET | /.well-known/oauth-protected-resource/mcp/:wsId | No | MCP OAuth discovery for one workspace (RFC 9728) |
| GET | /.well-known/oauth-authorization-server | No | AuthKit metadata proxy (RFC 8414) |
| POST/DELETE | /mcp/:wsId | Yes | A workspace's Streamable HTTP MCP server endpoint (GET returns 405; no standalone server→client SSE channel; bare `/mcp` is refused) |

## Architecture

NimbleBrain is both an MCP **client** (connecting to remote connectors over HTTP/SSE, and to the platform's own capabilities in-process) and an MCP **server** (exposing composed tools to external hosts via each workspace's `/mcp/<wsId>` Streamable HTTP endpoint). The `ToolRegistry` aggregates tools from all connected MCP servers into a single namespace, while skills scope tool access per task.

Three port interfaces isolate concerns:

| Port | Purpose | Implementations |
|------|---------|----------------|
| `ModelPort` | LLM provider | `AnthropicModelAdapter` (prompt caching), `EchoModelAdapter` (tests) |
| `ToolRouter` | Tool discovery + execution | `ToolRegistry` (MCP sources + inline sources), `StaticToolRouter` (tests) |
| `EventSink` | Observability | `WorkspaceLogSink`, `SseEventManager`, `ConsoleEventSink`, `DebugEventSink`, `NoopEventSink` |

### System Tools

All system tools are prefixed with `nb__` (the `nb` source name + `__` separator).

| Tool | Purpose |
|-----------|---------|
| `nb__status` | Platform status: overview, connectors, skills, or config (scope param) |
| `nb__search` | Unified search: installed tools or the connector catalog (scope param) |
| `nb__read_resource` | Read a resource from an installed app's MCP server: a `skill://` or `ui://` resource, or one of the app's records by URI |
| `nb__set_preferences` | Set user preferences (name, timezone, theme) |
| `nb__manage_tools` | Promote/release tools in the active set |
| `nb__call_tool` | Call a tool that is not in the tool list, for an agent whose tool list cannot change (the first call reads the tool's schema; see ADR-0080) |

Additional internal tools (UI-only, hidden from LLM) are listed in [Architecture Reference](#internal-system-tools-ui-only-hidden-from-llm).

### Skills

Skills are markdown files with YAML frontmatter. They inject system prompts and scope tool access:

```yaml
---
name: my-skill
description: What this skill does
metadata:
  triggers: ["exact phrase match"]
  keywords: [fuzzy, keyword, matching]
  category: domain
allowed-tools: ["server__*"]
---

# System prompt content injected when this skill matches
```

Skill matching is two-phase:
1. **Triggers** — exact substring match on the user message (first hit wins)
2. **Keywords** — count keyword hits, require minimum 2 to qualify

Two categories of skills:
- **Core** (`src/skills/core/`) — always injected into the system prompt (e.g., `bootstrap.md` teaches meta-tool usage)
- **User-matchable** — loaded from `src/skills/builtin/` (currently empty), `~/.nimblebrain/skills/`, and config-specified directories

### Connectors

A connector is a remote MCP server the platform connects to over Streamable HTTP
or SSE. The runtime orchestrates over remote MCP: it holds a URL and a
credential, and never downloads, verifies, or executes a server's code — so
supply-chain review lives where a server is built and published, not in a process
that also holds tenant credentials. Every connector is aggregated into the same
unified tool namespace by the `ToolRegistry`.

No connectors are installed by default. Conversations and scheduled tasks are built-in plugins the runtime starts by default (`packages/conversations`, `packages/tasks`); the other platform apps (files, usage, and the rest) are built in as in-process MCP sources (see `src/platform/`). Install connectors from the connectors catalog. Tool visibility follows the tiered surfacing rules described under [Tiered Tool Surfacing](#tiered-tool-surfacing).

## Configuration

NimbleBrain splits configuration across two files:

- **`nimblebrain.json`** — instance-level settings (models, HTTP, logging, limits, feature flags). One file per deployment.
- **`workspace.json`** — per-workspace settings (connectors, skill directories, optional model overrides). One file per workspace under `<workDir>/workspaces/<ws-id>/`.

This split is the workspace isolation boundary: two workspaces in the same deployment can install different connectors without touching the instance config. See [Workspace Isolation](#workspace-isolation) below.

### `nimblebrain.json` (instance config)

Create a `nimblebrain.json` in your working directory. A minimal file:

```json
{
  "$schema": "https://schemas.nimblebrain.ai/config/v1/config.schema.json",
  "version": "1"
}
```

A fully specified example:

```json
{
  "$schema": "https://schemas.nimblebrain.ai/config/v1/config.schema.json",
  "version": "1",
  "models": {
    "default":   "anthropic:claude-sonnet-5-5",
    "fast":      "anthropic:claude-haiku-4-5-20251001"
  },
  "providers": {
    "anthropic": { "apiKey": "sk-ant-..." },
    "openai":    { "apiKey": "sk-..." }
  },
  "http":      { "port": 27247, "host": "127.0.0.1" },
  "logging":   { "dir": "~/.nimblebrain/logs", "level": "normal", "retentionDays": 30 },
  "telemetry": { "enabled": false },
  "files":     { "maxFileSize": 26214400, "maxFilesPerMessage": 10 },
  "features":  { "toolDiscovery": true },
  "maxIterations": 25,
  "maxInputTokens": 500000,
  "workDir": "~/.nimblebrain"
}
```

**Model slots.** `models` takes two named slots — `default` (every chat turn) and `fast` (titles, the home briefing, and both history folds). Each is a `provider:model-id` string. `providers` supplies per-provider API keys when you want to mix providers across slots. A slot left unset resolves to the default model of a configured provider, so an install keyed for any one provider works without naming a model; with none configured, or behind a model gateway, it is `anthropic:claude-sonnet-5-5`.

**Feature flags.** All default to `true`. Disable a flag to remove the capability entirely — the tool is unregistered, not visible to the LLM, and `POST /v1/workspaces/:wsId/tools/call` returns 403. See [Feature Flags](#feature-flags) for the full set.

### `workspace.json` (per-workspace config)

Each workspace has its own config at `<workDir>/workspaces/<ws-id>/workspace.json`.

```json
{
  "id": "ws_d6cb464050493d41",
  "name": "Product",
  "members": [{ "userId": "usr_default", "role": "admin" }],
  "connectors": [
    { "url": "https://mcp.example.com/mcp", "serverName": "example" }
  ],
  "skillDirs": ["./skills"],
  "models": { "default": "anthropic:claude-opus-4-6" }
}
```

`connectors`, `skillDirs`, and optional `models` overrides live here, not in `nimblebrain.json`. `skillDirs`, `home` and `preferences` placed at the top level of `nimblebrain.json` are stripped on load — the runtime treats them as configuration errors rather than falling back to a global scope. A workspace-shaped `connectors` array there is rejected outright, because in that file the name is the provider and gateway block.

### Workspace Isolation

Connectors, tool registries, and conversation data are scoped to a workspace. Every tool handler resolves its workspace via `runtime.requireWorkspaceId()` before touching data. It resolves from the workspace the request names, and throws when none is in scope.

Two workspaces that install the same connector spawn independent subprocesses with data directories under `<workDir>/workspaces/<wsId>/data/<connector>/`, so their entity data never crosses. Sidebar placements, briefing facets, and the app list are filtered per workspace.

### Running the runtime

The runtime is launched with `bun` (there is no `nb` binary):

```bash
bun run start    # serve: HTTP API server (production)
bun run dev      # dev mode: API with file watching + web HMR, and an agent worker
```

`bun run start` is `bun run src/cli/index.ts serve`; that explicit form (with `--config`, `--port`) is exactly what the container runs. The runtime alone runs no agent: every turn runs on an agent worker, so `bun run start` (and the runtime image on its own) refuses to start until one is named, with `NB_AGENT_RUNTIME` and `NB_AGENT_RUNTIME_URL` or `execution` in `nimblebrain.json`. `bun run dev` and the Compose file start a worker and name it. Everything else — connectors, skills, credentials, tasks, telemetry — is managed from the web UI and the agent's tools, not the CLI.

### Flags

Pass flags after the command, e.g. `bun run start --port 8080` or `bun run dev --no-web`:

| Flag | Scope | Purpose |
|------|-------|---------|
| `--config <path>`, `-c` | serve, dev | Config file (default: `./nimblebrain.json`) |
| `--debug` | serve, dev | Enable debug event logging |
| `--port <number>` | serve, dev | HTTP server port (default: 27247) |
| `--no-web` | dev | Skip web dev server (API only) |

The working directory is set via `NB_WORK_DIR` (see Environment Variables).

### Environment Variables

**Model providers**

| Variable | Purpose |
|----------|---------|
| `ANTHROPIC_API_KEY` | Anthropic API key (required unless set via `providers.anthropic.apiKey`) |
| `OPENAI_API_KEY` | OpenAI API key (when using `openai:*` model slots) |
| `GEMINI_API_KEY` | Google Gemini API key (when using `google:*` model slots). `GOOGLE_GENERATIVE_AI_API_KEY` is read while it is unset, and is deprecated. |
| `GREENPT_API_KEY` | GreenPT API key (when using `greenpt:*` model slots) |
| `CLOUDFLARE_API_KEY`, `CLOUDFLARE_ACCOUNT_ID` | Cloudflare API token and account id (when using `cloudflare:*` model slots) |
| `NEBIUS_API_KEY` | Nebius Token Factory API key (when using `nebius:*` model slots) |
| `XAI_API_KEY` | xAI API key (when using `xai:*` model slots) |

**Runtime**

| Variable | Purpose |
|----------|---------|
| `NB_WORK_DIR` | Override working directory (takes precedence over config) |
| `NB_HOST` | Address the HTTP server listens on (default: `127.0.0.1`; the Docker image sets `0.0.0.0`). Wins over `http.host` |
| `ALLOWED_ORIGINS` | Comma-separated allowed CORS origins (for cookie-based auth) |
| `NB_CHAT_RATE_LIMIT` | Chat requests per minute per user (default: 20) |
| `NB_TOOL_RATE_LIMIT` | Tool calls per minute per user (default: 60) |
| `NB_TIMEZONE` | Default IANA timezone for people whose profile names none (default: `UTC`); a profile's own timezone wins |
| `NB_CONNECTOR_START_CONCURRENCY` | Max connectors started in parallel at boot (default: 4, set to 1 for sequential) |
| `NB_HOST_URL` | Public host URL for OAuth redirects |
| `NB_HSTS` | `Strict-Transport-Security` value (default: `max-age=31536000; includeSubDomains`). Set to `""` to disable — e.g., when a reverse proxy already emits this header |
| `NB_CSP` | `Content-Security-Policy` value (default: `default-src 'none'; frame-ancestors 'none'; base-uri 'none'`). Set to `""` to disable |

**Identity & telemetry**

| Variable | Purpose |
|----------|---------|
| `WORKOS_API_KEY` | WorkOS API key (when `auth.adapter: "workos"` in `instance.json`) |
| `POSTHOG_API_KEY` | Where anonymous telemetry goes; nothing is sent until a person says yes |
| `DO_NOT_TRACK` | Set to `1` to disable telemetry |

## Programmatic API

```typescript
import { Runtime } from "nimblebrain";

const runtime = await Runtime.start({
  providers: { anthropic: {} },
  store: { type: "memory" },
});

const result = await runtime.chat({ message: "What can you help me with?" });
console.log(result.response);

await runtime.shutdown();
```

### Key Types

```typescript
interface ChatRequest {
  message: string;
  conversationId?: string;  // Resume existing conversation
  model?: string;           // Override model for this request
  maxIterations?: number;   // Override iteration limit
  workspaceId?: string;     // Target workspace
  fileRefs?: FileReference[];  // Attached files for context
  contentParts?: ContentPart[];
}

interface ChatResult {
  response: string;
  conversationId: string;
  skillName: string | null;
  toolCalls: Array<{
    id: string;
    name: string;
    input: Record<string, unknown>;
    output: string;
    ok: boolean;
    ms: number;
    errorReason?: string;
  }>;
  stopReason: string;
  usage: TurnUsage;
}
```

## Project Structure

```
src/
├── index.ts              Public API exports
├── run/                The kernel's shared vocabulary: the tool-call contract and the event catalog
├── execution/            Agent runtimes a run executes on (ACP workers), the tool projection
├── runtime/              High-level orchestration
│   ├── runtime.ts        Runtime.start() → runtime.chat()
│   ├── types.ts          RuntimeConfig, ChatRequest, ChatResult
│   ├── tools.ts          filterTools (skill-scoped tool filtering)
│   ├── features.ts       Feature flags resolution and tool gating
│   └── workspace-runtime.ts  Per-workspace connector startup
├── identity/             Authentication adapters
│   ├── provider.ts       IdentityProvider interface, UserIdentity type
│   ├── providers/dev.ts  Dev mode (no auth)
│   ├── providers/oidc.ts OIDC provider (JWT verification)
│   ├── providers/workos.ts WorkOS provider (OAuth + AuthKit MCP)
│   └── instance.ts       Instance configuration loading
├── workspace/            Multi-tenant workspace system
│   ├── workspace-store.ts  Workspace CRUD operations
│   ├── types.ts          Workspace, WorkspaceMember, WorkspaceRole
│   └── scaffold.ts       Workspace initialization helpers
├── connectors/           Connectors, split by the question each part answers
│   ├── runtime/          A live connection's life: lifecycle, startup, auth, probes
│   │   ├── lifecycle.ts    Install/uninstall/start/stop state machine
│   │   ├── connection.ts   Per-(connector, principal) connection state machine
│   │   └── types.ts        ConnectorRef, ConnectorInstance, host manifest meta
│   ├── catalog/          What can be installed: server detail, curated entries, schemas
│   ├── providers/        Who brokers auth and session (composio, smithery)
│   └── gateways/         Hosted-MCP vendors authenticated with one account key
├── api/                  HTTP API (Hono framework)
│   ├── app.ts            Hono app factory, route registration
│   ├── server.ts         HTTP server startup
│   ├── auth-middleware.ts Auth middleware with workspace resolution
│   ├── handlers.ts       Route handler implementations
│   ├── events.ts         SSE event manager (broadcast, heartbeat)
│   ├── routes/           Modular route files (auth, chat, bootstrap, etc.)
│   └── middleware/        Hono middleware (CORS, etc.)
├── tools/                Tool definitions
│   ├── system-tools.ts   System tools factory (search, status, manage)
│   ├── registry.ts       ToolRegistry (aggregates MCP sources)
│   ├── workspace-mgmt-tools.ts  Workspace management tools
│   ├── user-tools.ts     User management tools
│   └── conversation-tools.ts   Conversation sharing tools
├── adapters/             Pluggable implementations
│   ├── workspace-log-sink.ts    Workspace-level daily JSONL logs
│   ├── console-events.ts        Stderr event logging
│   ├── debug-events.ts          Verbose debug logging
│   └── noop-events.ts           Silent event sink
├── files/                File context extraction
│   └── types.ts          File config, supported formats (PDF, DOCX, etc.)
├── skills/               Skill discovery and matching
│   ├── loader.ts         File parsing (YAML frontmatter + markdown)
│   ├── matcher.ts        Two-phase matching (triggers → keywords)
│   ├── types.ts          Skill, SkillManifest, SkillMetadata
│   └── core/             Core skills (always injected, e.g. bootstrap.md)
├── conversation/         The kernel's conversation store
│   ├── contract-store.ts The store over the conversations contract, called on its bound plugin
│   ├── events.ts         What a turn stores: run events and messages as conversation events
│   └── types.ts          ConversationEventStore interface
├── prompt/               System prompt composition
│   └── compose.ts        Multi-layer: identity → core skills → apps → skill
├── model/                LLM provider management
│   ├── registry.ts       Provider registry (AI SDK createProviderRegistry)
│   └── stream.ts         doStream helper — calls model, emits text deltas
├── telemetry/            Anonymous product telemetry
│   ├── posthog-sink.ts   PostHog event mapping
│   └── manager.ts        TelemetryManager (opt-in/out, anonymous ID)
└── cli/                  Process entry: the serve HTTP API server
    ├── index.ts          Entry point (boots the server)
    ├── serve.ts          HTTP API server boot
    └── config.ts         nimblebrain.json loading
```

Local dev orchestration (watch + web HMR) is tooling, not runtime: `scripts/dev.ts` (`bun run dev`).

## Deployment

### Docker Compose

```bash
export ANTHROPIC_API_KEY=sk-ant-...
export ALLOWED_ORIGINS=http://localhost:27246  # for cookie-based auth
docker compose up
# Platform: internal only (API), Web: localhost:27246 (UI)
```

Images are published to GHCR on every release:

- `ghcr.io/nimblebraininc/nimblebrain-runtime` — runtime (Bun; Node 24 builds the in-image connector UIs). Also published as `ghcr.io/nimblebraininc/nimblebrain` (transitional alias).
- `ghcr.io/nimblebraininc/nimblebrain-web` — Caddy serving the SPA, proxying `/v1/*` to the platform

Each release is tagged with the version (e.g. `v1.2.3`) and the short git SHA. Stable releases also move `:latest` forward; pre-releases (e.g. `v0.4.0-beta.1`) do not. Pin to a version tag in production by setting `NIMBLEBRAIN_TAG` (e.g. `NIMBLEBRAIN_TAG=v1.2.3`); `docker-compose.yml` uses it for both images. Pass `--build` to `docker compose` to build from source instead.

See `Dockerfile`, `web/Dockerfile`, and `docker-compose.yml` for full config.

## Architecture Reference

This section contains detailed internal architecture documentation for contributors.

### Token Budget Behavior

`maxInputTokens` bounds the context of one model call; the runtime compacts history between turns, and the agent bounds a turn's history to it. A run-wide cap (a task's **Max Input Tokens**) bounds the run: it becomes the grant on the run's model credential, the model gateway refuses the run's calls past it, and the run ends with `stopReason: "max_input_tokens"`. A run with a cap or spend accounts needs a model gateway that enforces grants, or it is refused before it starts. Every tool call from earlier steps has already run.

### Tiered Tool Surfacing

When total tools ≤30, all are surfaced directly. Above 30 with no skill matched, only `nb__*` tools are direct (rest via proxy). When a skill matches with `allowed-tools`, matching tools + system tools are direct. Configurable via `maxDirectTools` (default 30). Implementation in `src/runtime/tools.ts`.

### Internal System Tools (UI-only, hidden from LLM)

| Tool | What it does |
|------|-------------|
| `nb__get_config` | Get runtime configuration (providers, model, limits) |
| `nb__set_model_config` | Update model selection and runtime limits (admin only) |
| `nb__workspace_info` | Workspace metadata, telemetry status |
| `nb__briefing` | Generate personalized activity briefing (workspace overview) |
| `nb__conversation_starters` | Conversation starters from the workspace's installed plugins (workspace overview) |
| `nb__manage_users` | Create, update, delete, or list users (admin only) |
| `nb__manage_workspaces` | Workspace CRUD + member management (admin only) |
| `nb__manage_connectors` | Browse, install, configure, and disconnect connectors |

### Connector Lifecycle

`ConnectorLifecycleManager` (`src/connectors/runtime/lifecycle.ts`) tracks connector states:

- **Install**: resolve the catalog entry → persist the `url` ref (with its transport, OAuth config, and host UI metadata) on the workspace → connect → register → emit event
- **Uninstall**: stop the connection → remove source → clear the workspace's OAuth state and revoke any brokered connection → atomic config removal → emit event (data NOT deleted)
- **States**: starting → running, plus the auth states a remote connection has — `not_authenticated`, `pending_auth`, `reauth_required` — and `crashed` / `dead` / `stopped`
- **Atomic writes**: config changes use write-temp-then-rename

### MCP Tasks Client

`McpSource` (`src/tools/mcp-source.ts`) runs task-augmented MCP tool calls: it follows the task until a terminal state (completed/failed/cancelled), emits a `tool.task_status` event on each status change, and cancels the task when the run is aborted.

### Conversation Storage

Conversations are kept by the plugin bound to the conversations contract (`contracts/conversations/CONTRACT.md`), by default the built-in plugin in `packages/conversations`: one JSONL file per conversation under `<workDir>/plugin-data/conversations/`, a header on line 1 and engine events after it, append-only. The runtime writes and reads every turn through the contract (`src/conversation/contract-store.ts`); with no plugin bound (`plugins: { conversations: false }`) chat is off. Each conversation is single-owner and workspace-owned.

User-uploaded files are persisted in the workspace `FileStore` and referenced from `user.message` events as MCP `resource_link` blocks (`{type:"resource_link", uri:"files://<id>", mimeType, name}`) — the conversation log never carries inline bytes. At the `model.doStream` boundary the runtime rehydrates image links to AI SDK V3 `file` parts with bytes loaded from the store, so vision content survives across multi-turn agent loops without inflating the JSONL. Files are also addressable as MCP resources at `files://<id>` (any client can fetch via `resources/read`).

### Task Storage

Scheduled and unattended work is kept by the plugin bound to the tasks contract (`contracts/tasks/CONTRACT.md`), by default the built-in plugin in `packages/tasks`, under `<workDir>/plugin-data/tasks/`. The runtime's run worker (`src/runtime/run-worker.ts`) asks it what is due, runs each run through the run-start door as its owner, and reports how it ended; with no plugin bound (`plugins: { tasks: false }`) there are no tasks.

### Identity System

Pluggable authentication via `IdentityProvider` interface (`src/identity/provider.ts`). Configured via `instance.json` in the work directory:

- **`dev`** — No login: every request is one local developer (`usr_default`, org admin). Chosen only by writing `{"auth":{"adapter":"dev"}}`.
- **`oidc`** — JWT verification via any OIDC provider. Auto-provisions users on first valid login.
- **`workos`** — Full OAuth code flow with PKCE, token refresh, managed users via WorkOS. Supports MCP OAuth for external client access via AuthKit.

With no `instance.json` the server refuses to start; a missing file never selects a provider. Each request carries a `UserIdentity` (id, name, email, role) threaded through `AppContext` in Hono middleware.

### Workspace System

Multi-tenant workspace isolation (`src/workspace/`). Key types: `Workspace`, `WorkspaceMember`, `WorkspaceRole` (owner, admin, member).

Connectors can be installed per-workspace (tracked via `ConnectorInstance.wsId`). Each workspace gets its own `ToolRegistry` with unqualified tool names. `WorkspaceRuntime` handles per-workspace connector spawning.

`createSystemTools()` takes `getRegistry: () => ToolRegistry` (callback) instead of a direct registry reference, enabling dynamic workspace-scoped registries. The runtime maintains a `_workspaceRegistries` map keyed by workspace ID.

**Workspace isolation in tool handlers:** All tool handlers that access data must use `runtime.requireWorkspaceId()` (throws if missing). Do not use `getCurrentWorkspaceId()` (nullable) or `getConnectorInstances()` (unfiltered) in tool handlers.

### System Prompt Composition

`src/prompt/compose.ts` joins layers with `---`:
- Layer 0: Identity — context skills or default fallback
- Layer 1: Core skills — always present (bootstrap.md teaches meta-tool usage)
- Layer 2: Installed Apps — dynamically injected list with UI status
- Layer 3: Matched skill system prompt

### HTTP API Internals

**Authentication:** Bearer token via `Authorization` header or HttpOnly session cookie (`__Host-nb_session`). Cookie attributes: HttpOnly, SameSite=Lax, Secure, Path=/. Bearer header takes precedence over cookie.

**CORS:** The same under every identity provider: only `ALLOWED_ORIGINS` env var origins, with credentials support; with it unset, same-origin only.

**MCP endpoint (`/mcp/<wsId>`):** Streamable HTTP, one per workspace, MCP `2026-07-28` only: each request is served on its own under its `_meta` envelope, with no session, and a request without the envelope (any 2025-era client) is refused with `400` / `-32022`; bare `/mcp` is refused. The bundled web UI's app bridge uses it, and external MCP clients (Claude, Claude Code, Cursor) connect to a workspace's URL (Workspace settings → MCP). A token from the authorization server is accepted only when its `aud` is exactly that URL, and membership of the workspace is checked on every request. When `authkitDomain` is configured, returns `WWW-Authenticate` header on 401 for automatic OAuth discovery by MCP clients. Full setup guide: [MCP Endpoint](https://docs.nimblebrain.ai/api/mcp-endpoint/) and [Connecting External Clients](https://docs.nimblebrain.ai/guide/mcp-connect/) on docs.nimblebrain.ai.

**MCP resource URL:** built from the configured public origin (`NB_PUBLIC_ORIGIN`, or the forwarded custom domain / platform host), never from request headers. The authorization server needs a resource indicator covering `<origin>/mcp/*` for each public host, or it ignores the client's `resource` and every token is refused. See [MCP OAuth: the resource URL](https://docs.nimblebrain.ai/deploy/security/#mcp-oauth-the-resource-url).

**MCP OAuth discovery endpoints:**
- `GET /.well-known/oauth-protected-resource/mcp/<wsId>` — RFC 9728 Protected Resource Metadata for one workspace (the root document is absent: the origin is no resource)
- `GET /.well-known/oauth-authorization-server` — RFC 8414 Authorization Server Metadata (proxied from AuthKit)

### SSE Event Streams

**Workspace-level** (`GET /v1/events`): Events: `connector.installed`, `connector.uninstalled`, `connector.grant_changed` (to the person whose plugin it is only), `connection.state_changed`, `server.notification`, `conversation.title`, `config.changed`, `skill.created`, `skill.updated`, `skill.deleted`, `bridge.tool.call`, `bridge.tool.done`, `notification.created`, `notification.delivered`, `notification.delivery_failed`, `heartbeat` (30s).

**Per-conversation** (`GET /v1/workspaces/:wsId/conversations/:id/events`): Security: `requireAuth` → membership of the workspace in the path → the caller's own conversation in that workspace; any other conversation is `404 conversation_not_found`. Events: `user.message`, `text.delta`, `tool.start`, `tool.done`, `llm.done`, `done`, `heartbeat`.

### Web Client Internals

- **Chat**: reading-face agent prose, bubbled user turns, streaming via SSE, inline tool call display
- **MCP App Bridge**: sandboxed iframes, postMessage proxy for tool calls
- **Agent-UI sync**: an app server's `notifications/resources/list_changed`, relayed as `server.notification` and posted verbatim to that server's iframes
- **Login**: `"__cookie__"` sentinel token indicates cookie-based auth (suppresses Authorization header)

### Sidebar Slot Convention

The sidebar is data-driven from the placement registry:

| Slot | Purpose | Example |
|------|---------|---------|
| `sidebar` (priority < 10) | Ungrouped core nav at top | Conversations (1) |
| `sidebar` (priority >= 10) | Grouped under "general" label | — |
| `sidebar.<group>` | Named group | `sidebar.apps` → "Apps" |
| `sidebar.bottom` | Pinned to bottom zone | Settings |
| `main` | App routes (pages, not nav) | Third-party apps |

Placements with a `route` field get React Router routes in `App.tsx`. Routes from `sidebar` use `/app/<route>`.

### Configuration Reference

**Files:**
- `nimblebrain.json` — instance config. Validated at startup against `schemas/config/v1/config.schema.json` (JSON Schema draft-07, AJV). Unknown keys warn; structural errors throw. Workspace-owned fields (`skillDirs`, `preferences`, `home`) are stripped on load.
- `<workDir>/workspaces/<wsId>/workspace.json` — per-workspace config. Owns `connectors`, `skillDirs`, and optional `models` overrides.
- `<workDir>/instance.json` — the identity provider (`dev`, `oidc`, or `workos` adapter). Required: `serve` refuses to start without it.

**Config resolution** for `nimblebrain.json` (`resolveConfigPath` in `src/cli/config.ts`), the first that applies:
1. `--config` / `-c <path>`
2. `./.nimblebrain/nimblebrain.json`, when it exists
3. `<NB_WORK_DIR or ~/.nimblebrain>/nimblebrain.json`
4. `./nimblebrain.json` (CWD), when the caller passes no default workdir

`NB_WORK_DIR` overrides `workDir` from the config file.

#### Connector Entry Fields (in `workspace.json`)

Each entry in `workspace.json → connectors[]` is one remote MCP server:

| Field | Type | Description |
|-------|------|-------------|
| `url` | string | Remote MCP server URL (HTTPS; HTTP blocked unless `allowInsecureRemotes`) |
| `serverName` | string | Name the server registers under; tools reach the agent as `<serverName>__<tool>` |
| `transport` | object | Transport class, auth, headers, reconnection |
| `oauthClient` / `scopes` / `additionalAuthorizationParams` | — | OAuth wiring for the connection |
| `ui` | object\|null | Host UI metadata from the catalog entry: `{ name, icon, placements? }` |

#### Feature Flags

All default to `true`. What `false` does depends on the flag: most withhold a tool, one narrows a tool's behavior, and one gates no tool at all.

| Flag | Controls | Effect when `false` |
|------|----------|---------------------|
| `skillManagement` | Create, edit, delete, and activate skills | `skills__create`, `skills__update`, `skills__delete`, `skills__activate`, `skills__deactivate`, `skills__history`, `skills__restore`, `skills__set_status` are never built |
| `toolDiscovery` | Tool search | `nb__search` stays; `scope: "tools"` returns an error |
| `userManagement` | Create, update, and delete users | `nb__manage_users` is not registered |
| `workspaceManagement` | Workspaces and members | `nb__manage_workspaces` is not registered |
| `compaction` | Folding the oldest turns of a long conversation into a summary at run start | Full history replays every turn |

**Enforcement.** For the flags that withhold a tool, three layers: (1) the tool is not built into its source at startup, so it reaches no tool list and no dispatcher; (2) `POST /v1/workspaces/:wsId/tools/call` returns `403 feature_disabled`; (3) MCP `tools/list` filters it and `tools/call` returns an error. `toolDiscovery` is enforced inside the handler instead — the tool or endpoint is present and refuses. `compaction` gates no call path at all. Tools outside the table (`nb__status`, the read-only platform surfaces, `nb__search` itself) are never gated.

Full reference: [Feature flags](https://docs.nimblebrain.ai/config/features/) on docs.nimblebrain.ai.

#### Remote Connector Security

- Protocol must be `https:` (SSRF protection)
- Private IP ranges rejected: `10.x`, `172.16-31.x`, `192.168.x`, `169.254.x`, `::1`
- Cloud metadata hostnames rejected
- Embedded credentials rejected
- Dev exception: `"allowInsecureRemotes": true` allows `http://localhost`

#### Source Name Protection

1. **Reserved prefix** — `nb` cannot be used as a connector source name
2. **No duplicate sources** — registry rejects duplicates; built-in connectors register first

### MCP App Bridge Invariants

These are non-negotiable patterns. Violating them causes production bugs:

- **`tools/call` must return `CallToolResult` as-is** — never unwrap or cherry-pick fields
- **A view refreshes only on its server's announcement** — the host never infers a change from a tool call, since a read that broadcasts loops (tool → SSE → iframe refresh → tool)
- **Tool errors → JSON-RPC errors** — `isError: true` must send error response, not result
- **Bridge `destroyed` flag** — React StrictMode double-mounts; guard listeners with `destroyed` boolean
- **Iframe DOM isolation** — never put React-managed children in same container as raw DOM iframes
- **SlotRenderer effect depends only on `placementKey`** — callbacks via refs, not dep array (prevents flickering)
- **Shell components must not consume `ChatContext`** — use `ChatConfigContext` (stable) to avoid re-renders during streaming
- **`"primary"` virtual path** — `GET /v1/workspaces/:wsId/apps/:name/resources/primary` resolves to `primaryView.resourceUri` from manifest
- **Spec methods only** — use ext-apps spec method names in bridge; NimbleBrain extensions use `synapse/` prefix
- **`ui/initialize` field names** — `hostInfo` (not `serverInfo`), `hostCapabilities` (not `capabilities`), `hostContext.theme` is string

### Conventions

- **Runtime:** Bun (not Node). Use `bun run`, `bun test`, `bunx`.
- **Module system:** ESM only. All imports use `.ts` extensions.
- **Linting:** Biome (not ESLint/Prettier).
- **Type checking:** `bunx tsc --noEmit`. Strict mode.
- **Testing:** Bun's built-in test runner. Use `createEchoModel()` and `StaticToolRouter` to avoid LLM calls.
- **Model types:** Vercel AI SDK V3 types from `@ai-sdk/provider`.
- **HTTP:** Hono. Typed context via `AppEnv`/`AuthEnv`.
- **No classes for data** — plain interfaces + factory functions.
- **Tool results:** `structuredContent` for typed data, `content` for human-readable summary.
- **Prompt security:** `sanitizeLineField()` and XML containment tags in `compose.ts` — do not remove without reviewing `test/unit/prompt-injection.test.ts`.

### Defaults

| Setting | Value |
|---------|-------|
| `models.default`, `models.fast` | the first configured provider's default model (`src/model/default-model.ts`); `anthropic:claude-sonnet-5-5` with none or behind a gateway |
| Max iterations | 25 (hard cap: 50) |
| Max input tokens | 500,000 |
| Max output tokens | the model's catalog output limit (16,384 for a model the catalog lacks) |
| Max history messages | 40 |
| Max tool result size | 1,000,000 chars (0 disables) |
| Default connectors | none (platform capabilities are built in) |
| Work directory | `~/.nimblebrain` |
| HTTP port | 27247 |
| HTTP host | `127.0.0.1` |
| Conversation store | the built-in conversations plugin, JSONL in `~/.nimblebrain/plugin-data/conversations/` |
| Task store | the built-in tasks plugin, in `~/.nimblebrain/plugin-data/tasks/` |
| Conversation store (programmatic) | In-memory |

### Dependencies

| Package | Purpose |
|---------|---------|
| `ai` | Vercel AI SDK core (provider registry, types) |
| `@ai-sdk/anthropic` | Anthropic provider (prompt caching, streaming) |
| `@ai-sdk/openai` | OpenAI provider |
| `@ai-sdk/google` | Google Gemini provider |
| `@modelcontextprotocol/client` | MCP client to connectors: negotiates the 2026-07-28 or a 2025 protocol revision per connection (Streamable HTTP, SSE, in-memory) |
| `@modelcontextprotocol/server` | MCP servers: platform apps (in-memory) and `/mcp/<wsId>` |
| `ajv` + `ajv-formats` | JSON Schema validation for MCPB manifests |
| `gray-matter` | YAML frontmatter parsing for skill files |
| `posthog-node` | Anonymous product telemetry (server-side) |
| `posthog-js` | Anonymous product telemetry (web client) |
| `hono` | HTTP framework (routing, middleware, typed context) |

### Observability

- **`WorkspaceLogSink`** — Workspace-level daily rolling JSONL logs. Only persists workspace events (connector lifecycle, data/config changes, skill/file operations).
- **`ConsoleEventSink`** — Human-readable stderr for development.
- **`DebugEventSink`** — Verbose JSON dumps (`--debug`).
- **`PostHogEventSink`** — Anonymous telemetry, sent only after a person says yes. No PII. Off for a deployment: `telemetry.enabled: false` or `DO_NOT_TRACK=1`.

## License

The runtime (everything outside `docs/`) is licensed under [Apache-2.0](./LICENSE). The documentation under [`docs/`](./docs) is licensed under [CC-BY-4.0](./docs/LICENSE) — the standard license for documentation; reuse it freely with attribution.

