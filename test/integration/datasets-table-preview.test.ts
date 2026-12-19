/**
 * A table too large to show whole reaches the model as a preview while a
 * datasets implementation is bound to query the rest, and as its text when
 * none is (ADR-0085).
 *
 * - `files__read` answers the table's first whole rows, how many rows it has,
 *   and advice to search for a tool that queries datasets.
 * - A chat attachment is read for no more than the preview, with the same
 *   advice in place of the pointer back at `files__read`.
 * - A table that fits, and any other text, is read as ever.
 * - With `plugins: { datasets: false }` both read the table like any text.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { type ServerHandle, startServer } from "../../src/api/server.ts";
import { TABLE_PREVIEW_BYTES } from "../../src/datasets/contract.ts";
import type { ToolResult } from "../../src/engine/types.ts";
import { DEV_IDENTITY } from "../../src/identity/providers/dev.ts";
import { runWithRequestContext } from "../../src/runtime/request-context.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { seedPluginFile } from "../helpers/files-plugin.ts";
import { createMockModel } from "../helpers/mock-model.ts";
import { eventually } from "../helpers/tasks-plugin.ts";
import { provisionTestWorkspace, TEST_WORKSPACE_ID } from "../helpers/test-workspace.ts";

const WS = TEST_WORKSPACE_ID;
const OWNER = DEV_IDENTITY;
const ROWS = 2_000;
const LEDGER = [
  "site,month,amount",
  ...Array.from({ length: ROWS }, (_, i) => `Site ${i % 7},2026-${(i % 12) + 1},${i}.25`),
  "",
].join("\n");
const LAST_ROW = `Site ${(ROWS - 1) % 7},2026-${((ROWS - 1) % 12) + 1},${ROWS - 1}.25`;
const SMALL = "site,amount\nNorth,1\nSouth,2\n";

interface Instance {
  runtime: Runtime;
  handle: ServerHandle;
  dir: string;
  /** Each model call's last user message, as text. */
  seen: string[];
}

async function boot(name: string, plugins?: Record<string, false>): Promise<Instance> {
  const dir = join(tmpdir(), `nimblebrain-table-preview-${name}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const seen: string[] = [];
  const model = createMockModel((options: LanguageModelV4CallOptions) => {
    const last = options.prompt[options.prompt.length - 1];
    if (last?.role === "user") {
      // The person's message and its attachments; the runtime's context head is not.
      seen.push(
        last.content
          .map((p) => ("text" in p && !p.text.startsWith("<runtime-context>") ? p.text : ""))
          .join(""),
      );
    }
    return { content: [{ type: "text", text: "ok" }] };
  });
  const runtime = await Runtime.start({
    identityProvider: devProvider,
    ...onScriptedAgent(model),
    logging: { disabled: true },
    workDir: dir,
    ...(plugins ? { plugins } : {}),
  });
  await provisionTestWorkspace(runtime);
  return { runtime, handle: startServer({ runtime, port: 0 }), dir, seen };
}

async function stop(instance: Instance | undefined): Promise<void> {
  instance?.handle.stop(true);
  await instance?.runtime.shutdown();
  if (instance && existsSync(instance.dir)) rmSync(instance.dir, { recursive: true, force: true });
}

function read(instance: Instance, id: string): Promise<ToolResult> {
  const source = instance.runtime.getIdentitySource("files");
  if (!source) throw new Error("no files source");
  return runWithRequestContext({ identity: OWNER, workspaceId: WS }, () =>
    source.execute("read", { id }),
  );
}

function said(result: ToolResult): string {
  return (result.content as Array<{ type: string; text?: string }>)
    .map((part) => part.text ?? "")
    .join("");
}

function extracted(result: ToolResult): { extractedText: string; truncated: boolean } {
  expect(result.isError).toBeFalsy();
  return result.structuredContent as { extractedText: string; truncated: boolean };
}

function seed(instance: Instance, filename: string, body: string, mimeType = "text/csv") {
  return seedPluginFile(instance.runtime, WS, OWNER.id, { filename, mimeType, body });
}

/** Attach `body` to a chat turn and answer what the model was shown for the turn. */
async function attached(instance: Instance, filename: string, body: string): Promise<string> {
  const form = new FormData();
  form.append("message", "what is the total?");
  form.append("files", new File([body], filename, { type: "text/csv" }));
  const before = instance.seen.length;
  const res = await fetch(
    `http://localhost:${instance.handle.port}/v1/workspaces/${WS}/chat/start`,
    { method: "POST", body: form },
  );
  expect(res.status).toBe(200);
  await eventually(() => instance.seen.length > before, 20_000, "the turn's model call");
  return instance.seen[before] ?? "";
}

