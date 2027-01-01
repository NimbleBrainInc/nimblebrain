import { readFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { serverNameFromRef } from "../connectors/runtime/paths.ts";
import type { ConnectorRef } from "../connectors/runtime/types.ts";
import type { GrantCheck } from "../permissions/permission-store.ts";
import type { InstalledPluginRecord } from "../plugins/installed/record.ts";
import { writeJsonAtomic } from "../util/atomic-json.ts";
import { serializePerPerson } from "../workspace/serialize.ts";
import { WORKSPACE_ID_RE } from "../workspace/workspace-store.ts";
import { IdentityContext } from "./context.ts";

/**
 * Per-user connector install record — the identity-plane analog of the
 * `connectors[]` slice of `workspace.json`.
 *
 * A personal connector is a remote MCP connection a user installs on their
 * own identity (Gmail / Granola / Composio / …), reachable across every
 * workspace they belong to and grantable into shared rooms. Its *metadata*
 * — what to start (URL, transport, UI, connector-skill overlays) — lives
 * here, at `users/<userId>/connectors.json`. Its *credentials* live
 * separately, in the credential store at user scope (the
 * `WorkspaceOAuthProvider` `{ type: "user" }` arm), mirroring the workspace
 * split (metadata in `workspace.json`, secrets in the store at workspace
 * scope).
 *
 * Ownership is **structural**: a ref stored here is user-owned by virtue of
 * its location, not a field on the ref. Refs carry no `oauthScope` — the
 * `ConnectorRef` union has no `"user"` scope value, and a `"workspace"`
 * scope would be meaningless off any workspace. The source
 * holder that reads this record constructs a `{ type: "user" }` OAuth provider
 * because the ref came from `connectors.json`, not from any workspace.
 *
 * Storage discipline mirrors `WorkspaceStore`: read-modify-write with an
 * atomic (`rename(2)`) commit via `writeJsonAtomic`. Every write holds the
 * person's chain (`serializePerPerson`) across its read, so a connector write
 * and a plugin-record write to one record never lose each other.
 */

const RECORD_VERSION = 1 as const;
const RECORD_FILENAME = "connectors.json";

/**
 * On-disk shape of `users/<userId>/connectors.json`. `version` is reserved
 * for a future record migration; only `1` exists today.
 */
interface IdentityConnectorRecord {
  version: typeof RECORD_VERSION;
  connectors: ConnectorRef[];
  /** The plugins installed on this identity from a catalog, in install order (ADR-0077). */
  plugins?: InstalledPluginRecord[];
}

/** What a person's record holds, each array present. */
export interface IdentityConnectors {
  connectors: ConnectorRef[];
  plugins: InstalledPluginRecord[];
}

function parseRecord(content: string): IdentityConnectors {
  const record = JSON.parse(content) as IdentityConnectorRecord;
  return {
    connectors: Array.isArray(record.connectors) ? record.connectors : [],
    plugins: Array.isArray(record.plugins) ? record.plugins : [],
  };
}

/** The record on in `grantedIn`, with no list when that is nowhere. */
function withGrants(record: InstalledPluginRecord, grantedIn: string[]): InstalledPluginRecord {
  const { grantedIn: _, ...rest } = record;
  return grantedIn.length > 0 ? { ...rest, grantedIn } : rest;
}

export class IdentityConnectorStore {
  readonly #workDir: string;

  constructor(opts: { workDir: string }) {
    if (typeof opts.workDir !== "string" || opts.workDir.length === 0) {
      throw new Error(`[identity-connector-store] workDir is required (got "${opts.workDir}")`);
    }
    this.#workDir = opts.workDir;
  }

  /**
   * Absolute path to a user's connector record. Routes through
   * `IdentityContext`, so the `userId` is traversal-validated before it
   * reaches the filesystem — the single typed access path for
   * `users/<userId>/...`.
   */
  #recordPath(userId: string): string {
    return new IdentityContext({ userId, workDir: this.#workDir }).getDataPath(
      "root",
      RECORD_FILENAME,
    );
  }

  /**
   * Every connector installed on this identity, in install order. Returns
   * `[]` when the user has no record yet (the file is absent) — an
   * uninstalled identity is indistinguishable from an empty one, by design.
   */
  async list(userId: string): Promise<ConnectorRef[]> {
    return (await this.#read(userId)).connectors;
  }

  /** The plugins installed on this identity from a catalog, in install order. */
  async listPlugins(userId: string): Promise<InstalledPluginRecord[]> {
    return (await this.#read(userId)).plugins;
  }

  /**
   * The connectors and plugins together, read synchronously because the per-run
   * skill pool (`Runtime.loadConversationSkills`) is.
   */
  readNow(userId: string): IdentityConnectors {
    try {
      return parseRecord(readFileSync(this.#recordPath(userId), "utf-8"));
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { connectors: [], plugins: [] };
      throw err;
    }
  }

  /**
   * Write one plugin's record: replace the record of the same address in place
   * (an update keeps its install order), else append it.
   */
  putPlugin(userId: string, record: InstalledPluginRecord): Promise<void> {
    return serializePerPerson(userId, async () => {
      const { connectors, plugins } = await this.#read(userId);
      const i = plugins.findIndex((p) => p.address === record.address);
      // The stored grants, never the caller's copy: they may have changed since.
      const { grantedIn: _, ...rest } = record;
      const next = withGrants(rest, plugins[i]?.grantedIn ?? []);
      if (i >= 0) plugins[i] = next;
      else plugins.push(next);
      await this.#write(userId, connectors, plugins);
    });
  }

  /**
   * Turn the plugin at `address` on or off in `wsId`, on its record
   * (`InstalledPluginRecord.grantedIn`). Turning on asks `admits` as it writes.
   * `refused` when `admits` says no or the plugin is not installed.
   */
  setPluginGrant(
    userId: string,
    address: string,
    wsId: string,
    on: boolean,
    admits: GrantCheck = async () => true,
  ): Promise<"changed" | "unchanged" | "refused"> {
    if (!WORKSPACE_ID_RE.test(wsId)) throw new Error(`Invalid workspace id: ${wsId}`);
    return serializePerPerson(userId, async () => {
      const { connectors, plugins } = await this.#read(userId);
      const i = plugins.findIndex((p) => p.address === address);
      const record = plugins[i];
      if (!record) return "refused";
      const current = record.grantedIn ?? [];
      if (current.includes(wsId) === on) return "unchanged";
      if (on && !(await admits())) return "refused";
      plugins[i] = withGrants(
        record,
        on ? [...current, wsId] : current.filter((id) => id !== wsId),
      );
      await this.#write(userId, connectors, plugins);
      return "changed";
    });
  }

  /**
   * Turn every plugin off in `wsId`, then run `leave`, which removes the
   * person's seat there, before another write of the record runs. As
   * `PermissionStore.revokeWorkspace`, for the grants this record holds.
   */
  revokeWorkspace<T>(userId: string, wsId: string, leave: () => Promise<T>): Promise<T> {
    return serializePerPerson(userId, async () => {
      const { connectors, plugins } = await this.#read(userId);
      if (plugins.some((p) => p.grantedIn?.includes(wsId))) {
        const next = plugins.map((p) =>
          withGrants(
            p,
            (p.grantedIn ?? []).filter((id) => id !== wsId),
          ),
        );
        await this.#write(userId, connectors, next);
      }
      return leave();
    });
  }

  /** Remove one plugin's record. Returns whether one was there. */
  removePlugin(userId: string, address: string): Promise<boolean> {
    return serializePerPerson(userId, async () => {
      const current = await this.#read(userId);
      const plugins = current.plugins.filter((p) => p.address !== address);
      if (plugins.length === current.plugins.length) return false;
      await this.#write(userId, current.connectors, plugins);
      return true;
    });
  }

  /**
   * The user's record. Absent reads as empty, an uninstalled identity being
   * indistinguishable from an empty one by design. A record missing an array
   * (hand-edited, partial) reads that array as empty; a JSON *syntax* error
   * propagates, since a corrupt record is a real fault the caller must see.
   */
  async #read(userId: string): Promise<IdentityConnectors> {
    let content: string;
    try {
      content = await readFile(this.#recordPath(userId), "utf-8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { connectors: [], plugins: [] };
      throw err;
    }
    return parseRecord(content);
  }

  /**
   * The connector with the given `serverName`, or `null`. `serverName` is the
   * lifecycle/route key (`serverNameFromRef`), the same key install stamps and
   * dispatch resolves on.
   */
  async get(userId: string, serverName: string): Promise<ConnectorRef | null> {
    const connectors = await this.list(userId);
    return connectors.find((ref) => serverNameFromRef(ref) === serverName) ?? null;
  }

  /**
   * Upsert a connector by `serverName`: replace an existing entry with the
   * same server, else append. Keeping the record a set keyed by `serverName`
   * (at most one ref per server) is the invariant `get` and the source holder
   * rely on; a re-install therefore updates in place (and moves the entry to
   * the end). Returns the new list.
   */
  add(userId: string, ref: ConnectorRef): Promise<ConnectorRef[]> {
    const serverName = serverNameFromRef(ref);
    return serializePerPerson(userId, async () => {
      const { connectors: current, plugins } = await this.#read(userId);
      const next = current.filter((r) => serverNameFromRef(r) !== serverName);
      next.push(ref);
      await this.#write(userId, next, plugins);
      return next;
    });
  }

  /**
   * Rewrite the connector with the given `serverName` in place, keeping its
   * position. `fn` sees the stored ref; returning null leaves the record
   * untouched. Returns whether a ref was rewritten.
   */
  replace(
    userId: string,
    serverName: string,
    fn: (ref: ConnectorRef) => ConnectorRef | null,
  ): Promise<boolean> {
    return serializePerPerson(userId, async () => {
      const { connectors, plugins } = await this.#read(userId);
      const i = connectors.findIndex((r) => serverNameFromRef(r) === serverName);
      const current = connectors[i];
      if (!current) return false;
      const next = fn(current);
      if (!next) return false;
      const updated = [...connectors];
      updated[i] = next;
      await this.#write(userId, updated, plugins);
      return true;
    });
  }

  /**
   * Remove the connector with the given `serverName`. Returns `true` if one
   * was removed, `false` if no such connector existed (idempotent
   * uninstall — a no-op is not an error).
   */
  remove(userId: string, serverName: string): Promise<boolean> {
    return serializePerPerson(userId, async () => {
      const { connectors: current, plugins } = await this.#read(userId);
      const next = current.filter((r) => serverNameFromRef(r) !== serverName);
      if (next.length === current.length) return false;
      await this.#write(userId, next, plugins);
      return true;
    });
  }

  async #write(
    userId: string,
    connectors: ConnectorRef[],
    plugins: InstalledPluginRecord[],
  ): Promise<void> {
    const path = this.#recordPath(userId);
    // The user root may not exist yet (a fresh identity that has only ever
    // installed connectors). `recursive: true` is idempotent when it does.
    await mkdir(dirname(path), { recursive: true });
    const record: IdentityConnectorRecord = {
      version: RECORD_VERSION,
      connectors,
      ...(plugins.length > 0 ? { plugins } : {}),
    };
    await writeJsonAtomic(path, record);
  }
}
