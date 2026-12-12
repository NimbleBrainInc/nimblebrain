/**
 * The logic-less template a delivery's stored input renders through: a notification route's
 * tool target (`src/notifications/template.ts`) and a task's `deliver` target
 * (`src/runtime/task-delivery.ts`).
 *
 * A Mustache subset and nothing more: `{{name}}` is replaced by a value, and there are no
 * sections, inversions, partials, lambdas or filters. Each caller owns its vocabulary of names.
 * Every string in the value is rendered, keys included, since a `{{…}}` used as a key reaches
 * the tool as literally as one used as a value. Non-string leaves pass through untouched.
 *
 * **No escaping, because there is no markup.** The output is a JSON value handed to a tool's
 * own input schema, so escaping for a syntax nobody is in would corrupt an apostrophe in a
 * subject line. The value is inserted as text and the tool decides what text means.
 */

/**
 * Every `{{…}}` occurrence, however spaced. One regex for every renderer and validator: a
 * validator that recognised a form the renderer did not would pass a template that renders
 * literal braces into somebody's channel.
 */
export const PLACEHOLDER_RE = /\{\{\s*([^}]*?)\s*\}\}/g;

/**
 * Render every string in `value` (keys included) against `values`. A name `values` lacks
 * renders empty and is counted in `state.misses`: literal braces in a message look like the
 * tool wrote them.
 */
export function renderPlaceholders(
  value: unknown,
  values: Readonly<Record<string, string>>,
  state: { misses: number },
): unknown {
  if (typeof value === "string") return renderString(value, values, state);
  if (Array.isArray(value)) return value.map((item) => renderPlaceholders(item, values, state));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[renderString(key, values, state)] = renderPlaceholders(item, values, state);
    }
    return out;
  }
  return value;
}

function renderString(
  text: string,
  values: Readonly<Record<string, string>>,
  state: { misses: number },
): string {
  // `replace` with a global regex resets `lastIndex` itself, so the shared pattern is safe to
  // reuse across calls; `matchAll` on the same object would not be.
  return text.replace(PLACEHOLDER_RE, (_whole, name: string) => {
    if (!Object.hasOwn(values, name)) {
      state.misses++;
      return "";
    }
    return values[name] ?? "";
  });
}
