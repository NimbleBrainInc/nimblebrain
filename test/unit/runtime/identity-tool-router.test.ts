/**
 * Unit tests for `src/runtime/identity-tool-router.ts`.
 *
 * The router is bounded to ONE workspace (the wall) and composes:
 *
 *   1. `runtime.listToolsForWorkspace(workspaceId)` — the reachable surface
 *      (the bound workspace's tools + identity tools).
 *   2. `routeToolCall(...)` — per-call wall check (target must be the bound
 *      workspace) + dispatch.
 *   3. `runWithRequestContext(...)` — AsyncLocalStorage restamping.
 *
 * Each test names a failure mode a naive implementation might silently
 * mask. Stubs (runtime, source) are tiny and synchronous — no temp dir,
 * no FS watcher, no real `WorkspaceStore`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ToolCall, ToolResult, ToolSchema } from "../../../src/engine/types.ts";
import { IdentityContext } from "../../../src/identity/context.ts";
import type { OrchestratorRuntime } from "../../../src/orchestrator/index.ts";
import { PermissionStore } from "../../../src/permissions/permission-store.ts";
import type { WorkspaceDispatchHook } from "../../../src/runtime/identity-tool-router.ts";
import { IdentityToolRouter } from "../../../src/runtime/identity-tool-router.ts";
import {
  getRequestContext,
  type RequestContext,
  runWithRequestContext,
} from "../../../src/runtime/request-context.ts";
import { isToolAllowedForRun } from "../../../src/tools/tool-pattern.ts";
import type { Tool, ToolExecuteOptions, ToolSource } from "../../../src/tools/types.ts";
import { WorkspaceContext } from "../../../src/workspace/context.ts";
import { makeIdentity } from "../../helpers/identity.ts";

// ── Stubs ─────────────────────────────────────────────────────────

interface SpyCall {
  toolName: string;
  input: Record<string, unknown>;
  /** RequestContext observed at dispatch time. Captured from AsyncLocalStorage. */
  context: RequestContext | undefined;
  options: ToolExecuteOptions | undefined;
}

interface SpySource extends ToolSource {
  /** Calls observed at `execute(...)` time. */
  calls: SpyCall[];
  /** Last result returned. Overridable per test for error paths. */
  resultFor(input: Record<string, unknown>): ToolResult;
}

function makeSpySource(
  name: string,
  resultText = "ok",
  resultFn?: (input: Record<string, unknown>) => ToolResult,
): SpySource {
  const calls: SpyCall[] = [];
  return {
    name,
    calls,
    async start(): Promise<void> {},
    async stop(): Promise<void> {},
    async tools(): Promise<Tool[]> {
      return [];
    },
    resultFor:
      resultFn ??
      ((): ToolResult => ({
        content: [{ type: "text" as const, text: `[${name}] ${resultText}` }],
        isError: false,
      })),
    async execute(
      toolName: string,
      input: Record<string, unknown>,
      _signal?: AbortSignal,
      options?: ToolExecuteOptions,
    ): Promise<ToolResult> {
      calls.push({ toolName, input, context: getRequestContext(), options });
      return this.resultFor(input);
    },
  };
}

interface StubRuntimeOpts {
  registries: Map<string, ToolSource[]>;
  workDir: string;
  identitySources?: Map<string, ToolSource>;
  /** Reachable tool surface per workspace (the wall: one workspace + identity). */
  toolsByWorkspace?: Map<string, ToolSchema[]>;
  /** Records every `listToolsForWorkspace` call so tests can pin the queried wsId. */
  listCalls?: string[];
}

