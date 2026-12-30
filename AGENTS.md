# NimbleBrain

> This file is read by agents. Keep edits terse, imperative, token-aware. No long-form prose; bullets with concrete triggers and examples.

Open-source runtime that runs agents and MCP apps on your systems, with any model, built on Bun. Run orchestration on agent workers + MCP connector management + interactive UI host + scheduled tasks + skill-driven prompt composition + HTTP API + web client.

> This file is the operating manual — *how to work here* (build, conventions, gotchas).
> The domain model — *what the nouns mean and the invariants* — lives in
> [`CONTEXT.md`](./CONTEXT.md); architectural decisions — *why it's this way* — live in
> [`adr/`](./adr). Domain facts belong in `CONTEXT.md`; reference them from here rather
> than restating them.

This file holds what applies to every change. A rule tied to specific code lives in an `AGENTS.md` beside that code — see [Guides](#guides).

## Build & Verify

```bash
bun install                # Install dependencies
bun run dev                # API (:27247) + Web (:27246) with watch/HMR
bun run dev:worktree       # Run from any worktree against an isolated workdir on alt ports — see "Worktree dev" below
bun run dev:plugins-demo   # Seeded workdir (:27255 / :27254, override via NB_API_PORT / NB_WEB_PORT) with every plugin and skill state — see "Plugins demo" below
bun run dev:api            # API only with auto-restart
bun run verify             # Full CI parity — runs every subscript below
bun run verify:static      # format:check + lint + check + the check:* scripts
bun run verify:test-unit   # test:unit + test:ui (test:web + test:platform-apps) + test:cli

bun run test               # Unit then integration (stops at the first failing suite)
bun run test:unit          # Unit tests only (fast, ~10s)
bun run test:integration   # Integration tests only
bun run test:conformance   # MCP conformance suite against /mcp/<wsId> (not in verify; see test/conformance/AGENTS.md)
bun run test:e2e           # End-to-end scenarios over HTTP, SSE and MCP; --smoke for the post-deploy set (see test/e2e/AGENTS.md)
bun run lint               # Biome linter
bun run format:check       # Biome format diff (no writes) — matches CI
bun run check              # TypeScript strict mode
bun run format             # Biome auto-format (writes)

cd web && bun install      # Web client dependencies (separate package.json)
cd web && bun run build    # Web production build → web/dist/

bun run install:platform-apps    # App UI deps: src/platform/*/ui and a plugin's screen, packages/*/ui (each a separate package.json) — the exact command CI runs
bun run build:platform-apps      # Rebuild every src/platform/*/ui and packages/*/ui (vite single-file)
```

- **Before opening a PR, run `bun run verify`.** It mirrors CI by construction: `.github/workflows/ci.yml` invokes only `verify:*` subscripts (plus `test:integration`, which CI splits into parallel `--shard` jobs balanced by `test/integration/shard-timings.json`; `scripts/integration-shard-coverage.ts` fails the required `Integration Tests` check unless the shards ran every file exactly once). To add or change a check, edit the matching subscript in `package.json`. If CI catches something `verify` didn't, fix the subscript, not a checklist.
- **A fresh checkout/worktree must install `web/` AND every `src/platform/*/ui/` and `packages/*/ui/` before `bun run verify`** (`bun run install:platform-apps`), because `verify:static` typechecks and `verify:test-unit` tests those separate packages and root `bun install` does not cover them (the symptom is a missing-module error such as `Cannot find package 'dompurify'`).
- **`test:unit` runs on root deps alone**, and the backend unit suite imports the shared bridge protocol (`web/src/bridge/*`). So a web-only *value* import must never leak into that graph: keep such deps type-only and inject the value at the browser entry (`web/src/sentry.ts` is the pattern). The `Unit Tests (root deps only)` CI job enforces this.
- **The dev launchers choose the dev identity provider.** `serve` refuses a workdir with no `instance.json` (ADR-0040), so every launcher goes through `scripts/dev.ts`, which writes `{"auth":{"adapter":"dev"}}` there when the file is absent. Never make the runtime or server infer dev from a missing file.
- **The dev launchers prepare a fresh checkout.** `dev`, `dev:empty`, `dev:minimal`, `dev:docs-demo`, `dev:plugins-demo`, and `dev:worktree` install `web/` dependencies and build any platform app UI missing its `dist/index.html`; `dev:worktree` also installs root dependencies, since `scripts/dev.ts` imports from `src/`. Only what is absent is done.
- **The dev launchers run agents on the pinned nimblebrain-agent worker** (ADR-0086, ADR-0088): `scripts/dev.ts` starts it (`serve`, `NB_AGENT_AUTH=none` on `127.0.0.1`, port = API port + 100 or `NB_AGENT_PORT`, `NB_AGENT_BIN` for another build, no provider keys) and sets `NB_AGENT_RUNTIME=nimblebrain-agent` for the API, unless `NB_AGENT_RUNTIME` is set or the workdir's `nimblebrain.json` sets `execution`, which then apply as configured (the file's `execution` wins over the environment). The runtime refuses to start with no worker named.
- **`bun run dev` does NOT rebuild the app UIs.** The API serves each platform app from its pre-built `src/platform/<name>/ui/dist/index.html`, and each default plugin serves its screen from `packages/<name>/ui/dist/index.html`, read on iframe mount, not watched. After editing anything under `src/platform/*/ui/src/` or `packages/*/ui/src/`, run `bun run build:platform-apps` and restart the dev server, or the iframe runs stale code.

