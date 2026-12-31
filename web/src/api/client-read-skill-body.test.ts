// ---------------------------------------------------------------------------
// api/client.ts — readSkillBody
//
// A skill's body is one `skills__read` call by the id a listing gives it, in
// the workspace the caller names. The helper keeps the stored body and, when
// the skill is longer than the platform delivers, how far past the limit it
// runs. A tool refusal arrives as a result, not an HTTP error, so the helper
// throws it.
//
// Other suites replace helpers of this module, so the suite pins the real
// client before importing it.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { realClient } from "../../test/setup";
import type { SkillDetail } from "../_generated/platform-schemas/skills";
import type { ToolCallResponse } from "../types";

mock.module("./client", () => realClient);

const { getActiveWorkspaceId, readSkillBody, setActiveWorkspaceId } = await import("./client");

const ACTIVE_WS = "ws_000f7ed6658f9d30";
const NAMED_WS = "ws_0073c806fc50dc07";
const ID = "/work/workspaces/ws/plugin-skills/notes@acme/notes.md";

function detail(over: Partial<SkillDetail> = {}): SkillDetail {
  return {
    id: ID,
    content: "# Notes\n\nKeep notes short.",
    layer: 3,
    scope: "provided",
    source: { path: ID },
    metadata: { name: "plugin:notes@acme:notes" },
    ...over,
  };
}

interface Sent {
  path: string;
  body: unknown;
}

let originalFetch: typeof globalThis.fetch;
let previousWorkspace: string | null;
let sent: Sent[];
let answer: ToolCallResponse;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  previousWorkspace = getActiveWorkspaceId();
  setActiveWorkspaceId(ACTIVE_WS);
  sent = [];
  answer = { content: [{ type: "text", text: "" }], structuredContent: detail(), isError: false };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    sent.push({
      path: new URL(url, "https://nb.example.com").pathname,
      body: JSON.parse(String(init?.body)),
    });
    return new Response(JSON.stringify(answer), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setActiveWorkspaceId(previousWorkspace);
});

describe("readSkillBody", () => {
  test("reads the skill by its listed id in the workspace it names, whatever is active", async () => {
    expect(await readSkillBody(NAMED_WS, ID)).toEqual({ body: "# Notes\n\nKeep notes short." });
    expect(sent).toEqual([
      {
        path: `/v1/workspaces/${NAMED_WS}/tools/call`,
        body: { server: "skills", tool: "read", arguments: { id: ID } },
      },
    ]);
  });

  test("keeps how far past the delivery limit a long body runs", async () => {
    answer = {
      ...answer,
      structuredContent: detail({ content: "A long body", overLimitBy: 1036 }),
    };
    expect(await readSkillBody(NAMED_WS, ID)).toEqual({ body: "A long body", overLimitBy: 1036 });
  });

  test("throws the tool's refusal", async () => {
    answer = { content: [{ type: "text", text: `Skill not found at "${ID}".` }], isError: true };
    await expect(readSkillBody(NAMED_WS, ID)).rejects.toThrow(`Skill not found at "${ID}".`);
  });
});
