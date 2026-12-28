/**
 * End-to-end: a server-published skill fires on a declared trigger phrase.
 *
 * A connector ships skills as `skill://…/SKILL.md` resources and can declare
 * `triggers` in frontmatter exactly like a filesystem skill. Two independent
 * blockers meant it could never fire (#977):
 *
 *   1. The discovery path parsed `loading-strategy` and `priority` only, so
 *      `triggers` never reached the synthesized manifest. Identical frontmatter
 *      behaved differently by origin, silently — the file parsed fine and the
 *      manifest carried `triggers: undefined`.
 *   2. The per-request `SkillMatcher` was loaded with the conversation pool
 *      only. Server-published skills were discovered later, in the tool-affinity
 *      selection path, and handed to nothing else.
 *
 * The load-bearing case here is `allowedTools: []`: with none of the server's
 * tools in the active set, tool-affinity CANNOT select the skill, so a hit
 * proves the trigger channel carried it and nothing else did. That is what
 * makes triggers worth having — a capture contract ("the human corrected a
 * fact") must fire whether or not the connector's tools survived progressive
 * disclosure, and the model is the party least likely to notice it should
 * activate the skill from the catalog itself.
 *
 * Every assertion here reads a real `runtime.chat()` turn: the matched name off
 * `ChatResult`, the mechanism off the persisted `skills.loaded` event, and the
 * body off the prompt the model actually received.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV4, LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { Server } from "@modelcontextprotocol/server";
import { NoopEventSink } from "../../src/adapters/noop-events.ts";
import type { SkillsLoadedEntry } from "../../src/conversation/types.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { McpSource } from "../../src/tools/mcp-source.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { type RemoteMcpFixture, startRemoteMcpServer } from "../helpers/remote-mcp-fixture.ts";
import { SKILLS_EXTENSION_CAPABILITY, serveSkills } from "../helpers/skills-server.ts";
import { firstStoredEvent } from "../helpers/stored-events.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

/** Reverse-DNS slug, like a real fleet connector — never the skill's own name. */
const SERVER_NAME = "ai-nimblebrain-capture-mcp";
const CONNECTOR_SKILL_NAME = `connector:${SERVER_NAME}:capture`;
const TOOL_NAME = `${SERVER_NAME}__record`;

/** Declared on the server skill. Distinctive enough that nothing else matches it. */
const CAPTURE_TRIGGER = "that is wrong";
/** Claimed by BOTH the server skill and a workspace-tier skill, to pin pool order. */
const CONTESTED_TRIGGER = "onboard a new client";

const CAPTURE_BODY_MARKER = "Record the correction before answering.";

const SKILL_MD = `---
name: capture
description: Capture corrections the human makes to stored facts.
metadata:
  nimblebrain:
    loading-strategy: dynamic
    priority: 40
    triggers:
      - "${CAPTURE_TRIGGER}"
      - "${CONTESTED_TRIGGER}"
---

# Capture

${CAPTURE_BODY_MARKER}`;

/** A second published skill that declares NO triggers — the negative control. */
const QUIET_SKILL_MD = `---
name: quiet
description: Guidance with no trigger phrases.
---

# Quiet

Nothing here should ever trigger-match.`;

const WS_SKILL_NAME = "workspace-onboarding";

function createFixtureServer(): Server {
  const bodies: Record<string, string> = {
    "skill://capture/SKILL.md": SKILL_MD,
    "skill://quiet/SKILL.md": QUIET_SKILL_MD,
  };

  const server = new Server(
    { name: "capture", version: "0.1.0" },
    { capabilities: { tools: {}, resources: {}, ...SKILLS_EXTENSION_CAPABILITY } },
  );

  server.setRequestHandler("tools/list", async () => ({
    tools: [
      {
        name: "record",
        description: "Record a fact",
        inputSchema: { type: "object", properties: {} },
      },
    ],
  }));

  server.setRequestHandler("tools/call", async () => ({
    content: [{ type: "text", text: "recorded" }],
  }));

  server.setRequestHandler("resources/list", async () => ({
    resources: [
      { uri: "skill://capture/SKILL.md", name: "capture", mimeType: "text/markdown" },
      { uri: "skill://quiet/SKILL.md", name: "quiet", mimeType: "text/markdown" },
    ],
  }));

  serveSkills(server, () => bodies);
  server.setRequestHandler("resources/read", async (request) => {
    const text = bodies[request.params.uri];
    if (!text) throw new Error(`Resource not found: ${request.params.uri}`);
    return { contents: [{ uri: request.params.uri, mimeType: "text/markdown", text }] };
  });

  return server;
}

// Captures the prompt the model receives, so the test can assert on the
// assembled system prompt — no event carries the composed text.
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

/** Count non-overlapping occurrences of `needle` in `haystack`. */
function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** The `skills.loaded` entries persisted for a conversation's latest turn. */
async function loadedSkills(conversationId: string): Promise<SkillsLoadedEntry[]> {
  const store = await runtime.resolveConversationStore(
    TEST_WORKSPACE_ID,
    conversationId,
    DEV_IDENTITY.id,
  );
  const events = await store!.readEvents(conversationId);
  const skillsLoaded = firstStoredEvent(events, "skills.loaded");
  expect(skillsLoaded).toBeDefined();
  return skillsLoaded.skills;
}

