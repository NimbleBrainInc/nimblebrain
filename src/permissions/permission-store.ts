import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeJsonAtomic } from "../util/atomic-json.ts";
import { assertWorkspaceRootExists, WorkspaceContext } from "../workspace/context.ts";
import { keyedChain } from "../workspace/serialize.ts";
import { WORKSPACE_ID_RE } from "../workspace/workspace-store.ts";

/**
 * Per-tool permission policies for installed connectors. Stored
 * separately for each scope:
 *
 *   user scope:      <workDir>/users/<userId>/permissions.json
 *   workspace scope: <workDir>/workspaces/<wsId>/permissions.json
 *
 * Schema:
 *   {
 *     connectors: { <serverName>: { tools: { <toolName>: "allow" | "disallow" } } },
 *     grants:     { <serverName>: [ <wsId>, ... ] },
 *     pluginGrants: { <name@catalog>: [ <wsId>, ... ] }
 *   }
 *
 * Default policy: tools not present in the store are treated as "allow".
 * This is the "trust by default, tighten as needed" model — friction
 * kills adoption, and the platform's role-based admin controls are the
 * primary security boundary. Per-tool deny is for niche cases (operator
 * wants to forbid a specific destructive tool while keeping the rest of
 * the connector functional).
 *
 * The `grants` block is the opposite posture — deny-by-default. It records
 * personal-connector grants: which workspaces a user has explicitly
 * allowed one of their own personal connectors to be used inside. It only
 * ever lives in a *user*-scope record (a grant is the granting user's, and
 * revoking it is theirs). Absence of a grant means "not granted" — the
 * dispatch-time check fails closed uniformly, in every workspace including one
 * the user alone belongs to — no free-at-home. The store is a dumb ledger; it
 * faithfully records whatever grant it is handed. `pluginGrants` is the same
 * for a personal plugin that has no connector to grant.
 *
 * Future expansion (see WORKSPACE_SECRETS_BROKER_SPEC): "needs_approval"
 * as a third state once the agent-pause-and-confirm flow lands.
 */

export type ToolPolicy = "allow" | "disallow";

/**
 * The single "is this tool blocked?" predicate. An absent policy is the default
 * (`allow`). Centralizing it keeps the dispatch gate (`assertToolAllowed`) and
 * the surfacing filter agreeing by construction — and means a future
 * `needs_approval` third state (see above) is classified in one place, not two.
 */
export function isDisallowed(policy: ToolPolicy | undefined): boolean {
  return policy === "disallow";
}

export interface ConnectorPermissions {
  tools?: Record<string, ToolPolicy>;
}

/** Personal-connector grants: connector serverName → the workspace ids it may be used in. */
export type ConnectorGrants = Record<string, string[]>;

/** Grants of personal plugins with no connection: plugin address → workspace ids. */
export type PluginGrants = Record<string, string[]>;

export interface PermissionsRecord {
  connectors: Record<string, ConnectorPermissions>;
  grants?: ConnectorGrants;
  pluginGrants?: PluginGrants;
}

type GrantKind = "grants" | "pluginGrants";

/**
 * Whether a grant may still be stored, asked as it is written and with no other
 * write of the record running: what its caller checked earlier may have ended.
 * It must not write the record itself, which would wait on this write.
 */
export type GrantCheck = () => Promise<boolean>;

const ID_RE = /^[a-z0-9_-]{1,128}$/i;
/** A plugin's address, `name@catalog`. */
const ADDRESS_RE = /^[^\s@][^\s]{0,254}@[^\s@]{1,128}$/;

const recordWrites = keyedChain();

/** A stored record; a missing or malformed `connectors` reads as empty and costs no grant. */
function parseRecord(content: string): PermissionsRecord {
  const parsed = JSON.parse(content) as PermissionsRecord;
  if (parsed.connectors && typeof parsed.connectors === "object") return parsed;
  return { ...parsed, connectors: {} };
}

