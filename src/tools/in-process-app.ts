import type {
  BlobResourceContents,
  TextResourceContents,
  Tool,
  ToolAnnotations,
  Transport,
} from "@modelcontextprotocol/server";
import {
  InMemoryTransport,
  ProtocolError,
  ProtocolErrorCode,
  Server,
} from "@modelcontextprotocol/server";
import type { Static, TSchema } from "@sinclair/typebox";
import type { PlacementDeclaration } from "../connectors/runtime/types.ts";
import type { ToolRequirements } from "../permissions/kernel-requirement.ts";
import type { EventSink, ToolResult } from "../run/types.ts";
import { bytesToBase64 } from "../util/base64.ts";
import { coerceInputForSchema } from "../util/coerce-input.ts";
import { validateToolInput } from "../util/validate-input.ts";
import { toWireJson } from "../util/wire-json.ts";
import { MCP_APP_MIME_TYPE } from "./apps-extension.ts";
import { McpSource } from "./mcp-source.ts";

/**
 * Tool definition for an in-process MCP server. Authoring stays a function and
 * a JSON schema — no Zod adapter, no SDK boilerplate per tool.
 *
 * The two metadata fields are the two the MCP spec defines, and they are not
 * interchangeable:
 *
 *  - `meta` goes on the wire as `_meta`, the free-form reverse-DNS namespace.
 *    The MCP Apps `ui` block lives here — `ui: { visibility: ["app"] }` hides a
 *    tool from the agent's tool list.
 *  - `annotations` goes on the wire as `annotations`, the spec's closed set of
 *    behavioural hints (`destructiveHint` and friends).
 *
 * `McpSource.tools()` reads both back under the same names on the client side.
 *
 * `outputSchema` is a promise, not a label: declaring one obligates `handler`
 * to return `structuredContent` on every success. The SDK client caches a
 * validator per declaring tool at `tools/list` and rejects a result without it,
 * which surfaces as `isError: true` on the tool's own call rather than as
 * anything naming the schema. A tool that returns text alone declares nothing.
 */
export interface InProcessTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (input: Record<string, unknown>) => Promise<ToolResult>;
  meta?: Record<string, unknown>;
  annotations?: ToolAnnotations;
  /** See the note on {@link InProcessTool}: this obliges `handler` to return
   * `structuredContent`. */
  outputSchema?: Record<string, unknown>;
}

/**
 * A tool the kernel itself serves. It states what a call needs of its caller:
 * one answer, or one per action and case
 * (`src/permissions/kernel-requirement.ts`). Required, so the kernel cannot
 * serve a tool of its own without saying (`defineKernelApp`). The statement
 * stays in the kernel and is never sent on the wire.
 */
export interface KernelTool extends InProcessTool {
  requires: ToolRequirements;
}

/**
 * The annotation for a tool that reads and changes nothing. The engine runs a
 * model's consecutive calls to such tools together and runs every other call
 * in the model's order, so a read tool without it is ordered as a write.
 */
export const READ_ONLY: ToolAnnotations = { readOnlyHint: true };

/**
 * A failed call. An output schema binds only a success result (the SDK client
 * validates `structuredContent` when `isError` is false), so a failure carries
 * any `structuredContent` it likes, or none.
 */
export type ToolErrorResult = ToolResult & { isError: true };

/** A successful call whose `structuredContent` is `T`. */
export type ToolSuccessResult<T> = Omit<ToolResult, "structuredContent" | "isError"> & {
  structuredContent: T;
  isError: false;
};

/**
 * A tool output schema. Its root is an object on every MCP revision: 2025-11-25
 * requires that, and the SDK server rewraps any other root as `{ result: … }`.
 * A union of object shapes is `ObjectUnion` (`src/platform/schemas/_shared.ts`).
 */
export type OutputSchema = TSchema & { type: "object" };

/** What the handler of a tool declaring output schema `O` returns. */
export type TypedToolResult<O extends OutputSchema> =
  | ToolSuccessResult<Static<O>>
  | ToolErrorResult;

/**
 * An {@link InProcessTool} whose handler reads the static type of its TypeBox
 * `inputSchema` and, when it declares a TypeBox `outputSchema`, returns that
 * schema's static type as `structuredContent` on every success.
 */
