/**
 * The kernel's calls to a bound server are bounded and traced (`BoundServer.call`,
 * `src/plugins/contract-calls.ts`), against a real stdio process that answers from a
 * script (`test/helpers/scripted-contract-server.ts`):
 *
 * - A call the server never answers fails at its deadline with `ContractCallTimeoutError`,
 *   and the server sees the cancel.
 * - A caller's signal ends a call in flight with `ContractCallAbortedError`, and the
 *   server sees the cancel.
 * - Each request carries the caller's `traceparent` beside the host context.
 * - The server's stderr reaches the logger line by line, with the kernel's source name.
 * - A server that passes its deadline `TIMEOUTS_BEFORE_RESTART` times in a row is
 *   restarted through its supervisor, whether the deadline is the call's own or its
 *   caller's (a scheduled job's signal aborted with `DeadlineExceededError`); a stop's
 *   abort never counts.
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EventSink } from "../../src/engine/types.ts";
import { withSpan } from "../../src/observability/index.ts";
import { log } from "../../src/observability/log.ts";
import {
  type BoundServer,
  startBoundServers,
  stopBoundServers,
} from "../../src/plugins/bound-servers.ts";
import {
  ContractCallAbortedError,
  ContractCallTimeoutError,
  TIMEOUTS_BEFORE_RESTART,
} from "../../src/plugins/contract-calls.ts";
import { checkConfiguredPlugins, type ResolvedPlugins } from "../../src/plugins/index.ts";
import type { RunConsentLedger } from "../../src/runtime/run-consent.ts";
import { DeadlineExceededError, SchedulerStoppedError } from "../../src/scheduling/types.ts";
import {
  HANG,
  SCRIPTED_ANSWERS_ENV,
  type ScriptedAnswers,
} from "../helpers/scripted-contract-server.ts";
import { spanExporter } from "../helpers/span-exporter.ts";

const TASKS = "ai.nimblebrain.tasks";
const SCRIPT = resolve(import.meta.dir, "../helpers/scripted-contract-server.ts");
const SCOPE = { workspaceId: "ws-a", ownerId: "user-a" };
/** Short, so a test waits on it; the server never answers `due`. */
const DEADLINE_MS = 300;

const SCRIPTS: Record<string, ScriptedAnswers> = {
  [TASKS]: {
    due: [HANG],
    offer_event: [{ accepted: true, notices: [] }],
  },
};

const sink: EventSink = { emit() {} };
const consents: RunConsentLedger = {
  saving: () => () => {},
  record: async () => {},
  lookup: async () => null,
};

const OFFER = {
  taskId: "task-1",
  event: {
    id: "e-1",
    source: "s",
    name: "n",
    level: "info",
    title: "T",
    receivedAt: "2026-01-01T00:00:00Z",
  },
};

let workDir = "";
let bound: Map<string, BoundServer>;
/** Every line the bound servers wrote to stderr, as the logger was given it. */
const logged: Array<{ line: string; source: unknown }> = [];
const info = spyOn(log, "info");

function scriptedDefaults(): ResolvedPlugins {
  workDir = mkdtempSync(join(tmpdir(), "nb-bound-deadlines-"));
  // Datasets is left out: its binding needs the runtime's loader, and no case here scripts it.
  const resolved = checkConfiguredPlugins({ datasets: false }, { workDir }) as ResolvedPlugins;
  for (const binding of resolved.bindings) {
    const server = resolved.plugins.find((p) => p.name === binding.plugin)?.servers[binding.server];
    if (!server) throw new Error(`no server for ${binding.contract}`);
    server.spec = {
      type: "stdio",
      command: process.execPath,
      args: ["--no-env-file", SCRIPT],
      env: { [SCRIPTED_ANSWERS_ENV]: JSON.stringify(SCRIPTS[binding.contract] ?? {}) },
      cwd: workDir,
    };
  }
  return resolved;
}

function tasks(): BoundServer {
  const s = bound.get(TASKS);
  if (!s) throw new Error("tasks is not bound");
  return s;
}

/** Wait until a stderr line of the tasks server matching `pattern` has been logged. */
async function stderrLine(pattern: RegExp, timeoutMs = 5_000): Promise<string> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const found = logged.find((l) => l.source === "tasks" && pattern.test(l.line));
    if (found) return found.line;
    if (Date.now() > until) throw new Error(`no stderr line matched ${pattern}`);
    await Bun.sleep(20);
  }
}

beforeAll(async () => {
  info.mockImplementation((line: string, fields?: Record<string, unknown>) => {
    logged.push({ line, source: fields?.source });
  });
  bound = await startBoundServers(scriptedDefaults(), sink, new Map(), consents);
}, 30_000);

afterEach(() => {
  logged.length = 0;
});

