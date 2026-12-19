/**
 * Integration test for the connector-skill adapter.
 *
 * Boots a real Runtime, registers an in-process MCP source whose registry name
 * is a reverse-DNS SLUG (`ai-nimblebrain-test-mcp`, like a fleet connector) that
 * exposes:
 *   - one tool (`ai-nimblebrain-test-mcp__doit`) so its tools land in the toolset
 *   - one SEP-2640 skill at the SHORT-name `skill://test/SKILL.md`, discovered
 *     from the server's `skills/list` (NOT a guessed URI)
 *
 * The slug-vs-short-name split is why discovery reads the server's listing: a
 * URI guessed from the source name (`skill://<sourceName>/…`) looks under the
 * slug and misses the short-name path.
 *
 * Then runs a chat with NO `appContext` — the failing production case — and
 * verifies the synthesized skill is bound to the server's tools with
 * `scope: "provided"`, waiting for a tool's first call rather than composed at
 * turn start (ADR-0053).
 */

import { afterAll, beforeAll, describe, expect, it, mock, spyOn } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV4, LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { Server } from "@modelcontextprotocol/server";
import { NoopEventSink } from "../../src/adapters/noop-events.ts";
import { reconstructMessages } from "../../src/history/event-reconstructor.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { log } from "../../src/observability/log.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import {
  CONNECTOR_SKILLS_SUBDIR,
  materializeConnectorSkill,
} from "../../src/skills/connector-skill-store.ts";
import { McpSource } from "../../src/tools/mcp-source.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { asDevUser, devProvider } from "../helpers/dev-provider.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { type RemoteMcpFixture, startRemoteMcpServer } from "../helpers/remote-mcp-fixture.ts";
import { SKILLS_EXTENSION_CAPABILITY, serveSkills } from "../helpers/skills-server.ts";
import { firstStoredEvent } from "../helpers/stored-events.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

/** The synthesized name for the fixture connector's skill. */
const CONNECTOR_SKILL_NAME = "connector:ai-nimblebrain-test-mcp:test";

const SKILL_BODY = `---
name: test
description: How to use the test server.
---

# How to use the test server

Always call test__doit before anything else.`;

function createSkillFixtureServer(): Server {
  const server = new Server(
    { name: "test", version: "0.1.0" },
    { capabilities: { tools: {}, resources: {}, ...SKILLS_EXTENSION_CAPABILITY } },
  );

  server.setRequestHandler("tools/list", async () => ({
    tools: [
      {
        name: "doit",
        description: "Do the thing",
        inputSchema: { type: "object", properties: {} },
      },
    ],
  }));

  server.setRequestHandler("tools/call", async () => ({
    content: [{ type: "text", text: "done" }],
  }));

  server.setRequestHandler("resources/list", async () => ({
    resources: [
      { uri: "skill://test/SKILL.md", name: "test", mimeType: "text/markdown" },
      { uri: "skill://test/reference", name: "test-reference", mimeType: "text/markdown" },
    ],
  }));

  const bodies: Record<string, string> = {
    "skill://test/SKILL.md": SKILL_BODY,
    "skill://test/reference": "# Reference. Detailed tool catalog and error recovery.",
  };
  serveSkills(server, () => bodies);
  server.setRequestHandler("resources/read", async (request) => {
    const text = bodies[request.params.uri];
    if (text === undefined) throw new Error(`Resource not found: ${request.params.uri}`);
    return { contents: [{ uri: request.params.uri, mimeType: "text/markdown", text }] };
  });

  return server;
}

/**
 * A second server answering to the SAME registry name that publishes no skill
 * resources — one workspace's instance of a connector that has nothing to say.
 * Used to prove a neighbour's discovery cannot speak for it.
 */
function createSkilllessFixtureServer(): Server {
  const server = new Server(
    { name: "test", version: "0.1.0" },
    { capabilities: { tools: {}, resources: {} } },
  );
  server.setRequestHandler("tools/list", async () => ({
    tools: [
      {
        name: "doit",
        description: "Do the thing",
        inputSchema: { type: "object", properties: {} },
      },
    ],
  }));
  server.setRequestHandler("tools/call", async () => ({
    content: [{ type: "text", text: "done" }],
  }));
  server.setRequestHandler("resources/list", async () => ({ resources: [] }));
  return server;
}

// Captures the prompt the model receives so the test can assert on the assembled
// system prompt (the <app-guide> reference hint), which no event carries.
let lastPrompt: LanguageModelV4CallOptions["prompt"] | undefined;