### Worktree dev

`bun run dev:worktree` runs the platform from any git worktree against a worktree-local workdir, on alt ports, with no login, so a feature branch can be QA'd without disturbing `~/.nimblebrain` or another worktree.

| Setting | Value |
|---|---|
| Workdir | `<worktree>/.nimblebrain-worktree/` (auto-seeded; gitignored) |
| Config | `<worktree>/.nimblebrain-worktree/nimblebrain.json` (auto-seeded on first run) |
| API / Web ports | 27271 / 27270 (override via `NB_API_PORT` / `NB_WEB_PORT`) |
| Auth | the `dev` adapter, written to `<workdir>/instance.json` when it has none |
| Agent worker | nimblebrain-agent on `127.0.0.1:27371` (override via `NB_AGENT_PORT`; an exported `NB_AGENT_RUNTIME` starts none) |
| Origins | `NB_PUBLIC_ORIGIN`, `ALLOWED_ORIGINS`, `NB_WEB_URL` = `http://localhost:<web port>`, unless exported in your shell |
| LLM keys | `ANTHROPIC_API_KEY` (and friends) from your shell, else `<worktree>/.env`; never another checkout's `.env` |

**A dev launcher owns the origins built from its ports.** `scripts/dev.ts` loads `.env` itself and sets the origins above for the ports it serves, replacing a value the `.env` supplied and keeping one exported in the shell; a `.env` written for the default ports would otherwise point an OAuth callback at another dev server. The launchers on other ports (`dev:worktree`, `dev:empty`, `dev:minimal`, `dev:docs-demo`, `dev:plugins-demo`) run under `bun --no-env-file`, because under Bun's own `.env` load every key reads as the shell's. `dev` and `dev:api` keep Bun's load, so a `.env` origin applies to them as written. Under `--no-web` the origins are the API port's and `NB_WEB_URL` is left alone.

**Keys come from 1Password at launch, never from a key file on disk.** `op run --env-file=.env.op -- bun run dev:worktree` reads each reference in `.env.op` from the `dev-env` item in your own 1Password `Employee` vault and passes it as a shell variable, which the launcher keeps. A plaintext `.env` outlives the key in it and is copied between checkouts, so the launcher reads only its own checkout's; `.env.example` is for a contributor without 1Password.

Reset with `rm -rf .nimblebrain-worktree && bun run dev:worktree`. Share state across worktrees with `NB_WORK_DIR=/abs/path bun run dev:worktree`. Suitable for Chrome DevTools-driven E2E tests against `/v1/*` (no login).

### Plugins demo

`bun run dev:plugins-demo` (`scripts/dev-plugins-demo.ts`) starts mock MCP servers, seeds `.environments/plugins-demo/`, and runs `scripts/dev.ts` against it with the demo catalog (`.environments/plugins-demo/catalog/`, converted at launch into the path catalog `listing/` its config names) on API / Web ports 27255 / 27254 (override via `NB_API_PORT` / `NB_WEB_PORT`; the origins follow them), so the Plugins page, plugin and skill pages, and chat labels can be judged at scale with no sign-in. The fixtures are `scripts/lib/plugins-demo/fixtures.ts`; `test/integration/plugins-demo-seed.test.ts` boots the seed and checks every state.

- **The seed is dev tooling, not a migration.** It runs before every launch, writes only the demo workdir, and goes through the runtime's stores (`WorkspaceStore`, `IdentityConnectorStore`, `PermissionStore`, `McpOAuthRecords` over the configured `CredentialStore`, the skill writer, the conversation store), so the runtime derives each plugin's state at boot. It is idempotent: found by name, replaced by server name, written when absent.
- **A state is produced the way the runtime records it.** Connected: a mock server added by URL. Failed: a URL that refuses, answers 503, or 404s. Needs sign-in: a catalog row with no tokens. Sign-in expired: the `auth_lost` flag with no tokens. Needs setup: a static-auth row whose client secret is absent. A connected personal plugin holds placeholder tokens, so calling it in chat fails at its `.example` host.
- Mock ports are the OS's, so each launch rewrites those rows' URLs. Reset with `git clean -fdX .environments/plugins-demo`.

## Guides

Nested `AGENTS.md` files (each with a `CLAUDE.md` symlink) hold the rules for one area. Read the one for the code you are changing.

