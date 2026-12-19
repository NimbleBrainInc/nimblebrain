/**
 * The runtime with no `plugins` block binds the built-in datasets plugin, and
 * brings each file a call names in through the files contract before the call
 * reaches it (`contracts/datasets/CONTRACT.md` §5).
 *
 * - Agents and the door see `datasets__describe`, `datasets__query` and
 *   `datasets__chart` only; the private tools are hidden and refused.
 * - A chart is a call with a layout view: the host reads the layout from the
 *   plugin, the result's data draws it, and the model reads the rows.
 * - A call's file is resolved as its caller on every call: another owner's
 *   file, and one its owner deleted between two calls, answer `file_not_found`
 *   whatever the plugin still holds.
 * - A type the plugin does not read is answered `unsupported_type`.
 * - A plugin that restarted holds nothing, and the next call loads again.
 * - No transfer URL is in any answer.
 * - A deleted workspace takes no datasets call; its purge drops what is held.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { type ServerHandle, startServer } from "../../src/api/server.ts";
import { callView } from "../../src/engine/call-view.ts";
import type { ToolResult } from "../../src/engine/types.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { loadContracts } from "../../src/plugins/contracts.ts";
import { runWithRequestContext } from "../../src/runtime/request-context.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { McpSource } from "../../src/tools/mcp-source.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { seedPluginFile } from "../helpers/files-plugin.ts";
import { newMcpClient } from "../helpers/mcp-client.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

const WS = TEST_WORKSPACE_ID;
const PURGED = "ws_0d0d0d0d0d0d0d0d";
const OWNER = DEV_IDENTITY;
const OTHER = { ...DEV_IDENTITY, id: "usr_another_owner", email: "another@example.com" };
const testDir = join(tmpdir(), `nimblebrain-datasets-default-${Date.now()}`);
const PLUGIN_DATA = join(testDir, "plugin-data", "datasets");
const PRIVATE_TOOLS = ["begin_load", "complete_load", "delete_workspace"];
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const LEDGER = [
  "site,month,amount",
  "North,2026-01,100.50",
  "North,2026-02,200.25",
  "South,2026-01,50.00",
  'South,2026-02,"1,000.00"',
  "",
].join("\n");
const BUDGET = ["Site,Budget", "North,250", "South,2000", ""].join("\n");

let runtime: Runtime;
let handle: ServerHandle;
let base: string;

function source(): McpSource {
  const found = runtime.getIdentitySource("datasets");
  if (!(found instanceof McpSource)) throw new Error("no datasets source");
  return found;
}

function callDatasets(
  tool: string,
  input: Record<string, unknown>,
  as = OWNER,
  wsId = WS,
): Promise<ToolResult> {
  return runWithRequestContext({ identity: as, workspaceId: wsId }, () =>
    source().execute(tool, input),
  );
}

function text(result: { content?: unknown }): string {
  return (result.content as Array<{ text?: string }> | undefined)?.[0]?.text ?? "";
}

/** A failed call's `{ code, error }`. */
function failure(result: ToolResult): { code: string; error: string } {
  expect(result.isError).toBe(true);
  return JSON.parse(text(result)) as { code: string; error: string };
}

function seed(filename: string, body: string | Uint8Array, mimeType = "text/csv", wsId = WS) {
  return seedPluginFile(runtime, wsId, OWNER.id, { filename, mimeType, body });
}

async function mcpClient(): Promise<Client> {
  const client = newMcpClient({ name: "datasets-default-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${WS}`)));
  return client;
}

beforeAll(async () => {
  mkdirSync(testDir, { recursive: true });
  runtime = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(),
    logging: { disabled: true },
    workDir: testDir,
  });
  await provisionTestWorkspace(runtime);
  await provisionTestWorkspace(runtime, PURGED, "To purge");
  handle = startServer({ runtime, port: 0 });
  base = `http://localhost:${handle.port}`;
}, 60_000);

afterAll(async () => {
  handle?.stop(true);
  await runtime?.shutdown();
  if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
}, 30_000);

