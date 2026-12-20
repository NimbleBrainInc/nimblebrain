import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FALLBACK_DEFAULT_MODEL,
  PROVIDER_DEFAULT_MODEL,
} from "../../../src/model/default-model.ts";
import { Runtime } from "../../../src/runtime/runtime.ts";
import { onScriptedAgent } from "../../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../../helpers/dev-provider.ts";
import { type FakeAnthropic, startFakeAnthropic } from "../../helpers/fake-anthropic.ts";
import { runKeyJwk, runKeyRingValue } from "../../helpers/run-key.ts";

// A slot left unset behind a model gateway resolves to a model the gateway
// serves, once the gateway has said which providers those are.

const RUN_KEY_ENV = "NB_TEST_GATEWAY_DEFAULT_SLOT_RUN_KEY";

async function servedKnown(runtime: Runtime): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (runtime.getGatewayProviders()?.served() === undefined && Date.now() < deadline) {
    await Bun.sleep(10);
  }
  expect(runtime.getGatewayProviders()?.served()).toBeDefined();
}

describe("an unset slot behind a model gateway", () => {
  let gateway: FakeAnthropic | undefined;
  let runtime: Runtime | undefined;
  let workDir: string | undefined;

  async function start(providers: string[], allowed?: string[]): Promise<Runtime> {
    gateway = startFakeAnthropic({ toolInput: "{}", providers });
    workDir = join(tmpdir(), `nb-gateway-default-slot-${Date.now()}-${Math.random()}`);
    mkdirSync(workDir, { recursive: true });
    process.env[RUN_KEY_ENV] = runKeyRingValue(runKeyJwk("run-1"));
    runtime = await Runtime.start({
      identityProvider: devProvider,
      logging: { disabled: true },
      workDir,
      secrets: { runKeyEnv: RUN_KEY_ENV },
      ...onScriptedAgent(),
      execution: { ...onScriptedAgent().execution, modelGateway: gateway.rootUrl },
      ...(allowed ? { modelPolicy: { allowed } } : {}),
    });
    return runtime;
  }

  afterEach(async () => {
    await runtime?.shutdown();
    await gateway?.close();
    delete process.env[RUN_KEY_ENV];
    if (workDir) rmSync(workDir, { recursive: true, force: true });
    runtime = undefined;
    gateway = undefined;
    workDir = undefined;
  });

  test("is the served provider's default model, not another provider's", async () => {
    const rt = await start(["google"]);
    await servedKnown(rt);
    const google = `google:${PROVIDER_DEFAULT_MODEL.google}`;
    expect(rt.configuredModelSlots()).toEqual({ default: google, fast: google });
  });

  test("is a model the org's policy allows", async () => {
    const rt = await start(["google"], ["google:gemini-4-hydrogen"]);
    await servedKnown(rt);
    expect(rt.configuredModelSlots()).toEqual({
      default: "google:gemini-4-hydrogen",
      fast: "google:gemini-4-hydrogen",
    });
  });

  test("follows the provider order when the gateway serves several", async () => {
    const rt = await start(["google", "anthropic"]);
    await servedKnown(rt);
    expect(rt.configuredModelSlots().default).toBe(FALLBACK_DEFAULT_MODEL);
  });

  test("leaves a configured slot as written", async () => {
    const rt = await start(["google"]);
    await servedKnown(rt);
    expect(
      rt.configuredModelSlots({ models: { default: "google:gemini-3.8-flash" } }).default,
    ).toBe("google:gemini-3.8-flash");
  });
});
