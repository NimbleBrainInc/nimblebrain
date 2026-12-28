/**
 * The runtime never calls a model (ADR-0088), so a boot that names no agent
 * worker as its default is refused before anything is made or stored, with an
 * error that names the fix.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_AGENT_RUNTIME_MESSAGE } from "../../../src/execution/registry.ts";
import { Runtime } from "../../../src/runtime/runtime.ts";
import type { RuntimeConfig } from "../../../src/runtime/types.ts";
import { rejectionOf } from "../../helpers/acp/rejection.ts";
import { devProvider } from "../../helpers/dev-provider.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function boot(over: Partial<RuntimeConfig>): Promise<Runtime> {
  const workDir = mkdtempSync(join(tmpdir(), "nb-boot-needs-worker-"));
  dirs.push(workDir);
  return Runtime.start({
    identityProvider: devProvider,
    logging: { disabled: true },
    workDir,
    ...over,
  });
}

describe("a boot with no agent worker", () => {
  test("is refused naming NB_AGENT_RUNTIME, NB_AGENT_RUNTIME_URL, execution, and how to run a worker", async () => {
    const refusal = await rejectionOf(boot({}));
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toBe(NO_AGENT_RUNTIME_MESSAGE);
    for (const fix of [
      "NB_AGENT_RUNTIME",
      "NB_AGENT_RUNTIME_URL",
      "execution in nimblebrain.json",
      "NB_AGENT_AUTH_JWKS_URL",
      "/.well-known/run-keys.json",
      "https://docs.nimblebrain.ai/deploy/docker/#the-agent-worker",
    ]) {
      expect(NO_AGENT_RUNTIME_MESSAGE).toContain(fix);
    }
  });

  test("is refused before a run key is made", async () => {
    await rejectionOf(boot({ execution: { modelGateway: "http://gateway.test" } }));
    const dir = dirs.at(-1) as string;
    expect(existsSync(join(dir, "credentials", "secrets", "nimblebrain.run_key"))).toBe(false);
  });

  test("is refused the same way when the default names the removed engine", async () => {
    const refusal = await rejectionOf(
      boot({
        execution: {
          default: "native",
          runtimes: { pool: { driver: "nimblebrain-agent", url: "http://worker.test/acp" } },
        },
      }),
    );
    expect((refusal as Error).message).toBe(NO_AGENT_RUNTIME_MESSAGE);
  });
});
