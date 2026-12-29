/**
 * Identity-scoped `ToolRouter` — the bridge between identity-bound
 * sessions and the engine's per-call ToolRouter contract.
 *
 * A session is bounded to one workspace (the wall). This router is the single
 * composition of:
 *
 *   1. `runtime.listToolsForWorkspace(workspaceId)` — the bound workspace's
 *      tools (bare) plus identity tools; the engine's reachable universe.
 *   2. `routeToolCall({ identityId, namespacedName, workspaceId, runtime })` —
 *      per-call wall check (the target must be the bound workspace), then
 *      dispatch into a fresh `WorkspaceContext` (or `IdentityContext` for
 *      kernel identity sources).
 *   3. `runWithRequestContext(perCallCtx, ...)` — restamps the AsyncLocalStorage
 *      scope to the ROUTED workspace, NOT the ambient session workspace,
 *      so shared `nb__*` handlers reading `requireWorkspaceId()` see the
 *      correct workspace on a cross-workspace dispatch.
 *
 * The chat engine (`Runtime._chatInner`) is its consumer. It reaches exactly
 * one workspace's tools plus the caller's identity tools — the bound
 * `workspaceId`, never a cross-workspace union. Which of those reachable
 * tools start IMMEDIATELY VISIBLE (the initial active schemas) is a concern of
 * the CALLER, not the router — see `CLAUDE.md` § "Progressive disclosure". The
 * router governs what's REACHABLE; the caller decides what's visible.
 *
 * Trust boundary: `identityId` is captured at construction time from the
 * authenticated request context. The router NEVER accepts a caller-provided
 * identity at execute time — that would defeat the membership gate.
 */

// Imported from the two modules rather than from `../orchestrator/index.ts`:
// the barrel also exports `dispatchUnattended`, which composes THIS router, and
// going through it would close a cycle for no gain.
import { mapOrchestratorErrorToToolResult } from "../orchestrator/error-mapping.ts";
import {
  ConnectorGrantDenied,
  type OrchestratorRuntime,
  type RoutedToolCall,
  routeToolCall,
  UnknownIdentitySource,
} from "../orchestrator/route.ts";
import type { AdminToolCaller } from "../permissions/admin-tools.ts";
import { assertToolAllowed } from "../permissions/assert-tool-allowed.ts";
import type { PermissionOwner } from "../permissions/permission-store.ts";
import { textContent } from "../run/content-helpers.ts";
import {
  isAgentCallable,
  type ToolCall,
  type ToolResult,
  type ToolRouter,
  type ToolSchema,
} from "../run/types.ts";
import { splitInnerToolName } from "../util/tool-name.ts";
import {
  getRequestContext,
  type RequestContext,
  runWithRequestContext,
} from "./request-context.ts";

/**
 * Hook fired BEFORE `source.execute(...)` runs for a workspace-routed call.
 *
 * The chat surface uses this to stamp the dispatch-time `workspaceId`
 * into a per-call audit map; the wrapped sink reads the entry on
 * `tool.progress` / `tool.done` so events attribute back to the routed
 * workspace, not the chat session's focused workspace. Identity-routed
 * calls don't fire the hook — there's no workspace to stamp (the entity
 * carries its own ownership via `canAccess`).
 *
 * Synchronous on purpose: the hook runs in the critical path before
 * `source.execute` is awaited. A long-running hook would gate the
 * dispatch. Callers should write to in-memory bookkeeping only.
 */
export type WorkspaceDispatchHook = (callId: string, wsId: string) => void;

export interface IdentityToolRouterOptions {
  /**
   * Captured at construction; never read from the request context at execute
   * time. The router's purpose is to commit to one identity per instance —
   * see the module doc-comment's trust-boundary note.
   */
  identityId: string;
  /**
   * The session's single workspace (the wall). `availableTools` lists this
   * workspace plus identity tools; `execute` denies any call to another
   * workspace. Captured at construction alongside the identity.
   */
  workspaceId: string;
  /**
   * Narrow runtime surface for `routeToolCall`. The production `Runtime`
   * satisfies this via `getWorkspaceStore` / `getWorkspaceContext` /
   * `getRegistryForWorkspace` / `getIdentitySource` / `getIdentityContext` /
   * `listToolsForWorkspace`.
   */
  runtime: OrchestratorRuntime;
  /** Optional audit-attribution hook. See `WorkspaceDispatchHook`. */
  onWorkspaceDispatch?: WorkspaceDispatchHook;
  /**
   * Which kind of run this router dispatches for, as the admin-tool audit line
   * records it: a chat, an unattended run, or an unattended dispatch. The
   * constructor's caller knows; nothing downstream can tell.
   */
  caller: Extract<AdminToolCaller, "chat" | "task" | "dispatch">;
  /**
   * Narrows what the run may reach: a tool name it rejects is neither listed
   * nor dispatched. The run's
   * `allowedTools`, built by the runtime. Absent means no narrowing.
   */
  isToolAllowed?: (name: string) => boolean;
}

