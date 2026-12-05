/**
 * The workspace a behavior trial runs in: fixture apps served as in-process MCP
 * sources in a real `ToolRegistry`, beside the real `nb` system source, and the
 * skill pools the runtime would compose from.
 *
 * Only the apps are fixtures. Their tools answer with canned text, so a trial
 * measures what the model does with the runtime's prompt and tool surface, not
 * what a connector returns.
 */

import { join } from "node:path";
import { CONTRACT, DESCRIPTIONS } from "../../../packages/files/src/contract.ts";
import {
  contractSchema,
  toolAnnotations,
  toolsOf,
} from "../../../packages/server-sdk/src/contract.ts";
import { NoopEventSink } from "../../../src/adapters/noop-events.ts";
import { textContent } from "../../../src/engine/content-helpers.ts";
import type { ToolResult, ToolSchema } from "../../../src/engine/types.ts";
import { createUseSkillToolDef } from "../../../src/platform/skills/source.ts";
import type { PromptAppInfo } from "../../../src/prompt/compose.ts";
import { getRequestContext } from "../../../src/runtime/request-context.ts";
import type { Runtime } from "../../../src/runtime/runtime.ts";
import {
  type ActivatableSkill,
  collectActivatableSkills,
  type SkillCatalogEntry,
  toCatalogEntries,
} from "../../../src/skills/catalog.ts";
import {
  loadBuiltinSkills,
  loadCoreSkills,
  loadScopedSkills,
  loadSystemPluginSkills,
} from "../../../src/skills/loader.ts";
import { partitionSkillsByRole } from "../../../src/skills/select.ts";
import type { Skill } from "../../../src/skills/types.ts";
import { defineInProcessApp, type InProcessTool } from "../../../src/tools/in-process-app.ts";
import { createOpenAppTool } from "../../../src/tools/open-app.ts";
import { createRequestPluginToolDef } from "../../../src/tools/plugin-request.ts";
import { ToolRegistry } from "../../../src/tools/registry.ts";
import { createSystemTools } from "../../../src/tools/system-tools.ts";

export const WS_ID = "ws_eval";

const REPO = join(import.meta.dir, "../../..");
const FIXTURES = join(import.meta.dir, "../fixtures");

/** A tool as a fixture states it: no handler, the world answers for it. */
interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: InProcessTool["annotations"];
}

async function readJson<T>(file: string): Promise<T> {
  return (await Bun.file(join(FIXTURES, file)).json()) as T;
}

function fn(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required = Object.keys(properties),
): ToolDef {
  return { name, description, inputSchema: { type: "object", properties, required } };
}

