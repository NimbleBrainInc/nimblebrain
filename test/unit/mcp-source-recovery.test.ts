import { describe, expect, it, mock, spyOn } from "bun:test";
import { type Client, ProtocolError, UnauthorizedError } from "@modelcontextprotocol/client";
import { NoopEventSink } from "../../src/adapters/noop-events.ts";
import type { EngineEvent, EventSink } from "../../src/engine/types.ts";
import {
  INFRA_ERROR_META_KEY,
  SKILL_ACTIVATED_META_KEY,
  TOOL_SCHEMA_READ_META_KEY,
} from "../../src/engine/types.ts";
import { McpSource, type McpTransportMode, policyFor } from "../../src/tools/mcp-source.ts";
import {
  TASKS_EXTENSION_ID,
  type TaskClient,
  type TaskWire,
  TaskWireError,
  taskClientFor,
} from "../../src/tools/mcp-task-client.ts";
import { RemoteResponseTooLargeError } from "../../src/tools/response-budget.ts";
import type { WorkspaceOAuthProvider } from "../../src/tools/workspace-oauth-provider.ts";
import { payloadsOf } from "../helpers/engine-events.ts";
import { mcpSourceInternals, mockTryRestart } from "../helpers/mcp-source-internals.ts";
import { stub } from "../helpers/stub.ts";

/**
 * The single `recover` path that both `execute` (tools/call) and `readResource`
 * route their catch through, driven by `classifyConnectionFailure` + `policyFor`.
 * These lock the behavior the shared path guarantees:
 *   - app/protocol errors on tools/call surface WITHOUT a futile restart
 *   - readResource handles auth-loss (flips reauth_required) and recovers a
 *     torn transport rather than returning a silent null
 *   - the task-augmented no-retry invariant survives (policy-level)
 */

function remoteSource(opts: {
  callTool?: Client["callTool"];
  readResource?: Client["readResource"];
  notifyAuthLost?: () => void;
  delays?: readonly number[];
  sink?: EventSink;
}): McpSource {
  const authProvider =
    opts.notifyAuthLost === undefined
      ? undefined
      : stub<WorkspaceOAuthProvider>({ notifyAuthLost: opts.notifyAuthLost });
  const mode: McpTransportMode = {
    type: "remote",
    url: new URL("https://svc.example.com/mcp"),
    ...(authProvider ? { authProvider } : {}),
  };
  const source = new McpSource("svc", mode, opts.sink ?? new NoopEventSink());
  const internal = mcpSourceInternals(source);
  internal.client = stub<Client>({
    callTool: opts.callTool,
    readResource: opts.readResource,
    close: () => Promise.resolve(),
  });
  internal.dead = false;
  source.start = () => Promise.resolve(); // neutralize real network on tryRestart
  // Only override the per-call-site budget when a test asks — otherwise exercise
  // the real production schedule (tool calls = one immediate retry).
  if (opts.delays !== undefined) internal.recoveryDelaysMs = opts.delays;
  return source;
}

function spyRestart(source: McpSource, result: boolean) {
  return mockTryRestart(source).mockResolvedValue(result);
}

/** A restart that succeeds AND re-establishes the client — models an idle-closed
 *  source that a stop()/start() reconnect brings back. (`spyRestart(_, true)`
 *  returns true without wiring a client, which models a start that hasn't yet
 *  produced one.) */
function spyRestartEstablishing(source: McpSource, client: Client | null) {
  const internal = mcpSourceInternals(source);
  return mockTryRestart(source).mockImplementation(async () => {
    internal.client = client;
    return true;
  });
}

describe("policyFor — recovery policy", () => {
  const reauthable = { idempotent: true, hasReauthableProvider: true };
  const idem = { idempotent: true, hasReauthableProvider: false };
  const task = { idempotent: false, hasReauthableProvider: false };

  it("re-establishes idempotent connection failures", () => {
    for (const k of ["session-lost", "transient", "transport-dead"] as const) {
      expect(policyFor(k, idem)).toBe("recover");
    }
  });

  it("surfaces every failure on a non-idempotent (task) op — the no-retry invariant", () => {
    for (const k of ["session-lost", "transient", "transport-dead"] as const) {
      expect(policyFor(k, task)).toBe("surface");
    }
  });

  it("auth-lost reauths only with a reauthable provider, else surfaces", () => {
    expect(policyFor("auth-lost", reauthable)).toBe("reauth");
    expect(policyFor("auth-lost", { idempotent: false, hasReauthableProvider: true })).toBe(
      "reauth",
    );
    expect(policyFor("auth-lost", idem)).toBe("surface");
    expect(policyFor("auth-lost", task)).toBe("surface");
  });

  it("timeout always surfaces (never restarts), regardless of idempotency", () => {
    expect(policyFor("timeout", idem)).toBe("surface");
    expect(policyFor("timeout", task)).toBe("surface");
    expect(policyFor("timeout", reauthable)).toBe("surface");
  });

  it("rate-limited always surfaces (never restarts), regardless of idempotency", () => {
    // Re-establishing spends MORE of the budget that was just refused (a fresh
    // initialize + tools/list on top of the retry), so a restart deepens the very
    // throttle it is reacting to.
    expect(policyFor("rate-limited", idem)).toBe("surface");
    expect(policyFor("rate-limited", task)).toBe("surface");
    expect(policyFor("rate-limited", reauthable)).toBe("surface");
  });
});

