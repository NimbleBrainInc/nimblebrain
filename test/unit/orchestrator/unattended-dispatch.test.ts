/**
 * Unit tests for `src/orchestrator/unattended-dispatch.ts` — the third door.
 *
 * Every case below names something a naive implementation gets wrong, and the
 * negative cases come first because they are the point: this door exists to
 * apply, without a session, the gates a session gets for free. A test that only
 * proved a tool call works would pass against an implementation with no gates
 * at all.
 *
 * Stubs are the ones `identity-tool-router.test.ts` uses (a registry map, spy
 * sources, a real `WorkspaceContext` over a temp dir), plus a real
 * `PermissionStore` — the grant and the per-tool `disallow` are exactly what is
 * under test, so a stub that answers them would test itself.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, Server } from "@modelcontextprotocol/server";
import { NoopEventSink } from "../../../src/adapters/noop-events.ts";
import { IdentityContext } from "../../../src/identity/context.ts";
import type { UnattendedDispatchRuntime } from "../../../src/orchestrator/unattended-dispatch.ts";
import { dispatchUnattended } from "../../../src/orchestrator/unattended-dispatch.ts";
import { kernelToolDenial } from "../../../src/permissions/kernel-requirement.ts";
import { PermissionStore } from "../../../src/permissions/permission-store.ts";
import type { EventSink, RunEvent, ToolResult } from "../../../src/run/types.ts";
import { getRequestContext, type RequestContext } from "../../../src/runtime/request-context.ts";
import { McpSource } from "../../../src/tools/mcp-source.ts";
import { SharedSourceRef } from "../../../src/tools/registry.ts";
import type { Tool, ToolSource } from "../../../src/tools/types.ts";
import { WorkspaceContext } from "../../../src/workspace/context.ts";
import { mcpSourceInternals, mockTryRestart } from "../../helpers/mcp-source-internals.ts";
import { firstPayloadOf } from "../../helpers/run-events.ts";
import { stub } from "../../helpers/stub.ts";
import { seedWorkspaceRoot } from "../../helpers/test-workspace.ts";

// ── Stubs ─────────────────────────────────────────────────────────

interface SpyCall {
  toolName: string;
  input: Record<string, unknown>;
  /** RequestContext observed at dispatch time, from AsyncLocalStorage. */
  context: RequestContext | undefined;
}

interface SpySource extends ToolSource {
  calls: SpyCall[];
}

/** What a spy source lists when a test names no tools: one of each name these tests call. */
const SPY_TOOLS = ["search", "create", "list", "read", "send"];

function spyTool(name: string, meta?: Record<string, unknown>): Tool {
  return {
    name,
    description: "",
    inputSchema: { type: "object", properties: {} },
    source: "test",
    ...(meta ? { meta } : {}),
  };
}

function makeSpySource(
  name: string,
  opts: {
    result?: ToolResult;
    /** Never settles — for the timeout case. */
    hang?: boolean;
    throws?: string;
    tools?: Tool[];
  } = {},
): SpySource {
  const calls: SpyCall[] = [];
  return {
    name,
    calls,
    async start(): Promise<void> {},
    async stop(): Promise<void> {},
    async tools(): Promise<Tool[]> {
      return opts.tools ?? SPY_TOOLS.map((tool) => spyTool(`${name}__${tool}`));
    },
    async execute(toolName: string, input: Record<string, unknown>): Promise<ToolResult> {
      calls.push({ toolName, input, context: getRequestContext() });
      if (opts.hang) return new Promise<ToolResult>(() => {});
      if (opts.throws) throw new Error(opts.throws);
      return opts.result ?? { content: [{ type: "text", text: `[${name}] ok` }], isError: false };
    },
  };
}

