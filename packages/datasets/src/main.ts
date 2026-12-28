/**
 * nb-datasets: the datasets plugin's server.
 *
 *   nb-datasets --data-dir <dir>     MCP over stdio (how mcp.json starts it), with an upload
 *                                    listener on 127.0.0.1
 *   [--max-file-bytes <n>]           the largest file begin_load accepts (default 25 MiB)
 *   [--max-held-bytes <n>]           the most bytes held at once (default 1 GiB)
 *   [--idle-seconds <n>]             how long an unused file is held (default and most 86400)
 *   [--upload-ttl <seconds>]         how long an upload URL lives (default and most 900)
 *   [--query-seconds <n>]            how long a query may run (default 10)
 *   [--load-seconds <n>]             how long reading a file may take (default 30)
 *   [--concurrency <n>]              how many queries run at once (default 2); files are read
 *                                    one at a time
 *
 * Every call's context is the host context at `params._meta["ai.nimblebrain/context"]`
 * (`contracts/host-context/CONTEXT.md`), believed because the host that started the process
 * alone holds its pipe. stdout is the protocol; diagnostics go to stderr.
 */

import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Held } from "./held.ts";
import { type Limits, LOAD_LIMITS, Pool, QUERY_LIMITS } from "./pool.ts";
import { buildServer } from "./server.ts";
import type { Env } from "./tools.ts";
import { Transfers } from "./transfer.ts";

const MIB = 1024 * 1024;
const DAY_S = 86_400;
const MAX_UPLOAD_TTL_S = 900;
/** How often what is past its time is dropped. */
const SWEEP_MS = 60_000;

export interface PluginOptions {
  dataDir: string;
  maxFileBytes?: number;
  maxHeldBytes?: number;
  idleMs?: number;
  uploadTtlMs?: number;
  loadLimits?: Partial<Limits>;
  queryLimits?: Partial<Limits>;
  now?: () => number;
}

/** Everything the server's tools use, and how to let it go. */
export function plugin(opts: PluginOptions): Env & { sweep: () => void; stop: () => void } {
  const now = opts.now ?? Date.now;
  const maxFileBytes = opts.maxFileBytes ?? 25 * MIB;
  const held = new Held({
    dataDir: opts.dataDir,
    now,
    idleMs: opts.idleMs ?? DAY_S * 1000,
    maxBytes: opts.maxHeldBytes ?? 1024 * MIB,
  });
  const transfers = new Transfers(held, now, maxFileBytes);
  const sweep = () => {
    transfers.sweep();
    held.sweep();
  };
  const timer = setInterval(sweep, SWEEP_MS);
  timer.unref();
  return {
    held,
    transfers,
    loads: new Pool({ ...LOAD_LIMITS, ...opts.loadLimits }),
    queries: new Pool({ ...QUERY_LIMITS, ...opts.queryLimits }),
    now,
    uploadTtlMs: opts.uploadTtlMs ?? MAX_UPLOAD_TTL_S * 1000,
    maxFileBytes,
    sweep,
    stop: () => {
      clearInterval(timer);
      transfers.stop();
    },
  };
}

function fail(message: string): never {
  process.stderr.write(`nb-datasets: ${message}\n`);
  process.exit(2);
}

/** A number above 0 and at most `most` from `--<name>`, or undefined when it is not given. */
function numberOption(argv: string[], name: string, most = Number.MAX_SAFE_INTEGER) {
  const at = argv.indexOf(`--${name}`);
  if (at < 0) return undefined;
  const n = Number(argv[at + 1]);
  if (!(n > 0 && n <= most)) fail(`--${name} wants a number more than 0 and at most ${most}`);
  return n;
}

const ms = (seconds: number | undefined) => (seconds === undefined ? undefined : seconds * 1000);

export function main(argv: string[]): void {
  const at = argv.indexOf("--data-dir");
  const dataDir = at >= 0 ? argv[at + 1] : undefined;
  if (!dataDir) fail("--data-dir <dir> is required");
  const env = plugin({
    dataDir,
    maxFileBytes: numberOption(argv, "max-file-bytes"),
    maxHeldBytes: numberOption(argv, "max-held-bytes"),
    idleMs: ms(numberOption(argv, "idle-seconds", DAY_S)),
    uploadTtlMs: ms(numberOption(argv, "upload-ttl", MAX_UPLOAD_TTL_S)),
    loadLimits: {
      timeMs: ms(numberOption(argv, "load-seconds")) ?? LOAD_LIMITS.timeMs,
    },
    queryLimits: {
      concurrency: numberOption(argv, "concurrency") ?? QUERY_LIMITS.concurrency,
      timeMs: ms(numberOption(argv, "query-seconds")) ?? QUERY_LIMITS.timeMs,
    },
  });
  process.stdin.on("end", () => process.exit(0));
  serveStdio(() => buildServer(env), {
    onerror: (err) => process.stderr.write(`nb-datasets: ${err.message}\n`),
  });
}