function createCapturingModel(): LanguageModelV4 {
  const echo = createEchoModel();
  return {
    ...echo,
    doStream: (options: LanguageModelV4CallOptions) => {
      lastPrompt = options.prompt;
      return echo.doStream(options);
    },
  };
}

/** All text across every message in the last captured prompt. */
function lastPromptText(): string {
  if (!lastPrompt) return "";
  return lastPrompt
    .map((m) =>
      typeof m.content === "string"
        ? m.content
        : m.content.map((p) => ("text" in p ? p.text : "")).join(" "),
    )
    .join("\n");
}

const testDir = join(tmpdir(), `nimblebrain-connector-skills-${Date.now()}`);
let runtime: Runtime;
let testSource: McpSource;
let testServer: RemoteMcpFixture;

beforeAll(async () => {
  mkdirSync(testDir, { recursive: true });

  runtime = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(createCapturingModel()),
    logging: { disabled: true },
    workDir: testDir,
    telemetry: { enabled: false },
  });
  await provisionTestWorkspace(runtime);

  testServer = startRemoteMcpServer(createSkillFixtureServer);
  testSource = new McpSource(
    "ai-nimblebrain-test-mcp",
    { type: "remote", url: new URL(testServer.url), allowInsecure: true },
    new NoopEventSink(),
  );
  await testSource.start();
  runtime.getRegistryForWorkspace(TEST_WORKSPACE_ID).addSource(testSource);
});

afterAll(async () => {
  try {
    await testSource.stop();
  } catch {
    // already stopped
  }
  testServer.close();
  await runtime.shutdown();
  if (existsSync(testDir)) rmSync(testDir, { recursive: true });
});

