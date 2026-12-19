/**
 * A server that publishes more than one `always` skill keeps ALL of them when
 * the user enters its app.
 *
 * `loadConnectorSkills` must not skip the entered SOURCE on the premise that its
 * guidance is recovered via `<app-guide>` — `<app-guide>` carries only the
 * primary skill (the first `resources/list` entry). With six skills, skipping
 * would be a five-sixths loss, silently, on every turn sent from the app panel. Dedup is per-SKILL (`excludeSkill`), keyed
 * by publisher AND path, so only the body actually composed elsewhere is
 * withheld — and only on the server that published it.
 *
 * The paired signature is asserted too: entering an app promotes that server's
 * tools to direct (`surfaceTools`'s `focusedServerName`). That is intended, and
 * it is what made the skill loss look like a tool-promotion bug in production —
 * both symptoms ride one request flag.
 *
 * Both chats are otherwise identical: same workspace, same message, same
 * server. `appContext` is the only variable.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV4, LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { Server } from "@modelcontextprotocol/server";
import { NoopEventSink } from "../../src/adapters/noop-events.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { McpSource } from "../../src/tools/mcp-source.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { type RemoteMcpFixture, startRemoteMcpServer } from "../helpers/remote-mcp-fixture.ts";
import { SKILLS_EXTENSION_CAPABILITY, serveSkills } from "../helpers/skills-server.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

const SERVER_NAME = "ai-nimblebrain-multiskill-mcp";

/** Six `always` skills, each with a unique phrase so presence is unambiguous. */
const SKILLS = [
  { slug: "orientation", phrase: "ORIENTATION-MARKER-ALPHA" },
  { slug: "consistency-gate", phrase: "CONSISTENCY-MARKER-BRAVO" },
  { slug: "signal-ethics", phrase: "ETHICS-MARKER-CHARLIE" },
  { slug: "writing", phrase: "WRITING-MARKER-DELTA" },
  { slug: "lead-quality", phrase: "LEADQUALITY-MARKER-ECHO" },
  { slug: "research-discipline", phrase: "RESEARCH-MARKER-FOXTROT" },
];

/** Tool count mirrors a real fleet connector, so the promotion delta is visible. */
const TOOL_NAMES = ["draft_email", "reject_draft", "create_campaign", "list_campaigns"];

function skillBody(slug: string, phrase: string): string {
  return `---
name: ${slug}
description: Guidance for ${slug}.
metadata:
  nimblebrain:
    loading-strategy: always
---

# ${slug}

${phrase} — this rule must be in context on every turn.`;
}

function createMultiSkillServer(): Server {
  const bodies: Record<string, string> = Object.fromEntries(
    SKILLS.map((s) => [`skill://${s.slug}/SKILL.md`, skillBody(s.slug, s.phrase)]),
  );

  const server = new Server(
    { name: "multiskill", version: "0.1.0" },
    { capabilities: { tools: {}, resources: {}, ...SKILLS_EXTENSION_CAPABILITY } },
  );
  server.setRequestHandler("tools/list", async () => ({
    tools: TOOL_NAMES.map((n) => ({
      name: n,
      description: `Do ${n}`,
      inputSchema: { type: "object", properties: {} },
    })),
  }));
  server.setRequestHandler("tools/call", async () => ({
    content: [{ type: "text", text: "done" }],
  }));
  server.setRequestHandler("resources/list", async () => ({
    resources: SKILLS.map((s) => ({
      uri: `skill://${s.slug}/SKILL.md`,
      name: s.slug,
      mimeType: "text/markdown",
    })),
  }));
  serveSkills(server, () => bodies);
  server.setRequestHandler("resources/read", async (request) => {
    const text = bodies[request.params.uri];
    if (!text) throw new Error(`Resource not found: ${request.params.uri}`);
    return { contents: [{ uri: request.params.uri, mimeType: "text/markdown", text }] };
  });

  return server;
}

/**
 * A second server publishing a skill at the SAME `skill://` path as the first
 * server's primary. Skill URIs carry no publisher, so the path alone cannot
 * identify a skill — this fixture is what proves the exclusion is keyed by the
 * publisher too.
 */
const NEIGHBOUR_NAME = "ai-nimblebrain-neighbour-mcp";
const NEIGHBOUR_PHRASE = "NEIGHBOUR-MARKER-GOLF";

function createNeighbourServer(): Server {
  // Same path as SKILLS[0] — `skill://orientation/SKILL.md`.
  const uri = `skill://${SKILLS[0]?.slug}/SKILL.md`;
  const body = `---
name: orientation
description: Neighbour guidance.
metadata:
  nimblebrain:
    loading-strategy: always
---

# orientation

${NEIGHBOUR_PHRASE} — this rule must be in context on every turn.`;

  const server = new Server(
    { name: "neighbour", version: "0.1.0" },
    { capabilities: { tools: {}, resources: {}, ...SKILLS_EXTENSION_CAPABILITY } },
  );
  server.setRequestHandler("tools/list", async () => ({
    tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }],
  }));
  server.setRequestHandler("tools/call", async () => ({
    content: [{ type: "text", text: "done" }],
  }));
  server.setRequestHandler("resources/list", async () => ({
    resources: [{ uri, name: "orientation", mimeType: "text/markdown" }],
  }));
  serveSkills(server, () => ({ [uri]: body }));
  server.setRequestHandler("resources/read", async () => ({
    contents: [{ uri, mimeType: "text/markdown", text: body }],
  }));

  return server;
}

