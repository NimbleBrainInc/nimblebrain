/**
 * Platform tool schema shape — convention enforcement.
 *
 * The LLM-facing JSON Schema is a contract. To stop a model from inventing
 * structure under-spec (e.g. serializing a nested object as a JSON-string),
 * every `object`-typed property must declare its inner `properties`. A bare
 * `{ type: "object" }` invites the model to free-associate and produces the
 * `manifest: "..."` mistake we saw in conv_30076c3681ad4c91.
 *
 * This test walks each platform source's `tools/list` output and asserts:
 *   1. Every tool input schema is itself a typed object.
 *   2. Every nested property of type `"object"` declares `properties`, or is a
 *      map whose values are typed (`patternProperties`, as `Type.Record`
 *      compiles): a key-to-value map has no fixed properties to declare.
 *   3. Every `array` declares `items`.
 *   4. A field is cleared with `null`, not a `clear<Field>` boolean
 *      (src/platform/AGENTS.md §1.3).
 *   5. No `enum` holds `null` or sits beside a `type` array. Gemini rejected
 *      that shape and failed every tool call for the tenant; a nullable enum
 *      is `anyOf: [{ type: "string", enum }, { type: "null" }]`.
 *   6. Every output schema has an object root and no `additionalProperties:
 *      false` anywhere: the SDK client validates each success result against
 *      it and fails a call whose result it rejects (src/platform/AGENTS.md
 *      §2.1). Every platform app declares one on every tool.
 *   7. In the input of a tool not marked read-only, every nested object with
 *      declared `properties`, or a map that restricts its keys, says whether it
 *      takes others: `additionalProperties: false`, or `true` where it is open
 *      on purpose. A map that takes any key has no others to refuse.
 *      Left unsaid, a misspelled nested field is ignored, and a write by
 *      filter covers more than the caller meant. The unknown-argument check
 *      (`src/execution/unknown-tool-args.ts`) reads top-level names only.
 *
 * Adding a new platform source: register its factory in the `SOURCES`
 * array below. Adding a new tool to an existing source: nothing to do —
 * the test picks it up automatically via `tools/list`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PatternStringExact } from "@sinclair/typebox";
import { NoopEventSink } from "../../../src/adapters/noop-events.ts";
import { resolvePollConfig } from "../../../src/notifications/poll-config.ts";
import { createComposeSource } from "../../../src/platform/compose/source.ts";
import { createHooksSource } from "../../../src/platform/hooks/source.ts";
import { createNotificationsSource } from "../../../src/platform/notifications/source.ts";
import { createSkillsSource } from "../../../src/platform/skills/source.ts";
import { createUsageSource } from "../../../src/platform/usage/source.ts";
import type { Runtime } from "../../../src/runtime/runtime.ts";
import { createCoreToolDefs } from "../../../src/tools/core-source.ts";
import { defineInProcessApp } from "../../../src/tools/in-process-app.ts";
import type { McpSource } from "../../../src/tools/mcp-source.ts";

// ── Minimal Runtime stub ─────────────────────────────────────────────────
//
// Each source's factory pokes at a different subset of the Runtime API.
// The schema-shape test never invokes a handler — it only lists tools —
// so the stub returns benign defaults from every method anyone might
// reach during construction.

function makeRuntimeStub(workDir: string): unknown {
  return {
    getWorkDir: () => workDir,
    getCurrentIdentity: () => null,
    getIdentityProvider: () => null,
    requireWorkspaceId: () => "_dev",
    getCurrentWorkspaceId: () => "_dev",
    getWorkspaceStore: () => ({ get: async () => null }),
    getWorkspaceScopedDir: () => workDir,
    getRequestContext: () => null,
    getDefaultModel: () => "echo:test",
    getContextSkills: () => [],
    getMatchableSkills: () => [],
    loadConversationSkills: () => [],
    // The notifications source builds its poller at construction. It is
    // stopped with the source in `afterEach`, and with no instances to
    // enumerate its sweep has nothing to read.
    getLifecycle: () => ({ getInstances: () => [] }),
    getNotificationsDeclaration: async () => undefined,
    getNotificationsPollConfig: () => resolvePollConfig(),
  };
}

// ── Source registry ──────────────────────────────────────────────────────

const SOURCES = [
  { name: "skills", factory: createSkillsSource },
  { name: "notifications", factory: createNotificationsSource },
  { name: "usage", factory: createUsageSource },
  { name: "hooks", factory: createHooksSource },
  { name: "compose", factory: createComposeSource },
  // The core `nb` tools are not a platform app, but they take the same input
  // conventions and `set_model_config` is the reference patch tool. They
  // declare an output schema where they have one, so a missing one passes.
  {
    name: "nb",
    outputsOptional: true,
    factory: (runtime: Runtime, sink: NoopEventSink) =>
      defineInProcessApp(
        { name: "nb", version: "1.0.0", tools: createCoreToolDefs(runtime) },
        sink,
      ),
  },
] as const;

// ── Schema walker ────────────────────────────────────────────────────────

interface SchemaNode {
  type?: string | string[];
  additionalProperties?: unknown;
  enum?: unknown[];
  properties?: Record<string, SchemaNode>;
  patternProperties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  allOf?: SchemaNode[];
  anyOf?: SchemaNode[];
  oneOf?: SchemaNode[];
}

/**
 * Walks a JSON Schema node, returning a list of paths where the
 * convention is violated. Empty list means the schema is well-formed.
 */