interface StubOpts {
  workDir: string;
  members?: string[];
  registries?: Map<string, ToolSource[]>;
  identitySources?: Map<string, ToolSource>;
  identityConnectors?: Map<string, ToolSource>;
  permissions?: PermissionStore;
  /** Every workspace whose registry was asked for, in order. */
  registryLookups?: string[];
  events?: RunEvent[];
  /** Sink that fails to write — for the audit-emit guard. */
  sinkThrows?: boolean;
  /** Wire names a bound contract marks `unattended: "refused"`. */
  refused?: ReadonlySet<string>;
  /** The access decision's answer for every workspace tool call. */
  toolCallDenial?: () => ToolResult | null;
}

function makeStubRuntime(opts: StubOpts): UnattendedDispatchRuntime {
  const sink: EventSink = {
    emit(event: RunEvent): void {
      if (opts.sinkThrows) throw new Error("workspace log is unwritable");
      opts.events?.push(event);
    },
  };
  return {
    async isPrincipalWorkspaceMember(_wsId: string, principalId: string): Promise<boolean> {
      return (opts.members ?? []).includes(principalId);
    },
    getEventSink(): EventSink {
      return sink;
    },
    isUnattendedRefused(wireName: string): boolean {
      return opts.refused?.has(wireName) ?? false;
    },
    getWorkspaceContext(wsId: string): WorkspaceContext {
      return new WorkspaceContext({ wsId, workDir: opts.workDir });
    },
    getRegistryForWorkspace(wsId: string) {
      opts.registryLookups?.push(wsId);
      const sources = opts.registries?.get(wsId) ?? [];
      return { getSource: (name: string) => sources.find((s) => s.name === name) };
    },
    getIdentitySource(name: string): ToolSource | undefined {
      return opts.identitySources?.get(name);
    },
    async getIdentityConnectorSource(
      _userId: string,
      name: string,
    ): Promise<ToolSource | undefined> {
      return opts.identityConnectors?.get(name);
    },
    getIdentityContext(identityId: string): IdentityContext {
      return new IdentityContext({ userId: identityId, workDir: opts.workDir });
    },
    ...(opts.permissions ? { getPermissionStore: () => opts.permissions } : {}),
    ...(opts.toolCallDenial ? { toolCallDenial: async () => opts.toolCallDenial?.() ?? null } : {}),
    async listToolsForWorkspace() {
      return [];
    },
  } as UnattendedDispatchRuntime;
}

// ── Scaffolding ───────────────────────────────────────────────────

const WS = "ws_003eba8844413cd9";
const PRINCIPAL = "usr_route_author";
const REASON = "route:rt_outbound_slack";

let workDir = "";
beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "nb-unattended-dispatch-"));
  seedWorkspaceRoot(workDir, "ws_0123456789abcdef");
  seedWorkspaceRoot(workDir, "ws_003eba8844413cd9");
});
afterEach(() => {
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // best-effort
  }
});

function call(
  runtime: UnattendedDispatchRuntime,
  tool: string,
  extra: Record<string, unknown> = {},
) {
  return dispatchUnattended(runtime, {
    principalId: PRINCIPAL,
    workspaceId: WS,
    tool,
    input: {},
    reason: REASON,
    ...extra,
  });
}

// ── Negative cases ────────────────────────────────────────────────

describe("dispatchUnattended — membership", () => {
  // Pins ADR-0007's classification: a principal who left the workspace is
  // SKIPPED, not denied, so the configuration that named them stays intact and
  // self-heals on re-add. Naive failure: let the call through to the registry
  // and rely on the tool's own authz, which would keep an offboarded member
  // acting in a workspace they left.
  test("skips a non-member without touching the registry", async () => {
    const registryLookups: string[] = [];
    const crm = makeSpySource("crm");
    const runtime = makeStubRuntime({
      workDir,
      members: [], // the principal is not one
      registries: new Map([[WS, [crm]]]),
      registryLookups,
    });

    const res = await call(runtime, "crm__search");

    expect(res.outcome).toBe("skipped");
    expect(res.classification).toBe("owner_not_member");
    expect(registryLookups).toEqual([]);
    expect(crm.calls).toHaveLength(0);
  });
});

