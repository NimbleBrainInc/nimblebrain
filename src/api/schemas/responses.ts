// ---------------------------------------------------------------------------
// REST response bodies for every JSON route the HTTP API serves.
//
// Each route builds its body as the named type below through `json<T>()`
// (`src/api/types.ts`), which does not compile without one, and
// `check:rest-responses` refuses any other way to write a JSON response. The web
// shell and the tests import these names, so a changed body fails the build at
// each consumer instead of drifting from a hand-written copy.
//
// This module imports nothing. `bun run codegen` emits it alone into
// `web/src/_generated/api/`, and an import would drag its module graph into the
// web tree. A type mirrored from a domain module (`FileRecord`, `PlacementEntry`,
// `TurnUsage`, …) is held to its source by `responses-drift-guard.ts`.
//
// Types only: responses are not validated at runtime. Request bodies are in
// `rest.ts`.
// ---------------------------------------------------------------------------

// ── Errors ──────────────────────────────────────────────────────────────────

/** The body of every `apiError` response. */
export interface ApiErrorBody {
  /** Machine-readable error code (snake_case). */
  error: string;
  /** Human-readable description. */
  message: string;
  /** Optional structured context. */
  details?: Record<string, unknown>;
}

// ── Shared shapes ───────────────────────────────────────────────────────────

/** Mirrors `OrgRole` (`src/identity/types.ts`). */
export type OrgRole = "admin" | "member";

/** Mirrors `WorkspaceRole` (`src/workspace/types.ts`). */
export type WorkspaceRole = "admin" | "member";

/** Mirrors `UserPreferences` (`src/identity/user.ts`). */
export interface UserPreferences {
  timezone?: string;
  locale?: string;
  theme?: string;
  /** The person's own model choice for conversations they start. */
  models?: { default?: string };
}

/**
 * Mirrors `PreferenceDefaults` (`src/platform/schemas/preferences.ts`): what
 * each preference resolves to for a person who has not set it.
 */
export interface PreferenceDefaults {
  timezone: string;
  locale: string;
  theme: "system" | "light" | "dark";
  model: string;
}

/** Mirrors `ModelSlots` (`src/runtime/types.ts`). */
export interface ModelSlots {
  default: string;
  fast: string;
}

/** Mirrors `ModelCost` (`src/model/catalog.ts`). USD per 1M tokens. */
export interface ModelCost {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  /** Rate cards for longer prompts, ascending by `aboveInputTokens`. */
  tiers?: ModelCostTier[];
}

/** Mirrors `ModelCostTier` (`src/model/catalog.ts`). */
export interface ModelCostTier {
  aboveInputTokens: number;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}

/** Mirrors `ModelLimits` (`src/model/catalog.ts`). */
export interface ModelLimits {
  context: number;
  output: number;
}

/** Mirrors `ModelCapabilities` (`src/model/catalog.ts`). */
export interface ModelCapabilities {
  toolCall: boolean;
  reasoning: boolean;
  attachment: boolean;
}

/** Mirrors `CatalogModel` (`src/model/catalog.ts`). */
export interface CatalogModel {
  id: string;
  provider: string;
  name: string;
  cost: ModelCost;
  limits: ModelLimits;
  capabilities: ModelCapabilities;
  modalities: { input: string[]; output: string[] };
  family?: string;
  knowledgeCutoff?: string;
  releaseDate?: string;
  deprecated?: boolean;
}

/** Mirrors `PlacementEntry` (`src/connectors/runtime/types.ts`). */
export interface PlacementEntry {
  serverName: string;
  /** Which slot this UI fills (e.g. "sidebar", "main", "settings"). */
  slot: string;
  /** ui:// resource URI served by the server. */
  resourceUri: string;
  /** Display priority within the slot (lower = higher). */
  priority: number;
  label?: string;
  icon?: string;
  /** Route path. Registers as /app/<path>. */
  route?: string;
  /** Workspace this placement belongs to (absent = global). */
  wsId?: string;
}

/** A file's record as the files contract answers it. Mirrors `FileRecord` (`src/files/types.ts`). */
export interface FileRecord {
  id: string;
  filename: string;
  mimeType: string;
  /** Known values: `image`, `document`, `data`, `font`, `other`. */
  kind: string;
  size: number;
  tags: string[];
  /** Known values: `chat`, `agent`, `app`, `manual`. */
  source: string;
  conversationId: string | null;
  runId: string | null;
  createdAt: string;
  description: string | null;
  folderId: string | null;
}

/** The limits a chat message's attachments are held to. */
export interface FileLimits {
  maxFileSize: number;
  maxTotalSize: number;
  maxFilesPerMessage: number;
}

/** Mirrors `TokenUsage` (`src/usage/types.ts`). */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  /** The portion of `cacheWriteTokens` written with a 1-hour TTL. */
  cacheWrite1hTokens?: number;
}

