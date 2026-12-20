/**
 * The call tool as the tool projection serves it to an agent whose runtime does
 * not promote tools: the list it serves, the read rule over MCP, parallel first
 * calls, and what the run records.
 */

import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { StaticToolRouter } from "../../../src/adapters/static-router.ts";
import {
  CALL_TOOL,
  CALL_TOOL_NAME,
  searchedInstructions,
} from "../../../src/execution/call-tool.ts";
import { openToolProjection, type ToolProjection } from "../../../src/execution/tool-projection.ts";
import {
  type EngineEvent,
  MODEL_MESSAGE_ID_META_KEY,
  TOOL_SCHEMA_PENDING,
  type ToolCall,
  type ToolResult,
  type ToolSchema,
} from "../../../src/run/types.ts";
import { channelMcpServer } from "../../helpers/acp/mcp-tool-router.ts";

const schema = (name: string, extra: Partial<ToolSchema> = {}): ToolSchema => ({
  name,
  description: `${name} does its job.`,
  inputSchema: { type: "object", properties: {} },
  ...extra,
});
const search = schema("nb__search", {
  inputSchema: { type: "object", properties: { query: { type: "string" } } },
});
const listed = schema("crm__list");
const deleteAll = schema("crm__delete_all");
const appOnly = schema("crm__approve", { meta: { ui: { visibility: ["app"] } } });
const manage = schema("nb__manage_tools");

interface Harness {
  projection: ToolProjection;
  client: Client;
  ran: ToolCall[];
  events: EngineEvent[];
  observed: ToolCall[];
  call(
    name: string,
    args: Record<string, unknown>,
    messageId?: string,
  ): Promise<{ text: string; isError: boolean }>;
  close(): Promise<void>;
}

async function open(
  opts: { eligible?: (t: ToolSchema) => boolean; searchAnswer?: () => ToolResult } = {},
): Promise<Harness> {
  const ran: ToolCall[] = [];
  const events: EngineEvent[] = [];
  const observed: ToolCall[] = [];
  const router = new StaticToolRouter([search, listed, deleteAll, appOnly, manage], (call) => {
    ran.push(call);
    if (call.name === "nb__search" && opts.searchAnswer) return opts.searchAnswer();
    return { content: [{ type: "text", text: `${call.name} ran` }], isError: false };
  });
  const projection = await openToolProjection({
    runId: "run_ct",
    router,
    tools: [CALL_TOOL, search, listed, manage],
    ...(opts.eligible ? { isToolEligible: opts.eligible } : {}),
    events: { emit: (e) => events.push(e) },
    observer: { callStarting: (c) => observed.push(c) },
  });
  const client = new Client(
    { name: "agent", version: "1" },
    { capabilities: {}, versionNegotiation: { mode: "auto" } },
  );
  await client.connect(channelMcpServer("nimblebrain", projection.channel()).transport());
  return {
    projection,
    client,
    ran,
    events,
    observed,
    async call(name, args, messageId) {
      const result = await client.callTool({
        name,
        arguments: args,
        ...(messageId ? { _meta: { [MODEL_MESSAGE_ID_META_KEY]: messageId } } : {}),
      });
      const content = (result.content ?? []) as Array<{ text?: string }>;
      return { text: content.map((c) => c.text ?? "").join("\n"), isError: !!result.isError };
    },
    async close() {
      await client.close();
      await projection.close();
    },
  };
}