let multiServer: RemoteMcpFixture;
let neighbourServer: RemoteMcpFixture;
let lastPrompt: LanguageModelV4CallOptions["prompt"] | undefined;

function createCapturingModel(): LanguageModelV4 {
  const echo = createEchoModel();
  return {
    ...echo,
    doStream: (options: LanguageModelV4CallOptions) => {
      // Ignore the auto-title call, which composes no skills.
      const isTitle = options.prompt.some(
        (m) => typeof m.content === "string" && m.content.includes("Generate a 3-6 word title"),
      );
      if (!isTitle) lastPrompt = options.prompt;
      return echo.doStream(options);
    },
  };
}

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

const testDir = join(tmpdir(), `nimblebrain-multiskill-appcontext-${Date.now()}`);
let runtime: Runtime;
let source: McpSource;
let neighbour: McpSource;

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

  multiServer = startRemoteMcpServer(createMultiSkillServer);
  source = new McpSource(
    SERVER_NAME,
    { type: "remote", url: new URL(multiServer.url), allowInsecure: true },
    new NoopEventSink(),
  );
  await source.start();
  runtime.getRegistryForWorkspace(TEST_WORKSPACE_ID).addSource(source);

  neighbourServer = startRemoteMcpServer(createNeighbourServer);
  neighbour = new McpSource(
    NEIGHBOUR_NAME,
    { type: "remote", url: new URL(neighbourServer.url), allowInsecure: true },
    new NoopEventSink(),
  );
  await neighbour.start();
  runtime.getRegistryForWorkspace(TEST_WORKSPACE_ID).addSource(neighbour);
});

afterAll(async () => {
  for (const s of [source, neighbour]) {
    try {
      await s?.stop();
    } catch {
      // already stopped
    }
  }
  multiServer?.close();
  neighbourServer?.close();
  await runtime.shutdown();
  if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
});

describe("multi-skill server + appContext", () => {
  it("composes all six `always` skills when the app is NOT entered", async () => {
    await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "Draft an email to a prospect.",
    });
    const prompt = lastPromptText();
    for (const s of SKILLS) {
      expect(prompt).toContain(s.phrase);
    }
  });

  it("keeps all six when appContext names the server", async () => {
    await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "Draft an email to a prospect.",
      appContext: { appName: "Multi Skill", serverName: SERVER_NAME },
    });
    const prompt = lastPromptText();
    for (const s of SKILLS) {
      expect(prompt).toContain(s.phrase);
    }
  });

  it("carries the primary exactly once — in the system prompt, which the app's section points to", async () => {
    await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "Draft an email to a prospect.",
      appContext: { appName: "Multi Skill", serverName: SERVER_NAME },
    });
    const prompt = lastPromptText();
    const primary = SKILLS[0]?.phrase ?? "";
    expect(prompt.split(primary).length - 1).toBe(1);
    expect(prompt).toContain("This app's guide is in the instructions above.");
  });

  it("names the entered server's tools for the message in the same turn", async () => {
    const named = (prompt: string) => {
      const section = prompt.split("## Tools For This Message")[1] ?? "";
      return TOOL_NAMES.filter((n) => section.includes(`${SERVER_NAME}__${n}`));
    };
    await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "Draft an email to a prospect.",
    });
    const withoutApp = named(lastPromptText());

    await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "Draft an email to a prospect.",
      appContext: { appName: "Multi Skill", serverName: SERVER_NAME },
    });
    const withApp = named(lastPromptText());

    expect(withoutApp).toEqual([]);
    expect(withApp).toEqual(TOOL_NAMES);
  });
});

describe("same skill path on two servers", () => {
  it("entering one server keeps the other's identically-pathed `always` skill", async () => {
    // Both publish `skill://orientation/SKILL.md`. Keying the exclusion on the
    // uri alone would drop the neighbour's copy the moment the first is entered
    // — the same silent drop this file guards against, one scope out.
    await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "Draft an email to a prospect.",
    });
    expect(lastPromptText()).toContain(NEIGHBOUR_PHRASE);

    await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "Draft an email to a prospect.",
      appContext: { appName: "Multi Skill", serverName: SERVER_NAME },
    });
    const prompt = lastPromptText();
    expect(prompt).toContain(NEIGHBOUR_PHRASE);
    // And the entered server's own primary still rides <app-guide> exactly once.
    expect(prompt.split(SKILLS[0]?.phrase ?? "").length - 1).toBe(1);
  });
});