function makeStubRuntime(opts: StubRuntimeOpts): OrchestratorRuntime {
  return {
    getWorkspaceContext(wsId: string) {
      return new WorkspaceContext({ wsId, workDir: opts.workDir });
    },
    getRegistryForWorkspace(wsId: string) {
      const sources = opts.registries.get(wsId) ?? [];
      return {
        getSource(name: string): ToolSource | undefined {
          return sources.find((s) => s.name === name);
        },
      };
    },
    getIdentitySource(name: string): ToolSource | undefined {
      return opts.identitySources?.get(name);
    },
    getIdentityContext(identityId: string): IdentityContext {
      return new IdentityContext({ userId: identityId, workDir: opts.workDir });
    },
    async listToolsForWorkspace(wsId: string): Promise<ToolSchema[]> {
      opts.listCalls?.push(wsId);
      return opts.toolsByWorkspace?.get(wsId) ?? [];
    },
  };
}

// ── Scaffolding ───────────────────────────────────────────────────

const SHARED_WS = "ws_003eba8844413cd9";
const OTHER_WS = "ws_000f7ed6658f9d30";
const USER_ID = "u1";
const OTHER_USER = "u2";
/** A workspace only the caller belongs to. */
const PERSONAL_WS = "ws_0000000000000001";

let workDir = "";
beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "nb-identity-tool-router-"));
});
afterEach(() => {
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // best-effort
  }
});

// ── Tests ─────────────────────────────────────────────────────────

describe("IdentityToolRouter — construction", () => {
  test("rejects an empty identityId", () => {
    const runtime = makeStubRuntime({
      registries: new Map(),
      workDir,
    });
    expect(
      () =>
        new IdentityToolRouter({ caller: "chat", identityId: "", workspaceId: SHARED_WS, runtime }),
    ).toThrow();
  });
});

describe("IdentityToolRouter — availableTools", () => {
  // Pins: the reachable surface is the BOUND workspace's tools + identity
  // tools, returned verbatim from `listToolsForWorkspace`. No cross-workspace
  // union: a session reaches exactly one workspace.
  test("returns the bound workspace's tools from listToolsForWorkspace", async () => {
    const surface: ToolSchema[] = [
      {
        name: "crm__search",
        description: "search crm",
        inputSchema: { type: "object", properties: {} },
        meta: { ui: "card" },
      },
      {
        name: "conversations__list",
        description: "list",
        inputSchema: { type: "object", properties: {} },
      },
    ];
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: USER_ID,
      workspaceId: SHARED_WS,
      runtime: makeStubRuntime({
        registries: new Map(),
        workDir,
        toolsByWorkspace: new Map([[SHARED_WS, surface]]),
      }),
    });

    const tools = await router.availableTools();

    expect(tools).toEqual(surface);
  });

  // Naive failure: read the focused workspace from the ambient request context
  // at call time. That would defeat the construction-time capture — the router
  // must query for its BOUND workspaceId regardless of ambient scope.
  test("queries listToolsForWorkspace with the constructor-captured workspaceId, not an ambient one", async () => {
    const listCalls: string[] = [];
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: USER_ID,
      workspaceId: SHARED_WS,
      runtime: makeStubRuntime({
        registries: new Map(),
        workDir,
        listCalls,
      }),
    });

    await runWithRequestContext(
      {
        // A different workspace sits in AsyncLocalStorage. The router must
        // ignore it and query SHARED_WS, the bound workspace.
        identity: makeIdentity({ id: OTHER_USER, email: "other@x" }),
        workspaceId: OTHER_WS,
      },
      async () => {
        await router.availableTools();
      },
    );

    expect(listCalls).toEqual([SHARED_WS]);
  });
});