export interface TypedInProcessTool<
  S extends TSchema,
  O extends OutputSchema | undefined = undefined,
> extends Omit<KernelTool, "inputSchema" | "handler" | "outputSchema"> {
  inputSchema: S;
  outputSchema?: O;
  handler: (
    input: Static<S>,
  ) => Promise<[O] extends [OutputSchema] ? TypedToolResult<O> : ToolResult>;
}

/**
 * Register a tool whose handler takes its input as `Static<S>`. `tools/call`
 * runs `validateToolInput` against `inputSchema` before it calls a handler, so
 * a handler never sees input its schema rejects, and it reads typed fields
 * without a cast of its own.
 *
 * With an `outputSchema`, the compiler holds each success result to
 * `Static<O>`, and `tools/list` publishes the schema, so a client knows the
 * result's shape without reading this source. Keep an output schema open (no
 * `additionalProperties: false`): the SDK client validates every success result
 * against it, and a result it rejects fails the call.
 */
export function typedTool<S extends TSchema, O extends OutputSchema | undefined = undefined>(
  tool: TypedInProcessTool<S, O>,
): KernelTool {
  // `InProcessTool.handler` takes the `Record<string, unknown>` the SDK hands
  // `tools/call`; the input has already passed validation against `S`, which
  // that parameter type cannot express. Identical at runtime: the same object.
  return tool as KernelTool;
}

/**
 * The label for a bare-string resource: an app panel when it is served at a
 * `ui://` URI, plain HTML anywhere else. The scheme is matched
 * case-insensitively, as `isReservedResourceScheme` in `resource-schemes.ts`
 * matches it and RFC 3986 defines it. The structured form carries its own
 * `mimeType` and is untouched by this.
 */
function defaultMimeType(uri: string): string {
  return uri.toLowerCase().startsWith("ui://") ? MCP_APP_MIME_TYPE : "text/html";
}

/**
 * Resource entry for an in-process app. Strings are treated as HTML — with the
 * MCP Apps profile at a `ui://` URI, the common case for panels.
 * Pass the structured form for non-HTML text, binary blobs, or to attach
 * `_meta` (e.g. ext-apps `io.modelcontextprotocol/ui` CSP / permissions).
 *
 * The `text` field accepts a string OR an async function. The function form
 * is invoked on every `resources/read` so the body can be assembled lazily
 * (e.g. composed prompts that change per assembly).
 */
export type InProcessResource =
  | string
  | {
      text?: string | (() => Promise<string>);
      blob?: Uint8Array;
      mimeType?: string;
      meta?: Record<string, unknown>;
    };

/**
 * Resource template advertisement — RFC 6570 URI templates surfaced via
 * `resources/templates/list`. A template tells clients "URIs of this shape
 * are readable" without enumerating each one. Reads dispatch through
 * `resourceHandler` (or the static map for materialized URIs).
 */
export interface ResourceTemplate {
  uriTemplate: string;
  name: string;
  description?: string;
  mimeType?: string;
  /** Advertised as the template's `_meta`, e.g. the view that shows its records (`ai.nimblebrain/view`). */
  _meta?: Record<string, unknown>;
}

/** A template as `resources/templates/list` advertises it: only the fields it declares. */
function advertisedTemplate(t: ResourceTemplate) {
  return {
    uriTemplate: t.uriTemplate,
    name: t.name,
    ...(t.description ? { description: t.description } : {}),
    ...(t.mimeType ? { mimeType: t.mimeType } : {}),
    ...(t._meta ? { _meta: t._meta } : {}),
  };
}

/**
 * Dynamic resource entry surfaced from `listResources()`. Same wire shape as
 * static map entries — `uri` is required; `name` defaults to the URI when
 * absent, matching how the static map is rendered.
 */
export interface DynamicResourceEntry {
  uri: string;
  name?: string;
  mimeType?: string;
}