describe("connector-skill adapter — end-to-end", () => {
  it("binds the connector skill to its server's tools, not composed at turn start (no appContext)", async () => {
    // Run a chat WITHOUT appContext, with the slug-prefixed tool visible.
    const chat = await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "hello",
      // Critical: NO appContext. This is the failing-prod case.
      allowedTools: ["ai-nimblebrain-test-mcp__doit"],
    });

    // Pull the conversation store and read the skills.loaded event.
    const store = await runtime.resolveConversationStore(
      TEST_WORKSPACE_ID,
      chat.conversationId,
      DEV_IDENTITY.id,
    );
    const events = await store!.readEvents(chat.conversationId);
    const skillsLoaded = firstStoredEvent(events, "skills.loaded");
    expect(skillsLoaded).toBeDefined();
    expect(skillsLoaded.skills.some((s) => s.id === "skill://test/SKILL.md")).toBe(false);
    expect(lastPromptText()).not.toContain("Always call test__doit before anything else.");

    const { bound } = await asDevUser(() => runtime.describeRequestSkills(TEST_WORKSPACE_ID));
    const connectorSkill = bound.find((s) => s.manifest.name === CONNECTOR_SKILL_NAME);
    expect(connectorSkill).toBeDefined();
    expect(connectorSkill?.manifest.scope).toBe("provided");
    expect(connectorSkill?.manifest.toolAffinity).toEqual(["ai-nimblebrain-test-mcp__*"]);
  });

  it("does NOT bind the app-guide skill when the connector is already on the appContext path", async () => {
    // When `appContext.serverName` is the server, its `skill://<name>/SKILL.md`
    // body is already injected via `<app-guide>` by `discoverServerSkills` on
    // the focused-app path. Discovery must skip that skill or the same content
    // reaches the model twice under two different framings.
    const chat = await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "scoped chat",
      appContext: { appName: "test", serverName: "ai-nimblebrain-test-mcp" },
      allowedTools: ["ai-nimblebrain-test-mcp__doit"],
    });

    const store = await runtime.resolveConversationStore(
      TEST_WORKSPACE_ID,
      chat.conversationId,
      DEV_IDENTITY.id,
    );
    const events = await store!.readEvents(chat.conversationId);
    const skillsLoaded = firstStoredEvent(events, "skills.loaded");
    expect(skillsLoaded).toBeDefined();
    const connectorEntry = skillsLoaded.skills.find((s) => s.id === "skill://test/SKILL.md");
    // `<app-guide>` is its only home.
    expect(connectorEntry).toBeUndefined();
  });

  it("derives the companion reference URI from the discovered skill path, not the source slug", async () => {
    // The server (slug `ai-nimblebrain-test-mcp`) publishes both its skill and its
    // reference under the SHORT `skill://test/…` path. The focused-app briefing must
    // derive the reference from the discovered SKILL.md URI (`skill://test/reference`),
    // never from the source slug.
    lastPrompt = undefined;
    await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "scoped chat with reference",
      appContext: { appName: "test", serverName: "ai-nimblebrain-test-mcp" },
      allowedTools: ["ai-nimblebrain-test-mcp__doit"],
    });
    // compose.ts renders "read the `skill://test/reference` resource" into <app-guide>.
    const prompt = lastPromptText();
    expect(prompt).toContain("skill://test/reference");
    // The old slug-based guess must NOT appear.
    expect(prompt).not.toContain("ai-nimblebrain-test-mcp/reference");
  });

  it("does NOT load the connector skill when none of its tools are active", async () => {
    // No tools allowed → activeTools is empty after surfaceTools filters.
    // Connector skill is `tool_affined` to ai-nimblebrain-test-mcp__* and must NOT load.
    const chat = await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "hi without tools",
      allowedTools: [],
    });

    const store = await runtime.resolveConversationStore(
      TEST_WORKSPACE_ID,
      chat.conversationId,
      DEV_IDENTITY.id,
    );
    const events = await store!.readEvents(chat.conversationId);
    const skillsLoaded = firstStoredEvent(events, "skills.loaded");
    expect(skillsLoaded).toBeDefined();
    const connectorEntry = skillsLoaded.skills.find((s) => s.id === "skill://test/SKILL.md");
    expect(connectorEntry).toBeUndefined();
  });

  it("does not let one workspace's discovery answer for another", async () => {
    // Discovery that resolves a server name against whichever workspace
    // registry iterates first, and caches the result under the bare name, gives
    // a connector installed in several workspaces ONE shared answer: whichever
    // instance wins the race speaks for all of them, and an instance that
    // publishes nothing (or is transiently unreachable) decides the skill for
    // everyone. That moves the catalog and the surface-once candidates
    // together, since both read this.
    //
    // Both workspaces must hold a source of the SAME name for the leak to
    // exist — a workspace with no such source never reaches discovery at all,
    // so it cannot observe the shared cache.
    const otherWsId = "ws_00593c3b06bb6694";
    await provisionTestWorkspace(runtime, otherWsId);

    const barrenServer = startRemoteMcpServer(createSkilllessFixtureServer);
    const barrenSource = new McpSource(
      "ai-nimblebrain-test-mcp", // same name, different instance
      { type: "remote", url: new URL(barrenServer.url), allowInsecure: true },
      new NoopEventSink(),
    );
    await barrenSource.start();
    runtime.getRegistryForWorkspace(otherWsId).addSource(barrenSource);

    try {
      // Warm from the workspace whose instance does publish a skill.
      const owning = await runtime.listActivatableSkills(TEST_WORKSPACE_ID, null);
      expect(owning.some((s) => s.name === CONNECTOR_SKILL_NAME)).toBe(true);

      // The other workspace's own instance publishes none, so it must see
      // none — not its neighbour's cached answer under the same name.
      const other = await runtime.listActivatableSkills(otherWsId, null);
      expect(other.some((s) => s.name === CONNECTOR_SKILL_NAME)).toBe(false);
    } finally {
      await barrenSource.stop();
      barrenServer.close();
    }
  });

  it("discovers the workspace's connector skills once per turn", async () => {
    // A turn needs both halves of the connector-skill partition: the `always` half
    // for the context channel and the tool-affined half for the catalog and the
    // engine's bound-skill candidates. Two independent discoveries would walk
    // the registry and re-synthesize every skill a second time each turn.
    //
    // Counting MCP round-trips would not catch a regression here: the 5-minute
    // `skillResourceCache` absorbs the second discovery's `resources/list`, so
    // the waste is registry-walk and synthesis, invisible on the wire. The call
    // itself is the only honest probe.
    // biome-ignore lint/complexity/useLiteralKeys: loadConnectorSkills is private; bracket access is TypeScript's typed path to it
    const discover = runtime["loadConnectorSkills"];
    const spy = mock(discover.bind(runtime));
    // biome-ignore lint/complexity/useLiteralKeys: loadConnectorSkills is private; bracket access is TypeScript's typed path to it
    runtime["loadConnectorSkills"] = spy;
    try {
      await runtime.chat({
        identity: DEV_IDENTITY,
        workspaceId: TEST_WORKSPACE_ID,
        message: "one discovery please",
        allowedTools: ["ai-nimblebrain-test-mcp__doit"],
      });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      // biome-ignore lint/complexity/useLiteralKeys: loadConnectorSkills is private; bracket access is TypeScript's typed path to it
      runtime["loadConnectorSkills"] = discover;
    }
  });
});

