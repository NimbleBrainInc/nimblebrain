/**
 * Tool usage reports (ADR-0084), host side: the one reader, the run path from a
 * connector's result to `tool.done` and the ledger, the doors' explicit
 * attribution, and the counter that copies each entry.
 *
 * Every test names a server unique to it and reads that counter series
 * directly, so nothing here resets the process-global metrics registry.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/server";
import { USAGE_META_KEY as SDK_USAGE_META_KEY } from "../../../packages/server-sdk/src/index.ts";
import usageSchema from "../../../schemas/usage/v1/usage.schema.json";
import { MetricsEventSink } from "../../../src/adapters/metrics-events.ts";
import { NoopEventSink } from "../../../src/adapters/noop-events.ts";
import { StaticToolRouter } from "../../../src/adapters/static-router.ts";
import { toolUsageReportsTotal } from "../../../src/api/metrics.ts";
import type {
  ConnectorCatalogIds,
  ConnectorRecordsOwner,
} from "../../../src/connectors/catalog/connector-identity.ts";
import type { ConnectorCatalogEntry } from "../../../src/connectors/catalog/types.ts";
import { setInBandAuthErrorsCatalog } from "../../../src/connectors/runtime/in-band-auth-errors.ts";
import { ConnectorLifecycleManager } from "../../../src/connectors/runtime/lifecycle.ts";
import type { ConnectorRef } from "../../../src/connectors/runtime/types.ts";
import { textContent } from "../../../src/engine/content-helpers.ts";
import { AgentEngine } from "../../../src/engine/engine.ts";
import { buildToolDoneData, enforceMaxToolResultSize } from "../../../src/engine/tool-call.ts";
import type { ToolResult, ToolSchema } from "../../../src/engine/types.ts";
import { IdentityConnectorStore } from "../../../src/identity/connector-store.ts";
import type { UserIdentity } from "../../../src/identity/provider.ts";
import { runWithRequestContext } from "../../../src/runtime/request-context.ts";
import { TelemetryManager } from "../../../src/telemetry/manager.ts";
import { PostHogEventSink } from "../../../src/telemetry/posthog-sink.ts";
import { createBuiltinSources } from "../../../src/tools/builtin-sources.ts";
import { UsageLedger } from "../../../src/usage/ledger.ts";
import { usageMonthOf, usageShardPath } from "../../../src/usage/paths.ts";
import {
  clearUsageLedger,
  recordToolCall,
  recordToolUsage,
  setUsageLedger,
} from "../../../src/usage/record.ts";
import {
  addDecimal,
  createToolUsageTally,
  readUsageReport,
  USAGE_META_KEY,
  withoutUsageReport,
} from "../../../src/usage/tool-report.ts";
import { TOOL_USAGE_UNITS, type ToolUsageItem } from "../../../src/usage/types.ts";
import {
  installTestCredentialStore,
  resetTestCredentialStore,
} from "../../helpers/credential-store.ts";
import { engineEvent } from "../../helpers/engine-events.ts";
import { createMockModel } from "../../helpers/mock-model.ts";
import { type RemoteMcpFixture, startRemoteMcpServer } from "../../helpers/remote-mcp-fixture.ts";

const USER: UserIdentity = {
  id: "usr_1",
  email: "a@example.com",
  displayName: "A",
  orgRole: "member",
  preferences: {},
};
const WS = "ws_0076759dbbe19fcc";

const REPORT = {
  items: [
    {
      meter: "search.request",
      quantity: "1",
      unit: "request",
      status: "final",
      cost: { amount: "0.0050", unit: "USD" },
    },
    { meter: "search.result", quantity: "10", unit: "result", status: "estimated" },
  ],
};

const dirs: string[] = [];
let installed: UsageLedger | undefined;

/** A fresh ledger installed as the process's, and readers of its lines: all, tool, call. */
function withLedger(): {
  lines: () => Record<string, unknown>[];
  toolLines: () => Record<string, unknown>[];
  callLines: () => Record<string, unknown>[];
} {
  const dir = mkdtempSync(join(tmpdir(), "nb-tool-usage-"));
  dirs.push(dir);
  const ledger = new UsageLedger(dir, "inst", { retentionMonths: 0 });
  installed = ledger;
  setUsageLedger(ledger);
  const lines = () => {
    const path = usageShardPath(dir, usageMonthOf(new Date().toISOString()), "inst");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  };
  return {
    lines,
    toolLines: () => lines().filter((l) => l.kind === "tool"),
    callLines: () => lines().filter((l) => l.kind === "call"),
  };
}

