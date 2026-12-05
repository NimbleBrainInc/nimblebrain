/**
 * One conversation in a trial, run the way the run-start door runs a turn:
 * the tool surface from `runToolSurface`, the prompt from
 * `composeSystemSegments`, the head on the latest user message
 * (`resolveEngineSystem`), the app instructions as bound skill candidates, and
 * the turn itself on `AgentEngine` with the model the runtime's resolver
 * builds. The history carries from turn to turn in memory, with each turn's
 * head where it was sent.
 */

import type { LanguageModelV4, LanguageModelV4Message } from "@ai-sdk/provider";
import { AgentEngine } from "../../../src/engine/engine.ts";
import type { SchemaRead } from "../../../src/engine/schemas/events.ts";
import type {
  EngineConfig,
  EngineEvent,
  SpendGate,
  StopReason,
  ToolRouter,
} from "../../../src/engine/types.ts";
import { normalizeForReplay } from "../../../src/model/inbound-fit.ts";
import {
  type AppStateInfo,
  composeSystemSegments,
  type FocusedAppInfo,
} from "../../../src/prompt/compose.ts";
import { matchConversation } from "../../../src/runtime/conversation-carry.ts";
import { getRequestContext, runWithRequestContext } from "../../../src/runtime/request-context.ts";
import { appInstructionsCandidates, runToolSurface } from "../../../src/runtime/runtime.ts";
import { resolveEngineSystem } from "../../../src/runtime/turn-context.ts";
import { SkillMatcher } from "../../../src/skills/matcher.ts";
import { callCostUsd } from "../../../src/usage/cost.ts";
import type { TokenUsage } from "../../../src/usage/types.ts";
import type { EvalModel } from "./models.ts";
import { type SkillPools, type World, WS_ID } from "./world.ts";

/** The two ways a run reaches a tool it was not sent. */
export type Path = "call" | "promote";

/** A tool call that ran, as the engine dispatched it (after coercion and validation). */
export interface Ran {
  name: string;
  input: Record<string, unknown>;
}

export interface TurnSpec {
  text: string;
  /** Text parts after the message, as the files intake writes an attachment. */
  attachments?: string[];
  /** The app the person has open beside the chat. */
  focus?: { server: string; appName: string; state: Record<string, unknown> };
}

export interface TurnOutcome {
  ran: Ran[];
  /** The text of every model reply in the turn, in order. */
  texts: string[];
  stopReason: StopReason | "stopped" | "spend_cap";
  usd: number;
  modelCalls: number;
}

/** The run's spend, shared by every trial, with the cap every model call is checked against. */
export interface Ledger {
  cap: number;
  spent: number;
  reserved: number;
  byModel: Map<string, number>;
  unpriced: Set<string>;
}

export function createLedger(cap: number): Ledger {
  return { cap, spent: 0, reserved: 0, byModel: new Map(), unpriced: new Set() };
}

function priced(ledger: Ledger, model: string, usage: TokenUsage): number {
  const usd = callCostUsd(model, usage);
  if (usd === undefined) ledger.unpriced.add(model);
  return usd ?? 0;
}

/**
 * The engine's spend seam, holding the run to its cap: a call is refused when
 * what is spent, plus every call in flight, plus this call's input would pass it.
 */
function spendGate(ledger: Ledger, model: string, onDebit: (usd: number) => void): SpendGate {
  let held = 0;
  return {
    check({ inputTokens, maxOutputTokens }) {
      const projected = priced(ledger, model, { inputTokens, outputTokens: 0 });
      if (ledger.spent + ledger.reserved + projected > ledger.cap) {
        return { accountId: "eval-spend-cap" };
      }
      held = projected;
      ledger.reserved += projected;
      return { maxOutputTokens };
    },
    debit(actual) {
      ledger.reserved -= held;
      held = 0;
      const usd = priced(ledger, model, actual);
      ledger.spent += usd;
      ledger.byModel.set(model, (ledger.byModel.get(model) ?? 0) + usd);
      onDebit(usd);
    },
  };
}

const PREFS = { displayName: "Sam", timezone: "UTC", locale: "en-US" };
const MAX_OUTPUT_TOKENS = 8192;

export interface ChatDeps {
  path: Path;
  world: World;
  pools: SkillPools;
  /** Compose the frame skill with the always-on skills. */
  frame: boolean;
  resolveModel: (model: string) => LanguageModelV4;
  ledger: Ledger;
}

export interface Chat {
  /** Run one turn on `model`. `stopWhen` ends the turn once the calls so far satisfy it. */
  turn(
    spec: TurnSpec,
    model: EvalModel,
    maxIterations: number,
    stopWhen?: (ran: Ran[]) => boolean,
  ): Promise<TurnOutcome>;
  /** Add a turn that already happened: its message with the head it was sent with, and the reply. */
  seed(spec: TurnSpec, reply: LanguageModelV4Message[]): Promise<void>;
  /** Add messages as they were saved, with no head. */
  seedRaw(messages: LanguageModelV4Message[], userTexts: string[]): void;
}

