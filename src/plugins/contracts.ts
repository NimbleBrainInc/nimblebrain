/**
 * The contracts this kernel consumes (ADR-0076), and the rules that hold
 * plugins to them.
 *
 * A contract is one published document per major version,
 * `schemas/contracts/<name>/v<major>/contract.json`: its permanent name
 * (`contract`), a `major.minor` version, a cardinality, and its tools, each
 * public or private. The registry is read from those documents and names no
 * contract in code.
 *
 * - **Version.** An implementation at `M.m` meets a need for `N.n` when
 *   `M = N` and `m >= n`. The kernel needs the version the document states; a
 *   plugin's `requires` states its own.
 * - **Server.** An implementation names the one server that serves the
 *   contract's tools; that it is a server of the plugin is the manifest
 *   reader's check.
 * - **Cardinality.** A `singleton` contract has at most one enabled
 *   implementation; an `additive` one may have many.
 *
 * Everything below the loader is pure: it takes definitions and declarations
 * and returns problems, never throws on a plugin's mistake.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ContractImplementation, ContractRequirement } from "./extension.ts";

/** Where the kernel's contract documents live: `schemas/contracts/` at the repository root. */
export const CONTRACTS_DIR = resolve(import.meta.dir, "../../schemas/contracts");

export type Cardinality = "singleton" | "additive";

/** What the kernel reads of one contract document. */
export interface ContractDefinition {
  /** The contract's permanent name, e.g. `ai.nimblebrain.conversations`. */
  id: string;
  version: string;
  cardinality: Cardinality;
  /** The tools the host never offers to agents, by name. */
  privateTools: string[];
  /**
   * The tools no call a run makes reaches: every private tool, and each public tool marked
   * `unattended: "refused"`.
   */
  unattendedRefused: string[];
  /**
   * The tools carrying a `consent` marking, with its pointers: after a person's successful call
   * to one that states its tools, the host records run consent for what its result names.
   */
  consents: Record<string, ConsentPointers>;
  /** The public tools annotated `readOnlyHint: false`: a call to one changes what its caller's views show. */
  writeTools: string[];
  /**
   * The tools carrying a `loads` marking, with its pointers: where a call's arguments name
   * files the host brings in before it sends the call.
   */
  loads: Record<string, string[]>;
  /** The document as published: the source of each tool's answer schema (`contract-answers.ts`). */
  document: Readonly<Record<string, unknown>>;
}

/**
 * What a run consent admits (`scope`) and where the host reads what it records (host-context
 * §6), as JSON Pointers: `subject` into the call's result, `statedTools` into its arguments.
 */
export interface ConsentPointers {
  scope: string;
  subject: string;
  statedTools: string;
}

/** The contracts this kernel consumes, by name. */
export type ContractRegistry = ReadonlyMap<string, ContractDefinition>;

const ID = /^[a-z0-9]+(\.[a-z0-9-]+)+$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

/**
 * Read every `<dir>/<name>/v<major>/contract.json`. Throws on a document that
 * is malformed, sits under a major its version does not state, or names a
 * contract another document also names: those are defects in this
 * repository, not in a plugin.
 */
export function loadContracts(dir: string = CONTRACTS_DIR): ContractRegistry {
  const out = new Map<string, ContractDefinition>();
  for (const { file, major } of contractFiles(dir)) {
    const def = parseContractDefinition(JSON.parse(readFileSync(file, "utf-8")), file);
    if (`v${parseVersion(def.version)?.major}` !== major) {
      throw new Error(`${file}: version ${def.version} is not major ${major}`);
    }
    if (out.has(def.id)) throw new Error(`${file}: contract ${def.id} is defined twice`);
    out.set(def.id, def);
  }
  return out;
}

/** Every `<dir>/<name>/v<major>/contract.json`, with the `v<major>` it sits under. */
function contractFiles(dir: string): Array<{ file: string; major: string }> {
  if (!existsSync(dir)) return [];
  const subdirs = (path: string) =>
    readdirSync(path, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [e.name] : []));
  return subdirs(dir).flatMap((name) =>
    subdirs(join(dir, name))
      .filter((major) => /^v\d+$/.test(major))
      .map((major) => ({ file: join(dir, name, major, "contract.json"), major }))
      .filter(({ file }) => existsSync(file)),
  );
}

/** Validate what the kernel reads of one contract document. Throws naming the file and the field. */
export function parseContractDefinition(raw: unknown, file: string): ContractDefinition {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const fail = (what: string): never => {
    throw new Error(`${file}: ${what}`);
  };
  if (typeof obj.contract !== "string" || !ID.test(obj.contract)) {
    fail("contract must be a reverse-DNS name");
  }
  if (typeof obj.version !== "string" || !VERSION.test(obj.version)) {
    fail('version must be "major.minor"');
  }
  if (obj.cardinality !== "singleton" && obj.cardinality !== "additive") {
    fail('cardinality must be "singleton" or "additive"');
  }
  const tools = obj.tools;
  if (typeof tools !== "object" || tools === null || Object.keys(tools).length === 0) {
    fail("tools must name at least one tool");
  }
  return {
    id: obj.contract as string,
    version: obj.version as string,
    cardinality: obj.cardinality as Cardinality,
    ...toolSets(tools as Record<string, unknown>, fail),
    document: obj,
  };
}

