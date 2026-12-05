/**
 * Run every task × model × tool path × rep once, inside the spend cap, and
 * tally the cells the test file holds to their bars.
 */

import { buildModelResolver } from "../../../src/model/registry.ts";
import { BARS, type Bar } from "./bars.ts";
import { createChat, createLedger, type Ledger, type Path } from "./chat.ts";
import { available, type EvalModel, MODELS, providersConfig, type RunSettings } from "./models.ts";
import { TASKS, type Task, type TrialCtx, textCalls } from "./tasks.ts";
import { buildWorld, fixtureApps, skillPools, type World } from "./world.ts";

export const PATHS: readonly Path[] = ["call", "promote"];

/** Calls in flight per provider, so one provider's rate limit does not stall the rest. */
const PER_PROVIDER = 3;

const BASE_SOURCES = ["po", "people", "my_people", "dropbox", "hound", "memory", "skills", "files"];

export interface Cell {
  task: string;
  model: string;
  bar: Bar;
  passes: number;
  /** Trials that ran to a grade; capped ones are left out. */
  completed: number;
  capped: number;
  unavailable?: string;
  notes: string[];
}

export interface Report {
  settings: RunSettings;
  cells: Map<string, Cell>;
  ledger: Ledger;
  switchFrom: Map<string, string>;
  seconds: number;
}

export const cellKey = (task: string, model: string) => `${task}|${model}`;

/** A cheap model of another provider whose key is set, to begin a model-switch chat. */
function switchSource(model: EvalModel): EvalModel | undefined {
  const order = ["mini", "gemini", "haiku", "glm", "gpt", "sonnet"];
  return order
    .map((id) => MODELS.find((m) => m.id === id))
    .find((m): m is EvalModel => !!m && m.provider !== model.provider && available(m));
}

interface Job {
  task: Task;
  model: EvalModel;
  path: Path;
}

export async function runSuite(settings: RunSettings): Promise<Report> {
  const started = performance.now();
  const ledger = createLedger(settings.maxUsd);
  const cells = new Map<string, Cell>();
  const switchFrom = new Map<string, string>();
  const report: Report = { settings, cells, ledger, switchFrom, seconds: 0 };
  if (settings.models.length === 0) return report;

  const pools = skillPools();
  const apps = await fixtureApps();
  const worlds: Record<Task["world"], World> = {
    base: await buildWorld(apps.base, BASE_SOURCES, pools),
    focus: await buildWorld(
      [...apps.base, ...apps.focus],
      [...BASE_SOURCES, ...apps.focus.map((a) => a.name)],
      pools,
    ),
  };
  const resolveModel = buildModelResolver(providersConfig());

  const cell = (task: string, model: string): Cell => {
    const key = cellKey(task, model);
    let c = cells.get(key);
    if (!c) {
      const bar = BARS[task]?.[model];
      if (!bar) throw new Error(`no bar for ${task} × ${model}`);
      c = { task, model, bar, passes: 0, completed: 0, capped: 0, notes: [] };
      cells.set(key, c);
    }
    return c;
  };

  const queues = new Map<string, Job[]>();
  for (let rep = 0; rep < settings.reps; rep++) {
    for (const task of TASKS) {
      for (const model of settings.models) {
        const from = switchSource(model);
        if (from) switchFrom.set(model.id, from.id);
        const why = task.unavailable?.({ switchFrom: from });
        cell(task.id, model.id);
        cell("text_calls", model.id);
        if (why) {
          cell(task.id, model.id).unavailable = why;
          continue;
        }
        for (const path of PATHS) {
          const q = queues.get(model.provider) ?? [];
          q.push({ task, model, path });
          queues.set(model.provider, q);
        }
      }
    }
  }

  async function runJob(job: Job): Promise<void> {
    const c = cell(job.task.id, job.model.id);
    if (ledger.spent + ledger.reserved >= ledger.cap) {
      c.capped++;
      return;
    }
    const fromId = switchFrom.get(job.model.id);
    const ctx: TrialCtx = {
      model: job.model,
      path: job.path,
      newChat: ({ frame }) =>
        createChat({
          path: job.path,
          world: worlds[job.task.world],
          pools,
          frame,
          resolveModel,
          ledger,
        }),
      ...(fromId ? { switchFrom: MODELS.find((m) => m.id === fromId) } : {}),
    };
    try {
      const r = await job.task.run(ctx);
      const tc = cell("text_calls", job.model.id);
      tc.completed++;
      const written = textCalls(r.outcome);
      if (written === 0) tc.passes++;
      else
        tc.notes.push(
          `${job.task.id}/${job.path}: ${written} reply(ies) wrote a tool call as text`,
        );
      if (r.capped) {
        c.capped++;
        return;
      }
      c.completed++;
      if (r.ok) c.passes++;
      else c.notes.push(`${job.path}: ${r.note}`);
    } catch (err) {
      c.completed++;
      c.notes.push(
        `${job.path}: ERROR ${err instanceof Error ? err.message : String(err)}`.slice(0, 400),
      );
    }
  }

  await Promise.all(
    [...queues.values()].flatMap((jobs) =>
      Array.from({ length: PER_PROVIDER }, async () => {
        for (let job = jobs.shift(); job; job = jobs.shift()) await runJob(job);
      }),
    ),
  );
  report.seconds = Math.round((performance.now() - started) / 1000);
  return report;
}