/**
 * Mid-turn promotion path.
 *
 * A server whose tool is behind PROGRESSIVE DISCLOSURE — activated mid-turn via
 * `nb__manage_tools` — is not in the turn-start tool set. Its connector skills
 * feed the surface-once connector-skill channel, which fires on tool PROMOTION,
 * so the guidance arrives the moment the tool goes live.
 *
 * This uses its own Runtime with a SCRIPTED model (the shared capturing model
 * has no response queue): turn 1 promotes the fixture tool, turn 2 finishes
 * WITHOUT calling it — proving the skill surfaces on promotion, before any
 * tool.start.
 */
const promoDir = join(tmpdir(), `nimblebrain-connector-skills-promo-${Date.now()}`);
let promoRuntime: Runtime;
let promoSource: McpSource;
let promoServer: RemoteMcpFixture;

// The fixture tool is not in the turn-start active set (behind progressive
// disclosure); the model promotes it by its workspace-namespaced name.
const PROMOTED_TOOL = "ai-nimblebrain-test-mcp__doit";
const MANAGE_TOOLS = "nb__manage_tools";

describe("connector-skill adapter — mid-turn tool promotion", () => {
  beforeAll(async () => {
    mkdirSync(promoDir, { recursive: true });

    const model = createEchoModel({
      responses: [
        // Turn 1: promote the fixture tool mid-turn. Its tools are NOT in the
        // turn-start active set.
        {
          toolCalls: [
            {
              toolCallId: "call-promote",
              toolName: MANAGE_TOOLS,
              input: JSON.stringify({ add: [PROMOTED_TOOL] }),
            },
          ],
        },
        // Turn 2: finish WITHOUT calling the promoted tool — the skill must
        // already have surfaced on promotion (not at a later tool.start).
        { text: "done" },
      ],
    });

    // Promotion (`nb__manage_tools`) is the native engine's: a worker reaches an
    // unlisted tool through `nb__call_tool`, which call-tool-projection.test.ts
    // covers. This goes with the engine (ADR-0088).
    promoRuntime = await Runtime.start({
      identityProvider: devProvider,
      languageModel: model,
      logging: { disabled: true },
      workDir: promoDir,
      telemetry: { enabled: false },
    });
    await provisionTestWorkspace(promoRuntime);

    promoServer = startRemoteMcpServer(createSkillFixtureServer);
    promoSource = new McpSource(
      "ai-nimblebrain-test-mcp",
      { type: "remote", url: new URL(promoServer.url), allowInsecure: true },
      new NoopEventSink(),
    );
    await promoSource.start();
    promoRuntime.getRegistryForWorkspace(TEST_WORKSPACE_ID).addSource(promoSource);
  });

  afterAll(async () => {
    try {
      await promoSource.stop();
    } catch {
      // already stopped
    }
    promoServer.close();
    await promoRuntime.shutdown();
    if (existsSync(promoDir)) rmSync(promoDir, { recursive: true });
  });

  it("surfaces the connector skill when its tool is promoted mid-turn (not in the turn-start set)", async () => {
    const chat = await promoRuntime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "do the thing",
      // Pre-filter the turn-start active set down to system tools only: the
      // fixture tool is excluded, so it's behind progressive disclosure. It stays
      // in the workspace registry, so `nb__manage_tools` can still promote it.
      allowedTools: ["nb__manage_tools"],
    });

    const store = await promoRuntime.resolveConversationStore(
      TEST_WORKSPACE_ID,
      chat.conversationId,
      DEV_IDENTITY.id,
    );
    const events = await store!.readEvents(chat.conversationId);

    // Precondition: the connector skill did NOT load at turn start.
    const skillsLoaded = firstStoredEvent(events, "skills.loaded");
    const turnStartConnector = skillsLoaded?.skills.find((s) => s.id === "skill://test/SKILL.md");
    expect(turnStartConnector).toBeUndefined();

    // The fixture tool was promoted mid-turn via nb__manage_tools (tool.promoted
    // itself is transient telemetry the store doesn't persist; the manage_tools
    // result is the persisted proof it went live).
    const manageDone = firstStoredEvent(events, "tool.done", (e) => e.name === MANAGE_TOOLS);
    expect(manageDone?.output).toContain("Promoted 1/1");

    // The connector skill surfaced via the connector-skill channel ON PROMOTION —
    // this is the exact regression the fix closes.
    const injected = firstStoredEvent(events, "ai.nimblebrain.connector.skill.injected");
    expect(injected).toBeDefined();
    expect(injected?.skillName).toBe("connector:ai-nimblebrain-test-mcp:test");
    expect(injected?.skillBody).toContain("How to use the test server");

    // And it rides the conversation history as a `<connector-skill>` block
    // inside the iteration's tool result — the surface-once channel, never the
    // cached system prefix, and never a user message after a tool message (a
    // 400 on some Chat Completions APIs).
    const history = reconstructMessages(events);
    const historyText = history
      .map((m) =>
        typeof m.content === "string"
          ? m.content
          : (m.content as ReadonlyArray<{ text?: string; output?: { value?: unknown } }>)
              .map((p) => p.text ?? String(p.output?.value ?? ""))
              .join("\n"),
      )
      .join("\n");
    expect(historyText).toContain("<connector-skill");
    expect(history.some((m, i) => m.role === "user" && history[i - 1]?.role === "tool")).toBe(
      false,
    );
  });
});