export interface DefineInProcessAppOptions {
  /** Source name. Becomes the `<source>__` tool prefix and the resource owner identity. */
  name: string;
  /** Server version reported in `initialize`. */
  version: string;
  tools: InProcessTool[];
  /**
   * Resources keyed by full URI (e.g. `ui://settings/panel`). Required to
   * match the protocol identity — the MCP `readResource` request carries
   * the full URI, so the server-side lookup key must match exactly.
   */
  resources?: Map<string, InProcessResource>;
  /** UI placements declared by this source. Surfaced via `McpSource.getPlacements()`. */
  placements?: PlacementDeclaration[];
  /** Optional `instructions` exposed via `initialize.instructions`. */
  instructions?: string;
  /**
   * URI templates advertised via `resources/templates/list`. Use for
   * parametric URIs (e.g. `notes://{id}`) where the catalog
   * is dynamic but the shape is known.
   */
  templates?: ResourceTemplate[];
  /**
   * Async dynamic supplement to the static `resources` map. Entries are
   * merged into `resources/list` after the static entries on every call.
   * Use when the catalog depends on workspace state (e.g. installed connectors).
   */
  listResources?: () => Promise<DynamicResourceEntry[]>;
  /**
   * Async fallback for `resources/read` when the static map misses. Returns
   * the resolved resource or `null` to signal not-found (which surfaces as
   * `McpError(InvalidParams)` to the client).
   */
  resourceHandler?: (uri: string) => Promise<InProcessResource | null>;
}

/**
 * Build an `McpSource` backed by an in-process MCP `Server` over an
 * `InMemoryTransport`. Conceptually: the source becomes a real MCP server
 * that just happens to live in this process. Every MCP capability the SDK
 * implements (resources, tools, instructions, tasks, prompts, sampling…)
 * works for it for free, byte-identical to what subprocess and remote
 * sources get.
 *
 * The factory closure is invoked on every `start()`/`restart()`. Each call
 * produces a fresh Server and a fresh `InMemoryTransport` linked pair —
 * `InMemoryTransport` is single-use after close, and `Server.connect()`
 * claims one transport instance permanently. McpSource owns the Server
 * for its lifetime and closes it explicitly on `stop()`.
 */
