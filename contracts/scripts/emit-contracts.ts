#!/usr/bin/env bun
/**
 * Emit every contract document from its authoring source.
 *
 *   bun --no-env-file contracts/scripts/emit-contracts.ts           # write
 *   bun --no-env-file contracts/scripts/emit-contracts.ts --check   # verify
 *
 * Each document is a published contract and is committed under the repo's
 * `schemas/` tree, at the path its `$id` names on `schemas.nimblebrain.ai`
 * (`schemas/contracts/<short-name>/v<major>/contract.json`). Each is authored in
 * `contracts/<short-name>/source/`, whose `index.ts` exports a `ContractSource`:
 * the identity, version, cardinality, each tool's visibility, unattended
 * marking, consent marking, annotations and loads marking, the errors, the tools' TypeBox schemas by visibility, and
 * the named schemas tools share.
 *
 * Each tool's input and output schema sits in `$defs` under `<tool>_input` and
 * `<tool>_output` (a JSON round trip, which drops TypeBox's symbol-keyed
 * metadata), and the tool's entry points at it with a `$ref`. A schema several
 * tools share sits in `$defs` under its own name, and a tool's schema refers to
 * it as `#/$defs/<name>`: the same pointer resolves in the document and in a
 * tool schema listed with those `$defs` bundled beside it. A shared schema
 * refers to nothing.
 *
 * The emitter refuses a source whose schemas and declared tools disagree, an
 * `unattended` marking on a private tool (no run reaches one) or a public tool
 * without one, a private input that is not closed, a `consent` on a private
 * tool or on one an unattended run may call, a consent with no `scope`, a consent whose
 * pointers name no `subject` string in the tool's output or no `statedTools` array in its
 * input, annotations on a private tool, a `loads` on a private tool or one whose pointer names no
 * `files://` URI in the tool's input, a public tool
 * that does not state its annotations (`readOnlyHint`, and `destructiveHint` when it writes),
 * a `$ref` in a public tool's schema (public schemas are whole, for every MCP
 * client), a `$ref` that names no shared schema, and a nested `$defs` in any
 * tool's schema.
 *
 * Beside each document it writes `types.d.ts`: a TypeScript type for each `$defs` entry and a
 * `Tools` map, written from the document (`emit-types.ts`), which each plugin imports so its
 * handlers take the types the contract states.
 *
 * `--check` writes nothing. It exits 1 when a committed document is missing or
 * differs from what would be emitted, and prints the first differing line.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { SOURCE as CONVERSATIONS } from "../conversations/source/index.ts";
import { SOURCE as DATASETS } from "../datasets/source/index.ts";
import { SOURCE as FILES } from "../files/source/index.ts";
import { SOURCE as TASKS } from "../tasks/source/index.ts";
import type {
  ConsentMarking,
  ContractSource,
  ContractToolEntry,
  ToolAnnotations,
  Visibility,
} from "./contract-source.ts";
import { emitTypes } from "./emit-types.ts";

/** Every contract this repository publishes. */
export const SOURCES: readonly ContractSource[] = [CONVERSATIONS, TASKS, FILES, DATASETS];

const REPO = resolve(import.meta.dir, "../..");
const PUBLISHED_ORIGIN = "https://schemas.nimblebrain.ai/";
const DRAFT = "https://json-schema.org/draft/2020-12/schema";

/** The `$defs` key of a tool's input or output schema. */
export const defKey = (tool: string, kind: "input" | "output") => `${tool}_${kind}`;

/** The repo path of a document: `schemas/` mirrors what the published origin serves. */
export function pathOf($id: string): string {
  if (!$id.startsWith(PUBLISHED_ORIGIN)) {
    throw new Error(`$id ${$id} is not under ${PUBLISHED_ORIGIN}`);
  }
  return join(REPO, "schemas", $id.slice(PUBLISHED_ORIGIN.length));
}

/** Every `$ref` value in a JSON value, in document order. */
export function refsOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(refsOf);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([k, v]) =>
    k === "$ref" && typeof v === "string" ? [v] : refsOf(v),
  );
}

/** Whether a JSON value holds `key` as an object key at any depth. */
export function holdsKey(value: unknown, key: string): boolean {
  if (Array.isArray(value)) return value.some((v) => holdsKey(v, key));
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([k, v]) => k === key || holdsKey(v, key));
}

