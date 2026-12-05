import { AsyncLocalStorage } from "node:async_hooks";
import type { FetchLike } from "@modelcontextprotocol/client";

/**
 * A scope in which one `tools/call` may reach the network (ADR-0079).
 *
 * A call can be sent again from several layers: the source's recovery, the SDK's
 * answer to a 401 or a 403, a redirect. Counting at the network, below all of
 * them, holds whichever one tries, including one added later. `sent` also says
 * exactly whether anything left, so nothing has to guess from an error's text.
 */
export interface SingleSend {
  sent: boolean;
}

const scope = new AsyncLocalStorage<SingleSend>();

export function inSingleSend<T>(state: SingleSend, fn: () => Promise<T>): Promise<T> {
  return scope.run(state, fn);
}

/** Whether an approved call is being sent: a fetch that resends on its own must not. */
export function isSingleSend(): boolean {
  return scope.getStore() !== undefined;
}

function isToolCall(body: unknown): boolean {
  // A body this cannot read counts as a call: the safe direction.
  if (typeof body !== "string") return true;
  try {
    const parsed: unknown = JSON.parse(body);
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    return messages.some((m) => (m as { method?: unknown } | null)?.method === "tools/call");
  } catch {
    // A token request is form-encoded: not JSON, and not a call.
    return false;
  }
}

export function createSingleSendFetch(inner: FetchLike): FetchLike {
  return async (input, init) => {
    const state = scope.getStore();
    const posts = init?.method?.toUpperCase() === "POST" && init.body != null;
    if (!state || !posts || !isToolCall(init.body)) return inner(input, init);
    if (state.sent) throw new Error("An approved call is sent once, and was not sent again.");
    state.sent = true;
    return inner(input, init);
  };
}