export function defineInProcessApp(
  options: DefineInProcessAppOptions,
  eventSink: EventSink,
): McpSource {
  const {
    name,
    version,
    tools,
    resources = new Map<string, InProcessResource>(),
    placements = [],
    instructions,
    templates,
    listResources,
    resourceHandler,
  } = options;

  // Any of the four fields means this source serves resources. When ANY is
  // active, advertise `listChanged` — the server pushes
  // `notifications/resources/list_changed` (McpSource.notifyResourceListChanged),
  // so a client that watches for it gets one — even if the dynamic catalog is
  // empty at this instant. Sources with no resource fields keep
  // `resources: undefined` to stay invisible to `resources/*` requests.
  //
  // `subscribe` is NOT advertised: no `resources/subscribe` handler is
  // registered, so a conforming client that took the capability at its word
  // would get method-not-found. A capability is a promise about what is
  // served.
  const hasResources =
    resources.size > 0 ||
    (templates !== undefined && templates.length > 0) ||
    listResources !== undefined ||
    resourceHandler !== undefined;
  const hasTemplates = templates !== undefined && templates.length > 0;

  return new McpSource(
    name,
    {
      type: "inProcess",
      placements,
      createServer: async () => {
        const server = new Server(
          { name, version },
          {
            capabilities: {
              tools: {},
              resources: hasResources ? { listChanged: true } : undefined,
            },
            ...(instructions ? { instructions } : {}),
          },
        );

        // tools/list — translate InProcessTool[] into the MCP wire shape.
        // Host conventions ride on `_meta` (free-form by spec); the spec's own
        // hints ride on `annotations`. Both survive the round trip and reach
        // `McpSource.tools()` under the same names.
        server.setRequestHandler("tools/list", async () => ({
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            // The SDK's own schema types, not a restated copy — the spec
            // tightened what a JSON Schema value may hold, and a hand-written
            // shape here would go stale the next time it moves.
            inputSchema: toWireJson(t.inputSchema) as Tool["inputSchema"],
            ...(t.outputSchema
              ? { outputSchema: toWireJson(t.outputSchema) as NonNullable<Tool["outputSchema"]> }
              : {}),
            ...(t.annotations ? { annotations: t.annotations } : {}),
            ...(t.meta ? { _meta: t.meta } : {}),
          })),
        }));

        // tools/call — JSON-Schema validate, then dispatch to the handler.
        // Validation runs at this boundary so missing/malformed input never
        // reaches a handler and surfaces a Node-internal error as a tool
        // result.
        //
        // Unknown-tool errors are returned as a structured `isError: true`
        // result rather than thrown as `MethodNotFound`. Throwing would
        // surface to `McpSource.execute()` as a transport-level failure and
        // trigger the source's crash-restart path — for an in-process
        // server, that's a server rebuild for every typo. The agent loop
        // already handles `isError: true` cleanly.
        server.setRequestHandler("tools/call", async (request) => {
          const toolName = request.params.name;
          const tool = tools.find((t) => t.name === toolName);
          if (!tool) {
            const available = tools.map((t) => t.name).join(", ");
            return errorResult(
              `Unknown tool "${toolName}" in source "${name}". Available: ${available}`,
            );
          }

          // Coerce nested string-encoded object/array values before
          // validating — see src/util/coerce-input.ts for rationale. The
          // engine performs the same step, but external `/mcp` clients
          // bypass the engine and enter directly here.
          const rawInput = (request.params.arguments ?? {}) as Record<string, unknown>;
          const input = coerceInputForSchema(rawInput, tool.inputSchema);
          const validation = validateToolInput(input, tool.inputSchema);
          if (!validation.valid) {
            return errorResult(`Invalid arguments for "${tool.name}": ${validation.error}`);
          }

          const result = await tool.handler(input);
          return toInProcessCallResult(result);
        });

        if (hasResources) {
          // resources/list — advertise URIs by full URI; name defaults to the
          // URI itself. Static map entries are listed first; dynamic entries
          // from `listResources()` are appended on every call so the catalog
          // can react to workspace state without restarting the server.
          server.setRequestHandler("resources/list", async () => {
            const staticEntries = Array.from(resources.entries()).map(([uri, value]) => {
              const mimeType = typeof value === "string" ? defaultMimeType(uri) : value.mimeType;
              return {
                uri,
                name: uri,
                ...(mimeType ? { mimeType } : {}),
              };
            });
            const dynamicEntries = listResources
              ? (await listResources()).map((entry) => ({
                  uri: entry.uri,
                  name: entry.name ?? entry.uri,
                  ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
                }))
              : [];
            return { resources: [...staticEntries, ...dynamicEntries] };
          });

          // resources/read — resolve the URI, then shape one `contents[]`
          // entry. A missing URI raises `-32602`, which the SDK transports as a
          // JSON-RPC error, matching how external MCP servers signal not-found.
          server.setRequestHandler("resources/read", async (request) => {
            const uri = request.params.uri;
            const value = await resolveResourceValue(uri, resources, resourceHandler);
            if (value === undefined) {
              throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                `Resource not found: ${uri}`,
                { uri },
              );
            }
            return { contents: [await buildResourceContents(uri, value)] };
          });

          // resources/templates/list — only registered when templates are
          // declared. SDK rejects the request with MethodNotFound otherwise,
          // matching how a server that doesn't advertise templates behaves.
          if (hasTemplates) {
            server.setRequestHandler("resources/templates/list", async () => ({
              resourceTemplates: templates.map(advertisedTemplate),
            }));
          }
        }

        const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
        await server.connect(serverTransport);
        return { server, clientTransport };
      },
    },
    eventSink,
  );
}

// ── tools/call + resources/read shaping helpers ────────────────────────────

/** Build an `isError: true` tool result carrying a JSON `{ error }` payload. */
function errorResult(error: string) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ error }) }],
    isError: true,
  };
}

/**
 * Shape a run `ToolResult` into the MCP `tools/call` wire result.
 *
 * Forwards result `_meta` onto the wire so it round-trips back to the caller as
 * `ToolResult._meta` (e.g. the supervisor's non-advancing hint).
 * `CallToolResult._meta` is a loose object, so arbitrary reverse-DNS keys
 * survive the round-trip.
 */