/** The shared schema a `$ref` names, or undefined when it names none. */
function sharedName(ref: string, shared: Record<string, unknown>): string | undefined {
  const name = ref.startsWith("#/$defs/") ? ref.slice("#/$defs/".length) : undefined;
  return name !== undefined && Object.hasOwn(shared, name) ? name : undefined;
}

/** Throw when one tool's entry breaks a rule of the document. */
function checkTool(source: ContractSource, tool: string, entry: ContractToolEntry): void {
  const { meta, schemas } = source;
  const { visibility, unattended, consent, annotations, loads } = entry;
  const pair = schemas[visibility][tool];
  if (!pair) {
    throw new Error(
      `${meta.contract}: the contract names ${visibility} tool "${tool}", which has no ${visibility} source`,
    );
  }
  if (visibility === "private" && unattended !== undefined) {
    throw new Error(
      `${meta.contract}: private tool "${tool}" carries an unattended marking; no run reaches a private tool`,
    );
  }
  if (visibility === "public" && unattended !== "allowed" && unattended !== "refused") {
    throw new Error(`${meta.contract}: public tool "${tool}" states no unattended marking`);
  }
  if (visibility === "private") checkClosed(meta.contract, `${tool}'s input`, pair.input);
  if (consent && (visibility !== "public" || unattended !== "refused")) {
    throw new Error(
      `${meta.contract}: "${tool}" carries a consent marking, which only a public tool refused to unattended runs may`,
    );
  }
  if (consent) checkConsent(meta.contract, tool, consent, pair);
  if (annotations && visibility !== "public") {
    throw new Error(`${meta.contract}: private tool "${tool}" carries annotations`);
  }
  if (visibility === "public") checkAnnotations(meta.contract, tool, annotations);
  if (loads) checkLoads(meta.contract, tool, entry, pair.input);
  for (const kind of ["input", "output"] as const) {
    checkToolSchema(source, `${tool}'s ${kind}`, visibility, pair[kind]);
  }
}

/**
 * Throw unless every object a private input defines is closed (`additionalProperties: false`),
 * so a field the contract does not define is refused, never ignored (host-context §9). A shared
 * schema the input names by `$ref` is checked where it is defined, not here: one the contract
 * defines open on purpose (a writer's own data, such as a stored event) stays open.
 */
function checkClosed(contract: string, what: string, schema: unknown): void {
  const visit = (node: unknown, at: string): void => {
    if (Array.isArray(node)) {
      for (const [i, n] of node.entries()) visit(n, `${at}/${i}`);
      return;
    }
    if (!isMap(node)) return;
    if (isOpenObject(node)) {
      throw new Error(`${contract}: private ${what} is not closed at ${at || "/"}`);
    }
    for (const [path, child] of subschemas(node, at)) visit(child, path);
  };
  visit(JSON.parse(JSON.stringify(schema)), "");
}

function isMap(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Whether a schema node is an object schema that admits fields it does not define. A node
 * that defines `properties` is an object schema whether or not it states `type`.
 */
function isOpenObject(node: Record<string, unknown>): boolean {
  const isObject = node.type === "object" || (node.type === undefined && isMap(node.properties));
  return isObject && node.additionalProperties !== false;
}

/**
 * The values under a schema node to visit, with their paths. `properties` maps names to
 * schemas: each value is a schema, the map itself is not, so a field named like a keyword is
 * never read as one.
 */
function subschemas(node: Record<string, unknown>, at: string): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  for (const [k, v] of Object.entries(node)) {
    if (k === "properties" && isMap(v)) {
      for (const [name, prop] of Object.entries(v)) out.push([`${at}/properties/${name}`, prop]);
    } else {
      out.push([`${at}/${k}`, v]);
    }
  }
  return out;
}

/**
 * The property schema a JSON Pointer names, walking `properties` from `schema`, and an array's
 * `items` at a `*` segment; undefined when it names none.
 */