const DROPBOX: ToolDef[] = [
  {
    name: "list_folder",
    description:
      "List a folder, or continue an earlier listing. Give either a path, or the cursor from an earlier listing, never both.",
    inputSchema: {
      type: "object",
      oneOf: [
        {
          type: "object",
          properties: {
            path: { type: "string" },
            recursive: { type: "boolean" },
            limit: { type: "integer" },
          },
          required: ["path"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: { cursor: { type: "string" } },
          required: ["cursor"],
          additionalProperties: false,
        },
      ],
    },
  },
];

const HOUND: ToolDef[] = [
  fn(
    "sniff_domain",
    "Sniff a domain: returns a dossier with five layers (tech stack, infrastructure, firmographics, AI-readiness, security).",
    { domain: { type: "string" } },
  ),
];

const MEMORY: ToolDef[] = [
  fn(
    "memory_write",
    "Write a memory.",
    { content: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
    ["content"],
  ),
  fn("memory_search", "Search memories.", { query: { type: "string" } }),
];

const SKILLS_APP: ToolDef[] = [
  fn(
    "create",
    "Create a skill.",
    {
      name: { type: "string" },
      description: { type: "string" },
      body: { type: "string" },
      loading_strategy: { type: "string", enum: ["always", "dynamic"] },
    },
    ["name", "body"],
  ),
];

/** The files plugin's public tools, as its contract and its server describe them. */
function filesTools(): ToolDef[] {
  return toolsOf(CONTRACT, "public").map((name) => {
    const annotations = toolAnnotations(CONTRACT, name);
    return {
      name,
      description: DESCRIPTIONS[name] ?? name,
      inputSchema: contractSchema(CONTRACT, name, "input"),
      ...(annotations ? { annotations } : {}),
    };
  });
}

/** The text a fixture tool answers with. A record asked for by id exists, searches and lists find nothing, writes save. */
function cannedAnswer(source: string, name: string, input: Record<string, unknown>): string {
  const full = `${source}__${name}`;
  if (full === "files__read") {
    return JSON.stringify({
      id: input.id,
      filename: "q3-export.xlsx",
      extractedText: "Revenue $4.2M (+12% QoQ), 318 new accounts, churn 2.1%.",
    });
  }
  if (full === "hound__sniff_domain") {
    return `Dossier for ${String(input.domain)}: stack, infrastructure, firmographics, AI-readiness and security layers attached.`;
  }
  if (full === "crm__get_deal") {
    return "Deal: Acme Corp renewal, stage Negotiation, value 48,000 USD, owner Dana.";
  }
  if (full === "invoices__get_invoice") {
    return "Invoice INV-2207: Globex Ltd, 12,500 USD, due 2027-01-15, status Overdue.";
  }
  if (name === "describe_signal_types") {
    return "Signal types: expansion, hire, funding, facility_open, leadership_change.";
  }
  if (full === "skills__create" && input.loading_strategy !== "dynamic") {
    return "Refused: an always-on skill is added by the user in the workspace's Skills settings. Draft the text for them.";
  }
  if (full === "dropbox__list_folder") return "Q3.pdf, Q4-draft.docx. No more entries.";
  // A record asked for by id exists, so a model that checks first can go on.
  if (name.startsWith("get_")) return JSON.stringify({ ...input, found: true });
  if (
    /^(list|describe|search|count|find_by|memory_search)|_(timeline|summary|status)$/.test(name)
  ) {
    return "No records match.";
  }
  return `Done. Saved as rec_${Math.random().toString(36).slice(2, 8)}.`;
}

function fixtureSource(source: string, defs: ToolDef[]) {
  const tools: InProcessTool[] = defs.map((d) => ({
    ...d,
    handler: async (input): Promise<ToolResult> => ({
      content: textContent(cannedAnswer(source, d.name, input)),
      isError: false,
    }),
  }));
  return defineInProcessApp({ name: source, version: "1.0.0", tools }, new NoopEventSink());
}

/** The tools of the apps a trial can install, by source name. */
async function toolDefs(): Promise<Record<string, ToolDef[]>> {
  const focus = await readJson<Record<string, ToolDef[]>>("focus-apps-tools.json");
  return {
    po: await readJson<ToolDef[]>("po-tools.json"),
    people: await readJson<ToolDef[]>("people-tools.json"),
    my_people: await readJson<ToolDef[]>("people-tools.json"),
    dropbox: DROPBOX,
    hound: HOUND,
    memory: MEMORY,
    skills: SKILLS_APP,
    files: filesTools(),
    ...focus,
  };
}

/** Apps the prompt lists by default, and the two a focus task opens. */
export async function fixtureApps(): Promise<{
  base: PromptAppInfo[];
  focus: PromptAppInfo[];
}> {
  return {
    base: await readJson<PromptAppInfo[]>("apps.json"),
    focus: await readJson<PromptAppInfo[]>("focus-apps.json"),
  };
}

/**
 * The skills the runtime composes from: the core, builtin and default plugins'
 * skills, the fixture workspace's own, and the frame skill a task may add.
 */
export interface SkillPools {
  context: Skill[];
  capability: Skill[];
  activatable: ActivatableSkill[];
  catalog: SkillCatalogEntry[];
  /** The always-on skill that tells the model all details are given. */
  frame: Skill;
}

export function skillPools(): SkillPools {
  const workspace = loadScopedSkills(join(FIXTURES, "skills"), "workspace");
  const pool = [
    ...loadCoreSkills(),
    ...loadSystemPluginSkills([join(REPO, "packages/files"), join(REPO, "packages/tasks")]),
    ...loadBuiltinSkills(),
    ...workspace,
  ];
  const { context, capability } = partitionSkillsByRole(pool);
  const activatable = collectActivatableSkills({
    fsCapability: capability,
    connectorCapability: [],
    connectorCandidates: [],
  });
  const [frame] = loadScopedSkills(join(FIXTURES, "frame"), "workspace");
  if (!frame) throw new Error("fixtures/frame holds no skill");
  return { context, capability, activatable, catalog: toCatalogEntries(activatable), frame };
}

/**
 * The three methods `nb__use_skill` reads, from the fixture workspace. Its
 * handler is the real one; it asks the runtime for nothing else when the
 * request carries no conversation.
 */
function useSkillRuntime(activatable: ActivatableSkill[]): Runtime {
  const runtime = {
    requireWorkspaceId: () => WS_ID,
    getCurrentIdentity: () => null,
    listActivatableSkills: async () => activatable,
  };
  // biome-ignore lint/plugin/double-cast: nb__use_skill's handler reads three Runtime methods; the eval serves them without booting a Runtime
  return runtime as unknown as Runtime;
}

/** A real tool definition with the world's answer in place of its handler. */
function withCannedHandler(tool: InProcessTool, text: string): InProcessTool {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
    handler: async () => ({ content: textContent(text), isError: false }),
  };
}

/** What a trial needs from its world. */
export interface World {
  registry: ToolRegistry;
  apps: PromptAppInfo[];
  /** Every tool the run's surface is chosen from. */
  allTools: ToolSchema[];
}

/**
 * Build a world serving `sources`. The `nb` source holds the system tools
 * `createSystemTools` makes (search, status, read_resource, manage_tools) and
 * the kernel tools that need a booted runtime (use_skill, open_app,
 * request_plugin), from their own factories.
 */
export async function buildWorld(
  apps: PromptAppInfo[],
  sources: string[],
  pools: SkillPools,
): Promise<World> {
  const registry = new ToolRegistry();
  const toolPromotionCtx = {
    addTool: async (toolName: string) =>
      (await getRequestContext()?.toolPromotion?.addTool(toolName)) ?? noRun(toolName),
    removeTool: (toolName: string) =>
      getRequestContext()?.toolPromotion?.removeTool(toolName) ?? noRun(toolName),
  };
  const system = await createSystemTools(() => registry, { toolPromotionCtx });
  const runtime = useSkillRuntime(pools.activatable);
  const systemTools: InProcessTool[] = (await system.tools()).map((t) => ({
    name: t.name.replace(/^nb__/, ""),
    description: t.description,
    inputSchema: t.inputSchema,
    ...(t.annotations ? { annotations: t.annotations } : {}),
    ...(t.meta ? { meta: t.meta } : {}),
    handler: (input) => system.execute(t.name.replace(/^nb__/, ""), input),
  }));
  const pluginCtx = {
    runtime,
    getIdentity: () => null,
    getWorkspaceId: () => WS_ID,
  };
  const nb = defineInProcessApp(
    {
      name: "nb",
      version: "1.0.0",
      tools: [
        ...systemTools,
        createUseSkillToolDef(runtime),
        withCannedHandler(createOpenAppTool(runtime), "Opened."),
        withCannedHandler(
          createRequestPluginToolDef(pluginCtx),
          "No plugin of yours by that name is off here.",
        ),
      ],
    },
    new NoopEventSink(),
  );
  await nb.start();
  registry.addSource(nb);
  const defs = await toolDefs();
  for (const name of sources) {
    const d = defs[name];
    if (!d) throw new Error(`no fixture tools for source "${name}"`);
    const source = fixtureSource(name, d);
    await source.start();
    registry.addSource(source);
  }
  return { registry, apps, allTools: await registry.availableTools() };
}

function noRun(toolName: string) {
  return {
    ok: false,
    toolName,
    changed: false,
    reason: "no_active_run",
    message: "Tool promotion tools can only be called during an active agent run.",
  };
}