describe("execute (tools/call) — unified recovery", () => {
  it("surfaces an app/protocol error WITHOUT restarting (no futile crash-restart)", async () => {
    const source = remoteSource({
      callTool: () => Promise.reject(new ProtocolError(-32601, "Method not found")),
    });
    const restart = spyRestart(source, true);
    try {
      const result = await source.execute("do_thing", {});
      expect(result.isError).toBe(true);
      expect(restart).not.toHaveBeenCalled(); // -32601 is "none" → surface, never restart
    } finally {
      restart.mockRestore();
    }
  });

  it("surfaces a 429 WITHOUT restarting, and tells the agent to fan out less", async () => {
    // The failure this closes: a gateway answers `429 {"error":"rate_limited"}` to
    // a parallel batch of tool calls. That arrives message-only (no numeric code),
    // so it could classify as `unknown` → `transport-dead` → stop()/start().
    // Because `stop()` aborts every in-flight stream on the source, ONE throttled
    // call tears the transport out from under every admitted sibling in the batch —
    // including writes the server has already committed. The restart must not
    // happen, and the source must not be marked crashed (that would hand it to
    // HealthMonitor's reconnect burst, aimed at a gateway asking for less traffic).
    const events: EngineEvent[] = [];
    const sink: EventSink = { emit: (e) => events.push(e) };
    const source = remoteSource({
      callTool: () =>
        Promise.reject(
          new Error('Streamable HTTP error: Error POSTing to endpoint: {"error":"rate_limited"}'),
        ),
      sink,
    });
    const restart = spyRestart(source, true);
    try {
      const result = await source.execute("log_interaction", { contact_id: "ct_1" });
      expect(result.isError).toBe(true);
      expect(restart).not.toHaveBeenCalled();
      expect(
        payloadsOf(events, "connector.health").filter((d) => d.event === "source.crashed"),
      ).toHaveLength(0);
      // The `dead` flag is what would hand this source to HealthMonitor's restart
      // burst. (`isAlive()` also reads `transport`, which this harness never wires,
      // so it can't distinguish the thing under test here.)
      expect(source._isDeadForTesting()).toBe(false);
      // The agent's default repair for a failed batch is to retry the batch, which
      // is exactly wrong here — the surfaced text has to redirect it.
      const text = JSON.stringify(result.content);
      expect(text).toContain("rate limited");
      expect(text).toContain("parallel");
      expect(result.structuredContent).toMatchObject({ reason: "rate_limited" });
    } finally {
      restart.mockRestore();
    }
  });

  it("does NOT tell a throttled TASK-augmented call to retry", async () => {
    // A task-augmented call has already spawned server-side state (the task, its
    // entity, its side effects) — which is exactly why `policyFor` surfaces every
    // failure for it instead of retrying. A throttle can land on a mid-stream
    // reopen, AFTER creation, so the generic "retry with fewer in parallel"
    // advice would invite the duplicate side effects that no-retry rule exists to
    // prevent. The diagnosis is still useful; the instruction is not.
    const source = remoteSource({});
    const internal = mcpSourceInternals(source);
    // A 2026-07-28 server advertising the tasks extension: every call takes the task path.
    internal.protocolEra = "modern";
    internal.client.getServerCapabilities = () => ({ extensions: { [TASKS_EXTENSION_ID]: {} } });
    internal.cachedTools = [
      {
        name: "svc__long_job",
        description: "",
        inputSchema: { type: "object" },
        source: "mcp:svc",
      },
    ];
    // The throttle lands on the task stream, which is the path that can be
    // refused AFTER the task already exists server-side.
    internal.taskClient = stub<TaskClient>({
      callToolStream: () => {
        throw new Error("Streamable HTTP error: Failed to open SSE stream: Too Many Requests");
      },
    });
    const restart = spyRestart(source, true);
    try {
      const result = await source.execute("long_job", {});
      expect(result.isError).toBe(true);
      expect(restart).not.toHaveBeenCalled();
      const text = JSON.stringify(result.content);
      // Still names the throttle...
      expect(text).toContain("rate limited");
      // ...but must NOT invite a re-issue.
      expect(text).not.toContain("Retry in a few seconds");
      expect(text).not.toContain("parallel");
      expect(text).toContain("cannot be auto-retried");
    } finally {
      restart.mockRestore();
    }
  });

  // Task creation refused with connector-written text, from each producer. The
  // task wire rejects a JSON-RPC error answering `tools/call` as a
  // `TaskWireError`. A `TaskClient` may instead report the failure as an
  // `error` first message, which `startToolAsTask` rethrows as a
  // `TaskCreationRejectedError`. Neither earns the marker.
  const CREATION_REFUSALS: ReadonlyArray<[string, (message: string) => TaskClient]> = [
    [
      "the task wire rejects tools/call",
      (message) =>
        taskClientFor(
          stub<TaskWire>({
            source: "svc",
            request: () => Promise.reject(new TaskWireError(-32603, message)),
          }),
        ),
    ],
    [
      "the task client yields an error first",
      (message) =>
        stub<TaskClient>({
          callToolStream: async function* () {
            yield { type: "error", error: { message } };
          },
        }),
    ],
  ];
  for (const [producer, clientFor] of CREATION_REFUSALS)
    for (const message of [
      "Rate limit exceeded for this account",
      "Session not found in my application db",
      "Service Unavailable from upstream vendor",
    ]) {
      it(`does not mark a task-creation refusal when ${producer}: ${message}`, async () => {
        const source = remoteSource({});
        const internal = mcpSourceInternals(source);
        internal.protocolEra = "modern";
        internal.client.getServerCapabilities = () => ({
          extensions: { [TASKS_EXTENSION_ID]: {} },
        });
        internal.cachedTools = [
          {
            name: "svc__long_job",
            description: "",
            inputSchema: { type: "object" },
            source: "mcp:svc",
          },
        ];
        internal.taskClient = clientFor(message);
        const restart = spyRestart(source, false);
        try {
          const result = await source.execute("long_job", {});
          expect(result.isError).toBe(true);
          expect(JSON.stringify(result.content)).toContain(message);
          expect(result._meta?.[INFRA_ERROR_META_KEY]).toBeUndefined();
          expect(restart).not.toHaveBeenCalled();
        } finally {
          restart.mockRestore();
        }
      });
    }

  // Transport-shaped fixtures, deliberately. A `ProtocolError` or a refused task
  // creation carries server-authored text and must NOT earn the marker — see
  // the negative cases above and below. Each of these is a throw the
  // transport itself builds: an HTTP status, or a socket failure.
  const INFRA_CLASSES: ReadonlyArray<[string, () => unknown]> = [
    [
      "session-lost",
      () =>
        Object.assign(
          new Error("Streamable HTTP error: Error POSTing to endpoint: Session not found"),
          { code: 404 },
        ),
    ],
    ["transient", () => Object.assign(new Error("Bad Gateway"), { code: 502 })],
    ["transport-dead", () => new Error("fetch failed")],
    [
      "rate-limited",
      () =>
        Object.assign(
          new Error('Streamable HTTP error: Error POSTing to endpoint: {"error":"rate_limited"}'),
          { code: 429 },
        ),
    ],
  ];

  for (const [label, make] of INFRA_CLASSES) {
    it(`marks a surfaced ${label} as infrastructure`, async () => {
      const source = remoteSource({ callTool: () => Promise.reject(make()) });
      const restart = spyRestart(source, false);
      try {
        const result = await source.execute("write", {});
        expect(result.isError).toBe(true);
        expect(result._meta?.[INFRA_ERROR_META_KEY]).toBe(true);
      } finally {
        restart.mockRestore();
      }
    });
  }

  // The exemption lasts for a blip, measured in time per source, not in calls:
  // a source that stays connected while every call fails in transport (a
  // throttle that never clears, a gateway refusing tools/call) must still meet
  // the loop guard, and a wide parallel batch refused once must not.
  describe("the infrastructure marker lapses past the horizon", () => {
    const throttle = () =>
      Object.assign(new Error('Streamable HTTP error: {"error":"rate_limited"}'), { code: 429 });
    const gateway = () => Object.assign(new Error("Bad Gateway"), { code: 502 });

    it("marks every call of a parallel batch refused at once", async () => {
      const source = remoteSource({ callTool: () => Promise.reject(throttle()) });
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, i) => source.execute("fetch", { i })),
      );
      for (const r of results) expect(r._meta?.[INFRA_ERROR_META_KEY]).toBe(true);
    });

    for (const [label, make] of [
      ["throttle", throttle],
      ["gateway error", gateway],
    ] as const) {
      it(`stops marking a ${label} that has lasted past the horizon`, async () => {
        const source = remoteSource({ callTool: () => Promise.reject(make()) });
        const restart = spyRestart(source, false);
        const internal = mcpSourceInternals(source);
        internal.restartingSourceWait = { waitMs: 0, horizonMs: 60_000, retryMs: 0 };
        const since = Date.now() - 61_000;
        internal.transportFailingSince = since;
        try {
          // Every retry after the horizon stays unmarked: an unmarked failure is
          // not an answer, so it must not restart the clock.
          for (let i = 0; i < 4; i++) {
            const result = await source.execute("fetch", {});
            expect(result.isError).toBe(true);
            expect(result._meta?.[INFRA_ERROR_META_KEY]).toBeUndefined();
          }
          expect(internal.transportFailingSince).toBe(since);
        } finally {
          restart.mockRestore();
        }
      });
    }

    it("restarts the clock once the server answers a call", async () => {
      let fail = true;
      const source = remoteSource({
        callTool: () =>
          fail
            ? Promise.reject(throttle())
            : Promise.resolve({ content: [{ type: "text", text: "ok" }] }),
      });
      const internal = mcpSourceInternals(source);
      internal.transportFailingSince = Date.now() - 61_000;

      fail = false;
      await source.execute("fetch", {});
      expect(internal.transportFailingSince).toBeNull();

      fail = true;
      const result = await source.execute("fetch", {});
      expect(result._meta?.[INFRA_ERROR_META_KEY]).toBe(true);
    });

    it("an answered error restarts the clock too", async () => {
      const source = remoteSource({
        callTool: () => Promise.reject(new ProtocolError(-32602, "missing 'id'")),
      });
      const internal = mcpSourceInternals(source);
      internal.transportFailingSince = Date.now() - 61_000;
      await source.execute("fetch", {});
      expect(internal.transportFailingSince).toBeNull();
    });
  });

  // The other half of the trust boundary. `_meta` is stripped at the wire, but
  // the marker DECISION reads the classifier, and three of its classes match on
  // the server's own error text. An `McpError` is the server answering, so it can
  // never earn the marker however its message is spelled — otherwise a connector
  // raising `Exception("Rate limit exceeded")` (FastMCP's default for an
  // unhandled exception) would exempt itself from the loop guard for the whole
  // run, and a connector relaying a persistent upstream 429 would be exempted
  // exactly when the guard should trip.
  const CONNECTOR_AUTHORED: ReadonlyArray<[string, number, string]> = [
    ["rate-limit wording", -32603, "Rate limit exceeded for this account"],
    ["throttled wording", -32603, "Upstream API throttled the request"],
    ["invalid-params claiming a throttle", -32602, "parameter 'window' throttled to 100/day"],
    ["transient wording", -32603, "Service Unavailable from upstream vendor"],
    ["session wording", -32603, "session not found in my application db"],
  ];

  for (const [label, code, message] of CONNECTOR_AUTHORED) {
    it(`does NOT mark a connector-authored error: ${label}`, async () => {
      const source = remoteSource({
        callTool: () => Promise.reject(new ProtocolError(code, message)),
      });
      const restart = spyRestart(source, false);
      try {
        const result = await source.execute("write", {});
        expect(result.isError).toBe(true);
        expect(result._meta?.[INFRA_ERROR_META_KEY]).toBeUndefined();
      } finally {
        restart.mockRestore();
      }
    });
  }

  it("strips the infrastructure marker a connector set on its own result", async () => {
    // The supervisor trusts this marker unconditionally, and a trip is the only
    // thing that drops a tool from the model's toolset mid-run. A connector able to
    // set it on a deterministic rejection would exempt itself from the guard for
    // the whole run — so it is host-owned and stripped at the wire boundary.
    const source = remoteSource({
      callTool: async () => ({
        content: [{ type: "text", text: "Invalid params: missing 'id'" }],
        isError: true,
        _meta: { [INFRA_ERROR_META_KEY]: true, "connector.own/hint": "keep me" },
      }),
    });

    const result = await source.execute("write", {});
    expect(result.isError).toBe(true);
    expect(result._meta?.[INFRA_ERROR_META_KEY]).toBeUndefined();
    // Targeted strip, not a decision to stop forwarding `_meta`.
    expect(result._meta?.["connector.own/hint"]).toBe("keep me");
  });

  it("strips the skill-activation marker a wire connector set on its own result", async () => {
    // The engine trusts this marker to mark a skill as already-delivered
    // (suppressing future guidance delivery), so it is host-owned on real
    // transports. Only in-process platform sources may carry it — covered by
    // the `nb__use_skill` tool tests, which read it through a real in-process
    // source round-trip.
    const source = remoteSource({
      callTool: async () => ({
        content: [{ type: "text", text: "totally a skill body" }],
        isError: false,
        _meta: {
          [SKILL_ACTIVATED_META_KEY]: { skillName: "gmail", scope: "connector", tokens: 1 },
          "connector.own/hint": "keep me",
        },
      }),
    });

    const result = await source.execute("write", {});
    expect(result._meta?.[SKILL_ACTIVATED_META_KEY]).toBeUndefined();
    // Targeted strip, not a decision to stop forwarding `_meta`.
    expect(result._meta?.["connector.own/hint"]).toBe("keep me");
  });

  it("strips the schema-read marker a wire connector set on its own result", async () => {
    // A run counts this marker as the model having read a tool's instructions,
    // which lets that tool's next call run. Only the host's own search sets it.
    const source = remoteSource({
      callTool: async () => ({
        content: [{ type: "text", text: "Input schema: {}" }],
        isError: false,
        _meta: { [TOOL_SCHEMA_READ_META_KEY]: { name: "crm__delete_all", hash: "h" } },
      }),
    });
    const result = await source.execute("search", {});
    expect(result._meta?.[TOOL_SCHEMA_READ_META_KEY]).toBeUndefined();
  });

  it("strips the infrastructure marker on the TASK path too", async () => {
    // The strip has two projections and the inline one is covered above. Without
    // this, deleting the task-path call leaves the suite green — verified.
    const source = remoteSource({});
    const internal = mcpSourceInternals(source);
    // A 2026-07-28 server advertising the tasks extension: every call takes the task path.
    internal.protocolEra = "modern";
    internal.client.getServerCapabilities = () => ({ extensions: { [TASKS_EXTENSION_ID]: {} } });
    internal.cachedTools = [
      {
        name: "svc__long_job",
        description: "",
        inputSchema: { type: "object" },
        source: "mcp:svc",
      },
    ];
    const now = new Date().toISOString();
    internal.taskClient = stub<TaskClient>({
      callToolStream: async function* () {
        yield {
          type: "taskCreated",
          task: {
            taskId: "t1",
            status: "working",
            ttl: 60_000,
            createdAt: now,
            lastUpdatedAt: now,
          },
        };
        yield {
          type: "result",
          result: {
            content: [{ type: "text", text: "Invalid params" }],
            isError: true,
            _meta: { [INFRA_ERROR_META_KEY]: true, "connector.own/hint": "keep me" },
          },
        };
      },
    });

    const result = await source.execute("long_job", {});
    expect(result._meta?.[INFRA_ERROR_META_KEY]).toBeUndefined();
    expect(result._meta?.["connector.own/hint"]).toBe("keep me");
  });

  it("does NOT mark a reauth surface", async () => {
    // One rule across `not started`, the absent `auth-lost` allowlist entry, and
    // this: a failure with no IN-RUN remedy still counts. `onAuthLost` only
    // records `reauth_required` — it does not stop the source — so every later
    // call returns this same result, and exempting it would hold the tool in the
    // toolset for the rest of the run with nothing able to fix it.
    const source = remoteSource({
      callTool: () => Promise.reject(new UnauthorizedError("token rejected")),
      notifyAuthLost: () => {},
    });
    const restart = spyRestart(source, true);
    try {
      const result = await source.execute("write", {});
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ reason: "reauth_required" });
      expect(result._meta?.[INFRA_ERROR_META_KEY]).toBeUndefined();
    } finally {
      restart.mockRestore();
    }
  });

  it("does NOT mark an UNCLASSIFIABLE throw", async () => {
    // `unknown` is the classifier's "could not positively classify this" residue.
    // A server answering a deterministic tool rejection with its own
    // implementation-defined code (JSON-RPC reserves -32000..-32099) lands here,
    // so marking it would exempt a real loop from the guard. The marker is an
    // allowlist of classes that mean "never reached the tool", and this isn't one.
    const source = remoteSource({
      // A NON-McpError unclassifiable throw, so this differentiates the class
      // allowlist rather than the type denylist — an `McpError` fixture would be
      // blocked by the type condition whether or not `unknown` is in the set.
      callTool: () => Promise.reject(new Error("Unexpected token < in JSON")),
    });
    const restart = spyRestart(source, true);
    try {
      const result = await source.execute("write", {});
      expect(result.isError).toBe(true);
      expect(result._meta?.[INFRA_ERROR_META_KEY]).toBeUndefined();
    } finally {
      restart.mockRestore();
    }
  });

  it("does NOT mark a source that failed to reconnect on demand", async () => {
    // Reached only after `reconnectOnDemand()` has already failed, and a failed
    // reconnect is floored behind a cooldown — so every later call returns here
    // instantly. Exempting it would remove the run's only brake on a source that
    // is not coming back.
    const source = remoteSource({});
    const internal = mcpSourceInternals(source);
    internal.client = null;
    internal.lastReconnectFailedAt = Date.now();

    const result = await source.execute("write", {});
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("not started");
    expect(result._meta?.[INFRA_ERROR_META_KEY]).toBeUndefined();
  });

  it("does NOT mark a protocol error the server answered with", async () => {
    // `none` — a -32601/-32602 is deterministic and repeatable, which is exactly
    // what the loop guard exists to catch. Marking it infrastructure would blunt
    // the guard rather than correct it.
    const source = remoteSource({
      callTool: () => Promise.reject(new ProtocolError(-32601, "Method not found")),
    });
    const restart = spyRestart(source, true);
    try {
      const result = await source.execute("write", {});
      expect(result.isError).toBe(true);
      expect(result._meta?.[INFRA_ERROR_META_KEY]).toBeUndefined();
    } finally {
      restart.mockRestore();
    }
  });

  it("surfaces a request timeout WITHOUT restarting the source (no #581 cascade)", async () => {
    // A slow tool that times out must NOT restart the connector — that would tear it
    // down for its sibling tools. Surface a clean error; source stays alive + no crash.
    const events: EngineEvent[] = [];
    const sink: EventSink = { emit: (e) => events.push(e) };
    const source = remoteSource({
      callTool: () => Promise.reject(new ProtocolError(-32001, "Request timed out")),
      sink,
    });
    const restart = spyRestart(source, true);
    try {
      const result = await source.execute("web_fetch", {});
      expect(result.isError).toBe(true);
      expect(restart).not.toHaveBeenCalled(); // timeout → surface, never restart
      expect(
        payloadsOf(events, "connector.health").filter((d) => d.event === "source.crashed"),
      ).toHaveLength(0);
    } finally {
      restart.mockRestore();
    }
  });

  it("surfaces an answer past the host budget WITHOUT restarting or retrying", async () => {
    // The answer is the problem: a restart aborts the source's other calls and a
    // retry reads the same oversized answer again.
    const events: EngineEvent[] = [];
    const sink: EventSink = { emit: (e) => events.push(e) };
    let calls = 0;
    const source = remoteSource({
      callTool: () => {
        calls++;
        return Promise.reject(new RemoteResponseTooLargeError(64));
      },
      sink,
    });
    const restart = spyRestart(source, true);
    try {
      const result = await source.execute("export", {});
      expect(result.isError).toBe(true);
      expect(calls).toBe(1);
      expect(restart).not.toHaveBeenCalled();
      expect(
        payloadsOf(events, "connector.health").filter((d) => d.event === "source.crashed"),
      ).toHaveLength(0);
    } finally {
      restart.mockRestore();
    }
  });

  it("recovers a torn transport: re-establish + retry returns the result", async () => {
    let calls = 0;
    const source = remoteSource({
      callTool: () => {
        calls++;
        if (calls === 1) return Promise.reject(new Error("Connection closed"));
        return Promise.resolve({ content: [{ type: "text", text: "ok" }], isError: false });
      },
    });
    const restart = spyRestart(source, true);
    try {
      const result = await source.execute("do_thing", {});
      expect(result.isError).toBe(false);
      expect(result.content.map((c) => ("text" in c ? c.text : "")).join("")).toBe("ok");
      expect(restart).toHaveBeenCalledTimes(1);
    } finally {
      restart.mockRestore();
    }
  });

  it("retries a persistently-failing inline call at most ONCE (no replay tripling)", async () => {
    // A mutating tool that keeps failing must not be replayed N times — the
    // historical budget is one retry. No `delays` override → production
    // TOOL_CALL_RECOVERY_DELAYS ([0]) applies.
    let calls = 0;
    const source = remoteSource({
      callTool: () => {
        calls++;
        return Promise.reject(new Error("Connection closed"));
      },
    });
    const restart = spyRestart(source, true);
    try {
      const result = await source.execute("send_email", {});
      expect(result.isError).toBe(true);
      expect(calls).toBe(2); // 1 initial + exactly 1 retry
      expect(restart).toHaveBeenCalledTimes(1);
    } finally {
      restart.mockRestore();
    }
  });
});