function schemaAt(schema: unknown, pointer: string): Record<string, unknown> | undefined {
  if (!pointer.startsWith("/")) return undefined;
  let at = schema as Record<string, unknown> | undefined;
  for (const raw of pointer.slice(1).split("/")) {
    if (raw === "*" && at?.type === "array") {
      at = at.items as Record<string, unknown> | undefined;
      continue;
    }
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    const props = at?.properties as Record<string, unknown> | undefined;
    at = props && Object.hasOwn(props, key) ? (props[key] as Record<string, unknown>) : undefined;
    if (!at) return undefined;
  }
  return at;
}

/**
 * Throw unless a consent marking names a scope and its pointers name what the host reads:
 * `subject` a string in the tool's output, `statedTools` an array in its input.
 */
function checkConsent(
  contract: string,
  tool: string,
  consent: ConsentMarking,
  pair: { input: unknown; output: unknown },
): void {
  const input = JSON.parse(JSON.stringify(pair.input));
  const output = JSON.parse(JSON.stringify(pair.output));
  if (typeof consent.scope !== "string" || consent.scope.length === 0) {
    throw new Error(`${contract}: "${tool}"'s consent names no scope`);
  }
  const want: Array<["subject" | "statedTools", unknown, string]> = [
    ["subject", output, "string"],
    ["statedTools", input, "array"],
  ];
  for (const [key, schema, type] of want) {
    const at = schemaAt(schema, consent[key]);
    if (at?.type !== type) {
      throw new Error(
        `${contract}: "${tool}"'s consent.${key} (${consent[key]}) names no ${type} in its ${schema === input ? "input" : "output"}`,
      );
    }
  }
}

/**
 * Throw unless a `loads` marking sits on a public tool and every pointer of it names a `files://` URI in the tool's input: a string whose
 * pattern admits nothing else, so the host never brings in what is not a file.
 */
function checkLoads(
  contract: string,
  tool: string,
  { visibility, loads = [] }: ContractToolEntry,
  input: unknown,
): void {
  if (visibility !== "public") {
    throw new Error(`${contract}: private tool "${tool}" carries a loads marking`);
  }
  if (loads.length === 0) throw new Error(`${contract}: "${tool}"'s loads names nothing`);
  const schema: unknown = JSON.parse(JSON.stringify(input));
  for (const pointer of loads) {
    const at = schemaAt(schema, pointer);
    if (at?.type !== "string" || !String(at.pattern).startsWith("^files://")) {
      throw new Error(`${contract}: "${tool}"'s loads (${pointer}) names no files:// URI`);
    }
  }
}

/**
 * Throw unless a public tool states its annotations: `readOnlyHint` always, and
 * `destructiveHint` beside `readOnlyHint: false`. A client decides whether to ask a person
 * before a call from these, so they are stated in the document, never derived from another
 * marking or left to MCP's defaults.
 */
function checkAnnotations(contract: string, tool: string, annotations?: ToolAnnotations): void {
  if (!annotations) throw new Error(`${contract}: public tool "${tool}" states no annotations`);
  if (typeof annotations.readOnlyHint !== "boolean") {
    throw new Error(`${contract}: public tool "${tool}" states no readOnlyHint`);
  }
  if (!annotations.readOnlyHint && typeof annotations.destructiveHint !== "boolean") {
    throw new Error(`${contract}: public tool "${tool}" writes but states no destructiveHint`);
  }
}

/** Throw when a tool's schema nests `$defs`, or holds a `$ref` it may not. */
function checkToolSchema(
  { meta, shared = {} }: ContractSource,
  what: string,
  visibility: Visibility,
  schema: unknown,
): void {
  const json: unknown = JSON.parse(JSON.stringify(schema));
  if (holdsKey(json, "$defs")) {
    throw new Error(`${meta.contract}: ${what} nests $defs; share a schema instead`);
  }
  const refs = refsOf(json);
  if (visibility === "public" && refs.length > 0) {
    throw new Error(`${meta.contract}: public ${what} holds a $ref`);
  }
  for (const ref of refs) {
    if (!sharedName(ref, shared)) {
      throw new Error(`${meta.contract}: ${what} refers to ${ref}, no shared schema`);
    }
  }
}