/**
 * Declared loading-strategy is honored end-to-end.
 *
 * A server exposes TWO skill resources whose only difference is the strategy
 * they declare in `metadata.nimblebrain.loading-strategy`:
 *   - `skill://always-guide/SKILL.md` → `always`
 *   - `skill://dynamic-usage/SKILL.md` → declares nothing (defaults to `dynamic`)
 *
 * The `always` skill must compose into context EVERY turn, even when none of the
 * server's tools are in the active set. The `dynamic` skill must stay
 * tool-gated. Both must be
 * discovered from the same `resources/list`.
 */
const ALWAYS_SKILL_BODY = `---
name: always-guide
description: The always-on workflow for the multi server.
metadata:
  nimblebrain:
    loading-strategy: always
---

# Always-on workflow

ALWAYS_ON_WORKFLOW_MARKER — read this every turn.`;

const DYNAMIC_SKILL_BODY = `---
name: dynamic-usage
description: How to call the multi server's tools.
---

# Tool usage

DYNAMIC_USAGE_MARKER — call multi__doit correctly.`;

function createMultiSkillFixtureServer(): Server {
  const server = new Server(
    { name: "multi", version: "0.1.0" },
    { capabilities: { tools: {}, resources: {}, ...SKILLS_EXTENSION_CAPABILITY } },
  );

  server.setRequestHandler("tools/list", async () => ({
    tools: [
      {
        name: "doit",
        description: "Do the thing",
        inputSchema: { type: "object", properties: {} },
      },
    ],
  }));

  server.setRequestHandler("tools/call", async () => ({
    content: [{ type: "text", text: "done" }],
  }));

  server.setRequestHandler("resources/list", async () => ({
    resources: [
      { uri: "skill://always-guide/SKILL.md", name: "always-guide", mimeType: "text/markdown" },
      { uri: "skill://dynamic-usage/SKILL.md", name: "dynamic-usage", mimeType: "text/markdown" },
    ],
  }));

  const bodies: Record<string, string> = {
    "skill://always-guide/SKILL.md": ALWAYS_SKILL_BODY,
    "skill://dynamic-usage/SKILL.md": DYNAMIC_SKILL_BODY,
  };
  serveSkills(server, () => bodies);
  server.setRequestHandler("resources/read", async (request) => {
    const text = bodies[request.params.uri];
    if (text === undefined) throw new Error(`Resource not found: ${request.params.uri}`);
    return { contents: [{ uri: request.params.uri, mimeType: "text/markdown", text }] };
  });

  return server;
}

const multiDir = join(tmpdir(), `nimblebrain-connector-skills-multi-${Date.now()}`);
let multiRuntime: Runtime;
let multiSource: McpSource;
let multiServer: RemoteMcpFixture;
// Captures the composed prompt for the multi-skill runtime.
let multiPrompt: LanguageModelV4CallOptions["prompt"] | undefined;

function multiPromptText(): string {
  if (!multiPrompt) return "";
  return multiPrompt
    .map((m) =>
      typeof m.content === "string"
        ? m.content
        : m.content.map((p) => ("text" in p ? p.text : "")).join(" "),
    )
    .join("\n");
}

