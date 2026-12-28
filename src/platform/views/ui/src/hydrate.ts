/**
 * Turns one tool result into the A2UI messages a view is drawn from, in the
 * order the A2UI MCP extension (`org.a2ui/ui`) gives:
 *
 * 1. `_meta["org.a2ui/ui"].messages`, where the host has put each layout's
 *    messages ahead of the result's own.
 * 2. Every embedded resource of type `application/a2ui+json`: a JSON array of
 *    messages in its `text`. A block that is not valid JSON, or not an array,
 *    contributes nothing; the others still apply.
 * 3. An object `structuredContent`, as the root of one surface's data model,
 *    when a surface is identified and no message in 1 or 2 carried data for it.
 *
 * A failed call (`isError`) draws nothing. This module reads the result and
 * decides; what a message does to a surface is the `MessageSink`'s.
 */

/** The extension's key in a tool result's `_meta`. */
export const A2UI_EXTENSION_KEY = "org.a2ui/ui";

/** The media type of an embedded resource that carries A2UI messages. */
export const A2UI_MEDIA_TYPE = "application/a2ui+json";

/** The protocol version of every message the renderer applies. */
export const A2UI_VERSION = "1.0";

/** Envelopes of the renderer-function exchange. A view that sends nothing back answers none. */
const IGNORED_ENVELOPES = ["callRendererFunction", "agentFunctionResponse"];

/** Where messages go. `apply` returns a reason when it refuses one. */
export interface MessageSink {
  apply(message: unknown): string | undefined;
  /** The surfaces that exist now, by id. */
  surfaceIds(): string[];
}

export interface HydrationReport {
  /** How many messages the sink took. */
  applied: number;
  /** Why each message or block that did not apply was left out. */
  skipped: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a media type's essence is A2UI's: case-insensitive, parameters ignored. */
export function isA2uiMediaType(mimeType: unknown): boolean {
  if (typeof mimeType !== "string") return false;
  return mimeType.split(";")[0]?.trim().toLowerCase() === A2UI_MEDIA_TYPE;
}

/** The surface a message gives data to, when it gives any. */
function dataTarget(message: unknown): string | undefined {
  if (!isRecord(message)) return undefined;
  const update = message.updateDataModel;
  if (isRecord(update) && typeof update.surfaceId === "string") return update.surfaceId;
  const create = message.createSurface;
  if (isRecord(create) && typeof create.surfaceId === "string" && create.dataModel !== undefined) {
    return create.surfaceId;
  }
  return undefined;
}

function isIgnoredEnvelope(message: unknown): boolean {
  return isRecord(message) && IGNORED_ENVELOPES.some((key) => key in message);
}

/** The message lists of steps 1 and 2, in order, each with a name for reports. */
function messageLists(
  result: Record<string, unknown>,
  extension: Record<string, unknown> | undefined,
  skipped: string[],
): { from: string; messages: unknown[] }[] {
  const lists: { from: string; messages: unknown[] }[] = [];
  if (Array.isArray(extension?.messages)) {
    lists.push({ from: "_meta messages", messages: extension.messages });
  }
  const content = Array.isArray(result.content) ? result.content : [];
  content.forEach((block: unknown, index: number) => {
    if (!isRecord(block) || block.type !== "resource" || !isRecord(block.resource)) return;
    if (!isA2uiMediaType(block.resource.mimeType)) return;
    const from = `content[${index}]`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(block.resource.text));
    } catch {
      skipped.push(`${from}: not valid JSON`);
      return;
    }
    if (!Array.isArray(parsed)) {
      skipped.push(`${from}: not an array of messages`);
      return;
    }
    lists.push({ from, messages: parsed });
  });
  return lists;
}

/**
 * Step 3: an object `structuredContent` becomes the root of one surface's data
 * model. The surface is the one the result names, else the only one there is;
 * a surface a message already gave data keeps that data.
 */
function rootBinding(
  result: Record<string, unknown>,
  extension: Record<string, unknown> | undefined,
  surfaces: string[],
  withData: ReadonlySet<string>,
): unknown {
  if (!isRecord(result.structuredContent)) return undefined;
  const named = extension?.structuredContentSurfaceId;
  const only = surfaces.length === 1 ? surfaces[0] : undefined;
  const target = typeof named === "string" ? named : only;
  if (target === undefined || !surfaces.includes(target) || withData.has(target)) return undefined;
  return {
    version: A2UI_VERSION,
    updateDataModel: { surfaceId: target, path: "/", value: result.structuredContent },
  };
}

/** Apply a tool result's view to `sink`. Never throws: what cannot apply is reported. */
export function hydrate(result: unknown, sink: MessageSink): HydrationReport {
  const report: HydrationReport = { applied: 0, skipped: [] };
  if (!isRecord(result)) {
    report.skipped.push("the result is not an object");
    return report;
  }
  if (result.isError === true) {
    report.skipped.push("the call failed");
    return report;
  }
  const meta = isRecord(result._meta) ? result._meta[A2UI_EXTENSION_KEY] : undefined;
  const extension = isRecord(meta) ? meta : undefined;
  const apply = (message: unknown, from: string): void => {
    const refused = sink.apply(message);
    if (refused === undefined) report.applied += 1;
    else report.skipped.push(`${from}: ${refused}`);
  };

  const withData = new Set<string>();
  for (const { from, messages } of messageLists(result, extension, report.skipped)) {
    messages.forEach((message, index) => {
      if (isIgnoredEnvelope(message)) return;
      const target = dataTarget(message);
      if (target !== undefined) withData.add(target);
      apply(message, `${from}[${index}]`);
    });
  }

  const binding = rootBinding(result, extension, sink.surfaceIds(), withData);
  if (binding !== undefined) apply(binding, "structuredContent");
  return report;
}