/** Passes the bar needs from `completed` trials. */
export function needed(cell: Cell): number {
  return Math.ceil(cell.bar.min * cell.completed - 1e-9);
}

export function formatReport(report: Report): string {
  const { settings, ledger } = report;
  const models = settings.models.map((m) => m.id);
  const lines: string[] = [];
  lines.push("", "Behavior evals");
  lines.push(
    `reps ${settings.reps} × paths ${PATHS.join("+")}; spend $${ledger.spent.toFixed(3)} of $${ledger.cap.toFixed(2)} cap; ${report.seconds}s`,
  );
  for (const s of settings.skipped) lines.push(`skipped ${s.id}: ${s.reason}`);
  for (const [m, from] of report.switchFrom) lines.push(`switch: ${from} → ${m}`);
  for (const m of ledger.unpriced)
    lines.push(`WARNING: ${m} has no catalog price; its spend reads as $0`);
  for (const [model, usd] of ledger.byModel) lines.push(`  ${model}: $${usd.toFixed(3)}`);
  lines.push("");
  const tasks = [...TASKS.map((t) => t.id), "text_calls"];
  const width = Math.max(...tasks.map((t) => t.length)) + 2;
  lines.push(`${"task".padEnd(width)}${models.map((m) => m.padEnd(16)).join("")}`);
  for (const t of tasks) {
    const row = models.map((m) => {
      const c = report.cells.get(cellKey(t, m));
      if (!c) return "".padEnd(16);
      if (c.unavailable) return "n/a".padEnd(16);
      if (c.completed === 0) return (c.capped ? "cap" : "-").padEnd(16);
      const mark =
        c.passes < needed(c)
          ? " FAIL"
          : c.bar.expectedLow
            ? " low"
            : c.bar.source === "provisional"
              ? " prov"
              : "";
      const cap = c.capped ? `+${c.capped}c` : "";
      return `${c.passes}/${c.completed}${cap}${mark}`.padEnd(16);
    });
    lines.push(`${t.padEnd(width)}${row.join("")}`);
  }
  lines.push(
    "",
    "FAIL below bar · low expected-low (bar kept) · prov provisional bar · +Nc trials cut by the cap",
  );
  const misses = [...report.cells.values()].filter((c) => c.notes.length > 0);
  if (misses.length > 0) lines.push("", "Misses:");
  for (const c of misses) {
    for (const n of c.notes.slice(0, 3)) lines.push(`  ${c.task} × ${c.model}: ${n}`);
  }
  return lines.join("\n");
}
