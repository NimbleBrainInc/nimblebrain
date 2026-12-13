/**
 * TypeScript declarations for one contract document, written from the document itself: a
 * type for each `$defs` entry (every tool's `<tool>_input` and `<tool>_output`, and each
 * shared schema), named in PascalCase after its key, and a `Tools` map from each tool's name
 * to its input and output. `emit-contracts.ts` writes the result beside the document as
 * `types.d.ts` and checks it with `--check`.
 *
 * The types follow from the published JSON, not from the TypeBox sources, so they say what
 * the document says to every reader, and a shared schema a tool names by `$ref` is a named
 * type rather than a lost reference. The translation covers the keywords the documents use
 * and throws on any other that shapes a value, so a new keyword is a decision here, never a
 * silent `unknown`:
 *
 * - `type` (one or several), `const`, `enum`, `anyOf` and `oneOf` (a union), `$ref` to a
 *   shared `$defs` entry (its named type), `items`;
 * - `properties` and `required`; an object without `additionalProperties: false` is open, so
 *   it carries `[key: string]: unknown`, and one with only `patternProperties` or an
 *   `additionalProperties` schema is a record of their union;
 * - assertions that narrow a value but leave its shape (`allOf` of `if`/`then`/`else`/`not`
 *   conditions, bounds, `pattern`, `format`, `propertyNames`) add nothing to the type.
 */

type Json = Record<string, unknown>;

/** Keywords that only assert: they narrow a value without changing its TypeScript type. */
const ASSERTIONS = new Set([
  "$schema",
  "$id",
  "title",
  "description",
  "default",
  "examples",
  "format",
  "pattern",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minProperties",
  "maxProperties",
  "propertyNames",
  "required",
  "if",
  "then",
  "else",
  "not",
]);

/** Keywords this translation reads. */
const SHAPING = new Set([
  "type",
  "const",
  "enum",
  "anyOf",
  "oneOf",
  "allOf",
  "$ref",
  "items",
  "properties",
  "patternProperties",
  "additionalProperties",
]);

const DEFS = "#/$defs/";

/** A `$defs` key as a type name: `run_result_output` is `RunResultOutput`. */
export function typeName(key: string): string {
  return key
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

const isObj = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

function propertyKey(name: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
}

/** A description as a JSDoc block at `pad`, or nothing. */
function jsdoc(description: unknown, pad: string): string {
  if (typeof description !== "string" || description.length === 0) return "";
  const text = description.replace(/\*\//g, "*\\/");
  const lines = text.split("\n");
  if (lines.length === 1) return `${pad}/** ${text} */\n`;
  return `${pad}/**\n${lines.map((l) => `${pad} * ${l}`.trimEnd()).join("\n")}\n${pad} */\n`;
}

/** Whether a type has a `|` or `&` outside every bracket and string literal. */
function hasTopLevelOperator(t: string): boolean {
  let depth = 0;
  for (const c of t.replace(/"(?:[^"\\]|\\.)*"/g, '""')) {
    if ("{([<".includes(c)) depth++;
    else if ("})]>".includes(c)) depth--;
    else if (depth === 0 && (c === "|" || c === "&")) return true;
  }
  return false;
}

/** Wrap a union or intersection so it can sit in an array or an intersection as one operand. */
function grouped(t: string): string {
  return hasTopLevelOperator(t) ? `(${t})` : t;
}

function union(types: string[]): string {
  const unique = [...new Set(types)];
  if (unique.includes("unknown")) return "unknown";
  return unique.join(" | ");
}

/** Throw on a keyword that would shape a value this translation does not read. */
function checkKeywords(schema: Json, at: string): void {
  for (const key of Object.keys(schema)) {
    if (!SHAPING.has(key) && !ASSERTIONS.has(key)) {
      throw new Error(`${at}: the type emitter does not read "${key}"`);
    }
  }
  for (const part of (schema.allOf as unknown[] | undefined) ?? []) {
    if (!isObj(part)) throw new Error(`${at}: allOf holds a non-object`);
    for (const key of Object.keys(part)) {
      if (!ASSERTIONS.has(key)) {
        throw new Error(
          `${at}: allOf member shapes the value with "${key}"; only conditions are read`,
        );
      }
    }
  }
}

/** The named properties of an object schema, one line each, at nesting `depth`. */
function propertyLines(schema: Json, at: string, depth: number): string[] {
  const pad = "  ".repeat(depth + 1);
  const required = new Set((schema.required as string[] | undefined) ?? []);
  const properties = isObj(schema.properties) ? schema.properties : {};
  return Object.entries(properties).map(([name, sub]) => {
    if (!isObj(sub)) throw new Error(`${at}.${name}: not a schema`);
    const opt = required.has(name) ? "" : "?";
    const type = tsType(sub, `${at}.${name}`, depth + 1);
    return `${jsdoc(sub.description, pad)}${pad}${propertyKey(name)}${opt}: ${type};`;
  });
}

/** The types of the values an object schema admits beside its named properties. */
function extraTypes(schema: Json, at: string, depth: number): string[] {
  const patterns = isObj(schema.patternProperties) ? schema.patternProperties : {};
  const extra = Object.entries(patterns).map(([pattern, sub]) => {
    if (!isObj(sub)) throw new Error(`${at}[${pattern}]: not a schema`);
    return tsType(sub, `${at}[${pattern}]`, depth + 1);
  });
  if (isObj(schema.additionalProperties)) {
    extra.push(tsType(schema.additionalProperties, `${at}[*]`, depth + 1));
  }
  return extra;
}

function objectType(schema: Json, at: string, depth: number): string {
  const pad = "  ".repeat(depth + 1);
  const lines = propertyLines(schema, at, depth);
  const extra = extraTypes(schema, at, depth);
  const additional = schema.additionalProperties;
  const open = additional === undefined || additional === true;
  // A record's values are its extra schemas' types, unless it also has named properties or is
  // open, where an index signature of `unknown` is the only one every property satisfies.
  if (lines.length === 0 && extra.length > 0 && !open) {
    lines.push(`${pad}[key: string]: ${union(extra)};`);
  } else if (open || extra.length > 0) {
    lines.push(`${pad}[key: string]: unknown;`);
  }
  if (lines.length === 0) return "Record<string, never>";
  return `{\n${lines.join("\n")}\n${"  ".repeat(depth)}}`;
}

function typeOfName(type: unknown, schema: Json, at: string, depth: number): string {
  switch (type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array": {
      const items = schema.items;
      if (items === undefined) return "unknown[]";
      if (!isObj(items)) throw new Error(`${at}: items is not one schema`);
      return `${grouped(tsType(items, `${at}[]`, depth))}[]`;
    }
    case "object":
      return objectType(schema, at, depth);
    default:
      throw new Error(`${at}: unknown type ${JSON.stringify(type)}`);
  }
}