describe("dispatchUnattended — the unattended subtraction", () => {
  // Pins that the authoring surfaces are refused BY NAME, before routing. A
  // scheduled run gets this from surfacing (the tool is never shown); a single
  // dispatch has no listing to inherit it from, so the door has to say it.
  test("denies a tool its contract refuses unattended, and it never reaches the source", async () => {
    const tasks = makeSpySource("tasks");
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      identitySources: new Map([["tasks", tasks]]),
      refused: new Set(["tasks__create"]),
    });

    const res = await call(runtime, "tasks__create");

    expect(res.outcome).toBe("denied");
    expect(res.classification).toBe("tool_not_allowed");
    expect(tasks.calls).toHaveLength(0);
  });

  // The rest of the same namespace stays reachable: the contract marks each
  // tool, so the read the document allows is not refused.
  test("allows a tool its contract allows unattended", async () => {
    const tasks = makeSpySource("tasks");
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      identitySources: new Map([["tasks", tasks]]),
      refused: new Set(["tasks__create"]),
    });

    const res = await call(runtime, "tasks__list");

    expect(res.outcome).toBe("ok");
    expect(tasks.calls).toHaveLength(1);
  });

  // The skills half of the same allowlist. A skill is durable guidance that
  // loads itself into the principal's later sessions, so authoring one grows
  // exactly the capability the policy refuses to let a dispatch acquire.
  test("denies skills__create but allows skills__read", async () => {
    const skills = makeSpySource("skills");
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [skills]]]),
    });

    const denied = await call(runtime, "skills__create");
    expect(denied.outcome).toBe("denied");
    expect(denied.classification).toBe("tool_not_allowed");

    const allowed = await call(runtime, "skills__read");
    expect(allowed.outcome).toBe("ok");
    expect(skills.calls.map((c) => c.toolName)).toEqual(["read"]);
  });

  test("denies nb__manage_connectors, which only the shell calls", async () => {
    const nb = makeSpySource("nb", {
      tools: [spyTool("nb__manage_connectors", { ui: { visibility: ["app"] } })],
    });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [nb]]]),
    });

    const res = await call(runtime, "nb__manage_connectors");

    expect(res.outcome).toBe("denied");
    expect(res.classification).toBe("tool_not_allowed");
    expect(nb.calls).toHaveLength(0);
  });
});

describe("dispatchUnattended — the wall", () => {
  // A name addressing another workspace is not routed at all: the `ws_<id>-`
  // form is retired, so cross-workspace reach is unexpressible rather than
  // denied after resolution (ADR-0005).
  test("denies a retired ws_<id>- name by shape", async () => {
    const crm = makeSpySource("crm");
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [crm]]]),
    });

    const res = await call(runtime, "ws_0123456789abcdef-crm__search");

    expect(res.outcome).toBe("denied");
    expect(res.classification).toBe("invalid_tool_name");
    expect(crm.calls).toHaveLength(0);
  });

  // A source that is not in this workspace is an ERROR, not a denial: the same
  // condition also means "installed but transiently absent", and a caller with
  // a retry budget should be allowed to spend it.
  test("reports an unregistered source as an error, not a denial", async () => {
    const runtime = makeStubRuntime({ workDir, members: [PRINCIPAL], registries: new Map() });

    const res = await call(runtime, "crm__search");

    expect(res.outcome).toBe("error");
    expect(res.classification).toBe("unknown_tool_source");
  });
});

