/**
 * What every kernel tool needs of its caller (ADR-0092).
 *
 * The table below lists every tool, action and case of every source the kernel
 * serves in-process, with its answer. It is compared with what each tool
 * declares (`KernelTool.requires`), so adding a tool, an action or a case, or
 * changing an answer, changes this file in the same PR.
 *
 * A row reads `<source>__<tool> [<action>[/<case>]]`. The vocabulary is
 * `KernelRequirement` (`src/permissions/kernel-requirement.ts`).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoopEventSink } from "../../../src/adapters/noop-events.ts";
import { isToolVisibleToRole } from "../../../src/config/features.ts";
import type { UserIdentity } from "../../../src/identity/provider.ts";
import { resolvePollConfig } from "../../../src/notifications/poll-config.ts";
import {
  type DoorCaller,
  type KernelRequirement,
  kernelToolDenial,
  meets,
  refusedAtDoor,
  requirementRows,
  type ToolRequirements,
} from "../../../src/permissions/kernel-requirement.ts";
import { createPlatformSources } from "../../../src/platform/index.ts";
import type { Runtime } from "../../../src/runtime/runtime.ts";
import {
  defineInProcessApp,
  kernelToolAnswersPerAction,
  kernelToolRequirements,
} from "../../../src/tools/in-process-app.ts";
import { ToolRegistry } from "../../../src/tools/registry.ts";
import { createSystemTools } from "../../../src/tools/system-tools.ts";
import type { ToolSource } from "../../../src/tools/types.ts";
import type { ManageUsersContext } from "../../../src/tools/user-tools.ts";
import type { ManageWorkspacesContext } from "../../../src/tools/workspace-mgmt-tools.ts";
import { isWorkspaceOptional } from "../../../src/tools/workspace-optional.ts";
import type { Workspace } from "../../../src/workspace/types.ts";

// What reading and writing a skill need, by the tier its file sits in.
const SKILL_READ = { org: "caller", workspace: "seat", user: "caller", provided: "caller" };
const SKILL_HISTORY = {
  org: "caller",
  workspace: "seat",
  user: "caller",
  provided: "nobody",
  managed: "nobody",
};
const SKILL_WRITE = {
  org: "org-admin",
  workspace: "workspace:manage",
  user: "caller",
  provided: "nobody",
  managed: "nobody",
};

function rows(tool: string, cases: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(cases).map(([k, v]) => [`${tool} ${k}`, v]));
}

const EXPECTED: Record<string, string> = {
  // ── nb: the caller's own settings and what the instance is ──────────
  nb__get_config: "caller",
  nb__set_preferences: "caller",
  nb__workspace_info: "caller",
  nb__about: "caller",
  // ── nb: org governance ──────────────────────────────────────────────
  nb__set_model_config: "org-admin",
  nb__set_telemetry: "org-admin",
  // ── nb: reads of the workspace the call is in ───────────────────────
  nb__list_artifacts: "seat",
  nb__read_artifact: "seat",
  nb__briefing: "seat",
  nb__conversation_starters: "seat",
  nb__open_app: "seat",
  nb__search: "seat",
  nb__read_resource: "seat",
  "nb__status jobs": "org-admin",
  "nb__status other": "seat",
  nb__use_skill: "seat",
  nb__request_plugin: "seat",
  // ── nb__manage_users ────────────────────────────────────────────────
  "nb__manage_users create": "org-admin",
  "nb__manage_users update": "org-admin",
  "nb__manage_users delete": "org-admin",
  "nb__manage_users restore": "org-admin",
  "nb__manage_users list": "org-admin",
  // ── nb__manage_workspaces ───────────────────────────────────────────
  "nb__manage_workspaces create": "org-admin",
  "nb__manage_workspaces update/connectors": "org-admin",
  "nb__manage_workspaces update/rename": "org-admin-or-manage",
  "nb__manage_workspaces delete": "org-admin",
  "nb__manage_workspaces list": "org-admin",
  "nb__manage_workspaces list_deleted": "org-admin",
  "nb__manage_workspaces restore": "org-admin",
  "nb__manage_workspaces purge": "org-admin",
  "nb__manage_workspaces add_member": "org-admin-or-manage",
  "nb__manage_workspaces remove_member": "org-admin-or-manage",
  "nb__manage_workspaces update_member": "org-admin-or-manage",
  "nb__manage_workspaces list_members": "org-admin-or-seat",
  // ── nb__manage_connectors ───────────────────────────────────────────
  "nb__manage_connectors list_catalog": "seat",
  "nb__manage_connectors list_directory": "seat",
  "nb__manage_connectors get_setup": "seat",
  "nb__manage_connectors list_installed": "seat",
  "nb__manage_connectors get_installed": "seat",
  "nb__manage_connectors list_tools": "seat",
  "nb__manage_connectors list_tools_with_permissions/workspace": "seat",
  "nb__manage_connectors list_tools_with_permissions/personal": "caller",
  "nb__manage_connectors install/catalog": "workspace:install",
  "nb__manage_connectors install/byUrl": "workspace:manage",
  "nb__manage_connectors install/personal": "caller",
  "nb__manage_connectors install/personalWithGrant": "workspace:own-connectors",
  "nb__manage_connectors update_plugin/workspace": "workspace:manage",
  "nb__manage_connectors update_plugin/personal": "caller",
  "nb__manage_connectors connect_api_key/first": "workspace:connect",
  "nb__manage_connectors connect_api_key/replace": "workspace:manage",
  "nb__manage_connectors disconnect/workspace": "workspace:manage",
  "nb__manage_connectors disconnect/personal": "caller",
  "nb__manage_connectors uninstall/workspace": "workspace:manage",
  "nb__manage_connectors uninstall/personal": "caller",
  "nb__manage_connectors get_permissions/workspace": "seat",
  "nb__manage_connectors get_permissions/personal": "caller",
  "nb__manage_connectors set_permissions/workspace": "workspace:manage",
  "nb__manage_connectors set_permissions/personal": "caller",
  "nb__manage_connectors set_record_sources": "workspace:manage",
  "nb__manage_connectors set_oauth_client": "workspace:manage",
  "nb__manage_connectors remove_oauth_client": "workspace:manage",
  "nb__manage_connectors get_redirect_uri": "caller",
  "nb__manage_connectors list_bound_skills": "seat",
  "nb__manage_connectors read_bound_skill": "seat",
  "nb__manage_connectors list_plugins": "seat",
  "nb__manage_connectors list_personal_connectors": "caller",
  "nb__manage_connectors list_personal_catalog": "caller",
  "nb__manage_connectors grant_connector": "workspace:own-connectors",
  "nb__manage_connectors revoke_connector": "caller",
  "nb__manage_connectors set_secret": "workspace:manage",
  "nb__manage_connectors delete_secret": "workspace:manage",
  "nb__manage_connectors list_secret_keys": "workspace:manage",
  // ── usage ───────────────────────────────────────────────────────────
  "usage__report org": "org-admin",
  "usage__report user": "caller",
  // ── hooks ───────────────────────────────────────────────────────────
  hooks__list_webhooks: "workspace:manage",
  hooks__rotate_webhook: "workspace:manage",
  // ── notifications ───────────────────────────────────────────────────
  notifications__list: "seat",
  notifications__mark_read: "seat",
  notifications__settings: "workspace:manage",
  notifications__set_source_level: "workspace:manage",
  notifications__set_routes: "workspace:manage",
  notifications__send_test: "workspace:manage",
  // ── skills ──────────────────────────────────────────────────────────
  skills__list: "caller",
  ...rows("skills__read", SKILL_READ),
  ...rows("skills__history", SKILL_HISTORY),
  ...rows("skills__copy", SKILL_READ),
  ...rows("skills__create", SKILL_WRITE),
  ...rows("skills__update", SKILL_WRITE),
  ...rows("skills__restore", SKILL_WRITE),
  ...rows("skills__delete", SKILL_WRITE),
  ...rows("skills__set_status", SKILL_WRITE),
  skills__loading_log: "seat",
  skills__set_here: "seat",
  skills__activate: "seat",
  skills__deactivate: "seat",
  // ── compose ─────────────────────────────────────────────────────────
  compose__effective_context: "seat",
  compose__assembled_context: "seat",
};

/**
 * The places in `requires` that hold a table with no answer in it, each by its
 * action and case; `""` is the tool's whole statement. An empty table gives no
 * row, so nothing else here would see an action or a case left undecided.
 */
