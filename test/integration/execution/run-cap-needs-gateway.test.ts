/**
 * `runs.maxRunInputTokens` caps every task, and an agent runtime holds a cap
 * only through the model gateway's grant. Without a gateway every task would be
 * refused at the door, so the boot fails instead, naming the fix (ADR-0086).
 * With a gateway it boots: whether the gateway enforces grants is learned after
 * boot (ADR-0088). A default that takes no model credential carries no grant, so
 * it fails the boot whatever the gateway.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpRuntime } from "../../../src/execution/acp/acp-runtime.ts";
import { Runtime } from "../../../src/runtime/runtime.ts";
import type { RuntimeConfig } from "../../../src/runtime/types.ts";
import { rejectionOf } from "../../helpers/acp/rejection.ts";
import { scriptedConnection, scriptedDriver } from "../../helpers/acp/scripted-agent.ts";
import { devProvider } from "../../helpers/dev-provider.ts";

let runtime: Runtime | undefined;
let workDir: string | undefined;

afterEach(async () => {
  await runtime?.shutdown();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
  runtime = undefined;
  workDir = undefined;
});

/** Boot with a worker runtime injected and the operator's input-token cap set. */
async function boot(
  execution: RuntimeConfig["execution"],
  takesCredential = true,
): Promise<Runtime> {
  workDir = join(tmpdir(), `nb-run-cap-gateway-${Date.now()}-${Math.random()}`);
  mkdirSync(workDir, { recursive: true });
  runtime = await Runtime.start({
    identityProvider: devProvider,
    logging: { disabled: true },
    workDir,
    runs: { maxRunInputTokens: 1_000_000 },
    agentRuntimes: [
      createAcpRuntime(
        "worker",
        {
          ...scriptedDriver(),
          ...(takesCredential ? { capabilities: { modelCredential: "session" as const } } : {}),
        },
        scriptedConnection({ script: () => [] }),
      ),
    ],
    execution,
  });
  return runtime;
}

describe("runs.maxRunInputTokens at boot", () => {
  test("fails the boot on a worker default with no model gateway, naming the fix", async () => {
    const refusal = await rejectionOf(boot({ default: "worker" }));
    expect(String(refusal)).toMatch(
      /runs\.maxRunInputTokens caps every task.*Configure execution\.modelGateway, or remove runs\.maxRunInputTokens\./,
    );
  });

  test("boots on a worker default with a model gateway", async () => {
    const rt = await boot({ default: "worker", modelGateway: "http://model-gateway.invalid" });
    expect(rt).toBeInstanceOf(Runtime);
  });

  test("fails the boot, even with a gateway, on a default that takes no model credential", async () => {
    const refusal = await rejectionOf(
      boot({ default: "worker", modelGateway: "http://model-gateway.invalid" }, false),
    );
    expect(String(refusal)).toMatch(
      /runs\.maxRunInputTokens caps every task.*takes no model credential.*or remove runs\.maxRunInputTokens\./,
    );
  });
});
