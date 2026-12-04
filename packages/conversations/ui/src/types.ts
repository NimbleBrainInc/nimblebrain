export interface ConversationSummary {
  id: string;
  title?: string;
  preview?: string;
  createdAt?: string;
  updatedAt?: string;
  /**
   * A reply is still generating in this conversation, on any tab or device. The host adds it
   * to the rows it relays to this screen; the contract's own rows carry no host fact.
   */
  active?: boolean;
}

export interface ListResult {
  conversations: ConversationSummary[];
  /** Optional in the contract: an implementation MAY omit it. */
  totalCount?: number;
  nextCursor?: string | null;
}

export interface SearchMatch {
  snippet: string;
}

export interface SearchResultItem {
  id: string;
  title?: string;
  matches?: SearchMatch[];
}

export interface SearchResultData {
  results: SearchResultItem[];
}

export type FilterKey = "all" | "today" | "yesterday" | "week" | "earlier";

export interface DateGroup {
  label: string;
  items: ConversationSummary[];
}