/** Remove one grant in place, pruning what it empties. Returns whether it was there. */
function dropGrant(
  record: PermissionsRecord,
  kind: GrantKind,
  name: string,
  wsId: string,
): boolean {
  const grants = record[kind];
  const existing = grants?.[name];
  if (!grants || !existing?.includes(wsId)) return false;
  const remaining = existing.filter((id) => id !== wsId);
  if (remaining.length > 0) grants[name] = remaining;
  else delete grants[name];
  if (Object.keys(grants).length === 0) delete record[kind];
  return true;
}

/**
 * File-backed permission store. One instance is shared across user-scope
 * and workspace-scope writes — the constructor takes the work directory
 * and methods accept either `{ scope: "user", userId }` or
 * `{ scope: "workspace", wsId }` to address the right file.
 */
export class PermissionStore {
  private workDir: string;

  constructor(workDir: string) {
    this.workDir = workDir;
  }

  /**
   * Look up the policy for a single tool. Returns "allow" when no policy
   * is recorded (default) — callers don't need to handle null.
   */
  async get(owner: PermissionOwner, serverName: string, toolName: string): Promise<ToolPolicy> {
    const record = await this.load(owner);
    const tool = record?.connectors[serverName]?.tools?.[toolName];
    return tool === "disallow" ? "disallow" : "allow";
  }

  /** Read all tool policies for a single connector. */
  async getConnector(
    owner: PermissionOwner,
    serverName: string,
  ): Promise<Record<string, ToolPolicy>> {
    const record = await this.load(owner);
    return record?.connectors[serverName]?.tools ?? {};
  }

  /**
   * Merge a partial map of tool policies into the connector's record.
   * Tools omitted from the input remain unchanged. Setting a tool to
   * "allow" deletes its entry (default state) so the file stays small.
   */
  async setConnector(
    owner: PermissionOwner,
    serverName: string,
    tools: Record<string, ToolPolicy>,
  ): Promise<void> {
    await this.exclusive(owner, async () => {
      const record = (await this.load(owner)) ?? { connectors: {} };
      const existing = record.connectors[serverName]?.tools ?? {};
      const merged: Record<string, ToolPolicy> = { ...existing };
      for (const [name, policy] of Object.entries(tools)) {
        if (policy === "allow") {
          delete merged[name];
        } else {
          merged[name] = policy;
        }
      }
      if (Object.keys(merged).length === 0) {
        delete record.connectors[serverName];
      } else {
        record.connectors[serverName] = { tools: merged };
      }
      await this.save(owner, record);
    });
  }

  /** Drop all tool policies for a connector (e.g., on uninstall). */
  async deleteConnector(owner: PermissionOwner, serverName: string): Promise<void> {
    await this.exclusive(owner, async () => {
      const record = await this.load(owner);
      if (!record?.connectors[serverName]) return;
      delete record.connectors[serverName];
      await this.save(owner, record);
    });
  }

  // ── personal-connector grants ─────────────────────────────────
  //
  // A grant is always the granting user's, so these methods take a bare
  // `userId` and address the user-scope record directly — there is no
  // workspace-scope grant. Reads fail closed (deny / empty) on any
  // malformed input; writes are strict (throw) so a bad serverName or
  // target wsId never lands a junk record in the ledger.

  /**
   * Is `serverName` (a personal connector) granted for use inside the
   * workspace `wsId`? The dispatch-time check — returns false
   * (deny) when no grant is recorded or any input is malformed.
   */
  async isConnectorGranted(userId: string, serverName: string, wsId: string): Promise<boolean> {
    if (!ID_RE.test(serverName) || !WORKSPACE_ID_RE.test(wsId)) return false;
    const grants = await this.getConnectorGrants(userId, serverName);
    return grants.includes(wsId);
  }

  /**
   * The workspace ids a user has granted a personal connector to.
   * Empty when none — never null.
   */
  async getConnectorGrants(userId: string, serverName: string): Promise<string[]> {
    const record = await this.load({ scope: "user", userId });
    return record?.grants?.[serverName] ?? [];
  }

  /**
   * All of a user's personal-connector grants — `serverName → granted workspace
   * ids` — in one file load. The by-user read for "list my connectors and where
   * each is granted" (avoids an N+1 of `getConnectorGrants` per connector).
   */
  async listConnectorGrants(userId: string): Promise<ConnectorGrants> {
    const record = await this.load({ scope: "user", userId });
    return record?.grants ?? {};
  }

