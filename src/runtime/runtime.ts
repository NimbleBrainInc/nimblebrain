import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MetricsEventSink } from "../adapters/metrics-events.ts";
import { NoopEventSink } from "../adapters/noop-events.ts";
import { WorkspaceLogSink } from "../adapters/workspace-log-sink.ts";
import { registerJobNextRunGauge } from "../api/metrics.ts";
import type { ConversationStreamEvents, TurnFrame } from "../api/schemas/events.ts";
import { loadBrand } from "../brand/index.ts";
import { listedServerRecords } from "../catalogs/listed-records.ts";
import {
  RETRY_MS as PLAIN_ARTIFACT_RETRY_MS,
  plainConnectorRecords,
} from "../catalogs/plain-records.ts";
import { publishedServerRecords } from "../catalogs/published-records.ts";
import {
  type CatalogListings,
  createCatalogListings,
  noCatalogListings,
} from "../catalogs/reader.ts";
import { resolveCatalogs } from "../config/catalogs.ts";
import { isToolVisibleToRole, type ResolvedFeatures, resolveFeatures } from "../config/features.ts";
import { deriveOverridePath } from "../config/overrides.ts";
import { createPrivilegeHook, NoopConfirmationGate } from "../config/privilege.ts";
import { effectiveRunLimits, type ResolvedRunsConfig, resolveRunsConfig } from "../config/runs.ts";
import { resolveWorkspacesConfig } from "../config/workspaces.ts";
import { bindCatalogEntry } from "../connectors/catalog/binding.ts";
import { ConnectorCatalog } from "../connectors/catalog/catalog.ts";
import type { ConnectorCatalogIds } from "../connectors/catalog/connector-identity.ts";
import { getNimbleBrainHostMeta } from "../connectors/catalog/host-meta.ts";
import type { ServerDetail } from "../connectors/catalog/server-detail.ts";
import type { ConnectorCatalogEntry } from "../connectors/catalog/types.ts";
import { registerGatewayCredentialProviders } from "../connectors/gateways/transport-credential.ts";
import { bootAuditComposioAuthConfigs } from "../connectors/providers/composio/auth-config-audit.ts";
import { registerComposioCredentialProvider } from "../connectors/providers/composio/transport-credential.ts";
import { setConnectorsConfig } from "../connectors/providers/config.ts";
import {
  buildManagedConnectorRegistry,
  type ManagedConnectorRegistry,
} from "../connectors/providers/registry.ts";
import { registerSmitheryCredentialProvider } from "../connectors/providers/smithery/transport-credential.ts";
import {
  catalogTitleByServerName,
  namedUi,
  withCatalogUi,
} from "../connectors/runtime/catalog-ui.ts";
import { sanitizePlacements } from "../connectors/runtime/defaults.ts";
import { resolveHostLoopback, setHostLoopbackAlias } from "../connectors/runtime/host-loopback.ts";
import { setInBandAuthErrorsCatalog } from "../connectors/runtime/in-band-auth-errors.ts";
import { declareInstanceOAuthClients } from "../connectors/runtime/instance-oauth-clients.ts";
import { ConnectorLifecycleManager } from "../connectors/runtime/lifecycle.ts";
import {
  assertRuntimeSourceNamesReserved,
  serverNameFromRef,
  slugifyServerName,
} from "../connectors/runtime/paths.ts";
import {
  setConnectionRunningHandler,
  setSourceRecoveredHandler,
} from "../connectors/runtime/pending-auth-buffer.ts";
import type { ConnectorMcpDeps } from "../connectors/runtime/startup.ts";
import type {
  ConnectorInstance,
  ConnectorRef,
  PlacementDeclaration,
} from "../connectors/runtime/types.ts";
import {
  type ConnectorTeardownOutcome,
  uninstallWorkspaceConnector,
} from "../connectors/runtime/uninstall.ts";
import {
  CONVERSATIONS_CONTRACT,
  type ContractConversations,
  type ContractScope,
  conversationKey,
  createContractConversations,
  withRestHostFacts,
} from "../conversation/contract-store.ts";
import type { Message } from "../conversation/message.ts";
import {
  CONVERSATION_ID_RE,
  type Conversation,
  type ConversationAccessContext,
  type ConversationEventStore,
  type ConversationListResult,
  type CreateConversationOptions,
  type ListOptions,
  type StoredMessage,
} from "../conversation/types.ts";
import { DATASETS_CONTRACT, TABLE_PREVIEW_BYTES } from "../datasets/contract.ts";
import { createDatasetsLoader } from "../datasets/loader.ts";
import { AgentRuntimeError } from "../execution/agent-runtime-error.ts";
import { collectSchemaReads } from "../execution/call-tool.ts";
import {
  type AgentRuntimes,
  assertDefaultRuntimeNamed,
  createAgentRuntimes,
} from "../execution/registry.ts";
import type { AgentRuntime, RuntimeDescription } from "../execution/types.ts";
import { FILES_CONTRACT, filesServerEnv } from "../files/contract.ts";
import { createFilesHost, type FilesHost, type OwnerScope } from "../files/host.ts";
import { sweepIntakeSpool } from "../files/multipart.ts";
import { type RehydrateFiles, rehydrateUserResources } from "../files/rehydrate.ts";
import { DEFAULT_FILE_CONFIG, type FileConfig, READ_TEXT_BOUND } from "../files/types.ts";
import { fileIdToUri } from "../files/uri.ts";
import { generateTitle } from "../history/auto-title.ts";
import { compactConversationMessages, planCompaction } from "../history/compaction.ts";
import type { Complete, CompletionSource } from "../history/completion.ts";
import {
  collectSuppressedSkillNames,
  extractOperatorTurns,
  reconstructMessages,
} from "../history/event-reconstructor.ts";
import { estimateMessageTokens, estimateToolDescriptionTokens } from "../history/token-estimate.ts";
import {
  applyReasoningReplayPolicy,
  type WindowMessagesResult,
  windowMessages,
} from "../history/window.ts";
import type { HookReconcileDeps } from "../hooks/reconcile.ts";
import { ensureHooksOnRunning } from "../hooks/reconcile.ts";
import { readHookIdentity } from "../hooks/token.ts";
import {
  createResourceArgumentsResolver,
  FilesHostResourcesResolver,
  type RecordArgumentsGrant,
  TokenBucketRateLimit,
} from "../host-resources/index.ts";
import { IdentityConnectorStore } from "../identity/connector-store.ts";
import { IdentityContext } from "../identity/context.ts";
import type { InstanceConfig } from "../identity/instance.ts";
import { loadInstanceConfig, missingInstanceConfigError } from "../identity/instance.ts";
import { requireRequestIdentity, resolveRequestOwnerId } from "../identity/owner.ts";
import type { IdentityProvider, UserIdentity } from "../identity/provider.ts";
import { createIdentityProvider } from "../identity/provider.ts";
import { DevIdentityProvider } from "../identity/providers/dev.ts";
import { skillsOffIn } from "../identity/skills-off-store.ts";
import { effectiveTimezone, resolveOperatorTimezone } from "../identity/timezone.ts";
import { UserStore } from "../identity/user.ts";
import {
  forgetLifecycleBinding,
  type LifecycleSourceLike,
  lifecycleBindingFor,
  lifecycleContractWarnings,
  resetLifecycleBindings,
  snapshotLifecycleBinding,
  type WireLifecycle,
} from "../lifecycle/bindings.ts";
import type { LifecycleNotifyDeps } from "../lifecycle/notify.ts";
import {
  forgetReadyNotification,
  notifyReadyOnRunning,
  resetReadyNotifications,
} from "../lifecycle/notify.ts";
import type { LifecycleBinding } from "../lifecycle/types.ts";
import {
  getModelByString,
  getProviderFromModel,
  isModelAllowed,
  isModelInPolicy,
  localCatalogModels,
  setConfiguredModels,
} from "../model/catalog.ts";
import { defaultModelFor, FALLBACK_DEFAULT_MODEL } from "../model/default-model.ts";
import { MODEL_GATEWAY_BUDGET_ACCOUNT } from "../model/gateway-refusal.ts";
import { ModelAuthError } from "../model/model-auth.ts";
import { ModelCallError } from "../model/model-call-error.ts";
import { isQualifiedModelId, requireQualifiedModelId } from "../model/model-id.ts";
import {
  assertProvidersConfig,
  MODEL_PROVIDER_KEY_ENV,
  MODEL_PROVIDERS,
  type ProviderEndpoint,
  providerEndpoints,
  providerModelAllowlists,
} from "../model/registry.ts";
import { type ModelSlot, parseModelSlotRef } from "../model/slots.ts";
import { type ResolvedPollConfig, resolvePollConfig } from "../notifications/poll-config.ts";
import { positionOutbox } from "../notifications/position.ts";
import type { TaskEventAnswer, TaskEventOffer } from "../notifications/routes.ts";
import { NotificationStore } from "../notifications/store.ts";
import type { NotificationsDeclaration } from "../notifications/types.ts";
import { notificationEffectiveLevel, notificationPresentation } from "../notifications/types.ts";
import { registerBuiltinCredentialProviders } from "../oauth/minted-credential-provider.ts";
import { publicOrigin } from "../oauth/public-origin.ts";
import { requestIdentityAttrs, withSpan } from "../observability/index.ts";
import { log } from "../observability/log.ts";
import {
  dispatchUnattended,
  type UnattendedDispatchOptions,
  type UnattendedDispatchResult,
} from "../orchestrator/index.ts";
import {
  ADMIT_ALL,
  type AdminToolCall,
  adminToolDenial,
  adminToolsContractWarnings,
  auditArguments,
  filterAdmittedTools,
  isAdminToolAllowed,
  isDeclaredAdminTool,
  parseAdminToolsDeclaration,
  type ToolAdmission,
} from "../permissions/admin-tools.ts";
import { hostOnlyToolDenial, isHostOnlyTool } from "../permissions/host-only-tools.ts";
import {
  type DoorCaller,
  kernelToolDenial,
  refusedAtDoor,
  type ToolRequirements,
} from "../permissions/kernel-requirement.ts";
import {
  isDisallowed,
  type PermissionOwner,
  PermissionStore,
} from "../permissions/permission-store.ts";
import type {
  AboutAgentRuntime,
  AboutBudgetedRuns,
  AboutModelGateway,
  AboutOutput,
  AboutProbe,
} from "../platform/schemas/about.ts";
import { isTaskForbiddenSkillTool } from "../platform/skills/source.ts";
import { type BoundServer, startBoundServers, stopBoundServers } from "../plugins/bound-servers.ts";
import { checkConfiguredPlugins, type ResolvedPlugins } from "../plugins/index.ts";
import { personalPluginsOnIn } from "../plugins/installed/grants.ts";
import {
  boundConnectorOf,
  connectionOf,
  createPluginRecordStore,
  type InstalledPluginRecord,
  type OwnerInstalls,
  type PluginOwner,
  type PluginRecordStore,
  sameOwner,
  serverRecordsOf,
} from "../plugins/installed/record.ts";
import { withoutUnloadable } from "../plugins/loads.ts";
import type {
  AppStateInfo,
  CallToolInfo,
  FocusedAppInfo,
  Layer3SkillEntry,
  PromptAppInfo,
  UserPrefs,
} from "../prompt/compose.ts";
import { appInstructionsBody, composeSystemSegments } from "../prompt/compose.ts";
import { renderUnattendedPrompt } from "../prompt/unattended-work.ts";
import type { RunConsents } from "../providers/consent/types.ts";
import type { WorkQueue } from "../providers/queue/types.ts";
import { textContent } from "../run/content-helpers.ts";
import type { AdminToolCallPayload } from "../run/events.ts";
import type {
  ConnectorSkillCandidate,
  ContextAssembledPayload,
  ContextAssembledSource,
  EventSink,
  RunConfig,
  RunEvent,
  RunHooks,
  RunResult,
  SkillsLoadedPayload,
  ThinkingEffort,
  ToolResult,
  ToolRouter,
  ToolSchema,
} from "../run/types.ts";
import { CONNECTOR_SKILL_SYNTHETIC, SKILL_ACTIVATED_SYNTHETIC } from "../run/types.ts";
import { createScheduler } from "../scheduling/scheduler.ts";
import type { JobHandle, Scheduler } from "../scheduling/types.ts";
import {
  type ActivatableSkill,
  collectActivatableSkills,
  toCatalogEntries,
} from "../skills/catalog.ts";
import {
  CONNECTOR_SKILLS_SUBDIR,
  type ConnectorOverlayInfo,
  listConnectorOverlays,
  readConnectorSkillCandidates,
  readPersonalConnectorSkillCandidates,
} from "../skills/connector-skill-store.ts";
import {
  CONNECTOR_INSTRUCTIONS_SKILL,
  connectorSkillManifestName,
  connectorToolAffinity,
  type DiscoveredSkill,
  disambiguateSkillNames,
  discoveredSkillFromEntry,
  hydrateSkill,
  PUBLISHED_SKILL_SCOPE,
  type PublishedSkillInfo,
  parseConnectorSkillName,
  parseSkillMarkdown,
  publishedSkillInfo,
  reportUnmatchedToolAffinity,
  synthesizeConnectorSkill,
  withoutReservedSkillNames,
} from "../skills/connector-skills.ts";
import {
  loadBuiltinSkills,
  loadCoreSkills,
  loadScopedSkills,
  loadSkillDir,
  loadSystemPluginSkills,
  mergeScopedSkills,
  parseSkillFile,
  partitionSkills,
} from "../skills/loader.ts";
import {
  loadManagedPoolSkills,
  managedSkillPlugin,
  managedSkillRoots,
} from "../skills/managed-skills.ts";
import { type SkillMatch, SkillMatcher } from "../skills/matcher.ts";
import { partitionSkillsByRole } from "../skills/select.ts";
import {
  listedSkillFiles,
  parseSkillEntry,
  type SkillEntry,
  verifySkillEntrypoint,
} from "../skills/skills-extension.ts";
import { approxTokens } from "../skills/tokens.ts";
import { MAX_SKILL_BODY_CHARS, truncateMarkdownToBudget } from "../skills/truncate.ts";
import type { Skill, SkillBodyLoad } from "../skills/types.ts";
import { captureAutomationCreated } from "../telemetry/automation.ts";
import { TelemetryManager } from "../telemetry/manager.ts";
import { PostHogEventSink } from "../telemetry/posthog-sink.ts";
import { type BuiltinSources, createBuiltinSources } from "../tools/builtin-sources.ts";
import {
  type ConnectorPort,
  connectorPortForSource,
  stopAllToolSurfaceWatches,
  stopWatchingToolSurface,
  watchToolSurface,
} from "../tools/connector-surface.ts";
import {
  type CredentialStore,
  requireCredentialStore,
  setCredentialStore,
} from "../tools/credential-store.ts";
import {
  createCredentialStore,
  registerBuiltinCredentialStoreBackends,
} from "../tools/credential-store-backend.ts";
import { registerCredentialTransportCredentialProvider } from "../tools/credential-transport-credential.ts";
import {
  CONTRACT_SOURCE_NAMES,
  isIdentitySource,
  personalConnectorWireName,
} from "../tools/identity-sources.ts";
import { kernelToolAnswersPerAction, kernelToolRequirements } from "../tools/in-process-app.ts";
import {
  resolveInstanceCredentialRefs,
  type WithCredentialRefs,
} from "../tools/instance-credentials.ts";
import { McpSource } from "../tools/mcp-source.ts";
import { adoptExistingInstalls } from "../tools/plugin-adopt.ts";
import { ungrantedPluginGuidance } from "../tools/plugin-request.ts";
import {
  type RequiredReconcileResult,
  reconcileRequiredPlugins,
  scheduleRequiredReconcile,
} from "../tools/plugin-required.ts";
import { SharedSourceRef, type ToolRegistry } from "../tools/registry.ts";
import { isReservedResourceScheme, readableRecordTemplates } from "../tools/resource-schemes.ts";
import {
  announceResourceListChangedFor,
  relayIdentitySourceNotifications,
} from "../tools/server-notifications.ts";
import { callToolSurface, FILES_READ, suggestedTools } from "../tools/surfacing.ts";
import {
  createSystemTools,
  READ_RESOURCE_TOOL,
  RECORD_READ_MAX_CHARS,
} from "../tools/system-tools.ts";
import {
  runToolFilter,
  toolNameMatchesPattern,
  unmatchedAllowedTools,
} from "../tools/tool-pattern.ts";
import type { ResourceData, Tool, ToolSource } from "../tools/types.ts";
import { toToolSchema } from "../tools/types.ts";
import { isUnattendedForbiddenTool } from "../tools/unattended-policy.ts";
import { ledgerUsageByRun } from "../usage/aggregate.ts";
import { callCostUsd, resolveRates } from "../usage/cost.ts";
import { createProcessLedger, type UsageLedger } from "../usage/ledger.ts";
import { clearUsageLedger, recordLlmCall, setUsageLedger } from "../usage/record.ts";
import { createToolUsageTally } from "../usage/tool-report.ts";
import type { RunToolUsage, TokenUsage } from "../usage/types.ts";
import { can } from "../workspace/authz.ts";
import { assertWorkspaceRootExists, WorkspaceContext } from "../workspace/context.ts";
import { schedulePurgeReconcile } from "../workspace/purge-reconcile.ts";
import type { Workspace } from "../workspace/types.ts";
import {
  WorkspaceNotFoundError,
  WorkspaceStore,
  type WorkspaceTombstone,
} from "../workspace/workspace-store.ts";
import { taskRunUrl } from "../workspace/workspace-url.ts";
import { createRunAdmission, type RunAdmission } from "./admission.ts";
import { createCallingUserResolver } from "./calling-user.ts";
import { chatResponseBody } from "./chat-response.ts";
import {
  type ConversationCarry,
  conversationCarry,
  matchConversation,
} from "./conversation-carry.ts";
import {
  BudgetNeedsGatewayError,
  BudgetNeedsGrantsError,
  type BudgetTerm,
  ChatDisabledError,
  ConversationAccessDeniedError,
  ConversationNotFoundError,
  ConversationWorkspaceAccessDeniedError,
  DeclaredSkillsUnavailableError,
  DeclaredToolsUnavailableError,
  ModelNotAllowedError,
  RunInProgressError,
  WorkspaceMembershipRevokedError,
} from "./errors.ts";
import { IdentityToolRouter } from "./identity-tool-router.ts";
import { assertRunLabels } from "./labels.ts";
import { warnOfLegacyData } from "./legacy-data.ts";
import {
  type GatewayProviders,
  type ModelGatewayAccess,
  watchGatewayProviders,
} from "./model-gateway-providers.ts";
import { PlacementRegistry, placementRouteKey } from "./placement-registry.ts";
import {
  callMayUseTool,
  getRequestContext,
  type RequestContext,
  runForNoOne,
  runWithRequestContext,
} from "./request-context.ts";
import { type BufferedRunEvent, RunBus } from "./run-bus.ts";
import { createRunConsentLedger, openRunConsents, type RunConsentLedger } from "./run-consent.ts";
import { type RunDeadline, runDeadline } from "./run-deadline.ts";
import {
  createRunKey,
  generateRunKeyRing,
  parseRunKeyRing,
  RUN_KEY_CREDENTIAL,
  type RunKey,
  RunKeyError,
} from "./run-key.ts";
import { scheduleRunRetention } from "./run-retention.ts";
import type {
  DeclaredSkill,
  RunComposition,
  RunConversationBinding,
  RunHandle,
  RunSpec,
  SkillDelivery,
  UserResourceLinkPart,
  UserTextPart,
} from "./run-spec.ts";
import {
  createRunWorker,
  type RunNotice,
  type RunOutcome,
  type RunWorker,
  TASKS_CONTRACT,
} from "./run-worker.ts";
import { buildSkillsLoadedPayload, collectLoadedSkills } from "./skills-loaded-payload.ts";
import { createSpendBalances, type SpendBalances, type SpendHold } from "./spend.ts";
import { isStreamedRunEvent } from "./turn-stream.ts";
import type {
  ChatRequest,
  ChatResult,
  ModelSlots,
  RuntimeConfig,
  TaskRequest,
  TaskResult,
  TurnUsage,
} from "./types.ts";
import {
  createWorkspaceRegistry,
  type ProcessInventoryEntry,
  startWorkspaceConnectors,
  type WorkspaceToolGate,
} from "./workspace-runtime.ts";

const DEFAULT_WORK_DIR = join(homedir(), ".nimblebrain");

import { DEFAULT_MAX_INPUT_TOKENS, DEFAULT_MAX_ITERATIONS } from "../limits.ts";
import { completeOnRuntime } from "./aux-run.ts";
import { resolveMaxOutputTokens } from "./resolve-max-output-tokens.ts";
import { resolveMessageBudget } from "./resolve-message-budget.ts";
import { resolveThinking } from "./resolve-thinking.ts";
import { tokenEstimateCorrection } from "./token-estimate-correction.ts";
import { isToolEligible } from "./tool-eligibility.ts";
import { foldVolatileHead, sendTurnContext } from "./turn-context.ts";
import { openWorkQueue } from "./work-queue.ts";

/**
 * Apply one clearable config field: `undefined` leaves it alone, `null` clears
 * it back to the platform default, anything else sets it.
 *
 * Shared by every clearable config field so a clear can't be honored on one
 * and dropped on another.
 */
function applyClearable<T>(current: T | undefined, patched: T | null | undefined): T | undefined {
  return patched === undefined ? current : (patched ?? undefined);
}

/** One log read feeds both calibration and the resumed history projection. */
async function calibrationForConversation(
  binding: RunConversationBinding | undefined,
  model: string,
): Promise<{ recordedHistory?: StoredMessage[]; estimateCorrection: number }> {
  if (!binding?.resumed) return { estimateCorrection: 1 };
  const events = await binding.store.readEvents(binding.conversation.id);
  return {
    recordedHistory: reconstructMessages(events),
    estimateCorrection: tokenEstimateCorrection(events, model),
  };
}

/**
 * What the conversation carries into this run. A new conversation has no
 * recorded history yet, so its opening message is all of it.
 */
function carryOf(
  recordedHistory: StoredMessage[] | undefined,
  opening: StoredMessage,
): ConversationCarry {
  return conversationCarry(recordedHistory ?? [opening]);
}

/**
 * Append a run's opening message to its conversation. A resumed conversation's
 * last run may have no end: the process that ran it died mid-turn. This turn
 * holds the conversation, so that run is not running; it is closed as
 * interrupted before this turn's message.
 */
async function appendOpeningMessage(
  binding: RunConversationBinding,
  message: StoredMessage,
): Promise<void> {
  if (binding.resumed) await closeInterrupted(binding.store, binding.conversation.id);
  await binding.store.append(binding.conversation, message);
}

/**
 * Close a conversation's interrupted last run. A failure leaves the run open
 * (it still reads as interrupted to every reader) and is logged, never thrown:
 * it must not stop the turn or the read that asked.
 */
async function closeInterrupted(
  store: ConversationEventStore,
  conversationId: string,
  idle?: () => boolean,
): Promise<void> {
  try {
    if (await store.closeInterruptedRun(conversationId, idle)) {
      log.info("[conversations] closed an interrupted run", { conversationId });
    }
  } catch (err) {
    log.warn("[conversations] could not close an interrupted run", {
      conversationId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Refuse to start on a configured model id that is not `provider:model`.
 *
 * The CLI loader's schema already refuses one in `nimblebrain.json`; this is
 * the same rule for a config handed to `Runtime.start` in code, which no schema
 * sees. Checked after credential references resolve, since any string here may
 * have been one.
 */
function assertQualifiedModelConfig(config: Pick<RuntimeConfig, "models" | "modelPolicy">): void {
  for (const [slot, model] of Object.entries(config.models ?? {})) {
    if (typeof model === "string") requireQualifiedModelId(model, `models.${slot}`);
  }
  for (const model of config.modelPolicy?.allowed ?? []) {
    requireQualifiedModelId(model, "modelPolicy.allowed entry");
  }
}

/**
 * Warn about a configured slot the org's own policy forbids.
 *
 * A config file can strand a slot the way `set_model_config` cannot: it
 * is written by hand, so nothing validates it against the policy beside it.
 *
 * Reported rather than refused — a deployment that boots with an error it can
 * act on beats one that will not start, and the resolution stays deterministic
 * either way. Read through the runtime's own slot reader so this cannot
 * disagree with the model a turn actually uses.
 */
function reportStrandedSlots(rt: Runtime, allowed: string[] | undefined): void {
  if (!allowed || allowed.length === 0) return;
  for (const [slot, model] of Object.entries(rt.configuredModelSlots())) {
    if (isModelInPolicy(model, allowed)) continue;
    log.error("[runtime] configured model slot is outside this org's model policy", {
      slot,
      model,
      allowed,
      effect: "turns resolve to this model while the picker excludes it",
    });
  }
}

/**
 * The `RuntimeConfig` fields `Runtime.start` reads before the credential store
 * exists: the store lives under `workDir`, is chosen by `secrets`, and audits
 * through the sink `events`, `logging` and `telemetry` build. None of them can
 * be a credential reference, because nothing could resolve it yet.
 */
type PreStoreConfigKey = "workDir" | "secrets" | "telemetry" | "logging" | "events";

/**
 * `RuntimeConfig` as a caller declares it: a credential reference admitted
 * wherever the runtime resolves one at boot (`resolveInstanceCredentialRefs`),
 * which is every string outside the pre-store fields.
 */
export type DeclaredRuntimeConfig = Pick<RuntimeConfig, PreStoreConfigKey> &
  WithCredentialRefs<Omit<RuntimeConfig, PreStoreConfigKey>>;

/**
 * The installation's run key, read or made at boot: every installation runs a
 * worker, which checks a connection credential signed with it, so there is
 * always one.
 *
 * - `secrets.runKeyEnv` named: that variable is the only source. A managed
 *   deployment delivers the key from its secret manager into the environment,
 *   as it does every per-tenant key, and a stored copy would be a second value
 *   nobody rotates. Named but unset is a deployment that asked for a key and
 *   did not get one, so the runtime refuses to start rather than start without
 *   it.
 * - Otherwise the instance secret {@link RUN_KEY_CREDENTIAL}, and when none is
 *   stored, a key made now and stored there through the configured store (a
 *   sealing backend holds it sealed), so a later boot reuses it and a local
 *   install with a worker beside it starts under any identity provider. Only
 *   the `kid` is logged.
 *
 * A key that is present either opens and parses or the runtime refuses to
 * start: a sealed value that does not open throws on `reveal()` (ADR-0035),
 * and a malformed ring throws in the parse, so no key is served that this
 * runtime cannot sign with.
 */
async function runKey(
  store: CredentialStore,
  config: Pick<RuntimeConfig, "runs" | "secrets">,
): Promise<RunKey> {
  const ringJson = await readRunKeyRingJson(store, config.secrets?.runKeyEnv);
  if (ringJson !== null) return runKeyFromRing(ringJson, config);
  const { value, kid } = generateRunKeyRing();
  await store.put({ kind: "instance" }, RUN_KEY_CREDENTIAL, value);
  log.info("[run-key] made and stored the installation's run key for its worker", { kid });
  return runKeyFromRing(value, config);
}

function runKeyFromRing(ringJson: string, config: Pick<RuntimeConfig, "runs">): RunKey {
  return createRunKey({
    ring: parseRunKeyRing(ringJson),
    issuer: publicOrigin(),
    // The operator's wall-clock ceiling on a run is the longest turn this
    // installation allows; a model credential outlives it by the leeway only.
    maxRunMs: resolveRunsConfig(config.runs).maxRunDurationMs,
  });
}

/**
 * The run key's JWK Set as text, from the named environment variable or the
 * instance secret, or `null` when no variable is named and no secret is stored.
 * Errors name the variable, never its value.
 */
async function readRunKeyRingJson(
  store: CredentialStore,
  envName: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  if (envName !== undefined) {
    const value = env[envName]?.trim();
    if (!value) {
      throw new RunKeyError(`secrets.runKeyEnv names ${envName}, which holds no run key`);
    }
    return value;
  }
  const stored = await store.get({ kind: "instance" }, RUN_KEY_CREDENTIAL, {
    caller: "runtime",
    purpose: "run key",
  });
  return stored ? stored.reveal() : null;
}

/**
 * The plugins the instance runs, checked (`checkConfiguredPlugins`), without any that reads
 * files while files are off (`withoutUnloadable`). Null with every plugin turned off.
 */
function instancePlugins(config: RuntimeConfig, workDir: string): ResolvedPlugins | null {
  const configured = checkConfiguredPlugins(config.plugins, {
    workDir,
    ...(config.configPath ? { configPath: config.configPath } : {}),
  });
  return configured && withoutUnloadable(configured, FILES_CONTRACT);
}

/** Where each enabled system plugin lives. */
function systemPluginRoots(resolved: ResolvedPlugins | null): string[] {
  return (resolved?.plugins ?? []).filter((plugin) => plugin.system).map((plugin) => plugin.root);
}

/** One row of the tasks contract's `list`, as a route target, or null when it names no task. */
function ownTaskOf(row: unknown): { id: string; name: string; eventScheduled: boolean } | null {
  const task = row as { id?: unknown; name?: unknown; scheduleType?: unknown } | null;
  if (typeof task?.id !== "string") return null;
  return {
    id: task.id,
    name: typeof task.name === "string" ? task.name : task.id,
    eventScheduled: task.scheduleType === "event",
  };
}

/** What a run's outcome reads as on `automation.run_completed`. */
function runStatusOf(outcome: RunOutcome): string {
  switch (outcome.stopReason) {
    case "complete":
      return "success";
    case "cancelled":
      return "cancelled";
    case "timeout":
    case "max_iterations":
      return "timeout";
    case "not_started":
      return "skipped";
    default:
      return "failure";
  }
}

const RUN_TRIGGER_TELEMETRY: Readonly<Record<string, string>> = {
  scheduled: "schedule",
  manual: "manual",
  event: "event",
};

/**
 * An unattended run that ended, on an identified deployment: its outcome,
 * never its output. `run_id` joins it to the run's `agent.chat_*` and
 * `tool.called`, which carry its steps.
 */
function captureUnattendedRunEnded(
  runtime: Pick<Runtime, "getTelemetryManager">,
  wsId: string,
  ownerId: string,
  run: { runId: string; outcome: RunOutcome; trigger?: string },
): void {
  const { outcome } = run;
  const duration = Date.parse(outcome.endedAt) - Date.parse(outcome.startedAt);
  runtime.getTelemetryManager().captureAbout(
    "automation.run_completed",
    {
      status: runStatusOf(outcome),
      trigger: (run.trigger && RUN_TRIGGER_TELEMETRY[run.trigger]) ?? "none",
      run_id: run.runId,
      ...(Number.isFinite(duration) ? { duration_ms: duration } : {}),
      // An incomplete cost (a call no rates were known for) is left out, never
      // reported as a lower figure.
      ...(!outcome.unpricedCalls && outcome.stopReason !== "not_started"
        ? { cost_usd: outcome.costUsd }
        : {}),
    },
    { userId: ownerId, workspaceId: wsId },
  );
}

function resolveWorkDir(config: Pick<RuntimeConfig, "workDir">): string {
  if (config.workDir) return config.workDir;
  // Hard guard: under `bun test` (NODE_ENV=test is set automatically by the
  // bun test runner), defaulting to `~/.nimblebrain` would pollute the
  // developer's real workdir with test conversations / workspaces / connectors.
  // Force every test to pass an explicit (typically tmpdir-based) workDir.
  // Without this, a test that forgets `workDir` silently writes echo-model
  // conversations into the user's dev environment and they show up in the
  // real app's conversations tab.
  if (process.env.NODE_ENV === "test") {
    throw new Error(
      "Runtime.start({}) called without `workDir` under bun test. " +
        "Pass an explicit tmpdir-based workDir to avoid polluting the developer's ~/.nimblebrain. " +
        "Example: workDir: join(tmpdir(), 'nb-test-' + Date.now()).",
    );
  }
  return DEFAULT_WORK_DIR;
}

function globalSkillDir(config: RuntimeConfig): string {
  return join(resolveWorkDir(config), "skills");
}

/** Multi-event sink that fans out to multiple sinks. */
class MultiEventSink implements EventSink {
  constructor(private sinks: EventSink[]) {}
  emit(event: RunEvent): void {
    for (const sink of this.sinks) sink.emit(event);
  }
}

/** What {@link Runtime.deleteWorkspace} did. */
export interface WorkspaceDeleteResult {
  /** `false` when no live workspace had the id (unknown, or already deleted). */
  deleted: boolean;
  /** When the purge is due; restorable until then. Present when `deleted`. */
  purgeAt?: string;
  /** The purge, when the retention window is 0 and it ran at once. */
  purge?: WorkspacePurgeResult;
}

/** What {@link Runtime.purgeWorkspace} did. */
export interface WorkspacePurgeResult {
  /** `true` once nothing of the workspace is left; `false` leaves its tombstone for the next pass. */
  purged: boolean;
  /** One entry per connector the workspace held, in teardown order. */
  connectors: ConnectorTeardownOutcome[];
  /**
   * What each bound contract's `delete_workspace` answered it removed, by contract and kind
   * (`contracts/host-context/CONTEXT.md` §10). Empty when the purge stopped at a plugin.
   */
  removed: Record<string, Record<string, number>>;
  /** Why the purge stopped, when it did: a plugin's `delete_workspace` failed, or the kernel's own removal. */
  error?: string;
}

/** A deleted workspace as an admin sees it. */
export interface DeletedWorkspaceRow {
  workspaceId: string;
  /** `null` once a purge has removed the record. */
  workspaceName: string | null;
  memberCount: number;
  deletedAt: string;
  deletedBy: string | null;
  /** When the purge is (or was) due. */
  purgeAt: string;
  /** Whether {@link Runtime.restoreWorkspace} would bring it back now. */
  restorable: boolean;
}

/** What {@link Runtime.restoreWorkspace} did. */
export type WorkspaceRestoreResult =
  | { restored: true; workspace: Workspace }
  | { restored: false; reason: "not_found" | "purging" };

/**
 * How long `shutdown` waits for the scheduler's runs in flight to settle
 * before it stops the services they use. Inside the server's 10 s shutdown
 * bound, leaving it room for the rest of the shutdown.
 */
const SCHEDULER_STOP_GRACE_MS = 5_000;

/**
 * The deadline of one binding's `delete_workspace` in a purge: it removes everything a
 * plugin holds for a workspace, so it is given minutes, inside the purge job's own
 * deadline. The call is idempotent, so one that passes it is made again next pass.
 */
const PURGE_CALL_DEADLINE_MS = 5 * 60_000;

/** The tasks contract's `offer_event` answer (`$defs/offer_event_output`). */
type OfferEventAnswer =
  | { accepted: true; notices?: RunNotice[] }
  | {
      accepted: false;
      outcome: "skipped" | "denied";
      classification: string;
      reason: string;
      notices?: RunNotice[];
    };

/**
 * What narrows who may call a connector's tools: the catalog's `adminTools`,
 * and the lifecycle handlers its server binds, which only the host may call.
 */
interface ConnectorGates {
  adminTools?: ConnectorCatalogEntry["adminTools"];
  lifecycle?: LifecycleBinding;
}

/**
 * A person's own skills (`users/<userId>/skills/`), less the ones they turned
 * off in `wsId` (ADR-0072). `wsId` null keeps them all.
 */
function loadUserTierSkills(workDir: string, userId: string, wsId: string | null): Skill[] {
  const skills = loadScopedSkills(join(workDir, "users", userId, "skills"), "user");
  if (!wsId) return skills;
  const off = skillsOffIn(workDir, userId, wsId);
  return off.size === 0 ? skills : skills.filter((s) => !off.has(s.manifest.name));
}

export class Runtime {
  /** The agent runtimes runs execute on (`execution` in `nimblebrain.json`). */
  private agentRuntimes: AgentRuntimes;
  private skillMatcher: SkillMatcher;
  private config: RuntimeConfig;
  private contextSkills: Skill[];
  private hooks: RunHooks;
  private defaultEvents: EventSink;
  private lifecycle: ConnectorLifecycleManager;
  private placementRegistry: PlacementRegistry;
  private telemetryManager: TelemetryManager;
  /** This runtime's own ledger handle, so `shutdown` releases only its own. */
  private usageLedger?: UsageLedger;
  private _features: ResolvedFeatures;
  private _instanceConfig: InstanceConfig | null;
  /**
   * The host alias loopback URLs are dialed through on a local install, or
   * null (ADR-0065). Set once at start; see `connectors/runtime/host-loopback.ts`.
   */
  private _hostLoopback: string | null = null;
  private _userStore: UserStore;
  /** The operator's default timezone for people's profiles (`NB_TIMEZONE`, else UTC), read once. */
  private readonly _operatorTimezone = resolveOperatorTimezone(process.env.NB_TIMEZONE);
  private _workspaceStore: WorkspaceStore;
  private _permissionStore: PermissionStore | null = null;
  private _credentialStore: CredentialStore | null = null;
  /** The installation's run key; see {@link getRunKey}. */
  private readonly _runKey: RunKey;
  /** Which providers the model gateway serves, when there is one (`watchGatewayProviders`). */
  private _gatewayProviders: GatewayProviders | null = null;
  private _managedConnectorRegistry: ManagedConnectorRegistry | null = null;
  /** The configured catalogs' listings, which Browse reads; see {@link getCatalogListings}. */
  _catalogListings: CatalogListings = noCatalogListings();
  /** Installed-plugin records, per owner; see {@link getPluginRecords}. */
  private _pluginRecords: PluginRecordStore | null = null;
  /** Server records an install in progress connects with, before its record is written, by owner. */
  private _pendingServerRecords: Array<{
    owner: PluginOwner;
    address: string;
    detail: ServerDetail;
  }> = [];
  private _identityProvider: IdentityProvider;
  /** Getter for the current request identity — reads from AsyncLocalStorage. */
  _getIdentity: () => UserIdentity | null = () => null;
  /** Getter for the current request workspace ID — reads from AsyncLocalStorage. */
  _getWorkspaceId: () => string | null = () => null;
  /** Per-workspace ToolRegistry instances — each workspace gets its own scoped registry. */
  private _workspaceRegistries: Map<string, ToolRegistry>;
  /**
   * Settles when `start()` has finished assembling the runtime: the workspace
   * registries and their connectors, the lifecycle instances seeded over them,
   * and self-heal bound to them. Until then `_workspaceRegistries` is the empty
   * map the constructor received, and a run would be composed over a stand-in
   * registry holding only `nb` — no connectors, no installed apps — and report
   * the workspace's connectors as missing.
   *
   * The run doors (`startRun`, `dispatchUnattended`) wait on it. Nothing reaches
   * them over HTTP before `start()` returns, but the sources started inside
   * `start()` (the notifications dispatcher) run their timers from the
   * moment they are created. The run worker starts last, after this barrier's
   * dependencies are in place.
   */
  private readonly _bootReady = bootBarrier();
  // Protected sources are captured in start() and passed to startWorkspaceConnectors directly.
  /** The system source ("nb") — shared across workspace registries. */
  _systemSource: ToolSource | null;
  /**
   * All platform sources: the kernel's in-process apps (files, tasks, …) and
   * every bound plugin server (conversations). The WHOLE set — used for
   * placements, identity-source resolution (`getIdentitySource`), and listing
   * identity tools. NOT what workspace registries get; see `_workspaceSources`.
   */
  private _platformSources: ToolSource[] = [];
  /**
   * The servers the instance's plugins bind to contracts this kernel consumes,
   * by contract. Empty when every plugin is turned off.
   */
  private _boundServers: ReadonlyMap<string, BoundServer> = new Map();
  /**
   * The conversation store over the bound conversations contract, or null when
   * no plugin binds it. Chat is on exactly when this is set (ADR-0076).
   */
  private _conversations: ContractConversations | null = null;
  /**
   * Platform sources MINUS the kernel identity sources (conversations, …).
   * This is what workspace registries are composed from, so an identity source
   * is unreachable through the workspace door — a `ws_<id>-conversations` name
   * fails closed because the source genuinely isn't in the registry. Identity
   * sources reach the user only through the identity door.
   */
  private _workspaceSources: ToolSource[] = [];
  /** Where the enabled system plugins live: their `skills/` join the core pool. */
  private _pluginSkillRoots: readonly string[] = [];
  /** The server bound to the tasks contract, or null when nothing implements it (tasks off). */
  private _tasks: BoundServer | null = null;
  /** The kernel's client of the files contract, or null when nothing implements it (files off). */
  private _files: FilesHost | null = null;
  /**
   * The files each run in flight wrote, by run id: the host's own record of
   * the run's successful `files__create` calls (`contracts/files/CONTRACT.md`
   * §10.5). Taken by the run's result.
   */
  private readonly _filesWritten = new Map<string, Array<{ uri: string; name: string }>>();
  /** The run worker over {@link _tasks}: what turns the tasks contract's due work into runs. */
  private _runWorker: RunWorker | null = null;
  /** The run consents (`src/providers/consent/`); see {@link getRunConsents}. */
  private _runConsents?: RunConsents;
  /** The kernel's side of run consent over {@link _runConsents}; see {@link getConsentLedger}. */
  private _consentLedger?: RunConsentLedger;
  /** The last delete, restore or purge queued for each workspace (`oneAtATime`). */
  private readonly _tombstoneOps = new Map<string, Promise<void>>();
  /**
   * The last required reconcile pass of each workspace, so passes that share a
   * workspace run one after another (`reconcileRequiredPlugins`).
   */
  private readonly _requiredPasses = new Map<string, Promise<unknown>>();
  /** In-flight catalog UI placement reconciliation and coalesced pending scope. */
  private _uiReconcileInFlight: Promise<void> | null = null;
  private _uiReconcilePendingAll = false;
  private readonly _uiReconcilePendingWsIds = new Set<string>();
  /** Earliest epoch ms when an unresolved placement read should retry, or null when clean. */
  private _uiReconcileRetryAt: number | null = null;
  private _catalogRefreshHandle: JobHandle | null = null;
  private _unsubscribeCatalogChanged: (() => void) | null = null;
  /** The process's one scheduler (`src/scheduling/`); see {@link getScheduler}. */
  private _scheduler: Scheduler | null = null;
  /**
   * Every bound contract tool, by wire name (`<source>__<tool>`), that no call
   * made inside an unattended run reaches: what each contract document marks
   * `unattended: "refused"`.
   */
  private _unattendedRefused: ReadonlySet<string> = new Set();
  /**
   * Per-workspace host-resources deps factory. Set in `Runtime.start()`
   * after the resolver + rate-limit are constructed; consumed by every
   * path that starts a connector source (connector-tools install,
   * workspace-runtime boot reload, the lifecycle's on-demand
   * reconstruction). Returns `undefined` only when the runtime is
   * constructed without the host-resources subsystem wired — never in
   * production.
   */
  private _connectorMcpDepsFactory: ((wsId: string) => ConnectorMcpDeps) | null = null;
  /** Getter for current workspace ID (set per-request). */
  private _currentWorkspaceId: (() => string | null) | null = null;
  /**
   * Cache of the skills discovered on each MCP source (its `skills/list`
   * entries; bodies live in `skillBodyCache`). An empty array is the common
   * "this server publishes no skills" case — without caching it,
   * `loadConnectorSkills` would re-list every source on every chat.
   *
   * Keyed by **workspace AND server name**, because a server name identifies a
   * source only within one workspace: a connector installed in N workspaces is N
   * distinct instances under one name. A name-only key lets one workspace's
   * instance answer for all of them, so a transiently unreachable copy blanks
   * the skill everywhere — and blanking it removes the skill from the catalog
   * and the surface-once candidates together, since both read this.
   */
  private skillResourceCache = new Map<string, { skills: DiscoveredSkill[]; fetchedAt: number }>();
  /**
   * The overlay version (lock shas) and advertised tool names each overlaid
   * connector was last checked against, keyed by workspace and server, so a
   * check runs again only when the overlay or the connector's tools change, not
   * every turn. Bounded by {@link boundedSet}.
   */
  private overlayAffinityChecked = new Map<string, string>();
  private static readonly SKILL_CACHE_TTL = 5 * 60 * 1000; // 5 minutes
  /**
   * Verified, budget-capped server skill bodies keyed by the `SKILL.md`
   * digest their listing entry carries. Content-addressed: equal digests are
   * equal bytes, whichever server or workspace listed them, and a listing that
   * moves to new content names a new digest, so an entry is never stale.
   */
  private skillBodyCache = new Map<string, string>();
  /**
   * Skill bodies that failed verification, with when, for the discovery TTL.
   * Keyed by workspace, server, and digest, unlike the verified cache: a
   * failure says what one server returned, and must not lock the same digest
   * out of another workspace or server that serves the right bytes.
   */
  private skillBodyFailures = new Map<string, number>();
  /**
   * Conversations with an in-flight chat() call, by {@link conversationKey}
   * (scope and id: an id is unique only within its scope). Prevents
   * concurrent runs on the same conversation.
   *
   * Scope: single-process / single-pod. Correct today because each tenant runs
   * with `platform.replicas: 1` — all chat traffic for a conversation lands on
   * the same Runtime instance. If a tenant is ever scaled to multiple replicas,
   * this lock stops being authoritative (concurrent requests can land on
   * different pods) and this invariant needs to move to a shared store. The
   * conversation JSONL on the shared PVC has the same single-writer assumption,
   * so the two would need to be addressed together.
   */
  private readonly activeConversations = new Set<string>();

  /**
   * Server-authoritative, replayable log of in-flight turns. Detached web
   * chats run through {@link startTurn}; their run events are published
   * here so any viewer (live, reconnecting, or cross-tab) can replay + tail.
   * The turn's cancellation lives here too — client disconnect does NOT abort.
   */
  private readonly runBus = new RunBus();

  /** Unattended-run admission; see {@link getRunAdmission}. */
  private _runAdmission?: RunAdmission;

  /** Live spend-account balances; see {@link getSpendBalances}. */
  private _spendBalances?: SpendBalances;

  /** The work queue triggered runs go through; see {@link getWorkQueue}. */
  private _workQueue?: WorkQueue;

  private constructor(
    runKey: RunKey,
    agentRuntimes: AgentRuntimes,
    skillMatcher: SkillMatcher,
    config: RuntimeConfig,
    contextSkills: Skill[],
    hooks: RunHooks,
    defaultEvents: EventSink,
    lifecycle: ConnectorLifecycleManager,
    placementRegistry: PlacementRegistry,
    telemetryManager: TelemetryManager,
    features: ResolvedFeatures,
    instanceConfig: InstanceConfig | null,
    userStore: UserStore,
    workspaceStore: WorkspaceStore,
    identityProvider: IdentityProvider,
    workspaceRegistries: Map<string, ToolRegistry>,
    systemSource: ToolSource | null,
    currentWorkspaceId: () => string | null,
  ) {
    this._runKey = runKey;
    this.agentRuntimes = agentRuntimes;
    this.skillMatcher = skillMatcher;
    this.config = config;
    this.contextSkills = contextSkills;
    this.hooks = hooks;
    this.defaultEvents = defaultEvents;
    this.lifecycle = lifecycle;
    this.placementRegistry = placementRegistry;
    this.telemetryManager = telemetryManager;
    this._features = features;
    this._instanceConfig = instanceConfig;
    this._userStore = userStore;
    this._workspaceStore = workspaceStore;
    this._identityProvider = identityProvider;
    this._workspaceRegistries = workspaceRegistries;
    this._systemSource = systemSource;
    this._currentWorkspaceId = currentWorkspaceId;
  }

  /** Create and start a runtime from config. */
  static async start(declaredConfig: DeclaredRuntimeConfig): Promise<Runtime> {
    // Every run executes on an agent worker (ADR-0088): with none named as the
    // default, refuse before anything is read, made or stored.
    assertDefaultRuntimeNamed(declaredConfig.execution);
    // The secrets door, opened before anything reads config, because config is
    // read THROUGH it. `nimblebrain.json` may point at an instance-scope secret
    // rather than carry one (`{ ref: "credential", key }`), and the readers of
    // those fields are synchronous and cache on first call — the managed-provider
    // configs memoize.
    // So every reference is dereferenced once, here, into the `config` every
    // later line reads; `declaredConfig` is the raw form and nothing below
    // should reach for it.
    //
    // The sink comes first in turn: the store audits every reveal through it,
    // and the first reveal happens inside the dereference on the last line.
    // The fields read here, before the store exists, cannot themselves be
    // references (`PreStoreConfigKey`), so reading them off the raw config is
    // not an ordering bug.
    //
    // This is the single construction of the credential store. It is installed
    // for the leaf readers (`remote-transport.ts` resolving a header, the
    // static-OAuth-client resolver) and handed to the runtime below, so there is
    // one instance, one sink, and one audit trail.
    //
    // WHICH store that is comes from `secrets.backend`, looked up in the
    // backend registry. Registration happens here rather than at module load
    // so a suite can clear the registry and assert what a composition root put
    // in it — the same reason `registerBuiltinCredentialProviders` is called
    // below rather than run as an import side effect.
    const workDir = resolveWorkDir(declaredConfig);
    const telemetryManager = TelemetryManager.create({
      workDir,
      enabled: declaredConfig.telemetry?.enabled,
      identify: declaredConfig.telemetry?.identify,
    });
    // An identified event is about whoever made the request: the verified
    // identity and the one workspace the request is bound to.
    telemetryManager.setSubjectSource(() => {
      const ctx = getRequestContext();
      if (!ctx?.identity) return undefined;
      return {
        userId: ctx.identity.id,
        email: ctx.identity.email,
        name: ctx.identity.displayName,
        workspaceId: ctx.workspaceId,
        ...(ctx.runTrigger ? { trigger: ctx.runTrigger } : {}),
      };
    });
    // One set of the kernel's own sources for every sink that tells a
    // connector's call from the kernel's: telemetry and the usage ledger.
    const builtinSources = createBuiltinSources();
    // A connector's identity is its catalog id, never the name it was installed
    // under, which someone may have chosen. The lifecycle holds it, decided
    // when each connector is seeded or started; identified telemetry and the
    // usage ledger read it from there. No connector exists before the lifecycle.
    let connectorCatalogIds: ConnectorCatalogIds = () => undefined;
    const catalogIds: ConnectorCatalogIds = (owner, serverName) =>
      connectorCatalogIds(owner, serverName);
    const telemetrySink = new PostHogEventSink(telemetryManager, builtinSources);
    telemetrySink.setConnectorCatalogIds(catalogIds);
    const events = buildRuntimeEventSink(declaredConfig, telemetrySink, builtinSources, catalogIds);
    registerBuiltinCredentialStoreBackends();
    const credentialStore = createCredentialStore({
      workDir,
      eventSink: events,
      secrets: declaredConfig.secrets,
    });
    setCredentialStore(credentialStore);
    // Desired state, reconciled once, before anything reads a secret. For the
    // sealing file backend this re-wraps everything under the current key; for
    // a backend with nothing to reconcile it is a no-op. It must finish before
    // the instance credential references below resolve, or the first read of a
    // unsealed plaintext file would race the rewrite of that same file.
    await credentialStore.reconcile?.();
    let config = await resolveInstanceCredentialRefs(declaredConfig);
    assertQualifiedModelConfig(config);
    // Every installation runs a worker, which checks a connection credential
    // signed with the run key; one is made and stored when none is supplied.
    const installationRunKey = await runKey(credentialStore, config);
    // `loadConfig` already did this for a file-backed boot; a config built in
    // code reaches here without it, and the brand is process state every
    // reader below shares, so the composition root installs it too.
    loadBrand(config);

    // Composio's transport credential, registered here for the same reason: a
    // connected Composio connector starts inside `startWorkspaceConnectors` below,
    // and an unregistered credential name fails its source start.
    registerComposioCredentialProvider();
    registerSmitheryCredentialProvider();

    // Install the declared `connectors` block at the same composition root, so
    // every managed-connector provider resolves its config from one place
    // regardless of entry point. Must precede any provider wiring — the
    // registry, the mounted routes, and the revalidator probe all read it.
    setConnectorsConfig(config.connectors);

    // Gateways are declared rather than named in code, so their credential
    // providers can only be registered once the block above is installed. That
    // puts them last, which is the position where a declared name COULD displace
    // a built-in registered above — registration overwrites by name. The guard
    // is the reserved-name list in the gateway module, not this ordering.
    registerGatewayCredentialProviders();

    // The catalogs Browse lists (ADR-0077). A block that cannot work (a
    // required catalog without a pin, two catalogs of one name) refuses the boot.
    const catalogs = resolveCatalogs(config.catalogs, { configPath: config.configPath });
    const catalogListings = createCatalogListings({
      catalogs,
      cacheDir: join(workDir, "cache", "catalogs"),
    });

    // Instance OAuth clients: each declared client's id and secret, resolved now
    // (throws on a missing one), and the reader that decides at every connect and
    // install which URL a client serves: the one every configured catalog
    // publishes its id at, inline or inside a plugin's verified artifact.
    declareInstanceOAuthClients(async (catalogId) =>
      publishedServerRecords(await catalogListings.snapshots(), catalogId, { workDir }),
    );
    // Each remote connection reads its entry's in-band auth errors from the
    // catalog when its source is built: a fresh read, so an edit reaches the
    // next connection without a copy on the ref going stale.
    setInBandAuthErrorsCatalog((owner) => rt.getConnectorCatalog(owner).catalogEntries());

    // Derive the override-file path when the caller supplied a configPath
    // but not an explicit override path. The CLI's loadConfig already
    // populates both; this fallback covers embedded callers (tests,
    // library use) that build a RuntimeConfig directly.
    if (config.configPath && !config.configOverridePath) {
      config = { ...config, configOverridePath: deriveOverridePath(config.configPath) };
    }

    // The instance's plugins (ADR-0076): the defaults with the operator's
    // block over them, read, validated and held to their contracts, so a setup
    // that cannot work refuses the boot here. Nothing is started from the
    // result yet; every plugin turned off reads nothing.
    const resolvedPlugins = instancePlugins(config, workDir);

    const gateway = modelGatewayAccess(config, installationRunKey);
    // A local model server's models enter the catalog from config, with the
    // limits the operator gave, so every reader of the catalog sees them.
    setConfiguredModels("local", "Local", localCatalogModels(config.providers?.local ?? {}));
    assertProvidersConfig({ providers: config.providers }, gateway !== undefined);
    // The process's one scheduler, started here so the gateway watch asks at
    // once; a job registered later in the boot starts from its registration.
    const scheduler = createScheduler();
    scheduler.start();
    registerJobNextRunGauge(() => scheduler.status());
    const gatewayProviders = gateway ? watchGatewayProviders(gateway, scheduler) : null;

    // Install the durable half of the spend chokepoint. Module-level in
    // `usage/record.ts` rather than threaded to each call site, because the four
    // sites span the runtime, the adapters and the tools — handing each one a
    // ledger would put recording back in the callers' hands.
    const usageLedger = createProcessLedger(resolveWorkDir(config), config.usage?.ledger);
    setUsageLedger(usageLedger);

    // Load identity stores early — before connector startup. `instance.json` goes
    // through the same dereference as `nimblebrain.json` (inside
    // `loadInstanceConfig`), so the IdP key may be a reference too.
    const instanceConfig = await loadInstanceConfig(workDir);
    // The local-install gate (ADR-0065): `NB_HOST_LOOPBACK` counts only on an
    // instance running the `dev` adapter. When it holds, plain `http` to
    // loopback names is admitted and those URLs are dialed at the alias; every
    // reader of `allowInsecureRemotes` below takes this one effective value.
    const hostLoopback = resolveHostLoopback(
      process.env.NB_HOST_LOOPBACK,
      instanceConfig?.auth.adapter,
    );
    if (process.env.NB_HOST_LOOPBACK?.trim() && hostLoopback === null) {
      log.warn(
        "[runtime] NB_HOST_LOOPBACK ignored: it applies only to a bare hostname on an instance using the dev adapter",
        {
          adapter: instanceConfig?.auth.adapter ?? "none",
        },
      );
    }
    setHostLoopbackAlias(hostLoopback);
    const allowInsecureRemotes = config.allowInsecureRemotes === true || hostLoopback !== null;
    const userStore = new UserStore(workDir);
    // Register built-in transport credential providers (e.g. `minted`) at the
    // ONE composition root every entry point (`serve`, tests, embedders) reaches
    // before startWorkspaceConnectors. Idempotent (last-writer-wins); doing it
    // here instead of per-entry-point avoids a provider-auth source failing to boot under any
    // path that forgot to register. Registered once the user store exists: a
    // minted token names an unattended run's owner by the email stored there.
    registerBuiltinCredentialProviders({ callingUser: createCallingUserResolver(userStore) });
    const workspaceStore = new WorkspaceStore(workDir);
    telemetryManager.setPersonSource(async (userId) => {
      const user = await userStore.get(userId);
      return user ? { email: user.email, name: user.displayName } : undefined;
    });
    telemetryManager.setWorkspaceSource(
      async (wsId) => (await workspaceStore.get(wsId))?.name || undefined,
    );
    // Identified telemetry (a no-op otherwise): who signed up, and the
    // workspaces and memberships they make, from the stores that write them.
    userStore.onCreated((user) =>
      telemetryManager.captureAbout(
        "user.signed_up",
        {},
        { userId: user.id, email: user.email, name: user.displayName },
      ),
    );
    workspaceStore.onCreated((ws) =>
      telemetryManager.captureAbout("workspace.created", {}, { workspaceId: ws.id }),
    );
    workspaceStore.onMemberAdded((wsId, userId, role) =>
      telemetryManager.captureAbout("member.added", { role }, { userId, workspaceId: wsId }),
    );
    // The runtime is the one owner of the identity provider: the server
    // authenticates with this one, and every permission check here judges the
    // identity it verified. There is no runtime without one: no `instance.json`
    // (and none passed in) refuses startup, and never selects `dev`.
    let identityProvider: IdentityProvider;
    if (config.identityProvider) {
      identityProvider = config.identityProvider({ workDir, userStore, workspaceStore });
    } else if (instanceConfig) {
      identityProvider = createIdentityProvider(instanceConfig, userStore, workDir);
    } else {
      throw missingInstanceConfigError(workDir);
    }

    initWorkDir(config);

    // Create placement registry and lifecycle manager
    const placementRegistry = new PlacementRegistry();
    const lifecycle = new ConnectorLifecycleManager(events, allowInsecureRemotes);
    connectorCatalogIds = (owner, serverName) => lifecycle.connectorCatalogId(owner, serverName);
    lifecycle.setPlacementRegistry(placementRegistry);
    // Connector-skill cleanup on uninstall resolves the `connector-skills/`
    // store from this same workDir that install + the per-turn loader use, so
    // an operator `workDir` in nimblebrain.json (NB_WORK_DIR unset) cleans up
    // correctly rather than looking under ~/.nimblebrain.
    lifecycle.setWorkDir(resolveWorkDir(config));

    // Host-resources subsystem. One resolver + one rate-limit shared
    // across every connector spawned through this runtime, parameterized
    // per-call by workspace id. Construction lives here (not inside
    // lifecycle) because the resolver reads through the runtime's bound files
    // plugin; lifecycle consumes via `setConnectorMcpDepsFactory`, other
    // install paths consume via `Runtime.getConnectorMcpDeps(wsId)`.
    // A connector's `files://` read/list goes through the files contract:
    // `resolve` and `list` as `host` in the workspace the connector runs in
    // (`ctx.workspaceId`), walled to the user its tool call was made for
    // (`ctx.ownerId`). McpSource answers a host-resources request only inside
    // one of the connector's own inline tool calls and passes that call's owner
    // id (resolved with the same rule `chat()` uses, `resolveRequestOwnerId`),
    // so reads see exactly the files the agent does. Late-bound to `rt`: the
    // files plugin binds below, and a request arrives only on a tool call.
    const hostResourcesResolver = new FilesHostResourcesResolver(() => rt.getFiles());
    const hostResourcesRateLimit = new TokenBucketRateLimit();
    // `ai.nimblebrain/resource-arguments`: a tool's declared URIs are read,
    // under the calling connector's record-arguments grant, from the
    // connectors of the calling connection's own workspace, and nowhere
    // else, and only from those the caller could read itself: an unattended
    // run whose tool limit (stamped on the call's request context) excludes the
    // agent's own read reads none. What is handed on is the agent's read too:
    // text, within its character limit. Late-bound to `rt`, which is
    // constructed below; the resolver runs only on a tool call, long after
    // boot. It spends from the same per-(workspace, connector) budget as the
    // host-resources methods.
    const resourceArgumentsResolver = createResourceArgumentsResolver({
      sourcesOf: (wsId) => {
        if (!callMayUseTool(READ_RESOURCE_TOOL)) return [];
        const registry = rt._workspaceRegistries.get(wsId);
        if (!registry) return [];
        return registry.getSources().filter((s): s is McpSource => s instanceof McpSource);
      },
      recordGrantOf: (wsId, connectorId) => rt.recordArgumentsGrantFor(wsId, connectorId),
      maxChars: RECORD_READ_MAX_CHARS,
      isHostScheme: isReservedResourceScheme,
      rateLimit: hostResourcesRateLimit,
    });
    const connectorMcpDepsFactory = (wsId: string) => ({
      workspaceId: wsId,
      hostResources: hostResourcesResolver,
      rateLimit: hostResourcesRateLimit,
      resourceArguments: resourceArgumentsResolver,
    });
    lifecycle.setConnectorMcpDepsFactory(connectorMcpDepsFactory);
    // A minted fleet connector's credential settings come from its catalog entry
    // at every start, never from the copy its install stored. A fresh catalog per
    // read, so an operator's catalog edit reaches the next start.
    lifecycle.setCatalogReader((owner) => rt.getConnectorCatalog(owner).catalogEntries());

    // Wire the connection-running notification path so URL connectors
    // whose interactive OAuth completes (after the user clicks Connect
    // and returns from the AS) transition out of `pending_auth` and
    // emit the `connection.state_changed` SSE event for the UI.
    setConnectionRunningHandler((wsId, serverName) => {
      lifecycle.recordConnectionStateChange(serverName, wsId, "_workspace", "running");
    });
    setSourceRecoveredHandler((wsId, serverName) => {
      lifecycle.recordSourceRecovered(serverName, wsId);
    });

    const gate = config.confirmationGate ?? new NoopConfirmationGate();

    // `maxInputTokens` is not composed at runtime startup — it's read
    // per-call from `this.config` in `chat()`. The per-call message budget
    // comes from the resolved
    // model's context window minus the static per-call overhead (system
    // prompt + tools + reserved output + safety margin), capped by the
    // operator's `config.maxInputTokens`. See `resolve-message-budget.ts`.
    // The runtime-level hooks below carry only `beforeToolCall`;
    // `transformContext` is built per-request so the budget reflects
    // what the model actually sees on each call.

    // System tools (search, status, use_skill). Skill mutation lives in the
    // dedicated `nb__skills` source — registered separately via
    // `createPlatformSources`.
    // Use a late-bound holder so getSkills can reference `rt` after construction.
    const rtHolder: { rt?: Runtime } = {};
    const boundGetSkills = () => {
      const rt = rtHolder.rt;
      return {
        context: rt ? rt.getContextSkills() : [],
        matchable: rt ? rt.getMatchableSkills() : [],
      };
    };
    const features = resolveFeatures(config.features);
    const hooks: RunHooks = {
      beforeToolCall: createPrivilegeHook(gate, events, features),
      // `transformContext` is intentionally NOT set here. It is composed
      // per-request in `chat()` because the message budget depends on
      // values only known at call time (the resolved model's context
      // window, the per-call system prompt and tool set, and the
      // resolved `maxOutputTokens`). See `resolveMessageBudget`.
    };

    // The skills each system plugin ships join the core pool while it is enabled.
    const pluginSkillRoots = systemPluginRoots(resolvedPlugins);
    const { contextSkills, skillMatcher } = buildSkills(config, pluginSkillRoots);

    // Request-scoped context — all identity/workspace reads go through AsyncLocalStorage.
    // Set via runWithRequestContext() in chat(), handleToolCall(), and MCP handler.
    const getIdentity = (): UserIdentity | null => getRequestContext()?.identity ?? null;
    const getWorkspaceId = (): string | null => getRequestContext()?.workspaceId ?? null;

    // Build management tool contexts using the identity holder + stores from task 001
    const manageUsersCtx = { getIdentity, userStore, provider: identityProvider };
    const isToolEligibleForCurrentRequest = (tool: ToolSchema): boolean => {
      const ctx = getRequestContext();
      return (
        (!ctx?.isToolAllowed || ctx.isToolAllowed(tool.name)) &&
        (!ctx?.unattended ||
          !isUnattendedForbiddenTool(tool.name, (name) => rt.isUnattendedRefused(name))) &&
        isToolEligible(tool, ctx?.identity?.orgRole, features)
      );
    };
    const toolEligibilityCtx = { isToolEligible: isToolEligibleForCurrentRequest };

    // Create Runtime with empty workspace registries first — needed by system tools
    // Built here, where the run key and the identity provider are known, so a
    // runtime entry that cannot run as configured fails the boot.
    const dev = identityProvider instanceof DevIdentityProvider;
    const agentRuntimes = createAgentRuntimes(config.execution, config.agentRuntimes ?? [], {
      connectionCredential: () => installationRunKey.mintConnectionCredential(),
      dev,
      providerEndpoints: workerProviderEndpoints(config, gateway),
    });
    warnIfNoModelProvider(config, gateway, agentRuntimes.select(config.execution?.default));
    assertRunCapIsHeld(config, agentRuntimes.select(config.execution?.default));
    warnOfLegacyData(workDir);
    const rt = new Runtime(
      installationRunKey,
      agentRuntimes,
      skillMatcher,
      config,
      contextSkills,
      hooks,
      events,
      lifecycle,
      placementRegistry,
      telemetryManager,
      features,
      instanceConfig,
      userStore,
      workspaceStore,
      identityProvider,
      new Map<string, ToolRegistry>(),
      null, // systemSource — set after creation
      getWorkspaceId,
    );
    rt._hostLoopback = hostLoopback;
    rt._catalogListings = catalogListings;
    rt._pluginSkillRoots = pluginSkillRoots;
    rtHolder.rt = rt;

    // Everything from here to `return rt` builds what a run is composed over, so
    // the run doors wait on it (`_bootReady`). A failed boot releases them with
    // the error rather than leaving a scheduled run parked forever.
    try {
      // Declared here rather than beside `manageUsersCtx` above: both carry the
      // runtime, because `manage_workspaces` deletes, restores and purges
      // through the runtime rather than calling the store.
      const manageWorkspacesCtx = { getIdentity, workspaceStore, userStore, runtime: rt };

      // Brokered teardown and boot-state derivation dispatch through the
      // configured providers; without this the lifecycle can only do the kernel's
      // half (remove the credential directory, apply the generic auth check).
      lifecycle.setManagedConnectorRegistry(rt.getManagedConnectorRegistry());

      // The runtime shares the store `start` opened above rather than building a
      // second one — same instance, same sink, same audit trail.
      rt._credentialStore = credentialStore;
      rt._gatewayProviders = gatewayProviders;
      rt._scheduler = scheduler;
      // The `credential` transport credential resolves a secret from the
      // connection's workspace, so it can only be registered once the store is
      // installed — which is why it is not in `registerBuiltinCredentialProviders`
      // with `minted` once the user store exists. Still ahead of
      // `startWorkspaceConnectors`, which is the ordering that matters: an
      // unregistered provider name fails a boot-started source outright.
      registerCredentialTransportCredentialProvider();

      // Hooks reconcile. A connection reaching `running` is the one moment both
      // halves are available — a live source to hand a minted URL to, and a
      // connector whose declarations can be read — so it covers a fresh install,
      // a boot, and an interactive OAuth flow completing long after the install
      // returned, without that logic appearing on three paths. The reconcile
      // provisions only what is MISSING, so an already-registered stream costs
      // nothing on a boot or a source self-heal.
      // The same transition carries the connector's lifecycle notification, as a
      // second reconcile rather than a step inside the first: the two ask
      // different questions of the connector and coalesce differently (see
      // `src/lifecycle/notify.ts`), so neither calls the other.
      // The lifecycle binding is re-read first, so the notification that
      // follows reads this connection's capabilities rather than the last one's.
      lifecycle.setConnectionRunningObserver((wsId, serverName) => {
        ensureHooksOnRunning(rt.getHookReconcileDeps(), wsId, serverName);
        rt.watchLifecycleBinding(wsId, serverName);
        notifyReadyOnRunning(rt.getLifecycleNotifyDeps(), wsId, serverName);
      });
      rt._getIdentity = getIdentity;
      rt._getWorkspaceId = getWorkspaceId;
      rt.usageLedger = usageLedger;

      reportStrandedSlots(rt, config.modelPolicy?.allowed);

      // Register the `nb` system source. Built as an in-process MCP server
      // — `createSystemTools` returns it already-started so it's ready to
      // serve tools and resources to every workspace registry.
      const systemTools = await createSystemTools(() => rt.getRegistryForCurrentWorkspace(), {
        getSkills: boundGetSkills,
        eventSink: events,
        features,
        runtime: rt,
        manageUsersCtx,
        manageWorkspacesCtx,
        toolEligibilityCtx,
      });
      rt._systemSource = systemTools;

      // Phase 2: Create platform capability sources. Each is an in-process
      // MCP server reachable through `InMemoryTransport` — no subprocess.
      // `createPlatformSources` returns sources already started.
      // The work queue opens before the sources that enqueue to it. Its lock
      // makes a second process on this work directory fail here, at boot.
      rt.getWorkQueue();
      // With the lock held, no other process is mid-request here: what the
      // intake's spool holds was left by one that stopped.
      sweepIntakeSpool(rt.getWorkDir());
      // Each binding's server starts before anything reads conversations, and a
      // server that does not start refuses the boot. A bound server is a
      // platform source like the in-process apps: its tools, resources and
      // placements reach the shell the same way.
      const bound = await rt.bindPlugins(resolvedPlugins, events);
      const { createPlatformSources } = await import("../platform/index.ts");
      const platformSources = [...bound, ...(await createPlatformSources(rt, events))];
      // A connector may never take the name of a source the runtime registers
      // itself; install and boot both read that from the reserved set.
      assertRuntimeSourceNamesReserved([systemTools.name, ...platformSources.map((s) => s.name)]);
      // Telemetry and the usage ledger count calls to connector tools apart
      // from the kernel's own.
      builtinSources.add(platformSources.map((s) => s.name));
      // Make the host-resources factory accessible on `rt` so non-lifecycle
      // install paths (connector-tools, boot reload) can pull deps directly.
      rt._connectorMcpDepsFactory = connectorMcpDepsFactory;

      // Register placements declared by platform sources.
      registerPlatformPlacements(placementRegistry, platformSources);

      // Partition: workspace registries get every platform source EXCEPT the
      // kernel identity sources (conversations, …). Identity sources stay in
      // `_platformSources` (already started by `createPlatformSources`) and reach
      // the user only through the identity door — never `ws_<id>-conversations`.
      const workspaceSources = platformSources.filter((s) => !isIdentitySource(s.name));

      // Adopt connectors a catalog installed before installed-plugin records
      // existed (ADR-0077), before any starts, so each starts from its
      // rewritten ref. A no-op with no candidate: no listing or artifact read.
      await rt.adoptExistingInstalls();

      // Phase 3: Start workspace connectors with per-workspace registries
      rt._workspaceSources = workspaceSources;
      const { registries: workspaceRegistries, entries: workspaceConnectorEntries } =
        await startWorkspaceConnectors(
          workspaceStore,
          workspaceSources,
          systemTools,
          events,
          rt.connectorStartOptions(),
        );
      rt._workspaceRegistries = workspaceRegistries;
      rt._platformSources = platformSources;
      // Identity sources are in no workspace registry, so no registry relays
      // their servers' notifications. This does, each to the person it names.
      relayIdentitySourceNotifications(platformSources, events);

      // Wire the workspace registries into lifecycle so workspace-scope
      // startAuth / disconnect / install can add+remove sources without
      // each route having to thread the registry through. The accessor, not the
      // map: `ensureWorkspaceRegistry` keeps adding to whatever `rt` holds, and
      // the lifecycle has to see those workspaces too.
      lifecycle.bindWorkspaceRegistries(() => rt.getWorkspaceRegistries());

      // Seed lifecycle instances for workspace connectors, with each one's host UI
      // taken from the catalog rather than the copy its install stored, so a
      // placement the catalog gained since install reaches it (`catalog-ui.ts`).
      const bootCatalogs = await bootCatalogEntries(rt, workspaceConnectorEntries);
      rt._uiReconcileRetryAt = bootCatalogs.retryAt;
      await seedWorkspaceConnectorInstances(
        lifecycle,
        placementRegistry,
        withCatalogUi(workspaceConnectorEntries, bootCatalogs.lookup, (wsId, serverName, entry) =>
          rt.warnCatalogMismatch(wsId, serverName, entry),
        ),
      );

      // Report Composio auth-config wiring across the whole catalog. Resolution is
      // lazy and per-connector, so it only ever runs for toolkits someone has
      // installed, connected, or probed — the wrong set for catching an
      // `authConfigs` key that matches no toolkit. Read-only and best-effort.
      await bootAuditComposioAuthConfigs({
        catalogEntries: () => rt.getConnectorCatalog().catalogEntries(),
      });

      // Reconcile installed connectors' UI placements whenever a catalog listing
      // changes after boot (no restart or reinstall needed).
      rt._unsubscribeCatalogChanged = rt._catalogListings.onChanged(() => {
        void rt.reconcileCatalogUi().catch((err: unknown) => {
          log.warn("[connectors] catalog UI reconcile failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      });

      // Read every catalog's listing once in the background (so the first
      // Browse finds a warm copy and an unreachable catalog is logged at boot),
      // and keep unpinned listings fresh on their configured refreshMinutes.
      rt._catalogRefreshHandle = scheduleCatalogRefresh(scheduler, {
        listings: rt._catalogListings,
        reconcile: () => rt.reconcileCatalogUi(),
        reconcileIfRunning: () => rt.reconcileCatalogUiIfRunning(),
        retryAt: () => rt._uiReconcileRetryAt,
      });

      // Unattended work starts once everything a run reaches is in place.
      await rt._runWorker?.start();
      // Deleted workspaces whose window has passed are purged now and on an
      // interval: their purge needs the bound plugins and the connector machinery.
      schedulePurgeReconcile(scheduler, () => rt.purgeDeletedWorkspaces());
      // Ended runs older than the operator's period are deleted through the bound
      // tasks contract; with none bound there are no runs and no job.
      rt.scheduleRunRetention(scheduler);
      // Every workspace holds every required catalog's items (ADR-0076): now,
      // for each workspace created later, and on an interval.
      scheduleRequiredReconcile(scheduler, {
        anyRequired: rt._catalogListings.catalogs().some((c) => c.policy === "required"),
        workspaceIds: async () => (await rt._workspaceStore.list()).map((ws) => ws.id),
        onWorkspaceCreated: (listener) => {
          rt._workspaceStore.onCreated((ws) => listener(ws.id));
        },
        reconcile: (wsIds) => rt.reconcileRequiredPlugins(wsIds ? { wsIds } : {}),
      });

      rt._bootReady.resolve();
      return rt;
    } catch (err) {
      rt._unsubscribeCatalogChanged?.();
      rt._unsubscribeCatalogChanged = null;
      rt._bootReady.reject(err);
      await scheduler.stop(0);
      await stopBoundServers(rt._boundServers).catch(() => {});
      // Release the queue's lock, so a boot retried in this process can take it.
      await rt._workQueue?.close().catch(() => {});
      await rt._runConsents?.close().catch(() => {});
      throw err;
    }
  }

  /**
   * Start the server of every contract binding the instance's plugins resolved
   * to, and take each up where the kernel consumes its contract: a bound
   * conversations server stores every turn (`contract-store.ts`), which turns
   * chat on. Returns every bound server's tool source, already started.
   */
  private async bindPlugins(
    resolved: ResolvedPlugins | null,
    events: EventSink,
  ): Promise<McpSource[]> {
    if (resolved) {
      const overlays = new Map([
        // A person's successful `create` on the tasks contract is an automation
        // made: `automation.created`, seen here as it passes. Only a person's
        // call reaches an overlay (the kernel's own calls do not), and a run
        // is refused `create`.
        [
          TASKS_CONTRACT,
          (tool: string, result: ToolResult) => {
            if (tool === "create" && !result.isError) this.reportAutomationCreated(result);
            return result;
          },
        ],
        // The files a run wrote are the host's own record of its successful
        // `create` calls (CONTRACT.md §10.5): seen here, as they pass.
        [
          FILES_CONTRACT,
          (tool: string, result: ToolResult) => {
            this.recordFileWritten(tool, result);
            return result;
          },
        ],
      ]);
      // A workspace the kernel is purging takes no call on its files or what
      // is held of them, at any door (files CONTRACT.md §10.6, datasets §5);
      // `delete_workspace` is the purge itself.
      const purging = (what: string) => (tool: string, workspaceId: string | undefined) =>
        tool !== "delete_workspace" &&
        workspaceId !== undefined &&
        this._workspaceStore.isDeleted(workspaceId)
          ? `workspace_deleted: ${workspaceId} is deleted; its ${what} take no call`
          : null;
      const guards = new Map([
        [FILES_CONTRACT, purging("files")],
        [DATASETS_CONTRACT, purging("datasets")],
      ]);
      this._boundServers = await startBoundServers(
        resolved,
        events,
        overlays,
        this.getConsentLedger(),
        guards,
        // The operator's per-file limit is the files server's too, by the host's launch
        // convention, and so is the table preview bound while something queries tables.
        new Map([
          [
            FILES_CONTRACT,
            filesServerEnv(
              this.getFilesConfig().maxFileSize,
              resolved.bindings.some((b) => b.contract === DATASETS_CONTRACT)
                ? TABLE_PREVIEW_BYTES
                : undefined,
            ),
          ],
        ]),
        // The files a datasets call names are brought in through the files
        // contract before the call is sent (datasets CONTRACT.md §5).
        new Map([[DATASETS_CONTRACT, createDatasetsLoader({ files: () => this._files })]]),
      );
      // What each contract refuses an unattended run, by the name agents call it.
      this._unattendedRefused = new Set(
        [...this._boundServers.values()].flatMap((server) => {
          const name = CONTRACT_SOURCE_NAMES.get(server.contract);
          return name ? [...server.unattendedRefused].map((tool) => `${name}__${tool}`) : [];
        }),
      );
    }
    const conversations = this._boundServers.get(CONVERSATIONS_CONTRACT);
    if (conversations) {
      const workspacesDir = this._workspaceStore.getWorkspacesDir();
      this._conversations = createContractConversations(conversations.call, {
        logLevel: this.config.logging?.level ?? "normal",
        fallbackModel: () => this.getDefaultModel(),
        // Identity and scope are the kernel's: the plugin creates storage for any
        // workspace the kernel stamps, so the kernel stamps only a live one.
        assertWorkspace: ({ workspaceId }) => {
          assertWorkspaceRootExists(join(workspacesDir, workspaceId));
          if (this._workspaceStore.isDeleted(workspaceId)) {
            throw new WorkspaceNotFoundError(workspaceId);
          }
        },
      });
    }
    const files = this._boundServers.get(FILES_CONTRACT);
    if (files) {
      this._files = createFilesHost(files);
    }
    const tasks = this._boundServers.get(TASKS_CONTRACT);
    if (tasks) {
      this._tasks = tasks;
      this._runWorker = this.createTasksRunWorker(tasks);
    }
    return [...this._boundServers.values()].map((server) => server.source);
  }

  /** Register the job `runs.retention` over the bound tasks server, when there is one. */
  private scheduleRunRetention(scheduler: Scheduler): void {
    const tasks = this._boundServers.get(TASKS_CONTRACT);
    if (!tasks) return;
    scheduleRunRetention(scheduler, {
      call: tasks.call,
      retentionDays: this.getRunsConfig().retentionDays,
      workspaceIds: async () => (await this._workspaceStore.list()).map((ws) => ws.id),
      isDeleted: (wsId) => this._workspaceStore.isDeleted(wsId),
    });
  }

  /**
   * `automation.created` for a person's successful tasks `create`, in the
   * call's request scope. Best-effort: telemetry never fails the call.
   */
  private reportAutomationCreated(result: ToolResult): void {
    const ctx = getRequestContext();
    const workspaceId = ctx?.workspaceId;
    const ownerId = ctx?.identity?.id;
    if (!workspaceId || !ownerId) return;
    try {
      captureAutomationCreated(this.getTelemetryManager(), result.structuredContent, {
        workspaceId,
        ownerId,
        shellCall: ctx?.shellCall === true,
      });
    } catch (err) {
      log.warn("[telemetry] automation.created not sent", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * The run worker over the bound tasks server (`run-worker.ts`): it asks the
   * server what is due, runs each occurrence through the door as the owner its
   * run consent names, reports how it ended, and delivers the notices it is answered.
   */
  private createTasksRunWorker(tasks: BoundServer): RunWorker {
    const ledger = this.getConsentLedger();
    return createRunWorker({
      server: {
        call: (tool, args, scope, opts) => tasks.call(tool, args, scope, opts),
        watch: (uri, scope) => tasks.watch(uri, scope),
        connection: () => tasks.connection(),
        onResourceUpdated: (listener) => tasks.source.subscribeResourceUpdated(listener),
        onReconnected: (listener) => tasks.onReconnected(listener),
      },
      scheduler: this.getScheduler(),
      queue: this.getWorkQueue(),
      admission: this.getRunAdmission(),
      spend: this.getSpendBalances(),
      consent: (workspaceId, ownerId, subject, signal) =>
        ledger.lookup({ contract: TASKS_CONTRACT, workspaceId, ownerId, subject }, signal),
      execute: (request) => this.executeTask(request),
      limitsOf: (limits) =>
        effectiveRunLimits(limits ?? {}, this.getRunsConfig(), this.getMaxIterations()),
      isMember: (wsId, ownerId) => this.isPrincipalWorkspaceMember(wsId, ownerId),
      workspaceIds: async () => (await this._workspaceStore.list()).map((ws) => ws.id),
      onWorkspaceCreated: (listener) => this._workspaceStore.onCreated((ws) => listener(ws.id)),
      deliver: (wsId, notices) => this.deliverContractNotices(TASKS_CONTRACT, wsId, notices),
      ended: (wsId, ownerId, run) => {
        const name = CONTRACT_SOURCE_NAMES.get(TASKS_CONTRACT);
        if (name) this.announceIdentitySourceChange(name, ownerId);
        captureUnattendedRunEnded(this, wsId, ownerId, run);
      },
      deliveryRecorded: (_wsId, ownerId) => {
        const name = CONTRACT_SOURCE_NAMES.get(TASKS_CONTRACT);
        if (name) this.announceIdentitySourceChange(name, ownerId);
      },
      metered: (wsId, runId, range) =>
        ledgerUsageByRun(this.getWorkDir(), new Set([runId]), range, wsId).get(runId),
      dispatch: (opts) => this.dispatchUnattended(opts),
      matchesTool: (tool, globs) => globs.some((glob) => toolNameMatchesPattern(tool, glob)),
      runLink: (wsId, runId) => {
        try {
          return taskRunUrl(wsId, runId);
        } catch (err) {
          // A misconfigured public origin: the rest of the delivery is still worth sending.
          log.warn("[run-worker] could not build a run link for a delivery", {
            error: err instanceof Error ? err.message : String(err),
          });
          return "";
        }
      },
    });
  }

  /**
   * Put a contract implementation's notices in a workspace's inbox, under the
   * kernel's source name for the contract. The inbox keeps one item per
   * (source, id), so a notice answered twice is delivered once. What a notice is
   * about becomes the item's link, and its owner's name the item's subject, since
   * an id tells a reader nothing. Best-effort: a refused write is logged and
   * changes nothing else, so this never rejects.
   */
  private async deliverContractNotices(
    contract: string,
    wsId: string,
    notices: readonly RunNotice[],
  ): Promise<void> {
    const source = CONTRACT_SOURCE_NAMES.get(contract) ?? contract;
    for (const notice of notices) {
      const owner = notice.ownerId
        ? await this._userStore.get(notice.ownerId).catch(() => null)
        : null;
      try {
        this.getNotificationStore(wsId).append(source, {
          eventId: notice.id,
          name: "notice",
          timestamp: new Date().toISOString(),
          data: {},
          _meta: {
            "ai.nimblebrain/notification": {
              level: notice.level,
              title: notice.title,
              body: notice.body,
              ...(owner?.displayName ? { subject: owner.displayName } : {}),
              ...(notice.resource ? { link: { resource: notice.resource } } : {}),
            },
          },
        });
      } catch (err) {
        log.warn("[runtime] could not deliver a notice", {
          contract,
          workspaceId: wsId,
          noticeId: notice.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** Whether this instance runs scheduled and unattended work: a plugin implements the tasks contract. */
  isTasksEnabled(): boolean {
    return this._tasks !== null;
  }

  /**
   * Whether a bound contract refuses this tool (`<source>__<tool>`) to a call
   * made inside an unattended run, as its contract document marks it.
   */
  isUnattendedRefused(wireName: string): boolean {
    return this._unattendedRefused.has(wireName);
  }

  /**
   * Whether this instance offers chat: a plugin implements the conversations
   * contract. Chat is derived from the contract (ADR-0076), so with nothing
   * bound every chat route answers `chat_disabled` and the shell shows no chat.
   */
  isChatEnabled(): boolean {
    return this._conversations !== null;
  }

  /** The bound conversations store; throws {@link ChatDisabledError} when nothing implements the contract. */
  private requireConversations(): ContractConversations {
    if (!this._conversations) throw new ChatDisabledError();
    return this._conversations;
  }

  /** Process a chat message. Optional per-request EventSink for SSE streaming. */
  async chat(request: ChatRequest, requestSink?: EventSink): Promise<ChatResult> {
    const lockedConvId = request.conversationId;
    // `_chatInner` refuses a request with no identity or workspace before any
    // IO, so the empty halves never key a turn that runs.
    const lockKey = lockedConvId
      ? conversationKey(
          { workspaceId: request.workspaceId ?? "", ownerId: request.identity?.id ?? "" },
          lockedConvId,
        )
      : undefined;
    if (lockedConvId && lockKey && this.activeConversations.has(lockKey)) {
      throw new RunInProgressError(lockedConvId);
    }
    if (lockKey) this.activeConversations.add(lockKey);
    try {
      return await this._chatInner(request, requestSink);
    } finally {
      if (lockKey) this.activeConversations.delete(lockKey);
    }
  }

  // ===========================================================================
  // Detached, server-authoritative turns (conversation-tab rewrite).
  //
  // `startTurn` runs a chat turn to completion regardless of the caller's
  // connection. The conversation id is resolved up front and returned
  // immediately; the run continues in the background, publishing every
  // event to the RunBus. Clients are viewers — they replay buffered events via
  // `getTurnReplay` then tail live ones via the `onTurnEvent` SSE fan-out.
  // Client disconnect does NOT abort; only `cancelTurn` (Stop) does.
  // ===========================================================================

  /**
   * Whether a detached turn is currently generating for this conversation. A
   * turn is the scope's: the RunBus is keyed by {@link conversationKey}, so the
   * same id in another workspace or another owner's never shares its state.
   */
  isTurnActive(scope: ContractScope, conversationId: string): boolean {
    return this.runBus.isActive(conversationKey(scope, conversationId));
  }

  /**
   * A tool result the REST door relays, with the host's facts added when it is
   * the conversations contract's `list` or `get` (`withRestHostFacts`): whether
   * a turn is running, the model a conversation is bound to, and its open run's
   * state. The contract's outputs carry none of them, and the agent-facing
   * doors relay them as the server answered. `scope` is the request's.
   */
  async withRestHostFacts(
    source: string,
    tool: string,
    result: ToolResult,
    scope: ContractScope,
  ): Promise<ToolResult> {
    const conversations = this._conversations;
    if (!conversations || source !== CONTRACT_SOURCE_NAMES.get(CONVERSATIONS_CONTRACT)) {
      return result;
    }
    return withRestHostFacts(tool, result, {
      isActive: (id) => this.isTurnActive(scope, id),
      of: async (id) => {
        const known = await conversations.hostFacts(scope, id);
        return known ? { ...known, active: this.isTurnActive(scope, id) } : null;
      },
    });
  }

  /**
   * Close the conversation's last run as interrupted when it has a start, no
   * end, and no turn is running for the conversation here: the process that
   * ran it stopped mid-turn. A viewer opening the conversation calls it, so
   * the turn reads as interrupted rather than unanswered.
   */
  async closeInterruptedTurn(scope: ContractScope, conversationId: string): Promise<void> {
    const key = conversationKey(scope, conversationId);
    const idle = () => !this.runBus.isActive(key) && !this.activeConversations.has(key);
    if (!idle() || !this.isChatEnabled()) return;
    const store = this.workspaceConversationStore(scope.workspaceId, scope.ownerId);
    await closeInterrupted(store, conversationId, idle);
  }

  /** Highest event sequence number for a conversation's current/last run. */
  turnSeq(scope: ContractScope, conversationId: string): number {
    return this.runBus.currentSeq(conversationKey(scope, conversationId));
  }

  /** Explicitly cancel an in-flight turn (the Stop button). */
  cancelTurn(scope: ContractScope, conversationId: string): boolean {
    const key = conversationKey(scope, conversationId);
    if (!this.runBus.isActive(key)) return false;
    // Publish the terminal `cancelled` frame to live viewers BEFORE ending the
    // run. `RunBus.cancel` flips status to terminal synchronously, after which
    // `publish` is a no-op — so the engine's own post-abort `cancelled` publish
    // (in startTurn's catch) never reaches the SSE. Without this, the Stop
    // button aborts generation but the UI stays stuck streaming until a reload.
    this.publishTurnEvent(key, "cancelled", {});
    return this.runBus.cancel(key);
  }

  /** Reserve a turn on the RunBus; throws {@link RunInProgressError} naming the conversation. */
  private beginTurn(key: string, conversationId: string): AbortSignal {
    if (this.runBus.isActive(key)) throw new RunInProgressError(conversationId);
    return this.runBus.begin(key);
  }

  /**
   * The turn's request context, before the conversation exists.
   *
   * Both chat doors resolve the conversation's model binding *before* the turn
   * has a context, and the tint that lets a person's model preference outrank
   * the org default reads identity from that context. Resolved outside one, a
   * pin silently takes the untinted org default, and the preference changes
   * only what tools report — never the model the turn runs on.
   *
   * One builder because the binding must not depend on which door created the
   * conversation: the detached-start path and the chat path have to agree on
   * the workspace's overrides as well as the caller's preference.
   *
   * `conversationId` is the caller's to add once there is one.
   */
  private async buildTurnContext(
    identity: UserIdentity,
    convWsId: string,
  ): Promise<RequestContext> {
    // Model overrides come from the workspace this session is bound to — the
    // conversation's own. A workspace's model slots are that workspace's
    // configuration, and apply to every turn that runs in it regardless of who
    // is chatting.
    const boundWorkspace = await this._workspaceStore.get(convWsId);
    return {
      identity,
      // The conversation's own workspace — the one this turn is sealed to, for
      // its tools, its skills, its files, and its config. Not the client's
      // currently-focused workspace.
      workspaceId: convWsId,
      workspaceModelOverride: boundWorkspace?.models ?? null,
    };
  }

  /**
   * Start a chat turn that runs to completion server-side, decoupled from the
   * caller's connection. Resolves (creating if new) the conversation id up
   * front, reserves the run on the RunBus, then runs the engine in the
   * background — publishing every event to the bus so viewers can replay via
   * {@link getTurnReplay} and tail via the `onTurnEvent` fan-out. Returns once
   * the id is known; the turn keeps
   * running after the HTTP request that called this returns. Throws
   * {@link RunInProgressError} if a turn is already active for the conversation.
   */
  async startTurn(request: ChatRequest): Promise<{ conversationId: string }> {
    // Same owner rule as `chat()` and the REST handlers — one shared resolver,
    // no forked copy to drift out of sync. No identity throws.
    const requestIdentity = requireRequestIdentity(request.identity);
    const ownerId = requestIdentity.id;
    // `workspaceId` names the workspace this turn acts from. The HTTP chat door
    // takes it from the URL (`/v1/workspaces/<wsId>/chat*`); a caller that
    // omits it is refused (`requireRequestWorkspace`). The id is handed to
    // `chat()` below so both halves of the turn run in one workspace.
    const wsId = requireRequestWorkspace(request.workspaceId);
    // Built on demand, not up front: `resolveRequestModelString` refuses a
    // model outside the allowlist, and on a resume its result is discarded in
    // favour of the pin. Evaluating eagerly would refuse a request over a value
    // the turn never uses.
    const makeCreateOpts = (): CreateConversationOptions => ({
      ownerId,
      workspaceId: wsId,
      // Bind here too: the detached-turn path creates the conversation before
      // delegating to `chat()`, so without this a detached conversation would
      // reach `_chatInner` already existing and unpinned.
      model: this.resolveRequestModelString(request.model),
      ...(request.newConversationId ? { id: request.newConversationId } : {}),
    });

    // The conversation's store: the caller's partition of the workspace this
    // turn acts in. A named conversation must already be there, or this throws
    // before anything shared moves.
    const store = await this.resolveChatStore(request.conversationId, wsId, ownerId);
    const scope: ContractScope = { workspaceId: wsId, ownerId };

    // This door creates conversations too, so its binding resolves under the
    // same context as the chat door's — see `buildTurnContext`.
    const turnCtx = await this.buildTurnContext(requestIdentity, wsId);

    // Reserve the run (throws RunInProgressError if one is already active). The
    // returned signal is the RunBus's — NOT the HTTP request's — so a client
    // disconnect won't abort generation.
    //
    // For a provided id: authorize, THEN reserve the run, so an unauthorized
    // caller never flips `isActive`. A provided id is only ever resumed, never
    // created, so a concurrent start on the same id meets `RunInProgressError`
    // at `begin`. A fresh conversation has no id until create(), so that path
    // begins after.
    let conversationId: string;
    let signal: AbortSignal;
    if (request.conversationId) {
      const existing = await store.load(request.conversationId);
      if (!existing) throw new ConversationNotFoundError(request.conversationId, wsId);
      // Defense in depth: `resolveChatStore` opened the caller's own partition,
      // so a record owned by someone else there means a corrupt file, not a
      // path a request can reach.
      if (existing.ownerId !== ownerId) {
        throw new ConversationAccessDeniedError(request.conversationId, ownerId);
      }
      // Second authz gate (resume): the owner must still be a member of the
      // conversation's workspace. This is an ADMISSION check, ahead of the bus
      // reservation — `startRun` holds the gate itself, but by then this door
      // has already answered the HTTP request with a conversation id and
      // detached, so a refusal there would surface as an error frame on the
      // stream rather than a 403. Refuse before `begin` mutates shared run
      // state. Reads stay owner-gated.
      await this.assertOwnerIsWorkspaceMember(request.conversationId, wsId, ownerId);
      conversationId = existing.id;
      signal = this.beginTurn(conversationKey(scope, conversationId), conversationId);
    } else {
      conversationId = (await runWithRequestContext(turnCtx, () => store.create(makeCreateOpts())))
        .id;
      signal = this.beginTurn(conversationKey(scope, conversationId), conversationId);
    }
    const turnKey = conversationKey(scope, conversationId);

    // Seed the run stream with the user's message so the turn is
    // self-contained: any viewer (sender, other tab, post-refresh) can
    // reconstruct user + assistant from replay alone, no optimistic client
    // state required.
    this.publishTurnEvent(turnKey, "user.message", {
      content: request.message,
      ...(ownerId ? { userId: ownerId } : {}),
      ...(request.pluginRequestAnswer ? { pluginRequestAnswer: request.pluginRequestAnswer } : {}),
      timestamp: new Date().toISOString(),
    });

    const busSink = this.createRunBusSink(turnKey);
    // Detached: run to completion regardless of the caller's connection.
    void this.chat({ ...request, workspaceId: wsId, conversationId, signal }, busSink)
      .then((result) => {
        // Publish a terminal `done` carrying the final result so viewers
        // finalize the assistant message, then close the run.
        this.publishTurnEvent(turnKey, "done", chatResponseBody(result));
        this.runBus.end(turnKey, "done");
      })
      .catch((err) => {
        if (signal.aborted) {
          this.publishTurnEvent(turnKey, "cancelled", {});
          this.runBus.end(turnKey, "cancelled");
        } else {
          this.publishTurnEvent(turnKey, "error", {
            error:
              err instanceof ModelAuthError ||
              err instanceof ModelCallError ||
              err instanceof AgentRuntimeError ||
              err instanceof BudgetNeedsGatewayError ||
              err instanceof BudgetNeedsGrantsError
                ? err.code
                : "engine_error",
            message: err instanceof Error ? err.message : String(err),
          });
          this.runBus.end(turnKey, "error");
        }
      })
      // The owner's conversation views read `active` from the RunBus on each
      // list. The turn's own writes announce while the run is active, so a view
      // learns a turn started; its last write lands before the run ends, so the
      // end has to be announced here, after the RunBus has moved.
      .finally(() => this.announceIdentitySourceChange("conversations", ownerId));

    return { conversationId };
  }

  /**
   * Live fan-out hook for detached-turn events. The API layer sets this to
   * forward each published event to the per-conversation SSE manager so
   * connected viewers tail in real time. Buffering/replay stays in the RunBus;
   * this is purely the live edge. `key` is the conversation's
   * {@link conversationKey}, the key its viewers subscribe under.
   */
  onTurnEvent?: (key: string, event: BufferedRunEvent) => void;

  /** Replay snapshot of an in-flight turn for a newly connecting viewer. */
  getTurnReplay(
    scope: ContractScope,
    conversationId: string,
    afterSeq: number,
  ): BufferedRunEvent[] {
    return this.runBus.bufferedSince(conversationKey(scope, conversationId), afterSeq);
  }

  /** Publish a frame the runtime builds itself: typed by the conversation stream's catalog. */
  private publishTurnEvent<K extends TurnFrame>(
    key: string,
    type: K,
    data: ConversationStreamEvents[K],
  ): void {
    this.publishToRunBus(key, type, data);
  }

  /** Publish to the RunBus (buffer/replay) and fan out live (SSE viewers). */
  private publishToRunBus(key: string, type: string, data: unknown): void {
    const buffered = this.runBus.publish(key, type, data);
    if (buffered) this.onTurnEvent?.(key, buffered);
  }

  /**
   * EventSink that forwards a turn's run events into the RunBus, verbatim,
   * when its viewers receive them (`isStreamedRunEvent`).
   * `src/api/schemas/events-drift-guard.ts` holds each forwarded payload to its
   * `ConversationStreamEvents` entry.
   */
  private createRunBusSink(key: string): EventSink {
    return {
      emit: (event: RunEvent) => {
        if (!isStreamedRunEvent(event)) return;
        this.publishToRunBus(key, event.type, event.data);
      },
    };
  }

  private async _chatInner(request: ChatRequest, requestSink?: EventSink): Promise<ChatResult> {
    // The chat door. It resolves WHOSE run this is and WHICH conversation it
    // belongs to, then hands a `RunSpec` to `startRun` — the establishment
    // sequence itself (membership, tools, prompt, budget, sinks, engine) lives
    // there and is shared with every other trigger.
    //
    // Identity resolution is strict, with no fallback: `request.identity`
    // MUST be set, under every identity provider (`dev` included). Auth
    // middleware populates it on the HTTP doors; an in-process caller passes
    // it. Absence throws, never "owned by usr_default."
    //
    // The check runs BEFORE any IO so a bad-state call rejects synchronously
    // (acceptance criterion: identity required). The same rule resolves files
    // for the REST upload/serve handlers and the host-resources resolver, so an
    // upload and its rehydration share a store.
    const requestIdentity = requireRequestIdentity(request.identity);
    const ownerId = requestIdentity.id;

    // The conversation's workspace — the binding, and the ONE workspace this
    // turn resolves against: the workspace the request addresses
    // (`request.workspaceId`, from the URL on the HTTP chat door; a caller
    // that omits it is refused). A new chat is born
    // there and stays there for its whole life; a resumed one must already be
    // stored there, so the workspace a request names is the one the turn runs
    // in. It is what the run is walled to AND what its prompt narrates.
    const convWsId = requireRequestWorkspace(request.workspaceId);
    // The turn's reads of its conversation end with the turn (its writes do not).
    const store = await this.resolveChatStore(
      request.conversationId,
      convWsId,
      ownerId,
      request.signal,
    );

    const turnCtx = await this.buildTurnContext(requestIdentity, convWsId);

    // A thunk, not a value: `resolveRequestModelString` refuses a model outside
    // the allowlist, and a resume discards its result in favour of the pin.
    // Evaluated eagerly it would refuse a resume over a model that turn never
    // uses, so it runs only where a conversation is actually created.
    const makeCreateOpts = (): CreateConversationOptions => ({
      ownerId,
      // The conversation's workspace binding — the workspace it's born in.
      // Authoritative: the conversation is stored
      // under `workspaces/<workspaceId>/conversations/<ownerId>/`, and this is
      // fixed for its whole life (no mid-chat workspace switching).
      workspaceId: convWsId,
      // The conversation's model binding, fixed for its whole life.
      model: this.resolveRequestModelString(request.model),
      ...(request.newConversationId ? { id: request.newConversationId } : {}),
    });

    // Resume an existing conversation only if the caller owns it (the ownerId
    // check is the ONLY barrier between users and each other's conversations —
    // it runs in the load-bearing chat path, not just at a higher layer).
    // Inside the turn's context, because `makeCreateOpts` resolves the model
    // binding and the tint that lets a person's preference outrank the org
    // default reads identity from there. See `buildTurnContext`.
    const { conversation, resumed } = await runWithRequestContext(turnCtx, () =>
      this.loadOrCreateConversation(request, store, makeCreateOpts, ownerId, convWsId),
    );

    // The conversation's binding wins over both the request override and the
    // configured slot: a conversation runs on one model for its life, so a
    // slot change retargets new conversations only. `makeCreateOpts` above
    // carries the pin, so a conversation created on this path is already bound
    // and this reads back what it was born with.
    const resolvedModelString = conversation.model;

    const handle = await this.startRun({
      trigger: "chat",
      principal: { identity: requestIdentity, ownerId },
      workspaceId: convWsId,
      briefingWorkspaceId: convWsId,
      conversation: { store, conversation, resumed },
      input: {
        content: buildUserMessageContent(request),
        userId: requestIdentity.id,
        ...(request.fileRefs?.length ? { fileRefs: request.fileRefs } : {}),
        ...(request.pluginRequestAnswer
          ? { pluginRequestAnswer: request.pluginRequestAnswer }
          : {}),
        // A chat matches trigger phrases against what the person actually typed
        // — not the assembled content blocks, which carry upload placeholders.
        matchOn: request.message,
        ...(request.allowedTools ? { allowedTools: request.allowedTools } : {}),
        ...(request.appContext ? { appContext: request.appContext } : {}),
      },
      budget: {
        ...(request.maxIterations !== undefined ? { maxIterations: request.maxIterations } : {}),
      },
      model: resolvedModelString,
      ...(request.signal ? { signal: request.signal } : {}),
      ...(requestSink ? { sink: requestSink } : {}),
      // An aborted chat turn has already persisted everything it did to the
      // conversation log, and the caller (`startTurn`) tells cancel from error
      // by reading the signal it owns.
      onAbort: "throw",
      // The first turn's title starts with the turn, from the person's message
      // alone, and runs beside it (best-effort): the topic is the message's,
      // so nothing about it waits for the reply. It broadcasts
      // `conversation.title` on the global SSE, routed by `conversationId`.
      // Inside the RUN's context even though it outlives the run: the call
      // bills this conversation, and the context carries that attribution and
      // the workspace's `models.fast` override, which decides the model.
      onEstablished: () => this.maybeGenerateTitle(conversation, request, store),
    });

    // The store records the turn's events as the engine emits them, without
    // waiting. Settle them before answering, so a reload after the reply (or
    // after a detached turn's `done`) reads the reply.
    await store.flush();

    return {
      response: handle.output,
      conversationId: conversation.id,
      skillName: handle.skillName,
      toolCalls: handle.toolCalls,
      stopReason: handle.stopReason,
      usage: handle.usage,
      costUsd: handle.costUsd,
    };
  }

  /**
   * Unattended agent execution. Sibling door to `chat()` for scheduled
   * tasks, operator-run tasks, eval runs, and embedded callers.
   *
   * Contract differences vs. `chat()`:
   *  - Each call is a one-shot run that produces a deliverable, not a
   *    conversation: nothing is persisted to a conversation store, there is no
   *    resume, and no concurrency lock (a re-entrant scheduler tick on the same
   *    task is two runs, which is the correct semantic — each tick is its
   *    own run).
   *  - The prompt goes in as a plain user message — no content parts, no file
   *    refs, and no trigger matching: a task description is not a phrase a skill
   *    should claim. A skill bound to a tool reaches the model when the run
   *    calls that tool, as in chat.
   *  - The prompt is composed in task mode: `TASK_IDENTITY` leads the
   *    `<runtime-context>` head on the run's user message, so the model
   *    produces a deliverable rather than a conversational reply while the
   *    cached system prefix stays the one a chat in the workspace writes.
   *    The runtime owns this framing — connectors cannot spoof it by wrapping the
   *    user message.
   *  - `workspaceId` is required: that workspace's tool scope and briefing,
   *    and the one workspace the run is walled to. A request naming none is
   *    refused; the runtime never chooses a workspace for it.
   *  - An abort returns what the run accomplished instead of throwing: nothing
   *    else records this run's events, so silent abandonment would lose them.
   *    A run aborted while it waits for a slot never started, so it rejects
   *    with an `AbortError`.
   *  - The run is admitted first: it holds one of the runtime's unattended run
   *    slots while it executes, and waits in the run queue when none is free
   *    (`getRunAdmission`). A chat is never admitted.
   */
  async executeTask(request: TaskRequest, requestSink?: EventSink): Promise<TaskResult> {
    // A slot the caller already holds is this run's from here on, so it is
    // released on every exit, the refusals below included.
    let lease =
      request.admission && this.getRunAdmission().owns(request.admission)
        ? request.admission
        : undefined;
    try {
      // Identity resolution mirrors chat(): no identity throws. Scheduler
      // callers pass `{ id: task.ownerId }` as a minimal identity.
      const requestIdentity = requireRequestIdentity(request.identity);

      // The run's single working workspace. Tool scope, skill/connector scope,
      // connector overlays, model slots, and file provenance all key off it.
      const runWsId = requireRequestWorkspace(request.workspaceId);

      // Admission, before anything is built: every unattended run holds one of
      // the runtime's run slots for as long as it executes, whatever source
      // started it (ADR-0045). See `src/runtime/admission.ts`.
      lease ??= await this.getRunAdmission().acquire(
        {
          workspaceId: runWsId,
          ...(request.admissionKey !== undefined ? { key: request.admissionKey } : {}),
        },
        request.signal,
      );

      return await this.runTask(request, requestIdentity, runWsId, requestSink);
    } finally {
      lease?.release();
    }
  }

  /** The admitted body of {@link executeTask}: hand the run to the door and shape its result. */
  private async runTask(
    request: TaskRequest,
    requestIdentity: UserIdentity,
    runWsId: string,
    requestSink: EventSink | undefined,
  ): Promise<TaskResult> {
    const ownerId = requestIdentity.id;
    const handle = await this.startRun({
      // A task fires as `schedule` (a cron tick) or `manual` (Run now);
      // anything driving the runtime directly is `api`.
      trigger: request.trigger ?? "api",
      principal: { identity: requestIdentity, ownerId },
      workspaceId: runWsId,
      briefingWorkspaceId: runWsId,
      input: {
        content: [{ type: "text", text: renderUnattendedPrompt(request) }],
        userId: requestIdentity.id,
        ...(request.allowedTools ? { allowedTools: request.allowedTools } : {}),
        ...(request.consentedTools ? { consentedTools: request.consentedTools } : {}),
        ...(request.skills?.length ? { skills: request.skills } : {}),
      },
      budget: {
        ...(request.maxIterations !== undefined ? { maxIterations: request.maxIterations } : {}),
        ...(request.maxRunInputTokens !== undefined
          ? { maxRunInputTokens: request.maxRunInputTokens }
          : {}),
        ...(request.maxRunDurationMs !== undefined
          ? { maxRunDurationMs: request.maxRunDurationMs }
          : {}),
        ...(request.spendAccounts ? { spendAccounts: request.spendAccounts } : {}),
      },
      ...(request.labels !== undefined ? { labels: request.labels } : {}),
      model: this.resolveRequestModelString(request.model),
      ...(request.thinkingEffort ? { thinkingEffort: request.thinkingEffort } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
      ...(request.runId ? { runId: request.runId } : {}),
      ...(requestSink ? { sink: requestSink } : {}),
      onAbort: "partial",
    });

    // The deliverable (the final message), the activity log (toolCalls), the usage and
    // the files it wrote go back to the caller, which reports the run.
    return {
      output: handle.finalText,
      runId: handle.runId,
      toolCalls: handle.toolCalls,
      stopReason: handle.stopReason,
      ...stopDetail(handle),
      usage: handle.usage,
      costUsd: handle.costUsd,
      ...(handle.unpricedCalls ? { unpricedCalls: handle.unpricedCalls } : {}),
      ...(handle.toolUsage ? { toolUsage: handle.toolUsage } : {}),
      skillsDelivered: handle.skillsDelivered,
      filesWritten: this.takeFilesWritten(handle.runId),
    };
  }

  /**
   * The files a run reads its attachments' bodies from: the bound plugin, as
   * `host` walled to the run's workspace and owner, with the turn's
   * conversation or the run's id in the context. Null when files are off.
   */
  private runFiles(workspaceId: string, ownerId: string, ctx: RequestContext): RehydrateFiles {
    const host = this.getFiles();
    if (!host) return null;
    const scope: OwnerScope = { workspaceId, ownerId };
    if (ctx.conversationId) scope.conversationId = ctx.conversationId;
    if (ctx.runId) scope.runId = ctx.runId;
    return { host, scope };
  }

  /**
   * Record a successful `create` on the files contract made inside a run: its
   * `files://<file.id>` and the `file.filename` from the call's own output
   * (`{ file }`). No other tool's output is read for files.
   */
  private recordFileWritten(tool: string, result: ToolResult): void {
    const runId = getRequestContext()?.runId;
    if (tool !== "create" || result.isError || !runId) return;
    const out = (result.structuredContent ?? {}) as { file?: { id?: unknown; filename?: unknown } };
    const file = out.file;
    if (typeof file?.id !== "string" || typeof file.filename !== "string") return;
    const written = this._filesWritten.get(runId) ?? [];
    written.push({ uri: fileIdToUri(file.id), name: file.filename });
    this._filesWritten.set(runId, written);
  }

  /** The files a run wrote (see {@link recordFileWritten}), taken: the record is the run's alone. */
  private takeFilesWritten(runId: string): TaskResult["filesWritten"] {
    // Optional because a prototype-built test double has no fields.
    const written = this._filesWritten?.get(runId) ?? [];
    this._filesWritten?.delete(runId);
    return written;
  }

  /**
   * The run-start door — the one place an agent run is established.
   *
   * Every trigger describes its run as a {@link RunSpec} and comes through
   * here: chat, a tasks cron tick, an operator's Run now, an embedded
   * caller. What the door owns, once, for all of them:
   *
   *  - the membership re-check for the workspace the run acts in;
   *  - the active tool set (workspace tools + identity tools, role-filtered,
   *    surfaced) and the prompt composed over it;
   *  - the model's output ceiling, thinking budget, and message budget;
   *  - the event-sink chain and its per-call workspace attribution;
   *  - the engine, and the request context it runs under.
   *
   * What it does NOT own is what the *caller's* resource means: resolving a
   * conversation, telling the client its id, generating a title, persisting a
   * run result. Those stay with the door that has a resource to keep.
   *
   * The value of one door is that an invariant asserted here holds for every
   * way of waking the agent, including ways that do not exist yet — where two
   * doors each re-implementing it hold it only until the third forgets.
   */
  async startRun(spec: RunSpec): Promise<RunHandle> {
    // No run is composed over a runtime still assembling its registries. See
    // `_bootReady`. Optional because a prototype-built test double has no fields.
    await this._bootReady?.promise;
    // The description's own bounds first: labels out of bounds refuse the run
    // before anything is checked, appended, or started. The door reads no key
    // and parses no value (`src/runtime/labels.ts`).
    assertRunLabels(spec.labels);
    const { ownerId } = spec.principal;
    const binding = spec.conversation;
    // A run with a person in the loop. The only axis `trigger` decides: it
    // keeps the durable-authoring tools an unattended run must not reach, and
    // frames the prompt as a conversation rather than a deliverable.
    const attended = spec.trigger === "chat";

    // ── The gate ────────────────────────────────────────────────────────────
    // Current membership of the workspace the run acts in, for every run that
    // CONTINUES something established earlier — a resumed conversation, a
    // task authored weeks ago. Their workspace was membership-validated
    // when they were created, and that is precisely the check that goes stale:
    // without this, a member offboarded from the workspace keeps acting in it,
    // through its tools and its connectors, for as long as the resource lives.
    //
    // A run that establishes its own resource skips it. The workspace a new
    // conversation is born in is the one the caller's own door just validated
    // (`requireWorkspace` on `/v1/workspaces/<wsId>/chat*`), and the conversation is sealed to
    // that workspace from here on — re-checking would be the same check twice.
    //
    // ADR-0007 puts this at session establishment on every door. This IS the
    // door, so the invariant holds by construction rather than by each caller
    // remembering to re-implement it. It runs before the opening message is
    // written and before any tool is bound, so a refused run touches nothing.
    //
    // The two refusals differ because the callers' contracts do, not because
    // the check does: a chat resume is a 403 to a person; a task run is
    // a SKIPPED run the scheduler retries, self-healing the moment the owner is
    // re-added.
    if (
      (!binding || binding.resumed) &&
      !(await this.isPrincipalWorkspaceMember(spec.workspaceId, ownerId))
    ) {
      throw binding
        ? new ConversationWorkspaceAccessDeniedError(
            binding.conversation.id,
            ownerId,
            spec.workspaceId,
          )
        : new WorkspaceMembershipRevokedError(ownerId, spec.workspaceId);
    }

    // The run's correlation anchor, stamped on the request context for audit
    // and file correlation and returned to the caller. A caller that handed out
    // a handle for the run before it started names the id it minted.
    const runId = spec.runId ?? `run_${crypto.randomUUID().slice(0, 12)}`;
    const agentRuntime = this.agentRuntimeFor(spec);

    const { workWorkspace, activeWorkspace } = await this.resolveRunWorkspaces(spec);
    const briefingWsId = spec.briefingWorkspaceId;
    const reqCtx = buildRunContext(spec, runId, workWorkspace, attended);

    // ── The opening message ─────────────────────────────────────────────────
    // A run with a conversation appends it to the log and reads the whole
    // history back; a one-shot run's input IS the message. Appending here,
    // after the gate, is what keeps a refused resume from writing to a log it
    // may no longer act in.
    const userMessage = buildOpeningMessage(spec.input);
    if (binding) await appendOpeningMessage(binding, userMessage);
    callEstablished(spec, reqCtx, runId);

    // Read the resumed conversation once, before composition: calibration, the
    // history projection, and what the conversation already carries (ADR-0066)
    // all come from this one read. The append-only JSONL can be large even after
    // history compaction.
    const { recordedHistory, estimateCorrection } = await calibrationForConversation(
      binding,
      spec.model,
    );

    const composed = await this.composeRun(spec, {
      attended,
      briefingWsId,
      activeWorkspace,
      carry: carryOf(recordedHistory, userMessage),
    });
    const { tools, skill, systemPrompt, stableSystem, volatileHead } = composed;

    // ── The budget ──────────────────────────────────────────────────────────
    // Resolved against the run's model so the cap fits that model's own
    // ceiling. `maxOutputTokens` is not an input to `resolveThinking` — it
    // reaches the engine on RunConfig, which is the only layer that knows
    // whether the provider meters thinking in tokens at all.
    const resolvedMaxOutputTokens = resolveMaxOutputTokens({
      configValue: this.config.maxOutputTokens,
      model: spec.model,
    });
    const resolvedThinking = resolveThinking({
      configMode: this.config.thinking,
      configEffort: spec.thinkingEffort ?? this.config.thinkingEffort,
      configBudgetTokens: this.config.thinkingBudgetTokens,
      model: spec.model,
    });
    // Compose the per-call message budget from the model's actual context
    // window minus the static per-call overhead. The configured value is
    // treated as a CAP — never a target. Per-run override beats config beats
    // default. See `src/runtime/resolve-message-budget.ts`.
    const messageBudget = resolveMessageBudget({
      model: spec.model,
      configMaxInputTokens: this.getMaxInputTokens(),
      systemPrompt,
      tools,
      maxOutputTokens: resolvedMaxOutputTokens,
      estimateCorrection,
    });

    // ── The messages ────────────────────────────────────────────────────────
    const effectiveHistory = await this.resolveRunHistory(
      binding,
      userMessage,
      reqCtx,
      messageBudget.budget,
      recordedHistory,
    );

    // An attachment's `files://` URI is resolved in the workspace the run acts
    // in, walled to its owner, never another workspace's. For a chat that is
    // the workspace its request addresses, where a resumed conversation and its
    // attachments live. For a one-shot run this is a pass-through unless the
    // prompt carries file refs, run for shape consistency with the engine's
    // message contract.
    const messages = await rehydrateUserResources(
      effectiveHistory,
      this.runFiles(spec.workspaceId, ownerId, reqCtx),
      { model: spec.model, maxExtractedTextSize: this.getFileReadMaxBytes() },
    );

    // Build pre-emit run telemetry tied to the engine's runId. The engine fires
    // these immediately after `run.start` and before any LLM call so the log
    // records what the prompt looked like for this run — even if the LLM call
    // fails or the process is killed. Reports the skills composed at turn start:
    // the trigger match and the always-on context skills (persona +
    // org/workspace/user + connector always-on; vendored core excluded).
    const composedSkills = composedSkillNames(composed);
    // The tools a run calls read the composed skills from its request context.
    const runCtx = runRequestContext(reqCtx, composedSkills);
    const skillsLoaded = buildSkillsLoadedPayload(
      collectLoadedSkills({
        trigger: composed.skillMatch,
        alwaysOn: composed.alwaysOnSkills,
      }),
    );
    // Match the first provider attempt: the engine windows the history before
    // sending it. Keep the composed prompt's historical accounting intact:
    // the volatile head moves to the latest user message for caching, but its
    // tokens still belong to the `system_prompt` source in this digest.
    const latestUser = messages.findLast((message) => message.role === "user");
    const runSystem = sendTurnContext({
      stored: effectiveHistory,
      messages,
      stableSystem,
      volatileHead,
      runId,
      binding,
    });
    const injectedUser = messages.findLast((message) => message.role === "user");
    const firstWindow = buildTransformContext(
      messageBudget.budget,
      getProviderFromModel(spec.model),
    )(messages);
    const contextMessages = firstWindow.messages.map((message) =>
      volatileHead && message === injectedUser && latestUser ? latestUser : message,
    );
    const contextAssembled = buildContextAssembledPayload({
      systemPrompt,
      activeTools: tools,
      messages: contextMessages,
      skillsLoaded,
    });

    const deadline = runDeadline({
      signal: spec.signal,
      ownLimitMs: spec.budget.maxRunDurationMs,
      credentialed: this.mintsModelCredential(agentRuntime),
      ceilingMs: this.getRunsConfig().maxRunDurationMs,
      runtimeId: agentRuntime.id,
    });
    const runConfig = this.buildTurnRunConfig({
      model: spec.model,
      requestMaxIterations: spec.budget.maxIterations,
      maxInputTokens: messageBudget.budget,
      maxRunInputTokens: spec.budget.maxRunInputTokens,
      maxOutputTokens: resolvedMaxOutputTokens,
      thinking: resolvedThinking,
      hooks: this.hooks,
      skillsLoaded,
      contextAssembled,
      connectorSkillCandidates: composed.connectorSkillCandidates,
      // From the UN-rehydrated history — this is what makes surface-ONCE hold
      // across turns. A fresh one-shot run has a single user message and no
      // prior history, so its set is empty.
      // A declared or trigger-matched skill is already in the prompt, so no
      // channel delivers it again.
      alreadyInjectedConnectorSkills: [
        ...this.collectInjectedConnectorSkills(effectiveHistory),
        ...composedSkills,
      ],
      // Also from the un-rehydrated history, for the same reason.
      schemaReads: collectSchemaReads(effectiveHistory),
      signal: deadline.signal,
    });

    // The per-run accumulator prices every run, and stands in for the engine's
    // totals where an abort must still report — see {@link createPartialRunAccumulator}.
    const partial = createPartialRunAccumulator();
    const deliveries = createSkillDeliveryLog(composed.declaredSkills);
    // Debits what a gateway-held run reports (`openSpendAccounts`), bound once
    // the accounts are open below.
    let settle: EventSink | undefined;
    const sinks = [
      ...this.buildRunSinks(spec, binding, partial.sink),
      deliveries.sink,
      { emit: (event: RunEvent) => settle?.emit(event) },
    ];

    // ── The engine ──────────────────────────────────────────────────────────
    // The engine's tool router is identity-bound but WALLED to one workspace.
    // It lists tools via `listToolsForWorkspace(workspaceId)` (the run's
    // workspace + identity tools) and dispatches each call through the
    // orchestrator (`routeToolCall`), which enforces the wall and constructs a
    // fresh `WorkspaceContext` from the parsed wsId. The hot path does NOT read
    // `runtime.requireWorkspaceId()` — per-call scope comes from the routed
    // namespace.
    //
    // The per-event sink is a wrapper around the run's sinks that stamps
    // `workspaceId` (resolved from the namespace) onto `tool.progress` /
    // `tool.done` events — the audit-attribution contract. We can't compute the
    // field from `requireWorkspaceId()` because it doesn't exist at the session
    // level anymore; we store the (call.id → wsId) mapping at dispatch time and
    // read it when the event fires.
    const perCallWorkspaceMap = new Map<string, string>();
    const runSink = new MultiEventSink(
      sinks.map((inner) => this._wrapSinkWithWorkspaceAttribution(inner, perCallWorkspaceMap)),
    );
    const identityToolRouter = this._buildIdentityToolRouter({
      identityId: ownerId,
      workspaceId: spec.workspaceId,
      perCallWorkspaceMap,
      runTools: spec.input,
      attended,
    });

    // Tool handlers that need the per-call workspace must come through a
    // `WorkspaceContext` constructed by the orchestrator, NOT via
    // `runtime.requireWorkspaceId()` — that reads the ambient context's
    // `workspaceId`, which is the right answer for session-scoped reads
    // (overlays, file store) and the wrong one for per-call data. Per-call
    // handlers should take a `WorkspaceContext` argument from the dispatch
    // path instead.
    runConfig.isToolEligible = (tool) =>
      isToolEligible(tool, getRequestContext()?.identity?.orgRole, this._features);

    // ── The spend accounts ──────────────────────────────────────────────────
    // Held open for exactly as long as the engine runs, so a balance shared
    // with other runs in flight lives until the last of them ends.
    const spend = this.openSpendAccounts(spec);
    settle = spend.settle;

    // Tell the client its conversation id (and the model it is bound to)
    // immediately, before the first token.
    if (binding) {
      this.emitChatStart(spec.sink, binding.conversation.id, binding.conversation.model);
    }

    const conversationId = binding?.conversation.id ?? null;
    const skillName = skill?.manifest.name ?? null;

    // Root span for the run — the common chokepoint for every entry point.
    // Opened inside runWithRequestContext so the verified identity is in scope;
    // the tool.dispatch spans nest under it.
    let result: RunResult;
    let stoppedText = "";
    try {
      result = await runWithRequestContext(agentExecutionContext(runCtx, agentRuntime), () =>
        withSpan(
          "agent.turn",
          {
            "llm.model": spec.model,
            "run.trigger": spec.trigger,
            "run.runtime": agentRuntime.id,
            ...requestIdentityAttrs(),
          },
          () =>
            agentRuntime.execute(
              {
                runId,
                conversationId,
                system: runSystem,
                messages,
                tools,
                config: runConfig,
                // The agent folds its own history mid-turn, as the door folds
                // between turns: only with compaction on and a conversation to
                // bill the summary to.
                ...(this.config.features?.compaction && binding
                  ? { compaction: { model: this.getModelSlot("fast") } }
                  : {}),
                ...this.runModelCredential(
                  agentRuntime,
                  runId,
                  spec.workspaceId,
                  deadline,
                  spend.grant,
                ),
              },
              {
                tools: identityToolRouter,
                events: runSink,
                billSummary: (model, usage, llmMs) =>
                  binding
                    ? this.billCompactionUsage(
                        binding.store,
                        binding.conversation.id,
                        model,
                        usage,
                        llmMs,
                      )
                    : recordLlmCall({ source: "compaction", model, usage, llmMs }),
                stoppedWith: (finalText) => {
                  stoppedText = finalText;
                },
              },
            ),
        ),
      );
    } catch (err) {
      // Non-abort errors are genuine failures — rethrow so the caller records a
      // real failure. An abort is only recoverable where the door asked for it:
      // a run with no conversation has nothing else holding its events, so
      // returning what it accomplished (tagged `aborted`, letting the caller
      // classify timeout-vs-cancel from its own signal) beats abandonment.
      if (!isReportableAbort(spec, runConfig.signal)) throw err;
      return {
        runId,
        conversationId,
        context: reqCtx,
        output: "",
        finalText: stoppedText,
        skillName,
        toolCalls: partial.toolCalls,
        stopReason: "aborted",
        usage: partial.usage(spec.model),
        costUsd: partial.costUsd(),
        ...unpricedOf(partial),
        ...toolUsageOf(partial),
        skillsDelivered: deliveries.list,
      };
    } finally {
      deadline.clear();
      spend.release();
    }

    return {
      runId,
      conversationId,
      context: reqCtx,
      output: result.output,
      finalText: result.finalText,
      skillName,
      toolCalls: result.toolCalls,
      ...attributeGrantStop(result, spend),
      usage: {
        ...result.usage,
        model: spec.model,
        llmMs: result.llmMs,
        iterations: result.iterations,
      },
      costUsd: partial.costUsd(),
      ...unpricedOf(partial),
      ...toolUsageOf(partial),
      skillsDelivered: deliveries.list,
    };
  }

  // ── run-start door helpers ───────────────────────────────────────

  /**
   * Whether a run on this runtime is held to its terms by the model gateway: its
   * model calls carry a credential the door mints per run, and the gateway said
   * it enforces the grant that credential carries (ADR-0063).
   */
  private holdsByGrant(agentRuntime: AgentRuntime): boolean {
    return (
      this.mintsModelCredential(agentRuntime) && this._gatewayProviders?.enforcesGrants() === true
    );
  }

  /** Whether a run on this runtime carries a per-run model credential the door mints. */
  private mintsModelCredential(agentRuntime: AgentRuntime): boolean {
    return agentRuntime.capabilities.modelCredential === "session";
  }

  /**
   * The run's model credential, minted as the run starts and held in memory
   * only (ADR-0057), lasting as long as the run may (`runDeadline`). Empty for a
   * run on a runtime that takes none.
   */
  private runModelCredential(
    agentRuntime: AgentRuntime,
    runId: string,
    workspaceId: string,
    deadline: RunDeadline,
    grant: number | undefined,
  ): { modelCredential?: string; tokenBudget?: number } {
    if (!this.mintsModelCredential(agentRuntime)) return {};
    return {
      modelCredential: this._runKey.mintModelCredential({
        runId,
        workspaceId,
        ...(deadline.limitMs !== undefined ? { maxRunDurationMs: deadline.limitMs } : {}),
        ...(grant !== undefined ? { grant } : {}),
      }),
      // The agent is told the grant its credential carries, as its token
      // budget, and only then.
      ...(grant !== undefined ? { tokenBudget: grant } : {}),
    };
  }

  /**
   * The door's own model work (a title, a history fold's summary) on `slot`'s
   * model, as an internal run on the default runtime, whichever runtime that
   * is (ADR-0088): the runtime never calls a model itself. A runtime that
   * brings its own model (`ownModel`, a CLI signed in to a person's
   * subscription) keeps the one its agent picks for the work. The run's model
   * credential is the door's, as a turn's: naming the run that caused the work,
   * with no grant, expiring at the work's own bound.
   */
  private auxCompletion(slot: string, source: CompletionSource): Complete {
    const runtime = this.agentRuntimes.select(this.config.execution?.default);
    const runKey = this._runKey;
    return completeOnRuntime({
      runtime,
      model: runtime.capabilities.ownModel ?? slot,
      source,
      credential: ({ subject, workspaceId, boundMs }) =>
        this.mintsModelCredential(runtime)
          ? runKey.mintModelCredential({ runId: subject, workspaceId, maxRunDurationMs: boundMs })
          : undefined,
    });
  }

  /**
   * The agent runtime a run executes on: `execution.default`, which must hold
   * the run's spend budget (spend accounts or an input-token cap) when it has
   * one (`budgetHolder`). Only the model gateway's grant holds one (ADR-0063):
   * without a gateway such a run is refused with `BudgetNeedsGatewayError`
   * (ADR-0086), and with one that does not hold the default to a grant with
   * `BudgetNeedsGrantsError`, since running it would spend unchecked. The
   * choice is made here, before the run starts, never as a retry after a
   * refusal.
   */
  private agentRuntimeFor(spec: RunSpec): AgentRuntime {
    const preferred = this.agentRuntimes.select(this.config.execution?.default);
    const term = budgetTermOf(spec);
    if (!term) return preferred;
    const holder = budgetHolder(
      this.holdsByGrant(preferred),
      Boolean(this.config.execution?.modelGateway),
    );
    if (holder === "gateway") return preferred;
    if (holder === "no_gateway") throw new BudgetNeedsGatewayError(term);
    // A later run may be held only when the default takes the run's credential
    // and the gateway has not yet said whether it enforces grants.
    throw new BudgetNeedsGrantsError(
      term,
      this.mintsModelCredential(preferred) && this._gatewayProviders?.served() === undefined,
    );
  }

  /**
   * Hold the run's spend accounts open for as long as it runs; `release` lets
   * them go, with any reservation still outstanding. Dollars are priced at the
   * run model's rates. A run that names none and caps nothing (every chat) gets
   * nothing.
   *
   * A budgeted run reaches here only on a runtime held by the gateway's grant
   * (`agentRuntimeFor` refused every other). The door never sees its calls, so
   * the run's share of each account is reserved as a whole and the least of
   * those shares and its input-token cap becomes `grant`, which its model
   * credential carries. The calls the runtime reports are debited as they arrive
   * (`settle`, an event sink), drawing the reservation down; `boundBy` is the
   * account that set the grant, or absent when the cap did.
   */
  private openSpendAccounts(spec: RunSpec): {
    release: () => void;
    grant?: number;
    boundBy?: string;
    settle?: EventSink;
    stopOf?: SpendHold["stopOf"];
  } {
    const accounts = spec.budget.spendAccounts ?? [];
    const cap = spec.budget.maxRunInputTokens;
    if (!accounts.length) {
      return cap === undefined ? { release: () => {} } : { release: () => {}, grant: cap };
    }
    const hold = this.getSpendBalances().open(accounts, {
      model: spec.model,
      rates: resolveRates(spec.model),
    });
    const share = hold.reserveRun();
    const cappedBelow = cap !== undefined && cap <= share.tokens;
    return {
      release: () => hold.release(),
      stopOf: hold.stopOf,
      grant: cappedBelow ? cap : share.tokens,
      ...(!cappedBelow && share.accountId !== undefined ? { boundBy: share.accountId } : {}),
      settle: {
        emit(event) {
          if (event.type === "llm.done" && !event.data.transcriptOnly) hold.debit(event.data.usage);
        },
      },
    };
  }

  /**
   * The installed apps the prompt narrates. `wsId` is the conversation's own
   * (chat) or focused (task) workspace; `undefined` (an unfocused task) has none.
   */
  private async briefingApps(wsId: string | undefined): Promise<PromptAppInfo[]> {
    return wsId ? this.buildAppsList(wsId) : [];
  }

  /**
   * The prompt a run reasons with, and the tool surface it reasons over.
   *
   * One phase, because both follow from the trigger match: the matched skill
   * composes into the prompt, and the tools its `allowed-tools` name are suggested
   * at the end of it.
   *
   * Every pool it reads is read exactly once — the filesystem skill tiers, the
   * workspace's server-published connector skills, and the connector-overlay store
   * — and threaded into the selectors, so a run pays one disk pass per pool.
   */
  private async composeRun(
    spec: RunSpec,
    ctx: {
      attended: boolean;
      briefingWsId: string | undefined;
      activeWorkspace: Workspace | null;
      /** What the conversation already brought into context (ADR-0066). */
      carry: ConversationCarry;
    },
  ): Promise<RunComposition> {
    const { attended, briefingWsId, activeWorkspace, carry } = ctx;
    const { identity } = spec.principal;
    const binding = spec.conversation;

    // Conversation-scoped skill suppression, applied to the POOLS rather than
    // to the channel routers. `partitionSkillsByRole` and the engine's hold
    // read the durable `manifest.status` and that logic is correct — a skill the
    // operator retired stays off everywhere. This is the other axis: "not for
    // this task", held in one conversation's own event log, so it steers that
    // conversation without editing a file every other conversation reads. A
    // one-shot run has no log to hold a mute, so its set is empty and every
    // filter below is the identity.
    //
    // EVERY pool that can reach composition is filtered — the conversation
    // pool, the connector pool, and the connector overlays. `suppressibleSkillNames`
    // builds the mute's validation set from the same union, so a name the tool
    // accepts is always a name some filter here will act on.
    const suppressed = binding
      ? collectSuppressedSkillNames(await binding.store.readEvents(binding.conversation.id))
      : new Set<string>();

    const apps = await this.briefingApps(briefingWsId);

    // App scoping (§7 app-aware chat), resolved in the SAME single workspace
    // the run's tools are bound to.
    let focusedApp: FocusedAppInfo | undefined;
    let appState: AppStateInfo | undefined;
    let focusedServerName: string | undefined;
    let focusedSkillUri: string | undefined;
    if (spec.input.appContext) {
      ({ focusedApp, appState, focusedServerName, focusedSkillUri } = await this.resolveFocusedApp(
        spec.input.appContext,
        spec.workspaceId,
      ));
    }

    // ── The tool set ────────────────────────────────────────────────────────
    // An unattended run's `allowedTools`, within its owner's consent, bounds what
    // its router reaches (see `_buildIdentityToolRouter`), so the same predicate
    // bounds what it is shown; otherwise the model is offered tools every call to
    // which is refused.
    const runToolAllowed = attended ? undefined : runToolFilter(spec.input);
    const runAllowedTools = attended ? undefined : spec.input.allowedTools;
    const listedTools = await this.listRunTools(spec.workspaceId, identity, attended);
    const allTools = listedTools.filter((t) => runToolAllowed?.(t.name) ?? true);
    if (runAllowedTools?.length) {
      await this.assertDeclaredToolsReachable(spec.workspaceId, identity.id, runAllowedTools);
    }

    // ── The skill pools ─────────────────────────────────────────────────────
    // Per-run skill pool. The boot-time `this.skillMatcher` only ever scans
    // org-tier dirs (`config.skillDirs` + `globalSkillDir`), never
    // `workspaces/<id>/skills/` or `users/<id>/skills/`, so those tiers could
    // never trigger-match. The merged pool — org + workspace + user, which
    // already folds in the boot matchable + builtin skills (see
    // `loadConversationSkills`) — is a superset of the boot set, so the
    // workspace/user tiers fire too.
    //
    // Partitioned by ROLE once: `context` skills (every tier) compose into the
    // always-on Layer 0/1 channel; `capability` skills feed the conditional
    // channels (keyword matcher + bound-skill delivery). Disjoint by `type`,
    // so nothing is injected twice — no downstream de-dup. Computed ONCE and
    // threaded into the catalog and bound-skill candidates below, so the disk read happens a
    // single time per run.
    const userId = identity.id;
    const { context: poolContext, capability: poolCapability } = partitionSkillsByRole(
      withoutSuppressed(this.loadConversationSkills(spec.workspaceId, userId), suppressed),
    );

    // Server-published skills, discovered and routed by declared strategy. This
    // runs HERE — after the workspace registry exists (`ensureWorkspaceRegistry`
    // above; discovery reads it and silently yields nothing without it), and
    // before the matcher, which takes its `capability` skills as candidates.
    // The partition is threaded into the catalog and candidates below, so
    // discovery happens once per run.
    //
    // No skill is excluded for the app in focus: the system prompt is the same
    // with and without one, so the app's guide skill stays in the catalog or
    // the always-on text, and `focusedGuide` keeps it from being sent twice.
    const connectorPoolRaw = await this.discoverConnectorSkillsByRole(spec.workspaceId);
    // Connector guidance is mutable by name too — `listActivatableSkills` puts it
    // in the catalog the model reads, so it is a name the model will pass.
    const connectorPool = {
      context: withoutSuppressed(connectorPoolRaw.context, suppressed),
      capability: withoutSuppressed(connectorPoolRaw.capability, suppressed),
    };

    const guide = focusedGuide(
      connectorPool,
      focusedApp,
      guideSkillRef(focusedServerName, focusedSkillUri),
    );
    focusedApp = guide.focusedApp;
    const { guideSkill } = guide;

    // Per-run trigger match, over the run's pool AND the workspace's
    // server-published skills. A connector's skill declares `triggers` in the
    // same frontmatter field a filesystem skill does, so it gets the same
    // deterministic (must-fire) channel — which is the point: a phrase fires
    // whether or not the publishing server's tools survived progressive
    // disclosure into the active set, where tool-affinity alone would not.
    //
    // Pool order is load-bearing: `match()` returns the FIRST hit and at most
    // one skill per message, so a workspace-authored skill wins a phrase a
    // connector also claims. The tenant's own authoring beats a vendor's.
    //
    // A chat matches this turn's text first, then its earlier user messages
    // newest first (ADR-0066): a skill a trigger loaded stays composed, and its
    // `allowed-tools` stay direct, until a newer message matches another one.
    let skillMatch: SkillMatch | null = null;
    if (spec.input.matchOn !== undefined) {
      const requestMatcher = new SkillMatcher();
      requestMatcher.load([
        ...poolCapability,
        ...connectorPool.capability.filter((s) => s !== guideSkill),
      ]);
      skillMatch = matchConversation(
        (text) => requestMatcher.match(text),
        spec.input.matchOn,
        carry.userTexts,
      );
    }
    // The trigger match drives both prompt composition (`skill`, the matched
    // Skill) and load telemetry (`skillMatch`, which also carries the phrase).
    const skill = skillMatch?.skill ?? null;

    // `focusedServerName` (the BARE source name whose tools are suggested) is
    // computed in `resolveFocusedApp`. The run gets the call tool's list, which
    // neither the match nor the focus nor the conversation changes; the tools
    // they point to are named in the per-turn head.
    const { tools, callTool } = runToolSurface(allTools, skill, {
      focusedServerName,
      requestAllowedTools: spec.input.allowedTools,
      hasFiles: carry.hasFiles,
    });

    // Per-user preferences, with the person's effective timezone.
    const prefs = await this.promptPrefsFor(identity);
    const workspaceContext = buildWorkspaceContext(briefingWsId, activeWorkspace);

    // Server-published skills route by the strategy they DECLARE: `dynamic`
    // ones join the bound-skill candidates (delivered when the model calls a
    // tool they are bound to); `always` ones (`connectorContext`) compose into
    // the always-on context channel below, the same every-run path filesystem
    // `always` skills use.
    //
    // Workspace-tier skills follow the run's own workspace, matching the
    // briefing / apps / overlay surfaces. Both precomputed pools are threaded
    // in — the skill disk read and the connector discovery each happen once per
    // run, not twice.
    const { context: connectorContextSelected, capability: connectorCapability } = connectorPool;

    // Server-published skills carry no body until one is needed (the MCP Skills
    // Extension forbids fetching a skill's files ahead of need). The `always`
    // skills and the trigger-matched skill are about to reach the model, so
    // this is where their bodies are fetched. A body served from the digest cache
    // is byte-identical turn to turn, so the cached prefix holds. A skill whose
    // body cannot be fetched or verified drops out of this turn.
    const [connectorContext, matchedSkill] = await Promise.all([
      hydrateSkills(connectorContextSelected),
      skill ? hydrateSkill(skill) : Promise.resolve(null),
    ]);
    const composedMatch =
      skillMatch && matchedSkill ? { ...skillMatch, skill: matchedSkill } : null;

    // Always-on context channel: the `always` skills across every tier
    // (core/builtin/org + workspace + user) plus the always-on connector skills.
    const requestContextSkills = [...poolContext, ...connectorContext];
    // The trigger-matched skill is already in the prompt this turn, so no
    // other channel delivers it again.
    const composedNames = [skill, guideSkill].flatMap((s) => (s ? [s.manifest.name] : []));

    // Skill catalog + surface-once candidates share one read of the overlay
    // stores (the workspace's, and the person's own for the connections granted
    // here) — the pools are all computed above on this path
    // already; no second discovery pass. The catalog is name+description only
    // (never load state), so the stable segment's bytes move only on
    // install/authoring events. An unattended run gets the same catalog: it
    // benefits from on-demand guidance at least as much as a chat.
    const connectorOverlayCandidates = candidatesWithoutSuppressed(
      await this.loadConnectorSkillCandidates(spec.workspaceId, userId),
      suppressed,
    );
    // Every run can open the catalog: `nb__use_skill` passes any `allowedTools`
    // (`isToolAllowedForRun`), so the catalog is never offered unopenable.
    const activatable = collectActivatableSkills({
      fsCapability: poolCapability,
      connectorCapability,
      connectorCandidates: connectorOverlayCandidates,
    });
    const skillCatalog = toCatalogEntries(activatable);
    const declaredSkills = await resolveDeclaredSkills(spec.input.skills, activatable, [
      ...requestContextSkills.map((s) => s.manifest.name),
      ...composedNames,
    ]);

    // Declared bodies join the stable Layer 3 section, not the opening message:
    // they are the same on every run of the task, and only the system prefix
    // is cached across runs (the opening message's breakpoint falls after the
    // run's own input, which differs run to run).
    const layer3Entries: Layer3SkillEntry[] = declaredSkills.map((s) => ({
      name: s.name,
      body: s.body,
      scope: s.scope,
      loadedBy: "declared" as const,
      reason: "named by the run's task",
    }));

    // Task mode adds TASK_IDENTITY to the volatile head so an unattended run
    // produces a deliverable rather than a conversational reply, and leaves the
    // stable system prefix the same as a chat's. The runtime owns that framing —
    // a connector cannot spoof it by wrapping the user message.
    const { stableSystem, volatileHead } = composeSystemSegments(
      requestContextSkills,
      matchedSkill,
      apps,
      focusedApp,
      appState,
      prefs,
      workspaceContext,
      layer3Entries,
      attended ? "chat" : "task",
      skillCatalog,
      callTool,
    );
    // Budget + telemetry size counts every segment: the volatile head still
    // consumes context even though it now rides the latest user message instead
    // of the cached system block (the prepend happens after telemetry, below).
    const systemPrompt = foldVolatileHead(stableSystem, volatileHead);

    return {
      tools,
      skill: matchedSkill,
      skillMatch: composedMatch,
      alwaysOnSkills: requestContextSkills,
      connectorSkillCandidates: boundSkillCandidates({
        appInstructions: appInstructionsCandidates(apps),
        fsCapability: poolCapability,
        connectorCapability,
        overlays: connectorOverlayCandidates,
        alreadyComposed: composedNames,
      }),
      declaredSkills,
      guideSkill: guideSkill?.manifest.name ?? null,
      stableSystem,
      volatileHead,
      systemPrompt,
    };
  }

  /**
   * The run's event-sink chain.
   *
   * The engine returns cumulative usage and llmMs in its `RunResult`; the
   * partial accumulator joins every run to price it call by call, and its
   * totals replace the engine's only for a run whose caller must still be told
   * what happened after an abort.
   */
  private buildRunSinks(
    spec: RunSpec,
    binding: RunConversationBinding | undefined,
    partialSink: EventSink,
  ): EventSink[] {
    const sinks: EventSink[] = spec.sink ? [spec.sink, this.defaultEvents] : [this.defaultEvents];
    if (binding) {
      // Conversations are workspace-owned: the conversation's event store is
      // both the active sink for this run's run events (it persists the
      // assistant turn as it streams, so there is no separate append after) and
      // a member of the chain.
      binding.store.setActiveConversation(binding.conversation.id);
      sinks.push(binding.store);
    }
    // On every run: it prices the run. Its usage and tool calls stand in for
    // the engine's only when a run with `onAbort: "partial"` aborts.
    sinks.push(partialSink);
    return sinks;
  }

  /**
   * The two workspaces a run resolves against.
   *
   * The workspace a run ACTS in owns its model slots, its tools, and its file
   * partition; the workspace it is FOCUSED on is the one the prompt narrates
   * (apps, overlays, persona, the "## Workspace" block). They are the same
   * workspace except for an unfocused run, which is housed in a workspace
   * without being about it — so it narrates nothing and takes that
   * workspace's slots.
   */
  private async resolveRunWorkspaces(
    spec: RunSpec,
  ): Promise<{ workWorkspace: Workspace | null; activeWorkspace: Workspace | null }> {
    const workWorkspace = await this._workspaceStore.get(spec.workspaceId);
    const briefingWsId = spec.briefingWorkspaceId;
    if (!briefingWsId) return { workWorkspace, activeWorkspace: null };
    if (briefingWsId === spec.workspaceId) return { workWorkspace, activeWorkspace: workWorkspace };
    return { workWorkspace, activeWorkspace: await this._workspaceStore.get(briefingWsId) };
  }

  /**
   * Refuse an unattended run whose `allowedTools` names tools nothing it can
   * reach matches. The owner declared those tools as the run's job; left to
   * run, it ends normally without ever trying one and reads Succeeded. Checked
   * against the router's set (`listToolsForWorkspace`), not `listRunTools`,
   * which leaves out granted personal connectors.
   */
  private async assertDeclaredToolsReachable(
    wsId: string,
    identityId: string,
    allowedTools: string[],
  ): Promise<void> {
    const reachable = await this.listToolsForWorkspace(wsId, identityId);
    const unavailable = unmatchedAllowedTools(
      allowedTools,
      reachable.map((t) => t.name),
    );
    if (unavailable.length > 0) throw new DeclaredToolsUnavailableError(unavailable);
  }

  /**
   * The ACTIVE tool set for a run: the workspace's tools (one copy of the
   * platform `nb__*` tools + that workspace's apps) plus the caller's identity
   * tools, all bare. There is no cross-workspace union — the orchestrator
   * routes each call into the run's own workspace and denies any other, and
   * `nb__search`'s corpus is that same workspace, so progressive disclosure
   * operates WITHIN it.
   *
   * An unattended run can ingest untrusted content with nobody watching, so
   * both durable-authoring surfaces are subtracted: every contract tool its
   * document marks `unattended: "refused"` (`isUnattendedRefused`: authoring,
   * starting or stopping tasks), and skill authoring (`isTaskForbiddenSkillTool`
   * — durable guidance that would load itself into later conversations). An
   * attended run keeps both; there is a human in the loop. Neither filter needs
   * its own `unattended` check — `attended` is the one axis the run's trigger
   * decides.
   */
  private async listRunTools(
    wsId: string,
    identity: UserIdentity,
    attended: boolean,
  ): Promise<ToolSchema[]> {
    const registry = await this.ensureWorkspaceRegistry(wsId);
    const [allWorkspaceTools, identityTools, admission] = await Promise.all([
      registry.availableTools(),
      this.listIdentitySourceTools(),
      this.toolAdmission(wsId, identity),
    ]);
    const workspaceTools = filterAdmittedTools(allWorkspaceTools, admission);
    const visible = (name: string) => isToolVisibleToRole(name, identity.orgRole);
    return [
      ...workspaceTools
        .filter((t) => visible(t.name) && (attended || !isTaskForbiddenSkillTool(t.name)))
        .map(toToolSchema),
      ...identityTools
        .filter((t) => visible(t.name) && (attended || !this.isUnattendedRefused(t.name)))
        .map(toToolSchema),
    ];
  }

  /**
   * The RAW (un-rehydrated) history the engine reasons about.
   *
   * A run with a conversation loads the log and, when it has outgrown its
   * budget, folds the oldest turns into a summary so the prefix re-anchors once
   * here instead of windowing — and busting the cache — every turn. No-op
   * unless `features.compaction` is on and the store is event-sourced;
   * best-effort, so a summarizer failure falls back to the full history.
   *
   * Compaction plans and persists on the RAW history: rehydration inlines file
   * bytes, which the ts-keyed estimate and the summarizer transcript must not
   * see. NOTE that because the trigger estimate runs pre-rehydration, large file
   * extractions aren't counted toward the threshold, so compaction can
   * under-fire relative to true prompt size; the overflow windowing in
   * `transformContext` still bounds the hard context limit.
   *
   * A one-shot run OPENS on a single message and its loop grows one the same way
   * a chat turn's does, so what it lacks is not size — it is that both folds
   * bill their summarizer call to a conversation, and a one-shot run isn't
   * persisted as one. Extending folding to it needs somewhere to put that cost
   * first.
   */
  private async resolveRunHistory(
    binding: RunConversationBinding | undefined,
    opening: StoredMessage,
    reqCtx: RequestContext,
    budget: number,
    recordedHistory?: StoredMessage[],
  ): Promise<StoredMessage[]> {
    if (!binding) return [opening];
    const history = recordedHistory ?? (await binding.store.history(binding.conversation));
    const compacted = await runWithRequestContext(reqCtx, () =>
      this.maybeCompactHistory(binding.store, binding.conversation.id, history, budget),
    );
    return compacted ?? history;
  }

  /**
   * One tool call, unattended, as a named principal, through the gates a
   * session applies — the third door. See
   * `src/orchestrator/unattended-dispatch.ts` for what it checks and in what
   * order; this is the composition root handing it the runtime it routes
   * against.
   *
   * Sibling of `chat()` and `executeTask()` in the same sense the door is a
   * sibling of the other two: it is the entry point for work that arrives with
   * no session behind it. Unlike them it runs no model and writes nothing —
   * no conversation, no run record, no inbox item.
   */
  async dispatchUnattended(opts: UnattendedDispatchOptions): Promise<UnattendedDispatchResult> {
    // Routing reads the workspace registries synchronously; before boot there
    // is no registry to route into. See `_bootReady`.
    await this._bootReady?.promise;
    return dispatchUnattended(this, opts);
  }

  // ── chat / task turn helpers (shared setup) ──────────────────────

  /**
   * Resolve the request model string: a slot name (bare or `alias:`-prefixed)
   * resolves to its configured model; anything else must already be
   * `provider:model`, and a bare id is refused naming the qualified form.
   *
   * Slot reads go through `getModelSlot`, so a workspace's per-request model
   * override (carried on the RequestContext) applies here too. The rest of the
   * pipeline — cost aggregation, capability checks, the max-output and
   * thinking resolvers, provider-options shape, log lines — reads
   * `runConfig.model` and depends on it being qualified.
   *
   * Both request doors (chat and task) resolve through here; a second copy
   * is how the two drift.
   */
  private resolveRequestModelString(requestModel: string | undefined): string {
    // Both of these resolve to operator config, already qualified by the slot
    // reader, and are not the caller's to choose — so neither is gated, except
    // where the default runtime's agent runs one provider's models: a slot
    // naming another provider is refused before anything is bound to it.
    if (requestModel === undefined) return this.runnableSlotModel("default");
    const slot = parseModelSlotRef(requestModel);
    if (slot) return this.runnableSlotModel(slot);

    // A concrete model named by the caller is the one untrusted value here,
    // and it is written to the conversation's immutable pin. An unchecked value
    // would not overspend for a turn; it would seal the conversation to a
    // disallowed model for life, past any later policy change.
    // An empty id is malformed rather than bare, and is refused as not
    // permitted below.
    if (requestModel.trim() !== "") requireQualifiedModelId(requestModel);
    if (!this.isModelPermitted(requestModel)) {
      throw new ModelNotAllowedError(requestModel, this.getConfiguredProviders());
    }
    return requestModel;
  }

  /**
   * A slot's model, refused when the default runtime's agent runs one
   * provider's models (`RuntimeCapabilities.modelProvider`) and the slot names
   * another: every run on it would fail, so the operator's fix is named instead.
   */
  private runnableSlotModel(slot: ModelSlot): string {
    const model = this.getModelSlot(slot);
    const runtime = this.agentRuntimes.select(this.config.execution?.default);
    if (!runtime.capabilities.modelProvider || this.isModelPermitted(model)) return model;
    throw new ModelNotAllowedError(
      model,
      Object.keys(this.getProviderConfigs()),
      `The ${slot} model "${model}" is not one ${runtime.title ?? runtime.id} runs. Change the ${slot} model in Settings to one of its models.`,
    );
  }

  /**
   * Resolve (owning) or create the conversation for a chat turn.
   *
   * Enforces the ownerId privacy gate. The disambiguation between "doesn't exist" (→ create)
   * and "exists but isn't yours" (→ throw) matters: silently creating a new
   * conversation for a foreign id would mask a takeover attempt as a normal flow.
   *
   * `resumed` says which of those happened, and the run-start door reads it: a
   * run that CONTINUES a conversation re-checks membership of its workspace,
   * where one that just created it inherits the check its caller's door made.
   */
  private async loadOrCreateConversation(
    request: ChatRequest,
    store: ConversationEventStore,
    makeCreateOpts: () => CreateConversationOptions,
    ownerId: string,
    convWsId: string,
  ): Promise<{ conversation: Conversation; resumed: boolean }> {
    let conversation: Conversation;
    let resumed = false;
    if (request.conversationId) {
      const existing = await store.load(request.conversationId);
      // Defense in depth, as in `startTurn`: the store is the caller's own
      // partition, so no request reaches this with another owner's record.
      if (existing && existing.ownerId !== ownerId) {
        throw new ConversationAccessDeniedError(request.conversationId, ownerId);
      }
      // `resolveChatStore` found it a moment ago; absent now means it was
      // deleted in between, which is the same answer.
      if (!existing) throw new ConversationNotFoundError(request.conversationId, convWsId);
      resumed = true;
      conversation = existing;
    } else {
      conversation = await store.create(makeCreateOpts());
    }
    return { conversation, resumed };
  }

  /**
   * Resolve the focused-app briefing (§7 app-aware chat) for a request scoped to
   * a specific app: the app descriptor, its bound workspace, the LLM-aware app
   * state (Synapse Feature 2), and the workspace-prefixed source name used to
   * match surfaced tools. Returns empties when the app's source isn't running
   * (or crashed mid-turn) — the wall applies to the briefing too: it can only
   * ever describe an app whose tools this session is allowed to call.
   */
  private async resolveFocusedApp(
    appContext: NonNullable<ChatRequest["appContext"]>,
    convWsId: string,
  ): Promise<{
    focusedApp?: FocusedAppInfo;
    focusedAppWsId?: string;
    appState?: AppStateInfo;
    focusedServerName?: string;
    /**
     * URI of the one skill this briefing carries in `<app-guide>`, so the
     * caller can exclude exactly that skill — and nothing else the same server
     * publishes — from the connector-skill pool.
     */
    focusedSkillUri?: string;
  }> {
    // The app is resolved in the SAME single workspace the session's tools are
    // bound to (`convWsId`), never a scan across the identity's other workspaces.
    const appWsId = convWsId;
    const reg = this._workspaceRegistries.get(appWsId);
    const source = reg?.getSources().find((s) => s.name === appContext.serverName);
    if (!source) return {};

    let focusedApp: FocusedAppInfo;
    let focusedSkillUri: string | undefined;
    try {
      const sourceTools = await source.tools();
      // Primary = the first skill this source lists (listing order), and
      // the only one this briefing carries. Its URI is returned as
      // `focusedSkillUri` so the caller excludes just this skill from the connector
      // pool; every OTHER skill the same server publishes still routes by its
      // declared strategy, exactly as it does outside an app.
      const [primarySkill] = await this.discoverServerSkills(appWsId, appContext.serverName);
      // The entered app's guide rides `<app-guide>` this turn, so its body is
      // needed now.
      const loaded = primarySkill
        ? await this.loadServerSkillBody(appWsId, appContext.serverName, primarySkill.entry)
        : null;
      const skillResource = loaded?.ok ? loaded.body : null;
      // Only claim the exclusion when the body actually reaches the briefing.
      if (skillResource) focusedSkillUri = primarySkill?.uri;
      // Companion reference lives beside the skill (SEP-2640 supporting files share
      // the skill's path), derived from the DISCOVERED URI — never from the source
      // name, whose reverse-DNS slug won't match the skill's short path.
      const referenceUri = primarySkill?.uri.replace(/\/SKILL\.md$/, "/reference");
      const hasReference =
        primarySkill && referenceUri
          ? await this.skillHasFile(source, primarySkill, referenceUri)
          : false;
      focusedApp = {
        name: appContext.appName,
        tools: sourceTools.map((t) => ({
          name: t.name,
          description: t.description,
        })),
        ...(skillResource ? { skillResource } : {}),
        ...(hasReference && referenceUri ? { referenceResourceUri: referenceUri } : {}),
      };
    } catch {
      // Source stopped or crashed — no app briefing this turn.
      return {};
    }

    // appState (LLM-aware UI state) only when the request carries it; the app
    // has already resolved past the guards above.
    const appState: AppStateInfo | undefined = appContext.appState
      ? {
          state: appContext.appState.state,
          summary: appContext.appState.summary,
          updatedAt: appContext.appState.updatedAt,
        }
      : undefined;

    // The focused-app match key is the BARE source name. Tools are named
    // `<source>__<tool>`, and `suggestedTools`' `focusedServerName` matches with
    // `t.name.startsWith(prefix + "__")` — so the key has to be exactly what the
    // emitted names now carry. A `ws_<id>-` prefixed key would match nothing, and
    // the failure is silent: no tool would be recognised as belonging to the
    // focused app, so the app-aware briefing would quietly describe an app whose
    // tools it thinks are absent.
    const focusedServerName = appContext.serverName;

    return {
      focusedApp,
      focusedAppWsId: appWsId,
      appState,
      focusedServerName,
      ...(focusedSkillUri ? { focusedSkillUri } : {}),
    };
  }

  /**
   * Emit the initial `chat.start` on the per-request sink, so the client knows
   * the conversation id and, when there is one, the model it is bound to.
   *
   * The binding rides along because this is the only point at which a client
   * that just created a conversation can learn it: the pin is server state,
   * and a client that instead remembered what it asked for would be reporting
   * its own request rather than the answer.
   *
   * It is the conversation's own `model`, not the model this turn resolved to.
   * They differ on a record that predates the binding, where the turn falls
   * back to current config — announcing that would hand the client a binding
   * the conversation does not have, and it would go stale the next time a slot
   * or a preference moved. Absent means absent.
   */
  private emitChatStart(
    requestSink: EventSink | undefined,
    conversationId: string,
    model: string,
  ): void {
    if (!requestSink) return;
    requestSink.emit({ type: "chat.start", data: { conversationId, model } });
  }

  /**
   * Fire-and-forget first-turn title generation (on the `fast` slot). Persists
   * the title + its aux usage and broadcasts `conversation.title` on the global
   * SSE. Best-effort — a failure only logs.
   *
   * The event names the conversation's owner (`ownerId`), not its workspace:
   * a conversation is private to its owner, and the SSE layer delivers an
   * owner-stamped event to that identity's connections alone (`SSE_ROUTES` in
   * `src/api/events.ts`).
   */
  private maybeGenerateTitle(
    conversation: Conversation,
    request: ChatRequest,
    store: ConversationEventStore,
  ): void {
    if (conversation.title !== null) return;
    // Resolved under the conversation workspace's `models.fast` override, since
    // this runs inside the turn's request context. The run on the default
    // runtime fails on a model it cannot reach, and the title falls back to
    // one cut from the message.
    const titleSlot = this.getModelSlot("fast");
    const titleModel = this.auxCompletion(titleSlot, "title");
    const titleInput =
      request.message ||
      `[Uploaded: ${request.fileRefs?.map((f) => f.filename).join(", ") || "files"}]`;
    // The title call runs the `fast` slot outside the agentic loop; persist its
    // usage as an aux.usage event so it isn't invisible to cost accounting.
    const appendTitleUsage = store.appendEvent?.bind(store);
    // From the message alone: the title starts with the turn, before any reply.
    void generateTitle(titleModel, titleInput, "", (usage, llmMs, model = titleSlot, runtime) => {
      recordAuxLlmCall(runtime, { source: "title", model, usage, llmMs });
      appendTitleUsage?.(conversation.id, {
        ts: new Date().toISOString(),
        type: "aux.usage",
        source: "title",
        model,
        usage,
        llmMs,
      });
    })
      .then(async (title) => {
        await store.update(conversation.id, { title });
        this.defaultEvents.emit({
          type: "conversation.title",
          data: { conversationId: conversation.id, title, ownerId: conversation.ownerId },
        });
      })
      .catch((err) => {
        // Title generation is best-effort; a failed write must not crash the chat
        // (model latency timeout, or ENOENT if the conversation was deleted).
        log.error("[runtime] title generation failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  /** Assemble the per-turn `RunConfig` (present-only `thinking` / `signal`; `isToolEligible` is set by the caller). */
  private buildTurnRunConfig(opts: {
    model: string;
    requestMaxIterations: number | undefined;
    maxInputTokens: number;
    maxRunInputTokens: number | undefined;
    maxOutputTokens: number;
    thinking: RunConfig["thinking"];
    hooks: RunHooks;
    skillsLoaded: SkillsLoadedPayload;
    contextAssembled: ContextAssembledPayload;
    connectorSkillCandidates: RunConfig["connectorSkillCandidates"];
    alreadyInjectedConnectorSkills: RunConfig["alreadyInjectedConnectorSkills"];
    schemaReads: RunConfig["schemaReads"];
    signal: AbortSignal | undefined;
  }): RunConfig {
    return {
      model: opts.model,
      maxIterations: opts.requestMaxIterations ?? this.getMaxIterations(),
      // Surfaced on run.start telemetry; the actual budget enforcement happens
      // inside `hooks.transformContext`.
      maxInputTokens: opts.maxInputTokens,
      ...(opts.maxRunInputTokens !== undefined
        ? { maxRunInputTokens: opts.maxRunInputTokens }
        : {}),
      maxOutputTokens: opts.maxOutputTokens,
      ...(opts.thinking ? { thinking: opts.thinking } : {}),
      maxToolResultSize: this.config.maxToolResultSize,
      hooks: opts.hooks,
      runMetadata: {
        skillsLoaded: opts.skillsLoaded,
        contextAssembled: opts.contextAssembled,
      },
      connectorSkillCandidates: opts.connectorSkillCandidates,
      alreadyInjectedConnectorSkills: opts.alreadyInjectedConnectorSkills,
      ...(opts.schemaReads?.length ? { schemaReads: opts.schemaReads } : {}),
      // Cancellation: thread the caller's signal into the engine, which checks it
      // between iterations and forwards it down to every tool call.
      ...(opts.signal ? { signal: opts.signal } : {}),
    };
  }

  // ── Identity-bound chat helpers ──────────────────────────────────

  /**
   * Construct the chat surface's identity-bound `ToolRouter`.
   *
   * Thin wrapper around `IdentityToolRouter` (`./identity-tool-router.ts`)
   * that wires the audit-attribution hook to the chat-session's per-call
   * workspace map. The map is read by the sink wrap on `tool.progress` /
   * `tool.done` to stamp `workspaceId` from the ROUTED namespace — not the
   * session's focused workspace — so cross-workspace dispatches attribute
   * correctly in audit logs.
   */
  private _buildIdentityToolRouter(opts: {
    identityId: string;
    workspaceId: string;
    perCallWorkspaceMap: Map<string, string>;
    /** The run's tool lists (`allowedTools`, `consentedTools`). */
    runTools: { allowedTools?: string[]; consentedTools?: string[] };
    attended: boolean;
  }): ToolRouter {
    const { identityId, workspaceId, perCallWorkspaceMap, attended } = opts;
    // An unattended run's tools are its owner's limit, so they bound what the run
    // can reach (`runToolFilter`). A chat's `allowedTools` only sets the run's
    // listed tools: the person is present, and an unlisted tool stays callable
    // through `nb__call_tool`.
    const isToolAllowed = attended ? undefined : runToolFilter(opts.runTools);
    return new IdentityToolRouter({
      identityId,
      workspaceId,
      runtime: this,
      caller: attended ? "chat" : "task",
      ...(isToolAllowed ? { isToolAllowed } : {}),
      onWorkspaceDispatch: (callId, wsId) => {
        perCallWorkspaceMap.set(callId, wsId);
      },
    });
  }

  /**
   * Wrap an `EventSink` so `tool.progress` / `tool.done` events carry
   * `workspaceId` from the per-call dispatch map, keyed by the tool call id.
   * The map is populated inside `_buildIdentityToolRouter` BEFORE
   * `source.execute(...)`, so any event for the call finds its entry. The
   * entry stays through `tool.done` so the audit record sees the same field,
   * then is deleted to keep the map bounded.
   *
   * Both payloads declare an optional `workspaceId`, so the wrap copies the
   * payload with the field set and re-emits it under the same type.
   */
  private _wrapSinkWithWorkspaceAttribution(
    inner: EventSink,
    perCallWorkspaceMap: Map<string, string>,
  ): EventSink {
    return {
      emit: (event) => {
        if (event.type !== "tool.progress" && event.type !== "tool.done") {
          inner.emit(event);
          return;
        }
        const wsId = perCallWorkspaceMap.get(event.data.id);
        if (wsId === undefined) {
          inner.emit(event);
          return;
        }
        if (event.type === "tool.done") {
          // Done is terminal — drop the entry now to keep the map bounded
          // across long-running conversations.
          perCallWorkspaceMap.delete(event.data.id);
          inner.emit({ type: "tool.done", data: { ...event.data, workspaceId: wsId } });
          return;
        }
        inner.emit({ type: "tool.progress", data: { ...event.data, workspaceId: wsId } });
      },
    };
  }

  async reloadSkills(): Promise<void> {
    const all = loadAllSkills(this.config.skillDirs, globalSkillDir(this.config));
    const core = [...loadCoreSkills(), ...loadSystemPluginSkills(this._pluginSkillRoots)];
    const combined = [...core, ...all];
    const { context, skills } = partitionSkills(combined);
    this.contextSkills = context;
    this.skillMatcher.load(skills);
  }

  /** Get available tools across all workspace registries (for startup diagnostics). */
  async availableTools(): Promise<ToolSchema[]> {
    // Aggregate tools from all workspace registries for diagnostics
    const allTools: ToolSchema[] = [];
    const seen = new Set<string>();
    for (const reg of this._workspaceRegistries.values()) {
      for (const t of await reg.availableTools()) {
        if (!seen.has(t.name)) {
          seen.add(t.name);
          allTools.push(t);
        }
      }
    }
    return allTools;
  }

  /** Get registered connector/source names across all workspace registries. */
  connectorNames(): string[] {
    const names = new Set<string>();
    for (const reg of this._workspaceRegistries.values()) {
      for (const n of reg.sourceNames()) names.add(n);
    }
    return [...names];
  }

  /**
   * Every distinct `McpSource` across all workspace registries, for health
   * monitoring.
   *
   * De-duplicated by OBJECT IDENTITY, not by name. The de-dup exists because
   * `createWorkspaceRegistry` adds the same platform source *objects* to every
   * workspace registry, so without it each would be monitored once per
   * workspace. Identity handles that case exactly — they are literally the same
   * object — while keeping the sources a name-keyed set would wrongly collapse.
   *
   * A URL connector's source name comes from the connector (`ref.serverName`)
   * and carries no workspace, so the same fleet
   * connector installed in N workspaces yields N SEPARATE `McpSource` instances —
   * separate transports, separate sessions — sharing one name.
   *
   * Generally: **a source name identifies a connector, not an instance.** Any
   * name-keyed collection over sources has to justify itself, because collapsing
   * on the name silently drops every workspace but one. This de-dup was that bug;
   * `discoverServerSkills` was another, and now resolves and caches per
   * workspace.
   *
   * The N returned instances are real work, not amplification: each owns its own
   * connection and has to be reconnected on its own. How that lands in metrics is
   * `src/api/metrics.ts`'s to state, not this comment's.
   */
  mcpSources(): McpSource[] {
    const sources: McpSource[] = [];
    const seen = new Set<McpSource>();
    for (const reg of this._workspaceRegistries.values()) {
      for (const s of reg.getSources()) {
        if (s instanceof McpSource && !seen.has(s)) {
          seen.add(s);
          sources.push(s);
        }
      }
    }
    return sources;
  }

  /** Get all tracked connector instances (unfiltered — use getConnectorInstancesForWorkspace for scoped access). */
  getConnectorInstances(): ConnectorInstance[] {
    return this.lifecycle.getInstances();
  }

  /**
   * Get connector instances visible in a specific workspace.
   *
   * `inst.wsId === wsId` is the authoritative scope — every ConnectorInstance
   * carries a required workspace.
   *
   * `visible.has(serverName)` is load-bearing, not a redundant guard: an
   * installed connector that is not RUNNING — a boot-start that failed, or a
   * connector torn down by a disconnect — must stay out of the agent's view
   * (`buildAppsList`), because `buildAppInfo` carries no liveness
   * into the prompt: a down connector would read as an ordinary usable app whose
   * tools are inexplicably missing. Deleting this filter surfaces every such
   * record as a usable app.
   *
   * The set is built from ESTABLISHED sources — ones that have connected at
   * least once — not merely registered ones. A boot-failed source now stays
   * registered (so it remains visible to HealthMonitor and the unhealthy gauge),
   * which means membership alone would have quietly promoted exactly that class
   * into the prompt. The management UI deliberately does NOT go through here for
   * exactly that reason; `handleListInstalled` reads the lifecycle map directly
   * so it can show a Connect / Reconnect affordance.
   *
   * "Established" deliberately still includes a source whose transport has since
   * dropped: that connector works and heals in place, so hiding it would be the
   * regression, not the fix.
   * That the agent cannot see, or explain, a connector in this state is the open
   * gap tracked in #757.
   */
  getConnectorInstancesForWorkspace(wsId: string): ConnectorInstance[] {
    const wsRegistry = this._workspaceRegistries.get(wsId);
    if (!wsRegistry) return [];
    const visible = new Set(
      wsRegistry.sourceNames().filter((n) => wsRegistry.hasEstablishedSource(n)),
    );
    return this.lifecycle
      .getInstances()
      .filter((inst) => inst.wsId === wsId && visible.has(inst.serverName));
  }

  /** Get the lifecycle manager (for health monitor integration). */
  getLifecycle(): ConnectorLifecycleManager {
    return this.lifecycle;
  }

  /** Get the PlacementRegistry (for UI shell layout). */
  getPlacementRegistry(): PlacementRegistry {
    return this.placementRegistry;
  }

  /** Get the TelemetryManager instance. */
  getTelemetryManager(): TelemetryManager {
    return this.telemetryManager;
  }

  /** Get the resolved feature flags (needed by server.ts for HTTP gate in task 007). */
  getFeatures(): ResolvedFeatures {
    return this._features;
  }

  /**
   * Discover the skills an MCP server publishes, for ONE workspace's instance
   * of that server, with caching. Only a server that declares the Skills
   * extension (SEP-2640, `io.modelcontextprotocol/skills`) publishes skills;
   * its `skills/list` entries are the record of what they are, and a
   * `skill://` resource it does not list is an ordinary resource (ADR-0011).
   * Discovery reads the listing only: no `SKILL.md` is fetched here, because
   * the extension forbids fetching a skill's files ahead of need. Bodies are
   * fetched by {@link loadServerSkillBody} when a skill is composed.
   *
   * Only a COMPLETE enumeration is cached — including the common "this server
   * has no skills" empty, which would otherwise re-list on every chat and
   * N×-multiply the request-path latency over a stable source set. Two short
   * results are NOT cached, so they retry next turn: a transport error
   * (`ok: false`) and a page-cap truncation (`truncated`).
   *
   * `SharedSourceRef`-wrapped sources are unwrapped before the `McpSource`
   * check; shared sources arrive wrapped and would otherwise be silently
   * invisible to this path.
   */
  private async discoverServerSkills(wsId: string, serverName: string): Promise<DiscoveredSkill[]> {
    const cacheKey = skillCacheKey(wsId, serverName);
    const cached = this.skillResourceCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < Runtime.SKILL_CACHE_TTL) {
      return cached.skills;
    }

    // The asking workspace's own instance, not the first one that answers to
    // this name. Resolving across registries makes the result depend on map
    // iteration order rather than on who asked, so an unhealthy copy in another
    // workspace silently empties this one's skills.
    const source = this._workspaceRegistries
      .get(wsId)
      ?.getSources()
      .find((s) => s.name === serverName);
    const unwrapped = source instanceof SharedSourceRef ? source.unwrap() : source;
    if (!(unwrapped instanceof McpSource)) {
      // Race backstop only: both callers resolve the source from this same
      // registry before asking, so this branch is reachable when the source
      // was removed between that resolution and this lookup. The steady-state
      // installed-but-absent case never gets here — no caller names a server
      // the registry does not hold — and is reported in `loadConnectorSkills`,
      // where the installed set and the registry are both visible.
      if (this.lifecycle?.getInstance(serverName, wsId)) {
        reportSkillDiscoveryDegraded({
          wsId,
          serverName,
          reason: "source_unavailable",
          recovered: 0,
        });
      }
      this.skillResourceCache.set(cacheKey, { skills: [], fetchedAt: Date.now() });
      return [];
    }

    const { skills, shortfall } = await this.enumerateServerSkills(unwrapped);
    // Cache only a COMPLETE enumeration. Pinning a short one as a stable
    // "this is everything" keeps a real skill dark for the whole TTL — and a
    // truncated listing reads as success, so it would cache without this.
    if (shortfall) {
      reportSkillDiscoveryDegraded({
        wsId,
        serverName,
        reason: shortfall,
        recovered: skills.length,
      });
    } else {
      this.skillResourceCache.set(cacheKey, { skills, fetchedAt: Date.now() });
      await this.reportUnmatchedPublishedAffinity(wsId, serverName, unwrapped, skills);
    }
    return skills;
  }

  /**
   * Warn for each published skill whose declared tool-affinity names no tool
   * its server advertises. Discovery is where the declared affinity and the
   * server's tools are both in hand; it runs on a complete enumeration, so once
   * per discovery TTL per server, against the source's memoized tool list.
   */
  private async reportUnmatchedPublishedAffinity(
    wsId: string,
    serverName: string,
    source: ToolSource,
    skills: DiscoveredSkill[],
  ): Promise<void> {
    const declared = skills.filter((s) => s.toolAffinity?.length);
    if (declared.length === 0) return;
    reportUnmatchedToolAffinity({
      wsId,
      serverName,
      toolNames: await advertisedToolNames(source),
      skills: declared.map((s) => ({
        name: s.name,
        toolAffinity: connectorToolAffinity(serverName, s.toolAffinity),
      })),
    });
  }

  /**
   * Warn for each materialized overlay whose tool-affinity names no tool its
   * connector advertises. An overlay is materialized before its connector has
   * connected, so the check waits for the connector's tools: a connector that
   * advertises none yet is checked on a later call. Each check is recorded
   * against the overlay version and the advertised tool set
   * (`overlayAffinityChecked`), so it runs again only when either changes.
   */
  private async reportUnmatchedOverlayAffinity(
    wsId: string,
    sources: ToolSource[],
    lockKeys: Map<string, string>,
  ): Promise<void> {
    const pending = (
      await Promise.all(
        sources.map(async (source) => {
          const toolNames = await advertisedToolNames(source);
          const key = `${wsId}\0${source.name}`;
          const checked = [lockKeys.get(source.name) ?? "", ...toolNames].join("\0");
          return { serverName: source.name, toolNames, key, checked };
        }),
      )
    ).filter((c) => c.toolNames.length > 0 && this.overlayAffinityChecked.get(c.key) !== c.checked);
    if (pending.length === 0) return;
    const overlays = this.listConnectorOverlays(wsId);
    for (const { serverName, toolNames, key, checked } of pending) {
      boundedSet(this.overlayAffinityChecked, key, checked);
      reportUnmatchedToolAffinity({
        wsId,
        serverName,
        toolNames,
        skills: overlays.filter((o) => o.server === serverName),
      });
    }
  }

  /**
   * Enumerate a source's skills from its `skills/list`, or nothing when it
   * does not serve the Skills extension (see `McpSource.skillsDiscovery` for
   * how a 2025-era connection that cannot declare it is asked anyway).
   *
   * `shortfall` names the way the result is knowingly incomplete: a transport
   * error cut the enumeration short (`enumeration_failed`), or the page
   * ceiling stopped it with a cursor outstanding (`enumeration_truncated`). An
   * entry the extension calls invalid is dropped without a shortfall:
   * re-listing will not fix it.
   */
  private async enumerateServerSkills(source: McpSource): Promise<{
    skills: DiscoveredSkill[];
    shortfall?: "enumeration_failed" | "enumeration_truncated";
  }> {
    if (source.skillsDiscovery() === "none") return { skills: [] };
    const skills: DiscoveredSkill[] = [];
    const { entries, ok, truncated } = await source.listSkills();
    for (const raw of entries) {
      const entry = parseSkillEntry(raw);
      if (entry) skills.push(discoveredSkillFromEntry(entry));
      else log.warn("[skill] invalid skills/list entry dropped", { source: source.name });
    }
    const named = withoutReservedSkillNames(disambiguateSkillNames(skills), source.name);
    if (!ok) return { skills: named, shortfall: "enumeration_failed" };
    if (truncated) return { skills: named, shortfall: "enumeration_truncated" };
    return { skills: named };
  }

  /**
   * Read a skill's `SKILL.md` from the workspace's own instance of its server
   * and verify it against the listing entry. A failure is reported and says
   * whether the server was unreachable or its content failed verification.
   */
  private async fetchVerifiedSkillText(
    wsId: string,
    serverName: string,
    entry: SkillEntry,
  ): Promise<{ ok: true; text: string } | { ok: false; reason: "unreachable" | "unverified" }> {
    const source = this._workspaceRegistries
      .get(wsId)
      ?.getSources()
      .find((s) => s.name === serverName);
    const unwrapped = source instanceof SharedSourceRef ? source.unwrap() : source;
    if (!(unwrapped instanceof McpSource)) return { ok: false, reason: "unreachable" };
    // A skill body is cached for the whole workspace, so its read names no person.
    const text = await runForNoOne(() => unwrapped.readResource(entry.uri))
      .then((data) => data?.text)
      .catch(() => undefined);
    if (!text) {
      reportSkillDiscoveryDegraded({ wsId, serverName, reason: "skill_unreadable", recovered: 0 });
      return { ok: false, reason: "unreachable" };
    }
    const verified = verifySkillEntrypoint(entry, text);
    if (!verified.ok) {
      log.warn("[skill] server skill failed verification against its skills/list entry", {
        source: serverName,
        uri: entry.uri,
        reason: verified.reason,
      });
      reportSkillDiscoveryDegraded({ wsId, serverName, reason: "skill_unverified", recovered: 0 });
      return { ok: false, reason: "unverified" };
    }
    return { ok: true, text };
  }

  /**
   * Fetch, verify, parse, and budget-cap one server-published skill's body, or
   * `null` when it cannot be used this turn.
   *
   * Called only where the body is about to reach the model: an `always` skill
   * every turn, a `dynamic` skill when a trigger matches it or a call to a
   * tool it is bound to delivers it, a catalog skill on `nb__use_skill`, and an
   * entered app's primary skill. The `SKILL.md` is read with `resources/read`
   * from the workspace's own instance of the server and verified against the
   * listing entry (digest, size, frontmatter); content that fails is never used.
   *
   * A verified body is cached by its digest, so a turn does not re-fetch a
   * skill whose listing is unchanged. A verification failure is remembered
   * per workspace, server, and digest for the discovery TTL, so a stale listing
   * costs one read per TTL rather than one per turn; the next listing carries
   * the new digest.
   * A `"dynamic"` skill has no digest and is fetched each time it is needed.
   */
  private async loadServerSkillBody(
    wsId: string,
    serverName: string,
    entry: SkillEntry,
  ): Promise<SkillBodyLoad> {
    const digest =
      entry.resources === "dynamic"
        ? undefined
        : entry.resources.find((file) => file.uri === entry.uri)?.digest;
    const failureKey = digest ? `${wsId}\0${serverName}\0${digest}` : undefined;
    if (digest && failureKey) {
      const cached = this.skillBodyCache.get(digest);
      if (cached !== undefined) return { ok: true, body: cached };
      const failedAt = this.skillBodyFailures.get(failureKey);
      if (failedAt !== undefined && Date.now() - failedAt < Runtime.SKILL_CACHE_TTL) {
        return { ok: false, reason: "unverified" };
      }
    }
    const fetched = await this.fetchVerifiedSkillText(wsId, serverName, entry);
    if (!fetched.ok) {
      // Only a verification failure is remembered: an unreachable server is a
      // transport fault, retried the next time the skill is needed.
      if (failureKey && fetched.reason === "unverified") {
        boundedSet(this.skillBodyFailures, failureKey, Date.now());
      }
      return { ok: false, reason: fetched.reason };
    }
    const parsed = parseSkillMarkdown(entry.uri, fetched.text);
    // Token budget: cap the body (heading-aware, so a trailing "rules"
    // section isn't sliced mid-rule — a production tool-selection failure).
    const capped = truncateMarkdownToBudget(parsed.body, MAX_SKILL_BODY_CHARS);
    if (capped.truncated) {
      log.warn(
        `[skill] server skill truncated to ${MAX_SKILL_BODY_CHARS} chars (${capped.sectionsOmitted} section(s) omitted) — ${entry.uri}`,
      );
    }
    if (digest) boundedSet(this.skillBodyCache, digest, capped.body);
    return { ok: true, body: capped.body };
  }

  /**
   * Whether `uri` is a file of `skill`. A skill with a file manifest answers
   * from it: the extension forbids reading a file of the skill that the
   * manifest does not list. A `"dynamic"` skill has none, so the server is
   * asked.
   */
  private async skillHasFile(
    source: ToolSource,
    skill: DiscoveredSkill,
    uri: string,
  ): Promise<boolean> {
    const files = listedSkillFiles(skill.entry);
    if (files) return files.includes(uri);
    return source instanceof McpSource ? this.hasResource(source, uri) : false;
  }

  /** Check if an MCP source exposes a specific resource URI. */
  private async hasResource(source: McpSource, uri: string): Promise<boolean> {
    try {
      // Part of skill discovery, which is shared by the workspace: names no person.
      const data = await runForNoOne(() => source.readResource(uri));
      return data !== null;
    } catch {
      return false;
    }
  }

  /**
   * Report every connector the lifecycle believes is RUNNING in this workspace
   * whose source is absent from the workspace registry.
   *
   * Such a connector can't be probed at all: it never becomes a discovery
   * candidate, so its skills silently vanish from every turn. The caller's
   * candidate loop is the one place the installed set and the registry are
   * both in hand — `discoverServerSkills` only ever hears names the registry
   * already holds. This reads the RAW lifecycle list, because
   * `getConnectorInstancesForWorkspace` filters by registry visibility, which
   * would hide exactly the absent instance this is looking for.
   *
   * The `running` gate carries the signal's meaning. Every other state has a
   * registry-absent form that is EXPECTED, not degraded: the auth states
   * (`not_authenticated` is the resting state of every never-connected and
   * every disconnected URL connector — seeded with no source by design),
   * `starting` (the source arrives when startup finishes), and
   * `crashed`/`dead`/`stopped` (already loud through their own lifecycle
   * channels). Reporting those would fire on every turn of every workspace
   * with an unconnected connector, forever — and an alert that always fires
   * is not an alert.
   */
  private reportAbsentRunningConnectors(wsId: string, registeredNames: ReadonlySet<string>): void {
    for (const instance of this.lifecycle?.getInstances() ?? []) {
      if (instance.wsId !== wsId) continue;
      if (instance.state !== "running") continue;
      if (!registeredNames.has(instance.serverName)) {
        reportSkillDiscoveryDegraded({
          wsId,
          serverName: instance.serverName,
          reason: "source_unavailable",
          recovered: 0,
        });
      }
    }
  }

  /**
   * Discover every MCP source in `wsId`'s registry that publishes skills
   * (SEP-2640 `skills/list`) and synthesize a body-less `Skill` for each,
   * honoring the loading strategy the skill declares in its frontmatter. A
   * `dynamic` skill (the default when none is declared) tool-affines to the
   * server's tools it declares, or to `<serverName>__*` when it declares none
   * (`connectorToolAffinity`), and reaches the model before the first call to a
   * matching tool (ADR-0053); an `always` skill routes to the context channel.
   * Callers partition the returned pool by role (`partitionSkillsByRole`); no
   * `appContext` required.
   *
   * Use case: a workspace-level chat where the model needs the server's
   * workflow guidance but isn't "entered" into the app. Without this, the
   * skill lived only on the `appContext`-scoped `<app-guide>` path and was
   * invisible to cross-server chats.
   *
   * Discovery reuses `discoverServerSkills`'s 5-minute cache, so this stays
   * cheap on warm requests — including for the entered app's own source, whose
   * cache entry `resolveFocusedApp` just warmed. Per-source errors are
   * swallowed (no skill resource is the normal not-published case).
   */
  private async loadConnectorSkills(wsId: string): Promise<Skill[]> {
    const registry = this._workspaceRegistries.get(wsId);
    if (!registry) return [];

    // Candidate sources: MCP-backed (unwrapping `SharedSourceRef` so shared
    // sources are visible).
    //
    // No trust-score gate: if a connector is active its tools are callable, so
    // suppressing the workflow guidance that teaches the model how to use them
    // safely would make the situation worse, not better. Trust is enforced at
    // install time. See `formatFocusedAppSection` for the matching policy on
    // the `<app-guide>` path.
    // Servers with a materialized connector overlay: skip synthesizing their
    // `skill://…/SKILL.md` guidance — the curated overlay supersedes it (and
    // would otherwise double the guidance under two framings). A server "has an
    // overlay" iff an installed plugin's record lists a skill bound to it. The
    // shas key the overlay affinity check to the overlay version.
    const overlayLocks = await this.managedOverlayShas({ kind: "workspace", wsId });

    const candidates: string[] = [];
    const overlaidSources: ToolSource[] = [];
    const registeredNames = new Set<string>();
    for (const source of registry.getSources()) {
      registeredNames.add(source.name);
      if (overlayLocks.has(source.name)) {
        overlaidSources.push(source);
        continue;
      }
      const inner = source instanceof SharedSourceRef ? source.unwrap() : source;
      if (!(inner instanceof McpSource)) continue;
      candidates.push(source.name);
    }

    this.reportAbsentRunningConnectors(wsId, registeredNames);

    // Parallel discovery: serial probing N-times-multiplied the chat hot-path
    // latency on workspaces with many non-skill servers. `discoverServerSkills`
    // caches both positive and empty results so steady-state cost is zero. A
    // server may expose more than one skill, so each candidate yields 0..N.
    const overlayAffinityCheck = this.reportUnmatchedOverlayAffinity(
      wsId,
      overlaidSources,
      overlayLocks,
    );
    const synthesized = await Promise.all(
      candidates.map(async (name) => {
        try {
          const skills = await this.discoverServerSkills(wsId, name);
          return skills.map((s) =>
            synthesizeConnectorSkill({
              serverName: name,
              skillName: s.name,
              description: s.description,
              loadBody: () => this.loadServerSkillBody(wsId, name, s.entry),
              uri: s.uri,
              ...(s.loadingStrategy ? { loadingStrategy: s.loadingStrategy } : {}),
              ...(s.priority !== undefined ? { priority: s.priority } : {}),
              ...(s.triggers?.length ? { triggers: s.triggers } : {}),
              ...(s.toolAffinity !== undefined ? { toolAffinity: s.toolAffinity } : {}),
            }),
          );
        } catch {
          return [];
        }
      }),
    );
    await overlayAffinityCheck;
    return synthesized.flat();
  }

  /**
   * The connections `owner`'s installed plugins bind a managed skill to, each
   * with the shas of those skills: the record's own account of the overlay a
   * connection has. Unreadable records read as none.
   */
  private async managedOverlayShas(owner: PluginOwner): Promise<Map<string, string>> {
    const out = new Map<string, string[]>();
    let records: InstalledPluginRecord[] = [];
    try {
      records = await this.getPluginRecords().list(owner);
    } catch {
      return new Map();
    }
    for (const record of records) {
      for (const skill of record.skills) {
        const connector = boundConnectorOf(record, skill);
        if (!connector) continue;
        const serverName = connectionOf(connector);
        out.set(serverName, [...(out.get(serverName) ?? []), skill.sha]);
      }
    }
    return new Map([...out].map(([k, v]) => [k, v.join(",")]));
  }

  /**
   * Build apps list from in-memory lifecycle instances for system-prompt
   * injection (§7.3).
   */
  /** Public so the compose-effective-context debug tool can re-gather the same
   *  inputs `runtime.chat()` uses, without duplicating the connector-instructions
   *  fetch logic. Workspace-scoped via the wsId argument; no privilege escalation. */
  async buildAppsList(workspaceId: string): Promise<PromptAppInfo[]> {
    const instances = this.getConnectorInstancesForWorkspace(workspaceId);
    const registry = this._workspaceRegistries.get(workspaceId);
    const titles = await this.connectorTitles({ kind: "workspace", wsId: workspaceId });

    const apps: PromptAppInfo[] = [];
    for (const instance of instances) {
      apps.push(await this.buildAppInfo(instance, registry, titles));
    }
    return apps;
  }

  /**
   * Each installed connector's display name by server name: the catalog entry's
   * core `title ?? name`, by the server name its id slugifies to. A label, not a
   * grant, so it is not held to the ref's URL as {@link boundCatalogEntries}
   * holds every grant. A connector the catalog does not name
   * is absent, and callers show its server name. A catalog read that fails
   * yields no titles rather than failing the caller, which only displays them.
   */
  async connectorTitles(owner?: PluginOwner): Promise<ReadonlyMap<string, string>> {
    try {
      return catalogTitleByServerName(await this.getConnectorCatalog(owner).catalogEntries());
    } catch (err) {
      log.warn("[runtime] connector titles unavailable; showing server names", {
        error: err instanceof Error ? err.message : String(err),
      });
      return new Map();
    }
  }

  /**
   * Assemble one app's system-prompt entry: UI descriptor, the MCP server's
   * `initialize.instructions`, and the record shapes it serves. Guidance a
   * user sets for one app is a workspace skill bound to its tools, not a
   * resource read from the connector.
   */
  private async buildAppInfo(
    instance: ConnectorInstance,
    registry: ToolRegistry | undefined,
    titles: ReadonlyMap<string, string>,
  ): Promise<PromptAppInfo> {
    const source = registry?.getSource(instance.serverName);
    // A connector no catalog entry names goes by the title its live connection
    // reports, else the one its Server Card gave at install.
    const ownTitle =
      (source instanceof McpSource ? source.getReportedTitle() : undefined) ??
      instance.ref?.display?.title;
    const ui: PromptAppInfo["ui"] = namedUi(instance.serverName, instance.ui, titles, ownTitle);

    // Surface the MCP server's `initialize.instructions` (when set) so the
    // LLM sees per-connector guidance — typically a pointer to `skill://`
    // resources that explain correct tool usage. Without this hint the
    // agent cannot discover that such resources exist.
    let instructions: string | undefined;
    let resourceTemplates: PromptAppInfo["resourceTemplates"] = [];
    if (source instanceof McpSource) {
      instructions = source.getInstructions();
      const templates = await source.resourceTemplates();
      // The record shapes this connector serves, so the model knows
      // `nb__read_resource` reads them (ADR-0049).
      resourceTemplates = readableRecordTemplates(templates).map((t) => ({
        uriTemplate: t.uriTemplate,
        name: t.title ?? t.name,
      }));
    }

    return {
      name: instance.serverName,
      description: instance.description,
      instructions,
      ...(resourceTemplates.length > 0 ? { resourceTemplates } : {}),
      ui,
    };
  }

  /** Get the default event sink. */
  getEventSink(): EventSink {
    return this.defaultEvents;
  }

  /**
   * Resolve the host-resources deps for a workspace. Used by install
   * paths that don't go through `ConnectorLifecycleManager`: connector-tools
   * (Composio install eager-start), workspace-runtime (boot reload).
   * Returns `undefined` only when the runtime was constructed without the
   * host-resources subsystem wired — never in production. Callers should
   * thread the returned deps into `startConnectorSource` (or
   * `installConnectorInWorkspace`) via the `connectorMcp` opt so the spawned
   * McpSource registers inbound `ai.nimblebrain/resources/*` handlers.
   */
  getConnectorMcpDeps(wsId: string): ConnectorMcpDeps | undefined {
    return this._connectorMcpDepsFactory?.(wsId);
  }

  /** Get the ToolRegistry for a specific workspace. Throws if workspace registry not found. */
  getRegistryForWorkspace(wsId: string): ToolRegistry {
    const reg = this._workspaceRegistries.get(wsId);
    if (!reg) {
      throw new Error(
        `No registry for workspace "${wsId}". Workspace may not be provisioned yet — call ensureWorkspaceRegistry() first.`,
      );
    }
    return reg;
  }

  /**
   * Orchestrator self-heal hook (`OrchestratorRuntime.recoverWorkspaceSource`).
   * Best-effort, cooldown-guarded re-registration of an installed source
   * that went missing from a workspace registry — a failed credential
   * respawn or a remote-OAuth teardown that removed it without re-adding.
   * Delegates to the lifecycle manager and never throws; returns whether
   * the source is registered after the attempt.
   */
  async recoverWorkspaceSource(wsId: string, sourceName: string): Promise<boolean> {
    return this.lifecycle.tryRecoverSource(sourceName, wsId, this.getWorkDir());
  }

  /**
   * Resolve a kernel source by name: the `nb` system source, or a platform
   * source that is not an identity source. Never a connector. This is the set
   * `POST /v1/tools/call` resolves against, and the tools it calls there are the
   * ones that declare they work with no workspace (`tools/workspace-optional.ts`).
   */
  getKernelSource(name: string): ToolSource | undefined {
    if (this._systemSource?.name === name) return this._systemSource;
    if (isIdentitySource(name)) return undefined;
    return this._platformSources.find((s) => s.name === name);
  }

  /**
   * The platform apps' `initialize.instructions`: how to use their tools, for a
   * remote MCP client, which reaches them through `/mcp`. The door serves them
   * ahead of the workspace's connectors' own (`doorInstructions`). Undefined
   * when no app declares any.
   */
  platformInstructions(): string | undefined {
    const parts: string[] = [];
    for (const source of this._platformSources) {
      const text = source instanceof McpSource ? source.getInstructions()?.trim() : undefined;
      if (text) parts.push(text);
    }
    return parts.length > 0 ? parts.join("\n\n") : undefined;
  }

  /**
   * Resolve a kernel identity-scoped source by name. v1 set: `conversations`
   * (Files / Tasks join when their data moves to identity ownership).
   * Returns `undefined` for an unknown or non-identity source. No workspace:
   * these dispatch with identity authority and gate reads via `canAccess`.
   */
  getIdentitySource(name: string): ToolSource | undefined {
    if (!isIdentitySource(name)) return undefined;
    return this._platformSources.find((s) => s.name === name);
  }

  /**
   * Announce that `userId`'s data in a kernel identity source changed: the
   * source's server sends `notifications/resources/list_changed`, and the
   * identity relay delivers it to that user's views of the source.
   *
   * Called at the write, whichever door made it — a tool call, a REST upload, a
   * chat turn, a scheduled run — because the write is where the owner is known.
   * A no-op before the platform sources exist.
   */
  announceIdentitySourceChange(name: string, userId: string): void {
    const source = this.getIdentitySource(name);
    if (source instanceof McpSource) announceResourceListChangedFor(userId, source);
  }

  /**
   * Resolve a user's personal connector to a started `ToolSource`, lazy-starting
   * it on first use (see `ConnectorLifecycleManager.getIdentityConnectorSource`).
   * The DYNAMIC, per-identity connector door — deliberately separate from the
   * static kernel `getIdentitySource(name)` above: keyed by `(userId, name)`, it
   * resolves an MCP-backed personal connector, not a kernel source. Returns
   * `undefined` when the user has no such connector installed.
   */
  async getIdentityConnectorSource(userId: string, name: string): Promise<ToolSource | undefined> {
    return this.lifecycle.getIdentityConnectorSource(userId, name, this.getWorkDir());
  }

  /**
   * How a model asks for `toolName` when it names one of `userId`'s own plugins
   * turned off in `wsId`, or null for any other name (see
   * `ungrantedPluginGuidance`). The routers call it through `OrchestratorRuntime`.
   */
  async ungrantedPluginGuidance(
    userId: string,
    wsId: string,
    toolName: string,
  ): Promise<string | null> {
    const ctx = { runtime: this, getIdentity: () => null, getWorkspaceId: () => wsId };
    return ungrantedPluginGuidance(ctx, toolName, { callerId: userId, wsId });
  }

  /**
   * List the kernel identity sources' tools (conversations, …), source-
   * qualified (`conversations__list`). These are emitted BARE — owned by the
   * user, not any workspace — and prepended to the session's one workspace
   * tools by `listToolsForWorkspace`; on `/mcp` (identity-only, no workspace)
   * they are the entire tool list. Resolved from `_platformSources` (the whole
   * set, already started by `createPlatformSources`); identity sources are NOT
   * in any workspace registry, so this is the only path that lists them.
   * Per-source error containment mirrors the workspace lister.
   */
  async listIdentitySourceTools(): Promise<readonly Tool[]> {
    const all: Tool[] = [];
    for (const source of this._platformSources) {
      if (!isIdentitySource(source.name)) continue;
      try {
        for (const tool of await source.tools()) all.push(tool);
      } catch (err) {
        log.debug(
          "mcp",
          `[runtime] identity-source listing: skipping "${source.name}" — ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return all;
  }

  /** Fresh `IdentityContext` for the authenticated identity. No workspace. */
  getIdentityContext(identityId: string): IdentityContext {
    return new IdentityContext({ userId: identityId, workDir: this.getWorkDir() });
  }

  /**
   * Resolve the owning user id for a request identity, applying the strict
   * production-vs-dev rule (see `resolveRequestOwnerId`). The thin instance
   * wrapper that passes whether an identity provider is configured — REST
   * handlers call this so they resolve the SAME owner `chat()` does.
   */
  resolveRequestUserId(identity: UserIdentity | undefined): string {
    return resolveRequestOwnerId(identity);
  }

  /**
   * The kernel's client of the files contract: the calls it makes as `host`
   * on the bound files plugin and its transfer client. Null when no plugin
   * implements the contract (files off), so no door takes or serves a file.
   */
  getFiles(): FilesHost | null {
    return this._files;
  }

  /** Whether files are on: a plugin implements the files contract. */
  isFilesEnabled(): boolean {
    return this._files !== null;
  }

  /**
   * Announce a write the kernel made to an owner's files (an intake) to that
   * owner's file views, as the plugin's own tools are announced.
   */
  announceFilesChange(ownerId: string): void {
    const name = CONTRACT_SOURCE_NAMES.get(FILES_CONTRACT);
    if (name) this.announceIdentitySourceChange(name, ownerId);
  }

  /**
   * How much of a table an attachment shows the model, or undefined to show it like
   * any text: the preview bound, while a datasets implementation is bound to query
   * the rest (ADR-0085).
   */
  getTablePreviewBytes(): number | undefined {
    return this._boundServers.has(DATASETS_CONTRACT) ? TABLE_PREVIEW_BYTES : undefined;
  }

  /** The `maxBytes` the kernel passes to the files plugin's `read`: the text budget, within the contract's bound. */
  getFileReadMaxBytes(): number {
    const budget = Math.floor(this.getFilesConfig().maxExtractedTextSize);
    return Math.min(READ_TEXT_BOUND, Math.max(1, Number.isFinite(budget) ? budget : 1));
  }

  /** Get the ToolRegistry for the current request's workspace (from AsyncLocalStorage context). */
  getRegistryForCurrentWorkspace(): ToolRegistry {
    const wsId = this._currentWorkspaceId?.();
    if (!wsId) {
      throw new Error("No workspace in request context. Every request must be workspace-scoped.");
    }
    return this.getRegistryForWorkspace(wsId);
  }

  /**
   * Tools the model can DISCOVER via a system-tool surface (`nb__search`
   * scope:tools). The corpus is the FOCUSED workspace only — that workspace's
   * tools (bare `<source>__<tool>`) plus the caller's identity tools. A session
   * reaches exactly one workspace plus the user's identity tools; there is no
   * cross-workspace discovery. The workspace is not in the name: it comes from
   * the session, so the per-call request scope here is already the focused
   * workspace — we read it and list that registry.
   *
   * Falls back to the current workspace's registry when no workspace is in
   * scope (CLI / non-identity-bound dev paths).
   */
  async listDiscoverableTools(): Promise<readonly ToolSchema[]> {
    const ctx = getRequestContext();
    const wsId = ctx?.workspaceId ?? this._currentWorkspaceId?.();
    if (!wsId) {
      return this.getRegistryForCurrentWorkspace().availableTools();
    }
    return this.listToolsForWorkspace(wsId, ctx?.identity?.id);
  }

  /**
   * The walled tool surface for a session bounded to `wsId`: that workspace's
   * tools and the caller's identity tools, both bare `<source>__<tool>`, plus —
   * when `identityId` is given — the caller's personal connectors granted to
   * `wsId`, carrying the reserved `my_` marker so they stay distinguishable from
   * a workspace source of the same name (any workspace, including the caller's
   * own personal one, §
   * `_listGrantedPersonalConnectorTools`). The engine's reachable universe
   * (`IdentityToolRouter.availableTools`), the `nb__search` corpus
   * (`listDiscoverableTools`), and `/mcp` `tools/list` all read this — a session
   * reaches exactly one workspace, its own identity tools, and its granted
   * personal connectors.
   */
  async listToolsForWorkspace(wsId: string, identityId?: string): Promise<ToolSchema[]> {
    const registry = await this.ensureWorkspaceRegistry(wsId);
    const [allWsTools, identityTools, personalTools, admission] = await Promise.all([
      registry.availableTools(),
      this.listIdentitySourceTools(),
      identityId ? this._listGrantedPersonalConnectorTools(identityId, wsId) : Promise.resolve([]),
      this.toolAdmission(wsId, identityId ? { id: identityId } : null),
    ]);
    // A connector's `adminTools` leave a non-admin's listing here, where every
    // listing that reads this method (the engine's universe, `nb__search`,
    // `/mcp` `tools/list`) picks it up. Dispatch refuses the same set.
    const wsTools = filterAdmittedTools(allWsTools, admission);
    return [
      // Workspace tools go out BARE. The session reaches exactly one workspace,
      // so a `ws_<id>-` prefix could only ever repeat `wsId` — a constant, on
      // every tool, inside a 64-character provider budget. Dropping it is what
      // brings the wire name back under that budget; the wall is unaffected,
      // because the workspace a call lands in comes from the session, never from
      // the name (see `routeToolCall`).
      ...wsTools.map(toToolSchema),
      ...identityTools.map(toToolSchema),
      // Personal connectors carry the reserved marker. With workspace tools now
      // bare, a workspace `gmail` and the caller's personal `gmail` would other-
      // wise be the same string, and both are allowed to exist. Marking the rare
      // side keeps both reachable and tells the model whose credentials it is
      // about to spend.
      ...personalTools.map((t) => ({
        ...t,
        name: personalConnectorWireName(t.name),
      })),
    ];
  }

  /**
   * The caller's personal connectors granted into the session's workspace
   * `sessionWsId`, as bare `<connector>__<tool>` schemas — the identity-door form
   * `routeIdentityCall` dispatches (never namespaced, so they never hit the
   * workspace wall). Uniform across every workspace: only connectors the owner
   * granted to THIS workspace surface (deny by default), and only their
   * non-`disallow`ed tools.
   *
   * Each granted connector is resolved from the identity holder
   * (`getIdentityConnectorSource`, lazy-starting on first use); its tools are
   * enumerated here. Fail-safe: a connector that can't start surfaces nothing
   * rather than breaking the whole tool list (mirrors the per-source containment
   * in `ToolRegistry.availableTools`).
   */
  private async _listGrantedPersonalConnectorTools(
    identityId: string,
    sessionWsId: string,
  ): Promise<ToolSchema[]> {
    try {
      const granted = await this.getPermissionStore().connectorsGrantedTo(identityId, sessionWsId);
      if (granted.length === 0) return [];
      const tools: ToolSchema[] = [];
      for (const serverName of granted) {
        try {
          const source = await this.getIdentityConnectorSource(identityId, serverName);
          if (source) tools.push(...(await source.tools()));
        } catch (err) {
          log.debug(
            "mcp",
            `[runtime] personal-connector surfacing: skipping "${serverName}" for "${identityId}" — ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      return await this._filterSurfacedConnectorTools(tools, identityId);
    } catch (err) {
      log.debug(
        "mcp",
        `[runtime] personal-connector surfacing: skipping for "${identityId}" in "${sessionWsId}" — ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return [];
    }
  }

  /**
   * Keep the personal-connector tools that are NOT `disallow`ed by the owner.
   * **Surface = dispatchable:** the disallow read is the SAME `{scope:"user"}`
   * policy the identity-door gate enforces (per-connector, read once), so we
   * never advertise a tool that would then be denied. Kernel-source names are
   * excluded (they can't be shadowed). Input `tools` are already limited to
   * granted connectors by the caller.
   */
  private async _filterSurfacedConnectorTools(
    tools: readonly ToolSchema[],
    identityId: string,
  ): Promise<ToolSchema[]> {
    const store = this.getPermissionStore();
    const owner: PermissionOwner = { scope: "user", userId: identityId };
    const policyByConnector = new Map<string, Record<string, "allow" | "disallow">>();
    const out: ToolSchema[] = [];
    for (const t of tools) {
      const sep = t.name.indexOf("__");
      const source = sep > 0 ? t.name.slice(0, sep) : t.name;
      if (isIdentitySource(source)) continue;
      let policies = policyByConnector.get(source);
      if (!policies) {
        policies = await store.getConnector(owner, source);
        policyByConnector.set(source, policies);
      }
      const bare = sep > 0 ? t.name.slice(sep + 2) : t.name;
      if (isDisallowed(policies[bare])) continue;
      out.push(toToolSchema(t));
    }
    return out;
  }

  /** Get the per-workspace registries map. */
  getWorkspaceRegistries(): Map<string, ToolRegistry> {
    return this._workspaceRegistries;
  }

  /**
   * Ensure a ToolRegistry exists for a workspace, creating one if needed.
   *
   * Validates that the workspace exists in the WorkspaceStore before creating
   * a registry. Returns the existing registry if one is already present.
   * This is the JIT counterpart to the boot-time registry creation in
   * startWorkspaceConnectors — both use createWorkspaceRegistry() for consistency.
   */
  async ensureWorkspaceRegistry(wsId: string): Promise<ToolRegistry> {
    const existing = this._workspaceRegistries.get(wsId);
    if (existing) return existing;

    // Security: only create registries for workspaces that actually exist
    const ws = await this._workspaceStore.get(wsId);
    if (!ws) {
      throw new Error(`Workspace "${wsId}" does not exist`);
    }

    const wsRegistry = createWorkspaceRegistry(
      wsId,
      this._workspaceSources,
      this._systemSource,
      this.defaultEvents,
      this.workspaceToolGate(wsId),
    );
    // The run worker serves every workspace from boot and from its creation; a
    // record that appeared without the store's create (written to the volume
    // directly) is served from its first reach rather than at the next interval.
    this._runWorker?.serve(wsId);
    this._workspaceRegistries.set(wsId, wsRegistry);
    return wsRegistry;
  }

  /**
   * The gate a workspace's registry enforces on dispatch: the permission policy
   * and the connector gate, against the ambient caller. Every registry the
   * Runtime serves is built with it (`createWorkspaceRegistry`).
   */
  private workspaceToolGate(wsId: string): WorkspaceToolGate {
    return {
      permissionStore: this.getPermissionStore(),
      adminDenial: (serverName, toolName, input) =>
        this.toolCallDenial(wsId, getRequestContext()?.identity, serverName, toolName, {
          input,
          caller: "api",
        }),
    };
  }

  /**
   * Conversation store for a user's private chats in ONE workspace, over the
   * bound conversations contract. Per-call instances share the contract
   * store's write queues; the `onMutate` hook announces each write to the
   * owner's conversation views. An append counts: it changes the
   * conversation's summary, and the relay's coalescing bounds how often a
   * streaming turn reaches those views. Throws {@link ChatDisabledError} when
   * nothing implements the contract. `signal`, a chat turn's, cancels the
   * store's reads (`ContractConversations.forScope`).
   */
  workspaceConversationStore(
    wsId: string,
    ownerId: string,
    signal?: AbortSignal,
  ): ConversationEventStore {
    return this.requireConversations().forScope(
      { workspaceId: wsId, ownerId },
      () => this.announceIdentitySourceChange("conversations", ownerId),
      signal,
    );
  }

  /**
   * The store holding `convId` in `ownerId`'s partition of `workspaceId`, or
   * `null` when that partition does not hold it. The workspace is always named
   * by the caller (the route or the request context), never discovered: no
   * conversation read crosses a workspace, so a conversation stored in another
   * workspace answers exactly like one that does not exist.
   */
  async resolveConversationStore(
    workspaceId: string,
    convId: string,
    ownerId: string,
  ): Promise<ConversationEventStore | null> {
    if (!(await this.holdsConversation(workspaceId, convId, ownerId))) return null;
    return this.workspaceConversationStore(workspaceId, ownerId);
  }

  /** Whether `ownerId`'s partition of `workspaceId` holds `convId`. Looks nowhere else. */
  private async holdsConversation(
    workspaceId: string,
    convId: string,
    ownerId: string,
  ): Promise<boolean> {
    if (!CONVERSATION_ID_RE.test(convId) || !this._conversations) return false;
    return this._conversations.has({ workspaceId, ownerId }, convId);
  }

  /**
   * The store a chat turn reads and writes: the caller's partition of the
   * workspace the request addresses. A named conversation must already be there
   * (see `assertConversationInWorkspace`); a new one is born there. Throws
   * {@link ChatDisabledError} first when nothing implements the contract.
   */
  private async resolveChatStore(
    conversationId: string | undefined,
    wsId: string,
    ownerId: string,
    signal?: AbortSignal,
  ): Promise<ConversationEventStore> {
    this.requireConversations();
    if (conversationId) await this.assertConversationInWorkspace(conversationId, wsId, ownerId);
    return this.workspaceConversationStore(wsId, ownerId, signal);
  }

  /**
   * True if `principalId` may currently act in `wsId`: a current member of it
   * whose user record is not deactivated. The one "is this principal still
   * allowed in this workspace" check behind every gate that asks it: the
   * run-start door (`startRun`, for a conversation resume and a task run
   * alike) and the unattended dispatch (ADR-0007).
   *
   * A deactivated user keeps their memberships so `restore` brings them back,
   * and acts nowhere while deactivated. The tombstone (`deletedAt`) is what
   * refuses; a member with no user record is admitted, because a membership
   * can name an id whose profile is not written yet (an identity provider
   * writes it at first sign-in), and an absent record revokes nothing.
   *
   * Public because the second of those lives outside this file
   * (`src/orchestrator/unattended-dispatch.ts`) and must ask the same question
   * the same way rather than reimplementing it against the store.
   */
  async isPrincipalWorkspaceMember(wsId: string, principalId: string): Promise<boolean> {
    const ws = await this._workspaceStore.get(wsId);
    if (!ws?.members.some((m) => m.userId === principalId)) return false;
    const user = await this._userStore.get(principalId);
    return !user?.deletedAt;
  }

  /**
   * Resume authorization for the DETACHED start, ahead of the bus reservation.
   *
   * The gate itself is `startRun`'s. This exists because `startTurn` answers its
   * HTTP request with a conversation id and detaches before the run begins, so a
   * refusal raised there would reach the caller as an error frame on the stream
   * instead of a 403 — and would already have flipped the conversation to active
   * on the `RunBus`. Same predicate, asked earlier, so the refusal lands where a
   * person can see it and nothing shared has moved.
   *
   * Reads stay owner-gated: a removed member can still read their own authored
   * conversation.
   */
  private async assertOwnerIsWorkspaceMember(
    conversationId: string,
    convWsId: string,
    ownerId: string,
  ): Promise<void> {
    if (!(await this.isPrincipalWorkspaceMember(convWsId, ownerId))) {
      throw new ConversationWorkspaceAccessDeniedError(conversationId, ownerId, convWsId);
    }
  }

  /**
   * Refuse a conversation id that is not one of `ownerId`'s conversations in
   * `wsId`. The workspace a chat or upload acts in is the one its request
   * addresses (ADR-0037), never one read off the conversation, so a
   * conversation stored in another workspace, one owned by someone else, and
   * one that does not exist all throw the same `ConversationNotFoundError`.
   *
   * Public for the upload handlers, which attach files to a conversation and
   * must refuse the same ids the chat door refuses.
   */
  async assertConversationInWorkspace(
    conversationId: string,
    wsId: string,
    ownerId: string,
  ): Promise<void> {
    if (!(await this.holdsConversation(wsId, conversationId, ownerId))) {
      throw new ConversationNotFoundError(conversationId, wsId);
    }
  }

  /**
   * Load one of `access.userId`'s conversations in `workspaceId`. Returns
   * `null` when the caller's partition of that workspace does not hold it, so
   * an unknown id, another owner's conversation, and one stored in another
   * workspace are the same answer. Throws `ConversationCorruptedError` for a
   * conversation the conversations plugin cannot read.
   */
  async findConversation(
    workspaceId: string,
    convId: string,
    access: ConversationAccessContext,
  ): Promise<Conversation | null> {
    const store = await this.resolveConversationStore(workspaceId, convId, access.userId);
    if (!store) return null;
    return store.load(convId, access);
  }

  /** Get the UserStore instance. */
  getUserStore(): UserStore {
    return this._userStore;
  }

  /** Get the WorkspaceStore instance. */
  getWorkspaceStore(): WorkspaceStore {
    return this._workspaceStore;
  }

  /**
   * Delete a workspace: it becomes a tombstone (`WorkspaceStore.delete`), and
   * from that moment every door answers it as not found. Nothing it holds is
   * removed and no plugin is called: the run worker stops serving it and stops
   * its runs, and its connectors are stopped and dropped from this process as a
   * boot that skips it would leave them, so a restore within the retention
   * window brings everything back. The purge comes after the window
   * ({@link purgeDeletedWorkspaces}); with a window of 0 it runs now and its
   * result is returned.
   *
   * The deleting identity is recorded on the tombstone, for an admin's view.
   * Queued with the workspace's restores and purges, so a restore never lands
   * while the delete is still stopping what the restore starts.
   */
  deleteWorkspace(wsId: string): Promise<WorkspaceDeleteResult> {
    const deletedBy = getRequestContext()?.identity?.id ?? null;
    return this.oneAtATime(wsId, async () => {
      if (!(await this._workspaceStore.delete(wsId, { deletedBy }))) return { deleted: false };
      await this._runWorker?.drop(wsId);
      await this.unloadWorkspaceConnectors(wsId);
      const deleted = await this._workspaceStore.getDeleted(wsId);
      const purgeAt = deleted ? this.purgeTimeOf(deleted.tombstone) : new Date();
      if (purgeAt.getTime() > Date.now()) {
        return { deleted: true, purgeAt: purgeAt.toISOString() };
      }
      // Already this workspace's turn in the queue, so the purge runs here.
      return {
        deleted: true,
        purgeAt: purgeAt.toISOString(),
        purge: await this.purgeOnce(wsId, {}),
      };
    });
  }

  /** The retention window for a deleted workspace, in ms (`workspaces.deletedRetentionDays`). */
  private deletedRetentionMs(): number {
    return resolveWorkspacesConfig(this.config.workspaces).deletedRetentionDays * 86_400_000;
  }

  /** When a tombstone's purge is due: when it began or was asked for, else the end of its window. */
  private purgeTimeOf(tombstone: WorkspaceTombstone): Date {
    if (tombstone.purgeAt) return new Date(tombstone.purgeAt);
    return new Date(new Date(tombstone.deletedAt).getTime() + this.deletedRetentionMs());
  }

  /** Every deleted workspace, with when its purge is due and whether it can still be restored. */
  async listDeletedWorkspaces(now: Date = new Date()): Promise<DeletedWorkspaceRow[]> {
    return (await this._workspaceStore.listDeleted()).map(({ id, workspace, tombstone }) => {
      const purgeAt = this.purgeTimeOf(tombstone);
      return {
        workspaceId: id,
        workspaceName: workspace?.name ?? null,
        memberCount: workspace?.members.length ?? 0,
        deletedAt: tombstone.deletedAt,
        deletedBy: tombstone.deletedBy,
        purgeAt: purgeAt.toISOString(),
        restorable: workspace !== null && !tombstone.purgeAt && purgeAt > now,
      };
    });
  }

  /**
   * Bring a deleted workspace back as it was, within its retention window. No
   * plugin was told it was deleted, so its records there are intact; its
   * connectors start again as at boot and the run worker serves it again. Once
   * its purge is due or has begun it cannot come back (`purging`).
   */
  async restoreWorkspace(wsId: string, now: Date = new Date()): Promise<WorkspaceRestoreResult> {
    return this.oneAtATime(wsId, async () => {
      const deleted = await this._workspaceStore.getDeleted(wsId);
      if (!deleted?.workspace) return { restored: false, reason: "not_found" } as const;
      if (deleted.tombstone.purgeAt || this.purgeTimeOf(deleted.tombstone) <= now) {
        return { restored: false, reason: "purging" } as const;
      }
      const workspace = await this._workspaceStore.restore(wsId);
      if (!workspace) return { restored: false, reason: "not_found" } as const;
      await this.loadWorkspaceConnectors(workspace);
      this._runWorker?.serve(wsId);
      return { restored: true, workspace } as const;
    });
  }

  /**
   * Run `fn` after every delete, restore and purge of `wsId` already queued,
   * so none of them lands in the middle of another. `fn` never queues on the
   * same workspace: it would wait on itself.
   */
  private oneAtATime<T>(wsId: string, fn: () => Promise<T>): Promise<T> {
    const result = (this._tombstoneOps.get(wsId) ?? Promise.resolve()).then(fn);
    const tail = result.then(
      () => {},
      () => {},
    );
    this._tombstoneOps.set(wsId, tail);
    void tail.then(() => {
      if (this._tombstoneOps.get(wsId) === tail) this._tombstoneOps.delete(wsId);
    });
    return result;
  }

  /**
   * The purge reconcile: purge every deleted workspace whose window has passed.
   * A directory an earlier release left under `archived/` is not this runtime's
   * to remove: that release promised to keep it until an operator does. Runs at boot
   * as the job `workspace.purge` (`src/workspace/purge-reconcile.ts`). Idempotent, and a purge that
   * stopped halfway (a crash, a plugin's error) is finished by a later pass.
   */
  async purgeDeletedWorkspaces(now: Date = new Date()): Promise<Map<string, WorkspacePurgeResult>> {
    const results = new Map<string, WorkspacePurgeResult>();
    for (const { id, tombstone } of await this._workspaceStore.listDeleted()) {
      if (this.purgeTimeOf(tombstone) > now) continue;
      results.set(id, await this.purgeWorkspace(id, { at: now }));
    }
    return results;
  }

  /**
   * Purge one deleted workspace now, whether or not its window has passed: the
   * reconcile's step for one workspace, and an admin's "purge now".
   *
   * The tombstone first records that the purge began, so it can no longer be
   * restored. Then each bound plugin whose contract has a private
   * `delete_workspace` is called for it as `host`, walled to the workspace with
   * no owner: it removes every owner's records; an error stops the purge here
   * and leaves the tombstone for the next pass. Then the kernel's own data: the connectors are torn down
   * (each told `on_removing`, its grants revoked, as an uninstall does), the
   * workspace's secrets deleted from the credential store, and the directory
   * removed, record last. Every step is idempotent, so a pass that stopped
   * anywhere is finished by running it again.
   */
  purgeWorkspace(wsId: string, opts: { at?: Date } = {}): Promise<WorkspacePurgeResult> {
    return this.oneAtATime(wsId, () => this.purgeOnce(wsId, opts));
  }

  private async purgeOnce(wsId: string, opts: { at?: Date }): Promise<WorkspacePurgeResult> {
    const tombstone = await this._workspaceStore.markPurging(wsId, opts.at ?? new Date());
    if (!tombstone) {
      // Nothing deleted to purge: done already, or never deleted.
      return (await this._workspaceStore.get(wsId))
        ? { purged: false, connectors: [], removed: {}, error: "the workspace is not deleted" }
        : { purged: true, connectors: [], removed: {} };
    }
    let removed: Record<string, Record<string, number>>;
    try {
      removed = await this.purgeWorkspacePlugins(wsId);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.warn("[workspace] purge stopped at a plugin; the next pass retries it", {
        workspaceId: wsId,
        error,
      });
      return { purged: false, connectors: [], removed: {}, error };
    }
    const connectors = await this.purgeWorkspaceConnectors(wsId);
    try {
      const scope = { kind: "workspace", wsId } as const;
      const credentials = this.getCredentialStore();
      for (const { key } of await credentials.list(scope)) await credentials.delete(scope, key);
      await this.getRunConsents().deleteWorkspace(wsId);
      await this._workspaceStore.remove(wsId);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.warn("[workspace] purge could not remove the workspace's data; the next pass retries", {
        workspaceId: wsId,
        error,
      });
      return { purged: false, connectors, removed, error };
    }
    log.info("[workspace] purged a deleted workspace", { workspaceId: wsId, removed });
    return { purged: true, connectors, removed };
  }

  /**
   * Call `delete_workspace({})` on every bound plugin whose contract makes it a
   * private tool, as `host` walled to the workspace alone (no owner: the call
   * is the host's and crosses every owner; `contracts/host-context/CONTEXT.md`
   * §10). The conversation writes this process still holds for the workspace
   * settle first. Answers each contract's removed counts. Throws on the first
   * error; an answer outside `delete_workspace`'s output schema (`{ removed: {
   * <kind>: integer ≥ 0 } }`) is one (`BoundServer.call`). Each call is
   * idempotent, so the next pass repeats them all.
   */
  private async purgeWorkspacePlugins(
    wsId: string,
  ): Promise<Record<string, Record<string, number>>> {
    await this._conversations?.settle(wsId);
    const removed: Record<string, Record<string, number>> = {};
    for (const server of this._boundServers.values()) {
      if (!server.privateTools.has("delete_workspace")) continue;
      try {
        const answer = await server.call(
          "delete_workspace",
          {},
          { workspaceId: wsId },
          { deadlineMs: PURGE_CALL_DEADLINE_MS },
        );
        removed[server.contract] = answer.removed as Record<string, number>;
      } catch (err) {
        throw new Error(
          `${server.contract} delete_workspace: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return removed;
  }

  /**
   * Tear down every connector a deleted workspace's record still names, through
   * the one teardown an uninstall uses. Its connectors are started first, as a
   * restore would, so each is reachable for `on_removing` and holds the ref its
   * revoke needs; whatever is left in this process afterwards is dropped.
   * Best-effort per connector: outcomes are collected, never thrown.
   */
  private async purgeWorkspaceConnectors(wsId: string): Promise<ConnectorTeardownOutcome[]> {
    const workspace = (await this._workspaceStore.getDeleted(wsId))?.workspace;
    const outcomes: ConnectorTeardownOutcome[] = [];
    if (!workspace || workspace.connectors.length === 0) return outcomes;
    await this.loadWorkspaceConnectors(workspace);
    try {
      // Deduplicated: two rows can name one server, and a second teardown would
      // report a failure that never happened.
      const seen = new Set<string>();
      for (const ref of workspace.connectors) {
        const serverName = serverNameFromRef(ref);
        if (!serverName) {
          outcomes.push({
            serverName: "",
            ok: false,
            error: "Connector row names no serverName.",
            secrets: { deleted: [], failed: [] },
          });
          continue;
        }
        if (seen.has(serverName)) continue;
        seen.add(serverName);
        outcomes.push(await uninstallWorkspaceConnector(this, wsId, serverName));
      }
    } finally {
      await this.unloadWorkspaceConnectors(wsId);
    }
    for (const outcome of outcomes.filter((o) => !o.ok || o.revokeError)) {
      log.warn("[workspace] a connector did not tear down cleanly in a purge", {
        workspaceId: wsId,
        serverName: outcome.serverName,
        error: outcome.error ?? outcome.revokeError,
      });
    }
    return outcomes;
  }

  /**
   * Start a workspace's connectors and seed their lifecycle instances, exactly
   * as boot does for every live workspace. A restore and a purge's teardown
   * use it.
   */
  private async loadWorkspaceConnectors(workspace: Workspace): Promise<void> {
    await this.unloadWorkspaceConnectors(workspace.id);
    const { registries, entries } = await startWorkspaceConnectors(
      { list: async () => [workspace] },
      this._workspaceSources,
      this._systemSource,
      this.defaultEvents,
      this.connectorStartOptions(),
    );
    for (const [wsId, registry] of registries) this._workspaceRegistries.set(wsId, registry);
    const catalogs = await bootCatalogEntries(this, entries);
    if (catalogs.retryAt !== null) {
      this._uiReconcileRetryAt =
        this._uiReconcileRetryAt === null
          ? catalogs.retryAt
          : Math.min(this._uiReconcileRetryAt, catalogs.retryAt);
      this._catalogRefreshHandle?.wake({ at: catalogs.retryAt });
    }
    await seedWorkspaceConnectorInstances(
      this.lifecycle,
      this.placementRegistry,
      withCatalogUi(entries, catalogs.lookup, (wsId, serverName, entry) =>
        this.warnCatalogMismatch(wsId, serverName, entry),
      ),
    );
  }

  /**
   * Stop a workspace's connectors and forget them in this process: its registry,
   * their lifecycle instances, placements and per-process records. Nothing
   * stored changes, so this is the state a boot that skips the workspace
   * leaves.
   */
  private async unloadWorkspaceConnectors(wsId: string): Promise<void> {
    for (const instance of this.lifecycle.getInstances()) {
      if (instance.wsId !== wsId) continue;
      this.placementRegistry.unregister(instance.serverName, wsId);
      this.lifecycle.removeInstance(instance.serverName, wsId);
      stopWatchingToolSurface(wsId, instance.serverName);
      forgetReadyNotification(wsId, instance.serverName);
      forgetLifecycleBinding(wsId, instance.serverName);
    }
    const registry = this._workspaceRegistries.get(wsId);
    this._workspaceRegistries.delete(wsId);
    registry?.supersedeStarts();
    for (const name of registry?.sourceNames() ?? []) {
      await registry?.removeSource(name).catch((err: unknown) => {
        log.warn("[workspace] a connector did not stop", {
          workspaceId: wsId,
          serverName: name,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  /** The options every start of installed workspace connectors uses, at boot and after. */
  private connectorStartOptions(): Parameters<typeof startWorkspaceConnectors>[4] {
    return {
      workDir: this.getWorkDir(),
      allowInsecureRemotes: this.getAllowInsecureRemotes(),
      // A respawned connector keeps its host-resources handlers.
      getConnectorMcpDeps: (wsId) => this.getConnectorMcpDeps(wsId),
      // A minted fleet connector starts with its catalog entry's credential
      // settings, or not at all. A fresh catalog per read: the source keeps
      // this reader for its restarts, which must see the operator's edits.
      readCatalog: (owner) => this.getConnectorCatalog(owner).catalogEntries(),
      // A brokered connector's boot readiness is its provider's answer, not a
      // token file — the same predicate `seedUrlConnectionState` consumes.
      managedConnectors: this.getManagedConnectorRegistry(),
      toolGate: (wsId) => this.workspaceToolGate(wsId),
      // Late-bound: a started connection that loses auth mid-session fires this
      // on a later tool call, by which point the lifecycle is constructed. Flip
      // the Connection to reauth_required so the UI offers "Reconnect".
      onAuthLost: (wsId: string, serverName: string) => {
        this.lifecycle?.recordConnectionStateChange(
          serverName,
          wsId,
          "_workspace",
          "reauth_required",
        );
      },
    };
  }

  /**
   * The credential store — the one door every secret goes through.
   *
   * Sibling to `getNotificationStore` below and for the same reason: a store
   * that emits events has to be built where the sink is, so it is built at the
   * composition root and handed out here, never constructed by a caller. One
   * construction site is what makes the `CredentialStore` interface a real swap
   * point for an encrypted backend rather than an aspiration — with the seven
   * ad-hoc constructions it replaced, the interface's promise of a swap
   * "without touching any caller" was not true.
   *
   * `start` assigns the store it opened; the fall-through reads the module
   * handle, which is the same instance, and covers a `Runtime` reached by any
   * other path.
   *
   * The scope (`instance` / `workspace` / `user`) is an argument to each call
   * rather than baked into the handle: one store serves all three, and a caller
   * that has to name the owner cannot accidentally read a pooled one.
   */
  getCredentialStore(): CredentialStore {
    return this._credentialStore ?? requireCredentialStore();
  }

  /**
   * The installation's run key: the key the door mints a worker's connection
   * credential and a turn's model credential with, and whose public halves the
   * runtime serves for a worker and a gateway to verify them (ADR-0057).
   */
  getRunKey(): RunKey {
    return this._runKey;
  }

  /**
   * The notification inbox for one workspace.
   *
   * The single construction site, because a store is the write path as well as
   * the read path: it emits `notification.created` on every item it accepts,
   * and building one here is what guarantees that event reaches the runtime's
   * own sink — the SSE stream and the workspace audit log both hang off it.
   * Cheap (a validated path plus a sink reference) and stateless, so it is
   * constructed per call rather than cached.
   */
  getNotificationStore(wsId: string): NotificationStore {
    return new NotificationStore(this.getWorkspaceContext(wsId), {
      eventSink: this.getEventSink(),
    });
  }

  /**
   * The outbox a connector installed in `wsId` declares, or `undefined` when it
   * declares none.
   *
   * Resolved from the catalog entry the installed ref is, the same way hook
   * declarations are ({@link trustedCatalogEntryFor}). The poller reads this to
   * decide which connectors it has anything to poll, passing the one `catalog`
   * it opened for the sweep (`pollTargets`).
   */
  async getNotificationsDeclaration(
    wsId: string,
    serverName: string,
    catalog: ConnectorCatalog = this.getConnectorCatalog({ kind: "workspace", wsId }),
  ): Promise<NotificationsDeclaration | undefined> {
    return (await this.trustedCatalogEntryFor(wsId, serverName, catalog))?.notifications;
  }

  /**
   * The connectors installed in one workspace that declare an outbox.
   *
   * The set the poller has anything to read from, and the set the settings
   * surface offers a ceiling for — one derivation rather than two, so the page
   * can never show a source the poller ignores. Resolved from the catalog entry
   * each installed ref is ({@link boundCatalogEntries}), and intersected with
   * the workspace's own registry so a connector that is not running is not in
   * the answer.
   */
  async listNotificationSources(
    wsId: string,
  ): Promise<Array<{ source: string; label: string; description?: string }>> {
    const registry = await this.ensureWorkspaceRegistry(wsId);
    const installed = new Set(registry.sourceNames());
    const out: Array<{ source: string; label: string; description?: string }> = [];
    for (const [source, entry] of await this.boundCatalogEntries(wsId)) {
      if (!entry.notifications) continue;
      if (!installed.has(source)) continue;
      out.push({
        source,
        label: entry.name,
        ...(entry.notifications.description
          ? { description: entry.notifications.description }
          : {}),
      });
    }
    return out.sort((a, b) => a.source.localeCompare(b.source));
  }

  /**
   * Dependencies the hooks reconcile needs, assembled from the runtime's own
   * stores.
   *
   * The runtime is where these three meet — the workspace store holds the
   * registrations, the connector directory holds the operator-trusted
   * declarations, and the per-workspace registry holds the live source — so
   * assembling them here keeps every consumer (the install path, the
   * connection-running observer, the operator rotate action) working from one
   * definition instead of three.
   *
   * `identity` resolves per call rather than at construction: `undefined` means
   * this deployment has no hooks door, which every consumer treats as a no-op.
   */
  getHookReconcileDeps(): HookReconcileDeps {
    return {
      workspaceStore: this._workspaceStore,
      identity: readHookIdentity(),
      declarationsFor: async (wsId: string, serverName: string) => {
        const entry = await this.trustedCatalogEntryFor(wsId, serverName);
        return entry?.hooks ?? [];
      },
      portFor: (wsId, serverName) => this.connectorPortFor(wsId, serverName),
    };
  }

  /**
   * Dependencies the lifecycle notification needs.
   *
   * Assembled beside {@link getHookReconcileDeps} and from the same two places —
   * the operator-trusted catalog entry and the per-workspace registry — because
   * both reconciles ask a connector's declaration and its live source the same
   * two questions. They stay separate objects because they are separate
   * contracts: this one holds no hook identity, and neither reconcile may grow
   * a dependency on the other's. Its one use of the workspace store is the
   * outbox position taken before `on_ready`, closed over here so the lifecycle
   * module never sees the store.
   */
  getLifecycleNotifyDeps(): LifecycleNotifyDeps {
    return {
      declarationFor: (wsId: string, serverName: string) =>
        this.lifecycleDeclarationFor(wsId, serverName),
      // Inline: a lifecycle call is never task-augmented, on any connection.
      portFor: (wsId, serverName) => this.connectorPortFor(wsId, serverName, { inline: true }),
      contractWarningsFor: async (wsId: string, serverName: string) =>
        lifecycleContractWarnings(
          serverName,
          await lifecycleBindingFor(wsId, serverName, this.lifecycleSourceFor(wsId, serverName)),
        ),
      positionOutbox: async (wsId: string, serverName: string) => {
        const declaration = await this.getNotificationsDeclaration(wsId, serverName);
        if (!declaration) return;
        const source = this.getLifecycle().connectionSource(serverName, wsId);
        if (!source) return;
        await positionOutbox(
          this._workspaceStore,
          { wsId, serverName, resource: declaration.resource, source },
          this.getNotificationsPollConfig().maxEvents,
        );
      },
    };
  }

  /**
   * The lifecycle binding that governs `(wsId, serverName)`: what its server
   * declares through `ai.nimblebrain/lifecycle`, even a binding with no handler
   * (the server wants no events). `undefined` when it does not advertise the
   * extension, or when the connection cannot be made.
   *
   * Rediscovers when no binding is held, reconnecting a dropped connection
   * first: the uninstall path reaches here inside `notifyRemoving`'s deadline,
   * after the connection may have idle-closed.
   */
  private async lifecycleDeclarationFor(
    wsId: string,
    serverName: string,
  ): Promise<LifecycleBinding | undefined> {
    const wire = await lifecycleBindingFor(
      wsId,
      serverName,
      this.lifecycleSourceFor(wsId, serverName),
      { rediscover: true },
    );
    return wire?.advertised ? wire.binding : undefined;
  }

  /**
   * Re-read a workspace connector's lifecycle binding now, and again whenever
   * its tool set changes. Called on each transition to `running`: the held
   * binding is dropped first, so nothing reads the last connection's
   * capabilities, and a reader that comes before the new snapshot discovers
   * it on demand. The watch is dropped on uninstall with the connector's
   * other tool-surface watches.
   */
  watchLifecycleBinding(wsId: string, serverName: string): void {
    forgetLifecycleBinding(wsId, serverName);
    const snapshot = () => {
      const source = this.lifecycleSourceFor(wsId, serverName);
      if (!source) return;
      void snapshotLifecycleBinding(wsId, serverName, source).catch((err) => {
        log.debug(
          "lifecycle",
          `[lifecycle] could not read ${serverName}'s binding: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    };
    watchToolSurface(
      "lifecycle-binding",
      wsId,
      serverName,
      this.connectorPortFor(wsId, serverName),
      snapshot,
    );
    snapshot();
  }

  /**
   * The live MCP source of a workspace connector, as the lifecycle binding
   * reads it, or `undefined` when none is registered.
   *
   * Workspace connectors only, the scope of `adminTools` too: a personal
   * connector is not in the workspace registry, so one that advertises the
   * extension is neither notified nor has its handlers withheld.
   */
  private lifecycleSourceFor(wsId: string, serverName: string): LifecycleSourceLike | undefined {
    const source = this._workspaceRegistries
      .get(wsId)
      ?.getSources()
      .find((s) => s.name === serverName);
    const mcp = source instanceof SharedSourceRef ? source.unwrap() : source;
    if (!source || !(mcp instanceof McpSource)) return undefined;
    const port = connectorPortForSource(source);
    return {
      connected: () => mcp.getNegotiatedProtocolVersion() !== undefined,
      reconnect: () => mcp.ensureConnected(),
      serverExtensions: () => mcp.serverExtensions(),
      tools: () => port.tools(),
    };
  }

  /**
   * `principal`'s admission to the tools of `wsId`, resolved once and asked
   * per tool. Every listing filters with it and every dispatch door refuses
   * with its counterpart ({@link toolCallDenial}), so the two cannot disagree.
   *
   *  - A kernel tool is admitted unless no row of its stated requirement could
   *    admit a call (`refusedAtDoor`): a tool with one answer is asked in this
   *    workspace, and a tool only an org admin may call is left out for a
   *    caller the door knows is not one.
   *  - A connector tool is admitted unless the catalog names it in
   *    `adminTools` and the principal does not hold the connector's `manage`,
   *    or the connector binds it as a lifecycle handler, which only the host
   *    calls (`isHostOnlyTool`) and no principal is admitted to.
   *
   * Every caller pays one catalog read (cached) per listing and per connector
   * tool call. No principal holds nothing, so declared admin tools are refused.
   *
   * Kernel identity sources and personal connectors are not in the workspace
   * registry and never reach this: a personal connector acts on its owner's
   * account, not on the workspace.
   */
  async toolAdmission(
    wsId: string,
    principal: DoorCaller | null | undefined,
  ): Promise<ToolAdmission> {
    const ws = principal ? await this._workspaceStore.get(wsId) : null;
    const connectors = await this.admissionWith(principal, ws, await this.connectorGatesFor(wsId));
    return {
      admits: (serverName, toolName) => {
        const requires = this.kernelRequirementsOf(serverName)?.get(toolName);
        if (requires === undefined) return connectors.admits(serverName, toolName);
        return refusedAtDoor(requires, principal, ws) === null;
      },
    };
  }

  /**
   * What the tools of the kernel source named `serverName` need, or
   * `undefined` for any other source. A kernel source's name is reserved
   * (`isReservedServerName`), so no connector answers to it.
   *
   * A kernel source serves exactly the tools it stated a requirement for
   * (`defineKernelApp`), so a tool name the map lacks reaches no handler.
   */
  private kernelRequirementsOf(
    serverName: string,
  ): ReadonlyMap<string, ToolRequirements> | undefined {
    const source = this.getKernelSource(serverName);
    return source ? kernelToolRequirements(source) : undefined;
  }

  /**
   * The refusal for a call to a kernel tool, or `null` when the door lets it
   * through to its handler: a call no row of the tool's stated requirement
   * could admit (`refusedAtDoor`). `wsId` is the workspace the call is made
   * in, or `null` at the door that has none. A tool the kernel does not serve
   * answers `null`: connector tools are decided by {@link toolCallDenial}.
   */
  async kernelToolCallDenial(
    wsId: string | null,
    principal: DoorCaller | null | undefined,
    serverName: string,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<ToolResult | null> {
    const source = this.getKernelSource(serverName);
    const requires = source ? kernelToolRequirements(source)?.get(toolName) : undefined;
    if (source === undefined || requires === undefined) return null;
    const ws = principal && wsId ? await this._workspaceStore.get(wsId) : null;
    // Only a tool that takes an `action` is asked the rows of the action the
    // call names. A table of cases is the handler's to pick from, whatever
    // the arguments are called.
    const action =
      kernelToolAnswersPerAction(source, toolName) && typeof input.action === "string"
        ? input.action
        : undefined;
    const unmet = refusedAtDoor(requires, principal, ws, action);
    return unmet === null ? null : kernelToolDenial(serverName, toolName, unmet);
  }

  /** A caller's admission to connector tools, against gates and a roster already read. */
  private async admissionWith(
    principal: Pick<UserIdentity, "id"> | null | undefined,
    ws: Workspace | null,
    declared: Map<string, ConnectorGates>,
  ): Promise<ToolAdmission> {
    const gates = [...declared.values()];
    const anyHostOnly = gates.some((g) => g.lifecycle !== undefined);
    const anyAdminTools = gates.some((g) => g.adminTools !== undefined);
    // Asked last: it reads the roster once per connector, and only a catalog
    // with admin tools and no lifecycle handler turns on the answer.
    const managesEvery = () =>
      [...declared.keys()].every(
        (connector) => can(principal, ws, { app: connector, permission: "manage" }).allowed,
      );
    if (!anyHostOnly && (!anyAdminTools || managesEvery())) return ADMIT_ALL;
    return {
      admits: (serverName, toolName) => {
        const gate = declared.get(serverName);
        if (isHostOnlyTool(gate?.lifecycle, toolName)) return false;
        return isAdminToolAllowed(principal, ws, serverName, gate?.adminTools, toolName);
      },
    };
  }

  /**
   * The refusal for one call, or `null` when `principal` may make it. For a
   * kernel tool, the `permission_denied` refusal naming what the tool needs
   * ({@link kernelToolCallDenial}). For a connector tool, the `host_only_tool`
   * refusal for a declared lifecycle handler, whoever calls, else the
   * `workspace_admin_required` refusal for a declared admin tool a non-admin
   * calls. Every dispatch door runs this beside `assertToolAllowed` for a
   * workspace tool, once per call.
   *
   * It is also where a call to a declared admin tool is audited, admitted or
   * refused: every door already passes through here, so the line cannot be
   * forgotten by a door or a connector. A host-only refusal is not an admin
   * tool call and writes no line.
   */
  async toolCallDenial(
    wsId: string,
    principal: DoorCaller | null | undefined,
    serverName: string,
    toolName: string,
    call: AdminToolCall,
  ): Promise<ToolResult | null> {
    if (this.kernelRequirementsOf(serverName)) {
      return this.kernelToolCallDenial(wsId, principal, serverName, toolName, call.input);
    }
    // The called connector's binding is resolved first, reconnecting if it
    // dropped: the call would reconnect on its own, and a binding read from a
    // closed connection is unknown, which would admit a wire-declared handler.
    // Still unknown after that means the connector has not connected in this
    // process and cannot now, so the call is refused as not connected rather
    // than left to a later reconnect inside the dispatch, past this gate.
    const source = this.lifecycleSourceFor(wsId, serverName);
    const wire = await lifecycleBindingFor(wsId, serverName, source, { rediscover: true }).catch(
      () => undefined,
    );
    if (source && !wire) {
      return { content: textContent(`McpSource "${serverName}" not started`), isError: true };
    }
    const declared = await this.connectorGatesFor(wsId);
    if (isHostOnlyTool(declared.get(serverName)?.lifecycle, toolName)) {
      return hostOnlyToolDenial(serverName, toolName);
    }
    const ws = principal ? await this._workspaceStore.get(wsId) : null;
    const admission = await this.admissionWith(principal, ws, declared);
    const admitted = admission.admits(serverName, toolName);
    if (isDeclaredAdminTool(declared.get(serverName)?.adminTools, toolName)) {
      await this.auditAdminToolCall(wsId, principal, serverName, toolName, call, admitted);
    }
    return admitted ? null : adminToolDenial(serverName, toolName);
  }

  /** Write `audit.admin_tool_call` for a call to a declared admin tool, whoever called. */
  private async auditAdminToolCall(
    wsId: string,
    principal: Pick<UserIdentity, "id"> | null | undefined,
    serverName: string,
    toolName: string,
    call: AdminToolCall,
    admitted: boolean,
  ): Promise<void> {
    const ctx = getRequestContext();
    this.defaultEvents.emit({
      type: "audit.admin_tool_call",
      data: {
        workspaceId: wsId,
        userId: principal?.id ?? null,
        connector: serverName,
        tool: toolName,
        caller: call.caller,
        outcome: admitted ? "admitted" : "refused",
        arguments: auditArguments(
          call.input,
          await this.inputSchemaFor(wsId, serverName, toolName),
        ),
        ...(ctx?.conversationId ? { conversationId: ctx.conversationId } : {}),
        ...(ctx?.runId ? { runId: ctx.runId } : {}),
      } satisfies AdminToolCallPayload,
    });
  }

  /**
   * The input schema a workspace connector advertises for one tool, if it can
   * say. A source lists its tools under their `<source>__<tool>` names.
   */
  private async inputSchemaFor(
    wsId: string,
    serverName: string,
    toolName: string,
  ): Promise<Record<string, unknown> | undefined> {
    const source = this._workspaceRegistries.get(wsId)?.getSource(serverName);
    const listed = `${serverName}__${toolName}`;
    try {
      const tools = (await source?.tools()) ?? [];
      return tools.find((t) => t.name === listed)?.inputSchema;
    } catch {
      return undefined;
    }
  }

  /**
   * Install warnings for the `adminTools` a connector's catalog entry declares:
   * names that are also kernel-called handlers, and names the running server
   * does not advertise. Empty when there is nothing to say.
   */
  async adminToolsContractWarnings(wsId: string, serverName: string): Promise<string[]> {
    const entry = await this.trustedCatalogEntryFor(wsId, serverName);
    if (!entry?.adminTools) return [];
    const port = this.connectorPortFor(wsId, serverName);
    let tools: Tool[] | undefined;
    try {
      tools = port ? await port.tools() : undefined;
    } catch {
      tools = undefined;
    }
    const wire = await lifecycleBindingFor(
      wsId,
      serverName,
      this.lifecycleSourceFor(wsId, serverName),
    ).catch(() => undefined);
    return adminToolsContractWarnings({
      connector: serverName,
      adminTools: entry.adminTools,
      ...(wire?.advertised ? { lifecycle: wire.binding } : {}),
      ...(entry.hooks ? { hooks: entry.hooks } : {}),
      ...(tools ? { tools } : {}),
    });
  }

  /**
   * The gating declarations of `wsId`'s connectors: each catalog entry's
   * `adminTools` ({@link catalogAdminToolsByServer}), and the lifecycle
   * handlers each connection's server binds through `ai.nimblebrain/lifecycle`,
   * which are withheld. One predicate, `isHostOnlyTool`, holds the handlers.
   *
   * Reads only bindings that are held or readable from a live connection: a
   * listing never dials a server. A connector whose connection has not come up
   * has no tools to list or call, so its binding is read when it does.
   */
  private async connectorGatesFor(wsId: string): Promise<Map<string, ConnectorGates>> {
    const out = new Map<string, ConnectorGates>(await this.catalogAdminToolsByServer(wsId));
    const sources = this._workspaceRegistries.get(wsId)?.getSources() ?? [];
    const wires = await Promise.all(
      sources.map(
        async (s): Promise<[string, WireLifecycle | undefined]> => [
          s.name,
          await lifecycleBindingFor(wsId, s.name, this.lifecycleSourceFor(wsId, s.name)).catch(
            () => undefined,
          ),
        ],
      ),
    );
    for (const [name, wire] of wires) {
      if (!wire?.advertised) continue;
      out.set(name, { ...out.get(name), lifecycle: wire.binding });
    }
    return out;
  }

  /**
   * Each catalog entry's `adminTools`, under the server name its id slugifies
   * to. A connector that declares none is absent. Read from every entry the
   * catalog carries, including one the safety check refused
   * (`AggregatedServers.refused`): a refused entry leaves Browse, but a
   * connector already installed from it stays callable, and its restriction
   * must hold.
   *
   * By name alone, NOT held to the ref's identity as every grant is
   * ({@link boundCatalogEntries}). This is a restriction: it narrows who may
   * call a tool, so applying it to a ref that is another server under the
   * entry's name over-restricts that server and opens nothing, while skipping
   * it would open the entry's admin tools to every member of a workspace whose
   * ref stopped binding, for example after the entry's URL changed. The catalog
   * read refuses colliding names, so a name is one entry.
   */
  private async catalogAdminToolsByServer(wsId: string): Promise<Map<string, ConnectorGates>> {
    const out = new Map<string, ConnectorGates>();
    const { servers, refused } = await this.getConnectorCatalog({
      kind: "workspace",
      wsId,
    }).servers();
    for (const { detail } of [...servers, ...refused]) {
      const adminTools = parseAdminToolsDeclaration(getNimbleBrainHostMeta(detail), detail.name);
      if (adminTools) out.set(slugifyServerName(detail.name), { adminTools });
    }
    return out;
  }

  /**
   * The record-arguments grant `serverName` holds in `wsId` (ADR-0058), or null
   * when it holds none: its operator-trusted catalog entry must declare
   * `recordArguments`, and the workspace's `recordSources` narrows it to the
   * named connectors, or revokes it when empty. A `recordSources` that is not a
   * list of names grants nothing.
   */
  async recordArgumentsGrantFor(
    wsId: string,
    serverName: string,
  ): Promise<RecordArgumentsGrant | null> {
    if (!(await this.catalogGrantsRecordArguments(wsId, serverName))) return null;
    const ws = await this._workspaceStore.get(wsId);
    const ref = ws?.connectors.find((r) => serverNameFromRef(r) === serverName);
    if (!ref) return null;
    // `recordSources` is read from workspace.json, so its declared type is a
    // claim about the bytes, not a guarantee.
    const sources: unknown = ref.recordSources;
    if (sources === undefined) return { sources: "all" };
    if (!Array.isArray(sources) || !sources.every((s) => typeof s === "string")) return null;
    return sources.length > 0 ? { sources: new Set(sources) } : null;
  }

  /** Whether the operator's catalog grants `serverName`, as installed in `wsId`, record arguments. */
  async catalogGrantsRecordArguments(wsId: string, serverName: string): Promise<boolean> {
    return (await this.trustedCatalogEntryFor(wsId, serverName))?.recordArguments === true;
  }

  /** The operator-trusted catalog entry a connector installed in `wsId` is. */
  private async trustedCatalogEntryFor(
    wsId: string,
    serverName: string,
    catalog: ConnectorCatalog = this.getConnectorCatalog({ kind: "workspace", wsId }),
  ): Promise<ConnectorCatalogEntry | undefined> {
    return (await this.boundCatalogEntries(wsId, catalog)).get(serverName);
  }

  /**
   * The catalog entry each connector installed in `wsId` is, by source name.
   * Every catalog grant (host UI aside, which boot binds from the same rule)
   * is read through here; the restrictions are not ({@link catalogAdminToolsByServer}).
   *
   * The installed ref does not persist the catalog id, so the entry is found by
   * the server name its id slugifies to and then held to the ref's identity —
   * its URL, or a brokered ref's stamped catalog id (`bindCatalogEntry`).
   * Deriving it rather than storing a second copy keeps the two from
   * disagreeing after a catalog edit. A ref that carries an entry's name and is
   * another server is absent here, so it runs with no grants, and the operator
   * is told once per process.
   */
  private async boundCatalogEntries(
    wsId: string,
    catalog: ConnectorCatalog = this.getConnectorCatalog({ kind: "workspace", wsId }),
  ): Promise<Map<string, ConnectorCatalogEntry>> {
    const [ws, entries] = await Promise.all([
      this._workspaceStore.get(wsId),
      catalog.catalogEntries(),
    ]);
    const out = new Map<string, ConnectorCatalogEntry>();
    for (const ref of ws?.connectors ?? []) {
      const serverName = serverNameFromRef(ref);
      if (serverName === null) continue;
      const binding = bindCatalogEntry(ref, entries);
      if (binding.kind === "bound") out.set(serverName, binding.entry);
      else if (binding.kind === "mismatch")
        this.warnCatalogMismatch(wsId, serverName, binding.entry);
    }
    return out;
  }

  /** Connectors already reported by {@link warnCatalogMismatch}, as `wsId/serverName`. */
  private readonly catalogMismatchesWarned = new Set<string>();

  /**
   * Say once per (workspace, connector) that an installed connector carries a
   * catalog entry's server name and is not that entry's server. Names the entry
   * and never the ref's URL, which may carry a credential.
   */
  warnCatalogMismatch(wsId: string, serverName: string, entry: ConnectorCatalogEntry): void {
    const key = `${wsId}/${serverName}`;
    if (this.catalogMismatchesWarned.has(key)) return;
    this.catalogMismatchesWarned.add(key);
    log.warn(
      `[connectors] "${serverName}" in ${wsId} carries the server name of catalog entry ` +
        `"${entry.id}" but is not its server (a different URL or broker); it runs without ` +
        "that entry's host UI, hooks, lifecycle calls or outbox",
      { workspace_id: wsId, connector: serverName, catalog_id: entry.id },
    );
  }

  /** The live source for `(wsId, serverName)` as a reconcile port, or undefined
   *  when it is not running. */
  private connectorPortFor(
    wsId: string,
    serverName: string,
    opts: { inline?: boolean } = {},
  ): ConnectorPort | undefined {
    let registry: ToolRegistry;
    try {
      registry = this.getRegistryForWorkspace(wsId);
    } catch {
      return undefined;
    }
    const source = registry.getSources().find((src) => src.name === serverName);
    if (!source) return undefined;
    return connectorPortForSource(source, opts);
  }

  /**
   * Get the PermissionStore — per-tool policy lookups for installed
   * connectors. File-backed, scoped per (user × connector) and
   * (workspace × connector). Lazy + cached.
   */
  getPermissionStore(): PermissionStore {
    if (!this._permissionStore) {
      this._permissionStore = new PermissionStore(this.getWorkDir());
    }
    return this._permissionStore;
  }

  /**
   * The connector list, as `owner` sees it: the server records the plugins
   * that owner installed supplied, first per name in its install order, ahead
   * of the listings' bare connectors, and then the read-only view of that
   * owner's plain connections (`plainConnectorRecords`). One owner's plugins
   * never shape another owner's connection, so a read about an installed
   * connection names its owner; with none, the read is the listings' alone. A fresh instance per
   * request, so its read cache lives exactly as long as the request that
   * opened it. `sharing` reuses another catalog's read of the listings, for a
   * sweep over many owners.
   */
  getConnectorCatalog(
    owner?: PluginOwner,
    opts: { sharing?: ConnectorCatalog } = {},
  ): ConnectorCatalog {
    return this._connectorCatalogFor(owner, opts);
  }

  /** Internal: build a ConnectorCatalog, optionally tracking plain-artifact retry deadlines. */
  _connectorCatalogFor(
    owner?: PluginOwner,
    opts: {
      sharing?: ConnectorCatalog;
      onArtifactRetryAt?: (retryAt: number) => void;
    } = {},
  ): ConnectorCatalog {
    const base =
      opts.sharing ??
      new ConnectorCatalog(async () =>
        listedServerRecords(await this._catalogListings.snapshots()),
      );
    if (!owner) return base;
    return base.forOwner(
      () => this.installedServerRecords(owner),
      () =>
        plainConnectorRecords({
          workDir: this.getWorkDir(),
          refs: async () => (await this.ownerInstalls(owner)).connectors,
          snapshots: () => this._catalogListings.snapshots(),
          ...(opts.onArtifactRetryAt ? { onArtifactRetryAt: opts.onArtifactRetryAt } : {}),
        }),
    );
  }

  /**
   * The boot reconcile for existing installs (ADR-0077): write a record for
   * each connector a catalog install made before records existed, where
   * exactly one listing entry claims it and its verified artifact contains it
   * (`src/tools/plugin-adopt.ts`). Never throws.
   */
  async adoptExistingInstalls(opts: { fetchImpl?: typeof fetch } = {}): Promise<void> {
    try {
      const { adopted } = await adoptExistingInstalls({
        workDir: this.getWorkDir(),
        workspaces: this.getWorkspaceStore(),
        records: this.getPluginRecords(),
        snapshots: () => this._catalogListings.snapshots(),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      });
      if (adopted.length > 0) {
        log.info(`[plugins] adopted ${adopted.length} existing connector(s) into plugins`);
      }
    } catch (err) {
      log.warn(`[plugins] adopting existing installs failed (non-fatal): ${String(err)}`);
    }
  }

  /** Await an in-flight catalog UI reconcile, if one is running. */
  async reconcileCatalogUiIfRunning(): Promise<void> {
    await this._uiReconcileInFlight;
  }

  /**
   * Re-derive installed workspace connectors' UI placements from the current
   * catalog listings and installed plugin records, updating `instance.ui` and
   * `PlacementRegistry` and emitting `placements.changed` only for workspaces
   * whose sanitized placements actually changed. Pass `wsId` to scope a
   * workspace-local mutation without sweeping unrelated workspaces. Serialized
   * and coalesced so concurrent refreshes and mutations never interleave out of
   * order.
   */
  reconcileCatalogUi(wsId?: string): Promise<void> {
    if (wsId === undefined) {
      this._uiReconcilePendingAll = true;
      this._uiReconcilePendingWsIds.clear();
    } else if (!this._uiReconcilePendingAll) {
      this._uiReconcilePendingWsIds.add(wsId);
    }
    if (this._uiReconcileInFlight) {
      return this._uiReconcileInFlight;
    }
    const run = (async () => {
      try {
        while (this._uiReconcilePendingAll || this._uiReconcilePendingWsIds.size > 0) {
          if (this._uiReconcilePendingAll) {
            this._uiReconcilePendingAll = false;
            this._uiReconcilePendingWsIds.clear();
            await this.runCatalogUiReconcile();
          } else {
            const wsIds = [...this._uiReconcilePendingWsIds];
            this._uiReconcilePendingWsIds.clear();
            await this.runCatalogUiReconcile(wsIds);
          }
        }
      } finally {
        this._uiReconcileInFlight = null;
      }
    })();
    this._uiReconcileInFlight = run;
    return run;
  }

  private async runCatalogUiReconcile(wsIds?: readonly string[]): Promise<void> {
    const scope = wsIds ? new Set(wsIds) : null;
    const allInstances = this.lifecycle.getInstances();
    const instances = scope ? allInstances.filter((inst) => scope.has(inst.wsId)) : allInstances;
    if (instances.length === 0) {
      if (!scope) this._uiReconcileRetryAt = null;
      return;
    }
    const base = this.getConnectorCatalog();
    const { lookup: catalogs, retryAt } = await bootCatalogEntries(this, instances, base);
    const rows = instances
      .filter((inst): inst is ConnectorInstance & { ref: ConnectorRef } => inst.ref !== undefined)
      .map((inst) => ({
        wsId: inst.wsId,
        serverName: inst.serverName,
        connector: { ...inst.ref, ui: inst.ui },
        instance: inst,
      }));
    const updated = withCatalogUi(rows, catalogs, (wsId, serverName, entry) =>
      this.warnCatalogMismatch(wsId, serverName, entry),
    );
    const affected = applyCatalogUiChanges(rows, updated, this.lifecycle, this.placementRegistry);
    for (const wsId of affected) {
      this.defaultEvents.emit({ type: "placements.changed", data: { wsId } });
    }
    if (scope) {
      if (retryAt !== null) {
        this._uiReconcileRetryAt =
          this._uiReconcileRetryAt === null ? retryAt : Math.min(this._uiReconcileRetryAt, retryAt);
        this._catalogRefreshHandle?.wake({ at: this._uiReconcileRetryAt });
      }
    } else {
      this._uiReconcileRetryAt = retryAt;
      if (retryAt !== null) {
        this._catalogRefreshHandle?.wake({ at: retryAt });
      }
    }
  }

  /**
   * One pass of the required reconcile (`src/tools/plugin-required.ts`): every
   * item of every `required` catalog installed in each workspace (or the ones
   * named), and every required item no catalog requires any more removed.
   * Passes that share a workspace run one after another, never two at once;
   * passes over different workspaces may overlap. Never throws.
   */
  async reconcileRequiredPlugins(
    opts: { wsIds?: readonly string[]; fetchImpl?: typeof fetch } = {},
  ): Promise<RequiredReconcileResult> {
    const wsIds = opts.wsIds ?? (await this._workspaceStore.list()).map((ws) => ws.id);
    // Read and replace each workspace's last pass in one synchronous step, so
    // a pass that starts meanwhile queues behind this one.
    const before = wsIds.map((id) => this._requiredPasses.get(id));
    const pass = Promise.all(before).then(async () => {
      // Loaded on use: the connector tools import the runtime.
      const { kernelConnectorOps } = await import("../tools/connector-tools.ts");
      return reconcileRequiredPlugins(
        {
          runtime: this,
          ops: kernelConnectorOps(this),
          ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        },
        { wsIds },
      );
    });
    const settled = pass.catch((err: unknown) => {
      log.warn(`[plugins] required reconcile failed; the next pass retries: ${String(err)}`);
    });
    for (const id of wsIds) this._requiredPasses.set(id, settled);
    void settled.then(() => {
      for (const id of wsIds) {
        if (this._requiredPasses.get(id) === settled) this._requiredPasses.delete(id);
      }
    });
    return pass;
  }

  /** The process's one scheduler (`src/scheduling/`). Every periodic job registers here. */
  getScheduler(): Scheduler {
    if (!this._scheduler) throw new Error("[runtime] the scheduler exists once the runtime starts");
    return this._scheduler;
  }

  /** The installed-plugin records of every owner (ADR-0077), stored beside each owner's connectors. */
  getPluginRecords(): PluginRecordStore {
    if (!this._pluginRecords) {
      this._pluginRecords = createPluginRecordStore({
        workspaces: this.getWorkspaceStore(),
        workDir: this.getWorkDir(),
      });
    }
    return this._pluginRecords;
  }

  /** The connectors and installed plugins stored for `owner`, from one read. */
  private async ownerInstalls(owner: PluginOwner): Promise<OwnerInstalls> {
    if (owner.kind === "person") {
      return new IdentityConnectorStore({ workDir: this.getWorkDir() }).readNow(owner.userId);
    }
    const ws = await this.getWorkspaceStore().get(owner.wsId);
    return { connectors: ws?.connectors ?? [], plugins: ws?.plugins ?? [] };
  }

  /**
   * The server records `owner`'s installed plugins carry, then those an install
   * for it is connecting with: what the connector list reads ahead of its own
   * for that owner. The list takes the first record of a server, so the
   * supplier's comes before another plugin's (`supplierOf`). An update's pending
   * record stands in for the stored one it replaces.
   */
  async installedServerRecords(
    owner: PluginOwner,
  ): Promise<Array<{ address: string; detail: ServerDetail }>> {
    const pending = this._pendingServerRecords.filter((p) => sameOwner(p.owner, owner));
    let installs: OwnerInstalls = { connectors: [], plugins: [] };
    try {
      installs = await this.ownerInstalls(owner);
    } catch (err) {
      log.warn(`[plugins] installed-plugin records cannot be read: ${String(err)}`);
    }
    return serverRecordsOf(installs, pending);
  }

  /**
   * Run `fn` with `records` visible to `owner`'s connector list, in place of
   * the stored record of the same plugin, else behind the installed ones: an
   * install connects its servers before it writes its
   * record (the record comes last), and the connect path reads each server's
   * placements and declarations from the connector list.
   */
  async withPendingServerRecords<T>(
    owner: PluginOwner,
    records: Array<{ address: string; detail: ServerDetail }>,
    fn: () => Promise<T>,
  ): Promise<T> {
    const pending = records.map((r) => ({ owner, ...r }));
    this._pendingServerRecords.push(...pending);
    try {
      return await fn();
    } finally {
      this._pendingServerRecords = this._pendingServerRecords.filter((r) => !pending.includes(r));
    }
  }

  /**
   * The configured catalogs' listings (ADR-0077): read, cached and refreshed
   * for the life of the runtime. Browse is built from these
   * (`src/catalogs/browse.ts`).
   */
  getCatalogListings(): CatalogListings {
    return this._catalogListings;
  }

  /**
   * The registry of configured managed-connector providers (Composio and
   * Smithery today).
   * Built once from instance config and cached — the runtime dispatches all
   * brokered connector wiring (routes, revalidator probes, sessions, API-key
   * connects) through it. A provider is present IFF configured; a deploy with no
   * configured provider gets an empty registry and links no vendor. The source is the
   * `connectors.providers.*` block installed by `start`, with each provider's
   * `<VENDOR>_API_KEY` env as the credential's only fallback.
   */
  getManagedConnectorRegistry(): ManagedConnectorRegistry {
    if (!this._managedConnectorRegistry) {
      this._managedConnectorRegistry = buildManagedConnectorRegistry();
    }
    return this._managedConnectorRegistry;
  }

  /** The identity provider: the one passed in, or the one `instance.json` names. */
  getIdentityProvider(): IdentityProvider {
    return this._identityProvider;
  }

  /**
   * The person's prompt preferences: their name and locale, and their
   * effective timezone (`effectiveTimezone`: the profile's, else the
   * operator's `NB_TIMEZONE`, else UTC), so every prompt states one. A run
   * acts as `{ id: owner }` with no preferences, so its owner's stored profile
   * supplies them; only preferences are read from it, never a role.
   */
  async promptPrefsFor(identity: UserIdentity | null | undefined): Promise<UserPrefs> {
    let preferences = identity?.preferences;
    if (identity && preferences === undefined) {
      preferences = (await this._userStore.get(identity.id))?.preferences;
    }
    return {
      displayName: identity?.displayName ?? "",
      timezone: effectiveTimezone(preferences, this._operatorTimezone),
      locale: preferences?.locale ?? "en-US",
    };
  }

  /** The operator's default timezone for people's profiles: `NB_TIMEZONE`, else UTC. */
  getOperatorTimezone(): string {
    return this._operatorTimezone;
  }

  /** Invalidate cached identity for a user. Call after modifying user data (preferences, role). */
  invalidateUserCache(userId: string): void {
    this._identityProvider.invalidateUser?.(userId);
  }

  /** Get the current request's authenticated identity, or null. */
  getCurrentIdentity(): UserIdentity | null {
    return this._getIdentity();
  }

  /** Get the current request's workspace ID, or null. */
  getCurrentWorkspaceId(): string | null {
    return this._getWorkspaceId();
  }

  /**
   * Get the current request's workspace ID or throw.
   * Use this in any code path that must be workspace-scoped (tool handlers,
   * data access, facet collection). A missing workspace ID means the request
   * bypassed workspace middleware — that's a bug, not a fallback case.
   */
  requireWorkspaceId(): string {
    const id = this._getWorkspaceId();
    if (id) return id;
    throw new Error(
      "No workspace context — this code path requires a resolved workspace. " +
        "Ensure the request passes through workspace middleware.",
    );
  }

  /**
   * Construct a `WorkspaceContext` bound to `wsId` and the runtime's
   * `workDir`. The context is the typed handle to workspace-scoped paths
   * and the workspace credential store; call sites should prefer this to
   * `getWorkspaceScopedDir(wsId)` + `join` because it routes through the
   * single validation point (`WORKSPACE_ID_RE`) and forbids subpath
   * traversal.
   *
   * Instances are constructed fresh per call — they are lightweight (one
   * regex validation + a handful of field assignments) and immutable, so
   * sharing them across requests is never a correctness problem and not
   * sharing them avoids any cache-invalidation question when a workspace
   * is removed.
   */
  getWorkspaceContext(wsId: string): WorkspaceContext {
    return new WorkspaceContext({ wsId, workDir: resolveWorkDir(this.config) });
  }

  /**
   * Resolve the workspace-scoped data directory for the current request.
   * Returns `{workDir}/workspaces/{wsId}` when a workspace is active.
   */
  getWorkspaceScopedDir(wsId?: string | null): string {
    const id = wsId ?? this.getCurrentWorkspaceId();
    if (id) return this.getWorkspaceContext(id).getRoot();

    throw new Error("No workspace context — cannot resolve scoped directory.");
  }

  /**
   * Offer one routed notification to the task a route names: the tasks
   * contract's private `offer_event`, as `host`, walled to the workspace and the
   * route's author (the task's owner). The event carries its presentation only,
   * never the connector's data. Any notices the answer carries are delivered;
   * the answer holds to `offer_event`'s output schema (`BoundServer.call`), so
   * they keep the contract's bounds. One outside it throws `answer_invalid`.
   * With no tasks plugin bound the route is answered `tasks_unavailable`.
   */
  async offerTaskEvent(req: TaskEventOffer): Promise<TaskEventAnswer> {
    if (!this._tasks) {
      return {
        accepted: false,
        outcome: "denied",
        classification: "tasks_unavailable",
        reason: "this runtime runs no tasks plugin, so no task can take the notification",
      };
    }
    const { item } = req;
    const presentation = notificationPresentation(item.envelope);
    const structured = await this._tasks.call(
      "offer_event",
      {
        taskId: req.taskId,
        event: {
          id: item.envelope.eventId,
          source: item.source,
          name: item.envelope.name,
          level: notificationEffectiveLevel(item),
          title: presentation.title,
          ...(presentation.subject ? { subject: presentation.subject } : {}),
          ...(presentation.body ? { body: presentation.body } : {}),
          receivedAt: item.receivedAt,
        },
      },
      { workspaceId: req.wsId, ownerId: req.ownerId },
    );
    // biome-ignore lint/plugin/double-cast: `BoundServer.call` checked the answer against `offer_event`'s output schema, which this type states
    const answer = structured as unknown as OfferEventAnswer;
    const notices = answer.notices ?? [];
    if (notices.length > 0) await this.deliverContractNotices(TASKS_CONTRACT, req.wsId, notices);
    if (answer.accepted) return { accepted: true };
    const { outcome, classification, reason } = answer;
    return { accepted: false, outcome, classification, reason };
  }

  /**
   * An owner's saved tasks in a workspace, from the bound tasks server's public
   * `list` (as `host`, walled to the workspace and the owner), every page. Empty
   * with no tasks plugin bound. `eventScheduled` reads the list's optional
   * `scheduleType`, which an implementation may leave out.
   */
  async listOwnTasks(
    wsId: string,
    ownerId: string,
  ): Promise<Array<{ id: string; name: string; eventScheduled: boolean }>> {
    if (!this._tasks) return [];
    const out: Array<{ id: string; name: string; eventScheduled: boolean }> = [];
    let cursor: string | null = null;
    do {
      const page = await this._tasks.call(
        "list",
        { limit: 100, ...(cursor ? { cursor } : {}) },
        { workspaceId: wsId, ownerId },
      );
      const rows: unknown[] = Array.isArray(page.tasks) ? page.tasks : [];
      for (const task of rows.map(ownTaskOf)) if (task) out.push(task);
      cursor = typeof page.nextCursor === "string" ? page.nextCursor : null;
    } while (cursor);
    return out;
  }

  /** Get the loaded InstanceConfig (null when no instance.json exists). */
  getInstanceConfig(): InstanceConfig | null {
    return this._instanceConfig;
  }

  /**
   * The slots as *configured* — no request-scoped overlay.
   *
   * Distinct from `getModelSlots()` because that one is tinted by whoever is
   * asking. Anything writing back to process config has to start here: seeding
   * from the resolved view would promote one caller's workspace or profile
   * choice into the default everybody else gets.
   *
   * Public because `get_config` feeds the settings tab, which posts what it
   * was given back to `set_model_config` — so a tinted value there does not
   * just display wrong, it persists.
   */
  configuredModelSlots(pending?: { models?: Partial<Record<string, string | null>> }): ModelSlots {
    // `pending` asks what the slots WOULD be if that patch were applied, so a
    // caller validating a write does not have to re-derive the merge rules. It
    // is the same chain either way — one implementation, not two that drift.
    const models: Partial<Record<string, string>> = { ...this.config.models };
    for (const [slot, value] of Object.entries(pending?.models ?? {})) {
      // `null` clears, matching `updateConfig` and the override merge: the
      // slot falls back to the default.
      if (value === null) delete models[slot];
      else if (value !== undefined) models[slot] = value;
    }
    // A slot left unset gets the default model of the providers a run can use
    // (`getProviderConfigs`), so an install keyed for any one provider, or on an
    // agent that runs one provider's models, works without naming a model. Behind a
    // model gateway those are the providers it says it serves; until it has
    // answered, every provider counts as served and the slot is the fallback.
    const policy = this.config.modelPolicy?.allowed;
    const fallback = this.config.execution?.modelGateway
      ? this._gatewayProviders?.served()
        ? defaultModelFor(this.getProviderConfigs(), policy)
        : FALLBACK_DEFAULT_MODEL
      : defaultModelFor(this.getProviderConfigs(), policy);
    return {
      default: models.default ?? fallback,
      fast: models.fast ?? fallback,
    };
  }

  /**
   * The slots in effect for the current request: the configured slots, then
   * the workspace's overrides, then the person's own `default` choice.
   *
   * Every value is `provider:model`. Config and preferences are refused bare
   * where they are written; `workspace.json` is hand-edited and has no writer
   * to refuse at, so its overrides are checked here and a bare one fails the
   * turn naming the qualified form.
   */
  getModelSlots(): ModelSlots {
    const base = this.configuredModelSlots();
    // Merge workspace model overrides from request context (partial — only overrides specified slots)
    const wsModels = getRequestContext()?.workspaceModelOverride ?? null;
    const withWorkspace: ModelSlots = wsModels
      ? {
          default: wsModels.default
            ? requireQualifiedModelId(wsModels.default, "workspace.json models.default")
            : base.default,
          fast: wsModels.fast
            ? requireQualifiedModelId(wsModels.fast, "workspace.json models.fast")
            : base.fast,
        }
      : base;

    // The person's own choice wins over every configured default, and only
    // over the `default` slot — the auxiliary slots stay operator-owned.
    //
    // Re-checked on read, not trusted from disk: an admin narrowing the
    // allowlist must take effect for someone who saved a model that is no
    // longer permitted, and the alternative is rewriting every stored
    // preference at policy-change time. An ineligible choice falls through to
    // the configured default rather than failing the turn.
    const chosen = getRequestContext()?.identity?.preferences?.models?.default;
    if (!chosen) return withWorkspace;
    if (!this.isModelPermitted(chosen)) return withWorkspace;
    return { ...withWorkspace, default: chosen };
  }

  /**
   * Whether a model a *caller* named is permitted here.
   *
   * False only where a policy exists and excludes it. Absence of policy is not
   * denial: with no provider configured, `getProviderConfigs()` is empty, and
   * consulting it would refuse every model on a deployment whose agent reaches
   * models on its own, and turn a missing provider into "not permitted" where
   * the boot warning says how to configure one.
   *
   * Operator config is not a caller's choice and never passes through here —
   * a configured slot value is governed where it is written.
   */
  isModelPermitted(modelString: string): boolean {
    // Only a `provider:model` id is a model. An empty or bare string would
    // otherwise pass a provider-less deployment and, on the preference path,
    // pin every future conversation to a model that names no provider.
    if (!isQualifiedModelId(modelString)) return false;
    // Policy is checked before the provider guard and independently of it. The
    // guard below tolerates absent provider config, as above — but an
    // allowlist is an explicit operator statement, so when one exists it binds
    // whether or not providers are configured.
    if (!isModelInPolicy(modelString, this.config.modelPolicy?.allowed)) return false;
    // With no provider a run can use, the model is let through, so the turn
    // fails as the resolver fails it: naming how to configure one.
    const providers = this.getProviderConfigs();
    if (Object.keys(providers).length === 0 && !this._gatewayProviders) return true;
    return isModelAllowed(modelString, providers);
  }

  /** Which models this organization permits. Absent ⇒ permissive. */
  getModelPolicy(): string[] | undefined {
    return this.config.modelPolicy?.allowed;
  }

  /** Get the model ID for a named slot. */
  getModelSlot(slot: ModelSlot): string {
    return this.getModelSlots()[slot];
  }

  /** Get the default model ID (shorthand for models.default). */
  getDefaultModel(): string {
    return this.getModelSlot("default");
  }

  /**
   * The default runtime when it brings its own model, so no turn uses the
   * model slots: its name, the plan it bills, and whether its agent answers
   * now, asked within `PROBE_TIMEOUT_MS`. `undefined` for any other runtime.
   */
  async describeRuntimeWithOwnModel(): Promise<RunsOn | undefined> {
    const runtime = this.agentRuntimes.select(this.config.execution?.default);
    if (!runtime.capabilities.ownModel) return undefined;
    const base = { id: runtime.id, title: runtime.title ?? runtime.id };
    if (!runtime.probe) return { ...base, reachable: true };
    const probed = await probeWithin(runtime);
    if (!probed.answered) {
      return {
        ...base,
        reachable: false,
        ...(probed.error instanceof AgentRuntimeError ? { problem: probed.error.message } : {}),
      };
    }
    const described = probed.described;
    if (described.refusal) {
      return { ...base, reachable: false, problem: described.refusal.message };
    }
    return {
      ...base,
      reachable: true,
      ...(described.plan ? { plan: described.plan } : {}),
      ...(described.model ? { model: described.model } : {}),
      ...(runtime.capabilities.modelProvider ? { choosesModel: true } : {}),
    };
  }

  /**
   * What runs this installation's turns, each asked of its owner now: the
   * default runtime's agent over its probe, within `PROBE_TIMEOUT_MS`, and
   * whether the model gateway enforces a run's grant, from its latest answer
   * to `GET /providers`, and so who holds a budgeted run (`budgetHolder`). A
   * probe that fails or times out reads as not answering; it never fails the
   * call. Nothing here names a URL or a host.
   */
  async describeExecution(): Promise<AboutOutput> {
    const runtime = this.agentRuntimes.select(this.config.execution?.default);
    const agentRuntime: AboutAgentRuntime = { title: runtime.title ?? runtime.id };
    if (runtime.probe) agentRuntime.probe = aboutProbe(await probeWithin(runtime));
    const gateway = this._gatewayProviders;
    const modelGateway: AboutModelGateway = gateway
      ? { configured: true, enforcesGrants: gateway.enforcesGrants() }
      : { configured: false };
    const budgetedRuns = budgetHolder(
      this.holdsByGrant(runtime),
      Boolean(this.config.execution?.modelGateway),
    );
    return { agentRuntime, modelGateway, budgetedRuns };
  }

  /**
   * Compact a conversation's history at run start when it has outgrown its
   * budget — fold the oldest turns into a summary so the prefix re-anchors once
   * instead of windowing (and busting the cache) every turn. Gated by
   * `features.compaction` (on by default); it persists a `history.compacted`
   * event. Returns the compacted
   * `StoredMessage[]`, or `null` when nothing changed (compaction disabled or
   * below threshold) so the caller can skip re-rehydrating. Best-effort: the
   * helper swallows
   * failures and returns the full history, never throwing into the chat path.
   */
  private async maybeCompactHistory(
    store: ConversationEventStore,
    conversationId: string,
    history: StoredMessage[],
    budget: number,
  ): Promise<StoredMessage[] | null> {
    if (!this.config.features?.compaction) return null;
    // Cheap pure pre-check: skip the extra event read AND the summarizer call on
    // the common below-threshold turn. `planCompaction` is re-run inside
    // `compactConversationMessages` with the same inputs, so the decision agrees.
    if (!planCompaction(history, { budget }).shouldCompact) return null;
    const appendEvent = store.appendEvent.bind(store);
    // The slot resolves under the conversation workspace's `models.fast`
    // override, because this runs inside the turn's request context. A run that
    // fails (a model the runtime cannot reach, a pool at capacity) skips the
    // fold and leaves the full history, as the best-effort contract above says.
    const fastSlot = this.getModelSlot("fast");
    const model = this.auxCompletion(fastSlot, "compaction");
    // Operator (user-authored) turns, verbatim from the append-only event log —
    // NOT `history` (the compacted projection, which has already folded older
    // ones into the summary). Re-deriving from the immutable log on every
    // compaction is what makes operator corrections immune to summary-of-summary
    // decay across repeated compaction. Read only on a real compaction (gated
    // above), so no-op turns pay nothing.
    const retainedOperatorTurns = extractOperatorTurns(await store.readEvents(conversationId));
    const compacted = await compactConversationMessages(model, history, {
      budget,
      retainedOperatorTurns,
      // Bound the summary call to the summarizer's own context — the fold is
      // sized by the main model's (larger) window, so without this it overflows
      // a smaller `fast` model and compaction silently no-ops.
      summarizerContextTokens: getModelByString(fastSlot)?.limits.context,
      now: new Date().toISOString(),
      onEvent: (event) => appendEvent(conversationId, event),
      onError: (err) =>
        log.error("[runtime] history compaction failed", {
          error: err instanceof Error ? err.message : String(err),
        }),
      // The summarizer runs the `fast` slot outside the agentic loop, so it
      // emits no llm.response. Persist its usage as an aux.usage event so the
      // fold's cost isn't invisible to the usage aggregator.
      onUsage: (usage, llmMs, answeredBy, runtime) =>
        this.billCompactionUsage(
          store,
          conversationId,
          answeredBy ?? fastSlot,
          usage,
          llmMs,
          runtime,
        ),
    });
    // No-op contract: the helper returns the SAME array reference when nothing
    // was compacted (below threshold or best-effort failure). A future helper
    // that returns a copy would defeat this — the wiring integration test pins
    // that a below-threshold turn writes no history.compacted event.
    return compacted === history ? null : compacted;
  }

  /**
   * Bill a summarizer call to the conversation. It runs the `fast` slot outside
   * the agentic loop and emits no `llm.response`, so without this the fold's
   * cost is invisible to the usage aggregator — true of both the fold between
   * turns and the one inside a turn, hence one home for it.
   */
  private billCompactionUsage(
    store: ConversationEventStore,
    conversationId: string,
    model: string,
    usage: TokenUsage,
    llmMs: number,
    runtime?: string,
  ): void {
    recordAuxLlmCall(runtime, { source: "compaction", model, usage, llmMs });
    store.appendEvent(conversationId, {
      ts: new Date().toISOString(),
      type: "aux.usage",
      source: "compaction",
      model,
      usage,
      llmMs,
    });
  }

  /** The watch on which providers the model gateway serves, when there is a gateway. */
  getGatewayProviders(): GatewayProviders | null {
    return this._gatewayProviders;
  }

  /**
   * The providers this runtime can reach (e.g. `["anthropic", "openai"]`). With a
   * model gateway, the ones it serves, or every provider the runtime knows until
   * it has answered; without one, the configured providers.
   */
  getConfiguredProviders(): string[] {
    if (this._gatewayProviders) {
      return [...(this._gatewayProviders.served() ?? MODEL_PROVIDERS)];
    }
    return Object.keys(this.config.providers ?? {});
  }

  /**
   * The providers a run can use, with their model allowlists: the reachable
   * ones, or, on a default runtime whose agent runs one provider's models
   * itself (`RuntimeCapabilities.modelProvider`), that provider alone. They
   * decide the default model, which models are offered, and which a caller may
   * name. Behind a gateway no provider has an allowlist (the boot refuses
   * `providers.<id>.models`; `modelPolicy` narrows instead).
   */
  getProviderConfigs(): Record<string, { models?: string[] }> {
    const agentProvider = this.agentRuntimes?.select(this.config.execution?.default).capabilities
      .modelProvider;
    if (agentProvider) {
      return { [agentProvider]: providerModelAllowlists(this.config)[agentProvider] ?? {} };
    }
    if (this._gatewayProviders) {
      return Object.fromEntries(this.getConfiguredProviders().map((id) => [id, {}]));
    }
    return providerModelAllowlists(this.config);
  }

  /**
   * Max agentic iterations per request.
   *
   * The engine resolves the same way, so what this reports — to the agent via
   * system tools, to the API, and to the settings UI — is what a run actually
   * gets. A reader with its own fallback drifts from the executor silently:
   * everything downstream keeps working, it just describes a different system.
   */
  getMaxIterations(): number {
    return this.config.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  }

  /** Max input tokens per request. Same reader-is-the-executor rule as above. */
  getMaxInputTokens(): number {
    return this.config.maxInputTokens ?? DEFAULT_MAX_INPUT_TOKENS;
  }

  /**
   * Get max output tokens per LLM call.
   *
   * If a model is supplied, the value is resolved through the catalog so
   * the answer reflects what would actually be used for that model. Without
   * a model, the default-slot model is used (so the bare call returns the
   * cap that applies to a default chat turn).
   */
  getMaxOutputTokens(model?: string): number {
    return resolveMaxOutputTokens({
      configValue: this.config.maxOutputTokens,
      model: model ?? this.getDefaultModel(),
    });
  }

  /**
   * Update live runtime config (in-memory). Called by set_config tool
   * after disk write.
   *
   * Every field typed `| null` treats `null` as the explicit "clear my
   * override" sentinel, distinct from `undefined` ("leave it alone").
   * The distinction is load-bearing: this method gates on `!== undefined`,
   * so a clear expressed as `undefined` writes to disk but never reaches
   * the live process.
   *
   * They are independent — clearing one does not clear the others. After a
   * clear the resolver applies its own default; the resolver owns that
   * policy rather than restating it here (`resolveThinking` for the
   * thinking fields, `resolveMaxOutputTokens` and friends for the limits).
   */
  updateConfig(patch: {
    models?: Partial<Record<ModelSlot, string | null>>;
    maxIterations?: number | null;
    maxInputTokens?: number | null;
    maxOutputTokens?: number | null;
    maxToolResultSize?: number;
    thinking?: "off" | "adaptive" | "enabled" | null;
    thinkingEffort?: ThinkingEffort | null;
    thinkingBudgetTokens?: number | null;
    preferences?: Record<string, string>;
  }) {
    if (patch.models) {
      // Holds only what is assigned. Seeding this from a resolved view would
      // write the caller's effective `fast` model in while they were setting
      // `default`, and that value becomes everyone's — resolved slots are
      // tinted by the caller's own workspace and profile.
      this.config.models ??= {};
      for (const [slot, model] of Object.entries(patch.models)) {
        // `null` clears the slot. Deleting rather than storing it keeps a
        // cleared slot indistinguishable from one never set.
        if (model === null) delete this.config.models[slot as ModelSlot];
        else if (model !== undefined) this.config.models[slot as ModelSlot] = model;
      }
    }
    if (patch.maxToolResultSize !== undefined)
      this.config.maxToolResultSize = patch.maxToolResultSize;
    // Every field typed `| null` treats `null` as the explicit "clear my
    // override" sentinel, distinct from `undefined` ("leave it alone"). The
    // distinction is load-bearing: this method gates on `!== undefined`, so a
    // clear expressed as `undefined` writes to disk but never reaches the
    // live process. Clearing must land as absent rather than a stored `null`,
    // or the field reads back as an operator choice that was never made.
    this.config.maxIterations = applyClearable(this.config.maxIterations, patch.maxIterations);
    this.config.maxInputTokens = applyClearable(this.config.maxInputTokens, patch.maxInputTokens);
    this.config.maxOutputTokens = applyClearable(
      this.config.maxOutputTokens,
      patch.maxOutputTokens,
    );
    this.config.thinking = applyClearable(this.config.thinking, patch.thinking);
    this.config.thinkingEffort = applyClearable(this.config.thinkingEffort, patch.thinkingEffort);
    this.config.thinkingBudgetTokens = applyClearable(
      this.config.thinkingBudgetTokens,
      patch.thinkingBudgetTokens,
    );
  }

  /**
   * Raw boot-time context skills, INCLUDING any toggled Off. Audit/management
   * surfaces that must show disabled rules (e.g. `skills__list`) use this.
   * Anything that mirrors what the prompt actually contains must use
   * {@link activeContextSkills} instead — see its doc.
   */
  getContextSkills(): Skill[] {
    return this.contextSkills;
  }

  /**
   * BOOT-TIME context skills (org/core/builtin) with any toggled Off
   * (`status: "disabled"`) removed. Audit/management helper only.
   *
   * NOTE: the prompt composition path does not read this. Compose routes by
   * ROLE via `partitionSkillsByRole(loadConversationSkills(...))`, whose
   * `context` set spans EVERY tier (boot + workspace + user) and applies the
   * same active-status filter. This method is the boot-only subset — use it for
   * surfaces that only need the static vendored/org set, not for anything that
   * must mirror what the prompt actually contains (use the partitioned pool).
   * `reloadSkills()` refreshes `this.contextSkills` on every skills-tool
   * mutation, so the toggle is reflected here on the next turn.
   */
  activeContextSkills(): Skill[] {
    return this.contextSkills.filter(
      (s) => s.manifest.status === undefined || s.manifest.status === "active",
    );
  }

  /** Get loaded matchable skills (for skill_status tool). */
  getMatchableSkills(): Skill[] {
    return this.skillMatcher.getSkills();
  }

  /**
   * Per-conversation Layer 3 skill overlay.
   *
   * Returns the merged platform-tier + workspace-tier + user-tier set,
   * deduplicated by `manifest.name` with later scopes overriding earlier
   * ones (user > workspace > platform).
   *
   * All three tiers are evaluated fresh per call so authoring a skill
   * takes effect mid-session without a process restart:
   *
   *   - bundled (core + builtin from the source tree) — from the boot-
   *     time `contextSkills` cache, since those files are immutable.
   *   - platform (`{workDir}/skills/`) — fresh disk read, so writes via
   *     `skills__create` / `skills__update` surface immediately.
   *   - workspace (`{workDir}/workspaces/{wsId}/skills/`) — fresh; none when `wsId` is null.
   *   - user (`{workDir}/users/{userId}/skills/`) — fresh, less the skills
   *     the person turned off in `wsId` (ADR-0072). They are dropped BEFORE
   *     the merge, so a same-named workspace or org skill wins that workspace
   *     (ADR-0019), and every run path (chat, tasks, the catalog, the
   *     trigger matcher, bound delivery) sees the same pool.
   *     `keepOffHere` keeps them, for the listing that reports `onHere`.
   *
   * The cached `contextSkills` set is filtered to entries whose
   * `sourcePath` is OUTSIDE the live platform dir, so a removed file
   * doesn't ghost in the listing as a stale boot-time cache hit.
   *
   * Each returned skill has `manifest.scope` populated.
   */
  loadConversationSkills(
    wsId: string | null,
    userId: string | null,
    options: { keepOffHere?: boolean } = {},
  ): Skill[] {
    const workDir = this.getWorkDir();
    const orgDirPrefix = `${join(workDir, "skills")}/`;

    const orgPool: Skill[] = [];
    // Connectord skills (core + builtin) — sourcePath sits outside the
    // live platform dir, so include from the cache. Skills loaded at
    // boot from the live dir are dropped here in favour of the fresh
    // read below; otherwise a deleted/moved platform skill would
    // re-appear from cache.
    for (const s of this.contextSkills) {
      if (!s.sourcePath?.startsWith(orgDirPrefix)) {
        orgPool.push(stampDerivedScope(workDir, s));
      }
    }
    for (const s of this.skillMatcher.getSkills()) {
      if (!s.sourcePath?.startsWith(orgDirPrefix)) {
        orgPool.push(stampDerivedScope(workDir, s));
      }
    }
    // Live org-tier dir, fresh every call.
    orgPool.push(...loadScopedSkills(join(workDir, "skills"), "org"));

    // No workspace in the request (the org and profile settings pages): there
    // is no workspace tier to merge, so org and user skills list as themselves.
    // A plugin's unbound managed skills join their owner's pool ahead of the
    // owner's authored skills, read-only and named `plugin:<address>:<skill>`.
    const workspacePool = wsId
      ? [
          ...loadManagedPoolSkills(
            managedSkillRoots(workDir, { kind: "workspace", wsId }).pluginSkills,
          ),
          ...loadScopedSkills(this.getWorkspaceContext(wsId).getDataPath("skills"), "workspace"),
        ]
      : [];

    const userPool = userId
      ? [
          ...this.userManagedSkills(workDir, userId, wsId, options),
          ...loadUserTierSkills(workDir, userId, options.keepOffHere ? null : wsId),
        ]
      : [];

    return mergeScopedSkills(orgPool, workspacePool, userPool);
  }

  /**
   * A person's plugins' unbound managed skills: in `wsId`, those of the plugins
   * they turned on there (ADR-0069), less the skills they turned off there. With
   * no workspace, all of them.
   */
  private userManagedSkills(
    workDir: string,
    userId: string,
    wsId: string | null,
    options: { keepOffHere?: boolean },
  ): Skill[] {
    const skills = loadManagedPoolSkills(
      managedSkillRoots(workDir, { kind: "person", userId }).pluginSkills,
    );
    if (!wsId || skills.length === 0) return skills;
    const pluginsOn = this.personalPluginsOn(workDir, userId, wsId);
    const off = options.keepOffHere ? new Set<string>() : skillsOffIn(workDir, userId, wsId);
    return skills.filter((s) => {
      const plugin = managedSkillPlugin(s.manifest.provenance?.source);
      return plugin !== null && pluginsOn.has(plugin) && !off.has(s.manifest.name);
    });
  }

  /**
   * The person's plugins that are on in `wsId`. None when their grants or
   * records cannot be read, as for a bound skill
   * ({@link personalConnectorSkillCandidates}), and the run goes on.
   */
  private personalPluginsOn(workDir: string, userId: string, wsId: string): Set<string> {
    try {
      const { connectors, plugins } = new IdentityConnectorStore({ workDir }).readNow(userId);
      const grants = this.getPermissionStore().grantsNow(userId);
      return personalPluginsOnIn({ connectors, records: plugins, grants }, wsId);
    } catch (err) {
      log.warn(
        `[runtime] personal plugin skills: skipping for "${userId}" in "${wsId}" — ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return new Set();
    }
  }

  /**
   * Connector-skill overlay candidates for a turn — curated connector
   * guidance materialized into the FOCUSED workspace's `connector-skills/`
   * store (a sibling of `skills/`), and the bound skills of `userId`'s own
   * plugins for the connections they granted this workspace
   * ({@link personalConnectorSkillCandidates}). Returned as the engine's
   * lightweight candidate shape and handed to `engine.run` via
   * `RunConfig.connectorSkillCandidates`, where the surface-once hook
   * matches them by tool-affinity. They are deliberately NOT merged into
   * `loadConversationSkills` — that pool composes into the system prompt /
   * Layer-3, and connector overlays must only ever ride the conversation
   * history. Empty when nothing was materialized (feature off, or no overlay
   * curated for the connectors).
   *
   * The one reader of both stores: a run's candidates, its skill catalog,
   * `nb__use_skill` and the mute's validation set all take this union, so a
   * name one of them accepts is a name the others know.
   */
  async loadConnectorSkillCandidates(
    wsId: string,
    userId: string | null,
  ): Promise<ConnectorSkillCandidate[]> {
    const dir = this.getWorkspaceContext(wsId).getDataPath(CONNECTOR_SKILLS_SUBDIR);
    const workspace = readConnectorSkillCandidates(dir);
    if (!userId) return workspace;
    return [...workspace, ...(await this.personalConnectorSkillCandidates(userId, wsId))];
  }

  /**
   * The bound skills of a person's own plugins, for that person's run in
   * `wsId`. A bound skill goes where its connection's tools go: a personal
   * connection's tools reach only its owner's runs, only in a workspace the
   * owner granted it to, and under the `my_` marker
   * ({@link listToolsForWorkspace}). So this reads the owner's store alone,
   * keeps the skills of the connections granted to `wsId` (the grant read
   * `_listGrantedPersonalConnectorTools` makes), and names and binds each
   * under the marked source, which a workspace connection of the same server
   * name never carries. No other member's store is read, and an ungranted workspace gets
   * none, so the workspace wall holds for the skill as it does for the tools.
   */
  private async personalConnectorSkillCandidates(
    userId: string,
    wsId: string,
  ): Promise<ConnectorSkillCandidate[]> {
    // Contained like the tool listing's grant read: a person whose grants
    // cannot be read gets no personal tools, so no guidance for them, and the
    // run goes on.
    let granted: string[];
    try {
      granted = await this.getPermissionStore().connectorsGrantedTo(userId, wsId);
    } catch (err) {
      log.debug(
        "mcp",
        `[runtime] personal-connector skills: skipping for "${userId}" in "${wsId}" — ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return [];
    }
    if (granted.length === 0) return [];
    const { connectorSkills } = managedSkillRoots(this.getWorkDir(), { kind: "person", userId });
    return readPersonalConnectorSkillCandidates(
      connectorSkills,
      granted,
      personalConnectorWireName,
    );
  }

  /**
   * Names of skills already DELIVERED into this conversation — connector
   * overlays surfaced by the engine (`connectorSkills` on the tool result that
   * carries them, or the synthetic-message marker) and catalog
   * skills loaded via `nb__use_skill` (marker stamped on the activating tool
   * result). MUST be called on the UN-rehydrated history (`compactedHistory ??
   * history`): `rehydrateUserResources` strips message `metadata`, so the
   * markers are gone from the rehydrated `messages` the engine receives.
   * Passed to the engine as `alreadyInjectedConnectorSkills` so a delivered
   * skill — whichever channel delivered it — is never delivered again by the
   * surface-once path.
   *
   * Compaction interaction (intended): reading from `compactedHistory ?? history`
   * means that once compaction folds a marker-bearing message into a summary,
   * the skill is no longer "already delivered" and can be delivered once more —
   * re-establishing the guidance after the verbatim block was summarized away.
   * The cost is bounded (one re-delivery per compaction).
   */
  private collectInjectedConnectorSkills(messages: StoredMessage[]): string[] {
    const names = new Set<string>();
    for (const m of messages) {
      const meta = m.metadata;
      const delivered =
        meta?.synthetic === CONNECTOR_SKILL_SYNTHETIC ||
        meta?.synthetic === SKILL_ACTIVATED_SYNTHETIC;
      if (delivered && typeof meta?.skill === "string") {
        names.add(meta.skill);
      }
      for (const skill of meta?.connectorSkills ?? []) names.add(skill);
    }
    return [...names];
  }

  /**
   * Every skill the given workspace's conversations can activate on demand —
   * the union the skill catalog is projected from: the conversation tiers'
   * `dynamic` skills, the workspace's `dynamic` connector skills, its curated
   * connector overlays, and `userId`'s own for the personal connections they
   * granted here. Backs the `nb__use_skill` tool's name validation and body
   * lookup, resolving through the same workspace-walled loaders the request
   * path composes with — a skill in another workspace, or of another member,
   * can neither appear nor be activated here.
   */
  async listActivatableSkills(wsId: string, userId: string | null): Promise<ActivatableSkill[]> {
    const fsCapability = partitionSkillsByRole(
      this.loadConversationSkills(wsId, userId),
    ).capability;
    const connectorCapability = partitionSkillsByRole(
      await this.loadConnectorSkills(wsId),
    ).capability;
    return collectActivatableSkills({
      fsCapability,
      connectorCapability,
      connectorCandidates: await this.loadConnectorSkillCandidates(wsId, userId),
    });
  }

  /**
   * Every skill name a conversation in this workspace can mute.
   *
   * Deliberately the SAME union composition filters: the filesystem tiers, both
   * halves of the connector pool, and the connector overlays. Building the two
   * from one place is the point — validating against a wider set than the
   * filter covers accepts a name, reports "stops composing", and composes it
   * anyway; validating against a narrower one makes the commonest case (an
   * always-on connector skill, the kind a vendor ships six of) unmutable.
   */
  async suppressibleSkillNames(wsId: string, userId: string | null): Promise<Set<string>> {
    const connector = await this.discoverConnectorSkillsByRole(wsId);
    return new Set<string>([
      ...this.loadConversationSkills(wsId, userId).map((sk) => sk.manifest.name),
      ...connector.context.map((sk) => sk.manifest.name),
      ...connector.capability.map((sk) => sk.manifest.name),
      ...(await this.loadConnectorSkillCandidates(wsId, userId)).map((c) => c.name),
    ]);
  }

  /**
   * Names muted in a conversation, or an empty set when there is none in scope.
   * Reads the conversation's own event log from the caller's partition of
   * `workspaceId`, so any surface that reports composition can agree with what
   * composition actually did. A conversation outside that partition has no
   * mutes here.
   */
  async suppressedSkillNamesFor(
    workspaceId: string,
    ownerId: string,
    convId: string | undefined,
  ): Promise<Set<string>> {
    if (!convId) return new Set();
    const store = await this.resolveConversationStore(workspaceId, convId, ownerId);
    if (!store) return new Set();
    return collectSuppressedSkillNames(await store.readEvents(convId));
  }

  /**
   * Materialized connector overlays in a workspace, with provenance — backs
   * `manage_connectors list_bound_skills`. Distinct from
   * {@link loadConnectorSkillCandidates} (the engine's lightweight pool): this
   * carries the bound server + source ref for an operator-facing listing.
   */
  listConnectorOverlays(wsId: string): ConnectorOverlayInfo[] {
    const dir = this.getWorkspaceContext(wsId).getDataPath(CONNECTOR_SKILLS_SUBDIR);
    return listConnectorOverlays(dir);
  }

  /**
   * Every skill the workspace's connected servers publish, from the same pool
   * prompt composition draws on ({@link loadConnectorSkills}), so the listing is
   * what the runtime loads: a server whose curated overlay supersedes its
   * published skills contributes none here, and its overlay is listed by
   * {@link listConnectorOverlays}. Reads the servers' listings only; no body is
   * fetched. Backs `manage_connectors list_bound_skills`.
   */
  async listPublishedSkills(wsId: string): Promise<PublishedSkillInfo[]> {
    await this.ensureWorkspaceRegistry(wsId);
    return (await this.loadConnectorSkills(wsId)).flatMap((skill) => {
      const info = publishedSkillInfo(skill);
      return info ? [info] : [];
    });
  }

  /**
   * The body of one skill a connector contributes to this workspace, as the
   * model receives it: a curated overlay's materialized file, or a published
   * skill's `SKILL.md` fetched, verified, and budget-capped by the same loader
   * composition uses. `null` when the workspace has no such skill. Backs
   * `manage_connectors read_bound_skill`.
   */
  async readConnectorSkill(
    wsId: string,
    serverName: string,
    name: string,
  ): Promise<({ kind: "overlay" | "published" } & SkillBodyLoad) | null> {
    const overlay = this.listConnectorOverlays(wsId).find(
      (o) => o.server === serverName && o.name === name,
    );
    if (overlay) {
      const skill = parseSkillFile(overlay.path, { cap: false });
      return skill ? { kind: "overlay", ok: true, body: skill.body } : null;
    }
    await this.ensureWorkspaceRegistry(wsId);
    const published = (await this.loadConnectorSkills(wsId)).find((skill) => {
      const id = parseConnectorSkillName(skill.manifest.name);
      return id?.connector === serverName && id.name === name;
    });
    if (!published) return null;
    const loaded = published.loadBody
      ? await published.loadBody()
      : { ok: true as const, body: published.body };
    return { kind: "published", ...loaded };
  }

  /**
   * Discover the FOCUSED workspace's server-published skills and route them by
   * the strategy each DECLARES — the discovery half of the request's composition,
   * split out because it is the half that has no dependency on the active
   * toolset.
   *
   * That split is what makes a server-published skill reachable by the phrase
   * matcher, which runs before the run's tools are chosen. Discovery needs only the
   * workspace registry, so it runs ahead of the matcher, and the rest of the
   * turn reuses the same partition instead of re-walking the registry.
   *
   * `context` (`always` skills) composes into the always-on channel; `capability`
   * (`dynamic` skills) is both the matchable pool and the bound-skill pool.
   */
  private async discoverConnectorSkillsByRole(
    wsId: string,
  ): Promise<{ context: Skill[]; capability: Skill[] }> {
    return partitionSkillsByRole(await this.loadConnectorSkills(wsId));
  }

  /**
   * The skills the CURRENT request composes every turn, plus the skills bound
   * to tools, for `nb__status scope:skills`.
   *
   * Reads through the same loaders and partition `chat` composes with, so the
   * status surface reflects the workspace- and user-tier skills actually in
   * scope, not the boot-time cache. Identity and the focused workspace come
   * from the active request context. A bound skill is not in the prompt: it
   * reaches the model before the first call to a tool it names (ADR-0053).
   */
  async describeRequestSkills(
    wsId: string,
  ): Promise<{ context: readonly Skill[]; bound: readonly Skill[] }> {
    const identity = getRequestContext()?.identity ?? undefined;
    const ownerId = this.resolveRequestUserId(identity);
    const userId = identity?.id ?? ownerId;
    await this.ensureWorkspaceRegistry(wsId);
    // The conversation's mutes apply here too. This reporter exists to stop the
    // status surface and the prompt diverging, and a muted skill still listed
    // is that divergence: an operator asking "did my mute take?" is told it
    // did not.
    const suppressed = await this.suppressedSkillNamesFor(
      wsId,
      ownerId,
      getRequestContext()?.conversationId,
    );
    const { context, capability } = partitionSkillsByRole(
      withoutSuppressed(this.loadConversationSkills(wsId, userId), suppressed),
    );
    const connector = await this.discoverConnectorSkillsByRole(wsId);
    // Always-on connector skills compose every turn, so their bodies (which the
    // always-on cost reads) are needed anyway and come from the digest cache.
    const loadedConnectorContext = await hydrateSkills(
      withoutSuppressed(connector.context, suppressed),
    );
    // Bound skills are returned unfetched: the overview lists names only, and
    // the detail view fetches the one body it prints.
    const bound = withoutSuppressed([...capability, ...connector.capability], suppressed).filter(
      (s) => s.manifest.status === "active" && (s.manifest.toolAffinity?.length ?? 0) > 0,
    );
    return { context: [...context, ...loadedConnectorContext], bound };
  }

  /** Get the path to the nimblebrain.json config file (Helm-managed seed). */
  getConfigPath(): string | undefined {
    return this.config.configPath;
  }

  /**
   * Get the path to nimblebrain.overrides.json — the user-managed override
   * file written by `set_model_config` and preserved across deploys.
   * Defaults to a sibling of `configPath`; absent only when no `configPath`
   * is set (in-memory tests, embedded usage).
   */
  getConfigOverridePath(): string | undefined {
    return this.config.configOverridePath;
  }

  /**
   * Exactly what the operator set — every field absent when it is not in the
   * config file. Never a resolved value.
   *
   * The distinction is the whole point. A settings surface reads this, shows
   * it, and writes it back; if a derived default appeared here, a no-op Save
   * would persist it as a deliberate override and opt the deployment out of
   * every future change to that default. The effective values a caller needs
   * for display come from the readers (`configuredModelSlots`,
   * `getMaxIterations`, …) and are published separately.
   *
   * Anything editable belongs here and must stay absent-when-unset. Anything
   * resolved belongs with the readers.
   */
  getOperatorConfig(): {
    models?: Partial<ModelSlots>;
    maxIterations?: number;
    maxInputTokens?: number;
    maxOutputTokens?: number;
    thinking?: "off" | "adaptive" | "enabled";
    thinkingEffort?: ThinkingEffort;
    thinkingBudgetTokens?: number;
  } {
    const slots = this.config.models;
    const models: Partial<ModelSlots> = {};
    if (slots?.default !== undefined) models.default = slots.default;
    if (slots?.fast !== undefined) models.fast = slots.fast;

    return {
      ...(Object.keys(models).length > 0 ? { models } : {}),
      ...(this.config.maxIterations !== undefined
        ? { maxIterations: this.config.maxIterations }
        : {}),
      ...(this.config.maxInputTokens !== undefined
        ? { maxInputTokens: this.config.maxInputTokens }
        : {}),
      ...(this.config.maxOutputTokens !== undefined
        ? { maxOutputTokens: this.config.maxOutputTokens }
        : {}),
      ...(this.config.thinking !== undefined ? { thinking: this.config.thinking } : {}),
      ...(this.config.thinkingEffort !== undefined
        ? { thinkingEffort: this.config.thinkingEffort }
        : {}),
      ...(this.config.thinkingBudgetTokens !== undefined
        ? { thinkingBudgetTokens: this.config.thinkingBudgetTokens }
        : {}),
    };
  }

  /** Get the structured log directory path. */
  getLogDir(): string {
    return this.config.logging?.dir ?? join(resolveWorkDir(this.config), "logs");
  }

  /**
   * The poll pacing, resolved from `notifications.poll` with the documented
   * defaults and clamps applied. Read once, when the notifications source
   * builds the poller — the cadence is a boot-time decision, and a loop that
   * re-read it per tick would let a config reload change a running source's
   * backoff mid-streak.
   */
  getNotificationsPollConfig(): ResolvedPollConfig {
    return resolvePollConfig(this.config.notifications?.poll);
  }

  /** The `runs` block, resolved with its defaults and clamps. */
  getRunsConfig(): ResolvedRunsConfig {
    return resolveRunsConfig(this.config.runs);
  }

  /**
   * The pool every unattended run is admitted through (`executeTask`). Sized by
   * `runs.maxConcurrentRuns` / `maxQueuedRuns`. Exposed so a caller that takes
   * a slot before the run starts (the run worker, with each claim) can hold it
   * and hand it to `executeTask` (`TaskRequest.admission`). Created on first
   * use, so a prototype-built test double gets one too.
   */
  getRunAdmission(): RunAdmission {
    if (!this._runAdmission) {
      const { maxConcurrentRuns, maxQueuedRuns } = resolveRunsConfig(this.config?.runs);
      this._runAdmission = createRunAdmission({ maxConcurrentRuns, maxQueuedRuns });
    }
    return this._runAdmission;
  }

  /**
   * The live balances of every spend account a run in flight names
   * (`src/runtime/spend.ts`). Created on first use, so a prototype-built test
   * double gets one too.
   */
  getSpendBalances(): SpendBalances {
    this._spendBalances ??= createSpendBalances();
    return this._spendBalances;
  }

  /**
   * The work queue (ADR-0076): the run worker enqueues the tasks contract's
   * due occurrences here, claims them, and executes them through the door. Opened at
   * boot (`openWorkQueue`) and closed at shutdown, after the sources that use
   * it have stopped. Created on first use, so a prototype-built test double
   * gets one too.
   */
  getWorkQueue(): WorkQueue {
    this._workQueue ??= openWorkQueue(this.getWorkDir());
    return this._workQueue;
  }

  /**
   * The run consents (`src/providers/consent/`, `<workDir>/consent`): the kernel's own record
   * of who set up each piece of unattended work and the tools its runs may call. Closed at
   * shutdown with the work queue. Created on first use.
   */
  getRunConsents(): RunConsents {
    this._runConsents ??= openRunConsents(this.getWorkDir());
    return this._runConsents;
  }

  /** The ledger over {@link getRunConsents}: the bound servers write through it, the run worker reads. */
  getConsentLedger(): RunConsentLedger {
    this._consentLedger ??= createRunConsentLedger(this.getRunConsents());
    return this._consentLedger;
  }

  /** Get the resolved work directory path. */
  getWorkDir(): string {
    return resolveWorkDir(this.config);
  }

  /**
   * Whether the runtime admits plain `http` to loopback names
   * (`localhost`, `127.0.0.1`, `::1`) for connector URLs and OAuth flows:
   * `config.allowInsecureRemotes`, or the local-install gate
   * ({@link getHostLoopback}). Read by `/v1/workspaces/:wsId/mcp-auth/initiate`
   * when constructing the workspace OAuth provider so the SSRF allowlist
   * matches the boot-time provider's behavior.
   */
  getAllowInsecureRemotes(): boolean {
    return this.config.allowInsecureRemotes === true || this._hostLoopback !== null;
  }

  /**
   * The host alias loopback URLs are dialed through, or null when this is not
   * a local install (ADR-0065: `NB_HOST_LOOPBACK` set and the `dev` adapter in
   * use). `manage_connectors` admits a `direct-url` install only when it is set.
   */
  getHostLoopback(): string | null {
    return this._hostLoopback;
  }

  /** Get the file context configuration with defaults applied. */
  getFilesConfig(): FileConfig {
    return { ...DEFAULT_FILE_CONFIG, ...this.config.files };
  }

  /**
   * List `access.userId`'s conversations in one workspace. Reads only that
   * owner's partition of `workspaceId`: conversations are workspace-owned, so
   * there is no cross-workspace listing to fall back to. With chat off there
   * are none.
   */
  async listConversations(
    workspaceId: string,
    options: ListOptions | undefined,
    access: ConversationAccessContext,
  ): Promise<ConversationListResult> {
    if (!this._conversations) return { conversations: [], nextCursor: null, totalCount: 0 };
    return this.workspaceConversationStore(workspaceId, access.userId).list(options);
  }

  /**
   * Read a `ui://` resource from an app (workspace-scoped).
   *
   * Resolves an app — platform built-ins (in-process MCP) and user-installed
   * connectors (subprocess/remote MCP) — strictly through the workspace registry.
   * The lifecycle store tracks user-installed connectors only; platform sources
   * never appear there, so registry membership is the single authoritative
   * "is this app available to this workspace?" check.
   */
  async readAppResource(
    appName: string,
    resourcePath: string,
    wsId: string,
  ): Promise<ResourceData | null> {
    const registry = this.getRegistryForWorkspace(wsId);
    const source = registry.getSources().find((s) => s.name === appName);
    return this.readResourceFromSource(source, appName, resourcePath);
  }

  /**
   * Read a `ui://` resource from a kernel **identity** source (conversations,
   * …). Identity apps live outside any workspace, so the source is resolved
   * from the identity-source set — never a workspace registry. The caller
   * (the resource route) has already authenticated the session; reads here
   * are not workspace-gated. Returns `null` for an unknown/non-identity app.
   */
  async readIdentityAppResource(
    appName: string,
    resourcePath: string,
  ): Promise<ResourceData | null> {
    return this.readResourceFromSource(this.getIdentitySource(appName), appName, resourcePath);
  }

  /**
   * Read a `ui://` resource from a personal connector the caller already
   * resolved through the identity door (`resolveGrantedPersonalConnector`). The
   * read goes over that connection, with its owner's credentials; `serverName`
   * is the connector's own (de-marked) name, for the `ui://<server>/<path>`
   * fallback.
   */
  async readPersonalAppResource(
    source: ToolSource,
    serverName: string,
    resourcePath: string,
  ): Promise<ResourceData | null> {
    return this.readResourceFromSource(source, serverName, resourcePath);
  }

  /**
   * Shared `ui://` read against an already-resolved MCP source — the
   * workspace and identity hosts differ only in how they resolve the source.
   * Tries the exact `ui://<path>` first, then the source-namespaced
   * `ui://<app>/<path>`.
   */
  private async readResourceFromSource(
    source: ToolSource | undefined,
    appName: string,
    resourcePath: string,
  ): Promise<ResourceData | null> {
    if (!(source instanceof McpSource)) return null;

    // This is the app-surface (resource-proxy) read path — its only callers are
    // readAppResource / readIdentityAppResource serving a `ui://` resource for a
    // mounted app. A failure here is anomalous, so opt into logging; discovery
    // probes that read directly from a source stay silent. `reconnect` lets a
    // torn-down client re-establish on demand so a foreground app's `ui://` read
    // heals the dead window instead of returning a persistent null.
    const opts = { logFailures: true, reconnect: true } as const;

    if (resourcePath.includes("://")) {
      return source.readResource(resourcePath, opts);
    }

    const exactUri = `ui://${resourcePath}`;
    const namespacedUri = `ui://${appName}/${resourcePath}`;

    const result = await source.readResource(exactUri, opts);
    if (result !== null) return result;
    if (exactUri !== namespacedUri) return source.readResource(namespacedUri, opts);
    return null;
  }

  async shutdown(): Promise<void> {
    // First: no job starts a run from here on, and a run in flight (a purge, a
    // reconcile) finishes while the sources and plugins it uses still run.
    this._unsubscribeCatalogChanged?.();
    this._unsubscribeCatalogChanged = null;
    await this._scheduler?.stop(SCHEDULER_STOP_GRACE_MS);
    await this._uiReconcileInFlight;
    await Promise.all(this._requiredPasses.values());
    await this.telemetryManager.shutdown();
    // Detach the tool-set watches first: each holds a source, and through its
    // listener the reconcile deps that close over this runtime. The lifecycle
    // dedupe set holds no source, but it is per-process, so a second runtime in
    // this process would otherwise inherit this one's suppressions.
    stopAllToolSurfaceWatches();
    resetReadyNotifications();
    resetLifecycleBindings();
    // Abort every in-flight detached turn BEFORE removing the sources they
    // depend on. A detached turn's lifecycle is decoupled from any HTTP
    // request (it runs to completion server-side), so without this a turn
    // mid-`doStream()` keeps issuing tool calls into workspace sources that
    // the loop below is concurrently tearing down — late calls hit removed
    // sources. RunBus.reset() aborts each run's signal (the engine stops
    // cooperatively) and clears the run map. Order matters: stop the
    // producers first, then dismantle their dependencies.
    this.runBus.reset();
    // The conversations plugin receives a turn's writes after the engine emits
    // them; settle them before its server stops.
    await this._conversations?.flush();
    // Stop unattended runs and let them report their end (error `internal`,
    // transient: a shutdown is not a cancel) while the tasks server still runs.
    await this._runWorker?.stop();
    // Stop all sources across all workspace registries. A shared source (the
    // system source, the platform apps) is not stopped by a registry; the
    // runtime created them, so it stops them here, each once.
    for (const [_wsId, reg] of this._workspaceRegistries) {
      reg.supersedeStarts();
      for (const name of reg.sourceNames()) {
        await reg.removeSource(name);
      }
    }
    // Every platform source (each bound plugin server among them) and the system
    // source, workspace-scoped and identity alike, stopped once each. Identity
    // sources (tasks, files, conversations) sit in no workspace registry at all.
    for (const source of [...this._platformSources, this._systemSource]) {
      await source?.stop();
    }
    // Nothing drains the run queue once the sources are gone, so a run still
    // waiting for a slot is refused rather than left waiting forever.
    this._runAdmission?.stop();
    // Every item still in the queue stays on disk for the next process.
    await this._workQueue?.close();
    this._workQueue = undefined;
    await this._runConsents?.close();
    this._runConsents = undefined;
    this._consentLedger = undefined;
    // Release the ledger last: a turn aborted just above can still be inside a
    // `doStream()` that has already spent, and that call is recordable until it
    // returns. Ownership-checked, so a sibling runtime that installed its own
    // keeps it — see `clearUsageLedger`.
    if (this.usageLedger) clearUsageLedger(this.usageLedger);
  }
}

/**
 * The workspace a request runs in. Every door names one: the HTTP doors from
 * the URL (ADR-0037), the scheduler from the task's own workspace, an
 * in-process caller explicitly. A request naming none is a caller bug, under
 * every identity provider; the runtime never chooses a workspace for it.
 */
function requireRequestWorkspace(workspaceId: string | undefined): string {
  if (workspaceId === undefined) {
    throw new Error("[runtime] request names no workspace; pass workspaceId");
  }
  return workspaceId;
}

// --- Factory helpers (keep Runtime.start() readable) ---

/**
 * The `_bootReady` barrier. Its promise is marked handled up front: a boot that
 * fails with no run waiting must not surface as an unhandled rejection, while a
 * run that is waiting still receives the error.
 */
function bootBarrier(): PromiseWithResolvers<void> {
  const barrier = Promise.withResolvers<void>();
  barrier.promise.catch(() => {});
  return barrier;
}

/**
 * Best-effort placement extraction for any ToolSource. `McpSource`
 * exposes `getPlacements()` (returning declarations from
 * `defineInProcessApp`); sources that don't declare any — including
 * external connectors, whose placements come from their manifest, not the
 * source — return `[]`.
 */
function readSourcePlacements(src: ToolSource): PlacementDeclaration[] {
  const fn = (src as { getPlacements?: () => unknown }).getPlacements;
  if (typeof fn !== "function") return [];
  const out = fn.call(src);
  return Array.isArray(out) ? (out as PlacementDeclaration[]) : [];
}

/**
 * Register placements declared by platform sources. The helper isolates the
 * duck-type — `getPlacements()` is on `McpSource` (carrying the declarations
 * from `defineInProcessApp`) but isn't on the `ToolSource` interface itself.
 */
function registerPlatformPlacements(
  placementRegistry: PlacementRegistry,
  platformSources: ToolSource[],
): void {
  for (const src of platformSources) {
    const placements = readSourcePlacements(src);
    if (placements.length > 0) {
      placementRegistry.register(src.name, placements);
    }
  }
}

export interface CatalogRefreshDeps {
  listings: CatalogListings;
  reconcile: () => Promise<void>;
  reconcileIfRunning: () => Promise<void>;
  /** Epoch ms when an unresolved placement read should next retry, or null when clean. */
  retryAt: () => number | null;
  now?: () => number;
}

/**
 * Warm every catalog's listing in the background and, when any catalog is
 * unpinned, schedule `catalogs.refresh` on the runtime scheduler. Returns the
 * job handle so out-of-band reconciles can wake the job for unresolved reads.
 */
export function scheduleCatalogRefresh(
  scheduler: Scheduler,
  deps: CatalogRefreshDeps,
): JobHandle | null {
  const unpinned = deps.listings.catalogs().filter((c) => c.sha256 === undefined);
  if (unpinned.length === 0) {
    void deps.listings.snapshots();
    return null;
  }
  const now = deps.now ?? Date.now;
  return scheduler.register({
    name: "catalogs.refresh",
    atBoot: true,
    every: Math.max(...unpinned.map((c) => c.refreshMs)),
    jitter: 0,
    deadlineMs: 60_000,
    run: async () => {
      const nextAt = await deps.listings.refreshDue();
      await deps.reconcileIfRunning();
      const pendingRetryAt = deps.retryAt();
      if (pendingRetryAt !== null && now() >= pendingRetryAt) {
        await deps.reconcile();
      }
      const nextRetryAt = deps.retryAt();
      const earliest =
        nextAt === undefined
          ? (nextRetryAt ?? undefined)
          : nextRetryAt === null
            ? nextAt
            : Math.min(nextAt, nextRetryAt);
      return earliest === undefined ? undefined : { nextAt: earliest };
    },
  });
}

interface CatalogUiReconcileRow {
  wsId: string;
  serverName: string;
  connector: ConnectorRef;
  instance: ConnectorInstance;
}

/**
 * Apply refreshed catalog UI values to still-live instances in three passes:
 * unregister changed holders first so same-pass route transfers/swaps succeed,
 * register changed instances next (preserving unchanged holders), and finally
 * re-register live instances in workspaces that released a route when a
 * desired route is now free (so a route swap split across a transient failure
 * and its scheduled retry converges). Returns the workspace ids whose
 * sanitized placements actually changed.
 */
export function applyCatalogUiChanges(
  prevRows: readonly CatalogUiReconcileRow[],
  nextRows: readonly CatalogUiReconcileRow[],
  lifecycle: ConnectorLifecycleManager,
  placementRegistry: PlacementRegistry,
): Set<string> {
  const changed = updateLiveInstanceUis(prevRows, nextRows, lifecycle);
  const affected = new Set<string>();
  const releasedByWs = new Map<string, Set<string>>();
  for (const row of changed) {
    placementRegistry.unregister(row.serverName, row.wsId);
    affected.add(row.wsId);
    if (row.releasedRoutes.length > 0) {
      let released = releasedByWs.get(row.wsId);
      if (!released) {
        released = new Set<string>();
        releasedByWs.set(row.wsId, released);
      }
      for (const key of row.releasedRoutes) released.add(key);
    }
  }
  for (const row of changed) {
    if (row.nextSafe.length > 0) {
      placementRegistry.register(row.serverName, row.nextSafe, row.wsId);
    }
  }
  if (releasedByWs.size > 0) {
    claimReleasedRoutes(releasedByWs, lifecycle, placementRegistry);
  }
  return affected;
}

function updateLiveInstanceUis(
  prevRows: readonly CatalogUiReconcileRow[],
  nextRows: readonly CatalogUiReconcileRow[],
  lifecycle: ConnectorLifecycleManager,
): Array<{
  wsId: string;
  serverName: string;
  nextSafe: PlacementDeclaration[];
  releasedRoutes: string[];
}> {
  const changed: Array<{
    wsId: string;
    serverName: string;
    nextSafe: PlacementDeclaration[];
    releasedRoutes: string[];
  }> = [];
  for (let i = 0; i < prevRows.length; i++) {
    const prevRow = prevRows[i]!;
    const nextRow = nextRows[i]!;
    if (nextRow === prevRow) continue;
    const live = lifecycle.getInstance(prevRow.serverName, prevRow.wsId);
    if (!live || live !== prevRow.instance) continue;
    const nextUi = nextRow.connector.ui ?? null;
    const prevSafe = sanitizePlacements(live.ui?.placements);
    const nextSafe = sanitizePlacements(nextUi?.placements);
    if (JSON.stringify(live.ui ?? null) !== JSON.stringify(nextUi)) {
      lifecycle.setInstanceUi(prevRow.serverName, prevRow.wsId, nextUi);
    }
    if (JSON.stringify(prevSafe) !== JSON.stringify(nextSafe)) {
      const nextRouteKeys = new Set(
        nextSafe.flatMap((p) => (p.route !== undefined ? [placementRouteKey(p.route)] : [])),
      );
      const releasedRoutes = prevSafe.flatMap((p) => {
        if (p.route === undefined) return [];
        const key = placementRouteKey(p.route);
        return nextRouteKeys.has(key) ? [] : [key];
      });
      changed.push({
        wsId: prevRow.wsId,
        serverName: prevRow.serverName,
        nextSafe,
        releasedRoutes,
      });
    }
  }
  return changed;
}

function claimReleasedRoutes(
  releasedByWs: ReadonlyMap<string, ReadonlySet<string>>,
  lifecycle: ConnectorLifecycleManager,
  placementRegistry: PlacementRegistry,
): void {
  const liveInstances = lifecycle.getInstances();
  for (const [wsId, released] of releasedByWs) {
    claimReleasedRoutesInWorkspace(wsId, released, liveInstances, placementRegistry);
  }
}

function claimReleasedRoutesInWorkspace(
  wsId: string,
  released: ReadonlySet<string>,
  liveInstances: readonly ConnectorInstance[],
  placementRegistry: PlacementRegistry,
): void {
  const held = new Set(
    placementRegistry
      .forWorkspace(wsId)
      .flatMap((e) => (e.route !== undefined ? [placementRouteKey(e.route)] : [])),
  );
  if (![...released].some((key) => !held.has(key))) return;
  for (const inst of liveInstances) {
    if (inst.wsId !== wsId) continue;
    const safe = sanitizePlacements(inst.ui?.placements);
    const claimsFree = safe.some(
      (p) =>
        p.route !== undefined &&
        released.has(placementRouteKey(p.route)) &&
        !held.has(placementRouteKey(p.route)),
    );
    if (!claimsFree) continue;
    placementRegistry.register(inst.serverName, safe, wsId);
    for (const p of safe) {
      if (p.route !== undefined) held.add(placementRouteKey(p.route));
    }
  }
}

/**
 * The catalog each workspace's connectors read for host UI: the operator's
 * list, with that workspace's installed plugins' records ahead of it. A catalog
 * that cannot be read yields `null` for its workspaces, which leaves each of
 * their connectors with its stored `ui`: a bad catalog file must not take every
 * app out of the shell. Also returns the earliest retry time when any catalog
 * or plain-connector artifact read failed, so `catalogs.refresh` can retry.
 */
async function bootCatalogEntries(
  rt: Runtime,
  entries: readonly { wsId: string }[],
  sharing?: ConnectorCatalog,
): Promise<{ lookup: (wsId: string) => ConnectorCatalogEntry[] | null; retryAt: number | null }> {
  let retryAt: number | null = null;
  const noteRetryAt = (at: number) => {
    retryAt = retryAt === null ? at : Math.min(retryAt, at);
  };
  const read = async (owner?: PluginOwner): Promise<ConnectorCatalogEntry[] | null> => {
    try {
      return await rt
        ._connectorCatalogFor(owner, {
          ...(sharing ? { sharing } : {}),
          onArtifactRetryAt: noteRetryAt,
        })
        .catalogEntries();
    } catch (err) {
      noteRetryAt(Date.now() + PLAIN_ARTIFACT_RETRY_MS);
      log.warn("[connectors] catalog unreadable; installed connectors keep their stored host UI", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  };
  const byWorkspace = new Map<string, ConnectorCatalogEntry[] | null>();
  for (const wsId of new Set(entries.map((e) => e.wsId))) {
    byWorkspace.set(wsId, await read({ kind: "workspace", wsId }));
  }
  return { lookup: (wsId) => byWorkspace.get(wsId) ?? null, retryAt };
}

/**
 * Seed lifecycle instances for every workspace connector that survived the boot
 * loop, then re-register any placements they carry.
 *
 * "Survived" is not "started": a URL connector that was skipped (no tokens) or that
 * failed to start is seeded too, carrying `startError` so its Connection is
 * recorded honestly. Seeding it is what keeps the app in the shell and gives
 * `tryRecoverSource` the persisted ref it needs to revive the source on next use.
 */
async function seedWorkspaceConnectorInstances(
  lifecycle: ConnectorLifecycleManager,
  placementRegistry: PlacementRegistry,
  entries: ProcessInventoryEntry[],
): Promise<void> {
  for (const entry of entries) {
    const { serverName: sn, connector: ref, meta, wsId, startError } = entry;
    await lifecycle.seedInstance(sn, ref.url, ref, meta ?? undefined, wsId, startError);

    const instance = lifecycle.getInstance(sn, wsId);
    if (instance?.ui?.placements && instance.ui.placements.length > 0) {
      // Sanitize at boot too — not just at install. Placements persist RAW on
      // the ConnectorRef (`instance.ui` is the unfiltered host meta), so a spoof
      // that `registerPlacements` dropped at install time would otherwise
      // re-register verbatim here on every restart. Same fail-closed guard.
      const safe = sanitizePlacements(instance.ui.placements);
      if (safe.length > 0) placementRegistry.register(sn, safe, wsId);
    }
  }
}

/**
 * The installation's model gateway, when it has one: the runtime asks it which
 * providers it serves with a single-use credential minted with the run key, and
 * a worker's model calls carry the turn's.
 */
function modelGatewayAccess(config: RuntimeConfig, runKey: RunKey): ModelGatewayAccess | undefined {
  const gatewayUrl = config.execution?.modelGateway;
  if (!gatewayUrl) return undefined;
  return {
    url: gatewayUrl,
    credential: () =>
      runKey.mintModelCredential({
        runId: `call_${crypto.randomUUID()}`,
        workspaceId: GATEWAY_ASK_WORKSPACE,
        maxRunDurationMs: GATEWAY_ASK_CREDENTIAL_MS,
      }),
  };
}

/**
 * The installation's own providers, which a worker's agent is routed to when
 * the installation has no gateway (ADR-0086); with one, none. They hold the
 * installation's keys: memory only, never logged.
 */
function workerProviderEndpoints(
  config: RuntimeConfig,
  gateway: ModelGatewayAccess | undefined,
): Record<string, ProviderEndpoint> {
  return gateway ? {} : providerEndpoints(config, process.env);
}

/** How long the credential for one ask of the gateway lasts, before its leeway. */
const GATEWAY_ASK_CREDENTIAL_MS = 60_000;

/** The workspace an ask of the gateway names: it belongs to no workspace. */
const GATEWAY_ASK_WORKSPACE = "none";

/**
 * Say at boot when no model provider is configured, and what fails because of
 * it. A default runtime that brings its own model (`ownModel`) runs every turn
 * and the door's own model work without one. With no gateway either, a run
 * with a spend budget is refused at the door (ADR-0086), so it needs no
 * provider.
 */
function warnIfNoModelProvider(
  config: RuntimeConfig,
  gateway: ModelGatewayAccess | undefined,
  defaultRuntime: AgentRuntime,
): void {
  if (gateway || Object.keys(config.providers ?? {}).length > 0) return;
  const settings = `nimblebrain.json sets providers (providers.local for a model server you run) or the environment holds a provider key (${Object.values(MODEL_PROVIDER_KEY_ENV).join(", ")})`;
  if (defaultRuntime.capabilities.ownModel) {
    log.info(
      `[runtime] No model provider is configured: every turn runs on ${defaultRuntime.id}, which brings its own model.`,
    );
    return;
  }
  log.warn(`[runtime] No model provider is configured: chat fails until ${settings}.`);
}

/** Call a run's `onEstablished` once, in the run's context; a throw is logged, never the run's failure. */
function callEstablished(spec: RunSpec, ctx: RequestContext, runId: string): void {
  const established = spec.onEstablished;
  if (!established) return;
  runWithRequestContext(ctx, () => {
    try {
      established();
    } catch (err) {
      log.error("[runtime] a run's onEstablished hook threw", { runId, error: String(err) });
    }
  });
}

/** How long bootstrap and the About tab wait for a runtime's agent to describe itself. */
const PROBE_TIMEOUT_MS = 1500;

/** A runtime's probe, asked within `PROBE_TIMEOUT_MS`: what its agent said, or why it said nothing. */
type Probed =
  | { answered: true; described: RuntimeDescription }
  | { answered: false; error: unknown };

async function probeWithin(runtime: AgentRuntime): Promise<Probed> {
  if (!runtime.probe) return { answered: false, error: new Error("the runtime has no probe") };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const described = await Promise.race([
      runtime.probe(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("probe timed out")), PROBE_TIMEOUT_MS);
      }),
    ]);
    return { answered: true, described };
  } catch (error) {
    return { answered: false, error };
  } finally {
    clearTimeout(timer);
  }
}

/** A probe's answer, as the About tab shows it. */
function aboutProbe(probed: Probed): AboutProbe {
  if (!probed.answered) {
    // Only the runtime's own wording names a fix; another error's text could name a host.
    const message =
      probed.error instanceof AgentRuntimeError && probed.error.code === "agent_unreachable"
        ? probed.error.message
        : undefined;
    return { status: "not_answering", code: "agent_unreachable", ...(message ? { message } : {}) };
  }
  const { agent, contract, refusal } = probed.described;
  const about = { ...(agent ? { agent } : {}), ...(contract ? { contract } : {}) };
  return refusal
    ? { status: "refused", code: "agent_contract_mismatch", reason: refusal.reason, ...about }
    : { status: "admitted", ...about };
}

/** The runtime every turn runs on, as the composer names it (`BootstrapResponse.config.runsOn`). */
export interface RunsOn {
  id: string;
  /** The name a person knows it by (`Claude Code`). */
  title: string;
  /** The plan it bills (`Claude Max`), when its agent said. */
  plan?: string;
  /** The model its turns run on (`Sonnet`), when its agent said. */
  model?: string;
  /** Whether each conversation chooses its model on it (`RuntimeCapabilities.modelProvider`). */
  choosesModel?: true;
  /** Whether its agent answered just now. */
  reachable: boolean;
  /** When it did not: what is wrong and what to do, as the composer shows it. */
  problem?: string;
}

/** Initialize work directory env vars and sync core skills. */
function initWorkDir(config: RuntimeConfig): void {
  const workDir = resolveWorkDir(config);
  const resolvedWorkDir = resolve(workDir);
  process.env.NB_WORK_DIR = resolvedWorkDir;

  // Sync core skills (soul.md) into the work dir so connectors can find them
  // without needing env vars that point into the source tree.
  syncCoreSkills(resolvedWorkDir);
}

// Build the boot-time event sink: operator-supplied sinks plus the daily
// workspace log. Conversation event persistence is NOT wired here — conversations
// are workspace-owned, so each chat/task turn routes its run events through its
// own per-call workspace store (see `_chatInner`). There is no flat top-level
// conversation store.
function buildEventSink(config: Pick<RuntimeConfig, "workDir" | "events" | "logging">): EventSink {
  const sinks: EventSink[] = config.events ? [...config.events] : [];
  if (!config.logging?.disabled) {
    const workDir = resolveWorkDir(config);
    const logDir = config.logging?.dir ?? join(workDir, "logs");
    const retentionDays = config.logging?.retentionDays;
    // Workspace events (connector lifecycle, bridge calls, audit) go to daily workspace log
    sinks.push(new WorkspaceLogSink({ dir: logDir, retentionDays }));
  }
  return sinks.length > 0 ? new MultiEventSink(sinks) : new NoopEventSink();
}

/**
 * The runtime's event sink: the boot sink above, the always-on Prometheus
 * counters, and the telemetry sink when telemetry is enabled.
 *
 * Assembled in one function because `start` needs it before it reads any config
 * field — the credential store audits every reveal through it, and the first
 * reveal happens while `start` is still dereferencing the instance credential
 * references in `nimblebrain.json`. The Prometheus sink is process-local
 * (increments in memory whether or not `/metrics` is scraped), so it is safe in
 * a local `bun run dev` with no Prometheus.
 */
function buildRuntimeEventSink(
  config: Pick<RuntimeConfig, "workDir" | "events" | "logging">,
  telemetry: PostHogEventSink,
  builtinSources: BuiltinSources,
  catalogIds: ConnectorCatalogIds,
): EventSink {
  // Always attached: a person can turn telemetry on while the runtime runs, and
  // the sink drops every event while it is off or undecided.
  return new MultiEventSink([
    buildEventSink(config),
    new MetricsEventSink(builtinSources, catalogIds),
    telemetry,
  ]);
}

function buildSkills(
  config: RuntimeConfig,
  pluginSkillRoots: readonly string[],
): {
  contextSkills: Skill[];
  skillMatcher: SkillMatcher;
} {
  const all = loadAllSkills(config.skillDirs, globalSkillDir(config));
  const core = [...loadCoreSkills(), ...loadSystemPluginSkills(pluginSkillRoots)];
  const combined = [...core, ...all];
  const { context, skills } = partitionSkills(combined);
  const matcher = new SkillMatcher();
  matcher.load(skills);
  return { contextSkills: context, skillMatcher: matcher };
}

function loadAllSkills(configDirs?: string[], skillDir?: string): Skill[] {
  const skills: Skill[] = [];
  skills.push(...loadBuiltinSkills());
  if (skillDir) skills.push(...loadSkillDir(skillDir));
  for (const dir of configDirs ?? []) skills.push(...loadSkillDir(dir));
  return skills;
}

/**
 * Derive a scope for a skill loaded through the boot-time pool.
 *
 * `loadSkillDir`-style loaders (used for `loadCoreSkills`,
 * `loadBuiltinSkills`, plus `globalSkillDir` and any config-supplied
 * dirs) do not stamp scope, so the manifest arrives without one. We
 * can't unconditionally stamp `"org"` because core + builtin skills
 * live in the source tree (`src/skills/{core,builtin}/`), not under
 * `{workDir}/skills/` — they're vendored with the platform and not
 * mutable. The mutation tools' `scopeOfPath` already rejects those
 * paths as `"provided"`; without this fix the UI would happily show an
 * Edit button for them and only fail on save.
 *
 * Decision matrix:
 *   - manifest.scope already set → trust the frontmatter
 *   - sourcePath under {workDir}/skills/ → real org-tier (live, mutable)
 *   - everything else → connector (vendored, immutable)
 */
function stampDerivedScope(workDir: string, skill: Skill): Skill {
  if (skill.manifest.scope) return skill;
  const orgDir = `${join(workDir, "skills")}/`;
  const isOrg = skill.sourcePath?.startsWith(orgDir) ?? false;
  return {
    ...skill,
    manifest: { ...skill.manifest, scope: isOrg ? "org" : "provided" },
  };
}

/**
 * Build the `context.assembled` snapshot from the assembled prompt + tool
 * set + history + Layer 3 skills counted in `skills.loaded`. The snapshot
 * carries counts and tokens only — never content (the bodies are already
 * in the conversation log via earlier source events / message history).
 *
 * Exported for tests — the regression we care about (image attachments not
 * inflating history tokens by 100×) is the integration between this builder
 * and `estimateMessageTokens`. Direct test access keeps the regression
 * verifiable without spinning a full Runtime.
 */
/**
 * The request context a run executes under.
 *
 * Three sites run inside it — the history fold, `engine.run`, and (via
 * {@link RunHandle.context}) whatever the caller forks after — and each spends
 * tokens on the run's behalf. A call that records spend with no run in scope is
 * spend no per-run surface can account for, the defect `src/usage/record.ts`
 * prevents.
 *
 * The scope decides more than attribution: `getModelSlot` reads
 * `workspaceModelOverride` off it, so a call inside resolves the acting
 * workspace's slots and a call outside resolves the instance-configured ones.
 * Forking a call means wrapping it too — surrounding code is NOT in this
 * context by default.
 */
/**
 * The skills a turn's prompt already carries: its declared skills and the one a
 * trigger matched. No channel should deliver one of them again.
 */
function composedSkillNames(composed: {
  declaredSkills: readonly { name: string }[];
  skillMatch: { skill: { manifest: { name: string } } } | null;
  guideSkill: string | null;
}): string[] {
  const names = composed.declaredSkills.map((s) => s.name);
  if (composed.skillMatch) names.push(composed.skillMatch.skill.manifest.name);
  if (composed.guideSkill) names.push(composed.guideSkill);
  return names;
}

function buildRunContext(
  spec: RunSpec,
  runId: string,
  workWorkspace: Workspace | null,
  attended: boolean,
): RequestContext {
  return {
    identity: spec.principal.identity,
    workspaceId: spec.workspaceId,
    workspaceModelOverride: workWorkspace?.models ?? null,
    model: spec.model,
    // A run's correlation anchor is its conversation when it has one and its
    // run id when it doesn't, so every reader asking for the current
    // conversation of a one-shot run correctly gets nothing.
    ...(spec.conversation ? { conversationId: spec.conversation.conversation.id } : { runId }),
    credentialSubject: runId,
    // Stamped on every ledger line the run produces, never read here.
    ...(spec.labels && Object.keys(spec.labels).length > 0 ? { labels: { ...spec.labels } } : {}),
    // Unattended runs bar every tool a contract marks `unattended: "refused"`
    // at tool-dispatch depth. Rides the ALS context and is preserved across
    // the per-call restamp, so the bound source refuses them (and stamps
    // `unattended: true` on each call it sends) whatever router dispatched it.
    ...(attended ? {} : { unattended: true }),
    runTrigger: spec.trigger,
  };
}

/** The context a run's tools are called in: the run's, and the skills its prompt carries. */
function runRequestContext(reqCtx: RequestContext, composedSkills: string[]): RequestContext {
  return { ...reqCtx, composedSkills };
}

/**
 * The context the runtime itself executes in: the run's, plus the runtime's id,
 * since its agent reports its own usage. The ledger lines of that usage (its
 * loop calls and its folds' summaries) name the runtime.
 */
function agentExecutionContext(reqCtx: RequestContext, agentRuntime: AgentRuntime): RequestContext {
  return { ...reqCtx, agentRuntime: agentRuntime.id };
}

/**
 * Record the door's own model work's usage (a title, a fold's summary) in the
 * caller's context, naming the agent runtime that counted it when its agent
 * reports its own (`Completion.runtime`), as a turn's lines name it.
 */
function recordAuxLlmCall(
  runtime: string | undefined,
  call: Parameters<typeof recordLlmCall>[0],
): void {
  const ctx = getRequestContext();
  if (runtime && ctx) {
    runWithRequestContext({ ...ctx, agentRuntime: runtime }, () => recordLlmCall(call));
  } else {
    recordLlmCall(call);
  }
}

/**
 * The run's stop reason and its detail, with a stop by the gateway's grant told
 * as what set the grant: the account whose share it was, or the run's own
 * input-token cap. The gateway answers every spent grant alike
 * (`MODEL_GATEWAY_BUDGET_ACCOUNT`); the door alone knows which term the grant
 * stood for, and a source reads that term (a batch tells its own account apart).
 * A cap stop keeps the gateway's id, so a source can say the gateway refused the
 * run's next call rather than that the engine projected it past the cap.
 */
function attributeGrantStop(
  result: Pick<
    RunHandle,
    "stopReason" | "finishReason" | "finishReasonRaw" | "spendAccountId" | "wrapUpLimit"
  >,
  spend: { grant?: number; boundBy?: string; stopOf?: SpendHold["stopOf"] },
): Pick<RunHandle, "stopReason" | StopDetailField> {
  const detail = stopDetail(result);
  const byGrant =
    spend.grant !== undefined &&
    result.stopReason === "spend_limit" &&
    result.spendAccountId === MODEL_GATEWAY_BUDGET_ACCOUNT;
  if (!byGrant) return { stopReason: result.stopReason, ...withSpendStop(detail, spend) };
  const { spendAccountId: _gateway, ...rest } = detail;
  return spend.boundBy !== undefined
    ? {
        stopReason: "spend_limit",
        ...withSpendStop({ ...rest, spendAccountId: spend.boundBy }, spend),
      }
    : { stopReason: "max_input_tokens", ...detail };
}

/** A spend stop by one of the run's own accounts, told as its hold decided it. */
function withSpendStop(
  detail: Pick<RunHandle, StopDetailField>,
  spend: { stopOf?: SpendHold["stopOf"] },
): Pick<RunHandle, StopDetailField> {
  const id = detail.spendAccountId;
  if (id === undefined || id === MODEL_GATEWAY_BUDGET_ACCOUNT || !spend.stopOf) return detail;
  return { ...detail, spendStop: spend.stopOf(id) };
}

/** The fields that say why a run stopped, beyond its stop reason. */
type StopDetailField =
  | "finishReason"
  | "finishReasonRaw"
  | "spendAccountId"
  | "spendStop"
  | "wrapUpLimit";

/**
 * Why a run stopped, beyond its stop reason: the fields an engine result, a run
 * handle, and a task result share, copied only when set.
 */
function stopDetail(
  r: Partial<Pick<RunHandle, StopDetailField>>,
): Pick<RunHandle, StopDetailField> {
  return {
    ...(r.finishReason !== undefined ? { finishReason: r.finishReason } : {}),
    ...(r.finishReasonRaw !== undefined ? { finishReasonRaw: r.finishReasonRaw } : {}),
    ...(r.spendAccountId !== undefined ? { spendAccountId: r.spendAccountId } : {}),
    ...(r.spendStop !== undefined ? { spendStop: r.spendStop } : {}),
    ...(r.wrapUpLimit !== undefined ? { wrapUpLimit: r.wrapUpLimit } : {}),
  };
}

/**
 * Whether a thrown run should be reported as an aborted result rather than
 * rethrown: the door asked for it, and the engine really did stop on the
 * signal. Everything else is a genuine failure the caller has to see.
 */
function isReportableAbort(spec: RunSpec, signal: AbortSignal | undefined): boolean {
  return spec.onAbort === "partial" && signal?.aborted === true;
}

/**
 * Record every skill a run is given, and every bound skill that missed it, for
 * a caller with no conversation log to read the events back from. A sink in
 * the run's chain, so it holds what happened before an abort as well.
 */
function createSkillDeliveryLog(declared: DeclaredSkill[]): {
  sink: EventSink;
  list: SkillDelivery[];
} {
  const list: SkillDelivery[] = declared.map((s) => ({ name: s.name, loadedBy: "declared" }));
  const sink: EventSink = {
    emit(event) {
      if (event.type === "connector.skill.injected") {
        const { skillName, heldToolCallId } = event.data;
        list.push({
          name: skillName,
          loadedBy: heldToolCallId !== undefined ? "before_call" : "tool_use",
        });
      } else if (event.type === "skill.activated") {
        list.push({ name: event.data.skillName, loadedBy: "activation" });
      } else if (event.type === "skill.not_delivered") {
        list.push({
          name: event.data.skillName,
          loadedBy: "before_call",
          status: event.data.reason,
        });
      }
    },
  };
  return { sink, list };
}

/** The user message a run opens on, in stored form. */
function buildOpeningMessage(input: RunSpec["input"]): StoredMessage {
  return {
    role: "user",
    content: input.content,
    timestamp: new Date().toISOString(),
    ...(input.userId ? { userId: input.userId } : {}),
    ...(input.fileRefs?.length || input.pluginRequestAnswer
      ? {
          metadata: {
            ...(input.fileRefs?.length ? { files: input.fileRefs } : {}),
            ...(input.pluginRequestAnswer
              ? { pluginRequestAnswer: input.pluginRequestAnswer }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * An event sink that mirrors the engine's per-call accounting, for a run whose
 * caller promises a result on completion "including timeout".
 *
 * The engine returns its cumulative usage only on a clean exit; on an abort it
 * throws and discards it (engine.ts `run.error` path). A run with nothing else
 * persisting its events therefore has to reconstruct the totals from the events
 * it emitted — the same `llm.done` / `tool.done` shape `PostHogEventSink` reads
 * — and retain them across the throw, so a timed-out task reports the work
 * it actually did instead of 0/0/0/0. Drops with the process: a real SIGKILL
 * still reports zero, and the persisted run result is the post-mortem.
 *
 * It also prices every run, aborted or not: each call on its own rate card,
 * summed. Pricing the cumulative usage instead would bill a run of short
 * prompts on a model's long-prompt card once their sum crossed its threshold.
 */
function createPartialRunAccumulator(): {
  sink: EventSink;
  toolCalls: RunHandle["toolCalls"];
  usage: (model: string) => TurnUsage;
  costUsd: () => number;
  unpricedCalls: () => number;
  toolUsage: () => RunToolUsage[];
} {
  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    iterations: 0,
    llmMs: 0,
    costUsd: 0,
    unpricedCalls: 0,
  };
  const toolCalls: RunHandle["toolCalls"] = [];
  const tally = createToolUsageTally();
  const sink: EventSink = {
    emit(event: RunEvent): void {
      if (event.type === "llm.done") {
        const { data } = event;
        if (data.transcriptOnly) return;
        totals.iterations += 1;
        totals.llmMs += data.llmMs;
        totals.inputTokens += data.usage.inputTokens;
        totals.outputTokens += data.usage.outputTokens;
        // A call at a model the catalog has no rates for adds nothing to the
        // cost and is counted, so a reader can tell an incomplete cost from a free one.
        const cost = callCostUsd(data.model, data.usage);
        if (cost === undefined) totals.unpricedCalls += 1;
        else totals.costUsd += cost;
      } else if (event.type === "tool.done") {
        const { data } = event;
        // `errorReason` is intentionally absent here: this accumulator only
        // feeds the abort/timeout path, which always returns
        // `stopReason: "aborted"` (never "complete"), so the tasks
        // de-masker's `status === "success"` guard never reads it. The
        // run's recorded unresolved failures do read it, so without it a
        // rejection here counts as an ordinary failure: the stricter rule,
        // on a run that stopped short anyway. (The `tool.done` event doesn't
        // carry `errorReason` either.) `held` is carried: those unresolved
        // failures read it on every path, this one included.
        toolCalls.push({
          id: data.id,
          name: data.name,
          input: {},
          output: data.output,
          ok: data.ok,
          ms: data.ms,
          ...(data.held ? { held: data.held } : {}),
        });
        tally.addCall(data);
      }
    },
  };
  return {
    sink,
    toolCalls,
    usage: (model) => ({
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      model,
      llmMs: totals.llmMs,
      iterations: totals.iterations,
    }),
    costUsd: () => totals.costUsd,
    unpricedCalls: () => totals.unpricedCalls,
    toolUsage: () => tally.list(),
  };
}

/** A run's unpriced-call count, present only when non-zero. */
function unpricedOf(partial: { unpricedCalls: () => number }): { unpricedCalls?: number } {
  const n = partial.unpricedCalls();
  return n > 0 ? { unpricedCalls: n } : {};
}

/** A run's tool usage, present only when a call reported any. */
function toolUsageOf(partial: { toolUsage: () => RunToolUsage[] }): { toolUsage?: RunToolUsage[] } {
  const rows = partial.toolUsage();
  return rows.length > 0 ? { toolUsage: rows } : {};
}

/**
 * Build a user message's content blocks: the text message, then each
 * attachment's part (a `resource_link`, or its text marked `attached`). Falls back to a synthetic `[Uploaded: …]`
 * text part when there's no text and no text content parts (a file-only upload)
 * so the content is never empty.
 */
function buildUserMessageContent(request: ChatRequest): Array<UserTextPart | UserResourceLinkPart> {
  // Bytes for binary attachments live in the workspace FileStore (already
  // persisted by `ingestFiles`); the conversation log carries only the URI.
  // The runtime rehydrates image links to AI SDK `file` parts at the
  // `model.doStream` boundary — see `rehydrateUserResources`.
  const userContent: Array<UserTextPart | UserResourceLinkPart> = [];
  if (request.message) {
    userContent.push({ type: "text", text: request.message });
  }
  if (request.contentParts?.length) {
    for (const part of request.contentParts) {
      if (part.type === "text") {
        userContent.push({ type: "text", text: part.text, attached: true });
      } else if (part.type === "resource_link") {
        userContent.push({
          type: "resource_link",
          uri: part.uri,
          mimeType: part.mimeType,
          name: part.name,
        });
      }
    }
  }
  // Ensure content is never empty — file-only uploads may have no text message.
  if (userContent.length === 0) {
    const filenames = request.fileRefs?.map((f) => f.filename).join(", ") || "files";
    userContent.push({ type: "text", text: `[Uploaded: ${filenames}]` });
  }
  return userContent;
}

/**
 * Cache key for one workspace's instance of a named server's skills.
 *
 * `WORKSPACE_ID_RE` (`^ws_[a-f0-9]{16}$`) excludes `:`, so the first half
 * can never contain the separator and no two pairs can collide — the server
 * name's alphabet does not enter into it. Same construction as the
 * `${wsId}:${userId}` file-store key above.
 */
function skillCacheKey(wsId: string, serverName: string): string {
  return `${wsId}:${serverName}`;
}

/**
 * The "## Workspace" prompt block descriptor for a turn: `{ id, name }` when the
 * workspace record loaded, `{ id }` when only the id is known, or `undefined`
 * for the personal/session workspace (compose omits the block).
 */
function buildWorkspaceContext(
  wsId: string | undefined,
  workspace: Workspace | null | undefined,
): { id: string; name: string } | { id: string } | undefined {
  if (!wsId) return undefined;
  return workspace ? { id: workspace.id, name: workspace.name } : { id: wsId };
}

/** A skill body loader as the engine's surface-once channel takes it: the body, or `null`. */
/**
 * The skills an unattended run declared, resolved to the bodies its system
 * prompt carries in the Layer 3 skills section. A name the turn already
 * composes into its system prompt (`composedNames`: the `always` skills and
 * the trigger match) needs no delivery. A name the workspace does not offer refuses the
 * run before its first model call (`DeclaredSkillsUnavailableError`), as an
 * unreachable declared tool does: the owner named it as the run's job. A body
 * that cannot be fetched fails the run as an ordinary failure, and the task's
 * next run tries again.
 */
async function resolveDeclaredSkills(
  names: string[] | undefined,
  activatable: ActivatableSkill[],
  composedNames: string[],
): Promise<DeclaredSkill[]> {
  if (!names?.length) return [];
  const composed = new Set(composedNames);
  const byName = new Map(activatable.map((s) => [s.name, s]));
  const wanted = [...new Set(names)].filter((n) => !composed.has(n));
  const unavailable = wanted.filter((n) => !byName.has(n));
  if (unavailable.length > 0) throw new DeclaredSkillsUnavailableError(unavailable);
  return Promise.all(
    wanted.map(async (name) => {
      const skill = byName.get(name) as ActivatableSkill;
      const loaded = skill.loadBody
        ? await skill.loadBody()
        : { ok: true as const, body: skill.body };
      if (!loaded.ok)
        throw new Error(`Declared skill "${name}" could not be fetched (${loaded.reason}).`);
      return { name, scope: skill.scope, body: loaded.body };
    }),
  );
}

/**
 * Every skill bound to a tool, from every source, as the engine's delivery
 * candidates: the conversation tiers' `dynamic` skills (core, org, workspace,
 * user), the workspace's server-published ones, and the overlays (the
 * workspace's, and the person's own for their granted connections). One
 * candidate set, so a tenant's skill bound to a connector's tool reaches the
 * model on the same call as the connector's own.
 *
 * A skill with no `tool-affinity` is bound to nothing and is left to the
 * catalog. A disabled skill is left out. So is any skill this turn already
 * composed into the prompt (`alreadyComposed`: the trigger match), because
 * its body is in context and delivering it again would put it there twice. The `<app-guide>` skill never
 * reaches the connector pool, so it needs no exclusion here.
 *
 * Names are unique, the first pool winning: each app's instructions entry, then
 * catalog order (filesystem, then server-published, then overlay), so one name
 * is one skill and one delivery. The instructions entries go first because
 * their names are the runtime's own.
 */
function boundSkillCandidates(pools: {
  appInstructions: ConnectorSkillCandidate[];
  fsCapability: Skill[];
  connectorCapability: Skill[];
  overlays: ConnectorSkillCandidate[];
  alreadyComposed: string[];
}): ConnectorSkillCandidate[] {
  const seen = new Set(pools.alreadyComposed);
  const out: ConnectorSkillCandidate[] = [];
  const add = (c: ConnectorSkillCandidate) => {
    if (seen.has(c.name) || c.toolAffinity.length === 0) return;
    seen.add(c.name);
    out.push(c);
  };
  for (const c of pools.appInstructions) add(c);
  for (const s of [...pools.fsCapability, ...pools.connectorCapability]) {
    if (s.manifest.status !== "active") continue;
    add(boundSkillCandidate(s));
  }
  for (const c of pools.overlays) add(c);
  return out;
}

/**
 * Each installed app's MCP `instructions` and record shapes as a bound-skill
 * entry, so they reach the model once per conversation, the first time it uses
 * one of the app's tools, instead of in the system text on every call. The
 * entry is bound to the app's whole namespace like a server's own skill, so a
 * read-only call runs and the instructions follow it, and a write is held until
 * they are read. It is not in the skill catalog. Exported for tests.
 */
export function appInstructionsCandidates(apps: PromptAppInfo[]): ConnectorSkillCandidate[] {
  return apps.flatMap((app) => {
    const body = appInstructionsBody(app);
    if (!body) return [];
    return [
      {
        name: connectorSkillManifestName(app.name, CONNECTOR_INSTRUCTIONS_SKILL),
        body,
        scope: PUBLISHED_SKILL_SCOPE,
        toolAffinity: [`${app.name}__*`],
        priority: APP_INSTRUCTIONS_PRIORITY,
        implicitBinding: true,
      },
    ];
  });
}

/**
 * An app's instructions deliver ahead of its other bound skills (lower first),
 * so they are the first body kept when one delivery's size limit leaves some out.
 */
const APP_INSTRUCTIONS_PRIORITY = 5;

/**
 * One skill as a delivery candidate. A server's own skill bound to its whole
 * namespace (`<server>__*`, declared or by default) is marked `implicitBinding`:
 * only such a skill skips the hold on a tool its server annotates read-only.
 */
function boundSkillCandidate(s: Skill): ConnectorSkillCandidate {
  const toolAffinity = s.manifest.toolAffinity ?? [];
  const publisher = parseConnectorSkillName(s.manifest.name)?.connector;
  const wholeServer =
    publisher !== undefined && toolAffinity.length === 1 && toolAffinity[0] === `${publisher}__*`;
  return {
    name: s.manifest.name,
    body: s.body,
    ...(s.loadBody ? { loadBody: bodyOrNull(s.loadBody) } : {}),
    scope: s.manifest.scope ?? PUBLISHED_SKILL_SCOPE,
    toolAffinity,
    priority: s.manifest.priority,
    ...(wholeServer ? { implicitBinding: true } : {}),
  };
}

function bodyOrNull(load: () => Promise<SkillBodyLoad>): () => Promise<string | null> {
  return async () => {
    const loaded = await load();
    return loaded.ok ? loaded.body : null;
  };
}

/** Resolve each skill's on-demand body, dropping any that cannot be fetched. */
async function hydrateSkills(skills: Skill[]): Promise<Skill[]> {
  const loaded = await Promise.all(skills.map(hydrateSkill));
  return loaded.filter((sk): sk is Skill => sk !== null);
}

/** Entries a bounded runtime map (skill body caches, overlay checks) holds before evicting its oldest. */
const SKILL_BODY_CACHE_MAX = 512;

/** `map.set` that evicts the oldest entry once the map holds {@link SKILL_BODY_CACHE_MAX}. */
function boundedSet<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  if (map.size >= SKILL_BODY_CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * The names of the tools `source` advertises, or none when it cannot list them
 * yet (a source that has not connected throws).
 */
async function advertisedToolNames(source: ToolSource): Promise<string[]> {
  try {
    return (await source.tools()).map((t) => t.name);
  } catch {
    return [];
  }
}

/**
 * Report a skill enumeration the runtime KNOWS came back short.
 *
 * The product defect the composition-flap incident exposed was not the flap —
 * it was that a workspace whose connectors publish `always` skills composed none
 * of them and nothing anywhere said so. `skills: 0` in the context event is
 * indistinguishable from "this workspace has no skills", so the absence read as
 * normal for two weeks.
 *
 * This fires at DISCOVERY rather than at compose deliberately. By compose time
 * the only observable fact is a smaller number; here the reason still exists,
 * and the reason is the part an operator can act on. A compose-time comparison
 * would also be tautological: the pool that composes IS the pool discovery
 * returned, so it can only ever agree with itself.
 *
 * It is a `warn` on the structured logger rather than a new event type because
 * that is the channel alerts already read (JSON to Loki, auto-enriched with
 * tenant and trace id) — no new surface to wire, alertable the moment it ships.
 *
 * What it does NOT catch, deliberately: a server that enumerates cleanly and
 * returns nothing. Distinguishing "stopped publishing" from "never published"
 * needs a remembered per-server baseline, and a wrong baseline would page an
 * operator every time a connector is legitimately uninstalled — the exact false
 * positive that inflated the incident's own blast-radius count.
 */
function reportSkillDiscoveryDegraded(input: {
  wsId: string;
  serverName: string;
  reason:
    | "enumeration_failed"
    | "enumeration_truncated"
    | "skill_unverified"
    | "skill_unreadable"
    | "source_unavailable";
  recovered: number;
}): void {
  log.warn("[skill] composition degraded — skills this workspace publishes were not discovered", {
    event: "skills.composition.degraded",
    workspace_id: input.wsId,
    server: input.serverName,
    reason: input.reason,
    recovered: input.recovered,
  });
}

/**
 * Drop the skills this conversation has muted.
 *
 * Applied to EVERY pool that can reach composition, not just the filesystem
 * tiers. The mute is validated against the activatable union — which includes
 * connector-published guidance and connector overlays — so filtering one pool
 * accepts a name, reports "stops composing", and composes it anyway through
 * another. A steering control that reports success and changes nothing is the
 * defect this whole mechanism replaces, so it must not reappear one pool over.
 */
function withoutSuppressed<T extends { manifest: { name: string } }>(
  pool: T[],
  suppressed: ReadonlySet<string>,
): T[] {
  return suppressed.size > 0 ? pool.filter((sk) => !suppressed.has(sk.manifest.name)) : pool;
}

/** Same, for the engine's lightweight connector-overlay candidate shape. */
function candidatesWithoutSuppressed<T extends { name: string }>(
  candidates: T[],
  suppressed: ReadonlySet<string>,
): T[] {
  return suppressed.size > 0 ? candidates.filter((c) => !suppressed.has(c.name)) : candidates;
}

/**
 * A run's tool list and what its prompt says about the rest: the call tool's
 * list, which neither the match, the focus nor the conversation changes; the
 * tools they point to are named in the per-turn head instead. Exported for
 * tests.
 */
export function runToolSurface(
  allTools: ToolSchema[],
  skill: Skill | null,
  opts: {
    focusedServerName: string | undefined;
    requestAllowedTools: string[] | undefined;
    /** The conversation holds an attachment: `files__read` stays within reach. */
    hasFiles: boolean;
  },
): { tools: ToolSchema[]; callTool: CallToolInfo } {
  const tools = callToolSurface(
    allTools,
    opts.requestAllowedTools ? { requestAllowedTools: opts.requestAllowedTools } : {},
  );
  const fileReads = opts.hasFiles ? [FILES_READ] : [];
  const suggested = suggestedTools(allTools, skill, opts.focusedServerName, tools, fileReads);
  return { tools, callTool: { suggested } };
}

/** Which skill `<app-guide>` carries: its server and its URI. */
function guideSkillRef(
  serverName: string | undefined,
  uri: string | undefined,
): { serverName: string; uri: string } | undefined {
  return serverName && uri ? { serverName, uri } : undefined;
}

/**
 * The open app's guide skill, when the connector pool holds it. An always-on guide is
 * in the system prompt already, so the app's section points there. A guide
 * loaded on demand rides `<app-guide>` this turn, so it is returned to be kept
 * from every other channel.
 */
function focusedGuide(
  pool: { context: Skill[]; capability: Skill[] },
  focusedApp: FocusedAppInfo | undefined,
  guide: { serverName: string; uri: string } | undefined,
): { focusedApp: FocusedAppInfo | undefined; guideSkill: Skill | undefined } {
  if (!guide || !focusedApp) return { focusedApp, guideSkill: undefined };
  const isGuide = (s: Skill) =>
    s.sourcePath === guide.uri &&
    parseConnectorSkillName(s.manifest.name)?.connector === guide.serverName;
  if (pool.context.some(isGuide)) {
    const { skillResource: _inSystemPrompt, ...rest } = focusedApp;
    return { focusedApp: { ...rest, guideInSystemPrompt: true }, guideSkill: undefined };
  }
  return { focusedApp, guideSkill: pool.capability.find(isGuide) };
}

/**
 * Build the per-request `transformContext` hook: slice history → apply the
 * provider reasoning-replay policy → window by token budget. `overflowAttempt`
 * halves the budget per retry after a provider context-window rejection.
 */
export function buildTransformContext(
  budgetBase: number,
  replayProvider: ReturnType<typeof getProviderFromModel>,
): (historyMessages: Message[], opts?: { overflowAttempt?: number }) => WindowMessagesResult {
  return (historyMessages, opts) => {
    // `overflowAttempt > 0` means the provider rejected the prior call for
    // exceeding the model's context window; halve the composed budget per
    // attempt and re-window (the engine caps recovery at one attempt today).
    const attempt = opts?.overflowAttempt ?? 0;
    const budget = attempt > 0 ? Math.floor(budgetBase / (1 << attempt)) : budgetBase;
    // History is append-only within a turn — windowMessages (the token budget)
    // is the sole bound. A per-call group-count slice is deliberately NOT
    // applied here: it would drop the oldest group each iteration, shifting the
    // cached prefix and busting the prompt cache mid-turn. Keeping the prefix
    // stable lets the growing history read back from cache instead of re-writing.
    const replayReady = applyReasoningReplayPolicy(historyMessages, replayProvider);
    return windowMessages(replayReady, budget);
  };
}

export function buildContextAssembledPayload(input: {
  systemPrompt: string;
  activeTools: ToolSchema[];
  messages: Message[];
  skillsLoaded: SkillsLoadedPayload;
}): ContextAssembledPayload {
  const promptTokens = approxTokens(input.systemPrompt);
  // Tool descriptions: name + description + input schema. Routed through
  // `estimateToolDescriptionTokens` (not `approxTokens(JSON.stringify(t))`)
  // so we never hand a future object that could carry a `Uint8Array` to
  // `JSON.stringify` — the bug we just fixed on the history path.
  const toolDescTokens = input.activeTools.reduce(
    (sum, t) => sum + estimateToolDescriptionTokens(t),
    0,
  );
  // History tokens: walk content parts with `estimateMessageTokens`.
  //
  // The previous formula was `approxTokens(JSON.stringify(m))`, which for any
  // user message carrying a `file` part with `data: Uint8Array(<bytes>)`
  // (rehydrated images — see `src/files/rehydrate.ts`) inflated by 30-100×:
  // `JSON.stringify(Uint8Array)` expands to `{"0":n,"1":n,…}` (~12 chars/byte)
  // and the chars/4 heuristic over-counted by ~3 tokens per image byte. Two
  // ~700KB PNGs landed at 2.8M+ phantom tokens for a 51K-token call.
  const historyTokens = input.messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
  // NOTE: `skills` is an ANNOTATION of what the composed skills cost, NOT a
  // disjoint bucket — those skill bodies are already inside `system_prompt`, so
  // `totalTokens` intentionally double-counts them (always-on and trigger
  // skills included). Don't "fix" the
  // total by subtracting; the disjoint budget is system_prompt + tools + history.
  const sources: ContextAssembledSource[] = [
    { kind: "system_prompt", tokens: promptTokens },
    { kind: "tool_descriptions", count: input.activeTools.length, tokens: toolDescTokens },
    {
      kind: "skills",
      count: input.skillsLoaded.skills.length,
      tokens: input.skillsLoaded.totalTokens,
    },
    { kind: "history", messages: input.messages.length, compacted: false, tokens: historyTokens },
  ];
  const totalTokens = sources.reduce((sum, s) => sum + s.tokens, 0);
  return { sources, excluded: [], totalTokens };
}

/**
 * Copy core skills (soul.md etc.) from the source tree into {workDir}/core/
 * so connector subprocesses can find them via NB_WORK_DIR alone.
 */
function syncCoreSkills(workDir: string): void {
  const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), "../skills/core");
  const destDir = join(workDir, "core");
  if (!existsSync(srcDir)) return;
  mkdirSync(destDir, { recursive: true });
  // soul.md is the only core skill today; if more are added, iterate the dir.
  const soulSrc = join(srcDir, "soul.md");
  if (existsSync(soulSrc)) {
    copyFileSync(soulSrc, join(destDir, "soul.md"));
  }
}

/** The term that gives a run a spend budget: spend accounts first, then an input-token cap. */
function budgetTermOf(spec: RunSpec): BudgetTerm | undefined {
  if (spec.budget.spendAccounts?.length) return "spend_accounts";
  if (spec.budget.maxRunInputTokens !== undefined) return "max_run_input_tokens";
  return undefined;
}

/**
 * Who holds a budgeted run on the default runtime (ADR-0086, ADR-0088):
 * `gateway`, the model gateway, to the grant the run's credential carries
 * (ADR-0063); `no_grants`, nothing, where a gateway exists but does not hold the
 * default's runs to a grant; `no_gateway`, nothing, where there is no gateway. A
 * run that only the gateway could hold is refused at the door in both last cases.
 */
function budgetHolder(heldByGrant: boolean, hasGateway: boolean): AboutBudgetedRuns {
  if (heldByGrant) return "gateway";
  return hasGateway ? "no_grants" : "no_gateway";
}

/**
 * Refuse a boot whose every task would be refused at the door: `runs.maxRunInputTokens`
 * caps every task, and only a model gateway's grant can hold that cap, carried by
 * a credential the default runtime takes. Whether the default takes one is known
 * now; whether a gateway enforces grants is its `GET /providers` answer, learned
 * after boot, so the boot reads every gateway as one that may.
 */
function assertRunCapIsHeld(config: RuntimeConfig, defaultRuntime: AgentRuntime): void {
  if (resolveRunsConfig(config.runs).maxRunInputTokens === undefined) return;
  if (defaultRuntime.capabilities.modelCredential !== "session") {
    throw new Error(
      `runs.maxRunInputTokens caps every task, and the default agent runtime (${defaultRuntime.id}) takes no model credential from this installation, so no gateway can hold that cap. Make the default a runtime that takes one (nimblebrain-agent), or remove runs.maxRunInputTokens.`,
    );
  }
  if (config.execution?.modelGateway) return;
  throw new Error(
    `runs.maxRunInputTokens caps every task, and the default agent runtime (${defaultRuntime.id}) can hold that cap only through a model gateway. Configure execution.modelGateway, or remove runs.maxRunInputTokens.`,
  );
}
