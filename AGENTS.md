# NimbleBrain

> Always-loaded boot manual (budget: **≤ 12 KiB**, enforced by `check:agents-budget`; Codex reads only the first 32 KiB of combined instructions). Keep this file terse, imperative, and global.

Open-source runtime for agents and MCP apps (Bun, Hono, React/Vite).

## Doc Map (read on demand)

| Need | Read |
|---|---|
| Domain nouns & invariants | [`CONTEXT.md`](./CONTEXT.md) |
| Subsystem architecture & state ownership | [`architecture/`](./architecture/README.md) (e.g. [`architecture/web-shell.md`](./architecture/web-shell.md)) |
| Architectural decisions & rejected alternatives | [`adr/`](./adr) |
| Web UI visual, layout & UX invariants | [`web/DESIGN.md`](./web/DESIGN.md) |
| Lintable style rules (Grit / `check:*`) | [`CODE_STYLE.md`](./CODE_STYLE.md) |
| Dev launchers, worktree/demo setup, changelog rules | [`CONTRIBUTING.md`](./CONTRIBUTING.md) |
| Release & hotfix runbook | [`RELEASING.md`](./RELEASING.md) |

## Non-Negotiable Global Invariants

### Workspace Isolation (tenancy boundary)
- **Workspace-scoped tool handlers** must call `runtime.requireWorkspaceId()` (never `getCurrentWorkspaceId()`). Hard-error on missing `wsId`; never default to `"ws_default"`.
- **Recursive `mkdir` on workspace paths** must pass `assertWorkspaceRootExists` (never recreate a missing root; only `WorkspaceStore.create` creates one). See `src/workspace/AGENTS.md`.
- **Secrets** go through `CredentialStore` (never instantiate `FileCredentialStore`). See `src/tools/AGENTS.md`.
- **Session scope:** one workspace + caller identity tools; tool-name shape is scope (`src/orchestrator/AGENTS.md`).
- **Workspace writes have no org-admin bypass** on server or web (`canWriteWorkspace`, never `roleAtLeast("ws_admin")`). Membership (`canManageWorkspaceMembers`) is the sole intentional exception.

### Prompt Security
- Preserve `sanitizeLineField()` and XML containment tags in `src/prompt/containment.ts` (`test/unit/prompt-injection.test.ts`).
- **Connector trust is an install decision, never a per-prompt numeric gate.** Defend server-authored prompt content via XML containment with `</tag>` escaping (`<app-state>`, `<app-guide>`, `<layer3-skill>`, `<connector-skill>`).

### API Surfaces & Layering
- External MCP clients & iframes use `POST /mcp/<wsId>`; the web shell uses REST (`web/src/api/client.ts`) and never imports the MCP bridge client outside `web/src/bridge/`.
- **New shell server capabilities** are actions on an existing platform tool, not new `/v1/...` routes (`src/api/AGENTS.md`).
- **Layering** (enforced by Biome `noRestrictedImports`): `src/runtime/` does not import `src/tools/` or `src/platform/` (only composition roots `runtime.ts` / `workspace-runtime.ts` do); `src/config/` imports none of them; `src/run/` is the shared leaf vocabulary; shared helpers go in `src/util/`.
- **Message types** (`Message`, parts, `ResponseContent`, `ModelUsage`) come from `src/conversation/message.ts` (ADR-0088), never `@ai-sdk/provider`. File parts use tagged `FileData` unions, never bare `Uint8Array`.

## Build & Verify

```bash
bun install                      # Root deps
(cd web && bun install)          # Web SPA deps (separate package.json)
bun run install:platform-apps    # App UI deps (src/platform/*/ui, packages/*/ui)
bun run build:platform-apps      # Rebuild app UIs (dev server does NOT watch them)

bun run dev                      # API (:27247) + Web (:27246); see CONTRIBUTING.md for dev:worktree & dev:plugins-demo
bun run verify                   # Full CI parity: verify:static → verify:test-unit → test:integration
bun run verify:static            # format:check + lint + tsc + every check:* script
bun run verify:test-unit         # test:unit + test:ui (test:web + test:platform-apps) + test:cli
bun run test:integration         # Integration suite (sharded in CI via test/integration/shard-timings.json)
bun run test:e2e                 # Public-wire E2E (in-process in test:integration; --smoke against deployments)
bun run test:conformance         # MCP conformance suite (not in verify)
```