afterAll(async () => {
  if (bound) await stopBoundServers(bound);
  info.mockRestore();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe("a kernel contract call", () => {
  test("a server that never answers fails the call at its deadline, and the cancel reaches it", async () => {
    const started = Date.now();
    await expect(
      tasks().call("due", { until: "2026-01-01T00:00:00Z" }, SCOPE, { deadlineMs: DEADLINE_MS }),
    ).rejects.toBeInstanceOf(ContractCallTimeoutError);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(DEADLINE_MS - 20);
    expect(took).toBeLessThan(DEADLINE_MS + 2_000);
    // The server saw the cancel, and said so on its stderr, which reached the logger.
    await stderrLine(/^cancelled due$/);
  });

  test("a caller's signal ends a call in flight, and the cancel reaches the server", async () => {
    const controller = new AbortController();
    const calling = tasks().call("due", { until: "2026-01-01T00:00:00Z" }, SCOPE, {
      signal: controller.signal,
      deadlineMs: 60_000,
    });
    await stderrLine(/^call due /);
    controller.abort();
    await expect(calling).rejects.toBeInstanceOf(ContractCallAbortedError);
    await stderrLine(/^cancelled due$/);
  });

  test("the request carries the caller's traceparent beside the host context, and the call is one span", async () => {
    spanExporter.reset();
    await withSpan("agent.turn", {}, () => tasks().call("offer_event", OFFER, SCOPE));
    const line = await stderrLine(/^call offer_event traceparent=/);
    const spans = spanExporter.getFinishedSpans();
    const call = spans.find((s) => s.name === "contract.call");
    const turn = spans.find((s) => s.name === "agent.turn");
    expect(call?.attributes["contract.tool"]).toBe("offer_event");
    expect(call?.attributes["contract.outcome"]).toBe("ok");
    expect(call?.spanContext().traceId).toBe(turn?.spanContext().traceId);
    // The plugin joins the trace at the contract.call span.
    expect(line).toBe(
      `call offer_event traceparent=00-${call?.spanContext().traceId}-${call?.spanContext().spanId}-01`,
    );
  });

  test(`${TIMEOUTS_BEFORE_RESTART} timeouts in a row restart the server through its supervisor`, async () => {
    const server = tasks();
    const before = server.connection();
    const back = new Promise<void>((done) => {
      const off = server.onReconnected(() => {
        off();
        done();
      });
    });
    for (let i = 0; i < TIMEOUTS_BEFORE_RESTART; i++) {
      await expect(
        server.call("due", { until: "2026-01-01T00:00:00Z" }, SCOPE, {
          deadlineMs: DEADLINE_MS,
        }),
      ).rejects.toBeInstanceOf(ContractCallTimeoutError);
    }
    await back;
    expect(server.connection()).not.toBe(before);
    // The new process answers.
    await expect(server.call("offer_event", OFFER, SCOPE)).resolves.toEqual({
      accepted: true,
      notices: [],
    });
  }, 20_000);

  /** One `due` that the job's signal ends with `reason` once the server has it. */
  async function dueEndedBy(server: BoundServer, reason: Error): Promise<unknown> {
    logged.length = 0;
    const controller = new AbortController();
    const calling = server.call("due", { until: "2026-01-01T00:00:00Z" }, SCOPE, {
      signal: controller.signal,
      deadlineMs: 60_000,
    });
    await stderrLine(/^call due /);
    controller.abort(reason);
    return calling.catch((err: unknown) => err);
  }

  test("a job's deadline counts toward the restart; a stop's abort does not", async () => {
    const server = tasks();
    let reconnects = 0;
    const off = server.onReconnected(() => {
      reconnects += 1;
    });
    try {
      const before = server.connection();
      // Stops in between never count, and never reset the count.
      for (let i = 0; i < TIMEOUTS_BEFORE_RESTART; i++) {
        expect(await dueEndedBy(server, new SchedulerStoppedError())).toBeInstanceOf(
          ContractCallAbortedError,
        );
      }
      expect(server.connection()).toBe(before);
      const back = new Promise<void>((done) => {
        const offBack = server.onReconnected(() => {
          offBack();
          done();
        });
      });
      for (let i = 0; i < TIMEOUTS_BEFORE_RESTART; i++) {
        if (i === TIMEOUTS_BEFORE_RESTART - 1) {
          expect(await dueEndedBy(server, new SchedulerStoppedError())).toBeInstanceOf(
            ContractCallAbortedError,
          );
        }
        expect(
          await dueEndedBy(server, new DeadlineExceededError("tasks.due", 60_000)),
        ).toBeInstanceOf(ContractCallTimeoutError);
      }
      await back;
      expect(reconnects).toBe(1);
      expect(server.connection()).not.toBe(before);
    } finally {
      off();
    }
  }, 20_000);
});