function findShapeViolations(node: SchemaNode, path = ""): string[] {
  const violations: string[] = [];

  // type === "object" with no properties
  const isObjectType =
    node.type === "object" || (Array.isArray(node.type) && node.type.includes("object"));
  if (isObjectType && !node.properties && !node.patternProperties) {
    violations.push(`${path}: object type missing 'properties'`);
  }

  if (node.enum?.includes(null) || (node.enum && Array.isArray(node.type))) {
    violations.push(`${path}: nullable enum; use anyOf with a separate { type: "null" } branch`);
  }

  // Recurse into children
  if (node.properties) {
    for (const [key, child] of Object.entries(node.properties)) {
      if (/^clear[A-Z]/.test(key) && child.type === "boolean") {
        violations.push(`${path}.${key}: clear flag; clear the field by passing null`);
      }
      violations.push(...findShapeViolations(child, `${path}.${key}`));
    }
  }
  for (const [pattern, child] of Object.entries(node.patternProperties ?? {})) {
    violations.push(...findShapeViolations(child, `${path}[${pattern}]`));
  }
  for (const [keyword, branches] of [
    ["anyOf", node.anyOf],
    ["oneOf", node.oneOf],
  ] as const) {
    branches?.forEach((branch, i) => {
      violations.push(...findShapeViolations(branch, `${path}.${keyword}[${i}]`));
    });
  }
  if (node.items) {
    // type === "array" with no items would be a problem, but JSON Schema
    // doesn't mandate items for arrays. We only validate when items is
    // present — recurse into it.
    violations.push(...findShapeViolations(node.items, `${path}[]`));
  }
  // Also flag arrays with no items at all, where arrays appear.
  const isArrayType =
    node.type === "array" || (Array.isArray(node.type) && node.type.includes("array"));
  if (isArrayType && !node.items) {
    violations.push(`${path}: array type missing 'items'`);
  }

  return violations;
}

/** Paths in an output schema that close an object to unlisted properties. */
function findClosedObjects(node: unknown, path = ""): string[] {
  if (node === null || typeof node !== "object") return [];
  if (Array.isArray(node))
    return node.flatMap((child, i) => findClosedObjects(child, `${path}[${i}]`));
  const record = node as Record<string, unknown>;
  const here =
    record.additionalProperties === false ? [`${path}: additionalProperties: false`] : [];
  return [
    ...here,
    ...Object.entries(record).flatMap(([key, child]) => findClosedObjects(child, `${path}.${key}`)),
  ];
}

/**
 * Nested write inputs that say nothing and may stay that way, each with what
 * makes an ignored field safe there. An entry that no longer applies fails.
 */
const UNSAID_BY_DESIGN: Record<string, string> = {
  "nb__set_model_config.models": "the handler refuses an unknown slot and names the valid ones",
  "skills__create.manifest":
    "the handler refuses `status` and says where it is set; frontmatter carries fields the tool does not take",
  "skills__update.manifest":
    "the handler refuses `status` and says where it is set; frontmatter carries fields the tool does not take",
};

/**
 * Paths below the root of an input schema where an object does not say whether
 * it takes other fields. An `allOf`, `anyOf` or `oneOf` branch describes the
 * same value as its parent, so a branch of the root is still the root.
 */
function findUnsaidObjects(node: SchemaNode, path: string, root = true): string[] {
  const restrictsKeys =
    node.properties !== undefined ||
    Object.keys(node.patternProperties ?? {}).some((p) => p !== PatternStringExact);
  const unsaid = !root && restrictsKeys && typeof node.additionalProperties !== "boolean";
  const nested: Array<[string, SchemaNode]> = [
    ...Object.entries(node.properties ?? {}).map(([k, c]): [string, SchemaNode] => [`.${k}`, c]),
    ...Object.entries(node.patternProperties ?? {}).map(([p, c]): [string, SchemaNode] => [
      `[${p}]`,
      c,
    ]),
    ...(node.items ? [["[]", node.items] as [string, SchemaNode]] : []),
  ];
  const branches = (["allOf", "anyOf", "oneOf"] as const).flatMap((keyword) =>
    (node[keyword] ?? []).map((c, i): [string, SchemaNode] => [`.${keyword}[${i}]`, c]),
  );
  return [
    ...(unsaid ? [path] : []),
    ...nested.flatMap(([step, child]) => findUnsaidObjects(child, `${path}${step}`, false)),
    ...branches.flatMap(([step, child]) => findUnsaidObjects(child, `${path}${step}`, root)),
  ];
}