/** Mirrors `TurnUsage` (`src/runtime/types.ts`). */
export interface TurnUsage extends TokenUsage {
  model: string;
  llmMs: number;
  iterations: number;
}

/** A turn's usage as a response carries it: `costUsd` is derived at the API boundary. */
export interface ChatUsage extends TurnUsage {
  costUsd: number;
}

/** Mirrors an entry of `ChatResult.toolCalls` (`src/runtime/types.ts`). */
export interface ChatToolCall {
  id: string;
  /** The wire form the model called: bare `<source>__<tool>`. */
  name: string;
  input: Record<string, unknown>;
  output: string;
  ok: boolean;
  ms: number;
  /** Structured failure reason when `ok === false`. */
  errorReason?: string;
  /** The call did not run; it waited for guidance the model had not read yet. */
  held?: true;
}

// ── GET /v1/health ──────────────────────────────────────────────────────────

export interface HealthResponse {
  status: "ok";
}

// ── GET /jobs ───────────────────────────────────────────────────────────────

/** How a job's last run ended. Mirrors `JobOutcome` (`src/scheduling/types.ts`). */
export type JobOutcome = "ok" | "error" | "deadline" | "not_owner";

/**
 * One scheduler job, its slots folded together; it names no key, since a key
 * is a workspace id. Mirrors `JobSummary` (`src/scheduling/report.ts`).
 */
export interface JobSummary {
  name: string;
  exclusive: boolean;
  keyed: boolean;
  slots: number;
  running: number;
  worstOutcome: JobOutcome | null;
  failing: number;
  oldestLastEnd: string | null;
  earliestNextAt: string | null;
}

/** Every job the process's scheduler holds a slot of, one entry each, in registration order. */
export interface JobsResponse {
  jobs: JobSummary[];
}

// ── GET /v1/brand.js ────────────────────────────────────────────────────────

/** One typeface role as served. Mirrors `BrandFont` (`web/src/theme/brand.ts`). */
export interface BrandFontResponse {
  stack: string;
  family?: string;
  url?: string;
  weight?: string;
}

/**
 * The deployment's validated brand block, `{}` when none is configured: the
 * value `GET /v1/brand.js` assigns to `window.__NB_BRAND__`. Mirrors
 * `ResolvedBrand` (`web/src/theme/brand.ts`); each colour is a `[light, dark]`
 * hex pair.
 */
export interface BrandResponse {
  name?: string;
  homepageUrl?: string;
  logo?: {
    light?: string;
    dark?: string;
    mark?: string;
    raster?: string;
  };
  favicon?: string;
  defaultTheme?: "light" | "dark" | "system";
  colors?: Partial<Record<"primary" | "ring", readonly [light: string, dark: string]>>;
  fonts?: Partial<Record<"sans" | "heading" | "reading", BrandFontResponse>>;
}

// ── GET /v1/workspaces/:wsId/shell ───────────────────────────────────────────

export interface ShellResponse {
  placements: PlacementEntry[];
  eventsEndpoint: string;
}

// ── GET /v1/bootstrap ───────────────────────────────────────────────────────

export interface BootstrapWorkspace {
  id: string;
  name: string;
  /** The caller's role in this workspace. */
  role: WorkspaceRole;
  memberCount: number;
  connectorCount: number;
  /** The workspace's MCP endpoint, canonical form: `<publicOrigin>/mcp/<wsId>`. */
  mcpUrl: string;
  /**
   * Items nobody has read in this workspace's inbox. A count, not content:
   * the caller is a member of every workspace listed here, and the live
   * `notification.created` / `notification.read` frames carry it forward.
   */
  unread: number;
}

/** The runtime every turn runs on, when it brings its own model (`config.runsOn`). */
export interface RunsOnInfo {
  id: string;
  /** The name a person knows it by (`Claude Code`). */
  title: string;
  /** The plan it bills (`Claude Max`), when its agent said. */
  plan?: string;
  /** The model its turns run on (`Sonnet`), when its agent said. */
  model?: string;
  /** Whether its agent answered when the bootstrap asked. */
  reachable: boolean;
  /** When it did not: what is wrong and what to do. */
  problem?: string;
}

export interface BootstrapResponse {
  user: {
    id: string;
    email: string;
    displayName: string;
    orgRole: OrgRole;
    /** What the person has set; a preference they have not set is absent. */
    preferences: UserPreferences;
    /** What each preference they have not set falls back to. */
    preferenceDefaults: PreferenceDefaults;
  };
  /**
   * Every workspace the caller is a member of; never empty. Which one to open
   * is the URL's: bootstrap names none (ADR-0044).
   */
  workspaces: BootstrapWorkspace[];
  config: {
    /**
     * Whether this instance offers chat: true exactly when a plugin implements
     * the conversations contract. When false every chat route answers
     * `404 chat_disabled`, and the shell shows no chat surface.
     */
    chat: boolean;
    models: ModelSlots;
    configuredProviders: string[];
    /** What the caller's next conversation will be created with. */
    newConversationModel: string;
    /** The models this deployment offers, by provider, already filtered by policy. */
    availableModels: Record<string, CatalogModel[]>;
    maxIterations: number;
    maxInputTokens: number;
    maxOutputTokens: number;
    /** Attachment limits; absent when file context is off. */
    files?: FileLimits;
    /**
     * The runtime every turn runs on, when it brings its own model (a coding
     * agent's CLI on the person's subscription): the composer names it instead
     * of offering models no turn would use. Absent when turns run on the
     * models listed here.
     */
    runsOn?: RunsOnInfo;
  };
  version: string;
  buildSha: string | null;
}