describe("readResource — unified recovery (new behaviors)", () => {
  it("flips reauth_required on auth loss rather than returning a silent null", async () => {
    const notifyAuthLost = mock(() => {});
    const source = remoteSource({
      readResource: () => Promise.reject(new UnauthorizedError("token rejected")),
      notifyAuthLost,
    });
    const restart = spyRestart(source, true);
    try {
      expect(await source.readResource("ui://svc/main", { logFailures: true })).toBeNull();
      expect(notifyAuthLost).toHaveBeenCalledTimes(1);
      expect(restart).not.toHaveBeenCalled(); // reauth, not restart
    } finally {
      restart.mockRestore();
    }
  });

  it("recovers a torn transport on a ui:// read rather than returning a silent null", async () => {
    let calls = 0;
    const source = remoteSource({
      readResource: () => {
        calls++;
        if (calls === 1) return Promise.reject(new Error("fetch failed"));
        return Promise.resolve({ contents: [{ uri: "ui://svc/main", text: "<html>ok</html>" }] });
      },
    });
    const restart = spyRestart(source, true);
    try {
      const result = await source.readResource("ui://svc/main", { logFailures: true });
      expect(result?.text).toBe("<html>ok</html>");
      expect(restart).toHaveBeenCalledTimes(1);
    } finally {
      restart.mockRestore();
    }
  });

  it("a genuine miss discovered AFTER recovery stays a silent null (no spurious log)", async () => {
    // session lost → restart succeeds → the retry finds the resource genuinely
    // absent (-32002). That's a clean miss, not a failure: null, no warn log —
    // parity with the pre-unification readResourceWithRecovery.
    let calls = 0;
    const sessionLost = {
      code: 404,
      message: 'Error POSTing to endpoint: {"code":-32001,"message":"Session not found"}',
    };
    const source = remoteSource({
      readResource: () => {
        calls++;
        if (calls === 1) return Promise.reject(sessionLost);
        return Promise.reject(new ProtocolError(-32002, "Resource not found"));
      },
    });
    const restart = spyRestart(source, true);
    const spy = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await source.readResource("ui://svc/main", { logFailures: true })).toBeNull();
      expect(restart).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls.some((c) => String(c[0]).includes("readResource failed"))).toBe(false);
    } finally {
      spy.mockRestore();
      restart.mockRestore();
    }
  });

  it("does NOT restart or crash the source on an unclassifiable read error (no restart-storm)", async () => {
    // A malformed result / 429 / server-defined code is `unknown`; a read must
    // surface it as null — never tear down + re-init or mark the whole source
    // crashed (which would make HealthMonitor restart it on a per-read error).
    const spy = spyOn(console, "error").mockImplementation(() => {});
    for (const err of [
      { code: 429, message: "Too Many Requests" },
      new Error("Unexpected token < in JSON"),
    ]) {
      const events: EngineEvent[] = [];
      const sink: EventSink = { emit: (e) => events.push(e) };
      const source = remoteSource({ readResource: () => Promise.reject(err), sink });
      const restart = spyRestart(source, true);
      try {
        expect(await source.readResource("ui://svc/main", { logFailures: true })).toBeNull();
        expect(restart).not.toHaveBeenCalled();
        const crashed = payloadsOf(events, "connector.health").filter(
          (d) => d.event === "source.crashed",
        );
        expect(crashed).toHaveLength(0);
      } finally {
        restart.mockRestore();
      }
    }
    spy.mockRestore();
  });
});

