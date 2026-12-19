/**
 * Tool usage reports at the doors outside a run (ADR-0084): `/mcp/<wsId>`,
 * a task's outcome read through its `tasks/get`, and the shell's REST door.
 * Each records what the call reported in the usage ledger, attributed to the
 * caller and the workspace, and none hands the report to its caller. A call to
 * a connector at `/mcp` writes one call line whether or not it reported, and a
 * task counts once, at its acceptance. A connector installed from the catalog
 * carries the entry's catalog id on its lines, and the report names it by the
 * entry's title.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  type Task,
} from "@modelcontextprotocol/client";
import { TASKS_EXTENSION_ID } from "../../src/api/mcp-modern-tasks.ts";
import { type ServerHandle, startServer } from "../../src/api/server.ts";
import { textContent } from "../../src/engine/content-helpers.ts";
import type { ToolResult } from "../../src/engine/types.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import type { TaskOwnerContext, Tool, ToolSource } from "../../src/tools/types.ts";
import { usageMonthDir, usageMonthOf } from "../../src/usage/paths.ts";
import { USAGE_META_KEY } from "../../src/usage/tool-report.ts";
import type { CallLedgerEntry, ToolUsageLedgerEntry } from "../../src/usage/types.ts";
import { connectorListCatalogs } from "../helpers/connector-list-catalog.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { MCP_PROTOCOL_VERSION } from "../helpers/mcp-client.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

const SOURCE = "metered";
const CLIENT = "usage-client";

const REPORT = {
  items: [
    {
      meter: "search.request",
      quantity: "1",
      unit: "request",
      status: "final",
      cost: { amount: "0.005", unit: "USD" },
    },
    { meter: "search.result", quantity: "10", unit: "result", status: "estimated" },
  ],
};

/** A source whose results carry a usage report, inline and as a task's outcome. */
class MeteredSource implements ToolSource {
  readonly name = SOURCE;
  private readonly tasks = new Map<string, { task: Task; result: CallToolResult }>();

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  async tools(): Promise<Tool[]> {
    return [
      {
        name: `${SOURCE}__search`,
        description: "Searches",
        inputSchema: { type: "object", properties: { tag: { type: "string" } } },
        source: `mcp:${SOURCE}`,
      },
      {
        name: `${SOURCE}__research`,
        description: "Researches, as a task",
        inputSchema: { type: "object", properties: {} },
        source: `mcp:${SOURCE}`,
        execution: { taskSupport: "optional" },
      },
    ];
  }

  async execute(tool: string): Promise<ToolResult> {
    return {
      content: textContent(`${tool}: done`),
      isError: false,
      _meta: { [USAGE_META_KEY]: REPORT, keep: "mine" },
    };
  }

  async startToolAsTask(
    _tool: string,
    _args: Record<string, unknown>,
    _opts: { ownerContext: TaskOwnerContext },
  ): Promise<{ task: Task }> {
    const now = new Date().toISOString();
    const task: Task = {
      taskId: `job-${crypto.randomUUID()}`,
      status: "completed",
      createdAt: now,
      lastUpdatedAt: now,
      ttl: 60_000,
    };
    this.tasks.set(task.taskId, {
      task,
      result: {
        content: [{ type: "text", text: "researched" }],
        _meta: { [USAGE_META_KEY]: REPORT },
      },
    });
    return { task };
  }

  async getTaskStatus(taskId: string): Promise<Task> {
    const held = this.tasks.get(taskId);
    if (!held) throw new Error("not found");
    return held.task;
  }

  async awaitToolTaskResult(taskId: string): Promise<CallToolResult> {
    const held = this.tasks.get(taskId);
    if (!held) throw new Error("not found");
    return held.result;
  }

  taskToolName(): string {
    return "research";
  }

  async cancelTask(taskId: string): Promise<Task> {
    return this.getTaskStatus(taskId);
  }
}

const QUIET = "acme-mail";

/** A connector that never reports usage. */
class QuietSource implements ToolSource {
  readonly name = QUIET;
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async tools(): Promise<Tool[]> {
    return [
      {
        name: `${QUIET}__send`,
        description: "Sends",
        inputSchema: { type: "object", properties: {} },
        source: `mcp:${QUIET}`,
      },
    ];
  }
  async execute(): Promise<ToolResult> {
    return { content: textContent("sent"), isError: false };
  }
}

/** A catalog entry, installed as a catalog install names it. */
const CATALOG_ID = "com.acme/search";
const CATALOG_URL = "https://search.acme.test/mcp";
const INSTALLED = "com-acme-search";

const CATALOG_YAML = `servers:
  - name: ${CATALOG_ID}
    title: Acme Search
    description: Searches
    version: "1.0.0"
    remotes:
      - type: streamable-http
        url: ${CATALOG_URL}
    _meta:
      ai.nimblebrain/connector:
        auth: dcr
`;