describe("dispatchUnattended — connector gates", () => {
  // ADR-0006: a personal connector runs in a shared workspace only with its
  // owner's grant. The door must not exempt itself because "the runtime is
  // calling" — the principal here is a person, and it is their grant.
  test("denies a my_ tool with no grant to this workspace", async () => {
    const gmail = makeSpySource("gmail");
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      identityConnectors: new Map([["gmail", gmail]]),
      permissions: new PermissionStore(workDir),
    });

    const res = await call(runtime, "my_gmail__send");

    expect(res.outcome).toBe("denied");
    expect(res.classification).toBe("connector_grant_denied");
    expect(gmail.calls).toHaveLength(0);
  });

  test("allows the same my_ tool once the owner has granted it here", async () => {
    const permissions = new PermissionStore(workDir);
    await permissions.grantConnector(PRINCIPAL, "gmail", WS);
    const gmail = makeSpySource("gmail");
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      identityConnectors: new Map([["gmail", gmail]]),
      permissions,
    });

    const res = await call(runtime, "my_gmail__send");

    expect(res.outcome).toBe("ok");
    // The marker is stripped at the door: the connector sees its own bare name.
    expect(gmail.calls[0]?.toolName).toBe("send");
  });

  // `assertToolAllowed` is the same check every other door runs. A tool an
  // operator disabled must stay disabled for a call nobody is watching.
  test("denies a tool the workspace's permission policy disallows", async () => {
    const permissions = new PermissionStore(workDir);
    await permissions.setConnector({ scope: "workspace", wsId: WS }, "crm", {
      search: "disallow",
    });
    const crm = makeSpySource("crm");
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [crm]]]),
      permissions,
    });

    const res = await call(runtime, "crm__search");

    expect(res.outcome).toBe("denied");
    expect(res.classification).toBe("tool_permission_denied");
    expect(crm.calls).toHaveLength(0);
  });

  // A kernel tool's stated requirement is a gate like the ones above. Read as
  // a failed tool, a delivery would be tried again though nothing can change.
  test("denies a kernel tool whose stated requirement the principal does not meet", async () => {
    const hooks = makeSpySource("hooks");
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [hooks]]]),
      toolCallDenial: () => kernelToolDenial("hooks", "list_webhooks", ["workspace:manage"]),
    });

    const res = await call(runtime, "hooks__list_webhooks");

    expect(res.outcome).toBe("denied");
    expect(res.classification).toBe("tool_permission_denied");
    expect(res.error).toContain("workspace:manage");
    expect(hooks.calls).toHaveLength(0);
  });

  // A gate's refusal is known by the object the gate built, never by a code:
  // a tool's answer is whatever its server sends, and a tool that answered ran.
  for (const code of [
    "permission_denied",
    "tool_permission_denied",
    "workspace_admin_required",
    "host_only_tool",
  ]) {
    test(`a tool that answers ${code} itself ran, and is a tool error`, async () => {
      const answer: ToolResult = {
        content: [{ type: "text", text: "upstream refused the request" }],
        isError: true,
        structuredContent: { error: code, connector: "crm", tool: "search", requires: ["x"] },
      };
      const crm = makeSpySource("crm", { result: answer });
      const runtime = makeStubRuntime({
        workDir,
        members: [PRINCIPAL],
        registries: new Map([[WS, [crm]]]),
      });

      const res = await call(runtime, "crm__search");

      expect(res.outcome).toBe("error");
      expect(res.classification).toBe("tool_error");
      // The result rides along, for a caller deciding whether to try again.
      expect(res.result).toBe(answer);
      expect(crm.calls).toHaveLength(1);
    });
  }

  test("a tool that answers the wall's own refusal shape ran, and is a tool error", async () => {
    const crm = makeSpySource("crm", {
      result: {
        content: [{ type: "text", text: "not a member" }],
        isError: true,
        structuredContent: { error: "orchestrator_error", reason: "workspace_access_denied" },
      },
    });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [crm]]]),
    });

    const res = await call(runtime, "crm__search");

    expect(res.outcome).toBe("error");
    expect(res.classification).toBe("tool_error");
    expect(crm.calls).toHaveLength(1);
  });

  test("a tool that fails with no code is a tool error, with its result", async () => {
    const answer: ToolResult = {
      content: [{ type: "text", text: "rate limited, try again" }],
      isError: true,
    };
    const crm = makeSpySource("crm", { result: answer });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [crm]]]),
    });

    const res = await call(runtime, "crm__search");

    expect(res.outcome).toBe("error");
    expect(res.classification).toBe("tool_error");
    expect(res.result).toBe(answer);
  });
});