// ── The finished turn ───────────────────────────────────────────────────────

/**
 * A finished chat turn: the `done` frame of
 * `GET /v1/workspaces/:wsId/conversations/:id/events`.
 */
export interface ChatResponse {
  response: string;
  conversationId: string;
  skillName: string | null;
  toolCalls: ChatToolCall[];
  stopReason: string;
  /** Same as `usage.inputTokens`. */
  inputTokens: number;
  /** Same as `usage.outputTokens`. */
  outputTokens: number;
  usage: ChatUsage;
}

// ── POST /v1/workspaces/:wsId/chat/start ─────────────────────────────────────

export interface ChatStartResponse {
  conversationId: string;
}

// ── POST /v1/workspaces/:wsId/conversations/:id/cancel ───────────────────────

export interface ChatCancelResponse {
  /** False when no turn was in flight. */
  cancelled: boolean;
}

// ── POST /v1/workspaces/:wsId/tools/call ─────────────────────────────────────

/** An MCP content block, typed as loosely as the MCP union allows. */
export interface ToolContentBlock {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface ToolCallResponse {
  content: ToolContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError: boolean;
}

// ── POST /v1/workspaces/:wsId/resources/read ─────────────────────────────────
//    GET  /v1/workspaces/:wsId/apps/:name/resources/* ─────────────────────────

/** An MCP `ReadResourceResult` entry. Exactly one of `text` or `blob` (base64) is set. */
export interface ResourceContents {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  _meta?: Record<string, unknown>;
}

/** The MCP `ReadResourceResult` shape. */
export interface ReadResourceResponse {
  contents: ResourceContents[];
  _meta?: Record<string, unknown>;
}

// ── POST /v1/workspaces/:wsId/resources ──────────────────────────────────────

export interface UploadResourceResponse {
  files: FileRecord[];
  /** One message per file that was refused; absent when none was. */
  errors?: string[];
}

// ── POST /v1/workspaces/:wsId/mcp-auth/initiate ──────────────────────────────
//    POST /v1/mcp-auth/initiate-identity ────────────────────────────────────

export interface OAuthInitiateResponse {
  /** Where to send the browser; null when the connector connected without a flow. */
  authorizationUrl: string | null;
}

// ── POST /v1/workspaces/:wsId/composio-auth/initiate ─────────────────────────
//    POST /v1/composio-auth/initiate-identity ────────────────────────────────

export interface ComposioInitiateResponse {
  /** Where to send the browser. */
  authorizationUrl: string;
  /** Set when an existing account was adopted; the URL is then the connectors page. */
  alreadyConnected?: true;
}

// ── POST /v1/auth/refresh, POST /v1/auth/logout ─────────────────────────────

export interface AuthOkResponse {
  ok: true;
}

// ── /.well-known/* (external MCP clients) ───────────────────────────────────

/** RFC 9728 Protected Resource Metadata for one workspace's `/mcp/<wsId>`. */
export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  bearer_methods_supported: string[];
}

/** RFC 8414 Authorization Server Metadata, passed through from the issuer unread. */
export type AuthorizationServerMetadata = Record<string, unknown>;

/** A well-known route's error body. These routes answer OAuth clients, not the shell. */
export interface WellKnownErrorBody {
  error: string;
  message?: string;
}

/** One public run key (RFC 8037 Ed25519), as the run key set publishes it. */
export interface RunPublicJwk {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  kid: string;
  alg: "EdDSA";
  use: "sig";
}

/**
 * The installation's run key set: the keys a turn's credentials are signed
 * with, read by a gateway to verify them (ADR-0057). Public halves only.
 */
export interface RunKeySetResponse {
  keys: RunPublicJwk[];
}

// ── /mcp (JSON-RPC answers sent before the MCP server runs) ─────────────────

export interface JsonRpcErrorBody {
  jsonrpc: "2.0";
  error: { code: number; message: string; data?: Record<string, unknown> };
  id: null;
}

/** `/mcp`'s answer to `tasks/get` or `tasks/cancel`, which the SDK does not route. */
export type McpTaskAnswer = { id: string | number } & (
  | { result: Record<string, unknown> }
  | { error: { code: number; message: string } }
);

export type McpTaskAnswerBody = { jsonrpc: "2.0" } & McpTaskAnswer;