/**
 * Rebuild the per-call context from the ambient one.
 *
 * A workspace route restamps `workspaceId` from the ROUTED namespace rather
 * than ambient state; the wall guarantees that is the same workspace the
 * session is bound to, so this is a re-assertion, not a widening. An
 * identity-routed call keeps the ambient workspace — every kernel identity
 * source (`files__*`, `tasks__*`, `conversations__*`) owns
 * workspace-partitioned data and would otherwise have no workspace in scope
 * even when the chat set one. Workspace model overrides ride along unchanged
 * so session-scoped reads keep working.
 */
function buildPerCallContext(
  outer: RequestContext | undefined,
  routed: RoutedToolCall,
  isToolAllowed: ((name: string) => boolean) | undefined,
): RequestContext {
  const toolLimit = isToolAllowed ?? outer?.isToolAllowed;
  const workspaceId = routed.kind === "workspace" ? routed.context.workspaceId : outer?.workspaceId;
  return {
    identity: outer?.identity ?? null,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(outer?.workspaceModelOverride !== undefined
      ? { workspaceModelOverride: outer.workspaceModelOverride }
      : {}),
    ...(outer?.conversationId !== undefined ? { conversationId: outer.conversationId } : {}),
    // `runId` rides the restamp for the same reason `conversationId` does: it
    // is what correlates a task run's work, and the usage ledger and telemetry
    // read it at tool-dispatch depth. This list is an allowlist — a field not
    // named here is silently absent below the top level, which is how a run's
    // correlation id disappears from everything a tool call records.
    ...(outer?.runId !== undefined ? { runId: outer.runId } : {}),
    // The model the turn runs on rides the restamp so a tool asked what it is
    // running on answers from the run rather than from config.
    ...(outer?.model !== undefined ? { model: outer.model } : {}),
    // The skills the turn composed ride the restamp so `nb__use_skill`, called
    // below the top level, does not deliver one of them a second time.
    ...(outer?.composedSkills !== undefined ? { composedSkills: outer.composedSkills } : {}),
    // `unattended` rides the restamp so a tool dispatched from an unattended
    // run stays walled from the task-authoring surface. Dropping it here
    // would reopen the wall for anything below the top level.
    ...(outer?.unattended !== undefined ? { unattended: outer.unattended } : {}),
    // The run's tool limit rides the restamp so whatever reads on a call's
    // behalf (a tool's resource arguments) reads only what the run could.
    ...(toolLimit ? { isToolAllowed: toolLimit } : {}),
  };
}

/**
 * The refusal code on a dispatch's call to a tool no agent may call: one whose
 * `ui.visibility` lacks `"model"`. The unattended door reads it as a denial.
 */
export const NOT_AGENT_CALLABLE = "tool_not_agent_callable";

/**
 * A source's own tool listing, reconnecting the source once when it cannot
 * answer. `execute` reconnects a source whose connection dropped, and reading
 * the listing first would otherwise refuse the call before that happened;
 * nothing else reconnects a personal connector. Throws when the source still
 * cannot list.
 */
async function listingOf(
  source: RoutedToolCall["source"],
): ReturnType<RoutedToolCall["source"]["tools"]> {
  try {
    return await source.tools();
  } catch (err) {
    if (!(await source.ensureConnected?.())) throw err;
    return source.tools();
  }
}

export class IdentityToolRouter implements ToolRouter {
  private readonly identityId: string;
  private readonly workspaceId: string;
  private readonly runtime: OrchestratorRuntime;
  private readonly onWorkspaceDispatch?: WorkspaceDispatchHook;
  private readonly isToolAllowed?: (name: string) => boolean;
  private readonly caller: IdentityToolRouterOptions["caller"];