/**
 * The document's tools by marking: private, refused unattended (every private
 * tool too), consent-marked, and the public tools whose annotations say they write.
 */
function toolSets(
  tools: Record<string, unknown>,
  fail: (what: string) => never,
): Pick<
  ContractDefinition,
  "privateTools" | "unattendedRefused" | "consents" | "writeTools" | "loads"
> {
  const sets = {
    privateTools: [] as string[],
    unattendedRefused: [] as string[],
    consents: {} as Record<string, ConsentPointers>,
    writeTools: [] as string[],
    loads: {} as Record<string, string[]>,
  };
  for (const [tool, spec] of Object.entries(tools)) {
    const marks = toolMarks(tool, spec, fail);
    if (marks.visibility === "private") sets.privateTools.push(tool);
    if (marks.visibility === "private" || marks.unattended === "refused") {
      sets.unattendedRefused.push(tool);
    }
    if (marks.consent) sets.consents[tool] = marks.consent;
    if (marks.visibility === "public" && marks.writes) sets.writeTools.push(tool);
    if (marks.loads) sets.loads[tool] = marks.loads;
  }
  return sets;
}

/**
 * One tool's markings, checked: visibility; unattended, stated on every public tool and on no
 * private one (no run reaches a private tool); consent (only on a public tool refused
 * unattended); and loads (only on a public tool: no person calls a private one).
 */
function toolMarks(
  tool: string,
  spec: unknown,
  fail: (what: string) => never,
): {
  visibility: "public" | "private";
  unattended?: "allowed" | "refused";
  consent?: ConsentPointers;
  loads?: string[];
  writes: boolean;
} {
  const marks = (spec ?? {}) as {
    visibility?: unknown;
    unattended?: unknown;
    consent?: unknown;
    loads?: unknown;
    annotations?: { readOnlyHint?: unknown } | null;
  };
  const { visibility, unattended, consent } = marks;
  if (visibility !== "public" && visibility !== "private") {
    fail(`tools.${tool}.visibility must be "public" or "private"`);
  }
  if (visibility === "private" && unattended !== undefined) {
    fail(`tools.${tool}.unattended is not allowed on a private tool: no run reaches one`);
  }
  if (visibility === "public" && unattended !== "allowed" && unattended !== "refused") {
    fail(`tools.${tool}.unattended must be "allowed" or "refused"`);
  }
  const pointers = consent === undefined ? undefined : consentPointers(tool, consent, fail);
  if (pointers && (visibility !== "public" || unattended !== "refused")) {
    fail(`tools.${tool}.consent is allowed only on a public tool refused unattended`);
  }
  return {
    visibility: visibility as "public" | "private",
    ...(unattended !== undefined ? { unattended: unattended as "allowed" | "refused" } : {}),
    ...(pointers ? { consent: pointers } : {}),
    ...(marks.loads !== undefined
      ? { loads: loadPointers(tool, marks.loads, visibility, fail) }
      : {}),
    writes: marks.annotations?.readOnlyHint === false,
  };
}

/**
 * A tool's `consent` marking, checked: a scope and two JSON Pointers. Whether this host knows
 * the scope is the bind's check (`startBoundServer`), so a registry reads any document.
 */
function consentPointers(
  tool: string,
  consent: unknown,
  fail: (what: string) => never,
): ConsentPointers {
  const { scope, subject, statedTools } = (consent ?? {}) as Record<string, unknown>;
  const isPointer = (p: unknown): p is string => typeof p === "string" && p.startsWith("/");
  if (typeof scope !== "string" || scope.length === 0) {
    fail(`tools.${tool}.consent must name its scope`);
  }
  if (!isPointer(subject) || !isPointer(statedTools)) {
    fail(`tools.${tool}.consent must name subject and statedTools as JSON Pointers`);
  }
  return { scope, subject, statedTools };
}

/** A tool's `loads` marking, checked: JSON Pointers, at least one, on a public tool. */
function loadPointers(
  tool: string,
  loads: unknown,
  visibility: unknown,
  fail: (what: string) => never,
): string[] {
  if (visibility !== "public") fail(`tools.${tool}.loads is allowed only on a public tool`);
  const isPointer = (p: unknown): p is string => typeof p === "string" && p.startsWith("/");
  if (!Array.isArray(loads) || loads.length === 0 || !loads.every(isPointer)) {
    fail(`tools.${tool}.loads must name at least one JSON Pointer`);
  }
  return [...(loads as string[])];
}