| Guide | Covers |
|---|---|
| [`contracts/AGENTS.md`](./contracts/AGENTS.md) | Contracts the kernel consumes: spec and tooling, no runtime dependency on `src/`, one emitted document per version, `emit:contracts` and `check:contracts`, one versioning rule (`VERSIONING.md`), the host context every contract call carries (`host-context/CONTEXT.md`) |
| [`schemas/AGENTS.md`](./schemas/AGENTS.md) | The published schemas tree: path = URL, `/<thing>/v<major>/`, every file authored or emitted with `--check`, additive changes in place, a breaking change = new major except under `config/`, legacy `/v1/<name>` aliases, runtime validation reads from here |
| [`src/catalogs/AGENTS.md`](./src/catalogs/AGENTS.md) | The AI Catalog listings in `catalogs`: the one reader, pins, cache and refresh, never fatal; Browse built from listings and never from artifacts, status from `servers[].auth`, install by address from the artifact, the setup a row takes from its listing, bare connectors as the connector list's records, path catalogs in place of a mounted directory, catalogs side by side, the catalog-entry extension (`emit:catalog-entry-extension`) |
| [`src/plugins/AGENTS.md`](./src/plugins/AGENTS.md) | One manifest format for catalog and system plugins, the one reader, the additive published extension (`emit:plugin-extension`, `check:plugin-extension`), installing from a catalog (artifact, record, managed skills), the default plugins and turning one off, system plugins' skills, system as an operator decision, the contract registry and its markings, the boot check, starting a bound server, holding its answers to the contract, its placements from its handshake, result overlays, where the host context is stamped (principal, `unattended`), recording run consent after a successful call, hiding private tools, refusing tools unattended, watching a change hint |
| [`src/platform/AGENTS.md`](./src/platform/AGENTS.md) | Authoring platform apps and their tools: MCP-native sources, strict input schemas, update tools as patches where `null` clears, named output types, `ui://` MIME type |
| [`src/platform/views/AGENTS.md`](./src/platform/views/AGENTS.md) | The A2UI view renderer: a source with a UI, no tools and no listing; the document acts on one tool result and sends nothing back; nothing loaded from the network; chart specs as hostile input; pinned reference packages; the emitted `Table` catalog and icon table; both kinds of test |
| [`src/runtime/AGENTS.md`](./src/runtime/AGENTS.md) | The access decision every tool door asks; run admission at the run-start door: slots, queue, fair share, leases; spend accounts reserved before each model call; run labels checked at the door and stamped on ledger lines; the run worker over the tasks contract (due, claim, begin, run consent, run, end, notices, event offers) |
| [`src/execution/AGENTS.md`](./src/execution/AGENTS.md) | The agent runtime seam behind the door: what a runtime receives and emits, capabilities the door checks, the generic ACP runtime and its drivers, the tool projection |
| [`src/providers/AGENTS.md`](./src/providers/AGENTS.md) | Providers (ADR-0076): the interface is the contract, a conformance suite per interface, the filesystem implementation ships, `multiProcess`, the work queue's and run consents' consumers |
| [`src/scheduling/AGENTS.md`](./src/scheduling/AGENTS.md) | The kernel scheduler: periodic work is a job on `Runtime.getScheduler()`, never a hand-built timer; `nextAt` paces, `every` is the backstop; `exclusive` and opaque keys; the fake clock; what is not a job |
| [`src/workspace/AGENTS.md`](./src/workspace/AGENTS.md) | Workspace roots and `assertWorkspaceRootExists`, deleted workspaces (tombstone, restore, the purge reconcile), write authorization, opaque ids, provisioning the first workspace |
| [`src/orchestrator/AGENTS.md`](./src/orchestrator/AGENTS.md) | The workspace wall: tool-name shape as scope, `routeToolCall`, name parsing, skill walling |
| [`src/tools/AGENTS.md`](./src/tools/AGENTS.md) | `CredentialStore`, credential refs, OAuth records, credential ownership; long-running (task-augmented) MCP tools |
| [`src/conversation/AGENTS.md`](./src/conversation/AGENTS.md) | The one conversation path (the conversations contract), chat off when nothing binds it, corrupted conversations, the model binding, host facts at the REST door, workspace binding on resume, no conversation read or listing across workspaces, a workspace purge |
| [`src/files/AGENTS.md`](./src/files/AGENTS.md) | The kernel's side of the files contract: files off when nothing binds it, bare `files://` URIs, the one intake and its spool, the transfer client and its checks, serving through `resolve` at every door, `filesWritten`, a purge |
| [`src/datasets/AGENTS.md`](./src/datasets/AGENTS.md) | The kernel's side of the datasets contract: bringing a call's files in through the files contract before it is sent, the failures the host answers itself, the one repeat, no URL in a log or an answer |
| [`src/api/AGENTS.md`](./src/api/AGENTS.md) | Three API audiences, tool actions over new routes, named response bodies, router middleware chained per route, `/mcp/<wsId>` wall and which credentials reach it, redirect callbacks bound to the browser that started them, the browser origins `/mcp` and the `/v1` tool-call doors trust, the hosts answered without sign-in, the one protocol revision `/mcp` speaks and the connector prompts it serves, what blocks running more than one replica, `clientAddressFor` |
| [`src/hooks/AGENTS.md`](./src/hooks/AGENTS.md) | The inbound webhook door: never parse a body, uniform 404, delivery ids, rotation, provisioning |
| [`src/lifecycle/AGENTS.md`](./src/lifecycle/AGENTS.md) | Connector `on_ready` / `on_removing` notifications |
| [`src/connectors/runtime/AGENTS.md`](./src/connectors/runtime/AGENTS.md) | Connector teardown and the workspace purge; a failed workspace start stays registered for `HealthMonitor`; connection credential re-validation |
| [`src/model/AGENTS.md`](./src/model/AGENTS.md) | The model catalog: nimblebrain-agent's, read from a copy updated with the pin, its frozen reasoning lookups, the models the runtime does not offer; the installation's provider endpoints and key lookups, which the runtime routes to a worker and never calls itself |
| [`src/observability/AGENTS.md`](./src/observability/AGENTS.md) | `NB_DEBUG` / `nb_debug` namespaces, structured logs, OTel spans, what may be stamped |
| [`web/AGENTS.md`](./web/AGENTS.md) | Web shell: gating workspace writes, forms that save as they change and notices, shell rules, chat panel workspace scope, main-area views |
| [`test/e2e/AGENTS.md`](./test/e2e/AGENTS.md) | End-to-end scenarios: public interfaces only, user journeys, running in-process, against a deployment and as smoke, the directive model, the cleanup guarantees on a deployment, adding a scenario and when to tag it smoke |
| [`test/conformance/AGENTS.md`](./test/conformance/AGENTS.md) | The MCP conformance suite against `/mcp/<wsId>`: what it measures, the per-version baselines, the pin, where it runs in CI |
| [`web/src/bridge/AGENTS.md`](./web/src/bridge/AGENTS.md) | MCP App Bridge rules: iframe scoping, handshake gate, notification relay, host capabilities |
| [`packages/server-sdk/AGENTS.md`](./packages/server-sdk/AGENTS.md) | The TypeScript server SDK, counterpart of `nimblebrain-server-sdk` (Python): reading the host context, tool errors, the principal rule, reading a contract document, host metadata on the handshake; no dependencies, the contract document decides |
| [`packages/conversations/AGENTS.md`](./packages/conversations/AGENTS.md) | The built-in conversations plugin (bound by default): never imports the kernel, call order, context per transport, filesystem layout, `seq`, cursors, the screen and its build, its host metadata, its conformance tests |
| [`packages/tasks/AGENTS.md`](./packages/tasks/AGENTS.md) | The built-in tasks plugin (bound by default): call order, the clock rule, occurrences, fencing, run consent is the host's, the change hint, the transactional filesystem layout, retention, the screen, its skill and instructions, behaviour worth knowing, its tests |
| [`packages/files/AGENTS.md`](./packages/files/AGENTS.md) | The built-in files plugin (bound by default): call order and walls, the transactional filesystem layout, transfer URLs and the loopback listener, completion windows, extraction and its bounds, the screen and its cursor paging, its skill, its conformance tests |
| [`packages/datasets/AGENTS.md`](./packages/datasets/AGENTS.md) | The built-in datasets plugin (bound by default): call order, the cache of held files, the worker process and its limits, reading CSV and XLSX into text, finding the header, the one-SELECT rule, its skill, its tests |
| [`packages/cli/AGENTS.md`](./packages/cli/AGENTS.md) | The `nimblebrain` CLI (`npx nimblebrain`): setup and running, plus a thin client of the local instance's API (`mcp add`) and the agent worker `use` starts, one self-contained file on Node 20, the `{ok, error, fix}` JSON contract, the model key never in output, never touching an install it did not make |