/** The TypeScript type of one schema, laid out for nesting `depth`. */
export function tsType(schema: Json, at: string, depth = 0): string {
  checkKeywords(schema, at);
  if (typeof schema.$ref === "string") {
    if (!schema.$ref.startsWith(DEFS)) throw new Error(`${at}: $ref ${schema.$ref} is not local`);
    return typeName(schema.$ref.slice(DEFS.length));
  }
  if ("const" in schema) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum)) return union(schema.enum.map((v) => JSON.stringify(v)));
  const alternatives = (schema.anyOf ?? schema.oneOf) as unknown[] | undefined;
  if (alternatives) {
    // A `type` beside a union only restates what every alternative is; properties beside one
    // would intersect, which nothing here needs.
    if (schema.properties !== undefined || schema.patternProperties !== undefined) {
      throw new Error(`${at}: a union beside its own properties is not read`);
    }
    return union(
      alternatives.map((alt, i) => {
        if (!isObj(alt)) throw new Error(`${at}|${i}: not a schema`);
        return tsType(alt, `${at}|${i}`, depth);
      }),
    );
  }
  if (Array.isArray(schema.type)) {
    return union(schema.type.map((t) => typeOfName(t, schema, at, depth)));
  }
  if (schema.type !== undefined) return typeOfName(schema.type, schema, at, depth);
  if (schema.properties !== undefined || schema.patternProperties !== undefined) {
    return objectType(schema, at, depth);
  }
  return "unknown";
}

interface DocumentLike {
  $id: string;
  contract: string;
  version: string;
  tools: Record<string, unknown>;
  $defs: Record<string, Json>;
}

/** The whole `types.d.ts` for one contract document, as committed text. */
export function emitTypes(doc: DocumentLike): string {
  const out: string[] = [
    "/**",
    ` * TypeScript types for ${doc.contract} ${doc.version}, written from the document at`,
    ` * ${doc.$id}`,
    " * (its `$defs`). Generated by contracts/scripts/emit-contracts.ts: never edit by hand.",
    " */",
    "",
  ];
  for (const [key, schema] of Object.entries(doc.$defs)) {
    out.push(
      `${jsdoc(schema.description, "")}export type ${typeName(key)} = ${tsType(schema, key)};`,
      "",
    );
  }
  out.push("/** Each tool's input and output, by the tool's name. */", "export interface Tools {");
  for (const tool of Object.keys(doc.tools)) {
    out.push(
      `  ${propertyKey(tool)}: { input: ${typeName(`${tool}_input`)}; output: ${typeName(`${tool}_output`)} };`,
    );
  }
  out.push("}", "");
  return out.join("\n");
}
