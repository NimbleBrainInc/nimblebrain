/**
 * The logic-less template a `kind: "tool"` target renders its input through.
 *
 * A Mustache subset and nothing more: `{{name}}` is replaced by a value, and
 * there are no sections, no inversions, no partials, no lambdas and no
 * filters. The whole vocabulary is five names. Four — `title`, `body`,
 * `subject` and `link.resource` — are the emitting server's, resolved from the
 * notification's presentation block. The fifth, `inbox.url`, is the host's own.
 *
 * **The host contributes `inbox.url` because the server cannot.** A server's
 * `link.resource` is a URI in its own namespace and only this shell knows how
 * to resolve one; delivered to Slack or mail it is inert text. The address of
 * the item in the workspace inbox is something only the runtime can build, and
 * without it a route that reaches a human off-platform gives them no way back.
 *
 * **`data` is deliberately absent.** It is the emitting server's structured
 * payload and no runtime code reads a field of it, so there is nothing to
 * template out of. A route that needs a sixth name is a design question, not a
 * missing placeholder.
 *
 * The grammar and the renderer are `src/util/placeholders.ts`, shared with a task's delivery.
 */

import type { NotificationPlaceholder } from "../platform/schemas/notifications.ts";
import { renderPlaceholders } from "../util/placeholders.ts";
import type { NotificationPresentation } from "./types.ts";

/** What one render produced, and how much of it the runtime could not resolve. */
export interface RenderedInput {
  input: Record<string, unknown>;
  /**
   * Placeholders that named something outside the five. Each renders empty.
   *
   * Counted rather than refused: the write-time validator already refuses
   * them, so anything reaching here came off a record written by an older
   * version or edited by hand, and a background loop's options at that point
   * are to deliver something or nothing. Empty is the honest render — literal
   * braces in a Slack channel look like the connector wrote them.
   *
   * A *known* name whose value is absent (`{{body}}` on an item with no body,
   * or `{{inbox.url}}` when the configured origin would not parse) is not a
   * miss. It is the ordinary case, it renders empty by design, and counting it
   * would make the metric a measure of how many notifications have short
   * bodies.
   */
  misses: number;
}

/**
 * Render one target's stored input against one notification.
 *
 * Recursive over the whole structure, keys included: a `{{…}}` used as an
 * object key reaches the tool as literally as one used as a value, so both
 * sides are rendered. Non-string leaves (numbers, booleans, null) pass
 * through untouched — there is nothing in them to substitute.
 */
export function renderDeliverInput(
  input: Record<string, unknown> | undefined,
  presentation: NotificationPresentation,
  host: HostPlaceholders,
): RenderedInput {
  if (input === undefined) return { input: {}, misses: 0 };
  const state = { misses: 0 };
  const values = placeholderValues(presentation, host);
  return {
    input: renderPlaceholders(input, values, state) as Record<string, unknown>,
    misses: state.misses,
  };
}

/**
 * The placeholder values the runtime supplies rather than the connector.
 *
 * `inboxUrl` is empty when the runtime could not build one — a misconfigured
 * public origin. Empty rather than absent, and never a throw: a delivery that
 * failed because a link could not be built would report a Slack outage for a
 * configuration error, and the rest of the message is still worth sending.
 */
export interface HostPlaceholders {
  inboxUrl: string;
}

/** The five names, resolved. An absent optional renders as the empty string. */
function placeholderValues(
  presentation: NotificationPresentation,
  host: HostPlaceholders,
): Readonly<Record<NotificationPlaceholder, string>> {
  return {
    title: presentation.title,
    body: presentation.body ?? "",
    subject: presentation.subject ?? "",
    "link.resource": presentation.link?.resource ?? "",
    "inbox.url": host.inboxUrl,
  };
}
