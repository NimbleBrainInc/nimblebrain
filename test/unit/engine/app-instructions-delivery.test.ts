/**
 * An app's MCP `instructions` reach the model once per conversation, the first
 * time it uses one of the app's tools, through bound-skill delivery: a write is
 * held until they are read, a read-only call runs and they follow it, a
 * promotion or a schema read brings them, and a later turn gets none.
 */

import { describe, expect, it } from "bun:test";
import type { LanguageModelV4CallOptions, LanguageModelV4Prompt } from "@ai-sdk/provider";
import { StaticToolRouter } from "../../../src/adapters/static-router.ts";
import { CALL_TOOL_NAME } from "../../../src/engine/call-tool.ts";
import { textContent } from "../../../src/engine/content-helpers.ts";
import { AgentEngine } from "../../../src/engine/engine.ts";
import type {
  ConnectorSkillCandidate,
  EngineConfig,
  EngineEvent,
  EngineEventOf,
  ToolCall,
  ToolPromotionControls,
  ToolPromotionResult,
  ToolResult,
  ToolSchema,
} from "../../../src/engine/types.ts";
import type { PromptAppInfo } from "../../../src/prompt/compose.ts";
import { appInstructionsCandidates } from "../../../src/runtime/runtime.ts";
import { withoutReservedSkillNames } from "../../../src/skills/connector-skills.ts";
import { createMockModel } from "../../helpers/mock-model.ts";

const config: EngineConfig = {
  model: "mock",
  maxIterations: 10,
  maxInputTokens: 500_000,
  maxOutputTokens: 4096,
};

const APP: PromptAppInfo = {
  name: "crm",
  description: "The team's contacts.",
  instructions: "Use crm for contacts. Search before you create, so nothing is added twice.",
  resourceTemplates: [{ uriTemplate: "crm://contacts/{id}", name: "Contact" }],
  ui: null,
};
const NAME = "connector:crm:_instructions";

const draft: ToolSchema = { name: "crm__draft", description: "Draft", inputSchema: {} };
const list: ToolSchema = {
  name: "crm__list",
  description: "List",
  inputSchema: {},
  annotations: { readOnlyHint: true },
};
const manage: ToolSchema = {
  name: "nb__manage_tools",
  description: "Patch tool list",
  inputSchema: {},
};

type Call = { name: string; input?: Record<string, unknown> };

/** The engine over `turns` (one model message of calls each), then "done". */
function run(opts: {
  turns: Call[][];
  candidates?: ConnectorSkillCandidate[];
  tools?: ToolSchema[];
  extra?: Partial<EngineConfig>;
  handler?: (call: ToolCall) => ToolResult | Promise<ToolResult>;
}) {
  const prompts: LanguageModelV4Prompt[] = [];
  const model = createMockModel((options: LanguageModelV4CallOptions) => {
    prompts.push(options.prompt);
    const calls = opts.turns[prompts.length - 1];
    if (!calls) return { content: [{ type: "text", text: "done" }] };
    return {
      content: calls.map((c, i) => ({
        type: "tool-call" as const,
        toolCallId: `t${prompts.length}-${i}`,
        toolName: c.name,
        input: JSON.stringify(c.input ?? {}),
      })),
    };
  });
  const ran: string[] = [];
  const events: EngineEvent[] = [];
  const tools = opts.tools ?? [draft, list];
  const router = new StaticToolRouter([draft, list, manage], async (call) => {
    ran.push(call.name);
    return opts.handler ? opts.handler(call) : { content: textContent("ok"), isError: false };
  });
  const engine = new AgentEngine(model, router, { emit: (e) => events.push(e) });
  const result = engine.run(
    {
      ...config,
      connectorSkillCandidates: opts.candidates ?? appInstructionsCandidates([APP]),
      ...opts.extra,
    },
    "",
    [{ role: "user", content: [{ type: "text", text: "add Ann" }] }],
    tools,
  );
  const injected = () =>
    events.filter(
      (e): e is EngineEventOf<"connector.skill.injected"> => e.type === "connector.skill.injected",
    );
  return { result, ran, events, prompts, injected };
}