afterEach(() => {
  if (installed) clearUsageLedger(installed);
  installed = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function reports(server: string, status: string): Promise<number> {
  const metric = await toolUsageReportsTotal.get();
  return (
    metric.values.find((v) => v.labels.server === server && v.labels.status === status)?.value ?? 0
  );
}

function resultWith(meta: Record<string, unknown> | undefined): ToolResult {
  return {
    content: [{ type: "text", text: "ok" }],
    isError: false,
    ...(meta ? { _meta: meta } : {}),
  };
}

function doneFor(result: ToolResult, resourceUri?: string) {
  return buildToolDoneData({
    runId: "run_1",
    name: "search__find",
    id: "call_1",
    finalResult: result,
    ms: 3,
    view: resourceUri ? { kind: "app", uri: resourceUri } : undefined,
    outputText: "ok",
    bounded: false,
    modelOutput: "ok",
    resourceLinks: [],
    verdict: { type: "pass" },
  });
}

describe("the reader", () => {
  test("the key is the server SDK's", () => {
    expect(USAGE_META_KEY).toBe(SDK_USAGE_META_KEY);
  });

  test("the units are the schema's closed list", () => {
    const units: string[] = [...TOOL_USAGE_UNITS];
    expect(units).toEqual(usageSchema.$defs.item.properties.unit.enum);
  });

  test("reads a valid report's entries", () => {
    expect(readUsageReport({ [USAGE_META_KEY]: REPORT })).toEqual(REPORT.items as ToolUsageItem[]);
  });

  test("is null with no report, and for a meta that is not an object", () => {
    expect(readUsageReport(undefined)).toBeNull();
    expect(readUsageReport({ other: 1 })).toBeNull();
    expect(readUsageReport("x")).toBeNull();
  });

  test("ignores a field the schema does not name", () => {
    const items = readUsageReport({
      [USAGE_META_KEY]: {
        items: [{ meter: "page.render", quantity: "3", unit: "page", status: "final", extra: 1 }],
        total: "3",
      },
    });
    expect(items).toEqual([{ meter: "page.render", quantity: "3", unit: "page", status: "final" }]);
  });

  test("drops a malformed report whole", () => {
    const bad = (item: Record<string, unknown>) =>
      readUsageReport({
        [USAGE_META_KEY]: {
          items: [
            { meter: "search.request", quantity: "1", unit: "request", status: "final" },
            item,
          ],
        },
      });
    const ok = { meter: "page.render", quantity: "1", unit: "page", status: "final" };
    expect(bad(ok)).not.toBeNull();
    expect(bad({ ...ok, quantity: "-1" })).toBeNull();
    expect(bad({ ...ok, quantity: 1 })).toBeNull();
    expect(bad({ ...ok, unit: "credit" })).toBeNull();
    expect(bad({ ...ok, meter: "Vendor.Search" })).toBeNull();
    expect(bad({ ...ok, status: "maybe" })).toBeNull();
    expect(bad({ ...ok, cost: { amount: "1" } })).toBeNull();
    expect(readUsageReport({ [USAGE_META_KEY]: { items: [] } })).toBeNull();
    expect(readUsageReport({ [USAGE_META_KEY]: {} })).toBeNull();
  });

  test("withoutUsageReport keeps the same object without the key, and undefined when it was all", () => {
    const plain = { keep: 1 };
    expect(withoutUsageReport(plain)).toBe(plain);
    expect(withoutUsageReport(undefined)).toBeUndefined();
    expect(withoutUsageReport({ [USAGE_META_KEY]: REPORT })).toBeUndefined();
    expect(withoutUsageReport({ [USAGE_META_KEY]: REPORT, keep: 1 })).toEqual({ keep: 1 });
  });

  test("adds decimals exactly", () => {
    expect(addDecimal("0.1", "0.2")).toBe("0.3");
    expect(addDecimal("0.0050", "0.005")).toBe("0.01");
    expect(addDecimal("99999999999999999999", "1")).toBe("100000000000000000000");
    expect(addDecimal("1.5", "2")).toBe("3.5");
    expect(addDecimal("0", "0")).toBe("0");
  });
});

describe("a run's tool usage tally", () => {
  const usd = (amount: string) => ({ amount, unit: "USD" });
  const item = (fields: Partial<ToolUsageItem> = {}): ToolUsageItem => ({
    meter: "search.request",
    quantity: "1",
    unit: "request",
    status: "final",
    ...fields,
  });

  test("sums each call's entries exactly, per server, meter, unit and currency", () => {
    const tally = createToolUsageTally();
    tally.addCall({
      name: "acme-search__find",
      usage: [item({ quantity: "0.1", cost: usd("0.1") })],
    });
    tally.addCall({
      name: "acme-search__find",
      usage: [item({ quantity: "0.2", cost: usd("0.2") })],
    });
    tally.addCall({
      name: "acme-search__fetch",
      usage: [
        item({ quantity: "3" }),
        item({ quantity: "2", cost: { amount: "1", unit: "EUR" } }),
        item({ meter: "page.render", unit: "page", quantity: "4" }),
        item({ quantity: "5", unit: "result" }),
      ],
    });
    tally.addCall({
      name: "acme-mail__send",
      usage: [item({ quantity: "1", cost: usd("0.001") })],
    });
    expect(tally.list()).toEqual([
      {
        server: "acme-search",
        meter: "search.request",
        unit: "request",
        quantity: "0.3",
        cost: usd("0.3"),
        entries: 2,
        unpricedEntries: 0,
      },
      {
        server: "acme-search",
        meter: "search.request",
        unit: "request",
        quantity: "3",
        entries: 1,
        unpricedEntries: 1,
      },
      {
        server: "acme-search",
        meter: "search.request",
        unit: "request",
        quantity: "2",
        cost: { amount: "1", unit: "EUR" },
        entries: 1,
        unpricedEntries: 0,
      },
      {
        server: "acme-search",
        meter: "page.render",
        unit: "page",
        quantity: "4",
        entries: 1,
        unpricedEntries: 1,
      },
      {
        server: "acme-search",
        meter: "search.request",
        unit: "result",
        quantity: "5",
        entries: 1,
        unpricedEntries: 1,
      },
      {
        server: "acme-mail",
        meter: "search.request",
        unit: "request",
        quantity: "1",
        cost: usd("0.001"),
        entries: 1,
        unpricedEntries: 0,
      },
    ]);
  });

  test("skips a held call and a call that reported nothing", () => {
    const tally = createToolUsageTally();
    tally.addCall({ name: "acme-search__find", usage: [item()], held: true });
    tally.addCall({ name: "acme-search__find" });
    expect(tally.list()).toEqual([]);
    tally.addCall({ name: "acme-search__find", usage: [item()] });
    expect(tally.list().map((row) => row.entries)).toEqual([1]);
  });

  test("hands out copies, so a reader cannot change the tally", () => {
    const tally = createToolUsageTally();
    tally.addCall({ name: "acme-search__find", usage: [item({ cost: usd("1") })] });
    const [row] = tally.list();
    if (row?.cost) row.cost.amount = "99";
    expect(tally.list()[0]?.cost?.amount).toBe("1");
  });
});

describe("tool.done", () => {
  test("carries the report as usage and takes it off the result the browser gets", () => {
    const result = resultWith({ [USAGE_META_KEY]: REPORT, keep: "mine" });
    const done = doneFor(result, "ui://search/view");
    expect(done.usage).toEqual(REPORT.items as ToolUsageItem[]);
    expect(done.result?._meta).toEqual({ keep: "mine" });
    expect(JSON.stringify(done)).not.toContain(`"${USAGE_META_KEY}"`);
  });

  test("strips a malformed report from the result and carries no usage", () => {
    const done = doneFor(resultWith({ [USAGE_META_KEY]: { items: "nope" } }), "ui://search/view");
    expect(done.usage).toBeUndefined();
    expect(done.result?._meta).toBeUndefined();
  });

  test("reads the report from the result the tool returned when a replacement lost it", () => {
    const done = buildToolDoneData({
      runId: "run_1",
      name: "search__find",
      id: "call_1",
      finalResult: resultWith(undefined),
      reported: resultWith({ [USAGE_META_KEY]: REPORT }),
      ms: 3,
      view: undefined,
      outputText: "",
      bounded: false,
      modelOutput: "",
      resourceLinks: [],
      verdict: { type: "pass" },
    });
    expect(done.usage).toHaveLength(2);
  });

  test("an oversized result keeps its report: the call ran and used what it used", () => {
    const big = {
      content: [{ type: "text" as const, text: "x".repeat(50) }],
      isError: false,
      _meta: { [USAGE_META_KEY]: REPORT, other: 1 },
    };
    const guarded = enforceMaxToolResultSize(big, 10);
    expect(guarded.isError).toBe(true);
    expect(guarded._meta).toEqual({ [USAGE_META_KEY]: REPORT });
  });
});

describe("recordToolUsage", () => {
  test("writes one line per entry with the run's attribution, and counts each", async () => {
    const { lines } = withLedger();
    const server = "srv-run-attribution";
    const finalBefore = await reports(server, "final");
    const estimatedBefore = await reports(server, "estimated");
    const items = readUsageReport({ [USAGE_META_KEY]: REPORT }) ?? [];
    runWithRequestContext(
      { identity: USER, workspaceId: WS, conversationId: "conv_1", credentialSubject: "run_7" },
      () => recordToolUsage(`${server}__find`, items),
    );

    expect(lines()).toEqual([
      expect.objectContaining({
        kind: "tool",
        origin: "chat",
        userId: "usr_1",
        workspaceId: WS,
        conversationId: "conv_1",
        runId: "run_7",
        server,
        tool: "find",
        meter: "search.request",
        quantity: "1",
        unit: "request",
        status: "final",
        cost: { amount: "0.0050", unit: "USD" },
      }),
      expect.objectContaining({
        kind: "tool",
        server,
        tool: "find",
        meter: "search.result",
        quantity: "10",
        status: "estimated",
      }),
    ]);
    expect(lines()[1]).not.toHaveProperty("cost");
    expect(await reports(server, "final")).toBe(finalBefore + 1);
    expect(await reports(server, "estimated")).toBe(estimatedBefore + 1);
  });

  test("an unattended run's lines are task lines", () => {
    const { lines } = withLedger();
    runWithRequestContext(
      { identity: USER, workspaceId: WS, credentialSubject: "run_9", unattended: true },
      () => recordToolUsage("srv-task__find", readUsageReport({ [USAGE_META_KEY]: REPORT }) ?? []),
    );
    expect(lines()[0]).toMatchObject({ origin: "task", runId: "run_9" });
    expect(lines()[0]).not.toHaveProperty("conversationId");
  });

  test("takes a door's explicit attribution outside any request context, as direct", () => {
    const { lines } = withLedger();
    recordToolUsage("srv-door__find", readUsageReport({ [USAGE_META_KEY]: REPORT }) ?? [], {
      userId: "usr_2",
      workspaceId: WS,
      clientName: "editor",
    });
    expect(lines()).toHaveLength(2);
    expect(lines()[0]).toMatchObject({
      kind: "tool",
      origin: "direct",
      userId: "usr_2",
      workspaceId: WS,
      server: "srv-door",
      clientName: "editor",
    });
  });

  test("a door's attribution is direct even inside a request scope", () => {
    const { lines } = withLedger();
    runWithRequestContext({ identity: USER, workspaceId: WS }, () =>
      recordToolUsage(
        "srv-door-scoped__find",
        readUsageReport({ [USAGE_META_KEY]: REPORT }) ?? [],
        {
          userId: "usr_1",
          workspaceId: WS,
        },
      ),
    );
    expect(lines().map((l) => l.origin)).toEqual(["direct", "direct"]);
  });

  test("a call in a workspace outside any run, with no door attribution, stays system", () => {
    const { lines } = withLedger();
    runWithRequestContext({ identity: USER, workspaceId: WS }, () =>
      recordToolUsage("srv-bg__find", readUsageReport({ [USAGE_META_KEY]: REPORT }) ?? []),
    );
    expect(lines()[0]).toMatchObject({ origin: "system" });
  });

  test("refuses a line with no user or no workspace, and still counts it", async () => {
    const { lines } = withLedger();
    const server = "srv-unscoped";
    const before = await reports(server, "final");
    const items = readUsageReport({ [USAGE_META_KEY]: REPORT }) ?? [];
    recordToolUsage(`${server}__find`, items);
    recordToolUsage(`${server}__find`, items, { userId: null, workspaceId: WS });
    recordToolUsage(`${server}__find`, items, { userId: "usr_1", workspaceId: null });
    expect(lines()).toEqual([]);
    expect(await reports(server, "final")).toBe(before + 3);
  });
});

describe("MetricsEventSink", () => {
  test("records a run's tool.done usage in the run's scope", () => {
    const { toolLines: lines } = withLedger();
    const sink = new MetricsEventSink();
    const done = doneFor(resultWith({ [USAGE_META_KEY]: REPORT }));
    runWithRequestContext(
      { identity: USER, workspaceId: WS, conversationId: "conv_1", credentialSubject: "run_1" },
      () => sink.emit(engineEvent("tool.done", done)),
    );
    expect(lines()).toHaveLength(2);
    expect(lines()[0]).toMatchObject({
      userId: "usr_1",
      workspaceId: WS,
      runId: "run_1",
      origin: "chat",
      server: "search",
      tool: "find",
    });
  });

  test("a malformed report writes nothing", () => {
    const { toolLines: lines } = withLedger();
    const sink = new MetricsEventSink();
    const done = doneFor(resultWith({ [USAGE_META_KEY]: { items: [{ meter: "x" }] } }));
    runWithRequestContext({ identity: USER, workspaceId: WS }, () =>
      sink.emit(engineEvent("tool.done", done)),
    );
    expect(lines()).toEqual([]);
  });

  test("records a door's usage with the payload's attribution, the shell's included", () => {
    const { toolLines: lines } = withLedger();
    const sink = new MetricsEventSink();
    const usage = readUsageReport({ [USAGE_META_KEY]: REPORT }) ?? [];
    sink.emit(
      engineEvent("bridge.tool.done", {
        name: "search__find",
        id: "api_1",
        ok: true,
        ms: 1,
        userId: "usr_3",
        workspaceId: WS,
        via: "shell" as const,
        usage,
      }),
    );
    sink.emit(
      engineEvent("bridge.tool.done", {
        name: "search__find",
        id: "mcp_1",
        ok: true,
        ms: 1,
        userId: "usr_3",
        workspaceId: WS,
        via: "mcp" as const,
        clientName: "editor",
        usage,
      }),
    );
    expect(lines()).toHaveLength(4);
    expect(lines()[0]).toMatchObject({
      userId: "usr_3",
      workspaceId: WS,
      server: "search",
      origin: "direct",
    });
    expect(lines()[0]).not.toHaveProperty("clientName");
    expect(lines()[2]).toMatchObject({ clientName: "editor" });
  });
});

describe("connector call lines", () => {
  /** A sink whose built-in sources include one platform app, `usage`. */
  function sinkWithPlatformApp(): MetricsEventSink {
    const builtins = createBuiltinSources();
    builtins.add(["usage"]);
    return new MetricsEventSink(builtins);
  }

  function doorCall(over: Record<string, unknown> = {}) {
    return engineEvent("bridge.tool.done", {
      name: "acme-mail__send",
      id: "mcp_1",
      ok: true,
      ms: 12,
      userId: "usr_3",
      workspaceId: WS,
      via: "mcp" as const,
      ...over,
    });
  }

  test("a run's connector call writes a call line, reported when usage came with it", () => {
    const { callLines } = withLedger();
    const sink = sinkWithPlatformApp();
    const ctx = {
      identity: USER,
      workspaceId: WS,
      conversationId: "conv_1",
      credentialSubject: "run_1",
    };
    runWithRequestContext(ctx, () => {
      sink.emit(engineEvent("tool.done", doneFor(resultWith({ [USAGE_META_KEY]: REPORT }))));
      sink.emit(
        engineEvent("tool.done", {
          ...doneFor(resultWith(undefined)),
          name: "acme-mail__send",
          ok: false,
          ms: 7,
        }),
      );
    });
    expect(callLines()).toEqual([
      {
        kind: "call",
        ts: expect.any(String),
        origin: "chat",
        userId: "usr_1",
        workspaceId: WS,
        conversationId: "conv_1",
        runId: "run_1",
        server: "search",
        tool: "find",
        ok: true,
        ms: 3,
        reported: true,
      },
      expect.objectContaining({
        server: "acme-mail",
        tool: "send",
        ok: false,
        ms: 7,
        reported: false,
      }),
    ]);
  });

  test("a kernel, identity or platform source call writes none", () => {
    const { callLines } = withLedger();
    const sink = sinkWithPlatformApp();
    runWithRequestContext({ identity: USER, workspaceId: WS, credentialSubject: "run_1" }, () => {
      for (const name of ["nb__search", "tasks__run", "conversations__get", "usage__report"]) {
        sink.emit(engineEvent("tool.done", { ...doneFor(resultWith(undefined)), name }));
      }
    });
    sink.emit(doorCall({ name: "usage__report" }));
    expect(callLines()).toEqual([]);
  });

  test("a held call writes none", () => {
    const { callLines } = withLedger();
    const sink = sinkWithPlatformApp();
    runWithRequestContext({ identity: USER, workspaceId: WS, credentialSubject: "run_1" }, () =>
      sink.emit(
        engineEvent("tool.done", {
          ...doneFor(resultWith(undefined)),
          name: "acme-mail__send",
          held: true as const,
        }),
      ),
    );
    expect(callLines()).toEqual([]);
  });

  test("a run's call the host refused before dispatch writes none; a connector's failure writes one", async () => {
    const { callLines } = withLedger();
    const schema = (name: string): ToolSchema => ({
      name,
      description: name,
      inputSchema: {
        type: "object",
        properties: { to: { type: "string" } },
        required: ["to"],
      },
    });
    const calls: Array<[string, Record<string, unknown>]> = [
      ["nonexistent-connector__send", { to: "a" }],
      ["acme-mail__send", {}],
      ["acme-mail__archive", { to: "a" }],
      ["acme-mail__draft", { to: "a" }],
    ];
    let n = 0;
    const model = createMockModel(() =>
      ++n === 1
        ? {
            content: calls.map(([toolName, input], i) => ({
              type: "tool-call" as const,
              toolCallId: `c${i}`,
              toolName,
              input: JSON.stringify(input),
            })),
          }
        : { content: [{ type: "text", text: "done" }] },
    );
    const dispatched: string[] = [];
    const engine = new AgentEngine(
      model,
      new StaticToolRouter(
        [schema("acme-mail__send"), schema("acme-mail__archive"), schema("acme-mail__draft")],
        (call) => {
          dispatched.push(call.name);
          return { content: textContent("upstream down"), isError: true };
        },
      ),
      sinkWithPlatformApp(),
    );
    const ctx = { identity: USER, workspaceId: WS, credentialSubject: "run_1" };
    await runWithRequestContext(ctx, () =>
      engine.run(
        {
          model: "test-model",
          maxIterations: 3,
          maxInputTokens: 100_000,
          maxOutputTokens: 1_000,
          hooks: {
            beforeToolCall: async (call) => (call.name === "acme-mail__archive" ? null : call),
          },
        },
        "",
        [{ role: "user", content: [{ type: "text", text: "go" }] }],
        [],
      ),
    );
    // Unknown tool, invalid input and a policy denial ran nothing.
    expect(dispatched).toEqual(["acme-mail__draft"]);
    expect(callLines()).toEqual([
      expect.objectContaining({ server: "acme-mail", tool: "draft", ok: false }),
    ]);
  });

  test("a door's mcp or app call writes a direct call line; the shell's writes none", () => {
    const { callLines } = withLedger();
    const sink = sinkWithPlatformApp();
    sink.emit(doorCall({ clientName: "editor" }));
    sink.emit(doorCall({ via: "app", usage: readUsageReport({ [USAGE_META_KEY]: REPORT }) ?? [] }));
    sink.emit(doorCall({ via: "shell" }));
    expect(callLines()).toEqual([
      {
        kind: "call",
        ts: expect.any(String),
        origin: "direct",
        userId: "usr_3",
        workspaceId: WS,
        server: "acme-mail",
        tool: "send",
        ok: true,
        ms: 12,
        reported: false,
        clientName: "editor",
      },
      expect.objectContaining({ origin: "direct", reported: true }),
    ]);
    expect(callLines()[1]).not.toHaveProperty("clientName");
  });

  test("refuses a call with no user or no workspace", () => {
    const { lines } = withLedger();
    const outcome = { ok: true, ms: 1, reported: false };
    recordToolCall("acme-mail__send", outcome);
    recordToolCall("acme-mail__send", outcome, { userId: null, workspaceId: WS });
    recordToolCall("acme-mail__send", outcome, { userId: "usr_1", workspaceId: null });
    runWithRequestContext({ identity: USER }, () => recordToolCall("acme-mail__send", outcome));
    expect(lines()).toEqual([]);
  });
});

describe("a connector's catalog id on its lines", () => {
  const SEARCH = "com.acme/search";
  const outcome = { ok: true, ms: 4, reported: false };

  /**
   * `acme-search` is the workspace's install of the catalog entry, `search` the
   * person's own; anything else was added by URL.
   */
  const catalogIds: ConnectorCatalogIds = (owner, serverName) => {
    if ("workspaceId" in owner) return serverName === "acme-search" ? SEARCH : undefined;
    return owner.userId === USER.id && serverName === "search" ? SEARCH : undefined;
  };

  test("stamps a workspace install and a personal install of one entry alike, and a custom connector not at all", () => {
    const { callLines, toolLines } = withLedger();
    const sink = new MetricsEventSink(createBuiltinSources(), catalogIds);
    runWithRequestContext({ identity: USER, workspaceId: WS, credentialSubject: "run_1" }, () => {
      for (const name of ["acme-search__find", "my_search__find", "acme-mail__send"]) {
        sink.emit(
          engineEvent("tool.done", {
            ...doneFor(resultWith({ [USAGE_META_KEY]: REPORT })),
            name,
          }),
        );
      }
    });
    expect(callLines().map((l) => [l.server, l.connector])).toEqual([
      ["acme-search", SEARCH],
      ["my_search", SEARCH],
      ["acme-mail", undefined],
    ]);
    expect(toolLines().map((l) => [l.server, l.connector])).toEqual([
      ["acme-search", SEARCH],
      ["acme-search", SEARCH],
      ["my_search", SEARCH],
      ["my_search", SEARCH],
      ["acme-mail", undefined],
      ["acme-mail", undefined],
    ]);
    for (const line of callLines().filter((l) => l.server === "acme-mail")) {
      expect(line).not.toHaveProperty("connector");
    }
  });

  test("a catalog connector's first call is stamped as it is written", () => {
    const { callLines } = withLedger();
    runWithRequestContext({ identity: USER, workspaceId: WS }, () =>
      recordToolCall("acme-search__find", outcome, undefined, catalogIds),
    );
    // No wait: the line is on the ledger when the call returns.
    expect(callLines().map((l) => l.connector)).toEqual([SEARCH]);
  });

  test("a door's call is stamped from the door's own user and workspace", () => {
    const { callLines } = withLedger();
    const asked: ConnectorRecordsOwner[] = [];
    const recording: ConnectorCatalogIds = (owner, serverName) => {
      asked.push(owner);
      return catalogIds(owner, serverName);
    };
    recordToolCall("acme-search__find", outcome, { userId: "usr_3", workspaceId: WS }, recording);
    recordToolCall("my_search__find", outcome, { userId: USER.id, workspaceId: WS }, recording);
    expect(asked).toEqual([{ workspaceId: WS }, { userId: USER.id }]);
    expect(callLines().map((l) => [l.connector, l.origin, l.userId])).toEqual([
      [SEARCH, "direct", "usr_3"],
      [SEARCH, "direct", USER.id],
    ]);
  });

  test("attribution comes from the scope the call completed in", () => {
    const { callLines } = withLedger();
    const ctx = {
      identity: USER,
      workspaceId: WS,
      conversationId: "conv_1",
      credentialSubject: "run_1",
      labels: { campaign: "spring" },
    };
    runWithRequestContext(ctx, () =>
      recordToolCall("acme-search__find", outcome, undefined, catalogIds),
    );
    expect(callLines()).toEqual([
      {
        kind: "call",
        ts: expect.any(String),
        origin: "chat",
        userId: USER.id,
        workspaceId: WS,
        conversationId: "conv_1",
        runId: "run_1",
        labels: { campaign: "spring" },
        server: "acme-search",
        connector: SEARCH,
        tool: "find",
        ok: true,
        ms: 4,
        reported: false,
      },
    ]);
  });
});

describe("a connector replaced under the same name", () => {
  const CATALOG_URL = "https://search.acme.example/mcp";
  const SERVER = "com-acme-search";
  const entry = {
    id: "com.acme/search",
    name: "Acme Search",
    description: "",
    url: CATALOG_URL,
    auth: "static",
  } as ConnectorCatalogEntry;
  const ref = (url: string): ConnectorRef => ({
    url,
    serverName: SERVER,
    transport: { type: "streamable-http", auth: { type: "none" } },
    oauthScope: "workspace",
  });

  afterEach(() => setInBandAuthErrorsCatalog(null));

  for (const [analytics, options] of [
    ["off", { enabled: false }],
    ["anonymous", { enabled: true, identify: false }],
  ] as const) {
    test(`stamps the new identity with analytics ${analytics}`, async () => {
      const { callLines } = withLedger();
      setInBandAuthErrorsCatalog(async () => [entry]);
      const telemetry = new PostHogEventSink(
        TelemetryManager.create({
          workDir: mkdtempSync(join(tmpdir(), "nb-tool-usage-telemetry-")),
          clientFactory: () => ({ capture() {}, async shutdown() {} }),
          env: {},
          ...options,
        }),
      );
      let lifecycle: ConnectorLifecycleManager | undefined;
      const ids: ConnectorCatalogIds = (owner, name) => lifecycle?.connectorCatalogId(owner, name);
      telemetry.setConnectorCatalogIds(ids);
      const metrics = new MetricsEventSink(createBuiltinSources(), ids);
      lifecycle = new ConnectorLifecycleManager({
        emit(event) {
          metrics.emit(event);
          telemetry.emit(event);
        },
      });
      const call = () =>
        runWithRequestContext({ identity: USER, workspaceId: WS }, () =>
          metrics.emit(
            engineEvent("tool.done", {
              ...doneFor(resultWith(undefined)),
              name: `${SERVER}__find`,
            }),
          ),
        );

      await lifecycle.seedInstance(SERVER, CATALOG_URL, ref(CATALOG_URL), undefined, WS);
      lifecycle.notifyInstalled(SERVER, WS);
      call();
      // Another server under the same name: not the catalog entry's.
      await lifecycle.seedInstance(
        SERVER,
        "x",
        ref("https://elsewhere.example/mcp"),
        undefined,
        WS,
      );
      lifecycle.notifyInstalled(SERVER, WS);
      call();
      // And the catalog entry's server again.
      await lifecycle.seedInstance(SERVER, CATALOG_URL, ref(CATALOG_URL), undefined, WS);
      call();

      expect(callLines().map((l) => l.connector)).toEqual([entry.id, undefined, entry.id]);
    });
  }
});

describe("a personal connector replaced under the same name", () => {
  const SERVER = "com-acme-search";
  let workDir: string;
  let servers: RemoteMcpFixture[] = [];
  let lifecycle: ConnectorLifecycleManager;

  const mcpServer = () => {
    const server = new Server(
      { name: "acme-search", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler("tools/list", async () => ({ tools: [] }));
    return server;
  };

  afterEach(async () => {
    await lifecycle.uninstallIdentityConnector(USER.id, SERVER, { workDir }).catch(() => {});
    for (const s of servers.splice(0)) s.close();
    setInBandAuthErrorsCatalog(null);
    resetTestCredentialStore();
    rmSync(workDir, { recursive: true, force: true });
  });

  test("stamps its source's catalog id, and not after a custom connector takes the name", async () => {
    workDir = mkdtempSync(join(tmpdir(), "nb-tool-usage-personal-"));
    installTestCredentialStore(workDir);
    servers = [startRemoteMcpServer(mcpServer), startRemoteMcpServer(mcpServer)];
    const [catalogServer, customServer] = servers;
    const entry = {
      id: "com.acme/search",
      name: "Acme Search",
      description: "",
      url: catalogServer?.url,
      auth: "static",
    } as ConnectorCatalogEntry;
    setInBandAuthErrorsCatalog(async () => [entry]);
    lifecycle = new ConnectorLifecycleManager(new NoopEventSink(), true);
    const { callLines } = withLedger();
    const metrics = new MetricsEventSink(createBuiltinSources(), (owner, name) =>
      lifecycle.connectorCatalogId(owner, name),
    );
    const store = new IdentityConnectorStore({ workDir });
    const installAndCall = async (url: string | undefined) => {
      await store.add(USER.id, { url: url ?? "", serverName: SERVER, ui: null });
      expect(await lifecycle.getIdentityConnectorSource(USER.id, SERVER, workDir)).toBeDefined();
      runWithRequestContext({ identity: USER, workspaceId: WS }, () =>
        metrics.emit(
          engineEvent("tool.done", {
            ...doneFor(resultWith(undefined)),
            name: `my_${SERVER}__find`,
          }),
        ),
      );
    };

    await installAndCall(catalogServer?.url);
    await lifecycle.uninstallIdentityConnector(USER.id, SERVER, { workDir });
    // A custom connector added by URL under the same name.
    await installAndCall(customServer?.url);

    expect(callLines().map((l) => [l.server, l.connector])).toEqual([
      [`my_${SERVER}`, entry.id],
      [`my_${SERVER}`, undefined],
    ]);
  });
});
