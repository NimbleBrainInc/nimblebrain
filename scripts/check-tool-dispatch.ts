#!/usr/bin/env bun
/**
 * Lint: a tool call is dispatched only where the access decision is asked.
 *
 * Whether a person may call a tool is decided in one place
 * (`Runtime.toolCallDenial`, ADR-0092), and a door asks it before it hands the
 * call to a source. A new call to `source.execute(...)` somewhere else runs
 * the tool for whoever reached that code, and nothing fails: the call works,
 * for everyone. This lint makes the set of places that hand a call to a source
 * a list someone reads.
 *
 * What it counts: every call written `<something>.execute(...)` or
 * `<something>.startToolAsTask(...)` under `src/`. Matching is syntactic, so
 * it also counts the few calls of that shape that are not a tool call (a run
 * on an agent runtime); those are listed with that as their reason.
 *
 * Each file that makes such a call is in `DISPATCHERS` with how many it makes
 * and why each is allowed:
 *
 *   - `door`: a person's or an agent's call arrives here, and the file asks
 *     the access decision before the call below it.
 *   - `through a door`: the call goes to a router or registry that asks.
 *   - `host`: the host's own call (a lifecycle handler, a hook's register
 *     tool, an account lookup). No person is calling, so there is no one to
 *     ask about; a host-only tool is refused to every person at the doors.
 *   - `source`: a source's own internals, below every door.
 *   - `not a tool call`: the same spelling, another thing.
 *
 * A file missing from the table, or one whose count moved, fails. Adding a
 * dispatch to a door means asking the decision before it and then raising the
 * count; adding one anywhere else means deciding which of the kinds above it
 * is, in review.
 *
 * Scope: `src/**\/*.ts`. Tests call sources directly on purpose.
 */

import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { Glob } from "bun";
import * as ts from "typescript";

const ROOT = join(import.meta.dirname ?? __dirname, "..");

/** The method names a tool call is handed to a source, router or registry with. */
const DISPATCH_METHODS: ReadonlySet<string> = new Set(["execute", "startToolAsTask"]);

type DispatchKind = "door" | "through a door" | "host" | "source" | "not a tool call";

interface Dispatcher {
  /** How many dispatch-shaped calls the file makes. */
  calls: number;
  kind: DispatchKind;
  why: string;
}

/** Every file under `src/` that makes a dispatch-shaped call. */
export const DISPATCHERS: Readonly<Record<string, Dispatcher>> = {
  "src/api/handlers.ts": {
    calls: 3,
    kind: "door",
    why: "the REST tool-call doors: the workspace registry asks for a workspace tool, the no-workspace door asks `kernelToolCallDenial`, and an identity source is the caller's own",
  },
  "src/api/mcp-server.ts": {
    calls: 3,
    kind: "door",
    why: "the /mcp door: `connectorGateDenial` asks before a workspace tool runs inline or as a task; an identity source is the caller's own",
  },
  "src/runtime/identity-tool-router.ts": {
    calls: 1,
    kind: "door",
    why: "the run's router: asks `toolCallDenial` for a workspace tool before the source",
  },
  "src/tools/registry.ts": {
    calls: 2,
    kind: "door",
    why: "the workspace registry: asks its gate (`Runtime.workspaceToolGate`) before the source; a shared source's wrapper passes the call on",
  },
  "src/execution/tool-projection.ts": {
    calls: 1,
    kind: "through a door",
    why: "the agent's call, handed to the run's router",
  },
  "src/orchestrator/unattended-dispatch.ts": {
    calls: 1,
    kind: "through a door",
    why: "an unattended call, handed to a router built for its owner",
  },
  "src/connectors/runtime/account-lookups.ts": {
    calls: 1,
    kind: "host",
    why: "the account lookup a catalog entry declares, made by the host",
  },
  "src/hooks/provisioning.ts": {
    calls: 1,
    kind: "host",
    why: "a hook's register tool, called by the host when it provisions the hook",
  },
  "src/lifecycle/notify.ts": {
    calls: 2,
    kind: "host",
    why: "a connector's lifecycle handlers, called by the host on install and removal",
  },
  "src/tools/connector-surface.ts": {
    calls: 2,
    kind: "host",
    why: "the port the host's own calls above go through",
  },
  "src/tools/mcp-source.ts": {
    calls: 1,
    kind: "source",
    why: "a source starting its own call as a task",
  },
  "src/runtime/aux-run.ts": {
    calls: 1,
    kind: "not a tool call",
    why: "an internal run on an agent runtime",
  },
  "src/runtime/run-worker.ts": {
    calls: 1,
    kind: "not a tool call",
    why: "a task's run, through the run-start door",
  },
  "src/runtime/runtime.ts": {
    calls: 1,
    kind: "not a tool call",
    why: "a run on an agent runtime",
  },
};

