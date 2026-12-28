import { describe, expect, test } from "bun:test";
import {
  composedValue,
  hasAgentService,
  imageTag,
  services,
  usesAgentService,
} from "../src/compose.ts";
import { run } from "../src/main.ts";
import {
  AGENT_COMPOSE,
  type MachineOptions,
  machine,
  NO_AGENT_COMPOSE,
  ok,
  REPO_COMPOSE,
  record,
} from "./fake.ts";

const HOME = "/home/dana/.nimblebrain-local";
const ENV = `${HOME}/.env`;
const PS = "docker compose ps --all --format json";
const AGENT_IMAGE = "ghcr.io/nimblebraininc/nimblebrain-agent:v0.7.0";

/** A ready install whose Compose file is `compose`, its `.env` a key and anything `env` adds. */
function installed(compose: string, opts: MachineOptions & { env?: never } = {}, env = "") {
  return machine({
    env: { NIMBLEBRAIN_NO_UPDATE_CHECK: "1" },
    ...opts,
    files: {
      [`${HOME}/install.json`]: record(),
      [ENV]: `COMPOSE_PROJECT_NAME=nimblebrain-local-0a1b2c\nANTHROPIC_API_KEY=sk-test\n${env}`,
      [`${HOME}/docker-compose.yml`]: compose,
      ...opts.files,
    },
  });
}

/** `compose ps --format json` as Compose 2.21 and later prints it: one object per line. */
function ps(...rows: Array<Record<string, string>>) {
  return ok(rows.map((r) => JSON.stringify(r)).join("\n"));
}

const PLATFORM_UP = {
  Service: "platform",
  State: "running",
  Health: "healthy",
  Image: "ghcr.io/nimblebraininc/nimblebrain-runtime:v0.99.0",
};
const AGENT_UP = { Service: "agent", State: "running", Health: "healthy", Image: AGENT_IMAGE };

async function json(argv: string[], m: ReturnType<typeof machine>) {
  const { stdout, code } = await run([...argv, "--json"], m.deps);
  return { body: JSON.parse(stdout), code };
}

const psCalls = (m: ReturnType<typeof machine>) => m.calls.filter((c) => c.endsWith(PS));

describe("reading the agent service from the Compose file", () => {
  test("finds the agent service only under services", () => {
    expect(services(AGENT_COMPOSE)).toEqual(["platform", "agent", "web"]);
    expect(hasAgentService(AGENT_COMPOSE)).toBe(true);
    expect(hasAgentService(NO_AGENT_COMPOSE)).toBe(false);
    expect(services(NO_AGENT_COMPOSE)).toEqual(["platform", "web"]);
    expect(hasAgentService("volumes:\n  agent:\n")).toBe(false);
  });

  test("resolves NB_AGENT_RUNTIME as Compose does, from .env alone", () => {
    const at = (compose: string, env: string) => composedValue(compose, "NB_AGENT_RUNTIME", env);
    expect(at(AGENT_COMPOSE, "")).toBe("nimblebrain-agent");
    // `use api` leaves the variable empty: `:-` still takes the default.
    expect(at(AGENT_COMPOSE, "NB_AGENT_RUNTIME=\n")).toBe("nimblebrain-agent");
    expect(at(AGENT_COMPOSE, "NB_AGENT_RUNTIME=claude-code\n")).toBe("claude-code");
    expect(at(NO_AGENT_COMPOSE, "")).toBe("");
    expect(at("      - NB_AGENT_RUNTIME=nimblebrain-agent\n", "NB_AGENT_RUNTIME=codex\n")).toBe(
      "nimblebrain-agent",
    );
    expect(at("      - NB_AGENT_RUNTIME=${NB_AGENT_RUNTIME-x}\n", "NB_AGENT_RUNTIME=\n")).toBe("");
    expect(at("    environment:\n", "")).toBe("");
  });

  test("the service is in use unless a subscription's worker serves the turns", () => {
    expect(usesAgentService(AGENT_COMPOSE, "")).toBe(true);
    expect(usesAgentService(AGENT_COMPOSE, "NB_AGENT_RUNTIME=codex\n")).toBe(false);
    expect(usesAgentService(NO_AGENT_COMPOSE, "")).toBe(false);
  });

  test("reads the release from the image's tag", () => {
    expect(imageTag(AGENT_IMAGE)).toBe("v0.7.0");
    expect(imageTag("localhost:5000/nimblebrain-agent:v1")).toBe("v1");
    expect(imageTag("localhost:5000/nimblebrain-agent")).toBeNull();
    expect(imageTag(null)).toBeNull();
  });
});

