import { callTool } from "../api/client";
import { parseToolResult } from "../api/tool-result";
import type { PlacementEntry } from "../types";
import { type AppRouteState, destinationFrom, resolveAppRouteIn } from "./open-app";

/** Where a notification's link goes: the app's name and route, and the record to open there. */
export interface NotificationTarget {
  name: string;
  to: string;
  state?: AppRouteState;
}

/**
 * Whether a notification's `link.resource` could open in this shell at all.
 *
 * `https://` is text on purpose, not by omission. `title`, `body` and this URI
 * are server-authored strings that reach a human's attention surface; turning
 * one into a clickable external link would make the inbox a delivery vehicle
 * for whatever address a connector felt like emitting. An operator who wants to
 * follow one can still read it and decide.
 */
function mayOpen(uri: string): boolean {
  return !/^https?:/i.test(uri);
}

/**
 * Where a notification's `link.resource` goes in this shell, or `null`.
 *
 * The server answers it, through the resolver every other open uses
 * (`nb__open_app`, ADR-0052): an app's own screen, or the one app that serves
 * records of that shape, handed the record to show. The call only answers a
 * destination; nothing opens until the reader follows it. A URI nothing here
 * opens stays text, because one that looks like a link and does nothing is worse
 * than one that never claimed to be. A conversation stays text too: it opens in
 * the chat panel, which has no route to link to.
 */
export async function resolveNotificationLink(
  uri: string,
  placements: readonly PlacementEntry[],
  slug: string | undefined,
  workspaceId: string,
): Promise<NotificationTarget | null> {
  if (!slug || !mayOpen(uri)) return null;
  const dest = destinationFrom(
    parseToolResult<unknown>(await callTool("nb", "open_app", { uri }, { workspaceId })),
  );
  if (!dest || "conversationId" in dest) return null;
  const route = resolveAppRouteIn(placements, dest.app, slug);
  if (!route) return null;
  return {
    name: dest.name,
    to: route.startsWith("/") ? route : `/w/${slug}/app/${route}`,
    ...(dest.target ? { state: { appTarget: dest.target } } : {}),
  };
}