export interface DispatchSite {
  line: number;
  column: number;
  snippet: string;
}

/** Every `<x>.execute(...)` and `<x>.startToolAsTask(...)` call in `text`. */
export function findDispatches(file: string, text: string): DispatchSite[] {
  // A cheap skip for a file that never spells a method name. The name alone,
  // since a call may put `?.`, a space or a comment before its parenthesis.
  if (![...DISPATCH_METHODS].some((m) => text.includes(m))) return [];
  const sourceFile = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const lines = text.split("\n");
  const sites: DispatchSite[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      DISPATCH_METHODS.has(node.expression.name.text)
    ) {
      const at = sourceFile.getLineAndCharacterOfPosition(
        node.expression.name.getStart(sourceFile),
      );
      sites.push({
        line: at.line + 1,
        column: at.character + 1,
        snippet: (lines[at.line] ?? "").trim(),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return sites;
}

export interface DispatchViolation {
  file: string;
  /** What the table says the file makes; 0 for a file it does not list. */
  expected: number;
  sites: DispatchSite[];
}

/**
 * Files under `<root>/src` whose dispatch-shaped calls differ from `table`:
 * an unlisted file that makes one, and a listed file whose count moved.
 */
export async function scan(
  root: string,
  table: Readonly<Record<string, Pick<Dispatcher, "calls">>> = DISPATCHERS,
): Promise<{ scanned: number; violations: DispatchViolation[] }> {
  const srcRoot = join(root, "src");
  const found = new Map<string, DispatchSite[]>();
  let scanned = 0;
  for await (const rel of new Glob("**/*.ts").scan({ cwd: srcRoot })) {
    const abs = join(srcRoot, rel);
    if (abs.includes("/node_modules/") || abs.includes("/dist/") || abs.endsWith(".d.ts")) continue;
    if (abs.includes(`${sep}ui${sep}`)) continue;
    scanned++;
    const file = relative(root, abs).split(sep).join("/");
    const sites = findDispatches(file, readFileSync(abs, "utf-8"));
    if (sites.length > 0) found.set(file, sites);
  }
  const violations: DispatchViolation[] = [];
  for (const file of new Set([...found.keys(), ...Object.keys(table)])) {
    const sites = found.get(file) ?? [];
    const expected = table[file]?.calls ?? 0;
    if (sites.length !== expected) violations.push({ file, expected, sites });
  }
  violations.sort((a, b) => a.file.localeCompare(b.file));
  return { scanned, violations };
}

async function main(): Promise<void> {
  const { scanned, violations } = await scan(ROOT);
  if (violations.length > 0) {
    console.error(
      `✗ ${violations.length} file(s) dispatch a tool call outside the listed places:\n`,
    );
    for (const v of violations) {
      console.error(`  ${v.file}: ${v.sites.length} call(s), ${v.expected} listed`);
      for (const site of v.sites) {
        console.error(`    ${v.file}:${site.line}:${site.column}  ${site.snippet}`);
      }
      console.error("");
    }
    console.error("Whether a person may call a tool is asked before the call reaches a source");
    console.error("(`Runtime.toolCallDenial`). Send a person's call through a door that asks, or");
    console.error("ask before the new call, then list it in DISPATCHERS in");
    console.error("scripts/check-tool-dispatch.ts with what kind of call it is.");
    process.exit(1);
  }
  console.log(
    `✓ ${Object.keys(DISPATCHERS).length} files hand a call to a tool source, each listed, across ${scanned} src/ files`,
  );
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