/** `major.minor` as numbers, or null when it is not that shape. */
export function parseVersion(version: string): { major: number; minor: number } | null {
  const m = VERSION.exec(version);
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

/** Whether an implementation at `have` meets a need for `need`: the same major, and a minor at least as high. */
export function versionMeets(have: string, need: string): boolean {
  const h = parseVersion(have);
  const n = parseVersion(need);
  return h !== null && n !== null && h.major === n.major && h.minor >= n.minor;
}

/** What one enabled plugin declares about contracts. */
export interface PluginContracts {
  plugin: string;
  implements: readonly ContractImplementation[];
  requires: readonly ContractRequirement[];
}

/** An implementation of a contract this kernel consumes, held to the contract. */
export interface ContractBinding {
  contract: string;
  version: string;
  plugin: string;
  /** The plugin's mcp.json key of the server that implements it. */
  server: string;
  /** The version of the contract this kernel consumes: the `contractVersion` it stamps on every request. */
  hostVersion: string;
  /** The contract's private tools on that server, which the host never offers to agents. */
  privateTools: string[];
  /** The contract's tools no call made inside an unattended run reaches. */
  unattendedRefused: string[];
  /** The contract's consent-marked tools, with the pointers each one's consent is read at. */
  consents: Record<string, ConsentPointers>;
  /** The contract's public tools that write, by their annotations. */
  writeTools: string[];
  /** The contract's tools whose arguments name files, with the pointers each is read at. */
  loads: Record<string, string[]>;
  /** The contract document this binding is held to: every answer is checked against its schemas. */
  document: Readonly<Record<string, unknown>>;
}

/** Why a set of plugins cannot run together: the plugin, the contract, and what is wrong. */
export interface ContractProblem {
  plugin: string;
  contract: string;
  message: string;
}

export interface ContractCheck {
  bindings: ContractBinding[];
  problems: ContractProblem[];
  /** Facts worth logging that refuse nothing: a contract this kernel does not consume, an unmet optional requirement. */
  notes: string[];
}

/** Why one implementation does not meet its contract, or null when it does. */
export function implementationProblem(
  impl: ContractImplementation,
  def: ContractDefinition,
): string | null {
  return versionMeets(impl.version, def.version)
    ? null
    : `version ${impl.version} does not meet ${def.version}, the version this runtime consumes (same major, minor at least)`;
}

/**
 * Hold every enabled plugin's contract declarations to the registry and to
 * each other: each implementation of a consumed contract to its version, each singleton to one implementation, and each requirement to an
 * implementation that meets it.
 */
export function checkContracts(
  plugins: readonly PluginContracts[],
  registry: ContractRegistry,
): ContractCheck {
  const check: ContractCheck = { bindings: [], problems: [], notes: [] };
  for (const p of plugins) {
    for (const impl of p.implements) bindImplementation(p.plugin, impl, registry, check);
  }
  check.problems.push(...cardinalityProblems(check.bindings, registry));
  for (const p of plugins) {
    for (const need of p.requires) checkRequirement(p.plugin, need, plugins, check);
  }
  return check;
}

/** Hold one implementation to its contract; bind it when it meets it. */
function bindImplementation(
  plugin: string,
  impl: ContractImplementation,
  registry: ContractRegistry,
  check: ContractCheck,
): void {
  const def = registry.get(impl.contract);
  if (!def) {
    check.notes.push(`${plugin} implements ${impl.contract}, which this runtime does not consume`);
    return;
  }
  const why = implementationProblem(impl, def);
  if (why) {
    check.problems.push({ plugin, contract: impl.contract, message: why });
    return;
  }
  check.bindings.push({
    contract: impl.contract,
    version: impl.version,
    plugin,
    server: impl.server,
    hostVersion: def.version,
    privateTools: [...def.privateTools],
    unattendedRefused: [...def.unattendedRefused],
    consents: { ...def.consents },
    writeTools: [...def.writeTools],
    loads: { ...def.loads },
    document: def.document,
  });
}

/** One problem per implementer of a singleton contract that more than one plugin implements. */
function cardinalityProblems(
  bindings: readonly ContractBinding[],
  registry: ContractRegistry,
): ContractProblem[] {
  const byContract = new Map<string, string[]>();
  for (const b of bindings) {
    byContract.set(b.contract, [...(byContract.get(b.contract) ?? []), b.plugin]);
  }
  return [...byContract].flatMap(([contract, implementers]) =>
    implementers.length > 1 && registry.get(contract)?.cardinality === "singleton"
      ? implementers.map((plugin) => ({
          plugin,
          contract,
          message: `${contract} is a singleton, and ${implementers.length} enabled plugins implement it (${implementers.join(", ")}); enable one`,
        }))
      : [],
  );
}

/** A requirement is met by any enabled plugin's implementation at a compatible version. */
function checkRequirement(
  plugin: string,
  need: ContractRequirement,
  plugins: readonly PluginContracts[],
  check: ContractCheck,
): void {
  const met = plugins.some((other) =>
    other.implements.some(
      (impl) => impl.contract === need.contract && versionMeets(impl.version, need.version),
    ),
  );
  if (met) return;
  const what = `requires ${need.contract} ${need.version}, which no enabled plugin implements at a compatible version`;
  if (need.optional) check.notes.push(`${plugin} ${what}; it runs without it`);
  else check.problems.push({ plugin, contract: need.contract, message: what });
}
