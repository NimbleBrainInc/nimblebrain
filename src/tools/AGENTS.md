# Tools

Scope: tool sources, the MCP client (`mcp-source.ts`), and the credential store (`src/tools/`). Tool-name parsing and the workspace wall are in `src/orchestrator/AGENTS.md`.

**An update tool here is a patch: an omitted field is left alone, and `null` clears.** The rule and the schema form are in `src/platform/AGENTS.md` §1.3; `set_model_config` in `core-source.ts` is the reference.

## Credentials

**Every secret goes through one door.** `CredentialStore` (`src/tools/credential-store.ts`) is scoped — `instance` (`{workDir}/credentials/secrets/`), `workspace` (`workspaces/<wsId>/credentials/secrets/`), `user` (`users/<userId>/credentials/secrets/`) — and it is built only by `createCredentialStore` (`src/tools/credential-store-backend.ts`), which reads the `secrets` config block — at the composition root, where the audit sink is attached and `runtime.getCredentialStore()` hands it out, and in the operator `secrets` subcommand, which has no runtime. `Runtime.start` installs that instance via `setCredentialStore` for the leaf readers (`remote-transport.ts`, `oauth-static-client.ts`) that hold no runtime; reach it with `requireCredentialStore()` there and with the runtime accessor everywhere else. **Never construct a `FileCredentialStore`** — a direct construction bypasses the configured backend, so on a deployment that seals it reads and writes plaintext. A value that claims to be sealed opens on `reveal()` or throws, never on `get` (a `get` without a reveal is the presence probe) and never as plaintext; see ADR-0035.

Config **references** a secret and never carries one: `{ ref: "credential", key }` (`src/tools/credential-ref.ts`) is accepted on `transport.auth.token` / `.value`, every `transport.headers` value, `oauthClient.clientSecret`, and — resolved at boot by `resolveInstanceCredentialRefs`, anywhere in `nimblebrain.json` / `instance.json` — the provider, broker, gateway and IdP keys. Workspace references on `transport.auth` and `transport.headers` resolve **on every request**, so rotating one is a `put` on the same key; `oauthClient.clientSecret` is read when the connection starts or an authorization begins. There is no `${VAR}` expansion in a transport config.

A read is attributable: `get(scope, key, { caller, purpose })` returns a `Redacted` that emits `audit.credential_read` **on `reveal()`** — so a presence probe costs no log line and a use always writes one, once per read. Never emit that event from anywhere but the store.

