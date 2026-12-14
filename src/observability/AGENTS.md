# Observability

Scope: logging, debug namespaces, and OTel tracing (`src/observability/`), plus the browser debug flags in `web/src/lib/debug.ts`.

## Debug Logging

Hot-path diagnostics are gated behind namespace flags so they're available when you need them without editing source. Use for tracing across the runtime ↔ SSE ↔ browser ↔ iframe chain.

### Server (`NB_DEBUG` environment variable)

```bash
NB_DEBUG=*         bun run dev    # everything
NB_DEBUG=mcp       bun run dev    # MCP source lifecycle + dispatch
NB_DEBUG=sse,mcp   bun run dev    # SSE event flow + MCP
```

`NB_DEBUG` is read once at process start. Changing it mid-session (e.g. `export NB_DEBUG=...` in the running shell) has no effect — restart the process for the new namespaces to take hold.

Namespaces (`src/observability/log.ts`):

| Namespace | Emits | Answers |
|---|---|---|
| `mcp` | McpSource construction; per-call dispatch showing `taskSupport` / `path=task-augmented\|inline` / cached tool count | "Why is my tool going inline vs task-augmented?" "Is my tool cache populated?" |
| `sse` | Every `tool.progress` / `tool.task_status` / `tool.done` / `server.notification` entering the runtime sink wrap | "Are progress events and relayed notifications reaching the SSE layer?" |
| `auth` | Identity-provider verify rejections at debug volume (the routine, self-healing reasons `no_token` / `token_expired`). Anomalous reasons — `org_mismatch`, `bad_signature`, `jwks_unavailable`, etc. — log at `warn` and need no flag. | "Why is a user being 401'd / involuntarily logged out?" |
| `notify` | Notification envelopes, outbox declarations and poll results dropped at parse, with the field that failed; sweeps skipped because a workspace is already being read | "Why is this connector's event not in the inbox?" |
| `execution` | An external agent runtime's stderr, and every `tool_call` update an ACP agent sends (the run's tool record comes from the tool projection, so these are the agent's own account) | "What did the agent say on stderr?" "Did the agent run a tool outside the platform?" |

Add a namespace by calling `log.debug("ns", "message")` (from `src/observability/log.ts`). Keep this table and the `log.ts` doc comment in sync.

### Browser (`localStorage.nb_debug`)

```js
localStorage.setItem("nb_debug", "*")        // everything
localStorage.setItem("nb_debug", "sync")     // just the server-notification relay
localStorage.removeItem("nb_debug")          // off
```

Reload after setting. Namespaces (`web/src/lib/debug.ts`):

| Namespace | Emits | Answers |
|---|---|---|
| `sync` | Every SSE `server.notification` arrival; each drop (method not relayed, another workspace); each `postMessage` forward to a matching iframe | "Is the browser receiving broadcasts?" "Is the iframe I expect actually mounted with the right `data-app`?" |

Namespaces are shared convention between server and browser: `NB_DEBUG=sync` plus `localStorage.nb_debug=sync` together trace the entire relay, from the server's announcement to the iframe.

## Observability (OTel tracing + structured logs)

Vendor-neutral OpenTelemetry lives in `src/observability/`. The runtime depends only on `@opentelemetry/*` and the W3C tracecontext + OTLP wire formats — **never** a branded observability library. The wire is the interface.

- **Spans:** wrap work with `withSpan(name, attrs, fn)` (active-context, nests automatically) — never call the OTel API directly from feature code. Today's spans: `agent.turn` (engine run), `llm.call` (model stream), `tool.dispatch` (MCP dispatch), `contract.call` (the kernel's own call to a contract's bound server: contract id, tool, principal, outcome and duration; `src/plugins/AGENTS.md`), and the outer HTTP span (Hono middleware, continues an inbound `traceparent`). `tool.dispatch` carries one `resource_argument` event (`addSpanEvent`) per URI the host resolved for the tool's resource arguments: the URI, the serving connector, the outcome code, and the bytes handed on, never the contents. The URI is an opaque reference the tool was called with, recorded as the audit trail of a read made on the tool's behalf. Add `requestIdentityAttrs()` to span attrs to stamp the verified identity.
- **Propagation:** `injectTraceparent(headers)` on outbound calls that should extend the trace (service-token mint, authenticated remote-MCP fetch); `currentTraceparent()` for a carrier that is not headers, as a bound server's request stamps `_meta.traceparent`. No-op outside a span.
- **A child process's stderr goes through `log.*`**, line by line and bounded, never inherited raw: a bound server's at `info` with its `source` (`src/plugins/stderr-lines.ts`).
- **Logs:** use `log.*(msg, fields?)` from `src/observability/log.ts` — never raw `console.*` in operational code (it bypasses the JSON/identity/correlation enrichment). With `NB_LOG_FORMAT=json` (set by the chart) lines are structured JSON auto-enriched with `service`, `tenant_id`, `trace_id` (the active OTel trace id — the field the Grafana Loki→Tempo pivot keys on), and identity; pretty dev output is unchanged. `NB_LOG_LEVEL` (default `info`) is the severity floor for info/warn/error; secret-keyed `fields` (a bare `token`, the `*_token` compounds, `secret`/`password`/`api_key`/`authorization`/`cookie`/`credential`) are auto-redacted before write, while LLM usage fields (`inputTokens`/`tokenCount`/…) are preserved. Biome's `noConsole` enforces the logger usage on `src/**/*.ts` (`biome.json` exempts the logger and the console/debug EventSinks; a rare exception takes `// biome-ignore lint/suspicious/noConsole: <reason>`).
- **Identity attributes come from a source the runtime registers** (`setRequestIdentitySource`, installed by `src/runtime/request-context.ts`). Observability imports nothing of the runtime, so a process running only the engine logs without identity instead of loading the runtime.
- **Trust rule — what may be stamped:** `tenant_id` is a boot-time Resource attribute from `NB_TENANT_ID`, never a request header. `user_id` / `workspace_id` / `conversation_id` come from the verified request context. **Never** stamp the display name, email, secrets, prompts, tool args/results, or file contents.
- **Config:** `OTEL_EXPORTER_OTLP_ENDPOINT` enables export (unset = nothing exported, ids still exist for log correlation — so local dev and OSS checkouts need no infra). `NB_SERVICE_NAME` overrides the service name.
- **OTel deps are exact-pinned to one release train** (stable `sdk-trace-*`/`resources` + the matching experimental exporter). Bump them together or export serialization breaks; the version-coherence test in `test/unit/observability.test.ts` guards it.