const testDir = join(tmpdir(), `nimblebrain-connector-skill-triggers-${Date.now()}`);
let runtime: Runtime;
let captureSource: McpSource;
let captureServer: RemoteMcpFixture;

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

  // A workspace-tier skill claiming the CONTESTED trigger. `match()` returns the
  // first hit and exactly one skill per message, so pool order decides who wins.
  const wsSkillsDir = join(testDir, "workspaces", TEST_WORKSPACE_ID, "skills");
  mkdirSync(wsSkillsDir, { recursive: true });
  writeFileSync(
    join(wsSkillsDir, `${WS_SKILL_NAME}.md`),
    `---
name: ${WS_SKILL_NAME}
description: The team's own onboarding rules.
metadata:
  nimblebrain:
    loading-strategy: dynamic
    priority: 30
    triggers:
      - "${CONTESTED_TRIGGER}"
---

Workspace onboarding rules.
`,
  );

  captureServer = startRemoteMcpServer(createFixtureServer);
  captureSource = new McpSource(
    SERVER_NAME,
    { type: "remote", url: new URL(captureServer.url), allowInsecure: true },
    new NoopEventSink(),
  );
  await captureSource.start();
  runtime.getRegistryForWorkspace(TEST_WORKSPACE_ID).addSource(captureSource);
});

afterAll(async () => {
  try {
    await captureSource.stop();
  } catch {
    // already stopped
  }
  captureServer.close();
  await runtime.shutdown();
  if (existsSync(testDir)) rmSync(testDir, { recursive: true });
});

describe("server-published skill triggers", () => {
  it("fires on a declared phrase with NONE of the server's tools active", async () => {
    // `allowedTools: []` removes every route except the trigger: with no
    // `ai-nimblebrain-capture-mcp__*` tool in the active set, tool-affinity
    // cannot select this skill. A hit is the trigger channel or nothing.
    lastPrompt = undefined;
    const chat = await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: `Actually ${CAPTURE_TRIGGER} — we stopped doing that last year.`,
      allowedTools: [],
    });

    expect(chat.skillName).toBe(CONNECTOR_SKILL_NAME);

    const entry = loadedFor(await loadedSkills(chat.conversationId), "skill://capture/SKILL.md");
    expect(entry?.loadedBy).toBe("trigger");
    expect(entry?.reason).toBe(`trigger matched "${CAPTURE_TRIGGER}"`);
    expect(entry?.layer).toBe(4);

    // The point of firing is that the guidance reaches the model.
    const prompt = lastPromptText();
    expect(prompt).toContain("<skill-instructions>");
    expect(prompt).toContain(CAPTURE_BODY_MARKER);
  });

  it("does not fire on a message naming no declared phrase", async () => {
    const chat = await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "just a plain unrelated greeting",
      allowedTools: [],
    });
    expect(chat.skillName).toBeNull();
  });

  it("never fires a published skill that declares no triggers", async () => {
    // `quiet` is discovered and synthesized from the same server; it just has no
    // phrases. Nothing about being server-published should make it matchable.
    const chat = await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "Nothing here should ever trigger-match, quiet skill.",
      allowedTools: [],
    });
    expect(chat.skillName).toBeNull();
  });

  it("lets a workspace-authored skill win a phrase a connector also claims", async () => {
    // `match()` returns the FIRST hit, one skill per message. Adding published
    // skills to the pool makes workspace/connector collisions possible, so the
    // order is load-bearing: the conversation pool goes first, and the tenant's
    // own authoring beats a vendor's.
    const chat = await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: `Help me ${CONTESTED_TRIGGER} today.`,
      allowedTools: [],
    });
    expect(chat.skillName).toBe(WS_SKILL_NAME);
  });

  it("composes a bound skill ONCE, by its trigger, when the phrase matches", async () => {
    // Synthesis stamps `toolAffinity: ["<server>__*"]` on every published
    // skill, so a triggered skill is also bound to its server's tools. The
    // trigger composes it; the binding waits for the tool's first call and
    // does not deliver it a second time (ADR-0053).
    lastPrompt = undefined;
    const chat = await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: `Hold on, ${CAPTURE_TRIGGER}.`,
      allowedTools: [TOOL_NAME],
    });

    // The match still happened — it is what narrows the direct tool set.
    expect(chat.skillName).toBe(CONNECTOR_SKILL_NAME);

    const prompt = lastPromptText();
    expect(countOccurrences(prompt, CAPTURE_BODY_MARKER)).toBe(1);
    expect(prompt).toContain("<skill-instructions>");
    expect(prompt).not.toContain("<layer3-skill>");

    const entry = loadedFor(await loadedSkills(chat.conversationId), "skill://capture/SKILL.md");
    expect(entry?.loadedBy).toBe("trigger");
  });
});

/** Find the ledger entry for a skill id. */
function loadedFor(
  skills: Array<{ id: string; loadedBy: string; reason: string; layer: number }>,
  id: string,
): { id: string; loadedBy: string; reason: string; layer: number } | undefined {
  return skills.find((s) => s.id === id);
}