describe("IdentityToolRouter — execute (workspace door)", () => {
  // Pins: a `ws_<id>-<source>__<tool>` call for the BOUND workspace routes to
  // that workspace's source, and the source's `execute` sees the bare local
  // tool name (no source prefix). Naive failure: pass `routed.toolName`
  // straight through, leaving `crm__search` and breaking sources that switch
  // on bare names.
  test("dispatches the bare local tool name to the bound workspace's source", async () => {
    const crm = makeSpySource("crm");
    const runtime = makeStubRuntime({
      registries: new Map([[SHARED_WS, [crm]]]),
      workDir,
    });
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: USER_ID,
      workspaceId: SHARED_WS,
      runtime,
    });

    const call: ToolCall = { id: "c1", name: "crm__search", input: { q: "acme" } };
    const result = await router.execute(call);

    expect(result.isError).toBe(false);
    expect(crm.calls).toHaveLength(1);
    expect(crm.calls[0]?.toolName).toBe("search");
    expect(crm.calls[0]?.input).toEqual({ q: "acme" });
  });

  // Pins: the per-call RequestContext carries the ROUTED workspace id. The
  // chat session's ambient scope is another workspace (the session
  // bridge); a call to the bound focused workspace must restamp to it so
  // `nb__*` handlers reading `requireWorkspaceId()` see the right workspace.
  test("restamps RequestContext.workspaceId to the routed workspace, even with a different ambient workspace", async () => {
    const crm = makeSpySource("crm");
    const runtime = makeStubRuntime({
      registries: new Map([[SHARED_WS, [crm]]]),
      workDir,
    });
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: USER_ID,
      workspaceId: SHARED_WS,
      runtime,
    });

    await runWithRequestContext(
      {
        identity: makeIdentity({ id: USER_ID, email: "u1@x" }),
        workspaceId: PERSONAL_WS,
      },
      async () => {
        await router.execute({ id: "c1", name: "crm__search", input: {} });
      },
    );

    expect(crm.calls).toHaveLength(1);
    const ctx = crm.calls[0]?.context;
    expect(ctx).toBeDefined();
    expect(ctx?.workspaceId).toBe(SHARED_WS);
  });

  test("fires onWorkspaceDispatch with the routed wsId BEFORE source.execute observes a context", async () => {
    const hookEvents: Array<{ callId: string; wsId: string; sourceCallCount: number }> = [];
    const crm = makeSpySource("crm");
    const runtime = makeStubRuntime({
      registries: new Map([[SHARED_WS, [crm]]]),
      workDir,
    });
    const hook: WorkspaceDispatchHook = (callId, wsId) => {
      hookEvents.push({ callId, wsId, sourceCallCount: crm.calls.length });
    };
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: USER_ID,
      workspaceId: SHARED_WS,
      runtime,
      onWorkspaceDispatch: hook,
    });

    await router.execute({ id: "c1", name: "crm__search", input: {} });

    expect(hookEvents).toHaveLength(1);
    expect(hookEvents[0]?.callId).toBe("c1");
    expect(hookEvents[0]?.wsId).toBe(SHARED_WS);
    expect(hookEvents[0]?.sourceCallCount).toBe(0);
  });
});

describe("IdentityToolRouter — the wall (cross-workspace reach is unexpressible)", () => {
  // Pins: a session bounded to one workspace cannot reach another, even one
  // the identity is a member of. The call is denied as an `isError` result,
  // surfaced through the same mapping as `WorkspaceAccessDenied`.
  test("denies a call to a workspace other than the bound one", async () => {
    const crm = makeSpySource("crm");
    const runtime = makeStubRuntime({
      // The other workspace's source exists. Membership is checked when the
      // session is established, not here, so only the wall stops the reach.
      registries: new Map([[OTHER_WS, [crm]]]),
      workDir,
    });
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: USER_ID,
      workspaceId: SHARED_WS,
      runtime,
    });

    // Naming another workspace is not DENIED — it is unexpressible. The
    // `ws_<id>-` form is not routed, so this is rejected as a stale wire name
    // before any workspace resolution happens, and there is no name left that
    // can address a workspace other than the session's own. That is a stronger
    // guarantee than catching the attempt after the fact: there is no attempt to
    // catch.
    const result = await router.execute({ id: "c1", name: `${OTHER_WS}-crm__search`, input: {} });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("retired");
    // The other workspace's source must never run.
    expect(crm.calls).toHaveLength(0);
  });

  test("invalid namespaced input → isError:true with reason invalid_tool_name", async () => {
    const runtime = makeStubRuntime({
      registries: new Map(),
      workDir,
    });
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: USER_ID,
      workspaceId: SHARED_WS,
      runtime,
    });

    const result = await router.execute({
      id: "c1",
      // No `__` — fails the bare-name source split before reaching workspace logic.
      name: "ws_003eba8844413cd9-noprefixhere",
      input: {},
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: "orchestrator_error" });
  });
});