describe("the instructions entry", () => {
  it("is one entry per app with instructions or templates, bound to the whole app", () => {
    const [entry, ...rest] = appInstructionsCandidates([
      APP,
      { name: "plain", description: "No instructions.", ui: null },
      {
        name: "records",
        ui: null,
        resourceTemplates: [{ uriTemplate: "rec://{id}", name: "A record" }],
      },
    ]);
    expect(rest.map((c) => c.name)).toEqual(["connector:records:_instructions"]);
    expect(entry).toMatchObject({
      name: NAME,
      scope: "provided",
      toolAffinity: ["crm__*"],
      implicitBinding: true,
      origin: "instructions",
    });
    expect(entry?.body).toContain("Search before you create");
    expect(entry?.body).toContain("crm://contacts/{id} — Contact");
  });

  it("a server skill cannot take its name: names that start with _ are dropped at discovery", () => {
    const kept = withoutReservedSkillNames(
      [
        { name: "_instructions", uri: "skill://_instructions/SKILL.md" },
        { name: "usage", uri: "skill://usage/SKILL.md" },
      ],
      "crm",
    );
    expect(kept.map((s) => s.name)).toEqual(["usage"]);
  });
});

describe("delivering an app's instructions", () => {
  it("holds the app's first write until they are read, then runs it", async () => {
    const { result, ran, injected } = run({
      turns: [[{ name: "crm__draft" }], [{ name: "crm__draft" }]],
    });
    await result;
    expect(ran).toEqual(["crm__draft"]);
    expect(injected().map((e) => e.data)).toEqual([
      expect.objectContaining({
        skillName: NAME,
        origin: "instructions",
        heldToolCallId: "t1-0",
      }),
    ]);
  });

  it("runs a read-only call, and the instructions follow it", async () => {
    const { result, ran, injected, prompts } = run({ turns: [[{ name: "crm__list" }]] });
    await result;
    expect(ran).toEqual(["crm__list"]);
    expect(injected()[0]?.data.heldToolCallId).toBeUndefined();
    expect(JSON.stringify(prompts[1])).toContain("Search before you create");
  });

  it("delivers nothing on a later turn of the same conversation", async () => {
    const { result, ran, injected } = run({
      turns: [[{ name: "crm__draft" }]],
      extra: { alreadyInjectedConnectorSkills: [NAME] },
    });
    await result;
    expect(ran).toEqual(["crm__draft"]);
    expect(injected()).toEqual([]);
  });

  it("comes ahead of the app's own skills in one hold", async () => {
    const usage: ConnectorSkillCandidate = {
      name: "connector:crm:usage",
      body: "Usage rules.",
      scope: "provided",
      toolAffinity: ["crm__*"],
      priority: 60,
      implicitBinding: true,
    };
    const { result, injected } = run({
      turns: [[{ name: "crm__draft" }], [{ name: "crm__draft" }]],
      candidates: [usage, ...appInstructionsCandidates([APP])],
    });
    await result;
    expect(injected().map((e) => e.data.skillName)).toEqual([NAME, "connector:crm:usage"]);
  });

  it("arrives with a promotion, ahead of any call to the promoted tool", async () => {
    let controls: ToolPromotionControls | null = null;
    const { result, injected } = run({
      turns: [[{ name: "nb__manage_tools", input: { add: ["crm__draft"] } }]],
      tools: [manage],
      extra: {
        toolPromotion: {
          isToolEligible: () => true,
          registerControls: (c) => {
            controls = c;
            return () => {
              controls = null;
            };
          },
        },
      },
      handler: async (call) => {
        const promoted: ToolPromotionResult[] = [];
        for (const name of (call.input.add as string[] | undefined) ?? []) {
          if (controls) promoted.push(await controls.addTool(name));
        }
        return {
          content: textContent("ok"),
          structuredContent: { promoted, released: [] },
          isError: false,
        };
      },
    });
    await result;
    expect(injected().map((e) => [e.data.skillName, e.data.toolName])).toEqual([
      [NAME, "crm__draft"],
    ]);
  });

  it("arrives with a schema read through the call tool", async () => {
    const { result, ran, injected, events } = run({
      turns: [[{ name: CALL_TOOL_NAME, input: { name: "crm__draft" } }]],
      tools: [list],
    });
    await result;
    expect(ran).toEqual([]);
    const done = events.find((e) => e.type === "tool.done");
    expect(done?.type === "tool.done" && done.data.schemaRead?.name).toBe("crm__draft");
    expect(injected().map((e) => e.data.skillName)).toEqual([NAME]);
  });
});