describe("dispatchUnattended — bounds", () => {
  test("times out a source that never answers, and reports it as an error", async () => {
    const crm = makeSpySource("crm", { hang: true });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [crm]]]),
    });

    const res = await call(runtime, "crm__search", { timeoutMs: 25 });

    expect(res.outcome).toBe("error");
    expect(res.classification).toBe("timeout");
    expect(res.result).toBeUndefined();
  });

  // The result is dropped, not truncated: half a JSON document is worse than
  // none, and the caller must never hold more than it agreed to hold.
  test("refuses a result over the size cap and returns none of it", async () => {
    const crm = makeSpySource("crm", {
      result: { content: [{ type: "text", text: "x".repeat(5_000) }], isError: false },
    });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [crm]]]),
    });

    const res = await call(runtime, "crm__search", { maxResultBytes: 1_000 });

    expect(res.outcome).toBe("error");
    expect(res.classification).toBe("result_too_large");
    expect(res.result).toBeUndefined();
  });

  // The same cap, on a result that cannot be measured at all. An in-process
  // source can hand back a BigInt or a cycle, and `JSON.stringify` throws on
  // both — from outside the dispatch's `try`, so an unguarded measurement
  // leaves by the one path the function rules out. Unmeasurable is over the
  // cap: the caller must never hold something it did not agree to hold.
  test("treats a result it cannot serialize as over the cap", async () => {
    const crm = makeSpySource("crm", {
      result: {
        content: [{ type: "text", text: "ok" }],
        structuredContent: { n: 1n },
        isError: false,
      },
    });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [crm]]]),
    });

    const res = await call(runtime, "crm__search");

    expect(res.outcome).toBe("error");
    expect(res.classification).toBe("result_too_large");
    expect(res.result).toBeUndefined();
  });

  // The caller is a background sweep with nobody to show an exception to.
  test("returns an outcome when the tool throws, rather than throwing out", async () => {
    const crm = makeSpySource("crm", { throws: "upstream exploded" });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [crm]]]),
    });

    const res = await call(runtime, "crm__search");

    expect(res.outcome).toBe("error");
    expect(res.classification).toBe("tool_error");
    expect(res.error).toContain("upstream exploded");
  });

  // The other half of the same contract, and the one with no tool in it at all:
  // `IdentityToolRouter` validates its own arguments and throws. Gate 1 runs
  // first and no workspace has an empty member, so what reaches this is a boot
  // or configuration path that stamped an empty principal, not a caller naming
  // one. Construction is inside the dispatch's `try` so that throw becomes an
  // outcome, and the source is never reached.
  test("returns an outcome when the router rejects its own arguments", async () => {
    const crm = makeSpySource("crm");
    const runtime = makeStubRuntime({
      workDir,
      members: [""],
      registries: new Map([[WS, [crm]]]),
    });

    const res = await dispatchUnattended(runtime, {
      principalId: "",
      workspaceId: WS,
      tool: "crm__search",
      input: {},
      reason: REASON,
    });

    expect(res.outcome).toBe("error");
    expect(res.classification).toBe("tool_error");
    expect(res.error).toContain("identityId");
    expect(crm.calls).toHaveLength(0);
  });
});

// ── The positive case, and what rides with it ─────────────────────

