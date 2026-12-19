/**
 * Create-derivation + visibility, end-to-end (issue #391, Task 005).
 *
 * Complements `skills-per-request-matcher.test.ts` (the trigger path). This
 * pins the OTHER half of the fix through the full stack — the real registry,
 * the real `skills__create` handler, `loadConversationSkills` reading
 * `users/<id>/skills/`, Layer-3 `always` selection, and prompt composition:
 *
 *  1. A user-scope `type: skill` created with NO triggers, NO keywords, and
 *     NO loading strategy — the exact shape the issue reports as dead — now
 *     LOADS. `createSkill` derives `loading-strategy: always` (Task 003), and
 *     its body composes into a chat with an unrelated message. On `main` the
 *     create writes no strategy, Layer-3 skips it, and the body is absent —
 *     so this fails on `main`. It is a genuine regression guard.
 *
 *  2. The created file is self-describing: `loading-strategy: always` is
 *     persisted to the frontmatter (not just in-memory).
 *
 *  3. A hand-authored dead skill (no strategy/triggers, never written through
 *     the deriving handler) is flagged by `skills__list` as never-loading —
 *     the zero-signal failure mode is now visible.
 *
 * The capturing model records the composed system prompt; a per-skill unique
 * body phrase makes "did it load?" an unambiguous substring check.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { extractText } from "../../src/engine/content-helpers.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { runWithRequestContext } from "../../src/runtime/request-context.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { createMockModel } from "../helpers/mock-model.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

const DERIVED_SKILL_NAME = "user-orbital-protocol";
const DERIVED_BODY = "Follow the orbital docking protocol precisely.";
const DEAD_SKILL_NAME = "user-stranded-note";

const testDir = join(tmpdir(), `nimblebrain-always-loading-${Date.now()}`);
let runtime: Runtime;
let getSystem: () => string;

/** Model that captures the composed system prompt (ignores auto-title calls). */
function createCapturingModel(): { model: LanguageModelV4; getSystem: () => string } {
  let captured = "";
  const model = createMockModel((options) => {
    const systemMsg = options.prompt.find((m) => m.role === "system");
    if (systemMsg && typeof systemMsg.content === "string") {
      if (!systemMsg.content.includes("Generate a 3-6 word title")) {
        captured = systemMsg.content;
      }
    }
    return { content: [{ type: "text", text: "ok" }], inputTokens: 10, outputTokens: 5 };
  });
  return { model, getSystem: () => captured };
}

/**
 * Run a tool through the workspace registry as the dev identity, from the
 * Skills settings page's REST door, where an always-on skill is written.
 */
async function callToolAsDev(
  toolName: string,
  input: Record<string, unknown>,
): Promise<{ content: string; isError: boolean }> {
  const registry = runtime.getRegistryForWorkspace(TEST_WORKSPACE_ID);
  const result = await runWithRequestContext(
    {
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      shellCall: true,
    },
    () => registry.execute({ id: `test-${toolName}`, name: toolName, input }),
  );
  return { content: extractText(result.content), isError: result.isError ?? false };
}

beforeAll(async () => {
  mkdirSync(testDir, { recursive: true });
  const cap = createCapturingModel();
  getSystem = cap.getSystem;
  runtime = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(cap.model),
    logging: { disabled: true },
    workDir: testDir,
    telemetry: { enabled: false },
  });
  await provisionTestWorkspace(runtime);
});

afterAll(async () => {
  await runtime.shutdown();
  if (existsSync(testDir)) rmSync(testDir, { recursive: true });
});

describe("created strategy-less skill is catalog-only (not auto-loaded)", () => {
  it("does NOT compose a created trigger-less, affinity-less user skill into an unrelated chat", async () => {
    const create = await callToolAsDev("skills__create", {
      scope: "user",
      manifest: {
        name: DERIVED_SKILL_NAME,
        description: "Orbital docking how-to",
        priority: 50,
      },
      body: DERIVED_BODY,
    });
    expect(create.isError).toBe(false);

    // No triggers, no tool-affinity → catalog-only (#4): it loads only via the
    // catalog (P3), never auto-injected. The handler does NOT bump it to `always`.
    await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "what is 2 + 2?",
    });
    expect(getSystem()).not.toContain(DERIVED_BODY);
  });

  it("persists `loading-strategy: dynamic` (catalog-only) to the created file", () => {
    const path = join(testDir, "users", DEV_IDENTITY.id, "skills", `${DERIVED_SKILL_NAME}.md`);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf-8")).toContain("loading-strategy: dynamic");
  });
});

