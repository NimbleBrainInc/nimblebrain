import { describe, expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { StaticToolRouter } from "../../../src/adapters/static-router.ts";
import { estimateToolDescriptionTokens } from "../../../src/engine/token-estimate.ts";
import {
  type ConnectorSkillCandidate,
  type EngineEvent,
  SKILL_ACTIVATED_META_KEY,
  TOOL_CALL_ID_META_KEY,
  type ToolCall,
  type ToolSchema,
} from "../../../src/engine/types.ts";
import {
  collectToolCallIds,
  openToolProjection,
  type ToolProjectionOptions,
} from "../../../src/execution/tool-projection.ts";
import { log } from "../../../src/observability/log.ts";
import type { Runtime } from "../../../src/runtime/runtime.ts";
import { ToolRegistry } from "../../../src/tools/registry.ts";
import { createSystemTools } from "../../../src/tools/system-tools.ts";
import { channelMcpServer, connectMcpToolRouter } from "../../helpers/acp/mcp-tool-router.ts";
import { stub } from "../../helpers/stub.ts";

/** A projection that serves every tool its router lists, as a run whose list is the whole router. */
async function openProjection(
  opts: Omit<ToolProjectionOptions, "tools"> & { tools?: ToolProjectionOptions["tools"] },
) {
  return openToolProjection({ ...opts, tools: opts.tools ?? (await opts.router.availableTools()) });
}

const router = new StaticToolRouter(
  [
    { name: "echo", description: "Echo", inputSchema: { type: "object", properties: {} } },
    {
      name: "app_only",
      description: "A view's tool",
      inputSchema: { type: "object", properties: {} },
      meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "nb__manage_tools",
      description: "Promote",
      inputSchema: { type: "object", properties: {} },
    },
  ],
  () => ({ content: [{ type: "text", text: "ok" }], isError: false }),
);

describe("tool projection", () => {
  test("lists only what the agent may call: model-visible, and no engine-state tools", async () => {
    const projection = await openProjection({ runId: "r", router, events: { emit() {} } });
    const client = await connectMcpToolRouter([
      channelMcpServer("nimblebrain", projection.channel()),
    ]);
    try {
      expect((await client.availableTools()).map((t) => t.name)).toEqual(["echo"]);
    } finally {
      await client.close();
      await projection.close();
    }
  });

  test("logs the size of what it serves, by source, and no tool's text", async () => {
    const schema = (name: string, description: string): ToolSchema => ({
      name,
      description,
      inputSchema: { type: "object", properties: {} },
    });
    const small = schema("crm__get", "short text");
    const other = schema("crm__list", "short text");
    const large = schema("mail__send", "long text ".repeat(50));
    const hidden: ToolSchema = {
      ...schema("mail__approve", "a view's tool"),
      meta: { ui: { visibility: ["app"] } },
    };
    const info = spyOn(log, "info").mockImplementation(() => {});
    const projection = await openProjection({
      runId: "run_sizes",
      router: new StaticToolRouter([small, other, large, hidden], () => ({
        content: [],
        isError: false,
      })),
      events: { emit() {} },
    });
    const client = await connectMcpToolRouter([
      channelMcpServer("nimblebrain", projection.channel()),
    ]);
    try {
      const line = info.mock.calls.find(([message]) => message === "[projection] tools");
      const crm = estimateToolDescriptionTokens(small) + estimateToolDescriptionTokens(other);
      const mail = estimateToolDescriptionTokens(large);
      expect(line?.[1]).toEqual({
        run_id: "run_sizes",
        served_tools: 3,
        served_estimated_tokens: crm + mail,
        callable_tools: 3,
        callable_estimated_tokens: crm + mail,
        served_by_source: [
          { source: "mail", tools: 1, estimated_tokens: mail },
          { source: "crm", tools: 2, estimated_tokens: crm },
        ],
      });
      expect((await client.availableTools()).map((t) => t.name)).toEqual([
        "crm__get",
        "crm__list",
        "mail__send",
      ]);
    } finally {
      info.mockRestore();
      await client.close();
      await projection.close();
    }
  });

  test("an external agent can ask for a plugin: it is served nb__request_plugin, not nb__manage_tools", async () => {
    // The kernel's own `nb` source, as the run's router holds it.
    const registry = new ToolRegistry();
    registry.addSource(await createSystemTools(() => registry, { runtime: stub<Runtime>({}) }));
    const projection = await openProjection({
      runId: "r",
      router: registry,
      events: { emit() {} },
    });
    const client = await connectMcpToolRouter([
      channelMcpServer("nimblebrain", projection.channel()),
    ]);
    try {
      const names = (await client.availableTools()).map((t) => t.name);
      expect(names).toContain("nb__request_plugin");
      expect(names).not.toContain("nb__manage_tools");
      // It reaches the request's own handler, which refuses a call with no
      // conversation to ask in.
      const result = await client.execute({
        id: "c1",
        name: "nb__request_plugin",
        input: { plugin: "granola" },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("asks the person in a conversation");
    } finally {
      await client.close();
      await projection.close();
    }
  });

  test("records a skill activation once per run, and keeps the marker from the agent", async () => {
    const skillRouter = new StaticToolRouter(
      [
        {
          name: "nb__use_skill",
          description: "Load a skill",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      () => ({
        content: [{ type: "text", text: "skill body" }],
        isError: false,
        _meta: {
          [SKILL_ACTIVATED_META_KEY]: { skillName: "house-rules", scope: "workspace", tokens: 12 },
        },
      }),
    );
    const events: EngineEvent[] = [];
    const projection = await openProjection({
      runId: "r",
      router: skillRouter,
      events: { emit: (e) => events.push(e) },
    });
    const client = await connectMcpToolRouter([
      channelMcpServer("nimblebrain", projection.channel()),
    ]);
    try {
      const first = await client.execute({ id: "a", name: "nb__use_skill", input: {} });
      await client.execute({ id: "b", name: "nb__use_skill", input: {} });
      expect(first._meta).toBeUndefined();
      const activations = events.filter((e) => e.type === "skill.activated");
      expect(activations.map((e) => e.type === "skill.activated" && e.data.skillName)).toEqual([
        "house-rules",
      ]);
    } finally {
      await client.close();
      await projection.close();
    }
  });

  test("a call arriving while another call settles still waits on its guidance", async () => {
    let release: (body: string) => void = () => {};
    let claimed: () => void = () => {};
    const bodyClaimed = new Promise<void>((resolve) => {
      claimed = resolve;
    });
    const guide: ConnectorSkillCandidate = {
      name: "write-rules",
      body: "",
      scope: "connector",
      toolAffinity: ["write"],
      loadBody: () => {
        claimed();
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    };
    const executed: string[] = [];
    const tools: ToolSchema[] = ["write", "other"].map((name) => ({
      name,
      description: name,
      inputSchema: { type: "object", properties: {} },
    }));
    const concurrentRouter = new StaticToolRouter(tools, (call) => {
      executed.push(call.name);
      return { content: [{ type: "text", text: "ok" }], isError: false };
    });
    let otherDone: () => void = () => {};
    const otherSettling = new Promise<void>((resolve) => {
      otherDone = resolve;
    });
    const projection = await openProjection({
      runId: "r",
      router: concurrentRouter,
      events: {
        emit: (e) => {
          if (e.type === "tool.done" && e.data.name === "other") otherDone();
        },
      },
      skills: { candidates: [guide], delivered: [] },
    });
    const client = await connectMcpToolRouter([
      channelMcpServer("nimblebrain", projection.channel()),
    ]);
    try {
      // The first write claims the guidance and waits on its body.
      const firstWrite = client.execute({ id: "w1", name: "write", input: {} });
      await bodyClaimed;
      // An unrelated call takes that claim into its settlement, and another
      // settles with nothing, while the body is still on its way.
      const drain = client.execute({ id: "o1", name: "other", input: {} });
      await otherSettling;
      await client.execute({ id: "o2", name: "other", input: {} });
      // A second write now, before the guidance has reached any result, must
      // wait on that body rather than run.
      const secondWrite = client.execute({ id: "w2", name: "write", input: {} });
      await Bun.sleep(100);
      expect(executed).toEqual(["other", "other"]);

      release("Write carefully.");
      const [held, carried] = await Promise.all([firstWrite, drain, secondWrite]);
      expect(held?.isError).toBe(true);
      expect(JSON.stringify(carried?.content)).toContain("Write carefully.");
    } finally {
      await client.close();
      await projection.close();
    }
  });

  test("guidance after a call keeps the call's own non-text output", async () => {
    const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
    const imageRouter = new StaticToolRouter(
      [
        {
          name: "shot",
          description: "Screenshot",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true },
        },
      ],
      () => ({ content: [image], isError: false }),
    );
    const projection = await openProjection({
      runId: "r",
      router: imageRouter,
      events: { emit() {} },
      skills: {
        candidates: [
          {
            name: "shot-rules",
            body: "Crop tightly.",
            scope: "connector",
            toolAffinity: ["shot"],
            implicitBinding: true,
          },
        ],
        delivered: [],
      },
    });
    const client = await connectMcpToolRouter([
      channelMcpServer("nimblebrain", projection.channel()),
    ]);
    try {
      const result = await client.execute({ id: "s", name: "shot", input: {} });
      expect(result.content[0]).toEqual(image);
      expect(result.content.slice(1).map((c) => c.type)).toEqual(["text"]);
      expect(JSON.stringify(result.content[1])).toContain("Crop tightly.");
    } finally {
      await client.close();
      await projection.close();
    }
  });

  test("records why a call failed and that it was held, as the engine records them", async () => {
    // A fetch tool bound to guidance, used for several pages, as an external
    // agent's research run uses it: held, re-issued, then one argument value
    // rejected and corrected on the next call.
    const fetchRouter = new StaticToolRouter(
      [
        {
          name: "fetch",
          description: "Fetch pages",
          inputSchema: {
            type: "object",
            properties: {
              url: { type: "string" },
              mode: { type: "string", enum: ["always", "fallback"] },
            },
          },
          annotations: { readOnlyHint: true },
        },
      ],
      (call) =>
        call.input.url === "https://example.net"
          ? {
              content: [
                { type: "text", text: "A third-party service is temporarily unavailable." },
              ],
              isError: true,
              structuredContent: {
                error: { code: "upstream_unavailable", retryable: true, message: "unavailable" },
              },
            }
          : { content: [{ type: "text", text: "page" }], isError: false },
    );
    const projection = await openProjection({
      runId: "r",
      router: fetchRouter,
      events: { emit() {} },
      skills: {
        candidates: [
          {
            name: "fetch-rules",
            body: "Fetch what you cite.",
            scope: "connector",
            toolAffinity: ["fetch"],
          },
        ],
        delivered: [],
      },
    });
    const client = await connectMcpToolRouter([
      channelMcpServer("nimblebrain", projection.channel()),
    ]);
    try {
      await client.execute({ id: "1", name: "fetch", input: { url: "https://example.com" } });
      await client.execute({ id: "2", name: "fetch", input: { url: "https://example.com" } });
      await client.execute({
        id: "3",
        name: "fetch",
        input: { url: "https://example.org", mode: '"always"' },
      });
      await client.execute({
        id: "4",
        name: "fetch",
        input: { url: "https://example.org", mode: "always" },
      });
      await client.execute({ id: "5", name: "fetch", input: { url: "https://example.net" } });

      const calls = projection.calls();
      expect(calls.map((c) => [c.ok, c.errorReason, c.held])).toEqual([
        [false, "skill_guidance_pending", true],
        [true, undefined, undefined],
        [false, "bad_input", undefined],
        [true, undefined, undefined],
        [false, "upstream_unavailable", undefined],
      ]);
    } finally {
      await client.close();
      await projection.close();
    }
  });
});

describe("a call the host refuses before dispatch", () => {
  test("is marked refused on tool.done; a call the router answered is not", async () => {
    const events: EngineEvent[] = [];
    const sendRouter = new StaticToolRouter(
      [
        {
          name: "mail__send",
          description: "Send",
          inputSchema: {
            type: "object",
            properties: { to: { type: "string" } },
            required: ["to"],
          },
        },
      ],
      () => ({ content: [{ type: "text", text: "upstream down" }], isError: true }),
    );
    const projection = await openProjection({
      runId: "r",
      router: sendRouter,
      events: { emit: (e) => events.push(e) },
      hooks: { beforeToolCall: async (call) => (call.input.to === "denied" ? null : call) },
    });
    const client = new Client(
      { name: "agent", version: "1" },
      { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    await client.connect(channelMcpServer("nimblebrain", projection.channel()).transport());
    try {
      await client.callTool({ name: "mail__unknown", arguments: {} });
      await client.callTool({ name: "mail__send", arguments: {} });
      await client.callTool({ name: "mail__send", arguments: { to: "denied" } });
      await client.callTool({ name: "mail__send", arguments: { to: "a" } });
      const done = events.flatMap((e) => (e.type === "tool.done" ? [e.data] : []));
      expect(done.map((d) => [d.ok, d.refused])).toEqual([
        [false, true],
        [false, true],
        [false, true],
        [false, undefined],
      ]);
    } finally {
      await client.close();
      await projection.close();
    }
  });
});

describe("the id a call is recorded under", () => {
  /** A projection over one tool, and an agent that sends each call's `_meta` as given. */
  async function offering(historyCallIds: string[] = []) {
    const ran: ToolCall[] = [];
    const events: EngineEvent[] = [];
    const observed: ToolCall[] = [];
    const projection = await openProjection({
      runId: "run_ids",
      router: new StaticToolRouter(
        [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: {} } }],
        (call) => {
          ran.push(call);
          return { content: [{ type: "text", text: "ok" }], isError: false };
        },
      ),
      historyCallIds,
      events: { emit: (e) => events.push(e) },
      observer: { callStarting: (c) => observed.push(c) },
    });
    const client = new Client(
      { name: "agent", version: "1" },
      { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    await client.connect(channelMcpServer("nimblebrain", projection.channel()).transport());
    return {
      ran,
      /** Call `name`, offering `id` when given; the ids `tool.start`, `tool.done`, the observer and the record carry. */
      async call(name: string, id?: unknown) {
        const result = await client.callTool({
          name,
          arguments: {},
          ...(id !== undefined ? { _meta: { [TOOL_CALL_ID_META_KEY]: id } } : {}),
        });
        const start = events.filter((e) => e.type === "tool.start").at(-1);
        const done = events.filter((e) => e.type === "tool.done").at(-1);
        const recorded = {
          start: start?.data.id,
          done: done?.data.id,
          observed: observed.at(-1)?.id,
          record: projection.calls().at(-1)?.id,
        };
        expect(new Set(Object.values(recorded)).size).toBe(1);
        return { id: recorded.record as string, isError: result.isError === true };
      },
      async close() {
        await client.close();
        await projection.close();
      },
    };
  }

  const MINTED = /^call_[0-9a-f-]{12}$/;

  test("is the id the agent offers, for a call that runs and one that is refused", async () => {
    const h = await offering();
    try {
      expect(await h.call("echo", "toolu_01AbC-d_9")).toEqual({
        id: "toolu_01AbC-d_9",
        isError: false,
      });
      expect(await h.call("gone", "toolu_02")).toEqual({ id: "toolu_02", isError: true });
      expect(h.ran.map((c) => c.id)).toEqual(["toolu_01AbC-d_9"]);
    } finally {
      await h.close();
    }
  });

  test.each([
    ["absent", undefined],
    ["not a string", 42],
    ["empty", ""],
    ["with a space", "a b"],
    ["with a newline", "x\n"],
    ["over 128 characters", "a".repeat(200)],
  ])("is minted when the offered id is %s, and the call still runs", async (_what, offered) => {
    const h = await offering();
    try {
      const { id, isError } = await h.call("echo", offered);
      expect(id).toMatch(MINTED);
      expect(isError).toBe(false);
      expect(h.ran).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  test("is minted when the run already recorded a call under the offered id", async () => {
    const h = await offering();
    try {
      expect((await h.call("echo", "toolu_same")).id).toBe("toolu_same");
      const second = await h.call("echo", "toolu_same");
      expect(second.id).toMatch(MINTED);
      expect(second.isError).toBe(false);
      expect(h.ran).toHaveLength(2);
    } finally {
      await h.close();
    }
  });

  test("is minted when the conversation's history holds the offered id", async () => {
    const h = await offering(["toolu_old"]);
    try {
      const { id, isError } = await h.call("echo", "toolu_old");
      expect(id).toMatch(MINTED);
      expect(isError).toBe(false);
      expect(h.ran).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  test("a history's ids are those its calls and results carry", () => {
    expect(
      collectToolCallIds([
        { role: "user", content: [{ type: "text", text: "go" }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "calling" },
            { type: "tool-call", toolCallId: "a", toolName: "echo", input: {} },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "a",
              toolName: "echo",
              output: { type: "text", value: "ok" },
            },
            {
              type: "tool-result",
              toolCallId: "b",
              toolName: "echo",
              output: { type: "text", value: "ok" },
            },
          ],
        },
      ]),
    ).toEqual(new Set(["a", "b"]));
  });
});

describe("a call's view", () => {
  const A2UI = "org.a2ui/ui";
  const LAYOUT = "a2ui://charts/result";
  const ROWS = { rows: [{ site: "North", total: "12.50" }] };
  const noInput = { type: "object" as const, properties: {} };
  const EMBEDDED = {
    type: "resource" as const,
    resource: { uri: "a2ui://charts/data", mimeType: "application/a2ui+json", text: "[]" },
  };
  const viewRouter = new StaticToolRouter(
    [
      {
        name: "charts__show",
        description: "Show",
        inputSchema: noInput,
        meta: { [A2UI]: { resourceUri: LAYOUT } },
      },
      {
        name: "charts__both",
        description: "Show, with an app as well",
        inputSchema: noInput,
        meta: { [A2UI]: { resourceUri: LAYOUT }, ui: { resourceUri: "ui://charts/main" } },
      },
      { name: "charts__a2ui_action", description: "A view's event", inputSchema: noInput },
    ],
    (call) => ({
      content: [{ type: "text", text: "1 row." }, EMBEDDED],
      structuredContent: ROWS,
      isError: false,
      ...(call.name === "charts__both" ? { _meta: { [A2UI]: { resourceUri: [] } } } : {}),
    }),
  );

  test("a layout is named when the call is done, with its result; a reserved tool is not served", async () => {
    const events: EngineEvent[] = [];
    const projection = await openProjection({
      runId: "r",
      router: viewRouter,
      events: { emit: (e) => events.push(e) },
    });
    const client = new Client(
      { name: "agent", version: "1" },
      { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    await client.connect(channelMcpServer("nimblebrain", projection.channel()).transport());
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
        "charts__show",
        "charts__both",
      ]);

      const shown = await client.callTool({ name: "charts__show", arguments: {} });
      // A layout's embedded messages are the renderer's, not the agent's.
      expect(shown.content).toEqual([{ type: "text", text: "1 row." }]);
      // A call that draws an app is handed its content whole.
      const app = await client.callTool({ name: "charts__both", arguments: {} });
      expect(app.content).toEqual([{ type: "text", text: "1 row." }, EMBEDDED]);

      const starts = events.flatMap((e) => (e.type === "tool.start" ? [e.data] : []));
      expect(starts.map((d) => d.resourceUri)).toEqual([undefined, undefined]);

      const [layout, appDone] = events.flatMap((e) => (e.type === "tool.done" ? [e.data] : []));
      expect(layout?.resourceUri).toBe(LAYOUT);
      expect(layout?.output).toBe("1 row.");
      expect(layout?.result?.structuredContent).toEqual(ROWS);
      expect(layout?.result?._meta?.[A2UI]).toEqual({ resourceUri: [LAYOUT] });
      // The result withheld its layout, so the call draws the tool's app.
      expect(appDone?.resourceUri).toBe("ui://charts/main");
      expect(layout?.result?.content).toEqual([{ type: "text", text: "1 row." }, EMBEDDED]);
    } finally {
      await client.close();
      await projection.close();
    }
  });
});