function toInProcessCallResult(result: ToolResult) {
  return {
    content: result.content,
    ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
    ...(result.isError ? { isError: true } : {}),
    ...(result._meta ? { _meta: result._meta } : {}),
  };
}

/**
 * Resolve a resource URI to its value: the static map first, then the async
 * `resourceHandler` fallback. The handler returning `null` is treated as
 * not-found — same as a missing static entry, both surfacing here as `undefined`.
 */
async function resolveResourceValue(
  uri: string,
  resources: Map<string, InProcessResource>,
  resourceHandler: ((uri: string) => Promise<InProcessResource | null>) | undefined,
): Promise<InProcessResource | undefined> {
  const value = resources.get(uri);
  if (value !== undefined) return value;
  if (resourceHandler) {
    const resolved = await resourceHandler(uri);
    if (resolved !== null) return resolved;
  }
  return undefined;
}

/**
 * Shape one resolved resource into an MCP `contents[]` entry. Strings are HTML
 * by convention; structured entries pass through `_meta`. Function-form `text`
 * is awaited here so the body can be assembled lazily on each read.
 */
async function buildResourceContents(
  uri: string,
  value: InProcessResource,
): Promise<TextResourceContents | BlobResourceContents> {
  if (typeof value === "string") {
    return { uri, mimeType: defaultMimeType(uri), text: value };
  }
  // Built per arm rather than mutated into place: `ResourceContents` is a union
  // of a text entry and a blob entry, and only one of the two keys may be set.
  const base = {
    uri,
    ...(value.mimeType ? { mimeType: value.mimeType } : {}),
    ...(value.meta ? { _meta: value.meta } : {}),
  };
  // SDK schema accepts base64-encoded blob strings.
  if (value.blob) return { ...base, blob: bytesToBase64(value.blob) };
  const text = value.text;
  return { ...base, text: typeof text === "function" ? await text() : (text ?? "") };
}

/**
 * Re-export of the plain `Transport` type so callers writing custom in-process
 * factories don't need to reach into the SDK.
 */
export type { Transport };

/**
 * `defineInProcessApp` for a source of the kernel's own: every tool in it
 * states what a call needs (`KernelTool`). The kernel builds each of its
 * sources through this, so one cannot be served from a tool that states
 * nothing.
 */
export function defineKernelApp(
  options: Omit<DefineInProcessAppOptions, "tools"> & { tools: KernelTool[] },
  eventSink: EventSink,
): McpSource {
  const source = defineInProcessApp(options, eventSink);
  KERNEL_REQUIREMENTS.set(source, new Map(options.tools.map((t) => [t.name, t.requires])));
  KERNEL_ACTION_TOOLS.set(
    source,
    new Set(options.tools.filter((t) => declaresAction(t.inputSchema)).map((t) => t.name)),
  );
  return source;
}

/** What each kernel source's tools need, by bare tool name. */
const KERNEL_REQUIREMENTS = new WeakMap<object, ReadonlyMap<string, ToolRequirements>>();

/** Each kernel source's tools whose input takes an `action`, by bare tool name. */
const KERNEL_ACTION_TOOLS = new WeakMap<object, ReadonlySet<string>>();

/** Whether an input schema declares an `action` argument. */
function declaresAction(inputSchema: Record<string, unknown>): boolean {
  const properties = inputSchema.properties;
  return typeof properties === "object" && properties !== null && "action" in properties;
}

/**
 * What the tools of a kernel source need, keyed by bare tool name, or
 * undefined for a source the kernel did not build through `defineKernelApp`.
 */
export function kernelToolRequirements(
  source: object,
): ReadonlyMap<string, ToolRequirements> | undefined {
  return KERNEL_REQUIREMENTS.get(source);
}

/**
 * Whether the tool `toolName` of a kernel source answers per action: its input
 * schema declares an `action` argument, so the keys of its `requires` are the
 * actions a call names. Any other table is keyed by cases the handler tells
 * apart, which no argument names. Decided when the source is built, from the
 * schema, since a table of actions and a table of cases look alike.
 */
export function kernelToolAnswersPerAction(source: object, toolName: string): boolean {
  return KERNEL_ACTION_TOOLS.get(source)?.has(toolName) ?? false;
}