describe("logs", () => {
  test("include the agent worker's when the release runs one", async () => {
    const m = installed(AGENT_COMPOSE, {
      exec: {
        "docker compose logs --no-color --tail 100 platform agent": ok(
          "platform-1 | a\nagent-1 | b\n",
        ),
      },
    });
    const { body } = await json(["logs"], m);
    expect(body).toEqual({ ok: true, lines: ["platform-1 | a", "agent-1 | b"] });
  });

  test("are the runtime's alone when it does not", async () => {
    const m = installed(NO_AGENT_COMPOSE, {
      exec: { "docker compose logs --no-color --tail 100 platform": ok("a\n") },
    });
    expect((await json(["logs"], m)).body.lines).toEqual(["a"]);
  });

  test("print one row per line in text mode, as Compose printed them", async () => {
    const out = "platform-1  | a, b\nagent-1  | c\n\nplatform-1  | d\n";
    const m = installed(AGENT_COMPOSE, {
      exec: { "docker compose logs --no-color --tail 100 platform agent": ok(out) },
    });
    const { stdout, code } = await run(["logs"], m.deps);
    expect(code).toBe(0);
    expect(stdout).toBe("platform-1  | a, b\nagent-1  | c\nplatform-1  | d\n");
  });

  test("say there are none in text mode when Compose printed nothing", async () => {
    const m = installed(NO_AGENT_COMPOSE, {
      exec: { "docker compose logs --no-color --tail 100 platform": ok("") },
    });
    expect((await run(["logs"], m.deps)).stdout).toBe("  no log lines yet\n");
  });
});

describe("status", () => {
  test("reports the agent service's container, its health and its release", async () => {
    const m = installed(AGENT_COMPOSE, { exec: { [PS]: ps(PLATFORM_UP, AGENT_UP) } });
    m.healthy = true;
    const { body } = await json(["status"], m);
    expect(body.agent_service).toEqual({
      in_use: true,
      running: true,
      state: "running",
      health: "healthy",
      image: AGENT_IMAGE,
      tag: "v0.7.0",
    });
    expect(body.agent_runtime).toEqual({ name: "nimblebrain-agent", worker: null });
    const { stdout } = await run(["status"], m.deps);
    expect(stdout).toContain("  agent service v0.7.0: running (healthy)\n");
  });

  test("reads Compose's older JSON array too", async () => {
    const m = installed(AGENT_COMPOSE, {
      exec: { [PS]: ok(JSON.stringify([PLATFORM_UP, { ...AGENT_UP, Health: "" }])) },
    });
    expect((await json(["status"], m)).body.agent_service).toMatchObject({
      running: true,
      health: null,
      tag: "v0.7.0",
    });
  });

  test("says a stopped agent service fails chat turns while NimbleBrain runs", async () => {
    const m = installed(AGENT_COMPOSE, {
      exec: { [PS]: ps(PLATFORM_UP, { ...AGENT_UP, State: "exited", Health: "" }) },
    });
    m.healthy = true;
    expect((await json(["status"], m)).body.agent_service).toMatchObject({
      in_use: true,
      running: false,
      state: "exited",
    });
    const { stdout } = await run(["status"], m.deps);
    expect(stdout).toContain(
      "  agent service v0.7.0: exited, so chat turns fail (start it with npx nimblebrain up)",
    );
  });

  test("with no container, and when Compose does not answer", async () => {
    const none = installed(AGENT_COMPOSE, { exec: { [PS]: ok("") } });
    expect((await json(["status"], none)).body.agent_service).toEqual({
      in_use: true,
      running: false,
      state: "missing",
      health: null,
      image: null,
      tag: null,
    });
    const docker = installed(AGENT_COMPOSE, {
      exec: { [PS]: { code: 1, stdout: "", stderr: "Cannot connect", missing: false } },
    });
    const { body, code } = await json(["status"], docker);
    expect(code).toBe(0);
    expect(body.agent_service).toMatchObject({ running: false, state: "unknown" });
  });

  test("a subscription's worker serving the turns leaves the service not in use", async () => {
    const m = installed(
      AGENT_COMPOSE,
      { exec: { [PS]: ps(PLATFORM_UP, AGENT_UP) } },
      "NB_AGENT_RUNTIME=claude-code\nNB_AGENT_RUNTIME_URL=http://host.docker.internal:27290/acp\n",
    );
    m.healthy = true;
    const { body } = await json(["status"], m);
    expect(body.agent_service).toMatchObject({ in_use: false, running: true });
    expect(body.agent_runtime.name).toBe("claude-code");
    expect((await run(["status"], m.deps)).stdout).toContain(
      "  agent service v0.7.0: running (healthy), not in use\n",
    );
  });

  test("a release without one answers null and asks Compose nothing", async () => {
    const m = installed(NO_AGENT_COMPOSE);
    m.healthy = true;
    const { body } = await json(["status"], m);
    expect(body.agent_service).toBeNull();
    expect(body.agent_runtime).toEqual({ name: "none", worker: null });
    expect(psCalls(m)).toEqual([]);
    expect((await run(["status"], m.deps)).stdout).not.toContain("agent service");
  });

  test("the repo's own Compose file reads as one or the other", async () => {
    const m = installed(REPO_COMPOSE, { exec: { [PS]: ps(PLATFORM_UP, AGENT_UP) } });
    const { body } = await json(["status"], m);
    expect(body.agent_service === null).toBe(!hasAgentService(REPO_COMPOSE));
  });
});

