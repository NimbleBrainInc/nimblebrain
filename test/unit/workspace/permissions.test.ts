import { describe, expect, test } from "bun:test";
import type { UserIdentity } from "../../../src/identity/provider.ts";
import type { OrgRole } from "../../../src/identity/types.ts";
import {
  type AccessDecision,
  can,
  canWriteWorkspaceScoped,
  seatHolds,
} from "../../../src/workspace/authz.ts";
import {
  APP_BASE_PERMISSIONS,
  BASE_ROLES,
  type BaseRole,
  baseRoleHolds,
  baseRoleOfSeat,
  isSeatRole,
  type Permission,
  WORKSPACE_PERMISSIONS,
  type WorkspacePermission,
} from "../../../src/workspace/permissions.ts";
import type { Workspace, WorkspaceMember, WorkspaceRole } from "../../../src/workspace/types.ts";

function identity(id: string, orgRole: OrgRole = "member"): UserIdentity {
  return { id, email: `${id}@example.com`, displayName: id, orgRole, preferences: {} };
}

function workspace(members: WorkspaceMember[]): Workspace {
  return {
    id: "ws_000f7ed6658f9d30",
    name: "Acme",
    members,
    connectors: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

/** A seat whose stored role is whatever the file held, typed as the store types it. */
function seatWithStoredRole(userId: string, role: string): WorkspaceMember {
  // biome-ignore lint/plugin/double-cast: the role is read from workspace.json, so a value outside the union can reach a seat
  return { userId, role: role as unknown as WorkspaceRole };
}

const app = (permission: string): Permission => ({ app: "acme", permission });

/** What each base role holds: the whole table, stated once more so a change to it is deliberate. */
const EXPECTED: Record<BaseRole, { workspace: WorkspacePermission[]; everyApp: string[] }> = {
  admin: {
    workspace: [...WORKSPACE_PERMISSIONS],
    everyApp: ["read", "write", "manage", "operations"],
  },
  member: {
    workspace: ["workspace:automate", "workspace:connect", "workspace:own-connectors"],
    everyApp: ["read", "write"],
  },
  client: { workspace: ["workspace:install", "workspace:connect"], everyApp: ["read"] },
  "read-only": { workspace: [], everyApp: ["read"] },
};

describe("baseRoleHolds", () => {
  for (const role of BASE_ROLES) {
    for (const permission of WORKSPACE_PERMISSIONS) {
      const held = EXPECTED[role].workspace.includes(permission);
      test(`${role} ${held ? "holds" : "does not hold"} ${permission}`, () => {
        expect(baseRoleHolds(role, permission)).toBe(held);
      });
    }
    // The three every app has, and an area an app names for itself.
    for (const word of [...APP_BASE_PERMISSIONS, "operations"]) {
      const held = EXPECTED[role].everyApp.includes(word);
      test(`${role} ${held ? "holds" : "does not hold"} an app's ${word}`, () => {
        expect(baseRoleHolds(role, app(word))).toBe(held);
      });
    }
  }

  test("an app permission is held on every app, whatever the app is called", () => {
    expect(baseRoleHolds("member", { app: "another", permission: "write" })).toBe(true);
    expect(baseRoleHolds("client", { app: "another", permission: "write" })).toBe(false);
  });

  test("a workspace permission the kernel does not define is held by no role, Admin included", () => {
    // biome-ignore lint/plugin/double-cast: a name outside the union, as a caller's typo would be after a cast
    const unknown = "workspace:everything" as unknown as WorkspacePermission;
    for (const role of BASE_ROLES) expect(baseRoleHolds(role, unknown)).toBe(false);
  });

  test("a role outside the table holds nothing", () => {
    for (const name of ["owner", "Admin", "", "toString", "constructor"]) {
      // biome-ignore lint/plugin/double-cast: a name outside the union, as a caller's cast would pass it
      const role = name as unknown as BaseRole;
      for (const permission of WORKSPACE_PERMISSIONS) {
        expect(baseRoleHolds(role, permission)).toBe(false);
      }
      for (const word of [...APP_BASE_PERMISSIONS, "operations"]) {
        expect(baseRoleHolds(role, app(word))).toBe(false);
      }
    }
  });
});

describe("a value that is not a permission", () => {
  const notPermissions: unknown[] = [
    undefined,
    null,
    0,
    true,
    {},
    [],
    { app: "acme" },
    { permission: "read" },
    { app: 1, permission: "read" },
    { app: "acme", permission: null },
    { app: "", permission: "read" },
    { app: "acme", permission: "" },
    { app: "", permission: "" },
  ];

  test("is held by no role, Admin included, and refuses without throwing", () => {
    for (const role of BASE_ROLES) {
      for (const value of notPermissions) {
        // biome-ignore lint/plugin/double-cast: a value outside the type, as a resolver that found no permission would pass
        expect(baseRoleHolds(role, value as unknown as Permission)).toBe(false);
      }
    }
  });

  test("is refused by can for a seated admin", () => {
    const ws = workspace([{ userId: "u_admin", role: "admin" }]);
    for (const value of notPermissions) {
      // biome-ignore lint/plugin/double-cast: a value outside the type, as a resolver that found no permission would pass
      expect(can(identity("u_admin"), ws, value as unknown as Permission)).toEqual({
        allowed: false,
        refusal: "missing_permission",
      });
    }
  });
});

describe("the roles a seat stores", () => {
  test("admin and member name the base roles of the same name", () => {
    expect(baseRoleOfSeat("admin")).toBe("admin");
    expect(baseRoleOfSeat("member")).toBe("member");
  });

  test("no seat names Client or Read-only", () => {
    expect(isSeatRole("client")).toBe(false);
    expect(isSeatRole("read-only")).toBe(false);
    expect(baseRoleOfSeat("client")).toBeNull();
    expect(baseRoleOfSeat("read-only")).toBeNull();
  });

  test("a value the kernel does not know names no role", () => {
    for (const value of ["Admin", "owner", "", "toString", "constructor", 1, null, undefined]) {
      expect(isSeatRole(value)).toBe(false);
      expect(baseRoleOfSeat(value)).toBeNull();
    }
  });
});

describe("seatHolds", () => {
  test("asks the base role the seat's stored role names", () => {
    expect(seatHolds({ role: "admin" }, "workspace:manage")).toBe(true);
    expect(seatHolds({ role: "member" }, "workspace:manage")).toBe(false);
    expect(seatHolds({ role: "member" }, "workspace:connect")).toBe(true);
  });

  test("an unknown role holds nothing", () => {
    const seat = seatWithStoredRole("u1", "superuser");
    for (const permission of WORKSPACE_PERMISSIONS) expect(seatHolds(seat, permission)).toBe(false);
    for (const word of APP_BASE_PERMISSIONS) expect(seatHolds(seat, app(word))).toBe(false);
  });
});

describe("can", () => {
  const ws = workspace([
    { userId: "u_admin", role: "admin" },
    { userId: "u_member", role: "member" },
    seatWithStoredRole("u_unknown", "superuser"),
  ]);

  test("allows a seated person whose role holds the permission", () => {
    expect(can(identity("u_admin"), ws, "workspace:manage")).toEqual({ allowed: true });
    expect(can(identity("u_admin"), ws, "workspace:install")).toEqual({ allowed: true });
    expect(can(identity("u_member"), ws, "workspace:connect")).toEqual({ allowed: true });
    expect(can(identity("u_member"), ws, app("write"))).toEqual({ allowed: true });
  });

  test("refuses a seated person whose role does not hold it", () => {
    const refused: AccessDecision = { allowed: false, refusal: "missing_permission" };
    expect(can(identity("u_member"), ws, "workspace:manage")).toEqual(refused);
    expect(can(identity("u_member"), ws, "workspace:install")).toEqual(refused);
    expect(can(identity("u_member"), ws, app("manage"))).toEqual(refused);
  });

  test("refuses a seated person whose role the kernel does not know, for everything", () => {
    const refused: AccessDecision = { allowed: false, refusal: "missing_permission" };
    for (const permission of WORKSPACE_PERMISSIONS) {
      expect(can(identity("u_unknown"), ws, permission)).toEqual(refused);
    }
    expect(can(identity("u_unknown"), ws, app("read"))).toEqual(refused);
  });

  test("refuses a person with no seat, an org admin included", () => {
    const refused: AccessDecision = { allowed: false, refusal: "not_member" };
    expect(can(identity("u_stranger"), ws, app("read"))).toEqual(refused);
    expect(can(identity("u_org", "admin"), ws, "workspace:manage")).toEqual(refused);
  });

  test("refuses no identity and no workspace", () => {
    expect(can(null, ws, "workspace:manage")).toEqual({
      allowed: false,
      refusal: "unauthenticated",
    });
    expect(can(undefined, ws, "workspace:manage")).toEqual({
      allowed: false,
      refusal: "unauthenticated",
    });
    expect(can(identity("u_admin"), null, "workspace:manage")).toEqual({
      allowed: false,
      refusal: "no_workspace",
    });
  });

  test("fails closed on a workspace record whose members is not a list", () => {
    // biome-ignore lint/plugin/double-cast: a malformed record, as a hand-edited workspace.json would be
    const malformed = { ...ws, members: "nope" } as unknown as Workspace;
    expect(can(identity("u_admin"), malformed, "workspace:manage")).toEqual({
      allowed: false,
      refusal: "not_member",
    });
  });

  test("canWriteWorkspaceScoped is can for workspace:manage, for every case", () => {
    const people = [
      identity("u_admin"),
      identity("u_member"),
      identity("u_unknown"),
      identity("u_stranger"),
      identity("u_org", "admin"),
      null,
    ];
    for (const person of people) {
      for (const target of [ws, null]) {
        expect(canWriteWorkspaceScoped(person, target).allowed).toBe(
          can(person, target, "workspace:manage").allowed,
        );
      }
    }
  });
});
