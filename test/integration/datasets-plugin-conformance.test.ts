/**
 * The datasets plugin (`packages/datasets/`) is a conformant implementation of the datasets
 * contract: the contract's black-box runner passes whole against the plugin's own command over
 * stdio, as `mcp.json` starts it, with a short upload URL lifetime and query limit so the cases
 * that wait for one run.
 *
 * Also what the runner cannot see: the server and its workers end with the host, the data
 * directory is a cache emptied at start, a call that cannot start in time is `busy`, and a purge
 * stops what reads the workspace's files and what still sends one.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "bun";
import { runConformance } from "../../contracts/datasets/runner/conformance.ts";
import { COMPLETION_GRACE_MS } from "../../packages/datasets/src/held.ts";
import { plugin } from "../../packages/datasets/src/main.ts";
import { datasetsCaller } from "../helpers/datasets-plugin.ts";

const BIN = resolve(import.meta.dir, "../../packages/datasets/bin/nb-datasets");
const MAX_FILE_BYTES = 2_000_000;
const ENDLESS = "select count(*) from t a, t b, t c, t d where length(a.x || d.x) = 0";

const undo: Array<() => void> = [];
afterEach(() => {
  for (const f of undo.splice(0)) f();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "datasets-plugin-"));
  undo.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** How a test forgets the load of a body that has stopped arriving. */
interface Stalled {
  host: (tool: string, args: object) => Promise<unknown>;
  pastCompleting: () => void;
}

const manyRows = `x\n${Array.from({ length: 5_000 }, (_, i) => `v${i}`).join("\n")}\n`;

/** Whether a process is still running, polled until it is not or 5 seconds pass. */
async function ends(pid: number): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    if (spawnSync(["ps", "-p", String(pid)]).exitCode !== 0) return true;
    await Bun.sleep(50);
  }
  return false;
}

describe("datasets plugin", () => {
  it("passes the whole contract over stdio, skipping nothing", async () => {
    const results = await runConformance({
      command: "bun",
      args: [
        "--no-env-file",
        BIN,
        "--data-dir",
        tempDir(),
        ...["--upload-ttl", "3", "--query-seconds", "5"],
        ...["--max-file-bytes", String(MAX_FILE_BYTES)],
      ],
      workspace: "ws_d4d4d4d4d4d4d4d4",
      owner: "usr_conformance",
      maxFileBytes: MAX_FILE_BYTES,
      limitSeconds: 5,
    });
    expect(results.filter((r) => r.status !== "pass")).toEqual([]);
    expect(results.length).toBeGreaterThan(30);
  }, 120_000);

  it("empties its data directory at start: what it holds is a cache", () => {
    const dataDir = tempDir();
    const left = join(dataDir, "files", "left-behind");
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, "body"), "x");
    undo.push(plugin({ dataDir }).stop);
    expect(existsSync(left)).toBe(false);
  });

  it("answers busy when a query cannot start in time, and runs it once there is room", async () => {
    const env = plugin({
      dataDir: tempDir(),
      queryLimits: { concurrency: 1, waitMs: 200, timeMs: 1_500 },
    });
    undo.push(env.stop);
    const { load, person } = datasetsCaller(env);
    await load("f", manyRows);
    const ask = (sql: string) =>
      person("query", { tables: [{ name: "t", file: "files://f" }], sql });
    await ask("select 1");
    const endless = ask(ENDLESS);
    expect(await ask("select 1")).toMatchObject({ code: "busy" });
    expect(await endless).toMatchObject({ code: "limit_exceeded" });
    expect(await ask("select 1")).toMatchObject({ rows: [["1"]] });
  }, 20_000);

  it("stops a running query when its workspace is purged", async () => {
    const env = plugin({ dataDir: tempDir(), queryLimits: { timeMs: 20_000 } });
    undo.push(env.stop);
    const { load, person, host } = datasetsCaller(env);
    await load("f", manyRows);
    const tables = [{ name: "t", file: "files://f" }];
    await person("query", { tables, sql: "select 1" });
    const start = Date.now();
    const endless = person("query", { tables, sql: ENDLESS });
    await Bun.sleep(300);
    expect(await host("delete_workspace", {})).toEqual({ removed: { bodies: 1 } });
    expect(await endless).toMatchObject({ code: "not_loaded" });
    expect(Date.now() - start).toBeLessThan(5_000);
  }, 30_000);

  it.each([
    ["its workspace is purged", (env: Stalled) => env.host("delete_workspace", {})],
    ["its load is past completing", (env: Stalled) => env.pastCompleting()],
  ])(
    "drops a body still arriving when %s, and ends its PUT",
    async (_when, forget) => {
      const clock = { now: Date.now() };
      const dataDir = tempDir();
      const env = plugin({ dataDir, now: () => clock.now });
      undo.push(env.stop);
      const { host } = datasetsCaller(env);
      const size = 200_000;
      const file = { id: "f", filename: "a.csv", mimeType: "text/csv", size };
      const begun = await host("begin_load", { file });
      // Half the body, and then nothing: the sender holds the request open.
      const url = new URL(begun.url);
      const socket = connect(Number(url.port), url.hostname);
      undo.push(() => socket.destroy());
      const answered = new Promise<string>((done) => socket.once("data", (d) => done(String(d))));
      socket.write(
        `PUT ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\nContent-Length: ${size}\r\n\r\n`,
      );
      socket.write("x".repeat(size / 2));
      const loads = join(dataDir, "loads");
      const arrived = () => readdirSync(loads).some((name) => Bun.file(join(loads, name)).size > 0);
      for (let i = 0; i < 100 && !arrived(); i++) await Bun.sleep(20);
      expect(arrived()).toBe(true);
      await forget({
        host,
        pastCompleting: () => {
          clock.now = Date.parse(begun.expiresAt) + COMPLETION_GRACE_MS;
          env.sweep();
        },
      });
      expect(readdirSync(loads)).toEqual([]);
      expect(await answered).toStartWith("HTTP/1.1 404");
    },
    20_000,
  );

  it("a worker ends when the server that started it is gone", async () => {
    // A server that is killed runs no cleanup, so the worker has to notice by itself.
    const parent = Bun.spawn(
      [
        "bun",
        "--no-env-file",
        "-e",
        `const { Pool, QUERY_LIMITS } = await import(${JSON.stringify(resolve(import.meta.dir, "../../packages/datasets/src/pool.ts"))});
         new Pool({ ...QUERY_LIMITS, timeMs: 60_000 }).run({ op: "query", tables: [],
           sql: "select count(*) from range(1000000) a, range(1000000) b, range(1000000) c where a.range < b.range" });
         setTimeout(() => console.log("started"), 1_000);`,
      ],
      { stdout: "pipe", stderr: "inherit", env: { PATH: process.env.PATH ?? "" } },
    );
    await parent.stdout.getReader().read();
    const found = spawnSync(["pgrep", "-P", String(parent.pid), "-f", "worker.ts"]).stdout;
    const pid = Number(found.toString().trim().split("\n")[0]);
    expect(pid).toBeGreaterThan(0);
    undo.push(() => spawnSync(["kill", "-9", String(pid)]));
    parent.kill("SIGKILL");
    expect(await ends(pid)).toBe(true);
  }, 20_000);
});