/** The catalog entry's server, answering in-process under its install name. */
class CatalogSource implements ToolSource {
  readonly name = INSTALLED;
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async execute(): Promise<ToolResult> {
    return { content: textContent("found"), isError: false };
  }
  async tools(): Promise<Tool[]> {
    return [
      {
        name: `${INSTALLED}__find`,
        description: "Finds",
        inputSchema: { type: "object", properties: {} },
        source: `mcp:${INSTALLED}`,
      },
    ];
  }
}

let runtime: Runtime;
let handle: ServerHandle;
let workDir: string;

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "nb-tool-usage-doors-"));
  const catalogDir = join(workDir, "catalog");
  mkdirSync(catalogDir, { recursive: true });
  writeFileSync(join(catalogDir, "acme.yaml"), CATALOG_YAML);
  runtime = await Runtime.start({
    catalogs: connectorListCatalogs(catalogDir),
    identityProvider: devProvider,
    languageModel: createEchoModel(),
    logging: { disabled: true },
    workDir,
  });
  await provisionTestWorkspace(runtime);
  runtime.getRegistryForWorkspace(TEST_WORKSPACE_ID).addSource(new MeteredSource());
  runtime.getRegistryForWorkspace(TEST_WORKSPACE_ID).addSource(new QuietSource());
  // Installed at the catalog entry's URL, as a catalog connector is.
  runtime.getRegistryForWorkspace(TEST_WORKSPACE_ID).addSource(new CatalogSource());
  await runtime
    .getLifecycle()
    .seedInstance(
      INSTALLED,
      CATALOG_URL,
      { url: CATALOG_URL, serverName: INSTALLED },
      undefined,
      TEST_WORKSPACE_ID,
    );
  handle = startServer({ runtime, port: 0 });
});

afterAll(async () => {
  handle.stop(true);
  await runtime.shutdown();
  rmSync(workDir, { recursive: true, force: true });
});

/** Every ledger line this month, across shards. */
function ledgerLines(): (ToolUsageLedgerEntry | CallLedgerEntry)[] {
  const dir = usageMonthDir(workDir, usageMonthOf(new Date()));
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) =>
      readFileSync(join(dir, f), "utf-8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as ToolUsageLedgerEntry | CallLedgerEntry),
    );
}

/** Every tool line in the ledger this month. */
function toolLines(): ToolUsageLedgerEntry[] {
  return ledgerLines().filter((l): l is ToolUsageLedgerEntry => l.kind === "tool");
}

/** Every call line in the ledger this month for one tool. */
function callLines(tool: string): CallLedgerEntry[] {
  return ledgerLines().filter((l): l is CallLedgerEntry => l.kind === "call" && l.tool === tool);
}

