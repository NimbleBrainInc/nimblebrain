/**
 * Each Grit plugin in `biome-plugins/` against code it must flag and code it
 * must pass. A plugin whose pattern stops matching (a Biome upgrade renames a
 * syntax node) still compiles and reports nothing, so the rule it enforces
 * would go quiet with every check green; this is what fails instead.
 *
 * Each case runs one plugin alone over its snippet, in a temp directory with
 * its own `biome.json`. A line ending in `// flagged` must get a diagnostic;
 * every other line must not.
 *
 * Every case starts Biome as its own process, so the file sits with the
 * integration tests, and each case is given `SPAWN_TIMEOUT_MS` rather than the
 * runner's 5 s default: a cold Biome on a loaded runner can take longer to
 * start and compile a plugin than the assertion itself takes to run.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const PLUGINS = join(ROOT, "biome-plugins");
const BIOME = join(ROOT, "node_modules", ".bin", "biome");
const SPAWN_TIMEOUT_MS = 30_000;

const CASES: Record<string, string> = {
  "acp-test-nested-wait.grit": `
declare const expect: (v: unknown) => any;
declare const p: Promise<unknown>;
await expect(p).rejects.toThrow(); // flagged
await expect(p).resolves.toBe(1); // flagged
expect(await p.catch((e) => e)).toBeDefined();
expect({ rejects: 1 }).toBeDefined();
export {};
`,
  "containment-tag.grit": `
const a = "<app-state>"; // flagged
const b = \`</skill-instructions>\`; // flagged
const c = /<\\/run-input>/; // flagged
const d = "<app-states-list>";
const e = "<div>";
function wrapContained(): string { return "<app-state>"; }
export { a, b, c, d, e, wrapContained };
`,
  "control-byte.grit": `
const a = "x\u0001y"; // flagged
const b = \`\u007f\`; // flagged
const c = "x\\u0001y";
const d = "a\tb";
export { a, b, c, d };
`,
  "double-cast.grit": `
const a = 1 as unknown as string; // flagged
const b = (1 as unknown) as string; // flagged
const c = 1 as unknown;
const d = "x" as string;
export { a, b, c, d };
`,
  "never-cast.grit": `
const a = 1 as never; // flagged
const b = [1] as never[]; // flagged
const c = ({ n: 1 }) as never; // flagged
const d = "x" as string;
const e: never[] = [];
function f(x: never): never { return x; }
export { a, b, c, d, e, f };
`,
  "inline-type-import.grit": `
import type { Hono } from "hono";
export type A = import("hono").Hono; // flagged
export function f(x: import("hono").Context): void { void x; } // flagged
export type B = Hono;
export const g = () => import("hono");
`,
  "router-use.grit": `
import { Hono } from "hono";
const router = new Hono();
router.use("*", async (_c, next) => next()); // flagged
router.get("/a", (c) => c.text("a")).use(async (_c, next) => next()); // flagged
router.get("/b", (c) => c.text("b"));
const use = (x: unknown) => x;
use(router);
`,
  "gray-matter-door.grit": `
import matter from "gray-matter"; // flagged
import * as gm from "gray-matter"; // flagged
import { stringify } from "gray-matter"; // flagged
const r = require("gray-matter"); // flagged
const d = import("gray-matter"); // flagged
import { parse } from "yaml";
export { matter, gm, stringify, r, d, parse };
`,
  "no-agent-process.grit": `
export const a = Bun.spawn(["goose", "acp"]); // flagged
export const b = Bun.spawnSync(["true"]); // flagged
export const c = Bun.which("goose");
`,
};

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Lines of `source` that `plugin`, run alone, reports. */
function flaggedLines(plugin: string, source: string): number[] {
  const dir = mkdtempSync(join(tmpdir(), "nb-biome-plugin-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "biome.json"),
    JSON.stringify({
      linter: { rules: { recommended: false } },
      plugins: [join(PLUGINS, plugin)],
    }),
  );
  writeFileSync(join(dir, "case.ts"), source);
  const run = Bun.spawnSync([BIOME, "lint", "--reporter=json", "case.ts"], { cwd: dir });
  const report = JSON.parse(run.stdout.toString()) as {
    diagnostics: { category: string; location: { start: { line: number } } }[];
  };
  const errors = report.diagnostics.filter((d) => d.category !== "plugin");
  expect(errors).toEqual([]);
  return report.diagnostics.map((d) => d.location.start.line).sort((x, y) => x - y);
}

describe("biome-plugins", () => {
  test("every plugin has a case", () => {
    const plugins = readdirSync(PLUGINS).filter((f) => f.endsWith(".grit"));
    expect(Object.keys(CASES).sort()).toEqual(plugins.sort());
  });

  for (const [plugin, source] of Object.entries(CASES)) {
    test(
      `${plugin} flags exactly the marked lines`,
      () => {
        const expected = source
          .split("\n")
          .flatMap((line, i) => (line.endsWith("// flagged") ? [i + 1] : []));
        expect(expected.length).toBeGreaterThan(0);
        expect(flaggedLines(plugin, source)).toEqual(expected);
      },
      SPAWN_TIMEOUT_MS,
    );
  }
});

/**
 * The repo's own `biome.json` over one file at `path`, in a temp tree laid out
 * like the repo, so path-scoped overrides apply as they do here. Returns the
 * rule categories reported.
 */
function repoLintCategories(path: string, source: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), "nb-biome-config-"));
  dirs.push(dir);
  const config = readFileSync(join(ROOT, "biome.json"), "utf8").replaceAll(
    '"./biome-plugins/',
    `"${PLUGINS}/`,
  );
  writeFileSync(join(dir, "biome.json"), config);
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), source);
  const run = Bun.spawnSync([BIOME, "lint", "--reporter=json", path], { cwd: dir });
  const report = JSON.parse(run.stdout.toString()) as { diagnostics: { category: string }[] };
  return report.diagnostics.map((d) => d.category);
}