  /**
   * The connector names a user has granted to a specific workspace — the
   * surfacing read (one file load; "which of my personal connectors may this workspace
   * see"). Empty when none; fails closed (empty) on a malformed `wsId`.
   */
  async connectorsGrantedTo(userId: string, wsId: string): Promise<string[]> {
    if (!WORKSPACE_ID_RE.test(wsId)) return [];
    const record = await this.load({ scope: "user", userId });
    const grants = record?.grants;
    if (!grants) return [];
    return Object.entries(grants)
      .filter(([, wsIds]) => wsIds.includes(wsId))
      .map(([connector]) => connector);
  }

  /**
   * Grant a personal connector for use inside a workspace (any workspace,
   * including the user's own personal one).
   * Idempotent — re-granting an existing (connector, workspace) is a no-op.
   * Throws on a malformed serverName or target wsId (strict write).
   * Returns whether the stored grants changed.
   */
  async grantConnector(
    userId: string,
    serverName: string,
    wsId: string,
    admits?: GrantCheck,
  ): Promise<boolean> {
    if (!ID_RE.test(serverName)) throw new Error(`Invalid connector name: ${serverName}`);
    return this.addGrant(userId, "grants", serverName, wsId, admits);
  }

  /**
   * Revoke a personal connector's grant for a workspace.
   * Idempotent. Prunes the connector key when its last grant is removed
   * and the `grants` block when it empties, so the file stays small.
   * Returns whether the stored grants changed.
   */
  async revokeConnector(userId: string, serverName: string, wsId: string): Promise<boolean> {
    return this.removeGrant(userId, "grants", serverName, wsId);
  }

  // ── grants of a plugin that has no connection ─────────────────
  //
  // A grant is per plugin (ADR-0069). A plugin's connections carry it where it
  // has any; one that brings only skills has none, so its grant is stored under
  // its address. `personalPluginGranted` is the rule that reads the two.

  /** The workspaces a user turned the plugin at `address` on in, by address. */
  async getPluginGrants(userId: string, address: string): Promise<string[]> {
    return (await this.load({ scope: "user", userId }))?.pluginGrants?.[address] ?? [];
  }

  /** Every such grant of a user, `address → workspace ids`, in one file load. */
  async listPluginGrants(userId: string): Promise<PluginGrants> {
    return (await this.load({ scope: "user", userId }))?.pluginGrants ?? {};
  }

  /** Turn a plugin that has no connection on in a workspace. As `grantConnector`. */
  async grantPlugin(
    userId: string,
    address: string,
    wsId: string,
    admits?: GrantCheck,
  ): Promise<boolean> {
    if (!ADDRESS_RE.test(address)) throw new Error(`Invalid plugin address: ${address}`);
    return this.addGrant(userId, "pluginGrants", address, wsId, admits);
  }

  /** Turn it off again. As `revokeConnector`. */
  async revokePlugin(userId: string, address: string, wsId: string): Promise<boolean> {
    return this.removeGrant(userId, "pluginGrants", address, wsId);
  }

  /**
   * End every grant a user made to `wsId`, of connectors and plugins: a grant
   * ends when its owner leaves the workspace (ADR-0069), so coming back turns
   * nothing on. `leave` removes the seat before another write of the record
   * runs, so a grant in flight either lands first and ends here, or finds the
   * seat gone ({@link GrantCheck}).
   */
  async revokeWorkspace<T>(userId: string, wsId: string, leave: () => Promise<T>): Promise<T> {
    const owner: PermissionOwner = { scope: "user", userId };
    return this.exclusive(owner, async () => {
      const record = await this.load(owner);
      if (record) {
        let changed = false;
        for (const kind of ["grants", "pluginGrants"] as const) {
          for (const name of Object.keys(record[kind] ?? {})) {
            changed = dropGrant(record, kind, name, wsId) || changed;
          }
        }
        if (changed) await this.save(owner, record);
      }
      return leave();
    });
  }

