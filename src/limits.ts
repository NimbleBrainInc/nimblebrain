// --- Engine Hard Caps ---

/** Absolute ceiling on agentic iterations. Not configurable. */
export const MAX_ITERATIONS = 50;

/** Maximum characters in a tool result before truncation for the LLM. */
export const MAX_TOOL_RESULT_CHARS = 50_000;

// --- Runtime Defaults ---

export const DEFAULT_MAX_ITERATIONS = 25;
export const DEFAULT_MAX_INPUT_TOKENS = 500_000;
/**
 * Last-resort `maxOutputTokens` when the requested model isn't in the
 * synced catalog. Conservative because the unknown-model case usually
 * means a typo or a freshly-released model — sized to fit Haiku-class
 * models without surprising anyone. Real models go through the catalog.
 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;
/**
 * How many tools a run may carry in its list beside the kernel tools: a run
 * that declares its own `allowedTools` (a task) gets the tools that list names
 * only when kernel and named tools together fit it (`callToolSurface`). Every
 * other tool is called through nb__call_tool.
 */
export const DEFAULT_MAX_DIRECT_TOOLS = 30;

// --- Tasks ---

/**
 * Page size for `tasks__list`. A tenant's task count grows without
 * bound (one record per scheduled send), and an unpaged list is re-serialized
 * into the model's context on every call — at a few hundred records that is the
 * whole response budget, which is how a caller ends up silently working from a
 * partial view it believes is complete.
 *
 * Lives here rather than beside the schema because the connector handler needs the
 * value at runtime and the schema needs it at module load; importing it from
 * the schema module closes a cycle (TDZ at first call).
 */
export const TASKS_LIST_DEFAULT_LIMIT = 100;
export const TASKS_LIST_MAX_LIMIT = 500;