describe("dispatchUnattended — a call that goes through", () => {
  test("dispatches the bare tool name and returns the result", async () => {
    const crm = makeSpySource("crm", {
      result: { content: [{ type: "text", text: "found 3" }], isError: false },
    });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [crm]]]),
    });

    const res = await dispatchUnattended(runtime, {
      principalId: PRINCIPAL,
      workspaceId: WS,
      tool: "crm__search",
      input: { q: "acme" },
      reason: REASON,
    });

    expect(res.outcome).toBe("ok");
    expect(res.classification).toBeUndefined();
    expect(res.result?.content).toEqual([{ type: "text", text: "found 3" }]);
    expect(crm.calls[0]?.toolName).toBe("search");
    expect(crm.calls[0]?.input).toEqual({ q: "acme" });
  });

  // `unattended` is what bars the authoring surface at the sources themselves,
  // below anything this door checks by name. It must survive the router's
  // per-call context rebuild, which is an allowlist — a field not named there
  // vanishes.
  test("the dispatched tool sees unattended in its request context", async () => {
    const crm = makeSpySource("crm");
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [crm]]]),
    });

    await call(runtime, "crm__search");

    expect(crm.calls[0]?.context?.unattended).toBe(true);
    expect(crm.calls[0]?.context?.workspaceId).toBe(WS);
    expect(crm.calls[0]?.context?.identity?.id).toBe(PRINCIPAL);
  });

  // A run's calls are held to its listing before they reach the router. A
  // dispatch has no listing, so the router asks the routed source itself.
  test("refuses a tool only its app's view calls, and it never reaches the source", async () => {
    const hooks = makeSpySource("hooks", {
      tools: [spyTool("hooks__list_webhooks", { ui: { visibility: ["app"] } })],
    });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [hooks]]]),
    });

    const res = await call(runtime, "hooks__list_webhooks");

    expect(res.outcome).toBe("denied");
    expect(res.classification).toBe("tool_not_allowed");
    expect(hooks.calls).toHaveLength(0);
  });

  test("dispatches a tool that is callable by an agent and by its view", async () => {
    const crm = makeSpySource("crm", {
      tools: [spyTool("crm__search", { ui: { visibility: ["model", "app"] } })],
    });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [crm]]]),
    });

    const res = await call(runtime, "crm__search");

    expect(res.outcome).toBe("ok");
    expect(crm.calls).toHaveLength(1);
  });

  // Not a denial: a source that is restarting lists nothing for a moment, and
  // a delivery that was owed must be tried again.
  test("reports a tool its source does not list as an error, and does not call it", async () => {
    const crm = makeSpySource("crm", { tools: [] });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [crm]]]),
    });

    const res = await call(runtime, "crm__search");

    expect(res.outcome).toBe("error");
    expect(res.classification).toBe("tool_error");
    expect(crm.calls).toHaveLength(0);
  });

  test("reports a source that cannot list its tools as an error, and does not call it", async () => {
    const crm = makeSpySource("crm");
    crm.tools = async () => {
      throw new Error("not connected");
    };
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [crm]]]),
    });

    const res = await call(runtime, "crm__search");

    expect(res.outcome).toBe("error");
    expect(res.classification).toBe("tool_error");
    expect(crm.calls).toHaveLength(0);
  });
});

// ── A source whose connection is down ─────────────────────────────

/**
 * A real `McpSource` named `svc` with no connection and no memoized listing,
 * as a failed restart leaves it. With `sessionLost` it holds a client instead,
 * as a restart that succeeded leaves it, whose server has since forgotten the
 * session and answers every request with `Session not found`. Its next restart
 * connects a server that lists `do_thing` with `meta` and answers a call to it.
 */
function downSource(
  opts: { meta?: Record<string, unknown>; comesBack?: boolean; sessionLost?: boolean } = {},
) {
  const source = new McpSource(
    "svc",
    { type: "remote", url: new URL("https://svc.example.com/mcp") },
    new NoopEventSink(),
  );
  const called: string[] = [];
  const server = stub<Client>({
    getServerCapabilities: () => ({}),
    listTools: async () => ({
      tools: [
        {
          name: "do_thing",
          inputSchema: { type: "object" as const },
          ...(opts.meta ? { _meta: opts.meta } : {}),
        },
      ],
    }),
    callTool: async (params) => {
      called.push(params.name);
      return { content: [{ type: "text" as const, text: "done" }], isError: false };
    },
    close: () => Promise.resolve(),
  });
  const internal = mcpSourceInternals(source);
  if (opts.sessionLost) {
    const forgotten = async (): Promise<never> => {
      throw new Error("HTTP 404: Session not found");
    };
    internal.client = stub<Client>({
      getServerCapabilities: () => ({}),
      listTools: forgotten,
      callTool: forgotten,
      close: () => Promise.resolve(),
    });
  }
  const restart = mockTryRestart(source).mockImplementation(async () => {
    if (opts.comesBack === false) return false;
    internal.client = server;
    return true;
  });
  return { source, called, restart };
}