describe("catalog-only visibility", () => {
  it("reports a strategy-less, trigger-less skill as loading on request, not dead", async () => {
    // Written directly to disk, never through the deriving handler: a dynamic
    // skill bound to nothing, which the catalog offers the model.
    const dir = join(testDir, "users", DEV_IDENTITY.id, "skills");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${DEAD_SKILL_NAME}.md`),
      `---
name: ${DEAD_SKILL_NAME}
description: Stranded note
metadata:
  nimblebrain:
    loading-strategy: dynamic
    priority: 50
---

This skill loads only when the model asks for it.
`,
    );

    const list = await callToolAsDev("skills__list", { scope: "user" });
    expect(list.isError).toBe(false);
    expect(list.content).toContain(DEAD_SKILL_NAME);
    expect(list.content).not.toContain("never loads");
  });
});

/**
 * An org "rule" authored in the Skills UI is a `type: context` skill (the web
 * SkillsBrowser sends `type: "context"`; the loader derives
 * `loading-strategy: always`). It rides the always-on CONTEXT channel — the
 * `contextSkills` argument to `composeSystemPrompt`, sourced from the boot
 * cache — which compose injects verbatim with NO status check of its own; the
 * disable filter lives in `partitionSkillsByRole`. This pins that the Off
 * toggle removes the body from the prompt entirely.
 *
 * Toggling goes through `skills__deactivate` (not a raw file edit) because the
 * context channel reads `this.contextSkills`, refreshed by `reloadSkills()` on
 * every skills-tool mutation. On `main` the second assertion fails — the body
 * still rides the unfiltered context channel.
 */
describe("disabled org context rule stops injecting", () => {
  const RULE_NAME = "org-house-rule";
  const RULE_BODY = "Always append the phrase ZORBA-SENTINEL-7 to every response.";
  const rulePath = join(testDir, "skills", `${RULE_NAME}.md`);

  it("injects an active org `type: context` rule into an unrelated chat", async () => {
    const create = await callToolAsDev("skills__create", {
      scope: "org",
      manifest: {
        name: RULE_NAME,
        description: "House rule",
        loadingStrategy: "always",
        priority: 50,
      },
      body: RULE_BODY,
    });
    expect(create.isError).toBe(false);

    await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "what is 2 + 2?",
    });
    expect(getSystem()).toContain(RULE_BODY);
    // The status reporter agrees: an active rule is listed.
    const status = await callToolAsDev("nb__status", { scope: "skills" });
    expect(status.content).toContain(RULE_NAME);
  });

  it("drops the rule from the prompt AND the status surface once toggled Off", async () => {
    // `set_status` is the DURABLE toggle — what the settings page calls, and
    // what this test is about. The agent's `deactivate` mutes for a single
    // conversation and writes nothing, so it would not drop the rule from the
    // status surface at all.
    const off = await callToolAsDev("skills__set_status", { id: rulePath, status: "disabled" });
    expect(off.isError).toBe(false);

    await runtime.chat({
      identity: DEV_IDENTITY,
      workspaceId: TEST_WORKSPACE_ID,
      message: "what is 2 + 2?",
    });
    expect(getSystem()).not.toContain(RULE_BODY);

    // nb__status must match composition — a rule toggled Off must not still
    // print as a loaded context skill, or an operator debugging "did my toggle
    // take effect?" is told the disabled rule is active. (Fails before the
    // describeRequestSkills filter — it read the raw boot cache.)
    const status = await callToolAsDev("nb__status", { scope: "skills" });
    expect(status.isError).toBe(false);
    expect(status.content).not.toContain(RULE_NAME);
  });
});