describe("biome.json import bans", () => {
  const childProcess = 'import { spawn } from "node:child_process";\n\nexport const s = spawn;\n';

  test(
    "src/execution/ may not import child_process",
    () => {
      expect(repoLintCategories("src/execution/probe.ts", childProcess)).toContain(
        "lint/style/noRestrictedImports",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  // Each src/ override restates its own pattern list, so the ban is checked in every one.
  const agentImports = {
    static:
      'import { createAgent } from "nimblebrain-agent/src/acp/agent.ts";\n\nexport const a = createAgent;\n',
    bare: 'import * as agent from "nimblebrain-agent";\n\nexport const a = agent;\n',
    dynamic: 'export const a = () => import("nimblebrain-agent");\n',
  };
  const srcPaths = [
    "src/probe.ts",
    "src/runtime/probe.ts",
    "src/config/probe.ts",
    "src/run/probe.ts",
    "src/execution/acp/probe.ts",
  ];
  for (const path of srcPaths) {
    for (const [kind, source] of Object.entries(agentImports)) {
      test(
        `${path} may not import nimblebrain-agent (${kind})`,
        () => {
          expect(repoLintCategories(path, source)).toContain("lint/style/noRestrictedImports");
        },
        SPAWN_TIMEOUT_MS,
      );
    }
  }

  // src/run/ is the kernel's shared vocabulary: it imports only the leaf modules its allowlist names.
  test(
    "src/run/ may not import a layer above it",
    () => {
      for (const from of [
        "../tools/types.ts",
        "../runtime/runtime.ts",
        "../connectors/runtime/types.ts",
      ]) {
        const source = `import type { X } from "${from}";\n\nexport type A = X;\n`;
        expect(repoLintCategories("src/run/probe.ts", source)).toContain(
          "lint/style/noRestrictedImports",
        );
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  test(
    "src/run/ may import its allowlist",
    () => {
      const source = [
        'import type { Message } from "../conversation/message.ts";',
        'import { MAX_TOOL_RESULT_CHARS } from "../limits.ts";',
        'import type { TokenUsage } from "../usage/types.ts";',
        'import { toolName } from "../util/tool-name.ts";',
        "",
        "export type A = Message | TokenUsage | typeof MAX_TOOL_RESULT_CHARS | typeof toolName;",
        "",
      ].join("\n");
      expect(repoLintCategories("src/run/probe.ts", source)).not.toContain(
        "lint/style/noRestrictedImports",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  test(
    "test/ may import nimblebrain-agent",
    () => {
      expect(repoLintCategories("test/helpers/acp/probe.ts", agentImports.static)).not.toContain(
        "lint/style/noRestrictedImports",
      );
    },
    SPAWN_TIMEOUT_MS,
  );
});