describe("dispatchUnattended — a source whose connection is down", () => {
  // A call reconnects such a source on its own. Reading the listing first must
  // not skip that: nothing else reconnects a personal connector, so every
  // attempt of a delivery would otherwise find it down.
  test("reconnects a personal connector that cannot list, then calls the tool", async () => {
    const permissions = new PermissionStore(workDir);
    await permissions.grantConnector(PRINCIPAL, "svc", WS);
    const { source, called, restart } = downSource();
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      identityConnectors: new Map([["svc", source]]),
      permissions,
    });

    const res = await call(runtime, "my_svc__do_thing");

    expect(res.outcome).toBe("ok");
    expect(called).toEqual(["do_thing"]);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  test("reconnects a workspace's shared source through its reference", async () => {
    const { source, called } = downSource();
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [new SharedSourceRef(source)]]]),
    });

    const res = await call(runtime, "svc__do_thing");

    expect(res.outcome).toBe("ok");
    expect(called).toEqual(["do_thing"]);
  });

  test("still refuses a tool only its app's view calls once the source is back", async () => {
    const { source, called, restart } = downSource({ meta: { ui: { visibility: ["app"] } } });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [source]]]),
    });

    const res = await call(runtime, "svc__do_thing");

    expect(res.outcome).toBe("denied");
    expect(res.classification).toBe("tool_not_allowed");
    expect(called).toEqual([]);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  test("reports a source that does not come back as an error, to be tried again", async () => {
    const { source, called } = downSource({ comesBack: false });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [source]]]),
    });

    const res = await call(runtime, "svc__do_thing");

    expect(res.outcome).toBe("error");
    expect(res.classification).toBe("tool_error");
    expect(called).toEqual([]);
  });
});

// ── A source whose session or transport was lost ──────────────────

describe("dispatchUnattended — a source that holds a client it cannot use", () => {
  // The client object outlives its session and its transport, and with no
  // memoized listing the read goes to the server. A call recovers from either
  // loss by restarting the source; the listing read made before the call
  // recovers the same way, or every attempt of a delivery would reuse the
  // client that cannot answer.
  test("restarts a personal connector whose server forgot the session, then calls the tool", async () => {
    const permissions = new PermissionStore(workDir);
    await permissions.grantConnector(PRINCIPAL, "svc", WS);
    const { source, called, restart } = downSource({ sessionLost: true });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      identityConnectors: new Map([["svc", source]]),
      permissions,
    });

    const res = await call(runtime, "my_svc__do_thing");

    expect(res.outcome).toBe("ok");
    expect(called).toEqual(["do_thing"]);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  test("restarts a workspace's shared source whose server forgot the session", async () => {
    const { source, called, restart } = downSource({ sessionLost: true });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [new SharedSourceRef(source)]]]),
    });

    const res = await call(runtime, "svc__do_thing");

    expect(res.outcome).toBe("ok");
    expect(called).toEqual(["do_thing"]);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  test("still refuses a tool only its app's view calls once the session is back", async () => {
    const { source, called, restart } = downSource({
      sessionLost: true,
      meta: { ui: { visibility: ["app"] } },
    });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [source]]]),
    });

    const res = await call(runtime, "svc__do_thing");

    expect(res.outcome).toBe("denied");
    expect(res.classification).toBe("tool_not_allowed");
    expect(called).toEqual([]);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  test("reports a session that does not come back as an error, to be tried again", async () => {
    const { source, called } = downSource({ sessionLost: true, comesBack: false });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [source]]]),
    });

    const res = await call(runtime, "svc__do_thing");

    expect(res.outcome).toBe("error");
    expect(res.classification).toBe("tool_error");
    expect(called).toEqual([]);
  });

  test("restarts a source whose transport closed under its client", async () => {
    const called: string[] = [];
    const serverSides: InMemoryTransport[] = [];
    const source = new McpSource(
      "svc",
      {
        type: "inProcess",
        createServer: async () => {
          const server = new Server(
            { name: "svc", version: "0.0.1" },
            { capabilities: { tools: {} } },
          );
          server.setRequestHandler("tools/list", async () => ({
            tools: [{ name: "do_thing", inputSchema: { type: "object" as const, properties: {} } }],
          }));
          server.setRequestHandler("tools/call", async (request) => {
            called.push(request.params.name);
            return { content: [{ type: "text" as const, text: "done" }] };
          });
          const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
          await server.connect(serverTransport);
          serverSides.push(serverTransport);
          return { server, clientTransport };
        },
      },
      new NoopEventSink(),
    );
    await source.start();
    try {
      await serverSides[0]?.close();
      expect(source.isAlive()).toBe(false);
      expect(mcpSourceInternals(source).client).not.toBeNull();
      const runtime = makeStubRuntime({
        workDir,
        members: [PRINCIPAL],
        registries: new Map([[WS, [source]]]),
      });

      const res = await call(runtime, "svc__do_thing");

      expect(res.outcome).toBe("ok");
      expect(called).toEqual(["do_thing"]);
      expect(serverSides).toHaveLength(2);
    } finally {
      await source.stop();
    }
  });
});

