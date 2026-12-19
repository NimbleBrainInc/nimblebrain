/**
 * An installation that runs its own worker, under any identity provider, and
 * was given no run key, gets one: made at the first boot, stored as the
 * instance secret through the configured credential store, served at the run
 * key set path, and reused on every later boot. A named `secrets.runKeyEnv`
 * always wins, and an installation with no worker gets none.
 */

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunKeySetResponse } from "../../src/api/schemas/responses.ts";
import { type ServerHandle, startServer } from "../../src/api/server.ts";
import type { ExecutionConfig } from "../../src/config/execution.ts";
import { publicOrigin } from "../../src/oauth/public-origin.ts";
import {
  CONNECTION_AUDIENCE,
  generateRunKeyRing,
  parseRunKeyRing,
  RUN_KEY_CREDENTIAL,
  RUN_KEY_SET_PATH,
} from "../../src/runtime/run-key.ts";
import { Runtime } from "../../src/runtime/runtime.ts";
import type { RuntimeConfig } from "../../src/runtime/types.ts";
import { onScriptedAgent } from "../helpers/acp/scripted-model-agent.ts";
import { devProvider } from "../helpers/dev-provider.ts";
import { readJson } from "../helpers/http.ts";
import { runKeyJwk, runKeyRingValue, verifyAsGateway } from "../helpers/run-key.ts";
import { TestAuthAdapter } from "../helpers/test-auth-adapter.ts";

const ENV_NAME = "NB_TEST_PROVISIONED_RUN_KEY";
const WORKER: ExecutionConfig = {
  default: "nimblebrain-agent",
  runtimes: {
    "nimblebrain-agent": { driver: "nimblebrain-agent", url: "http://worker.test:3000/acp" },
  },
};

const dirs: string[] = [];
const runtimes: Runtime[] = [];
const servers: ServerHandle[] = [];

afterEach(async () => {
  delete process.env[ENV_NAME];
  for (const server of servers.splice(0)) server.stop(true);
  for (const runtime of runtimes.splice(0)) await runtime.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "run-key-provision-"));
  dirs.push(dir);
  return dir;
}

async function boot(dir: string, extra: Partial<RuntimeConfig> = {}): Promise<Runtime> {
  const runtime = await Runtime.start({
    identityProvider: () => new TestAuthAdapter("test-key"),
    ...onScriptedAgent(),
    logging: { disabled: true },
    workDir: dir,
    ...extra,
  });
  runtimes.push(runtime);
  return runtime;
}

async function storedRing(runtime: Runtime): Promise<string | null> {
  const stored = await runtime
    .getCredentialStore()
    .get({ kind: "instance" }, RUN_KEY_CREDENTIAL, { caller: "test", purpose: "run key" });
  return stored ? stored.reveal() : null;
}

function kids(runtime: Runtime): string[] | undefined {
  return runtime
    .getRunKey()
    ?.keySet()
    .keys.map((key) => key.kid);
}

test("the ring made is one the runtime parses, named for its day", () => {
  const { value, kid } = generateRunKeyRing(Date.UTC(2026, 11, 18, 23, 30));
  expect(kid).toBe("run-20261218");
  expect(parseRunKeyRing(value).signingKid).toBe(kid);
});

test("a worker with no key: the first boot makes, stores and serves one", async () => {
  const runtime = await boot(workDir(), { execution: WORKER });

  const stored = await storedRing(runtime);
  expect(stored).not.toBeNull();
  const ring = parseRunKeyRing(stored as string);
  expect(ring.signingKid).toMatch(/^run-\d{8}$/);
  expect(kids(runtime)).toEqual([ring.signingKid]);

  const handle = startServer({ runtime, port: 0 });
  servers.push(handle);
  const res = await fetch(`http://localhost:${handle.port}${RUN_KEY_SET_PATH}`);
  expect(res.status).toBe(200);
  const body = await readJson<RunKeySetResponse>(res);
  expect(body.keys.map((key) => key.kid)).toEqual([ring.signingKid]);
  expect(JSON.stringify(body)).not.toContain('"d"');

  // The connection credential the worker checks verifies against the served set.
  const credential = runtime.getRunKey()?.mintConnectionCredential() as string;
  await verifyAsGateway(credential, body, {
    issuer: publicOrigin(),
    audience: CONNECTION_AUDIENCE,
  });
});

test("a later boot reuses the stored key", async () => {
  const dir = workDir();
  const first = await boot(dir, { execution: WORKER });
  const firstRing = await storedRing(first);
  const firstKids = kids(first);
  await first.shutdown();
  runtimes.splice(runtimes.indexOf(first), 1);

  const second = await boot(dir, { execution: WORKER });
  expect(await storedRing(second)).toBe(firstRing);
  expect(kids(second)).toEqual(firstKids);
});

test("a named runKeyEnv wins: nothing is made, and the variable's key is used", async () => {
  process.env[ENV_NAME] = runKeyRingValue(runKeyJwk("run-env"));
  const runtime = await boot(workDir(), {
    execution: WORKER,
    secrets: { runKeyEnv: ENV_NAME },
  });
  expect(kids(runtime)).toEqual(["run-env"]);
  expect(await storedRing(runtime)).toBeNull();
});

test("no external runtime: nothing is made", async () => {
  const runtime = await boot(workDir());
  expect(runtime.getRunKey()).toBeNull();
  expect(await storedRing(runtime)).toBeNull();
});

test("under the dev identity provider a worker still gets a key, as a Compose install's does", async () => {
  const runtime = await boot(workDir(), { execution: WORKER, identityProvider: devProvider });
  expect(kids(runtime)).toHaveLength(1);
  expect(await storedRing(runtime)).not.toBeNull();
});

test("under the dev identity provider a subscription CLI's worker gets none", async () => {
  const runtime = await boot(workDir(), {
    execution: {
      default: "claude-code",
      runtimes: { "claude-code": { driver: "claude-code", url: "http://worker.test:3000/acp" } },
    },
    identityProvider: devProvider,
  });
  expect(runtime.getRunKey()).toBeNull();
  expect(await storedRing(runtime)).toBeNull();
});
