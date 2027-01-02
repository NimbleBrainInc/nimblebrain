// ---------------------------------------------------------------------------
// api/client.ts — uninstallPlugin
//
// Removing a plugin by its address is one `manage_connectors` `uninstall` call:
// a workspace plugin in the workspace the caller names, a person's own on
// their identity (`scope: "identity"`). A tool refusal arrives as a result,
// not an HTTP error, so the helper throws it.
//
// Other suites replace helpers of this module, so the suite pins the real
// client before importing it.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { realClient } from "../../test/setup";
import type { ToolCallResponse } from "../types";

mock.module("./client", () => realClient);

const { getActiveWorkspaceId, setActiveWorkspaceId, uninstallPlugin } = await import("./client");

const ACTIVE_WS = "ws_000f7ed6658f9d30";
const NAMED_WS = "ws_0073c806fc50dc07";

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
  answer = {
    content: [{ type: "text", text: "Removed." }],
    structuredContent: { ok: true },
    isError: false,
  };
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

describe("uninstallPlugin", () => {
  test("removes a workspace plugin by address in the workspace it names, whatever is active", async () => {
    expect(await uninstallPlugin("notes@acme", "workspace", NAMED_WS, ["notes"])).toEqual({
      ok: true,
    });
    expect(sent).toEqual([
      {
        path: `/v1/workspaces/${NAMED_WS}/tools/call`,
        body: {
          server: "nb",
          tool: "manage_connectors",
          arguments: {
            action: "uninstall",
            address: "notes@acme",
            confirmedConnectors: ["notes"],
          },
        },
      },
    ]);
  });

  test("removes a person's own plugin from their identity", async () => {
    await uninstallPlugin("notes@acme", "person", NAMED_WS, []);
    expect(sent.map((s) => s.body)).toEqual([
      {
        server: "nb",
        tool: "manage_connectors",
        arguments: {
          action: "uninstall",
          address: "notes@acme",
          confirmedConnectors: [],
          scope: "identity",
        },
      },
    ]);
  });

  test("throws the tool's refusal", async () => {
    answer = {
      content: [{ type: "text", text: "notes@acme is required by this instance." }],
      isError: true,
    };
    await expect(uninstallPlugin("notes@acme", "workspace", NAMED_WS, ["notes"])).rejects.toThrow(
      "notes@acme is required by this instance.",
    );
  });
});