function emptyTables(requires: ToolRequirements, path = ""): string[] {
  if (typeof requires === "string") return [];
  const entries = Object.entries(requires);
  if (entries.length === 0) return [path];
  return entries.flatMap(([key, value]) =>
    emptyTables(value, path === "" ? key : `${path}/${key}`),
  );
}

// Each factory touches a different part of the runtime while it builds its
// source. No handler runs here, so every method answers with nothing.
function runtimeStub(workDir: string): Runtime {
  const stub = {
    getWorkDir: () => workDir,
    getCurrentIdentity: () => null,
    getIdentityProvider: () => null,
    requireWorkspaceId: () => "_dev",
    getCurrentWorkspaceId: () => "_dev",
    getWorkspaceStore: () => ({ get: async () => null, list: async () => [] }),
    getWorkspaceScopedDir: () => workDir,
    getRequestContext: () => null,
    getDefaultModel: () => "echo:test",
    getContextSkills: () => [],
    getMatchableSkills: () => [],
    loadConversationSkills: () => [],
    getLifecycle: () => ({ getInstances: () => [] }),
    getNotificationsDeclaration: async () => undefined,
    getNotificationsPollConfig: () => resolvePollConfig(),
    getFeatures: () => undefined,
  };
  // biome-ignore lint/plugin/double-cast: a stub with the few methods the source factories call, standing in for the whole Runtime
  return stub as unknown as Runtime;
}