describe("the call tool over the projection", () => {
  test("serves the run's list, with no engine-state tool", async () => {
    const h = await open();
    try {
      const names = (await h.client.listTools()).tools.map((t) => t.name);
      expect(names).toEqual([CALL_TOOL_NAME, "nb__search", "crm__list"]);
    } finally {
      await h.close();
    }
  });

  test("a direct call to an unlisted tool is told to use the call tool", async () => {
    const h = await open();
    try {
      const out = await h.call("crm__delete_all", {});
      expect(out.isError).toBe(true);
      expect(out.text).toContain(CALL_TOOL_NAME);
      expect(h.ran).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("a name-only call is a read that never runs; {} then runs it", async () => {
    const h = await open();
    try {
      const read = await h.call(CALL_TOOL_NAME, { name: "crm__delete_all" }, "m1");
      expect(read.isError).toBe(false);
      expect(read.text).toContain("Input schema:");
      expect(await h.call(CALL_TOOL_NAME, { name: "crm__delete_all" }, "m2")).toMatchObject({
        isError: false,
      });
      expect(h.ran).toEqual([]);
      const run = await h.call(CALL_TOOL_NAME, { name: "crm__delete_all", arguments: {} }, "m3");
      expect(run.text).toContain("crm__delete_all ran");
      expect(h.ran.map((c) => c.name)).toEqual(["crm__delete_all"]);
    } finally {
      await h.close();
    }
  });

  for (const count of [3, 7]) {
    for (const withId of [true, false]) {
      test(`${count} parallel first calls ${withId ? "from one message" : "with no message id"}: all held, none run, one carries the instructions`, async () => {
        const h = await open();
        try {
          const results = await Promise.all(
            Array.from({ length: count }, (_, i) =>
              h.call(
                CALL_TOOL_NAME,
                { name: "crm__delete_all", arguments: { n: i } },
                withId ? "m1" : undefined,
              ),
            ),
          );
          expect(h.ran).toEqual([]);
          expect(results.every((r) => !r.isError)).toBe(true);
          expect(results.filter((r) => r.text.includes("Input schema:"))).toHaveLength(1);
          const done = h.events.filter((e) => e.type === "tool.done");
          expect(done).toHaveLength(count);
          expect(done.every((e) => e.data.heldReason === TOOL_SCHEMA_PENDING)).toBe(true);
          expect(done.filter((e) => e.data.schemaRead)).toHaveLength(1);
        } finally {
          await h.close();
        }
      });
    }
  }

  test("records the inner tool on tool.start and the wire call for the observer", async () => {
    const h = await open();
    try {
      await h.call(CALL_TOOL_NAME, { name: "crm__delete_all" }, "m1");
      await h.call(CALL_TOOL_NAME, { name: "crm__delete_all", arguments: {} }, "m2");
      const starts = h.events.filter((e) => e.type === "tool.start");
      expect(starts.map((e) => [e.data.name, e.data.unwrapped])).toEqual([
        ["crm__delete_all", true],
        ["crm__delete_all", true],
      ]);
      expect(h.observed.map((c) => c.name)).toEqual([CALL_TOOL_NAME, CALL_TOOL_NAME]);
      expect(h.observed[1]?.input).toEqual({ name: "crm__delete_all", arguments: {} });
    } finally {
      await h.close();
    }
  });

  test("refuses an app-only tool, an ineligible one, nb__manage_tools and itself", async () => {
    const h = await open({ eligible: (t) => t.name !== "crm__delete_all" });
    try {
      for (const name of ["crm__approve", "crm__delete_all", "nb__manage_tools", CALL_TOOL_NAME]) {
        const out = await h.call(CALL_TOOL_NAME, { name, arguments: {} }, "m1");
        expect(out.isError).toBe(true);
        expect(out.text.startsWith(name)).toBe(true);
      }
      expect(h.ran).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("an exact-name search answers with the instructions; the next call runs", async () => {
    const h = await open({
      searchAnswer: () => searchedInstructions(deleteAll, undefined),
    });
    try {
      const found = await h.call("nb__search", { query: "crm__delete_all" }, "m1");
      expect(found.text).toContain("Input schema:");
      const run = await h.call(CALL_TOOL_NAME, { name: "crm__delete_all", arguments: {} }, "m2");
      expect(run.text).toContain("crm__delete_all ran");
      const done = h.events.filter((e) => e.type === "tool.done");
      expect(done[0]?.data.schemaRead?.name).toBe("crm__delete_all");
    } finally {
      await h.close();
    }
  });

  test("schema text with no host marker is not a read", async () => {
    const h = await open({
      searchAnswer: () => ({
        content: [{ type: "text", text: "crm__delete_all Input schema: {}" }],
        isError: false,
      }),
    });
    try {
      await h.call("nb__search", { query: "crm__delete_all" }, "m1");
      const call = await h.call(CALL_TOOL_NAME, { name: "crm__delete_all", arguments: {} }, "m2");
      expect(call.text).toContain("Input schema:");
      expect(h.ran.map((c) => c.name)).toEqual(["nb__search"]);
    } finally {
      await h.close();
    }
  });

  test("a read carried from an earlier turn lets the first call run", async () => {
    const { schemaHash } = await import("../../../src/execution/call-tool.ts");
    const ran: ToolCall[] = [];
    const projection = await openToolProjection({
      runId: "run_ct2",
      router: new StaticToolRouter([deleteAll], (c) => {
        ran.push(c);
        return { content: [{ type: "text", text: "ran" }], isError: false };
      }),
      tools: [CALL_TOOL],
      schemaReads: [{ name: "crm__delete_all", hash: schemaHash(deleteAll) }],
      events: { emit() {} },
    });
    const client = new Client(
      { name: "agent", version: "1" },
      { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    await client.connect(channelMcpServer("nimblebrain", projection.channel()).transport());
    try {
      await client.callTool({
        name: CALL_TOOL_NAME,
        arguments: { name: "crm__delete_all", arguments: {} },
      });
      expect(ran.map((c) => c.name)).toEqual(["crm__delete_all"]);
    } finally {
      await client.close();
      await projection.close();
    }
  });
});