describe("with a datasets implementation bound", () => {
  let instance: Instance;
  beforeAll(async () => {
    instance = await boot("on");
  }, 60_000);
  afterAll(() => stop(instance), 30_000);

  it("files__read answers a large table's first rows, its row count, and where to query it", async () => {
    const file = await seed(instance, "ledger.csv", LEDGER);
    const result = await read(instance, file.id);
    const answer = extracted(result);
    expect(answer.truncated).toBe(true);
    expect(Buffer.byteLength(answer.extractedText)).toBeLessThanOrEqual(TABLE_PREVIEW_BYTES);
    expect(LEDGER.startsWith(answer.extractedText)).toBe(true);
    expect(answer.extractedText.endsWith("\n")).toBe(true);
    const shown = answer.extractedText.trimEnd().split("\n").length;
    const text = said(result);
    expect(text).toContain(`the first ${shown} of 2,001 rows`);
    expect(text).toContain("search your tools for one that queries datasets");
    expect(text).toContain(`files://${file.id}`);
    expect(text).not.toContain(LAST_ROW);
    // What the model is charged for is the preview, not the file.
    expect(JSON.stringify(result).length).toBeLessThan(4 * TABLE_PREVIEW_BYTES);
  });

  it("files__read answers a table that fits, and other text, whole", async () => {
    const small = await seed(instance, "small.csv", SMALL);
    expect(extracted(await read(instance, small.id))).toMatchObject({
      extractedText: SMALL,
      truncated: false,
    });
    const notes = await seed(instance, "notes.txt", LEDGER, "text/plain");
    const whole = extracted(await read(instance, notes.id));
    expect(whole.extractedText).toBe(LEDGER);
    expect(whole.truncated).toBe(false);
  });

  it("an attached table is shown as a preview with the same advice", async () => {
    const text = await attached(instance, "attached.csv", LEDGER);
    expect(text).toContain("--- Attached: attached.csv");
    expect(text).toContain("site,month,amount");
    expect(text).not.toContain(LAST_ROW);
    expect(text).toContain("search your tools for one that queries datasets");
    expect(text).toMatch(/files:\/\/fl_[0-9a-f]+/);
    expect(text).not.toContain("files__read");
    expect(text.length).toBeLessThan(2 * TABLE_PREVIEW_BYTES);
  }, 30_000);

  it("an attached table that fits is shown whole", async () => {
    const text = await attached(instance, "fits.csv", SMALL);
    expect(text).toContain(SMALL);
    expect(text).not.toContain("Preview");
  }, 30_000);
});

describe("with no datasets implementation", () => {
  let instance: Instance;
  beforeAll(async () => {
    instance = await boot("off", { datasets: false });
  }, 60_000);
  afterAll(() => stop(instance), 30_000);

  it("files__read answers the table's text, as for any file", async () => {
    expect(instance.runtime.getIdentitySource("datasets")).toBeUndefined();
    const file = await seed(instance, "ledger.csv", LEDGER);
    const result = await read(instance, file.id);
    expect(extracted(result)).toMatchObject({ extractedText: LEDGER, truncated: false });
    expect(said(result)).not.toContain("Preview");
  });

  it("an attached table is shown up to the host's text bound", async () => {
    const text = await attached(instance, "attached.csv", LEDGER);
    expect(text).toContain(LAST_ROW);
    expect(text).not.toContain("queries datasets");
  }, 30_000);
});