/** Every source the kernel serves in-process, started. */
async function kernelSources(workDir: string): Promise<ToolSource[]> {
  const runtime = runtimeStub(workDir);
  // biome-ignore lint/plugin/double-cast: only `getIdentity` is read while the tool is built
  const users = { getIdentity: () => null } as unknown as ManageUsersContext;
  // biome-ignore lint/plugin/double-cast: only `getIdentity` and `runtime` are read while the tools are built
  const workspaces = { getIdentity: () => null, runtime } as unknown as ManageWorkspacesContext;
  const nb = await createSystemTools(() => new ToolRegistry(), {
    runtime,
    manageUsersCtx: users,
    manageWorkspacesCtx: workspaces,
  });
  return [nb, ...(await createPlatformSources(runtime, new NoopEventSink()))];
}

describe("what every kernel tool needs", () => {
  let workDir: string;
  let sources: ToolSource[];

  beforeEach(async () => {
    workDir = mkdtempSync(join(tmpdir(), "kernel-requirements-"));
    sources = await kernelSources(workDir);
  });

  afterEach(async () => {
    for (const source of sources) await source.stop();
    rmSync(workDir, { recursive: true, force: true });
  });

  test("every tool, action and case has the answer listed here", () => {
    const declared: Record<string, string> = {};
    for (const source of sources) {
      const requirements = kernelToolRequirements(source);
      expect(requirements, `${source.name} states what its tools need`).toBeDefined();
      for (const [tool, requires] of requirements ?? []) {
        expect(emptyTables(requires), `${source.name}__${tool} answers under every key`).toEqual(
          [],
        );
        for (const row of requirementRows(requires)) {
          const key = `${source.name}__${tool}${row.path === "" ? "" : ` ${row.path}`}`;
          declared[key] = row.requirement;
        }
      }
    }
    expect(declared).toEqual(EXPECTED);
  });

  test("every tool a source lists has an answer", async () => {
    for (const source of sources) {
      const listed = (await source.tools()).map((t) => t.name).sort();
      const stated = [...(kernelToolRequirements(source)?.keys() ?? [])]
        .map((tool) => `${source.name}__${tool}`)
        .sort();
      expect(stated).toEqual(listed);
    }
  });

  test("a tool with an action argument answers for exactly the actions it takes", async () => {
    const withActions: string[] = [];
    for (const source of sources) {
      const requirements = kernelToolRequirements(source);
      for (const tool of await source.tools()) {
        const properties = tool.inputSchema.properties as
          | Record<string, { enum?: string[] }>
          | undefined;
        const action = properties?.action;
        const bare = tool.name.slice(source.name.length + 2);
        // A door narrows by the action a call names for these tools only.
        expect(kernelToolAnswersPerAction(source, bare), tool.name).toBe(action !== undefined);
        if (!action) continue;
        // An action argument that lists no values would leave every answer
        // under it unchecked against what the tool takes.
        const actions = action.enum ?? [];
        expect(actions.length, `${tool.name} lists its actions`).toBeGreaterThan(0);
        withActions.push(tool.name);
        const requires = requirements?.get(bare);
        // One answer for the whole tool would cover an action nobody decided.
        expect(typeof requires, `${tool.name} answers per action`).toBe("object");
        expect(Object.keys(requires ?? {}).sort()).toEqual([...actions].sort());
      }
    }
    expect(withActions.length).toBeGreaterThan(0);
  });

  test("a source built without stating what its tools need has no answers", () => {
    const plain = defineInProcessApp(
      { name: "plain", version: "1.0.0", tools: [] },
      new NoopEventSink(),
    );
    expect(kernelToolRequirements(plain)).toBeUndefined();
  });
});