export function createChat(deps: ChatDeps): Chat {
  const { world, pools, path } = deps;
  let history: LanguageModelV4Message[] = [];
  const userTexts: string[] = [];
  const calledTools = new Set<string>();
  const schemaReads = new Map<string, SchemaRead>();
  const injected = new Set<string>();
  let hasFiles = false;
  const matcher = new SkillMatcher();
  matcher.load(pools.capability);
  const contextSkills = (deps.frame ? [...pools.context, pools.frame] : pools.context)
    .slice()
    .sort((a, b) => a.manifest.priority - b.manifest.priority);

  async function focusOf(spec: TurnSpec): Promise<{
    focusedApp?: FocusedAppInfo;
    appState?: AppStateInfo;
    focusedServerName?: string;
  }> {
    if (!spec.focus) return {};
    const source = world.registry.getSources().find((s) => s.name === spec.focus?.server);
    if (!source) throw new Error(`focus names no source: ${spec.focus.server}`);
    const tools = await source.tools();
    return {
      focusedApp: {
        name: spec.focus.appName,
        tools: tools.map((t) => ({ name: t.name, description: t.description })),
      },
      appState: { state: spec.focus.state, updatedAt: new Date().toISOString() },
      focusedServerName: spec.focus.server,
    };
  }

  /** The turn's prompt and tool list, and its message with the head on it. */
  async function prepare(spec: TurnSpec) {
    if (spec.attachments?.length) hasFiles = true;
    const match = matchConversation((t) => matcher.match(t), spec.text, userTexts);
    const skill = match?.skill ?? null;
    const focus = await focusOf(spec);
    const { tools, hasProxiedTools, callTool } = runToolSurface(world.allTools, skill, {
      focusedServerName: focus.focusedServerName,
      requestAllowedTools: undefined,
      carriedTools: [...calledTools],
      hasFiles,
      promotesTools: path === "promote",
    });
    const { stableSystem, volatileHead } = composeSystemSegments(
      contextSkills,
      skill,
      world.apps,
      focus.focusedApp,
      focus.appState,
      PREFS,
      hasProxiedTools,
      { id: WS_ID, name: "Demo" },
      undefined,
      "chat",
      pools.catalog,
      callTool,
    );
    const messages: LanguageModelV4Message[] = [
      ...history,
      {
        role: "user",
        content: [spec.text, ...(spec.attachments ?? [])].map((text) => ({
          type: "text" as const,
          text,
        })),
      },
    ];
    const { system } = resolveEngineSystem(messages, stableSystem, volatileHead);
    userTexts.push(spec.text);
    return { tools, system, messages };
  }

  return {
    async seed(spec, reply) {
      const { messages } = await prepare(spec);
      history = [...messages, ...reply];
    },

    seedRaw(messages, texts) {
      history = [...history, ...messages];
      userTexts.push(...texts);
    },

    async turn(spec, model, maxIterations, stopWhen) {
      const { tools, system, messages } = await prepare(spec);
      const ran: Ran[] = [];
      const texts: string[] = [];
      const controller = new AbortController();
      let stopped = false;
      let usd = 0;
      let modelCalls = 0;
      let sent: LanguageModelV4Message[] = messages;
      let lastContent: Parameters<typeof normalizeForReplay>[0] = [];

      const router: ToolRouter = {
        availableTools: () => world.registry.availableTools(),
        async execute(call, signal) {
          const result = await world.registry.execute(call, signal);
          ran.push({ name: call.name, input: call.input });
          calledTools.add(call.name);
          if (!stopped && stopWhen?.(ran)) {
            stopped = true;
            controller.abort();
          }
          return result;
        },
      };
      const sink = {
        emit(event: EngineEvent) {
          if (event.type === "llm.done") {
            modelCalls++;
            lastContent = event.data.content;
            const text = event.data.content
              .flatMap((c) => (c.type === "text" ? [c.text] : []))
              .join("");
            if (text) texts.push(text);
          } else if (event.type === "tool.done" && event.data.schemaRead) {
            schemaReads.set(event.data.schemaRead.name, event.data.schemaRead);
          } else if (event.type === "connector.skill.injected") {
            injected.add(event.data.skillName);
          }
        },
      };
      const config: EngineConfig = {
        model: model.model,
        maxIterations,
        maxInputTokens: 500_000,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        signal: controller.signal,
        spend: spendGate(deps.ledger, model.model, (u) => {
          usd += u;
        }),
        connectorSkillCandidates: appInstructionsCandidates(world.apps),
        alreadyInjectedConnectorSkills: [...injected],
        ...(schemaReads.size > 0 ? { schemaReads: [...schemaReads.values()] } : {}),
        hooks: {
          transformContext: (m) => {
            sent = m;
            return m;
          },
        },
        ...(path === "promote" ? { toolPromotion: promotionFactory() } : {}),
      };
      const engine = new AgentEngine(deps.resolveModel(model.model), router, sink);
      let stopReason: TurnOutcome["stopReason"];
      try {
        const result = await runWithRequestContext(
          {
            identity: null,
            workspaceId: WS_ID,
            model: model.model,
            ...(path === "call" ? { callsUnlistedTools: true as const } : {}),
          },
          () => engine.run(config, system, messages, tools),
        );
        stopReason = result.stopReason === "spend_limit" ? "spend_cap" : result.stopReason;
        const reply = normalizeForReplay(lastContent);
        history = reply.length > 0 ? [...sent, { role: "assistant", content: reply }] : sent;
      } catch (err) {
        if (!stopped) throw err;
        stopReason = "stopped";
      }
      return { ran, texts, stopReason, usd, modelCalls };
    },
  };
}

/** The native engine's promotion controls, installed on the request context for the run, as the runtime does. */
function promotionFactory(): NonNullable<EngineConfig["toolPromotion"]> {
  return {
    isToolEligible: () => true,
    registerControls: (controls) => {
      const ctx = getRequestContext();
      if (!ctx) return () => {};
      const prev = ctx.toolPromotion;
      ctx.toolPromotion = controls;
      return () => {
        if (prev === undefined) delete ctx.toolPromotion;
        else ctx.toolPromotion = prev;
      };
    },
  };
}