describe("doctor", () => {
  const MACHINE = ["docker", "docker-daemon", "compose", "arch", "memory", "port"];

  test("checks the agent service the install's turns run on", async () => {
    const m = installed(AGENT_COMPOSE, { exec: { [PS]: ps(PLATFORM_UP, AGENT_UP) } });
    const { body, code } = await json(["doctor"], m);
    expect(code).toBe(0);
    expect(body.checks.map((c: { check: string }) => c.check)).toEqual([
      ...MACHINE,
      "agent-worker",
    ]);
    expect(body.checks.at(-1)).toEqual({
      check: "agent-worker",
      ok: true,
      detail: "running (healthy), v0.7.0",
    });
  });

  test("a stopped or unhealthy agent service is AGENT_WORKER_DOWN, with the fix", async () => {
    for (const [agent, what] of [
      [{ ...AGENT_UP, State: "exited", Health: "" }, "exited"],
      [{ ...AGENT_UP, State: "restarting", Health: "" }, "restarting"],
      [{ ...AGENT_UP, Health: "unhealthy" }, "unhealthy"],
      [undefined, "not created"],
    ] as const) {
      const rows = agent ? [PLATFORM_UP, agent] : [PLATFORM_UP];
      const m = installed(AGENT_COMPOSE, { exec: { [PS]: ps(...rows) } });
      const { body, code } = await json(["doctor"], m);
      expect(code).toBe(1);
      expect(body).toMatchObject({
        ok: false,
        error: "AGENT_WORKER_DOWN",
        check: "agent-worker",
        message: `NimbleBrain's agent worker is ${what}, and every chat turn runs on it.`,
      });
      expect(body.fix).toContain("npx nimblebrain up");
      expect(body.fix).toContain("npx nimblebrain logs");
      expect(body.checks.map((c: { check: string; ok: boolean }) => [c.check, c.ok])).toEqual([
        ...MACHINE.map((c) => [c, true]),
        ["agent-worker", false],
      ]);
    }
  });

  test("checks nothing while NimbleBrain is stopped, or a subscription serves the turns", async () => {
    const stopped = installed(AGENT_COMPOSE, { exec: { [PS]: ok("") } });
    expect(
      (await json(["doctor"], stopped)).body.checks.map((c: { check: string }) => c.check),
    ).toEqual(MACHINE);

    const sub = installed(
      AGENT_COMPOSE,
      { exec: { [PS]: ps(PLATFORM_UP, { ...AGENT_UP, State: "exited" }) } },
      "NB_AGENT_RUNTIME=codex\n",
    );
    const { body } = await json(["doctor"], sub);
    expect(body.ok).toBe(true);
    expect(body.checks.map((c: { check: string }) => c.check)).toEqual(MACHINE);
  });

  test("a release without one adds no check and asks Compose nothing", async () => {
    const m = installed(NO_AGENT_COMPOSE);
    const { body } = await json(["doctor"], m);
    expect(body.checks.map((c: { check: string }) => c.check)).toEqual(MACHINE);
    expect(psCalls(m)).toEqual([]);
  });
});