  constructor(opts: IdentityToolRouterOptions) {
    // The type system already pins the shape; we only need to catch the
    // construction-time bug (an accidental empty string from a boot path
    // or test fixture). A zero-length id would silently let the router
    // serve "no tools" for every caller — fail loudly instead.
    if (opts.identityId.length === 0) {
      throw new Error("[identity-tool-router] identityId must be a non-empty string");
    }
    this.identityId = opts.identityId;
    this.workspaceId = opts.workspaceId;
    this.caller = opts.caller;
    this.runtime = opts.runtime;
    if (opts.onWorkspaceDispatch) this.onWorkspaceDispatch = opts.onWorkspaceDispatch;
    if (opts.isToolAllowed) this.isToolAllowed = opts.isToolAllowed;
  }

  /**
   * The session's reachable tool surface, as `ToolSchema[]`: the bound
   * workspace's tools (bare) plus the caller's identity tools. This is
   * the engine's reachable universe — a session reaches exactly one workspace.
   */
  async availableTools(): Promise<ToolSchema[]> {
    const tools = await this.runtime.listToolsForWorkspace(this.workspaceId, this.identityId);
    const allowed = this.isToolAllowed;
    return allowed ? tools.filter((t) => allowed(t.name)) : tools;
  }

  /**
   * For a personal-connector name that did not route, the runtime's answer when
   * it names one of the caller's own plugins turned off here: what reaches the
   * model is then how to ask for it, not "no such source".
   */
  private async pluginGuidance(err: unknown, call: ToolCall): Promise<string | null> {
    if (!(err instanceof ConnectorGrantDenied || err instanceof UnknownIdentitySource)) return null;
    return (
      (await this.runtime.ungrantedPluginGuidance?.(
        this.identityId,
        this.workspaceId,
        call.name,
      )) ?? null
    );
  }

  /**
   * Route + dispatch a tool call.
   *
   * Every name is bare `<source>__<tool>`; the source segment picks the door.
   * A kernel identity source or the `my_` personal-connector marker routes to
   * the identity source named; anything else routes through `routeToolCall`
   * into the session's own workspace, which was membership-validated when the
   * session was established. Both arms restamp the AsyncLocalStorage `RequestContext`
   * with the ROUTED scope before `source.execute(...)` so the dispatched
   * handler sees the right `WorkspaceContext` regardless of what the
   * ambient (session-level) scope is.
   *
   * Orchestrator errors are caught and rendered as `isError: true`
   * results via `mapOrchestratorErrorToToolResult`. Non-orchestrator
   * errors propagate to the engine's `run.error` path.
   */
  async execute(call: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
    if (this.isToolAllowed && !this.isToolAllowed(call.name)) {
      return {
        content: textContent(`${call.name} is not in this run's allowed tools.`),
        isError: true,
      };
    }

    let routed: RoutedToolCall;
    try {
      routed = await routeToolCall({
        identityId: this.identityId,
        namespacedName: call.name,
        workspaceId: this.workspaceId,
        runtime: this.runtime,
      });
    } catch (err) {
      return mapOrchestratorErrorToToolResult(err, call.name, await this.pluginGuidance(err, call));
    }

    if (routed.kind === "workspace" && this.onWorkspaceDispatch) {
      this.onWorkspaceDispatch(call.id, routed.context.workspaceId);
    }

    // `routed.toolName` is the inner `<source>__<tool>` form (the namespace
    // primitive only strips the `ws_<id>-` prefix). `ToolSource.execute` takes
    // the bare local tool name (no source prefix), decomposed through the one
    // grammar every door shares (`src/util/tool-name.ts`).
    const { sourcePrefix, bareToolName } = splitInnerToolName(routed.toolName);

    const notCallable = await this.dispatchVisibilityDenial(routed, call.name);
    if (notCallable) return notCallable;

    const denied =
      (await this.connectorPermissionDenial(routed, sourcePrefix, bareToolName)) ??
      (await this.connectorAdminDenial(routed, sourcePrefix, bareToolName, call.input));
    if (denied) return denied;

    // Restamp the per-call workspace from the ROUTED namespace, not ambient
    // state.
    const outer = getRequestContext();
    const perCallCtx = buildPerCallContext(outer, routed, this.isToolAllowed);
    return runWithRequestContext(perCallCtx, () =>
      routed.source.execute(bareToolName, call.input, signal),
    );
  }