describe("IdentityToolRouter — execute (identity door)", () => {
  test("routes a bare <identity-source>__<tool> to the identity source, keeping the ambient workspace", async () => {
    const conversations = makeSpySource("conversations");
    const runtime = makeStubRuntime({
      registries: new Map(),
      workDir,
      identitySources: new Map([["conversations", conversations]]),
    });
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: USER_ID,
      workspaceId: SHARED_WS,
      runtime,
    });

    // Run inside an ambient context, the way a chat turn does.
    await runWithRequestContext({ identity: null, workspaceId: SHARED_WS }, async () => {
      await router.execute({ id: "c1", name: "conversations__list", input: {} });
    });

    expect(conversations.calls).toHaveLength(1);
    expect(conversations.calls[0]?.toolName).toBe("list");
    const ctx = conversations.calls[0]?.context;
    // An identity-routed call KEEPS the ambient workspace: every kernel
    // identity source owns workspace-partitioned data, so dropping it would
    // leave `conversations__list` with no workspace in scope mid-chat.
    expect(ctx?.workspaceId).toBe(SHARED_WS);
  });

  test("does NOT fire onWorkspaceDispatch for identity-routed calls (no workspace to stamp)", async () => {
    const hookEvents: string[] = [];
    const conversations = makeSpySource("conversations");
    const runtime = makeStubRuntime({
      registries: new Map(),
      workDir,
      identitySources: new Map([["conversations", conversations]]),
    });
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: USER_ID,
      workspaceId: SHARED_WS,
      runtime,
      onWorkspaceDispatch: (callId) => hookEvents.push(callId),
    });

    await router.execute({ id: "c1", name: "conversations__list", input: {} });

    expect(hookEvents).toEqual([]);
  });
});

describe("IdentityToolRouter — a run's allowedTools", () => {
  // Pins: the allowlist bounds what the run can reach, not only what it is
  // shown. A tool outside it is absent from `availableTools` (the set
  // `nb__manage_tools` promotes from) and refused at dispatch. Naive failure:
  // filter only the surfaced list, leaving activation and direct calls open.
  const isToolAllowed = (name: string) => isToolAllowedForRun(name, ["crm__*"]);
  const schema = (name: string): ToolSchema => ({
    name,
    description: name,
    inputSchema: { type: "object", properties: {} },
  });

  test("lists only allowed tools, keeping only the nb__ discovery tools", async () => {
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: USER_ID,
      workspaceId: SHARED_WS,
      isToolAllowed,
      runtime: makeStubRuntime({
        registries: new Map(),
        workDir,
        toolsByWorkspace: new Map([
          [
            SHARED_WS,
            [
              schema("crm__search"),
              schema("mail__send"),
              schema("files__read"),
              schema("nb__search"),
              schema("nb__manage_tools"),
              schema("nb__read_resource"),
              schema("nb__status"),
            ],
          ],
        ]),
      }),
    });

    const names = (await router.availableTools()).map((t) => t.name);

    expect(names).toEqual(["crm__search", "nb__search", "nb__manage_tools"]);
  });

  test("refuses a call to a tool outside the list without dispatching it", async () => {
    const crm = makeSpySource("crm");
    const mail = makeSpySource("mail");
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: USER_ID,
      workspaceId: SHARED_WS,
      isToolAllowed,
      runtime: makeStubRuntime({
        registries: new Map([[SHARED_WS, [crm, mail]]]),
        workDir,
      }),
    });

    const denied = await router.execute({ id: "c1", name: "mail__send", input: {} });
    const allowed = await router.execute({ id: "c2", name: "crm__search", input: {} });

    expect(denied.isError).toBe(true);
    expect(mail.calls).toHaveLength(0);
    expect(allowed.isError).toBe(false);
    expect(crm.calls).toHaveLength(1);
    // The call's request context carries the limit, so a read made on the
    // call's behalf (resource arguments) is bounded by the same list.
    expect(crm.calls[0]?.context?.isToolAllowed).toBe(isToolAllowed);
  });
});

