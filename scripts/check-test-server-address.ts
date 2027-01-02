#!/usr/bin/env bun
/**
 * Lint: a test server called at `127.0.0.1` is bound to `127.0.0.1`.
 *
 * `Bun.serve({ port: 0 })` listens on every address, and the port it is given is
 * free only for that. Another process may hold `127.0.0.1` on the same port,
 * and the system sends a call there to it, as the closer match. The test then
 * reads another program's answer, usually a 404, now and then and only under
 * load. Bound to the address it is called at, the port is the test's alone.
 *
 * What this script flags: `Bun.serve({ port: 0, ... })` with no `hostname`, in a
 * file that builds a `127.0.0.1:${port}` address. A `127.0.0.1` with a fixed port
 * (a closed one, for a refusal) is no call to the file's server.
 *
 * A server called at `localhost` is out of scope: it resolves to `::1` first,
 * which few programs hold, and a server bound to `127.0.0.1` would not answer
 * there.
 *
 * Scope: `test/` and `packages/*\/test/`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import * as ts from "typescript";

const ROOT = join(import.meta.dirname ?? __dirname, "..");
const SCOPE = ["test/**/*.{ts,tsx}", "packages/*/test/**/*.{ts,tsx}"];

/** The options of `Bun.serve({ ... })`, when `node` is that call. */
function serveOptions(node: ts.Node): ts.ObjectLiteralExpression | null {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return null;
  const { expression, name } = node.expression;
  if (!ts.isIdentifier(expression) || expression.text !== "Bun" || name.text !== "serve") {
    return null;
  }
  const options = node.arguments[0];
  return options && ts.isObjectLiteralExpression(options) ? options : null;
}

function option(options: ts.ObjectLiteralExpression, name: string): ts.Node | undefined {
  return options.properties.find((p) => p.name && ts.isIdentifier(p.name) && p.name.text === name);
}

function takesAnyPort(options: ts.ObjectLiteralExpression): boolean {
  const port = option(options, "port");
  return !!port && ts.isPropertyAssignment(port) && port.initializer.getText() === "0";
}

/** Whether `node` is a template that puts a value right after `127.0.0.1:`. */
function callsLoopbackPort(node: ts.Node): boolean {
  return (
    ts.isTemplateExpression(node) &&
    [node.head, ...node.templateSpans.slice(0, -1).map((s) => s.literal)].some((part) =>
      part.text.endsWith("127.0.0.1:"),
    )
  );
}

/** The `Bun.serve` calls in `source` another process could answer for. */
export function unboundServers(source: ts.SourceFile): ts.Node[] {
  const unbound: ts.Node[] = [];
  let called = false;
  const visit = (node: ts.Node): void => {
    const options = serveOptions(node);
    if (options && takesAnyPort(options) && !option(options, "hostname")) unbound.push(node);
    called ||= callsLoopbackPort(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return called ? unbound : [];
}

function main(): void {
  const found: string[] = [];
  const files = SCOPE.flatMap((glob) => [...new Glob(glob).scanSync({ cwd: ROOT })]).filter(
    (file) => !file.includes("node_modules"),
  );
  // A scope that matches nothing would pass for ever.
  if (files.length === 0) throw new Error(`No test files match ${SCOPE.join(" or ")}`);
  for (const file of files) {
    const text = readFileSync(join(ROOT, file), "utf-8");
    if (!text.includes("Bun.serve")) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    for (const node of unboundServers(source)) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      found.push(`${file}:${line + 1}`);
    }
  }
  if (found.length === 0) {
    console.log(`✓ Every test server called at 127.0.0.1 is bound to it (${files.length} files)`);
    return;
  }
  console.error("✗ These test servers listen on every address and are called at 127.0.0.1:\n");
  for (const at of found.sort()) console.error(`  ${at}`);
  console.error(
    '\nAdd `hostname: "127.0.0.1"` beside `port: 0`. Without it, another process holding\n' +
      "127.0.0.1 on the same port answers instead, and the test fails now and then.",
  );
  process.exit(1);
}

if (import.meta.main) main();