  /**
   * A dispatch's half of tool visibility (`toolVisibility`, `src/run/types.ts`):
   * refuse a tool whose visibility lacks `"model"`, or that the routed source
   * does not list, before any gate runs and before the source is called.
   *
   * A run needs no check here. Its calls were held to its own listing before
   * they reached this router (`src/execution/tool-projection.ts`). A dispatch
   * builds no listing and names its tool from stored configuration, so this is
   * the one place its tool's visibility can be read. The listing is the routed
   * source's, as it is at the `/mcp` door (`assertAgentMayCall`).
   *
   * The two refusals differ on purpose. A listed tool that only its app's view
   * calls is a denial: nothing changes until the configuration does. A tool the
   * source does not list, or a source that cannot list, is an error without a
   * refusal code, so the caller's retry policy applies: a source that is
   * restarting lists nothing for a moment, and that must not end a delivery.
   * A source that is down is reconnected before it is given up on
   * (`listingOf`).
   */
  private async dispatchVisibilityDenial(
    routed: RoutedToolCall,
    name: string,
  ): Promise<ToolResult | null> {
    if (this.caller !== "dispatch") return null;
    let listed: Awaited<ReturnType<RoutedToolCall["source"]["tools"]>>;
    try {
      listed = await listingOf(routed.source);
    } catch {
      return {
        content: textContent(
          `${name} was not called: its server could not list its tools, so who may call it cannot be read.`,
        ),
        isError: true,
      };
    }
    const tool = listed.find((t) => t.name === routed.toolName);
    if (tool === undefined) {
      return {
        content: textContent(
          `${name} was not called: its server does not list it, so who may call it cannot be read.`,
        ),
        isError: true,
      };
    }
    if (isAgentCallable(tool)) return null;
    return {
      content: textContent(
        `${name} is called only by its app's view. It cannot be called unattended.`,
      ),
      isError: true,
      structuredContent: { error: NOT_AGENT_CALLABLE },
    };
  }

  /**
   * Per-tool `disallow` gate, returning the denial result when the tool's policy
   * is `disallow`, else `null`. Runs after routing, before `source.execute`.
   *
   * The policy owner comes from routing, never re-inferred here:
   *   - **Workspace tool** — the focused workspace (`routed.context.workspaceId`),
   *     just like the REST registry and `/mcp` doors.
   *   - **Personal connector** — the owner, stamped on the identity route as
   *     `policyOwner` (the SAME policy the workspace door consults when the
   *     connector runs at home), so a granted connector is never MORE capable in
   *     a shared room than at home.
   *
   * Kernel identity sources have no `policyOwner` and pass through (`null`).
   */
  private async connectorPermissionDenial(
    routed: RoutedToolCall,
    sourcePrefix: string,
    bareToolName: string,
  ): Promise<ToolResult | null> {
    const permissionStore = this.runtime.getPermissionStore?.();
    if (!permissionStore) return null;
    const owner: PermissionOwner | undefined =
      routed.kind === "workspace"
        ? { scope: "workspace", wsId: routed.context.workspaceId }
        : routed.policyOwner;
    if (!owner) return null;
    return assertToolAllowed(permissionStore, owner, sourcePrefix, bareToolName);
  }

  /**
   * Connector gate (`lifecycle` handlers, `adminTools`), beside the
   * `disallow` gate. Only a workspace route is checked: a personal connector acts on its owner's own
   * account, and a kernel identity source keeps its own gates.
   *
   * The principal is the router's own `identityId` — the chat user, a
   * task's owner, or an unattended dispatch's principal — the identity
   * the wall already commits this router to, not whatever is ambient.
   */
  private async connectorAdminDenial(
    routed: RoutedToolCall,
    sourcePrefix: string,
    bareToolName: string,
    input: Record<string, unknown>,
  ): Promise<ToolResult | null> {
    if (routed.kind !== "workspace" || !this.runtime.connectorAdminDenial) return null;
    return this.runtime.connectorAdminDenial(
      routed.context.workspaceId,
      { id: this.identityId },
      sourcePrefix,
      bareToolName,
      { input, caller: this.caller },
    );
  }
}