// ── Test ─────────────────────────────────────────────────────────────────

let workDir: string;
const sourcesToStop: McpSource[] = [];

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "schema-shape-"));
});

afterEach(async () => {
  for (const src of sourcesToStop) {
    await src.stop();
  }
  sourcesToStop.length = 0;
  rmSync(workDir, { recursive: true, force: true });
});

describe("platform tool schemas — convention shape", () => {
  test("every UNSAID_BY_DESIGN entry names a registered source", () => {
    const orphans = Object.keys(UNSAID_BY_DESIGN).filter(
      (path) => !SOURCES.some(({ name }) => path.startsWith(`${name}__`)),
    );
    expect(orphans).toEqual([]);
  });

  for (const source of SOURCES) {
    const { name, factory } = source;
    test(`${name}: every tool input schema is fully typed`, async () => {
      const runtime = makeRuntimeStub(workDir);
      // The factory is permissive about the runtime shape — it only
      // calls methods at handler dispatch time, not during construction
      // (or right after, for source.start()).
      // biome-ignore lint/suspicious/noExplicitAny: factory signatures vary; the runtime stub satisfies each at call time
      const src = await Promise.resolve(factory(runtime as any, new NoopEventSink()));
      sourcesToStop.push(src);
      await src.start();

      const client = src.getClient();
      if (!client) throw new Error(`${name} source has no client`);
      const { tools } = await client.listTools();

      const allViolations: string[] = [];
      const unsaid: string[] = [];
      for (const tool of tools) {
        // Every tool must declare an object-shaped input schema with properties.
        const schema = tool.inputSchema as SchemaNode;
        if (schema.type !== "object") {
          allViolations.push(`${tool.name}: top-level inputSchema must be type 'object'`);
          continue;
        }
        if (!schema.properties) {
          allViolations.push(`${tool.name}: top-level inputSchema missing 'properties'`);
          continue;
        }
        const violations = findShapeViolations(schema, tool.name);
        allViolations.push(...violations);
        if (tool.annotations?.readOnlyHint !== true) {
          unsaid.push(...findUnsaidObjects(schema, `${name}__${tool.name}`));
        }

        const output = tool.outputSchema as SchemaNode | undefined;
        if (!output) {
          if (!("outputsOptional" in source)) allViolations.push(`${tool.name}: no outputSchema`);
          continue;
        }
        if (output.type !== "object") {
          allViolations.push(`${tool.name}: top-level outputSchema must be type 'object'`);
        }
        allViolations.push(...findClosedObjects(output, `${tool.name} (output)`));
      }

      for (const path of unsaid) {
        if (path in UNSAID_BY_DESIGN) continue;
        allViolations.push(
          `${path}: nested write input does not set additionalProperties to true or false`,
        );
      }
      for (const path of Object.keys(UNSAID_BY_DESIGN)) {
        if (!path.startsWith(`${name}__`) || unsaid.includes(path)) continue;
        allViolations.push(`${path}: listed in UNSAID_BY_DESIGN but no longer applies; remove it`);
      }

      // Detail-rich failure message — when a future tool drifts, the
      // message itself tells the contributor exactly which property at
      // which path needs `properties` or `items`.
      if (allViolations.length > 0) {
        throw new Error(
          `Platform source "${name}" has ${allViolations.length} schema-shape violation(s):\n  ${allViolations.join("\n  ")}\n\n` +
            `Every \`object\`-typed property must declare \`properties\`. Every \`array\` must declare \`items\`. ` +
            `An output schema has an object root and stays open, and every platform tool declares one (§2.1). ` +
            `A nested object in a write tool's input sets \`additionalProperties: false\`, so a misspelled field is refused rather than ignored (rule 7 in this test's header). ` +
            `A field clears with \`null\`, declared as \`anyOf\` with a \`{ type: "null" }\` branch (src/platform/AGENTS.md §1.3). ` +
            `Bare \`{ type: "object" }\` lets the model invent structure under-spec — see src/platform/skills/source.ts for the canonical pattern.`,
        );
      }
      expect(allViolations).toHaveLength(0);
    });
  }
});