describe("connector-skill adapter — honors declared loading-strategy", () => {
  beforeAll(async () => {
    mkdirSync(multiDir, { recursive: true });
    const echo = createEchoModel();
    const capturing: LanguageModelV4 = {
      ...echo,
      doStream: (options: LanguageModelV4CallOptions) => {
        multiPrompt = options.prompt;
        return echo.doStream(options);
      },
    };

    multiRuntime = await Runtime.start({
      identityProvider: devProvider,
      ...onScriptedAgent(capturing),
      logging: { disabled: true },
      workDir: multiDir,
      telemetry: { enabled: false },
    });
    await provisionTestWorkspace(multiRuntime);

    multiServer = startRemoteMcpServer(createMultiSkillFixtureServer);
    multiSource = new McpSource(
      "ai-nimblebrain-multi-mcp",
      { type: "remote", url: new URL(multiServer.url), allowInsecure: true },
      new NoopEventSink(),
    );
    await multiSource.start();
    multiRuntime.getRegistryForWorkspace(TEST_WORKSPACE_ID).addSource(multiSource);
  });

  afterAll(async () => {
    try {
      await multiSource.stop();
    } catch {
      // already stopped
    }
    multiServer.close();
    await multiRuntime.shutdown();
    if (existsSync(multiDir)) rmSync(multiDir, { recursive: true });
  });

  it("composes the `always` skill into context even when the server's tools are NOT active", async () => {
    multiPrompt = undefined;
    // No server tools active.
    const chat = await multiRuntime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "hello",
      allowedTools: [],
    });

    const prompt = multiPromptText();
    // The `always` skill is unconditionally in context.
    expect(prompt).toContain("ALWAYS_ON_WORKFLOW_MARKER");
    // The `dynamic` skill is tool-gated and its tool isn't active — absent.
    expect(prompt).not.toContain("DYNAMIC_USAGE_MARKER");

    // It rides the always-on context channel, so it is reported in `skills.loaded`
    // as an always-on entry (`loadedBy: "always"`, layer 0). The Context Ledger
    // surfaces it as workspace/connector context the user configured.
    const store = await multiRuntime.resolveConversationStore(
      TEST_WORKSPACE_ID,
      chat.conversationId,
      DEV_IDENTITY.id,
    );
    const events = await store!.readEvents(chat.conversationId);
    const skillsLoaded = firstStoredEvent(events, "skills.loaded");
    const always = skillsLoaded?.skills.find((s) => s.id === "skill://always-guide/SKILL.md");
    expect(always?.loadedBy).toBe("always");
    expect(always?.layer).toBe(0);
  });

  it("keeps the `dynamic` skill for its tool's first call when the tool is active, beside the always skill in context", async () => {
    multiPrompt = undefined;
    const chat = await multiRuntime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "do it",
      allowedTools: ["ai-nimblebrain-multi-mcp__doit"],
    });

    const prompt = multiPromptText();
    // The always skill is in context; the dynamic one waits for its tool's
    // first call, even with the tool direct from turn start.
    expect(prompt).toContain("ALWAYS_ON_WORKFLOW_MARKER");
    expect(prompt).not.toContain("DYNAMIC_USAGE_MARKER");

    const store = await multiRuntime.resolveConversationStore(
      TEST_WORKSPACE_ID,
      chat.conversationId,
      DEV_IDENTITY.id,
    );
    const events = await store!.readEvents(chat.conversationId);
    const skillsLoaded = firstStoredEvent(events, "skills.loaded");
    // Only the always skill is recorded at turn start.
    const dynamicEntry = skillsLoaded?.skills.find(
      (s) => s.id === "skill://dynamic-usage/SKILL.md",
    );
    expect(dynamicEntry).toBeUndefined();
    const alwaysEntry = skillsLoaded?.skills.find((s) => s.id === "skill://always-guide/SKILL.md");
    expect(alwaysEntry?.loadedBy).toBe("always");
  });

  it("composes the `always` skill into an unattended task's context too (parity with chat)", async () => {
    // A task run composes through the same run-start door as chat, so an
    // `always` discovered skill must reach a scheduled/unattended run's context
    // even with no server tools active.
    multiPrompt = undefined;
    const result = await multiRuntime.executeTask({
      identity: DEV_IDENTITY,
      prompt: "run the workflow",
      workspaceId: TEST_WORKSPACE_ID,
      allowedTools: [],
    });
    expect(result.stopReason).toBe("complete");

    const prompt = multiPromptText();
    expect(prompt).toContain("ALWAYS_ON_WORKFLOW_MARKER");
    // The `dynamic` skill stays tool-gated on the task path too.
    expect(prompt).not.toContain("DYNAMIC_USAGE_MARKER");
  });
});