/** One 2026-07-28 request at `/mcp/<wsId>`; the raw body text and its parsed message. */
async function mcpPost(
  method: string,
  params: Record<string, unknown>,
  optIn = false,
): Promise<{ text: string; body: { result?: Record<string, unknown>; error?: unknown } }> {
  const name = (params.name ?? params.taskId) as string | undefined;
  const res = await fetch(`http://localhost:${handle.port}/mcp/${TEST_WORKSPACE_ID}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name !== undefined ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: MCP_PROTOCOL_VERSION,
          [CLIENT_INFO_META_KEY]: { name: CLIENT, version: "1.0.0" },
          [CLIENT_CAPABILITIES_META_KEY]: optIn ? { extensions: { [TASKS_EXTENSION_ID]: {} } } : {},
        },
      },
    }),
  });
  const text = await res.text();
  const json = text.startsWith("{") ? text : (text.match(/^data: (.*)$/m)?.[1] ?? "{}");
  return { text, body: JSON.parse(json) };
}

/** The lines recorded for one tool since `before` lines existed. */
function newLines(before: number, tool: string): ToolUsageLedgerEntry[] {
  return toolLines()
    .slice(before)
    .filter((l) => l.tool === tool);
}

describe("/mcp/<wsId>", () => {
  it("records a call's report with the client's name, and answers without it", async () => {
    const before = toolLines().length;
    const { text, body } = await mcpPost("tools/call", {
      name: `${SOURCE}__search`,
      arguments: { tag: "mcp" },
    });

    expect(body.result?.content).toEqual([{ type: "text", text: "search: done" }]);
    expect(text).not.toContain(USAGE_META_KEY);

    const lines = newLines(before, "search");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      kind: "tool",
      workspaceId: TEST_WORKSPACE_ID,
      server: SOURCE,
      tool: "search",
      meter: "search.request",
      quantity: "1",
      cost: { amount: "0.005", unit: "USD" },
      clientName: CLIENT,
      origin: "direct",
    });
    expect(lines[0]?.userId).toBeTruthy();
    expect(lines[1]).toMatchObject({ meter: "search.result", status: "estimated" });
    expect(callLines("search").at(-1)).toMatchObject({
      server: SOURCE,
      ok: true,
      reported: true,
      clientName: CLIENT,
      origin: "direct",
    });
  });

  it("writes a call line for a connector that reports nothing", async () => {
    const before = callLines("send").length;
    const { body } = await mcpPost("tools/call", { name: `${QUIET}__send`, arguments: {} });
    expect(body.result?.content).toEqual([{ type: "text", text: "sent" }]);

    const lines = callLines("send").slice(before);
    expect(lines).toEqual([
      {
        kind: "call",
        ts: expect.any(String),
        origin: "direct",
        userId: expect.any(String),
        workspaceId: TEST_WORKSPACE_ID,
        server: QUIET,
        tool: "send",
        ok: true,
        ms: expect.any(Number),
        reported: false,
        clientName: CLIENT,
      },
    ]);
    expect(toolLines().filter((l) => l.server === QUIET)).toEqual([]);
  });

  it("writes no call line for a call refused before dispatch", async () => {
    const owner = { scope: "workspace" as const, wsId: TEST_WORKSPACE_ID };
    const before = ledgerLines().filter((l) => l.kind === "call").length;
    await mcpPost("tools/call", { name: "nonexistent-connector__send", arguments: {} });
    await runtime.getPermissionStore().setConnector(owner, QUIET, { send: "disallow" });
    try {
      const { body } = await mcpPost("tools/call", { name: `${QUIET}__send`, arguments: {} });
      expect(body.result?.isError).toBe(true);
    } finally {
      await runtime.getPermissionStore().setConnector(owner, QUIET, { send: "allow" });
    }
    expect(ledgerLines().filter((l) => l.kind === "call")).toHaveLength(before);
  });

  it("never returns a task's report from tasks/get, and records it once however often it is polled", async () => {
    const created = await mcpPost(
      "tools/call",
      { name: `${SOURCE}__research`, arguments: {} },
      true,
    );
    expect(created.body.result?.resultType).toBe("task");
    // The acceptance carried no report, so nothing is recorded yet.
    expect(newLines(0, "research")).toHaveLength(0);

    const taskId = String(created.body.result?.taskId);
    for (let i = 0; i < 3; i++) {
      const got = await mcpPost("tasks/get", { taskId });
      expect(got.body.result?.status).toBe("completed");
      expect(got.body.result?.result).toEqual({ content: [{ type: "text", text: "researched" }] });
      expect(got.text).not.toContain(USAGE_META_KEY);
    }

    const lines = newLines(0, "research");
    expect(lines).toHaveLength(2);
    // One call, at the task's acceptance; the polls add its report, not calls.
    expect(callLines("research")).toHaveLength(1);
    expect(callLines("research")[0]).toMatchObject({ server: SOURCE, origin: "direct" });
    expect(lines[0]).toMatchObject({
      server: SOURCE,
      tool: "research",
      workspaceId: TEST_WORKSPACE_ID,
      clientName: CLIENT,
      origin: "direct",
    });
  });
});

describe("REST door", () => {
  it("records a shell call's report, and answers without it", async () => {
    const before = toolLines().length;
    const callsBefore = callLines("search").length;
    const res = await fetch(
      `http://localhost:${handle.port}/v1/workspaces/${TEST_WORKSPACE_ID}/tools/call`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ server: SOURCE, tool: "search", arguments: { tag: "rest" } }),
      },
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(USAGE_META_KEY);

    const lines = newLines(before, "search");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      server: SOURCE,
      workspaceId: TEST_WORKSPACE_ID,
      origin: "direct",
    });
    expect(lines[0]?.userId).toBeTruthy();
    expect(lines[0]).not.toHaveProperty("clientName");
    // The shell's own calls are UI plumbing: no call line.
    expect(callLines("search")).toHaveLength(callsBefore);
  });
});

describe("a catalog connector", () => {
  it("carries its catalog id on its call line, and the report names it by its title", async () => {
    const { body } = await mcpPost("tools/call", { name: `${INSTALLED}__find`, arguments: {} });
    expect(body.result?.isError).toBeFalsy();
    // The connector's first line waits for its catalog lookup, which may
    // settle after the answer.
    for (let i = 0; i < 100 && callLines("find").length === 0; i++) await Bun.sleep(10);
    expect(callLines("find").at(-1)).toMatchObject({
      server: INSTALLED,
      connector: CATALOG_ID,
      origin: "direct",
    });
    // A connector added by URL carries none.
    for (const line of callLines("send")) expect(line).not.toHaveProperty("connector");

    const report = await mcpPost("tools/call", { name: "usage__report", arguments: {} });
    const out = report.body.result?.structuredContent as {
      calls: { server: string; connector?: string; title: string }[];
    };
    expect(out.calls).toContainEqual(
      expect.objectContaining({ server: INSTALLED, connector: CATALOG_ID, title: "Acme Search" }),
    );
    expect(out.calls).toContainEqual(expect.objectContaining({ server: QUIET, title: QUIET }));
  });
});