/** Throw when a source's schemas and its declared tools disagree. */
function checkSource(source: ContractSource): void {
  const { meta, schemas, shared = {} } = source;
  for (const [tool, entry] of Object.entries(meta.tools)) checkTool(source, tool, entry);
  for (const [visibility, tools] of Object.entries(schemas) as [Visibility, object][]) {
    for (const tool of Object.keys(tools)) {
      if (meta.tools[tool]?.visibility !== visibility) {
        throw new Error(
          `${meta.contract}: the ${visibility} source has "${tool}", which the contract does not mark ${visibility}`,
        );
      }
    }
  }
  for (const [name, schema] of Object.entries(shared)) {
    if (refsOf(JSON.parse(JSON.stringify(schema))).length > 0) {
      throw new Error(`${meta.contract}: shared schema "${name}" refers to another schema`);
    }
  }
}

/** A tool's markings as its document entry states them, each only when it is declared. */
function markingsOf(declared: ContractToolEntry): Record<string, unknown> {
  const { visibility, unattended, consent, annotations, loads } = declared;
  const entry: Record<string, unknown> = { visibility };
  if (unattended) entry.unattended = unattended;
  if (consent) entry.consent = { ...consent };
  if (annotations) entry.annotations = annotations;
  if (loads) entry.loads = [...loads];
  return entry;
}

/** One contract document, as committed text. */
export function emit(source: ContractSource): string {
  checkSource(source);
  const { meta, schemas, shared = {} } = source;
  const tools: Record<string, unknown> = {};
  const defs: Record<string, unknown> = {};
  for (const [tool, declared] of Object.entries(meta.tools)) {
    const pair = schemas[declared.visibility][tool];
    if (!pair) throw new Error(`${meta.contract}: no schemas for "${tool}"`);
    const entry = markingsOf(declared);
    for (const kind of ["input", "output"] as const) {
      const key = defKey(tool, kind);
      entry[kind] = { $ref: `#/$defs/${key}` };
      defs[key] = JSON.parse(JSON.stringify(pair[kind]));
    }
    tools[tool] = entry;
  }
  for (const [name, schema] of Object.entries(shared)) {
    if (Object.hasOwn(defs, name)) {
      throw new Error(`${meta.contract}: shared schema "${name}" collides with a tool's $defs key`);
    }
    defs[name] = JSON.parse(JSON.stringify(schema));
  }
  const doc = {
    $schema: DRAFT,
    $id: meta.$id,
    title: meta.title,
    description: meta.description,
    contract: meta.contract,
    version: meta.version,
    cardinality: meta.cardinality,
    tools,
    errors: meta.errors,
    $defs: defs,
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** The first line where two texts differ, for a one-line drift summary. */
function firstDifference(committed: string, emitted: string): string {
  const a = committed.split("\n");
  const b = emitted.split("\n");
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      return `line ${i + 1}: committed ${JSON.stringify(a[i] ?? "<eof>")}, emitted ${JSON.stringify(b[i] ?? "<eof>")}`;
    }
  }
  return "differs";
}

/**
 * Every file the emitter writes for one source: the document, and beside it the TypeScript
 * types written from the document's `$defs` (`emit-types.ts`).
 */
export function outputsOf(source: ContractSource): Array<{ path: string; text: string }> {
  const path = pathOf(source.meta.$id);
  const text = emit(source);
  return [
    { path, text },
    { path: join(dirname(path), "types.d.ts"), text: emitTypes(JSON.parse(text)) },
  ];
}

function main(): void {
  const check = process.argv.includes("--check");
  const problems: string[] = [];
  for (const { path, text } of SOURCES.flatMap(outputsOf)) {
    const shown = relative(process.cwd(), path);
    const current = existsSync(path) ? readFileSync(path, "utf-8") : null;
    if (current === text) {
      process.stdout.write(`up to date (${shown})\n`);
      continue;
    }
    if (!check) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
      process.stdout.write(`wrote ${shown}\n`);
      continue;
    }
    problems.push(
      current === null
        ? `missing  ${shown}`
        : `stale    ${shown} (${firstDifference(current, text)})`,
    );
  }
  if (problems.length > 0) {
    process.stderr.write(
      `${problems.join("\n")}\n\nA contract document or its types are out of date with the source. Run: bun run emit:contracts\n`,
    );
    process.exit(1);
  }
}

if (import.meta.main) main();