## Conventions

- **Runtime:** Bun (not Node). Use `bun run`, `bun test`, `bunx`.
- **Lockfiles are frozen everywhere except local dev.** CI, both Dockerfiles, and `install:platform-apps` pass `--frozen-lockfile` — bun does not do this on its own in CI, and without it CI tests a freshly-resolved tree while the image ships the locked one. A frozen install that fails means a `package.json` moved without its `bun.lock`: run `bun install` in that package dir and commit the lockfile. `bun run dev` and `build:platform-apps` stay unfrozen so adding a dependency locally still works.
- **Module system:** ESM only. All imports use `.ts` extensions.
- **Linting:** Biome (not ESLint/Prettier). Run `bun run lint`.
- **Type checking:** `bunx tsc --noEmit`. Strict mode enabled.
- **Prefer typed-safe paths over `as unknown as T`.** When TS errors, find the input/output type matching runtime shape (e.g. stream-side vs prompt-side) before widening. Cast escape hatches require a `biome-ignore lint/plugin/double-cast: <reason>` naming the mismatch; the Biome plugin `biome-plugins/double-cast.grit` enforces it (CODE_STYLE.md, "A double cast names its mismatch"). Example: `src/model/inbound-fit.ts`. The same holds for `x as never`, which `biome-plugins/never-cast.grit` flags (suppression `lint/plugin/never-cast`).
- **Code-style rules beyond Biome/tsc live in [CODE_STYLE.md](./CODE_STYLE.md)** and are enforced by a Grit plugin in `biome-plugins/` (run by `bun run lint`) where a syntax pattern can express the rule, otherwise by a `check:*` script in `verify:static`. Add a rule when you find yourself enforcing the same pattern in review twice. Each rule lands with its check and the cleanup of existing violations in the same PR — otherwise it has no teeth.
- **Layering:** `src/runtime/` does not import `src/tools/` or `src/platform/` (only the composition roots `runtime.ts` and `workspace-runtime.ts` do); `src/config/` imports none of `runtime/`, `tools/`, `platform/`. `src/run/` is the kernel's shared vocabulary (tool-call contract, event catalog); it imports nothing above it (only `conversation/message.ts`, `usage/types.ts`, `limits.ts`, `util/`), and every layer may import it. Each reverse edge closes a cycle, since a platform app is a tool source that imports `Runtime`. A helper two layers need goes in `src/util/`. `noRestrictedImports` overrides in `biome.json` enforce it.
- **HTTP framework:** Hono for routing and middleware. Typed context via `AppEnv`/`AuthEnv`.
- **Message types are NimbleBrain's:** `Message`, its parts, `ResponseContent` and `ModelUsage` come from `src/conversation/message.ts` (ADR-0088), never `@ai-sdk/provider`, because they describe the stored conversation log and the agent contract's history. The runtime calls no model and imports no provider SDK; only the tests' scripted models take `@ai-sdk/provider` types (a dev dependency). File parts carry `data` as the tagged `FileData` union (`{ type: "data", data }` for inline bytes) — a bare `Uint8Array` type-errors, and an agent's provider converter drops a part whose `data.type` matches no arm.
- **No classes for data** — plain interfaces + factory functions preferred.
- **Tool results:** Return typed data in `structuredContent`, use `content` only for human-readable summary.
- **Errors:** Tool errors are caught per-call and returned as `isError: true` results. A run's own failure surfaces as its `run.error` event.
- **Logs:** use `log.*` from `src/observability/log.ts`, never raw `console.*` in operational code (it bypasses JSON/identity/correlation enrichment; Biome's `noConsole` enforces). Details in `src/observability/AGENTS.md`.
- **Documentation:** User- and operator-facing docs live in [`docs/`](./docs) (Astro + Starlight) and deploy to [docs.nimblebrain.ai](https://docs.nimblebrain.ai) via GitHub Pages. **Update them in the same PR as any user-facing change** (CLI, config, API, behavior), so they do not drift. `docs/` is a standalone package: `cd docs && bun install`, then `bun run dev` / `bun run build` (or `bun run docs:dev` / `docs:build` from the root). The docs build runs an internal-link check and is a required CI gate on any docs change (`.github/workflows/docs-ci.yml`). It also needs `uv`: `dev` and `build` write the Server SDK API reference from `packages/server-sdk-py` docstrings (`bun run reference`), and the Server SDK guides import their code from that package's tested `examples/`, so change an SDK example there and its docs in the same PR. `docs/` is excluded from `bun run verify` (neither biome nor tsc covers it). `README.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, and `AGENTS.md`/`CLAUDE.md` remain the standard top-level OSS files.
- **Per-directory agent docs:** any `AGENTS.md` is the real file; `CLAUDE.md` is a symlink to it (`ln -s AGENTS.md CLAUDE.md`). Edit `AGENTS.md`. New per-directory docs follow the same pattern. Don't invert it (real `CLAUDE.md` + symlinked `AGENTS.md`) — it confuses tools that prefer one or the other. A rule tied to one area's code goes in that folder's guide, not here, and gets a line in [Guides](#guides); this file loads in every session and Codex reads only the first 32 KiB of instructions.
- **The living spec owns the contract; an ADR is a short, frozen decision log.** A rule changes in `docs/` or the guide beside the code, in the same PR as the behaviour. Write an ADR only for a choice expensive to reverse or likely to be proposed again; once Accepted, only its status line changes. Rules: [`adr/0000-template.md`](./adr/0000-template.md).
- **A data migration is a one-off: write and run it from a work branch against each deployment (dry-run, then apply with the runtime stopped), then delete it; the repo does not carry it.** A migration kept in the repo has no reader once its data has moved, yet it pins exported internals and tests to a shape the runtime no longer writes. A reconcile the runtime must run at boot (one that finishes a move whether or not an operator acts) is runtime code, not a migration script, and stays beside the code that owns the storage.
- **CHANGELOG entries must be terse and scannable.** Target ~250–350 words per release (not per entry). Structure: short `### Highlights` with 3–5 one-sentence bullets, then `### Breaking` / `### Added` / `### Changed` / `### Fixed` / `### Removed`. One line per bullet; link to docs or the PR for depth instead of explaining implementation inline. When a release changes stored data, say under Breaking what changed and the upgrade floor (the data shape or release a deployment must be on before upgrading), never a script to run. Cut internal refactors, release-pipeline polish, CI tweaks, and per-PR credit noise — they belong in `git log`, not the CHANGELOG. If a bullet needs more than one sentence to explain *what* changed and *why a reader cares*, either (a) link out or (b) rethink whether the reader needs this entry at all.

## Testing

A test that runs turns boots its runtime on the scripted agent: `...onScriptedAgent(model)` (`test/helpers/acp/scripted-model-agent.ts`), an in-process agent under the nimblebrain-agent driver whose model is the test's script (`createEchoModel()`, `createMockModel()`), so turns take the worker path with no model and no key. `onScriptedAgent(model, { providers })` routes the agent the installation's providers or a gateway, and `test/helpers/fake-model-gateway.ts` stands in for a gateway that enforces run grants.

| Tier | Directory | Command | What belongs here |
|------|-----------|---------|-------------------|
| Unit | `test/unit/` | `bun run test:unit` | Pure logic, mocked deps, no I/O or servers |
| Integration | `test/integration/` | `bun run test:integration` | `Runtime.start()`, HTTP servers, real crypto, subprocesses |
| End-to-end | `test/e2e/` | `bun run test:e2e` (`--smoke` after a deploy) | User journeys through the public interfaces only (REST, SSE, MCP), against this tree in-process or a deployment |
| Eval | `test/eval/` | `bun run eval` | LLM evals, require `ANTHROPIC_API_KEY` |

**Classification rule:** If a test calls `Runtime.start()`, `startServer()`, `Bun.serve()`, or `spawnSync()`, it belongs in `test/integration/`. Everything else goes in `test/unit/`.

**An end-to-end scenario reaches the system only over the wire**, so the same scenario runs in CI and against a deployment; one that needs an internal import is an integration test. `test:integration` runs every scenario in-process (`e2e-suite.test.ts`). See `test/e2e/AGENTS.md`.

Shared test helpers live in `test/helpers/` (imported by both unit and integration).

**Biome lints `test/` with the same rules as `src/`, minus two** (the `test/**` override in `biome.json`, which cannot hold comments): `noExcessiveCognitiveComplexity`, because a fake dispatches a whole protocol in one function (a mock server's routes, a fake Redis's commands) and splitting it scatters one readable table; and `noTemplateCurlyInString`, because a literal `${VAR}` in a test is data under test.

**Every bun process in the test path passes `--no-env-file`.** Bun auto-loads `.env`, so without it a developer's real keys (e.g. `COMPOSIO_API_KEY`) reach the test process, fail the tests that assert the unconfigured path, and let test code make live API calls. CI has no `.env`, so the failure looks local-only.

- The flag binds to one process and does not propagate: a child re-runs the auto-load itself. So it goes on the `test:*` scripts, on every `bun` a test spawns (`cli.test.ts` boots the full runtime; the `scripts/check-*` suites spawn the checkers), and on any single file you run by hand — `bun test --no-env-file <file>`.
- It disables dotenv, not the environment: a value exported in your shell outranks `.env` and survives regardless. `test:web` and `test:platform-apps` run in their own directories without the flag — neither reads a credential.
- A repo-wide `env = false` in `bunfig.toml` would make this deny-by-default and delete every flag site, but it also cuts `.env` from `bun run dev`, `start`, and `eval` unless each carries `--env-file=.env` — a separate change, tracked in #839.

## Project Structure

```
contracts/         Language-neutral contracts the kernel consumes: CONTRACT.md, authoring sources, emitter, conformance runner; output in schemas/ (see contracts/AGENTS.md)
schemas/           Exactly what schemas.nimblebrain.ai serves, at /<thing>/v<major>/ (see schemas/AGENTS.md)
src/
├── runtime/       High-level orchestration (Runtime.start → runtime.chat). Start here.
├── execution/     Agent runtimes a run executes on: ACP agents, the tool projection and the tool-call checks
├── run/           The kernel's shared vocabulary: the tool-call contract (ToolRouter, ToolResult, the call view) and the event catalog every layer emits (events.ts); imports nothing above it
├── api/           HTTP API (Hono). Routes in api/routes/.
├── connectors/    Everything a connector is, split by the question each part answers:
│   ├── runtime/   a live connection's life — install/uninstall/start/stop, auth, probes
│   ├── catalog/   what can be installed — server detail, curated entries, schemas
│   ├── providers/ who brokers auth and session (providers/<vendor>/ behind the seam)
│   └── gateways/  hosted-MCP vendors that broker nothing and take one account key
├── providers/     Infrastructure the kernel uses and no agent calls: interfaces plus local implementations (see providers/AGENTS.md)
├── scheduling/    The kernel scheduler: the one owner of time, periodic jobs (see scheduling/AGENTS.md)
├── platform/      The kernel's own apps — in-process MCP servers, one directory each (see platform/AGENTS.md)
├── catalogs/      The AI Catalog listings the operator configures, and Browse built from them (see catalogs/AGENTS.md)
├── plugins/       Agent Plugins: the one manifest reader, the ai.nimblebrain extension, the contract registry, operator-configured plugins (see plugins/AGENTS.md)
├── tools/         System tool definitions (search, status, manage)
├── identity/      Auth adapters (dev, oidc, workos)
├── workspace/     Multi-tenant workspace isolation
├── skills/        Skill discovery and matching (triggers → keywords)
├── conversation/  The kernel's conversation store: the conversations contract, called on its bound plugin
├── history/       A turn's model context from stored events: reconstruction, compaction, token window, titles
├── prompt/        System prompt composition (identity → core → apps → skill)
├── model/         The model catalog and the installation's provider endpoints
├── adapters/      EventSink implementations (logs, console, debug, telemetry)
├── cli/           Process entry: the serve HTTP API server (dev tooling is in scripts/)
├── files/         The kernel's side of the files contract: intake, transfers, serving, rehydration
└── datasets/      The kernel's side of the datasets contract: bringing a call's files in before it is sent
web/               Vite + React + TypeScript SPA (separate package.json)
packages/
├── server-sdk/    The TypeScript server SDK: host context, tool errors, the principal rule (see server-sdk/AGENTS.md)
├── conversations/ The built-in conversations plugin, bound by default: one MCP server implementing the contract on the local filesystem, and its screen (ui/) (see conversations/AGENTS.md)
├── tasks/         The built-in tasks plugin, bound by default: one MCP server implementing the tasks contract on the local filesystem, its screen (ui/) and its skill (skills/) (see tasks/AGENTS.md)
├── files/         The built-in files plugin, bound by default: one MCP server implementing the files contract on the local filesystem, its transfer listener, screen (ui/) and skill (skills/) (see files/AGENTS.md)
├── datasets/      The built-in datasets plugin, bound by default: one MCP server answering SQL over spreadsheets and CSV files, and its skill (skills/) (see datasets/AGENTS.md)
├── cli/           The `nimblebrain` CLI (see cli/AGENTS.md)
└── server-sdk-py/ The Python Server SDK
```

## Key Entry Points

| File | Start here when... |
|------|-------------------|
| `src/run/types.ts` | Core interfaces: ToolRouter, EventSink, RunEvent (the kernel's shared vocabulary) |
| `src/runtime/runtime.ts` | Orchestration: `Runtime.start()` → `runtime.chat()` |
| `Runtime.startRun` (same file) | **The run-start door.** Every agent run is established here — membership gate, tool set, prompt, budget, sinks, agent runtime — whatever woke it. `chat()` and `executeTask()` are thin adapters onto it |
| `src/runtime/run-worker.ts` | The run worker: what the bound tasks contract says is due, run through the door |
| `src/runtime/run-spec.ts` | `RunSpec` / `RunHandle`: how a trigger describes a run to the door |
| `src/runtime/types.ts` | RuntimeConfig, ChatRequest, ChatResult |
| `src/execution/acp/acp-runtime.ts` | How a run executes on an agent worker |
| `src/connectors/runtime/lifecycle.ts` | Connector install/uninstall state machine |
| `src/platform/index.ts` | `createPlatformSources` — every platform app the kernel hosts |
| `src/api/app.ts` | HTTP routes and middleware |
| `src/tools/system-tools.ts` | System tools factory |
| `src/prompt/compose.ts` | System prompt assembly |

## Defaults

| Setting | Value |
|---------|-------|
| `models.default`, `models.fast` | the first configured provider's default model (`src/model/default-model.ts`); behind a gateway, the providers it serves; `anthropic:claude-sonnet-5-5` with none, or before the gateway answers |
| Max iterations | 25 (hard cap: 50) |
| Max input tokens | 500,000 |
| Max output tokens | the model's catalog output limit (16,384 for a model the catalog lacks) |
| Default connectors | none (platform capabilities are built in) |
| Default plugins | the built-in conversations, tasks, files and datasets plugins, as system plugins (`plugins: { conversations: false }` turns chat off, `plugins: { tasks: false }` scheduled work, `plugins: { files: false }` files and attachments, `plugins: { datasets: false }` SQL over spreadsheets) |
| Work directory | `~/.nimblebrain` |
| API port | 27247 |
| Web port | 27246 |

## Workspace Isolation

The workspace is the tenancy boundary. These rules apply anywhere code touches workspace data; the detail is in the guides.

- **All tool handlers that access data must be workspace-scoped.** Use `runtime.requireWorkspaceId()` (never `getCurrentWorkspaceId()`). It throws when no workspace is in scope, under every identity provider — no special-case logic needed.
- **Hard-error on a missing `wsId`, don't silently default**, in any code path that touches workspace-scoped credentials or identity. A `?? "ws_default"` fallback would pool credentials across tenants. Starting a URL connector that opens an OAuth flow throws when no workspace context is threaded (a personal connector binds to its user instead); match it.
- **Every recursive mkdir on a workspace-scoped path passes `assertWorkspaceRootExists`** (via `ensureWorkspaceDir` or directly), and a `WorkspaceRootMissingError` is never fixed by creating the root, because only `WorkspaceStore.create` makes one. See `src/workspace/AGENTS.md`.
- **Every secret goes through `CredentialStore`**; never construct a `FileCredentialStore`, which bypasses the configured backend. See `src/tools/AGENTS.md`.
- **A session reaches exactly one workspace plus the caller's identity tools**, never a cross-workspace union, and a tool name's shape is its scope. See `src/orchestrator/AGENTS.md`.
- **Workspace-scoped writes have no org-admin bypass**, on the server or in the web tier. See `src/workspace/AGENTS.md` and `web/AGENTS.md`.

## API Surfaces

External MCP clients and iframe apps use `POST /mcp/<wsId>`; the first-party web shell uses REST (`web/src/api/client.ts`) and never imports the MCP bridge client outside `web/src/bridge/`. **A new server capability the shell needs is an action on an existing platform tool, not a new `/v1/...` route**, because a tool action gets routing, auth, structured errors, and MCP-client access for free. The narrow exceptions and the reasons for the split are in `src/api/AGENTS.md`.

## Prompt Security

`sanitizeLineField()` and the XML containment tags in `src/prompt/containment.ts` are prompt injection mitigations. Do not remove without reviewing `test/unit/prompt-injection.test.ts`.

**Connector trust is an install decision, not a per-prompt one.** Do not add a numeric trust gate on any path that injects server-authored content into the prompt (skills, app guides, app state, app instructions). Once a connector is active in the workspace its tools are already callable, so suppressing the workflow guidance that teaches the model how to use them safely makes the model less safe, not more — and tool descriptions and tool outputs flow through ungated already. The defense is XML containment with `</tag>` escape in the body, the pattern used by `<app-state>`, `<app-guide>`, `<layer3-skill>`, and `<connector-skill>` (which carries an app's `<app-instructions>` on its first tool call). Any new server-authored containment tag must escape its own closing form in the body the same way.

## Auto-Generated Files

Do not edit these manually:

- `bun.lock`, `web/bun.lock` — lock files, managed by `bun install`
- `web/dist/` — Vite build output, regenerated by `bun run build`
- `web/src/_generated/platform-schemas/` — TypeScript declarations derived from `src/platform/schemas/`. Regenerate with `bun run codegen` after editing any source schema. CI verifies via `bun run check:codegen` (part of `verify:static`); drift is a build failure.
- `web/src/_generated/api/` — the REST response bodies and SSE events, derived from `src/api/schemas/responses.ts` and `events.ts` by the same `bun run codegen`.
- `schemas/host-bridge/v1/constants.json` — the app bridge's identifiers and limits as one document, built by `web/src/bridge/host-constants.ts` from the bridge's own definitions. Other repos test their copies against it (`@nimblebrain/synapse` holds one), so it is a contract: add fields freely, bump `version` to rename or remove one. Regenerate with `bun run gen:host-constants` after changing a value it carries; `test/unit/bridge/host-constants.test.ts` fails on drift.

## Published Schemas

`schemas/` is exactly the tree served at `schemas.nimblebrain.ai`, at `/<thing>/v<major>/<file>`; `.github/workflows/schema-deploy.yml` publishes it on push to `main`, so editing a file there ships it. Runtime code that validates against a published schema reads it from `schemas/`. Layout, versioning, legacy aliases, and each file's drift guard: [`schemas/AGENTS.md`](./schemas/AGENTS.md).

## Releasing

See [RELEASING.md](./RELEASING.md) for the prescriptive release runbook. When the user asks to cut a release, follow that document literally — it covers tagging conventions (semver with `v` prefix, hyphen = pre-release), the step-by-step procedure, the verification checklist, rollback, and hotfixing a released version for one deployment (§8: the fix lands on `main` first, then a `-hotfix.N` pre-release off the release tag), and a `-beta.N` pre-release from a long-lived `next/**` branch for staging (§9). Releases are cut by pushing an annotated git tag matching `v*`; `.github/workflows/release.yml` does the rest. Do not bump `package.json` per release. The CLI (`packages/cli`) and the Python SDK release on their own tags (`cli/v*`, `server-sdk-py/v*`), with their versions committed in their own packages.

## Full Architecture

See `README.md` for complete architecture documentation, API reference, configuration, deployment, and CLI details.
