/**
 * The host asks every `tools/call` for a usage report (ADR-0084), on every wire
 * `McpSource` sends one on: inline, inline for an outside client, the
 * 2026-07-28 task wire, and the 2025-era inline task client the `/mcp` door's
 * task calls use on such a connection. The ask sits beside whatever `_meta`
 * the call already carries.
 */

import { describe, expect, it } from "bun:test";
import { CLIENT_CAPABILITIES_META_KEY, type Client } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { McpSource } from "../../src/tools/mcp-source.ts";
import {
  inlineTaskClient,
  TASKS_EXTENSION_ID,
  type TaskCallParams,
  type TaskClient,
} from "../../src/tools/mcp-task-client.ts";
import { USAGE_META_KEY } from "../../src/usage/tool-report.ts";
import { mcpSourceInternals } from "../helpers/mcp-source-internals.ts";
import { stub } from "../helpers/stub.ts";

const ASK = { [USAGE_META_KEY]: {} };
const OWNER = { workspaceId: "ws_0002ee92e8791c13", identityId: "user_1" };
const ANSWER: CallToolResult = { content: [{ type: "text", text: "ok" }] };

function sourceWith(
  era: "modern" | "legacy",
  client: Partial<Client>,
  taskClient?: TaskClient,
): McpSource {
  const source = new McpSource(
    "test",
    { type: "remote", url: new URL("http://localhost:0/mcp") },
    { emit: () => {} },
  );
  const internals = mcpSourceInternals(source);
  internals.client = stub<Client>({ close: async () => {}, ...client });
  internals.protocolEra = era;
  if (taskClient) internals.taskClient = taskClient;
  internals.cachedTools = [
    { name: "test__do_work", description: "", inputSchema: {}, source: "mcp:test" },
  ];
  return source;
}

describe("the usage ask", () => {
  it("goes on an inline call", async () => {
    const sent: unknown[] = [];
    const source = sourceWith("legacy", {
      getServerCapabilities: () => ({ tools: {} }),
      callTool: async (params) => {
        sent.push(params._meta);
        return ANSWER;
      },
    });
    await source.execute("do_work", {});
    expect(sent).toEqual([ASK]);
  });

  it("goes on an inline call made for an outside client, beside its capabilities", async () => {
    const sent: Record<string, unknown>[] = [];
    const source = sourceWith("legacy", {
      getServerCapabilities: () => ({ tools: {} }),
      callTool: async (params) => {
        sent.push(params._meta as Record<string, unknown>);
        return ANSWER;
      },
    });
    await source.execute("do_work", {}, undefined, { caller: { capabilities: {} } });
    expect(sent[0]?.[USAGE_META_KEY]).toEqual({});
    expect(sent[0]?.[CLIENT_CAPABILITIES_META_KEY]).toEqual({});
  });

  it("goes on a call over the task wire", async () => {
    const sent: TaskCallParams[] = [];
    const taskClient: TaskClient = {
      async *callToolStream(params) {
        sent.push(params);
        const now = new Date().toISOString();
        yield {
          type: "taskCreated",
          task: { taskId: "t1", status: "working", ttl: 1000, createdAt: now, lastUpdatedAt: now },
        };
        yield { type: "result", result: ANSWER };
      },
      getTask: () => Promise.reject(new Error("unused")),
    };
    const source = sourceWith(
      "modern",
      { getServerCapabilities: () => ({ extensions: { [TASKS_EXTENSION_ID]: {} } }) },
      taskClient,
    );
    await source.execute("do_work", {});
    await source.startToolAsTask("do_work", {}, { ownerContext: OWNER });
    expect(sent.map((p) => p._meta)).toEqual([ASK, ASK]);
  });

  it("goes on a 2025-era connection's inline task, the /mcp door's task call there", async () => {
    const sent: unknown[] = [];
    const callTool = async (params: TaskCallParams) => {
      sent.push(params._meta);
      return ANSWER;
    };
    const source = sourceWith(
      "legacy",
      { getServerCapabilities: () => ({ tools: {} }) },
      inlineTaskClient(callTool),
    );
    const start = await source.startToolAsTask("do_work", {}, { ownerContext: OWNER });
    await source.awaitToolTaskResult(start.task.taskId, { ownerContext: OWNER });
    expect(sent).toEqual([ASK]);
    expect(source.taskToolName(start.task.taskId, { ownerContext: OWNER })).toBe("do_work");
  });
});

describe("the report", () => {
  it("reaches the engine on a connector's result: the key is not host-owned", async () => {
    const report = {
      items: [{ meter: "page.render", quantity: "2", unit: "page", status: "final" }],
    };
    const source = sourceWith("legacy", {
      getServerCapabilities: () => ({ tools: {} }),
      callTool: async () => ({ ...ANSWER, _meta: { [USAGE_META_KEY]: report } }),
    });
    const result = await source.execute("do_work", {});
    expect(result._meta?.[USAGE_META_KEY]).toEqual(report);
  });
});