// ── Audit ─────────────────────────────────────────────────────────

describe("dispatchUnattended — audit", () => {
  test("emits one audit line carrying the principal, workspace, tool and reason", async () => {
    const events: RunEvent[] = [];
    const crm = makeSpySource("crm");
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [crm]]]),
      events,
    });

    await call(runtime, "crm__search");

    const audits = events.filter((e) => e.type === "audit.unattended_dispatch");
    expect(audits).toHaveLength(1);
    expect(audits[0]?.data).toMatchObject({
      principalId: PRINCIPAL,
      workspaceId: WS,
      tool: "crm__search",
      reason: REASON,
      outcome: "ok",
    });
  });

  // The line is the ONLY trace a dispatch leaves — no conversation, no run
  // result — so a refusal that never reached a tool has to be on it too.
  test("audits a refusal that never reached the registry", async () => {
    const events: RunEvent[] = [];
    const runtime = makeStubRuntime({ workDir, members: [], events });

    await call(runtime, "crm__search");

    const audits = events.filter((e) => e.type === "audit.unattended_dispatch");
    expect(audits).toHaveLength(1);
    expect(audits[0]?.data).toMatchObject({
      outcome: "skipped",
      classification: "owner_not_member",
      reason: REASON,
    });
  });

  test("truncates an over-long reason rather than writing it whole", async () => {
    const events: RunEvent[] = [];
    const runtime = makeStubRuntime({ workDir, members: [], events });

    await call(runtime, "crm__search", { reason: "r".repeat(1_000) });

    expect(firstPayloadOf(events, "audit.unattended_dispatch")?.reason.length).toBe(200);
  });

  // `MultiEventSink` fans out to its sinks without a per-sink guard, so a sink
  // that cannot write would otherwise leave the dispatch by the one path it
  // promises never to take. The audit line is lost; the sweep is not, and the
  // call it was auditing still returns its result.
  test("returns the call's outcome even when the sink cannot write the line", async () => {
    const crm = makeSpySource("crm", {
      result: { content: [{ type: "text", text: "found 3" }], isError: false },
    });
    const runtime = makeStubRuntime({
      workDir,
      members: [PRINCIPAL],
      registries: new Map([[WS, [crm]]]),
      sinkThrows: true,
    });

    const res = await call(runtime, "crm__search");

    expect(res.outcome).toBe("ok");
    expect(res.result?.content).toEqual([{ type: "text", text: "found 3" }]);
    expect(crm.calls).toHaveLength(1);
  });
});