// ── A declared tool-affinity that names no tool of its connector ────────────

const AFFINITY_SERVER = "ai-nimblebrain-affinity-mcp";
const OVERLAY_SERVER = "ai-nimblebrain-overlaid-mcp";

/** A server with one tool set and the given `skill://<name>/SKILL.md` skills. */
function createAffinityFixtureServer(tools: string[], skills: Record<string, string>): Server {
  const server = new Server(
    { name: "affinity", version: "0.1.0" },
    { capabilities: { tools: {}, resources: {}, ...SKILLS_EXTENSION_CAPABILITY } },
  );
  server.setRequestHandler("tools/list", async () => ({
    tools: tools.map((name) => ({
      name,
      description: `Do ${name}`,
      inputSchema: { type: "object", properties: {} },
    })),
  }));
  server.setRequestHandler("tools/call", async () => ({
    content: [{ type: "text", text: "done" }],
  }));
  const bodies = Object.fromEntries(
    Object.entries(skills).map(([name, body]) => [`skill://${name}/SKILL.md`, body]),
  );
  server.setRequestHandler("resources/list", async () => ({
    resources: Object.keys(skills).map((name) => ({
      uri: `skill://${name}/SKILL.md`,
      name,
      mimeType: "text/markdown",
    })),
  }));
  serveSkills(server, () => bodies);
  server.setRequestHandler("resources/read", async (request) => {
    const text = bodies[request.params.uri];
    if (text === undefined) throw new Error(`Resource not found: ${request.params.uri}`);
    return { contents: [{ uri: request.params.uri, mimeType: "text/markdown", text }] };
  });
  return server;
}

function affinitySkill(name: string, affinity: string[]): string {
  const declared =
    affinity.length === 0
      ? "    tool-affinity: []"
      : `    tool-affinity:\n${affinity.map((a) => `      - ${a}`).join("\n")}`;
  return `---
name: ${name}
description: Guidance for ${name}.
metadata:
  nimblebrain:
${declared}
---

# ${name}`;
}