describe("IdentityToolRouter — a tool set to ask", () => {
  const call: ToolCall = { id: "c1", name: "crm__move", input: { to: "hired" } };
  function setup(
    opts: {
      policy?: "allow" | "disallow" | "ask";
      denied?: ToolResult | null;
      hold?: boolean;
    } = {},
  ) {
    const crm = makeSpySource("crm");
    const asked: ToolCall[] = [];
    const store = new PermissionStore(workDir);
    const runtime = {
      ...makeStubRuntime({ registries: new Map([[SHARED_WS, [crm]]]), workDir }),
      getPermissionStore: () => store,
      connectorAdminDenial: async () => opts.denied ?? null,
    };
    const router = new IdentityToolRouter({
      caller: "chat",
      identityId: USER_ID,
      workspaceId: SHARED_WS,
      runtime,
      ...(opts.hold === false
        ? {}
        : {
            holdForApproval: async (c: ToolCall) => {
              asked.push(c);
              return {
                content: [{ type: "text" as const, text: "approval_pending" }],
                isError: false,
              };
            },
          }),
    });
    const ready = mkdir(join(workDir, "workspaces", SHARED_WS), { recursive: true }).then(() =>
      store.setConnector({ scope: "workspace", wsId: SHARED_WS }, "crm", {
        move: opts.policy ?? "ask",
      }),
    );
    return { crm, asked, router, ready };
  }

  test("is held, not run, with the call as routed", async () => {
    const { crm, asked, router, ready } = setup();
    await ready;
    const result = await router.execute(call);
    expect(result.content).toEqual([{ type: "text", text: "approval_pending" }]);
    expect(crm.calls).toHaveLength(0);
    expect(asked).toEqual([call]);
  });

  test("asks nobody about a call another gate refuses", async () => {
    const denied: ToolResult = { content: [{ type: "text", text: "no" }], isError: true };
    const { crm, asked, router, ready } = setup({ denied });
    await ready;
    expect(await router.execute(call)).toEqual(denied);
    expect(asked).toHaveLength(0);
    expect(crm.calls).toHaveLength(0);
  });

  test("is refused with approval_required where nothing can hold it", async () => {
    const { crm, router, ready } = setup({ hold: false });
    await ready;
    const result = await router.execute(call);
    expect(result.structuredContent?.error).toBe("approval_required");
    expect(crm.calls).toHaveLength(0);
  });

  test("leaves a tool that is allowed to run, and one that is disallowed refused", async () => {
    const allowed = setup({ policy: "allow" });
    await allowed.ready;
    await allowed.router.execute(call);
    expect(allowed.crm.calls).toHaveLength(1);
    expect(allowed.asked).toHaveLength(0);
    const off = setup({ policy: "disallow" });
    await off.ready;
    const result = await off.router.execute(call);
    expect(result.structuredContent?.error).toBe("tool_permission_denied");
    expect(off.asked).toHaveLength(0);
  });

  test("sends an approved call through the same gates", async () => {
    const { crm, router, ready } = setup();
    await ready;
    const out = await router.sendApproved(call, (source, bare) => source.execute(bare, call.input));
    expect("sent" in out).toBe(true);
    expect(crm.calls.map((c) => c.toolName)).toEqual(["move"]);
  });

  test("refuses an approved call to a tool turned off since", async () => {
    const { crm, router, ready } = setup({ policy: "disallow" });
    await ready;
    const out = await router.sendApproved(call, (source, bare) => source.execute(bare, call.input));
    expect("refused" in out).toBe(true);
    expect(crm.calls).toHaveLength(0);
  });
});
