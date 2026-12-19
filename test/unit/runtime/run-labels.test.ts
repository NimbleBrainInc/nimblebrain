/**
 * Run labels (ADR-0084), kernel side: the door's bounds, and the stamp on every
 * ledger line a run produces. The kernel reads no key and parses no value; the
 * source that starts the run names them.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MetricsEventSink } from "../../../src/adapters/metrics-events.ts";
import type { UserIdentity } from "../../../src/identity/provider.ts";
import { RunLabelsInvalidError } from "../../../src/runtime/errors.ts";
import { checkRunLabels } from "../../../src/runtime/labels.ts";
import {
  type RequestContext,
  runWithRequestContext,
} from "../../../src/runtime/request-context.ts";
import type { RunSpec } from "../../../src/runtime/run-spec.ts";
import { Runtime } from "../../../src/runtime/runtime.ts";
import { UsageLedger } from "../../../src/usage/ledger.ts";
import { usageMonthOf, usageShardPath } from "../../../src/usage/paths.ts";
import { clearUsageLedger, setUsageLedger } from "../../../src/usage/record.ts";
import { engineEvent, llmDonePayload, toolDonePayload } from "../../helpers/engine-events.ts";

const USER: UserIdentity = {
  id: "usr_1",
  email: "a@example.com",
  displayName: "A",
  orgRole: "member",
  preferences: {},
};
const WS = "ws_0076759dbbe19fcc";
const LABELS = { campaign: "spring", lead: "acme" };

describe("checkRunLabels", () => {
  test("labels within the bounds pass, and so do none", () => {
    expect(checkRunLabels(undefined)).toBeNull();
    expect(checkRunLabels({})).toBeNull();
    expect(checkRunLabels(LABELS)).toBeNull();
    const eight = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`, "v"]));
    expect(checkRunLabels(eight)).toBeNull();
    expect(checkRunLabels({ ["a.b_c-9".padEnd(64, "x")]: "v".repeat(256) })).toBeNull();
  });

  test.each([
    ["nine labels", Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, "v"]))],
    ["a key with an uppercase letter", { Campaign: "spring" }],
    ["a key with a space", { "my key": "spring" }],
    ["a key starting with a digit", { "9lead": "spring" }],
    ["a key starting with an underscore", { ["__proto__"]: "spring" }],
    ["an empty key", { "": "spring" }],
    ["a key past 64 characters", { ["k".repeat(65)]: "spring" }],
    ["a value past 256 characters", { campaign: "v".repeat(257) }],
    ["an empty value", { campaign: "" }],
    ["a value that is not a string", { campaign: 7 }],
    ["an array", ["spring"]],
  ])("%s is refused", (_name, labels) => {
    expect(checkRunLabels(labels)).toEqual(expect.any(String));
  });
});

describe("the door", () => {
  /**
   * A runtime with none of its fields: anything the door reaches past the
   * labels check would throw on a missing one, and the membership gate, the
   * first thing after it, records that it was asked.
   */
  function bareRuntime(): { runtime: Runtime; gateAsked: () => boolean } {
    const runtime = Object.create(Runtime.prototype) as Runtime;
    let asked = false;
    Object.defineProperty(runtime, "isPrincipalWorkspaceMember", {
      value: async () => {
        asked = true;
        throw new Error("past the labels check");
      },
    });
    return { runtime, gateAsked: () => asked };
  }

  function spec(labels: unknown): RunSpec {
    return {
      trigger: "api",
      principal: { identity: USER, ownerId: USER.id },
      workspaceId: WS,
      input: { content: [{ type: "text", text: "go" }] },
      budget: {},
      model: "echo:test",
      onAbort: "partial",
      // biome-ignore lint/plugin/double-cast: an out-of-bounds value a caller's types would not let through
      labels: labels as unknown as Record<string, string>,
    };
  }

  test("refuses labels out of bounds before the run starts", async () => {
    for (const labels of [
      Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, "v"])),
      { BAD: "v" },
      { "": "v" },
      { ["k".repeat(65)]: "v" },
      { campaign: "v".repeat(257) },
      { campaign: "" },
      { campaign: 7 },
    ]) {
      const { runtime, gateAsked } = bareRuntime();
      const refusal = await runtime.startRun(spec(labels)).catch((err: unknown) => err);
      expect(refusal).toBeInstanceOf(RunLabelsInvalidError);
      expect((refusal as RunLabelsInvalidError).code).toBe("run_labels_invalid");
      expect(gateAsked()).toBe(false);
    }
  });

  test("lets labels in bounds, and none, through to the gate", async () => {
    for (const labels of [LABELS, undefined]) {
      const { runtime, gateAsked } = bareRuntime();
      await expect(runtime.startRun(spec(labels))).rejects.toThrow("past the labels check");
      expect(gateAsked()).toBe(true);
    }
  });
});