- **Run `bun run verify` before opening a PR.** Fresh checkouts/worktrees need root, `web/`, and `install:platform-apps` installed first.
- **`test:unit` runs on root deps alone** (`Unit Tests (root deps only)` CI job): never leak web-only *value* imports into `web/src/bridge/*` (keep type-only; inject at browser entry).
- **Test classification & `--no-env-file`:** `test/unit/` = pure/mocked (no `Runtime.start()`, `Bun.serve()`, `spawnSync()`); `test/integration/` = real I/O/servers; `test/e2e/` = wire-only. Boot agent turns with `...onScriptedAgent(model)` (`test/helpers/acp/scripted-model-agent.ts`). Always pass `--no-env-file` to bun test processes (`bun test --no-env-file <file>`) so local `.env` keys never leak into tests.

## Conventions

- **Bun + ESM + strict TS + Biome:** `.ts` import extensions; plain interfaces + factories (no data classes); structured logs via `log.*` (`src/observability/log.ts`, never `console.*`); lockfiles frozen everywhere except local `dev` / `build:platform-apps`.
- **Casts:** avoid `as unknown as T` and `as never` — Grit plugins (`biome-plugins/`) require a `biome-ignore` naming the runtime mismatch (`CODE_STYLE.md`).
- **Tool results & errors:** typed payload in `structuredContent`, summary in `content`; per-call tool errors return `isError: true`, run failures emit `run.error`.
- **User-facing docs (`docs/`):** Astro + Starlight (`docs.nimblebrain.ai`), standalone package (`bun run docs:build`). Update in the same PR as any CLI, config, API, or UX change.
- **Agent guides (`AGENTS.md` + `CLAUDE.md` symlink):** real file is always `AGENTS.md`, `CLAUDE.md -> AGENTS.md`. Put subsystem architecture in `architecture/`, not in `AGENTS.md`. `check:agents-budget` enforces root ≤ 12 KiB and root + nested chains ≤ 24 KiB.
- **Migrations & CHANGELOG:** one-off migrations are run from a work branch and deleted; CHANGELOG rules live in `CONTRIBUTING.md`; release tagging lives in `RELEASING.md`.

## Auto-Generated Files (never hand-edit)

- `bun.lock`, `web/bun.lock` (`bun install`) · `web/dist/` (`bun run build`)
- `web/src/_generated/{platform-schemas,api}/` (`bun run codegen`, checked by `check:codegen`)
- `schemas/host-bridge/v1/constants.json` (`bun run gen:host-constants`, contract tested by `@nimblebrain/synapse`)
- `web/src/theme/tokens.generated.css` (`cd web && bun run gen:theme`, checked by `check:theme`)
- `schemas/` is served live at `schemas.nimblebrain.ai` on push to `main` (`schemas/AGENTS.md`).

## Key Entry Points

- `src/run/types.ts` — shared kernel vocabulary (`ToolRouter`, `EventSink`, `RunEvent`)
- `src/runtime/runtime.ts` — `Runtime.start()`, `Runtime.startRun` (the run-start door), `runtime.chat()`
- `src/runtime/run-worker.ts` & `run-spec.ts` — scheduled task worker & `RunSpec`/`RunHandle`
- `src/execution/acp/acp-runtime.ts` — agent worker execution seam
- `src/connectors/runtime/lifecycle.ts` — connector install/auth/probe state machine
- `src/platform/index.ts` — `createPlatformSources` (in-process platform apps)
- `src/api/app.ts` — Hono HTTP routes & middleware · `src/prompt/compose.ts` — system prompt assembly

## Defaults