  /**
   * Both kinds of a user's grants, read synchronously because the per-run
   * skill pool (`Runtime.loadConversationSkills`) is.
   */
  grantsNow(userId: string): { connectors: ConnectorGrants; plugins: PluginGrants } {
    const path = this.permissionPath({ scope: "user", userId });
    let record: PermissionsRecord | null = null;
    try {
      if (path) record = parseRecord(readFileSync(path, "utf-8"));
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    return { connectors: record?.grants ?? {}, plugins: record?.pluginGrants ?? {} };
  }

  // ── internals ─────────────────────────────────────────────────

  private addGrant(
    userId: string,
    kind: GrantKind,
    name: string,
    wsId: string,
    admits?: GrantCheck,
  ): Promise<boolean> {
    if (!WORKSPACE_ID_RE.test(wsId)) throw new Error(`Invalid workspace id: ${wsId}`);
    const owner: PermissionOwner = { scope: "user", userId };
    return this.exclusive(owner, async () => {
      if (admits && !(await admits())) return false;
      const record = (await this.load(owner)) ?? { connectors: {} };
      const grants = record[kind] ?? {};
      const existing = grants[name] ?? [];
      if (existing.includes(wsId)) return false;
      grants[name] = [...existing, wsId];
      record[kind] = grants;
      await this.save(owner, record);
      return true;
    });
  }

  private removeGrant(
    userId: string,
    kind: GrantKind,
    name: string,
    wsId: string,
  ): Promise<boolean> {
    // No name or workspace-id guard here (unlike `addGrant`): a malformed key
    // can never be in a strictly-written ledger, so revoking one is a no-op.
    const owner: PermissionOwner = { scope: "user", userId };
    return this.exclusive(owner, async () => {
      const record = await this.load(owner);
      if (!record || !dropGrant(record, kind, name, wsId)) return false;
      await this.save(owner, record);
      return true;
    });
  }

  /**
   * Run one read-through-write of an owner's record at a time: the record is
   * replaced whole, so two overlapping writes would each persist their own
   * read, and a policy write could bring back a grant just revoked.
   */
  private exclusive<T>(owner: PermissionOwner, task: () => Promise<T>): Promise<T> {
    return recordWrites.run(this.permissionPath(owner) ?? "", task);
  }

  private async load(owner: PermissionOwner): Promise<PermissionsRecord | null> {
    const path = this.permissionPath(owner);
    if (!path) return null;
    try {
      const content = await readFile(path, "utf-8");
      return parseRecord(content);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  private async save(owner: PermissionOwner, record: PermissionsRecord): Promise<void> {
    const path = this.permissionPath(owner);
    if (!path) throw new Error("Invalid permission owner");
    const dir = dirname(path);
    // `permissions.json` sits at the workspace root for the workspace arm, so
    // this mkdir would create the workspace itself. The user arm addresses
    // `users/<id>/` and passes. See `assertWorkspaceRootExists`.
    assertWorkspaceRootExists(dir);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    await writeJsonAtomic(path, record);
  }

  private permissionPath(owner: PermissionOwner): string | null {
    if (owner.scope === "user") {
      if (!ID_RE.test(owner.userId)) return null;
      return join(this.workDir, "users", owner.userId, "permissions.json");
    }
    // Workspace branch validates against the strict `WORKSPACE_ID_RE`
    // (`ws_<16-hex>`), not the laxer local `ID_RE`. Reason: the path is
    // built through `WorkspaceContext`, which enforces `WORKSPACE_ID_RE`
    // at construction. If we let a wsId pass the local guard but fail
    // the context's, this function would throw instead of returning
    // null — silently tightening the "null on malformed" contract.
    // Production wsIds always come from `WorkspaceStore.create` which
    // also enforces `WORKSPACE_ID_RE`, so this guard is defense in
    // depth against a future caller that bypasses the store.
    if (!WORKSPACE_ID_RE.test(owner.wsId)) return null;
    return new WorkspaceContext({ wsId: owner.wsId, workDir: this.workDir }).getDataPath(
      "root",
      "permissions.json",
    );
  }
}

export type PermissionOwner =
  | { scope: "user"; userId: string }
  | { scope: "workspace"; wsId: string };