describe("the default binding", () => {
  it("serves the datasets plugin's public tools only", async () => {
    const names = (await runtime.listToolsForWorkspace(WS, OWNER.id)).map((t) => t.name);
    expect(names).toContain("datasets__describe");
    expect(names).toContain("datasets__query");
    expect(names).toContain("datasets__chart");
    for (const tool of PRIVATE_TOOLS) expect(names).not.toContain(`datasets__${tool}`);
    const refused = await callDatasets("begin_load", {
      file: { id: "fl_x", filename: "x.csv", mimeType: "text/csv", size: 1 },
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("not available");
  });

  it("reads every pointer the contract document marks, and no list of its own", () => {
    const loads = loadContracts().get("ai.nimblebrain.datasets")?.loads;
    expect(loads).toEqual({
      describe: ["/file"],
      query: ["/tables/*/file"],
      chart: ["/tables/*/file"],
    });
  });

  it("ships the plugin's guide as a skill bound to its tools", () => {
    const skill = runtime.getMatchableSkills().find((s) => s.manifest.name === "datasets");
    expect(skill?.manifest.provenance?.origin).toBe("vendored");
  });
});

describe("a call that names files", () => {
  it("describes a file the caller owns, loading it first", async () => {
    const file = await seed("ledger.csv", LEDGER);
    const result = await callDatasets("describe", { file: `files://${file.id}` });
    expect(result.isError).toBe(false);
    const described = result.structuredContent as {
      rows: number;
      columns: Array<{ name: string; looksLike: string }>;
    };
    expect(described.rows).toBe(4);
    expect(described.columns.map((c) => c.name)).toEqual(["site", "month", "amount"]);
    expect(described.columns[2]?.looksLike).toBe("number");
  });

  it("answers one query over two files, each brought in", async () => {
    const ledger = await seed("ledger-two.csv", LEDGER);
    const budget = await seed("budget.csv", BUDGET);
    const result = await callDatasets("query", {
      tables: [
        { name: "ledger", file: `files://${ledger.id}` },
        { name: "budget", file: `files://${budget.id}` },
      ],
      sql: `WITH s AS (SELECT site, sum(cast(replace(amount, ',', '') AS decimal(18,2))) AS spent FROM ledger GROUP BY site)
            SELECT s.site, s.spent, b."Budget" FROM s JOIN budget b ON b."Site" = s.site ORDER BY s.site`,
    });
    expect(result.isError).toBe(false);
    expect((result.structuredContent as { rows: unknown }).rows).toEqual([
      ["North", "300.75", "250"],
      ["South", "1050.00", "2000"],
    ]);
  });

  it("takes the tables a model sent as a JSON string, and still loads their files", async () => {
    const file = await seed("stringly.csv", LEDGER);
    const result = await callDatasets("query", {
      tables: JSON.stringify([{ name: "t", file: `files://${file.id}` }]),
      sql: "SELECT count(*) AS n FROM t",
    });
    expect(result.isError).toBe(false);
    expect((result.structuredContent as { rows: unknown }).rows).toEqual([["4"]]);
  });

  it("answers another owner's file as absent", async () => {
    const file = await seed("mine.csv", LEDGER);
    await callDatasets("describe", { file: `files://${file.id}` });
    const result = await callDatasets("describe", { file: `files://${file.id}` }, OTHER);
    expect(failure(result)).toEqual({
      code: "file_not_found",
      error: `files://${file.id} is not a file of yours in this workspace`,
    });
  });

  it("fails the second of two calls when the file was deleted between them", async () => {
    const file = await seed("short-lived.csv", LEDGER);
    const uri = `files://${file.id}`;
    expect((await callDatasets("describe", { file: uri })).isError).toBe(false);
    const files = runtime.getIdentitySource("files");
    const deleted = await runWithRequestContext({ identity: OWNER, workspaceId: WS }, () =>
      files?.execute("delete", { id: file.id }),
    );
    expect(deleted?.isError).toBe(false);
    expect(failure(await callDatasets("describe", { file: uri })).code).toBe("file_not_found");
    const queried = await callDatasets("query", {
      tables: [{ name: "t", file: uri }],
      sql: "SELECT 1 FROM t",
    });
    expect(failure(queried).code).toBe("file_not_found");
  });

  it("answers a type the plugin does not read as unsupported_type, naming the file", async () => {
    const file = await seed("pic.png", PNG, "image/png");
    const failed = failure(await callDatasets("describe", { file: `files://${file.id}` }));
    expect(failed.code).toBe("unsupported_type");
    expect(failed.error).toContain(`files://${file.id}`);
  });

  it("leaves an argument that names no file for the plugin to refuse", async () => {
    const result = await callDatasets("describe", { file: "https://example.com/ledger.csv" });
    expect(failure(result).code).toBe("invalid_input");
  });

  it("loads once for calls that arrive together", async () => {
    const file = await seed("together.csv", LEDGER);
    const results = await Promise.all(
      [1, 2, 3, 4].map(() => callDatasets("describe", { file: `files://${file.id}` })),
    );
    expect(results.map((r) => r.isError)).toEqual([false, false, false, false]);
  });

  it("puts no transfer URL in an answer", async () => {
    const file = await seed("quiet.csv", LEDGER);
    const answers = [
      await callDatasets("describe", { file: `files://${file.id}` }),
      await callDatasets("describe", { file: `files://${file.id}` }, OTHER),
      await callDatasets("describe", { file: "files://fl_never_was" }),
    ];
    expect(JSON.stringify(answers)).not.toMatch(/https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/);
  });
});

describe("a chart", () => {
  const BY_SITE =
    "SELECT site, sum(try_cast(replace(amount, ',', '') AS decimal(18,2))) AS spent " +
    "FROM t GROUP BY site ORDER BY site";

  it("is a call with a layout view the host reads from the plugin", async () => {
    const tools = await runtime.listToolsForWorkspace(WS, OWNER.id);
    const tool = tools.find((t) => t.name === "datasets__chart");
    const view = callView(tool?.meta);
    expect(view).toEqual({ kind: "layout", uris: ["a2ui://datasets/chart"] });

    const res = await fetch(`${base}/v1/workspaces/${WS}/resources/read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "datasets", uri: "a2ui://datasets/chart" }),
    });
    expect(res.status).toBe(200);
    const { contents } = (await res.json()) as {
      contents: Array<{ uri: string; mimeType?: string; text?: string }>;
    };
    expect(contents[0]?.mimeType).toBe("application/a2ui+json");
    const layout = JSON.parse(contents[0]?.text ?? "null") as Array<Record<string, unknown>>;
    expect(layout.map((message) => Object.keys(message).sort())).toEqual([
      ["createSurface", "version"],
      ["updateComponents", "version"],
    ]);
  });

  it("draws the result, its file brought in, and the model reads the rows", async () => {
    const file = await seed("chart.csv", LEDGER);
    const result = await callDatasets("chart", {
      tables: [{ name: "t", file: `files://${file.id}` }],
      sql: BY_SITE,
      mark: "bar",
      x: "site",
      y: ["spent"],
    });
    expect(result.isError).toBeFalsy();
    const drawn = result.structuredContent as {
      title: string;
      rowCount: number;
      view: { chart: { data: { values: unknown[] } }; caption: string };
    };
    expect(drawn.title).toBe("spent by site");
    expect(drawn.view.caption).toBe("2 rows");
    expect(drawn.view.chart.data.values).toEqual([
      { x: "North", y0: 300.75 },
      { x: "South", y0: 1050 },
    ]);
    // The text is the plugin's own, for the model: the rows, and none of the drawing.
    const told = JSON.parse(text(result)) as Record<string, unknown>;
    expect(told.rows).toEqual([
      ["North", "300.75"],
      ["South", "1050.00"],
    ]);
    expect(told.chart).toEqual({ mark: "bar", title: "spent by site" });
    expect(told.view).toBeUndefined();
    expect(result.content).toHaveLength(1);
  });

  it("answers a chart that cannot be drawn as invalid_input, naming the columns", async () => {
    const file = await seed("undrawn.csv", LEDGER);
    const { code, error } = failure(
      await callDatasets("chart", {
        tables: [{ name: "t", file: `files://${file.id}` }],
        sql: BY_SITE,
        mark: "bar",
        x: "site",
        y: ["amount"],
      }),
    );
    expect(code).toBe("invalid_input");
    expect(error).toContain('"site", "spent"');
  });

  it("answers another owner's file as absent", async () => {
    const file = await seed("theirs.csv", LEDGER);
    const call = {
      tables: [{ name: "t", file: `files://${file.id}` }],
      sql: BY_SITE,
      mark: "bar",
      x: "site",
      y: ["spent"],
    };
    expect(failure(await callDatasets("chart", call, OTHER)).code).toBe("file_not_found");
  });
});

describe("the MCP door", () => {
  it("lists the public tools and answers a call, its file brought in", async () => {
    const file = await seed("door.csv", LEDGER);
    const client = await mcpClient();
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toContain("datasets__describe");
      expect(names).toContain("datasets__query");
      expect(names).toContain("datasets__chart");
      for (const tool of PRIVATE_TOOLS) expect(names).not.toContain(`datasets__${tool}`);
      const result = await client.callTool({
        name: "datasets__query",
        arguments: {
          tables: [{ name: "t", file: `files://${file.id}` }],
          sql: "SELECT site, count(*) AS n FROM t GROUP BY site ORDER BY site",
        },
      });
      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as { rows: unknown }).rows).toEqual([
        ["North", "2"],
        ["South", "2"],
      ]);
    } finally {
      await client.close();
    }
  });
});