- **Models:** first configured provider's default (`src/model/default-model.ts`; fallback `anthropic:claude-sonnet-5-5`)
- **Limits:** max iterations 25 (hard cap 50) · max input 500k tokens · max output = model catalog limit (fallback 16,384)
- **Default plugins:** `conversations`, `tasks`, `files`, `datasets` (system plugins; disable via `plugins: { <name>: false }`)
- **Runtime:** workdir `~/.nimblebrain` · API `:27247` · Web `:27246`

## Area Guides (read when editing that directory)

| Area | Guide | Focus |
|---|---|---|
| Contracts & schemas | [`contracts/AGENTS.md`](./contracts/AGENTS.md), [`schemas/AGENTS.md`](./schemas/AGENTS.md) | Language-neutral contracts, versioning, `schemas.nimblebrain.ai` |
| Kernel runtime | [`src/runtime/AGENTS.md`](./src/runtime/AGENTS.md), [`src/execution/AGENTS.md`](./src/execution/AGENTS.md), [`src/providers/AGENTS.md`](./src/providers/AGENTS.md), [`src/scheduling/AGENTS.md`](./src/scheduling/AGENTS.md) | Run-start door, ACP worker seam, provider interfaces, scheduler |
| Isolation & security | [`src/workspace/AGENTS.md`](./src/workspace/AGENTS.md), [`src/orchestrator/AGENTS.md`](./src/orchestrator/AGENTS.md), [`src/tools/AGENTS.md`](./src/tools/AGENTS.md) | Workspace roots/authz, tool-name wall, `CredentialStore` |
| Plugins & connectors | [`src/plugins/AGENTS.md`](./src/plugins/AGENTS.md), [`src/catalogs/AGENTS.md`](./src/catalogs/AGENTS.md), [`src/connectors/runtime/AGENTS.md`](./src/connectors/runtime/AGENTS.md), [`src/lifecycle/AGENTS.md`](./src/lifecycle/AGENTS.md) | Plugin manifests/contracts, AI Catalog, connector teardown/hooks |
| Platform & views | [`src/platform/AGENTS.md`](./src/platform/AGENTS.md), [`src/platform/views/AGENTS.md`](./src/platform/views/AGENTS.md) | In-process MCP apps, A2UI view renderer |
| Data contracts (kernel) | [`src/conversation/AGENTS.md`](./src/conversation/AGENTS.md), [`src/files/AGENTS.md`](./src/files/AGENTS.md), [`src/datasets/AGENTS.md`](./src/datasets/AGENTS.md), [`src/model/AGENTS.md`](./src/model/AGENTS.md) | Kernel sides of conversations/files/datasets contracts, model catalog |
| API, webhooks & obs | [`src/api/AGENTS.md`](./src/api/AGENTS.md), [`src/hooks/AGENTS.md`](./src/hooks/AGENTS.md), [`src/observability/AGENTS.md`](./src/observability/AGENTS.md) | HTTP audiences/doors, inbound webhooks, structured logs/OTel |
| Web shell & bridge | [`web/AGENTS.md`](./web/AGENTS.md), [`web/src/bridge/AGENTS.md`](./web/src/bridge/AGENTS.md), [`architecture/web-shell.md`](./architecture/web-shell.md) | React shell, MCP App bridge, chat & form state ownership |
| Built-in packages | [`packages/server-sdk/AGENTS.md`](./packages/server-sdk/AGENTS.md), [`packages/conversations/AGENTS.md`](./packages/conversations/AGENTS.md), [`packages/tasks/AGENTS.md`](./packages/tasks/AGENTS.md), [`packages/files/AGENTS.md`](./packages/files/AGENTS.md), [`packages/datasets/AGENTS.md`](./packages/datasets/AGENTS.md), [`packages/cli/AGENTS.md`](./packages/cli/AGENTS.md) | Server SDK, default plugins, `npx nimblebrain` CLI |
| E2E & conformance | [`test/e2e/AGENTS.md`](./test/e2e/AGENTS.md), [`test/conformance/AGENTS.md`](./test/conformance/AGENTS.md) | Public-wire E2E journeys, MCP conformance baselines |
