/**
 * Shutdown settles the conversation writes its run worker queues on the way
 * down. The worker stops its unattended runs, and their end reports are
 * conversation writes, so the flush has to run after the worker stops, not
 * before it.
 */

import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runtime } from "../../src/runtime/runtime.ts";
import { devProvider, devWorkspace } from "../helpers/dev-provider.ts";

interface Internals {
  _runWorker: { stop(): Promise<void> } | null;
  _conversations: { flush(): Promise<void> } | null;
}

describe("Runtime.shutdown", () => {
  it("flushes conversation writes after the run worker has stopped", async () => {
    const runtime = await Runtime.start({
      identityProvider: devProvider,
      providers: {
        local: { baseURL: "http://127.0.0.1:1/v1", models: ["m"], contextWindow: 32768 },
      },
      models: { default: "local:m", fast: "local:m" },
      workDir: mkdtempSync(join(tmpdir(), "nb-shutdown-flush-")),
      telemetry: { enabled: false },
      logging: { disabled: true },
    });
    await devWorkspace(runtime);

    // biome-ignore lint/plugin/double-cast: test reaches the private fields that define shutdown order
    const internals = runtime as unknown as Internals;
    const order: string[] = [];
    const worker = internals._runWorker;
    const conversations = internals._conversations;
    expect(worker).not.toBeNull();
    expect(conversations).not.toBeNull();
    if (!worker || !conversations) return;

    const realStop = worker.stop.bind(worker);
    const realFlush = conversations.flush.bind(conversations);
    worker.stop = async () => {
      order.push("run-worker.stop");
      await realStop();
    };
    conversations.flush = async () => {
      order.push("conversations.flush");
      await realFlush();
    };

    await runtime.shutdown();

    expect(order).toEqual(["run-worker.stop", "conversations.flush"]);
  }, 60_000);
});
