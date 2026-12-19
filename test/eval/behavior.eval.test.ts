/**
 * Eval: behavior on the runtime's own prompt and tool surface.
 *
 * Fixed tasks (exact-argument calls, app choice, "remember", files, skills,
 * parallel calls, old chats, model switching, app focus) run on every selected
 * model, on both the call-tool and the promote path, and each task × model
 * cell is held to its bar in `behavior/bars.ts`. See `README.md` in this
 * folder for how to run it, what it costs, and when.
 *
 * A model whose key is absent is skipped. With no key at all, nothing runs and
 * nothing fails.
 */

import { describe, expect, test } from "bun:test";
import { readSettings } from "./behavior/models.ts";
import { cellKey, formatReport, needed, type Report, runSuite } from "./behavior/suite.ts";
import { TASKS } from "./behavior/tasks.ts";

const settings = readSettings();
let report: Report | undefined;

describe("behavior evals", () => {
  test(
    "run the suite",
    async () => {
      report = await runSuite(settings);
      console.log(formatReport(report));
    },
    3 * 60 * 60 * 1000,
  );

  for (const s of settings.skipped) test.skip(`${s.id}: ${s.reason}`, () => {});

  for (const model of settings.models) {
    for (const task of [...TASKS.map((t) => t.id), "text_calls"]) {
      test(`${task} × ${model.id}`, () => {
        const cell = report?.cells.get(cellKey(task, model.id));
        if (!cell || cell.unavailable || cell.completed === 0) return;
        const need = needed(cell);
        const detail = [
          `${task} × ${model.id}: ${cell.passes}/${cell.completed} passed, bar ${need}/${cell.completed} (${cell.bar.min})`,
          ...cell.notes.slice(0, 4),
        ].join("\n  ");
        expect(cell.passes, detail).toBeGreaterThanOrEqual(need);
      });
    }
  }
});