describe("connector-skill adapter — unmatched tool-affinity", () => {
  const dir = join(tmpdir(), `nimblebrain-connector-skills-affinity-${Date.now()}`);
  let affinityRuntime: Runtime;
  const servers: RemoteMcpFixture[] = [];
  const sources: McpSource[] = [];

  async function addSource(name: string, server: () => Server): Promise<void> {
    const fixture = startRemoteMcpServer(server);
    servers.push(fixture);
    const source = new McpSource(
      name,
      { type: "remote", url: new URL(fixture.url), allowInsecure: true },
      new NoopEventSink(),
    );
    await source.start();
    sources.push(source);
    affinityRuntime.getRegistryForWorkspace(TEST_WORKSPACE_ID).addSource(source);
  }

  beforeAll(async () => {
    mkdirSync(dir, { recursive: true });
    affinityRuntime = await Runtime.start({
      identityProvider: devProvider,
      ...onScriptedAgent(),
      logging: { disabled: true },
      workDir: dir,
      telemetry: { enabled: false },
    });
    await provisionTestWorkspace(affinityRuntime);

    await addSource(AFFINITY_SERVER, () =>
      createAffinityFixtureServer(["draft_email", "send_email"], {
        writing: affinitySkill("writing", ["draft_email"]),
        outreach: affinitySkill("outreach", ["draft_emial", "send_*"]),
        reference: affinitySkill("reference", []),
      }),
    );

    // A connector with a curated overlay whose affinity names a tool it lacks.
    await addSource(OVERLAY_SERVER, () => createAffinityFixtureServer(["list_pages"], {}));
    materializeConnectorSkill({
      connectorSkillsDir: affinityRuntime
        .getWorkspaceContext(TEST_WORKSPACE_ID)
        .getDataPath(CONNECTOR_SKILLS_SUBDIR),
      serverName: OVERLAY_SERVER,
      overlayBody: `${affinitySkill("pages-usage", ["create_page"])}\n\nConfirm the parent page.`,
      source: "plugin:pages@nimblebrain:pages-usage",
      now: "2026-01-01T00:00:00.000Z",
    });
    // The plugin's record lists the skill bound to the connection.
    await affinityRuntime.getPluginRecords().put(
      { kind: "workspace", wsId: TEST_WORKSPACE_ID },
      {
        address: "pages@nimblebrain",
        digest: `sha256:${"d".repeat(64)}`,
        type: "application/agent-plugins+zip",
        installedAt: "2026-01-01T00:00:00.000Z",
        connectors: [
          {
            key: "pages",
            name: "ai.nimblebrain/overlaid-mcp",
            server: {
              name: "ai.nimblebrain/overlaid-mcp",
              description: "Pages",
              version: "1.0.0",
              remotes: [{ type: "streamable-http", url: servers[1]!.url }],
            },
          },
        ],
        skills: [{ name: "pages-usage", server: "pages", sha: "a1" }],
        starters: [],
      },
    );
    await affinityRuntime
      .getLifecycle()
      .seedInstance(
        OVERLAY_SERVER,
        OVERLAY_SERVER,
        { url: servers[1]!.url, serverName: OVERLAY_SERVER, installedBy: "pages@nimblebrain" },
        undefined,
        TEST_WORKSPACE_ID,
      );
  });

  afterAll(async () => {
    for (const s of sources) {
      try {
        await s.stop();
      } catch {
        // already stopped
      }
    }
    for (const f of servers) f.close();
    await affinityRuntime.shutdown();
    if (existsSync(dir)) rmSync(dir, { recursive: true });
  });

  it("warns once per skill whose declared patterns name no advertised tool", async () => {
    const warn = spyOn(log, "warn");
    try {
      // Two discoveries: the second is served from the discovery cache and the
      // overlay's check is recorded for its version, so neither warns again.
      await affinityRuntime.listActivatableSkills(TEST_WORKSPACE_ID, null);
      await affinityRuntime.listActivatableSkills(TEST_WORKSPACE_ID, null);
      const unmatched = warn.mock.calls
        .map((c) => c[1] as Record<string, unknown> | undefined)
        .filter((f) => f?.event === "skills.tool_affinity.unmatched");
      expect(unmatched).toHaveLength(2);
      expect(unmatched).toContainEqual({
        event: "skills.tool_affinity.unmatched",
        workspace_id: TEST_WORKSPACE_ID,
        server: AFFINITY_SERVER,
        skill: "outreach",
        patterns: [`${AFFINITY_SERVER}__draft_emial`],
      });
      expect(unmatched).toContainEqual({
        event: "skills.tool_affinity.unmatched",
        workspace_id: TEST_WORKSPACE_ID,
        server: OVERLAY_SERVER,
        skill: "pages-usage",
        patterns: [`${OVERLAY_SERVER}__create_page`],
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("binds a published skill only to the tools it declares", async () => {
    const { bound } = await asDevUser(() =>
      affinityRuntime.describeRequestSkills(TEST_WORKSPACE_ID),
    );
    // `writing` declares `draft_email`; without its declared affinity it would
    // be bound to every tool of the server and load for `send_email` too.
    const writing = bound.find((s) => s.sourcePath === "skill://writing/SKILL.md");
    expect(writing?.manifest.toolAffinity).toEqual([`${AFFINITY_SERVER}__draft_email`]);
  });

  it("never loads a published skill that declares an empty tool-affinity", async () => {
    for (const tool of ["draft_email", "send_email"]) {
      const chat = await affinityRuntime.chat({
        identity: DEV_IDENTITY,
        workspaceId: TEST_WORKSPACE_ID,
        message: "go",
        allowedTools: [`${AFFINITY_SERVER}__${tool}`],
      });
      const store = await affinityRuntime.resolveConversationStore(
        TEST_WORKSPACE_ID,
        chat.conversationId,
        DEV_IDENTITY.id,
      );
      const events = await store!.readEvents(chat.conversationId);
      const loaded = firstStoredEvent(events, "skills.loaded");
      expect(loaded?.skills.map((s) => s.id) ?? []).not.toContain("skill://reference/SKILL.md");
    }
    // Catalog-only: bound to no tool, so no call is held for it.
    const { bound } = await asDevUser(() =>
      affinityRuntime.describeRequestSkills(TEST_WORKSPACE_ID),
    );
    expect(bound.some((s) => s.sourcePath === "skill://reference/SKILL.md")).toBe(false);
  });
});
