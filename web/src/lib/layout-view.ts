/**
 * A call's layout view (the A2UI MCP extension, `org.a2ui/ui`): which layouts the
 * shell reads for it, and the result as the host's renderer receives it.
 *
 * The renderer reads no resource and makes no call. The shell reads each layout from
 * the tool's own server and hands the renderer one result whose
 * `_meta["org.a2ui/ui"].messages` holds the layouts' messages, then the result's own,
 * which is the order the extension applies them in.
 */

import type { ToolResultForUI } from "../hooks/chat-store";

const A2UI_KEY = "org.a2ui/ui";
const A2UI_SCHEME = "a2ui://";

/** The host's renderer: the platform app that serves it, and its document. */
export const LAYOUT_RENDERER_APP = "views";
export const LAYOUT_RENDERER_URI = "ui://views/layout";

/** Messages only an agent's own stream may carry. A layout resource never runs one. */
const RPC_ENVELOPES = ["callRendererFunction", "agentFunctionResponse"] as const;

type A2uiMessage = Record<string, unknown>;

/** Whether a call's view is a layout the host draws, not an app its server ships. */
export function isLayoutUri(uri: string | undefined): uri is string {
  return typeof uri === "string" && uri.startsWith(A2UI_SCHEME);
}

function a2uiMeta(result: ToolResultForUI | undefined): Record<string, unknown> {
  const own = result?._meta?.[A2UI_KEY];
  return own !== null && typeof own === "object" && !Array.isArray(own)
    ? (own as Record<string, unknown>)
    : {};
}

/**
 * The layouts to read for a call: the ones its result carries, which the runtime
 * resolved for the call, or the one URI a stored call names.
 */
export function layoutUris(resourceUri: string, result: ToolResultForUI | undefined): string[] {
  const resolved = a2uiMeta(result).resourceUri;
  const uris = Array.isArray(resolved) ? resolved.filter(isLayoutUri) : [];
  return uris.length > 0 ? uris : [resourceUri];
}

/**
 * The messages of one layout resource. Its text is a JSON array of A2UI messages; a
 * single message object is read as a list of one. Throws on text that is not JSON,
 * so a layout that does not read draws nothing.
 */
export function layoutMessages(text: string): A2uiMessage[] {
  const parsed: unknown = JSON.parse(text);
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.filter(
    (message): message is A2uiMessage =>
      message !== null &&
      typeof message === "object" &&
      !Array.isArray(message) &&
      !RPC_ENVELOPES.some((key) => key in message),
  );
}

/** A result with its layouts' messages ahead of its own, for the renderer. */
export function resultForRenderer(
  result: ToolResultForUI | undefined,
  layouts: A2uiMessage[],
): ToolResultForUI {
  const base: ToolResultForUI = result ?? { content: [], isError: false };
  const own = a2uiMeta(base);
  const messages = Array.isArray(own.messages) ? own.messages : [];
  return {
    ...base,
    _meta: { ...base._meta, [A2UI_KEY]: { ...own, messages: [...layouts, ...messages] } },
  };
}
