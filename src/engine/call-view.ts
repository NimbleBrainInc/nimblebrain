/**
 * The view a call has (ADR-0087): an MCP App its server ships (`_meta.ui.resourceUri`,
 * a `ui://` document), or a layout the host draws (the A2UI MCP extension,
 * `org.a2ui/ui`: an `a2ui://` resource of components, drawn by the host's own renderer
 * from the result's data). {@link callView} is the one answer to which of the two a
 * call has, and everything the host does for a call with a view follows from it.
 *
 * It lives in `engine/` because the engine, the tool projection and the tool sources
 * all read it, and `execution/` imports no further down than here.
 */

/** Extension identifier: the key in `capabilities.extensions` and in `_meta`. */
export const A2UI_EXTENSION_ID = "org.a2ui/ui" as const;

/** The media type of an A2UI message list, compared bare and without case. */
export const A2UI_MIME_TYPE = "application/a2ui+json";

/** How a layout resource's URI starts. A layout is read only from the server that named it. */
export const A2UI_URI_PREFIX = "a2ui://";

/**
 * The tools the extension reserves for a view's own traffic to its server. A host never
 * offers one to a model, whatever its server declares.
 */
const RESERVED_TOOLS: ReadonlySet<string> = new Set([
  "a2ui_action",
  "a2ui_error",
  "a2ui_call_function",
  "a2ui_function_response",
]);

/** Whether a tool's name, bare or as `<source>__<tool>`, is one the extension reserves. */
export function isReservedA2uiTool(name: string): boolean {
  const sep = name.indexOf("__");
  return RESERVED_TOOLS.has(sep < 0 ? name : name.slice(sep + 2));
}

type Meta = Record<string, unknown> | undefined;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The extension's own object in a `_meta`, or undefined. */
export function a2uiMeta(meta: Meta): Record<string, unknown> | undefined {
  return record(meta?.[A2UI_EXTENSION_ID]);
}

/** Whether a media type's essence is A2UI's: parameters dropped, case folded. */
export function isA2uiMimeType(mimeType: unknown): boolean {
  if (typeof mimeType !== "string") return false;
  return (mimeType.split(";", 1)[0] ?? "").trim().toLowerCase() === A2UI_MIME_TYPE;
}

/** The `a2ui://` URIs in a `resourceUri` value, first seen first, each once. */
function layoutsIn(value: unknown): string[] {
  const all = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  const uris = all.filter(
    (uri): uri is string => typeof uri === "string" && uri.startsWith(A2UI_URI_PREFIX),
  );
  return [...new Set(uris)];
}

/**
 * The layouts one `_meta` object names, or undefined when it names none.
 *
 * - `_meta["org.a2ui/ui"].resourceUri`, when present, is the whole answer, the empty
 *   list included: a result uses `[]` to draw no layout for its call.
 * - A `mimeType` there that is not A2UI's rejects that `resourceUri`, and the object
 *   then names no layout by any key.
 * - Otherwise the `a2ui://` entries of `_meta.ui.resourceUri`, the key servers used
 *   before the extension had one of its own. A `ui://` entry there is an MCP App.
 */
export function declaredLayouts(meta: Meta): string[] | undefined {
  const own = a2uiMeta(meta);
  if (own && own.mimeType !== undefined && !isA2uiMimeType(own.mimeType)) {
    return own.resourceUri === undefined ? undefined : [];
  }
  if (own && own.resourceUri !== undefined) return layoutsIn(own.resourceUri);
  const legacy = layoutsIn(record(meta?.ui)?.resourceUri);
  return legacy.length > 0 ? legacy : undefined;
}

/**
 * The view a call has: a layout the host draws, or an app its server ships. A layout's
 * `surfaceId` is the surface the result's `structuredContent` binds to, when the tool or
 * the result names one.
 */
export type CallView =
  | { kind: "layout"; uris: readonly string[]; surfaceId?: string }
  | { kind: "app"; uri: string };

const SURFACE_KEY = "structuredContentSurfaceId";