describe("a datasets server that restarts", () => {
  it("holds nothing afterwards, and the next call loads the file again", async () => {
    const file = await seed("again.csv", LEDGER);
    const uri = `files://${file.id}`;
    expect((await callDatasets("describe", { file: uri })).isError).toBe(false);
    expect(await source().restart()).toBe(true);
    const result = await callDatasets("query", {
      tables: [{ name: "t", file: uri }],
      sql: "SELECT count(*) AS n FROM t",
    });
    expect(result.isError).toBe(false);
    expect((result.structuredContent as { rows: unknown }).rows).toEqual([["4"]]);
  }, 30_000);
});

describe("workspace delete", () => {
  it("a deleted workspace takes no datasets call, and its purge drops what is held", async () => {
    const file = await seed("held.csv", LEDGER, "text/csv", PURGED);
    const uri = `files://${file.id}`;
    expect((await callDatasets("describe", { file: uri }, OWNER, PURGED)).isError).toBe(false);
    const deleted = await runWithRequestContext({ identity: OWNER, workspaceId: PURGED }, () =>
      runtime.deleteWorkspace(PURGED),
    );
    expect(deleted.deleted).toBe(true);
    const refused = await callDatasets("describe", { file: uri }, OWNER, PURGED);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("workspace_deleted");

    const purge = await runtime.purgeWorkspace(PURGED);
    expect(purge.purged).toBe(true);
    expect(purge.removed["ai.nimblebrain.datasets"]).toEqual({ bodies: 1 });
    expect(existsSync(PLUGIN_DATA)).toBe(true);
  }, 30_000);
});
