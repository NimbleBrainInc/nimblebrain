/**
 * WorkOS membership status: an `inactive` membership (a person WorkOS removed
 * or suspended) admits no one, at sign-in or in the member list the identity
 * reconcile holds local users to.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OrganizationMembership } from "@workos-inc/node";
import type { WorkosAuth } from "../../../src/identity/instance.ts";
import { WorkosIdentityProvider } from "../../../src/identity/providers/workos.ts";
import type { OrgRole } from "../../../src/identity/types.ts";
import { UserStore } from "../../../src/identity/user.ts";
import {
  stubWorkosUserManagement,
  workosMembership,
  workosMembershipList,
} from "../../helpers/workos-sdk.ts";

const CONFIG: WorkosAuth = {
  adapter: "workos",
  clientId: "client_test",
  organizationId: "org_test",
  apiKey: "sk_test_fake",
};

let workDir: string;
let userStore: UserStore;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "nb-workos-members-"));
  userStore = new UserStore(workDir);
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

const MEMBERSHIPS: OrganizationMembership[] = [
  workosMembership({ id: "om_1", userId: "user_active", slug: "member" }),
  workosMembership({ id: "om_2", userId: "user_pending", slug: "member", status: "pending" }),
  workosMembership({ id: "om_3", userId: "user_suspended", slug: "admin", status: "inactive" }),
];

/** A provider whose organization holds {@link MEMBERSHIPS}, filtered by user as WorkOS would. */
function makeProvider(config: WorkosAuth = CONFIG): WorkosIdentityProvider {
  const provider = new WorkosIdentityProvider(config, userStore);
  stubWorkosUserManagement(provider, {
    listOrganizationMemberships: async (opts) =>
      workosMembershipList(
        MEMBERSHIPS.filter((m) => opts.userId === undefined || m.userId === opts.userId),
      ),
  });
  return provider;
}

/** Invoke the private `resolveOrgRole`. */
function resolveOrgRole(provider: WorkosIdentityProvider, userId: string): Promise<OrgRole | null> {
  // biome-ignore lint/complexity/useLiteralKeys: resolveOrgRole is private; bracket access is TypeScript's typed path to it
  return provider["resolveOrgRole"](userId);
}

describe("WorkOS membership status", () => {
  it("lists every member whose membership admits them, and not a suspended one", async () => {
    const ids = await makeProvider().listMemberIds();
    expect(ids ? [...ids].sort() : ids).toEqual(["user_active", "user_pending"]);
  });

  it("lists nothing to hold users to when no organization is configured", async () => {
    const { organizationId: _, ...noOrg } = CONFIG;
    expect(await makeProvider(noOrg).listMemberIds()).toBeNull();
  });

  it("refuses sign-in to a person whose membership is inactive", async () => {
    expect(await resolveOrgRole(makeProvider(), "user_suspended")).toBeNull();
    expect(await resolveOrgRole(makeProvider(), "user_active")).toBe("member");
  });
});