function surfaceIn(meta: Meta): string | undefined {
  const id = a2uiMeta(meta)?.[SURFACE_KEY];
  return typeof id === "string" && id !== "" ? id : undefined;
}

/**
 * Which view a call has, from its tool's `_meta` and, once it has run, its result.
 *
 * What a result says of layouts replaces what its tool says, and a tool with both a
 * layout and an app draws the layout, the extension's default. A failed call draws no
 * layout: the extension has a client apply none of a failed result. With no layout, the
 * view is the tool's MCP App, as declared on the tool.
 */
export function callView(
  toolMeta: Meta,
  result?: { isError?: boolean; _meta?: Record<string, unknown> },
): CallView | undefined {
  const layouts = result?.isError
    ? []
    : (declaredLayouts(result?._meta) ?? declaredLayouts(toolMeta) ?? []);
  if (layouts.length > 0) {
    const surfaceId = surfaceIn(result?._meta) ?? surfaceIn(toolMeta);
    return { kind: "layout", uris: layouts, ...(surfaceId ? { surfaceId } : {}) };
  }
  const app = record(toolMeta?.ui)?.resourceUri;
  return typeof app === "string" && !app.startsWith(A2UI_URI_PREFIX)
    ? { kind: "app", uri: app }
    : undefined;
}

/**
 * The view a call's `tool.start` names, before any result: its tool's app, unless the
 * tool names a layout. A layout is named only by `tool.done`, because the result may
 * replace or withhold it.
 */
export function startViewUri(toolMeta: Meta): string | undefined {
  const view = callView(toolMeta);
  return view?.kind === "app" ? view.uri : undefined;
}

/** The one URI an event names a view by: the app's, or the first layout's. */
export function viewUri(view: CallView | undefined): string | undefined {
  if (!view) return undefined;
  return view.kind === "app" ? view.uri : view.uris[0];
}

/**
 * A result as its view receives it: for a layout, with what was resolved for the call
 * (its layouts, and the surface its data binds to) under `_meta["org.a2ui/ui"]`, so the
 * reader needs no tool descriptor to know what to read.
 */
export function withResolvedLayouts<
  T extends { _meta?: Record<string, unknown>; content?: unknown },
>(result: T, view: CallView | undefined): T {
  if (view?.kind !== "layout") return result;
  return {
    ...result,
    _meta: {
      ...result._meta,
      [A2UI_EXTENSION_ID]: {
        ...a2uiMeta(result._meta),
        resourceUri: [...view.uris],
        ...(view.surfaceId ? { [SURFACE_KEY]: view.surfaceId } : {}),
      },
    },
  };
}

/**
 * Whether a layout view draws again from its first layout and the result's
 * `structuredContent` alone, which is what a stored call keeps. A result that names
 * several layouts, names the surface its data binds to, or carries messages of its own
 * (in its `_meta`, or as an embedded A2UI resource), does not. Reads the result as
 * {@link withResolvedLayouts} leaves it.
 */
export function drawsFromStructuredContent(result: {
  content?: readonly unknown[];
  _meta?: Record<string, unknown>;
}): boolean {
  const own = a2uiMeta(result._meta);
  if (layoutsIn(own?.resourceUri).length !== 1) return false;
  if (surfaceIn(result._meta)) return false;
  if (Array.isArray(own?.messages) && own.messages.length > 0) return false;
  return !(result.content ?? []).some(isA2uiResource);
}

/** Whether a content block is an embedded resource of A2UI messages. */
function isA2uiResource(block: unknown): boolean {
  const item = record(block);
  return item?.type === "resource" && isA2uiMimeType(record(item.resource)?.mimeType);
}

/**
 * A result's content as an agent receives it. A layout's embedded A2UI resources are
 * messages for the renderer, so an agent gets the rest. Any other call's content is
 * unchanged.
 */
export function contentForAgent<T>(content: T[], view: CallView | undefined): T[] {
  return view?.kind === "layout" ? content.filter((block) => !isA2uiResource(block)) : content;
}