**An OAuth connection's records are secrets, and go through the same door.** `WorkspaceOAuthProvider` owns the OAuth state machine; it owns no file format. Its records per `(owner, server)` — `tokens`, `verifier`, `client` (the DCR registration, carrying a `client_secret` for a confidential client, or `{client_id, issuer}` with the instance's Client ID Metadata Document URL as the `client_id` for a server that takes one), `identity` (OIDC claims), and the `auth_lost` flag (the credential was rejected and nobody has reconnected or disconnected since; it outlives the tokens the SDK deletes on `invalid_grant`, so the boot seed can still tell `reauth_required` from `not_authenticated`; a brokered connection carries it too, set by the lifecycle, since its credential is the broker's) — are keys in the credential store at the connection's scope: `mcp-oauth.<serverName>.<record>`, JSON strings the store holds opaquely (`src/tools/mcp-oauth-records.ts`). Connection-state derivation and the boot probe read presence through the same keys (`hasMcpOAuthTokens`), never the filesystem; revocation, disconnect and uninstall delete keys (`McpOAuthRecords.deleteAll`), never a directory.

**A refresh token is spent once, and a rejection never deletes a newer one.** Vendors that rotate refresh tokens revoke the one they were given, so a second request spending it gets `invalid_grant`, and the SDK answers that by deleting the stored tokens. Two rules close that, and both must hold whatever wraps the transport's fetch. `createOAuthRefreshFetch` shares one exchange per (token endpoint, refresh token) across the whole process, keyed by a hash, and a successful exchange answers later spends of the same token for `REFRESH_REPLAY_MS`; it reads the grant from any body form, since the SSRF guard outside it buffers the SDK's form body to bytes. Both comparisons key on the refresh token the exchange actually spent, never the token a provider read last (every bearer read is a `tokens()` call): before any caller sees a settled exchange, the refresh fetch records, by token hash, which token a success left the connection holding and what it spent (`spentRefreshTokenHash`), and which token a vendor refused (`refreshTokenRefusal`). `WorkspaceOAuthProvider.invalidateCredentials("tokens")` keeps the stored tokens when the refused token is one this provider served and the store holds a different, unrefused one: the refused token was a stale copy, so it drops its cache and the SDK's retry refreshes with the stored one. `saveTokens` drops a refresh result when the store holds neither the token its exchange spent nor the one it carries (a replayed exchange), never writing it over the newer credential. A provider's saves run one at a time, so that check never reads the store before a sibling's write lands; the cache a sibling sets first can already have handed its token to another refresh. A store read fills the provider's token cache only if no save or invalidation changed the cache while it ran, and reads again otherwise, so a read that began before a save never caches tokens older than the save's; an invalidation clears the cache again once its delete lands, so a read during the delete never keeps the deleted tokens. `tokens(ctx)` stamps `ctx.issuer` on tokens stored without one (SEP-2352): the SDK otherwise binds an unstamped credential by saving its read back with the stamp, and that copy can carry a refresh token a sibling has since rotated with nothing marking it stale, so it would overwrite the newer stored token. Each outcome (`saved`, `dropped-stale`, `invalidated`, `kept-stored`), and each shared or replayed exchange, logs at info with the connector, the owner, and 8-hex sha256 tags of the tokens (`refreshTokenTag`), never their values. `test/unit/oauth-refresh-rotation.test.ts` drives the SDK's `auth()` against a rotating fake through the transport's real fetch chain.

**A refresh has one trigger: a 401.** A server that rejects the token in-band (HTTP 200, an `isError` result carrying text its catalog entry declares as `inBandAuthErrors`) gets a 401 made for it: `createInBandAuthRejectionFetch`, outside the header fetch on an OAuth connection's transport fetch, rewrites a matching `tools/call` answer, so the SDK's own path refreshes, retries once, and throws if the fresh token is refused too. `McpSource` adds no state for it; it reads the retry's `ClientHttpAuthentication` and the provider's `BackgroundReauthRequiredError` as `auth-lost`, as it reads `UnauthorizedError`. A task's later outcome (`tasks/get`) is never rewritten, since replaying a stored outcome on a fresh token would read the same rejection. A refused call never ran, so the rejection is the answer's first message; the fetch waits for that message only and then streams the SSE answer on, because a server's own request on that stream (a host resource, elicitation) must reach the client while the tool waits. `test/integration/mcp-source-in-band-auth.test.ts` drives it against a real Streamable HTTP server, JSON and SSE; `test/unit/in-band-auth-rejection-fetch.test.ts` holds the streaming regression.

**An OAuth-only connection never sends the server a request without a token.** A server may serve discovery and `tools/list` anonymously and require a token only on `tools/call`, and the SDK starts sign-in only on a 401, so such a connection would read as connected and fail at its first call. `createCredentialRequiredFetch`, outermost on the transport fetch, answers a tokenless request to the server's URL with a 401 (no `WWW-Authenticate`, so the SDK finds metadata at the path-aware well-known) and sends nothing; a request carrying any bearer, and every request to another URL, passes. It applies when `requireCredential` is set: the ref names its own OAuth client, or binds a catalog entry that declares `auth: static` or `dcr` with no `secretHeaders` (`catalogTransportOptions`). A defaulted `auth`, or a connector added by URL alone, may need no sign-in, so it stays anonymous-capable. `test/integration/mcp-source-credential-required.test.ts` drives it against a real server.

**A sign-in a person starts asks an OpenID Connect server for a fresh login.** The server's browser session outlives Sign out and Remove, which end only tokens, so `redirectToAuthorization` adds `login` to `prompt` (`askForFreshLogin`) whenever a person will see the request and it is an OpenID Connect one: configured scopes carry `openid`, or, with none configured, the server advertises it. It makes no Connect / Reconnect distinction, because a personal connection records no lost credential and a workspace one that was signed out can read as lost after a tool call. An operator's `prompt` in `additionalAuthorizationParams` gets no `login`; `applyConfiguredScopes` still pairs a configured `offline_access` with `consent`. Everything the provider adds to the request can be refused, so the flow's one fallback (`refusalFallback`, taken by the callback through `takeFallback`) leaves out the fresh login on `invalid_request` and the identity scopes on `invalid_scope`, each once. A new addition to the authorize request goes in that fallback with the refusal that names it. `test/integration/mcp-source-oauth-retry.test.ts` drives it against a fake server that keeps a browser session.

**Credentials live with their owner — the workspace for shared connectors, the identity for personal ones.** Workspace-shared connector credentials are reachable at `{workDir}/workspaces/<wsId>/credentials/...`, constructed only through `WorkspaceContext` (via `runtime.getWorkspaceContext(wsId)`) or `FileCredentialStore`. A **personal connector** (a user's own remote MCP connection, reachable across their workspaces) is instead **identity-owned**: its OAuth records live at `user` credential scope via the `WorkspaceOAuthProvider` `{type:"user"}` arm — outside any workspace, so leaving a workspace never orphans them. Ownership is **structural** (the credential's scope), not a field: identity connectors do NOT set `oauthScope`, and a **ConnectorRef**'s `oauthScope` admits only `"workspace"`. Otherwise `users/<userId>/...` holds non-credential per-user data (`users/<userId>/skills/`, the personal-connector install record `users/<userId>/connectors.json`). Hand-building `join(workDir, "users", userId, "credentials", ...)` is a regression caught by `check:credential-paths`.

## A call's view

- **`callView` (`src/run/call-view.ts`) is the one answer to "which view does this call have"** (ADR-0087): an MCP App (`_meta.ui.resourceUri`, a `ui://` document its server ships) or a layout (the A2UI MCP extension, `_meta["org.a2ui/ui"].resourceUri`, `a2ui://` resources the host's own renderer draws). Never read either key anywhere else. What a result names replaces what its tool names, a tool with both draws the layout, and a failed call draws no layout.
- **Everything done for a call with a view follows from that answer, whichever kind it is**: the result's `structuredContent` is not carried to the model as text (`McpSource.forAgent`), a result over the model's bound becomes the pointer to the view, `tool.done` carries the result, and the stored call keeps the view's data. A new consequence of having a view keys on `callView`, not on a `ui://` check.
- **`tool.start` names an app and never a layout** (`startViewUri`). A layout is known only once the result is, because the result may replace or withhold it.
- **A stored call names a layout only when the stored record draws it again** (`storedView` in `src/conversation/events.ts`): one layout and the result's `structuredContent`. The contract stores no result `_meta` and no content blocks, so a result that carries its view's data in either is drawn live and is text when reopened.
- **The extension's four reserved tool names are app-only whatever their server declares** (`toolVisibility` in `src/run/types.ts`, the one visibility decider).

## Long-Running Tools (MCP Tasks)

Any MCP tool whose work exceeds the stock MCP request timeout (~60 s) must run as a **task**. Task augmentation is the `2026-07-28` tasks extension (`io.modelcontextprotocol/tasks`, SEP-2663) and nothing else (ADR-0046): the 2025-11-25 tasks utility (`params.task`, `CreateTaskResult`, `tasks/result`) is never sent. The retry policy is ADR-0029's.

**The runtime drives the task wire itself** (`src/tools/mcp-task-client.ts`), on the connection's own transport: SDK v2 has no client for the extension (typescript-sdk#2189). Keep every task call behind the `TaskClient` seam so the wire can be replaced by the SDK's client when it ships, and never claim the tasks extension on the connection's capabilities: the SDK cannot read a task result, so the claim goes on the task wire's own requests only.

### Authoring a long-running tool

Serve it over `2026-07-28` and advertise the tasks extension; a 2025-era connection never carries a task. FastMCP (Python) implements tasks only as this extension and negotiates it on `2026-07-28` connections:

```python
from fastmcp.server.tasks import TaskConfig

@mcp.tool(task=TaskConfig(mode="optional"))
async def start_research(query: str, ctx: Context) -> dict:
    run = app.create_entity("research_run", {...})
    try:
        # phased work; ctx.report_progress(...) on each phase
        # app.update_entity(...) on each phase for live UI
        return {"run_id": run["id"], "report": report}
    except asyncio.CancelledError:
        app.update_entity("research_run", run["id"], {"run_status": "cancelled", ...})
        raise
```

- `mode="optional"` (or `task=True`) runs as a task for a client that opts in and inline otherwise. Use this: a 2025-era client still reaches the tool.
- `mode="required"` refuses a client that does not opt in. On a 2025-era connection the runtime refuses such a tool before dispatch, so it is uncallable there.
- `mode="forbidden"` (the default) never runs as a task. Use for fast tools.

### What the runtime does

1. **2026-07-28, server advertises the extension:** every call takes the task path, one made for a `/mcp` client included (its `ToolExecuteOptions.caller` applies only on the inline path). The `tools/call` names the extension in its own `_meta` client capabilities; the server decides per call and may answer outright (accepted as a synthetic `nb-inline-*` task, already completed). (`src/tools/mcp-source.ts::execute`, `mcp-task-client.ts`)
2. **2025-era connection:** no task is ever attached and no `tasks` capability is claimed. A tool with `execution.taskSupport: "optional"` is called inline. One with `"required"` is refused before dispatch with an `isError` result naming the reason (`McpSource.taskRequiredRefusal`), never sent to fail at the server. `startToolAsTask` (the `/mcp` endpoint's entry) applies the same refusal and runs any other call inline through `inlineTaskClient`, reported as an already-completed task. A connection also lands here when the server answers the `server/discover` probe with a 500 (`connectOrFallBackToLegacy`). That falls back at once, without retrying the probe: a strict 2025 server answers 500 every time, a gateway's 502–504 does not fall back, and every reconnect probes again.
3. Polls the task (`tasks/get`, which inlines the outcome) — `taskCreated` → `taskStatus`* → terminal `result | error` — and emits a `tool.task_status` event on every `taskStatus`. A task that asks for input (`input_required`) is cancelled and reported: the runtime has no one to ask.
4. Run-scoped `AbortSignal` is threaded through `ToolRouter.execute(call, signal)` → `ToolSource.execute(..., signal)` → the task stream. An abort sends `tasks/cancel`. A `tasks/cancel` that fails is logged at warn with the source and task id, because the remote job may still be running; it never fails the caller, which is already tearing down.
5. Inline calls use the regular `client.callTool(...)` path and the same signal.
6. Retry (ADR-0029): **inline calls** re-establish the connection and retry once on transport error. **Task calls never retry** — task state lives server-side, so a retry would duplicate the work. Every call to a server advertising the extension takes the task path, so none of that server's calls is retried, and each keeps a task handle until the sweeper's grace window ends.

A task call does not hold the request open for the work: `tools/call` returns a task in milliseconds and the task wire polls it.

### Dual-channel contract (task + entity)

The task channel is how the **agent** awaits the result. Apps that have UIs should also update a **persistent entity** on each phase transition (via the connector's state store, typically Upjack). This gives the UI a live view that survives:
- The LLM losing interest mid-run
- The client disconnecting
- The agent process being bounced

Both channels are sources of truth for different consumers. They must be kept in lockstep by the worker:

```
ctx.report_progress(...)  ─► task status (tasks/get)      ─► runtime ─► chat UI
app.update_entity(...)    ─► resources/list_changed       ─► relay  ─► Synapse UI (useDataSync)
```

### Startup reaper

Long-running entities are orphaned if the connector process dies mid-run. On startup, the server sweeps every entity still marked `working` to `failed`, with a reason saying the run was interrupted, so the UI never shows a run that will not finish.