describe("every ledger line a run writes carries its labels", () => {
  const dirs: string[] = [];
  let installed: UsageLedger | undefined;

  afterEach(() => {
    if (installed) clearUsageLedger(installed);
    installed = undefined;
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function withLedger(): () => Record<string, unknown>[] {
    const dir = mkdtempSync(join(tmpdir(), "nb-run-labels-"));
    dirs.push(dir);
    installed = new UsageLedger(dir, "inst", { retentionMonths: 0 });
    setUsageLedger(installed);
    return () => {
      const path = usageShardPath(dir, usageMonthOf(new Date().toISOString()), "inst");
      if (!existsSync(path)) return [];
      return readFileSync(path, "utf-8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
    };
  }

  /** A model call, and a connector call that reported usage, in `ctx`. */
  function runWork(sink: MetricsEventSink, ctx: RequestContext): void {
    runWithRequestContext(ctx, () => {
      sink.emit(engineEvent("llm.done", llmDonePayload({ model: "labels-test-model" })));
      sink.emit(
        engineEvent(
          "tool.done",
          toolDonePayload({
            name: "search__find",
            usage: [{ meter: "search.request", quantity: "1", unit: "request", status: "final" }],
          }),
        ),
      );
    });
  }

  test("a labelled run writes them on its model, tool usage and call lines", () => {
    const lines = withLedger();
    runWork(new MetricsEventSink(), {
      identity: USER,
      workspaceId: WS,
      runId: "run_1",
      credentialSubject: "run_1",
      unattended: true,
      labels: LABELS,
    });
    const written = lines();
    expect(written.map((l) => l.kind ?? "model")).toEqual(["model", "tool", "call"]);
    for (const line of written) expect(line.labels).toEqual(LABELS);
  });

  test("a chat turn writes none", () => {
    const lines = withLedger();
    runWork(new MetricsEventSink(), {
      identity: USER,
      workspaceId: WS,
      conversationId: "conv_1",
      credentialSubject: "run_2",
    });
    expect(lines()).toHaveLength(3);
    for (const line of lines()) expect(line).not.toHaveProperty("labels");
  });

  test("empty labels write no labels field", () => {
    const lines = withLedger();
    runWork(new MetricsEventSink(), {
      identity: USER,
      workspaceId: WS,
      credentialSubject: "run_3",
      unattended: true,
      labels: {},
    });
    expect(lines()).toHaveLength(3);
    for (const line of lines()) expect(line).not.toHaveProperty("labels");
  });

  test("a door's call writes none, even inside a labelled run's scope", () => {
    const lines = withLedger();
    const sink = new MetricsEventSink();
    runWithRequestContext(
      { identity: USER, workspaceId: WS, credentialSubject: "run_4", labels: LABELS },
      () =>
        sink.emit(
          engineEvent("bridge.tool.done", {
            name: "acme-mail__send",
            id: "mcp_1",
            ok: true,
            ms: 4,
            userId: USER.id,
            workspaceId: WS,
            via: "mcp",
            usage: [{ meter: "mail.send", quantity: "1", unit: "request", status: "final" }],
          }),
        ),
    );
    const written = lines();
    expect(written.map((l) => l.kind)).toEqual(["tool", "call"]);
    for (const line of written) {
      expect(line.origin).toBe("direct");
      expect(line).not.toHaveProperty("labels");
    }
  });
});
