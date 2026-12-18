/**
 * The `loads` marking of a contract document (`contracts/AGENTS.md`): where a public tool's
 * arguments name files. The host reads the URIs there and has the contract's loader bring each
 * file in before the server sees the call (`contracts/datasets/CONTRACT.md` §5). Nothing here
 * names a contract: the pointers come from the document, and the loader from whoever consumes it.
 */

import type { ToolResult } from "../engine/types.ts";
import { log } from "../observability/log.ts";
import type { BoundServer } from "./bound-servers.ts";
import type { ResolvedPlugins } from "./index.ts";

/** A call to a tool marked `loads`, as its loader sees it. */
export interface LoadCall {
  /** The tool, by its bare name. */
  tool: string;
  /** The strings the call's arguments hold at the marked pointers, each once, in order. */
  uris: readonly string[];
}

/**
 * The host's part of one call to a tool marked `loads`: bring in what `call.uris` name, then
 * `send` the call, which dispatches it once per invocation, and answer its result or the
 * host's own failure.
 */
export type CallLoader = (
  call: LoadCall,
  send: () => Promise<ToolResult>,
  signal?: AbortSignal,
) => Promise<ToolResult>;

/** What a loader reaches of the server it loads into: the host's own call, and where its upload URLs may point. */
export type LoadingServer = Pick<BoundServer, "contract" | "call" | "transferDestinations">;

/** A contract's loader, made for the server bound to it. */
export type CallLoaderFactory = (server: LoadingServer) => CallLoader;

/** The loader of each contract that marks `loads`, by contract id. */
export type CallLoaders = ReadonlyMap<string, CallLoaderFactory>;

/** The unescaped segments of a JSON Pointer (RFC 6901), or null when it is not one. */
function segments(pointer: string): string[] | null {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) return null;
  return pointer
    .slice(1)
    .split("/")
    .map((raw) => raw.replaceAll("~1", "/").replaceAll("~0", "~"));
}

/** Every value `path` names under `value`, where a `*` segment matches each element of an array. */
function valuesAt(value: unknown, path: readonly string[]): unknown[] {
  const [head, ...rest] = path;
  if (head === undefined) return [value];
  if (head === "*") {
    return Array.isArray(value) ? value.flatMap((item) => valuesAt(item, rest)) : [];
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
  if (!Object.hasOwn(value, head)) return [];
  return valuesAt((value as Record<string, unknown>)[head], rest);
}

/**
 * The strings `args` holds at `pointers`, each once, in the order found. Anything else found
 * there (a number, an object, nothing) is left for the implementation's own schema to refuse.
 */
export function loadedUris(args: unknown, pointers: readonly string[]): string[] {
  const found = pointers.flatMap((pointer) => {
    const path = segments(pointer);
    return path ? valuesAt(args, path) : [];
  });
  return [...new Set(found.filter((v): v is string => typeof v === "string"))];
}

/**
 * The resolved set without what cannot load: a binding whose contract marks `loads` names
 * files, so it is offered only while something implements `filesContract`
 * (`contracts/datasets/CONTRACT.md` §5). With files off such a binding is left out, and so is
 * a plugin every binding of which was: its server is not started and its skills are not loaded.
 */
export function withoutUnloadable(
  resolved: ResolvedPlugins,
  filesContract: string,
): ResolvedPlugins {
  if (resolved.bindings.some((b) => b.contract === filesContract)) return resolved;
  const unloadable = resolved.bindings.filter((b) => Object.keys(b.loads).length > 0);
  if (unloadable.length === 0) return resolved;
  const bindings = resolved.bindings.filter((b) => !unloadable.includes(b));
  const idle = new Set(
    unloadable.map((b) => b.plugin).filter((name) => !bindings.some((b) => b.plugin === name)),
  );
  for (const b of unloadable) {
    log.info(`[plugins] ${b.contract} is off: ${b.plugin} reads files, and files are off`);
  }
  return {
    ...resolved,
    bindings,
    plugins: resolved.plugins.filter((p) => !idle.has(p.name)),
  };
}