// ── What a door refuses before the handler runs ──────────────────────

const DOOR_WS: Workspace = {
  id: "ws_0123456789abcdef",
  name: "Acme",
  members: [
    { userId: "admin", role: "admin" },
    { userId: "member", role: "member" },
    { userId: "org-admin", role: "member" },
    // biome-ignore lint/plugin/never-cast: a stored role outside the type, as a hand-edited or newer file could hold
    { userId: "stranger-role", role: "auditor" as never },
  ],
  connectors: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const ORG_ADMIN_ONLY = ["nb__manage_users", "nb__set_model_config", "nb__set_telemetry"];
const MANAGE_ONLY = [
  "hooks__list_webhooks",
  "hooks__rotate_webhook",
  "notifications__send_test",
  "notifications__set_routes",
  "notifications__set_source_level",
  "notifications__settings",
];

// Each caller, and the tools a door refuses it with no action named. Every
// other tool goes on to its handler, which asks the row the call comes under.
const DOOR_REFUSES: Array<[string, DoorCaller | null, string[]]> = [
  // With no one signed in there is no one a workspace's role could belong to,
  // so the roster tool has no row to come under either.
  ["no one signed in", null, [...MANAGE_ONLY, ...ORG_ADMIN_ONLY, "nb__manage_workspaces"]],
  ["a member", { id: "member", orgRole: "member" }, [...MANAGE_ONLY, ...ORG_ADMIN_ONLY]],
  [
    "a seat with a role the kernel does not know",
    { id: "stranger-role", orgRole: "member" },
    [...MANAGE_ONLY, ...ORG_ADMIN_ONLY],
  ],
  ["a workspace admin", { id: "admin", orgRole: "member" }, ORG_ADMIN_ONLY],
  ["an org admin seated as a member", { id: "org-admin", orgRole: "admin" }, MANAGE_ONLY],
  // A run made for someone by id carries no org role: the door cannot rule an
  // org admin out, so the handler asks.
  ["a member known by id alone", { id: "member" }, MANAGE_ONLY],
  ["a workspace admin known by id alone", { id: "admin" }, []],
];

describe("what a door refuses before the handler runs", () => {
  let workDir: string;
  let sources: ToolSource[];
  let requirements: Map<string, ToolRequirements>;

  beforeEach(async () => {
    workDir = mkdtempSync(join(tmpdir(), "kernel-door-"));
    sources = await kernelSources(workDir);
    requirements = new Map();
    for (const source of sources) {
      for (const [tool, requires] of kernelToolRequirements(source) ?? []) {
        requirements.set(`${source.name}__${tool}`, requires);
      }
    }
  });

  afterEach(async () => {
    for (const source of sources) await source.stop();
    rmSync(workDir, { recursive: true, force: true });
  });

  function declared(name: string): ToolRequirements {
    const requires = requirements.get(name);
    if (requires === undefined) throw new Error(`${name} states no requirement`);
    return requires;
  }

  for (const [who, caller, refused] of DOOR_REFUSES) {
    test(`${who} is refused ${refused.length === 0 ? "nothing" : `${refused.length} tools`}`, () => {
      const actual = [...requirements]
        .filter(([, requires]) => refusedAtDoor(requires, caller, DOOR_WS) !== null)
        .map(([name]) => name)
        .sort();
      expect(actual).toEqual([...refused].sort());
    });
  }

  test("a call that names an action is asked that action's rows", () => {
    const requires = declared("nb__manage_workspaces");
    const member = { id: "member", orgRole: "member" } as const;
    const refusedActions = [
      "create",
      "update",
      "delete",
      "list",
      "list_deleted",
      "restore",
      "purge",
      "add_member",
      "remove_member",
      "update_member",
      "list_members",
    ].filter((action) => refusedAtDoor(requires, member, DOOR_WS, action) !== null);
    // The rest are decided in the workspace the action names, by the handler.
    expect(refusedActions).toEqual([
      "create",
      "delete",
      "list",
      "list_deleted",
      "restore",
      "purge",
    ]);
    expect(refusedAtDoor(requires, member, DOOR_WS, "create")).toEqual(["org-admin"]);

    const orgAdmin = { id: "org-admin", orgRole: "admin" } as const;
    expect(refusedAtDoor(requires, orgAdmin, DOOR_WS, "create")).toBeNull();
    // An action the table does not hold is the handler's to reject.
    expect(refusedAtDoor(requires, member, DOOR_WS, "no_such_action")).toBeNull();
    expect(refusedAtDoor(requires, member, DOOR_WS)).toBeNull();
  });

  test("a tool with one answer about a workspace is refused where there is none", () => {
    const requires = declared("hooks__list_webhooks");
    const admin = { id: "admin", orgRole: "member" } as const;
    expect(refusedAtDoor(requires, admin, DOOR_WS)).toBeNull();
    expect(refusedAtDoor(requires, admin, null)).toEqual(["workspace:manage"]);
  });

  test("a tool that works with no workspace never has one answer about a workspace", async () => {
    for (const source of sources) {
      for (const tool of await source.tools()) {
        if (!isWorkspaceOptional(tool)) continue;
        const requires = declared(tool.name);
        if (typeof requires !== "string") continue;
        expect(["caller", "org-admin", "nobody"], tool.name).toContain(requires);
      }
    }
  });

  // One answer is asked in the workspace the call is made in, so a tool that
  // states one must act there and nowhere else: it takes no workspace to act on.
  test("a tool with one answer about a workspace takes no workspace argument", async () => {
    let checked = 0;
    for (const source of sources) {
      for (const tool of await source.tools()) {
        const requires = declared(tool.name);
        if (typeof requires !== "string") continue;
        if (["caller", "org-admin", "nobody"].includes(requires)) continue;
        const properties = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
        expect(Object.keys(properties), tool.name).not.toContain("workspaceId");
        expect(Object.keys(properties), tool.name).not.toContain("wsId");
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  // No kernel tool states these as its one answer, so they are asked here.
  test("one answer no caller meets, and one an org admin meets with no seat", () => {
    const member = { id: "member", orgRole: "member" } as const;
    const orgAdmin = { id: "outsider", orgRole: "admin" } as const;
    expect(refusedAtDoor("nobody", orgAdmin, DOOR_WS)).toEqual(["nobody"]);
    expect(refusedAtDoor("nobody", null, DOOR_WS)).toEqual(["nobody"]);

    for (const requirement of ["org-admin-or-manage", "org-admin-or-seat"] as const) {
      // Known to be an org admin: met with no seat.
      expect(refusedAtDoor(requirement, orgAdmin, DOOR_WS), requirement).toBeNull();
      // Known by id alone: an org admin cannot be ruled out, so the handler asks.
      expect(refusedAtDoor(requirement, { id: "outsider" }, DOOR_WS), requirement).toBeNull();
    }
    // Known not to be an org admin, and no role here that manages.
    expect(refusedAtDoor("org-admin-or-manage", member, DOOR_WS)).toEqual(["org-admin-or-manage"]);
    expect(refusedAtDoor("org-admin-or-seat", member, DOOR_WS)).toBeNull();
    expect(
      refusedAtDoor("org-admin-or-seat", { id: "outsider", orgRole: "member" }, DOOR_WS),
    ).toEqual(["org-admin-or-seat"]);
  });

  test("an action named for something every object has picks no row", () => {
    const requires = declared("nb__manage_workspaces");
    const member = { id: "member", orgRole: "member" } as const;
    for (const action of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
      // Read as an action the table lacks: the whole table is asked.
      expect(refusedAtDoor(requires, member, DOOR_WS, action), action).toBeNull();
    }
  });

  test("the refusal says what the permission allows and names no role", () => {
    const refusal = kernelToolDenial("hooks", "list_webhooks", ["workspace:manage"]);
    expect(refusal.isError).toBe(true);
    expect(refusal.structuredContent).toEqual({
      error: "permission_denied",
      tool: "hooks__list_webhooks",
      requires: ["workspace:manage"],
    });
    const text = refusal.content.map((block) => ("text" in block ? block.text : "")).join("");
    expect(text).toBe(
      '"hooks__list_webhooks" needs permission to manage this workspace (`workspace:manage`).',
    );
    expect(text).not.toMatch(/admin|member/i);
  });

  test("every tool the org-role list hides from a member is one the door refuses a member", () => {
    const member = { id: "member", orgRole: "member" } as const;
    for (const [name, requires] of requirements) {
      if (isToolVisibleToRole(name, "member")) continue;
      expect(refusedAtDoor(requires, member, DOOR_WS), name).not.toBeNull();
    }
  });
});

describe("meets", () => {
  const ws: Workspace = {
    id: "ws_0123456789abcdef",
    name: "Acme",
    members: [
      { userId: "admin", role: "admin" },
      { userId: "member", role: "member" },
      // A role the kernel has no row for.
      // biome-ignore lint/plugin/never-cast: a stored role outside the type, as a hand-edited or newer file could hold
      { userId: "stranger-role", role: "auditor" as never },
    ],
    connectors: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const person = (id: string, orgRole: UserIdentity["orgRole"] = "member") => ({ id, orgRole });

  const CALLERS = {
    nobody: null,
    outsider: person("outsider"),
    "seat, role unknown": person("stranger-role"),
    member: person("member"),
    admin: person("admin"),
    "org admin, no seat": person("org", "admin"),
  };
  type Caller = keyof typeof CALLERS;

  // Who meets each requirement in a workspace that exists.
  const MET_BY: Record<KernelRequirement, Caller[]> = {
    caller: ["nobody", "outsider", "seat, role unknown", "member", "admin", "org admin, no seat"],
    nobody: [],
    seat: ["seat, role unknown", "member", "admin"],
    "org-admin": ["org admin, no seat"],
    "org-admin-or-seat": ["seat, role unknown", "member", "admin", "org admin, no seat"],
    "org-admin-or-manage": ["admin", "org admin, no seat"],
    "workspace:automate": ["member", "admin"],
    "workspace:connect": ["member", "admin"],
    "workspace:own-connectors": ["member", "admin"],
    "workspace:install": ["admin"],
    "workspace:manage": ["admin"],
  };

  for (const [requirement, met] of Object.entries(MET_BY) as [KernelRequirement, Caller[]][]) {
    test(`${requirement} is met by ${met.length === 0 ? "no one" : met.join(", ")}`, () => {
      const actual = (Object.keys(CALLERS) as Caller[]).filter((caller) =>
        meets(requirement, CALLERS[caller], ws),
      );
      expect(actual).toEqual(met);
    });
  }

  test("with no workspace, only what needs none is met", () => {
    const orgAdmin = person("org", "admin");
    expect(meets("caller", orgAdmin, null)).toBe(true);
    expect(meets("org-admin", orgAdmin, null)).toBe(true);
    for (const requirement of [
      "seat",
      "org-admin-or-seat",
      "org-admin-or-manage",
      "workspace:manage",
      "workspace:install",
    ] as const) {
      expect(meets(requirement, orgAdmin, null)).toBe(false);
    }
  });
});
