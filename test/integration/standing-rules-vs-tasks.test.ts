/**
 * Which skill a turn's message loads, end to end through `runtime.chat()`, when
 * a standing rule and a scheduled task share a phrase.
 *
 * Observable signal: the per-turn head of each turn's first model call,
 * captured by `recordingModel` around a scripted mock.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "../../src/conversation/message.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { createMockModel } from "../helpers/mock-model.ts";
import { type RecordedCall, recordingModel } from "../helpers/recording-model.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

const testDir = join(tmpdir(), `nimblebrain-conversation-carry-${Date.now()}`);
let runtime: Runtime;
let calls: RecordedCall[];

/** The text of the last user message that is not runtime context. */
function lastUserText(prompt: Message[]): string {
  const last = prompt.findLast((m) => m.role === "user");
  if (!last || !Array.isArray(last.content)) return "";
  return last.content
    .filter((p) => p.type === "text" && !p.text.startsWith("<runtime-context>"))
    .map((p) => (p.type === "text" ? p.text : ""))
    .join(" ");
}

beforeAll(async () => {
  mkdirSync(testDir, { recursive: true });
  // Calls `conversations__list` (proxied: not in the hot set) once when the
  // message asks for it, then answers in text.
  const scripted = createMockModel(async ({ prompt }) => {
    const afterTool = prompt[prompt.length - 1]?.role === "tool";
    if (!afterTool && lastUserText(prompt).includes("list my conversations")) {
      return {
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "conversations__list",
            input: "{}",
          },
        ],
        finishReason: "tool-calls",
      };
    }
    return { content: [{ type: "text", text: "ok" }] };
  });
  const recorder = recordingModel(scripted);
  calls = recorder.calls;

  runtime = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(recorder.model),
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

/** The per-turn head of the first model call the turn `send` runs. */
async function firstCallHead(send: () => Promise<unknown>): Promise<string> {
  const before = calls.length;
  await send();
  const prompt = calls[before]?.prompt ?? [];
  const last = prompt.findLast((m) => m.role === "user");
  if (!last || !Array.isArray(last.content)) return "";
  const head = last.content.find(
    (p) => p.type === "text" && p.text.startsWith("<runtime-context>"),
  );
  return head?.type === "text" ? head.text : "";
}

// One skill matches a message. A standing rule and a schedule can share
// "from now on", so the task skill, earlier in the pool, wins a message that
// names a schedule.
describe("standing rules and scheduled tasks share a phrase", () => {
  const send = (message: string) => () =>
    runtime.chat({ identity: DEV_IDENTITY, workspaceId: TEST_WORKSPACE_ID, message });

  it.each([
    ["From now on, send me the sales digest every Monday.", "# Tasks"],
    ["From now on, answer in French.", "# Standing rules"],
    ["Remember this: our fiscal year starts in July.", "# Standing rules"],
    ["Going forward, use our short date format.", "# Standing rules"],
  ])("%s loads the right skill", async (message, heading) => {
    const head = await firstCallHead(send(message));
    expect(head).toContain(heading);
    for (const other of ["# Tasks", "# Standing rules"].filter((h) => h !== heading)) {
      expect(head).not.toContain(other);
    }
  });

  it("does not load the standing rules on 'always do'", async () => {
    const head = await firstCallHead(send("Always do a spell check before you answer."));
    expect(head).not.toContain("# Standing rules");
  });
});