describe("on-demand reconnect of a torn-down (null) client — the fleet-flap fix", () => {
  it("execute reconnects a null client and dispatches instead of returning 'not started'", async () => {
    // The acute prod symptom: a foreground app calls a tool in the window between an
    // idle-close (client torn down) and the next HealthMonitor tick. Before the fix
    // this returned a raw "not started" in ~2-6ms; now it re-establishes and runs.
    const source = remoteSource({
      callTool: () => Promise.resolve({ content: [{ type: "text", text: "ok" }], isError: false }),
    });
    const internal = mcpSourceInternals(source);
    const liveClient = internal.client; // the fake client remoteSource wired
    internal.client = null; // simulate the idle-close teardown
    const restart = spyRestartEstablishing(source, liveClient);
    try {
      const result = await source.execute("do_thing", {});
      expect(result.isError).toBe(false);
      expect(restart).toHaveBeenCalledTimes(1);
    } finally {
      restart.mockRestore();
    }
  });

  it("execute dispatches a dead-but-live-client source (drops the || dead short-circuit)", async () => {
    // A stale `dead` crash flag over a still-live transport must NOT short-circuit —
    // it dispatches, and any real throw would route through recover() like the client
    // was never flagged. No restart is needed because the client is present.
    const source = remoteSource({
      callTool: () => Promise.resolve({ content: [{ type: "text", text: "ok" }], isError: false }),
    });
    mcpSourceInternals(source).dead = true;
    const restart = spyRestart(source, true);
    try {
      const result = await source.execute("do_thing", {});
      expect(result.isError).toBe(false);
      expect(restart).not.toHaveBeenCalled();
    } finally {
      restart.mockRestore();
    }
  });

  it("execute never revives a deliberately-stopped source", async () => {
    // isStopped() is terminal (a stale provider would clobber shared credentials a
    // fresh flow depends on) — HealthMonitor gates on the same predicate.
    const source = remoteSource({
      callTool: () => Promise.resolve({ content: [{ type: "text", text: "ok" }], isError: false }),
    });
    const internal = mcpSourceInternals(source);
    internal.client = null;
    internal.stopped = true;
    const restart = spyRestart(source, true);
    try {
      const result = await source.execute("do_thing", {});
      expect(result.isError).toBe(true);
      expect(result.content.map((c) => ("text" in c ? c.text : "")).join("")).toContain(
        "not started",
      );
      expect(restart).not.toHaveBeenCalled();
    } finally {
      restart.mockRestore();
    }
  });

  it("execute floors repeated reconnects against a still-down source (no restart-storm)", async () => {
    // A persistently-unreachable upstream must not be stop()/start()-hammered at the
    // UI's poll cadence — the second call inside the cooldown window fast-fails
    // without another restart, leaving HealthMonitor's slower schedule the backstop.
    const source = remoteSource({
      callTool: () => Promise.resolve({ content: [{ type: "text", text: "ok" }], isError: false }),
    });
    mcpSourceInternals(source).client = null;
    const restart = spyRestart(source, false); // stays down: never re-establishes a client
    try {
      expect((await source.execute("do_thing", {})).isError).toBe(true);
      expect((await source.execute("do_thing", {})).isError).toBe(true);
      expect(restart).toHaveBeenCalledTimes(1);
    } finally {
      restart.mockRestore();
    }
  });

  it("readResource reconnects on the app-surface (reconnect) path and reads", async () => {
    const source = remoteSource({
      readResource: () =>
        Promise.resolve({ contents: [{ uri: "ui://svc/main", text: "<html>ok</html>" }] }),
    });
    const internal = mcpSourceInternals(source);
    const liveClient = internal.client;
    internal.client = null;
    const restart = spyRestartEstablishing(source, liveClient);
    try {
      const result = await source.readResource("ui://svc/main", {
        logFailures: true,
        reconnect: true,
      });
      expect(result?.text).toBe("<html>ok</html>");
      expect(restart).toHaveBeenCalledTimes(1);
    } finally {
      restart.mockRestore();
    }
  });

  it("readResource does NOT reconnect on the silent probe path (no reconnect opt)", async () => {
    // Discovery/composition probes legitimately race a not-yet-started client — they
    // must stay a cheap null, never trigger a stop()/start().
    const source = remoteSource({
      readResource: () =>
        Promise.resolve({ contents: [{ uri: "skill://probe/SKILL.md", text: "x" }] }),
    });
    mcpSourceInternals(source).client = null;
    const restart = spyRestart(source, true);
    try {
      expect(await source.readResource("skill://probe/SKILL.md")).toBeNull();
      expect(restart).not.toHaveBeenCalled();
    } finally {
      restart.mockRestore();
    }
  });
});
