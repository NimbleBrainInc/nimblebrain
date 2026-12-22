/**
 * What a conversation has already brought into context, read from its history
 * (ADR-0066). The run door feeds it to trigger matching, so a turn's composed
 * skill never drops from the last turn's, and to the tools it suggests.
 *
 * Both are derived from the recorded history, which only grows, so they need no
 * state of their own. A compaction folds older messages into a summary and so
 * drops what they carried; it rewrites the prefix anyway.
 */
import type { StoredMessage } from "../conversation/types.ts";

export interface ConversationCarry {
  /** The text of each user message, oldest first. */
  userTexts: string[];
  /**
   * Whether any user message holds an attachment (`metadata.files` or a
   * `resource_link`). From then on the conversation keeps `files__read` within
   * reach, because an attachment's text can point to it on any later turn.
   */
  hasFiles: boolean;
}

export function conversationCarry(
  history: readonly StoredMessage[] | undefined,
): ConversationCarry {
  const userTexts: string[] = [];
  for (const message of history ?? []) {
    if (message.role !== "user" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "text") userTexts.push(part.text);
    }
  }
  return { userTexts, hasFiles: (history ?? []).some(holdsFile) };
}

/** Whether a user message carries an attachment: recorded files, or a `resource_link`. */
function holdsFile(message: StoredMessage): boolean {
  if (message.role !== "user") return false;
  if ((message.metadata?.files?.length ?? 0) > 0) return true;
  return Array.isArray(message.content) && message.content.some((p) => p.type === "resource_link");
}

/**
 * The texts a turn's trigger match reads, newest first: the turn's own text,
 * then the earlier user messages. The first one that matches decides, so a
 * match holds for later turns until a newer message matches another skill.
 * `recorded` includes this turn's message (appended before composition), so its
 * last entry is dropped in favour of `current`, the raw text the person typed.
 */
export function matchCandidates(current: string, recorded: readonly string[]): string[] {
  return [current, ...recorded.slice(0, -1).reverse()];
}

/** The first match over {@link matchCandidates}, or null when no text matches. */
export function matchConversation<M>(
  match: (text: string) => M | null,
  current: string,
  recorded: readonly string[],
): M | null {
  for (const text of matchCandidates(current, recorded)) {
    const hit = match(text);
    if (hit) return hit;
  }
  return null;
}
