/**
 * The identity reconcile: a local user the provider's directory no longer
 * lists is deactivated, so their unattended work stops; nothing else moves.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ReconcileSkip,
  reconcileMembers,
  scheduleMemberReconcile,
} from "../../../src/identity/member-reconcile.ts";
import type { IdentityProvider } from "../../../src/identity/provider.ts";
import { UserStore } from "../../../src/identity/user.ts";
import type { Scheduler } from "../../../src/scheduling/types.ts";
import { stub } from "../../helpers/stub.ts";

let workDir: string;
let userStore: UserStore;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "nb-member-reconcile-"));
  userStore = new UserStore(workDir);
  for (const id of ["user_stays", "user_removed", "user_already_off"]) {
    await userStore.create({ id, email: `${id}@test.com`, displayName: id });
  }
  await userStore.softDelete("user_already_off");
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

/** A provider whose directory answers `list`, recording each invalidated id. */
function directory(list: () => Promise<ReadonlySet<string> | null>) {
  const invalidated: string[] = [];
  const provider = stub<IdentityProvider>({
    listMemberIds: list,
    invalidateUser: (id) => invalidated.push(id),
  });
  return { provider, invalidated };
}

describe("reconcileMembers", () => {
  it("deactivates a user the directory no longer lists and drops their cached identity", async () => {
    const { provider, invalidated } = directory(async () => new Set(["user_stays"]));

    expect(await reconcileMembers(provider, userStore)).toEqual({
      deactivated: ["user_removed"],
    });
    expect((await userStore.get("user_removed"))?.deletedAt).toBeTruthy();
    expect((await userStore.get("user_stays"))?.deletedAt).toBeUndefined();
    expect(invalidated).toEqual(["user_removed"]);
  });

  it("leaves an already deactivated user alone, and never restores one the directory lists again", async () => {
    const before = await userStore.get("user_already_off");
    const { provider } = directory(
      async () => new Set(["user_stays", "user_removed", "user_already_off"]),
    );

    expect(await reconcileMembers(provider, userStore)).toEqual({ deactivated: [] });
    expect(await userStore.get("user_already_off")).toEqual(before);
  });

  it("changes nothing when the provider keeps no directory", async () => {
    const { provider } = directory(async () => null);
    expect(await reconcileMembers(provider, userStore)).toEqual({
      skipped: ReconcileSkip.NoDirectory,
    });
    expect((await userStore.get("user_removed"))?.deletedAt).toBeUndefined();
  });

  it("refuses a directory that lists no one, rather than locking everyone out", async () => {
    const { provider } = directory(async () => new Set());
    expect(await reconcileMembers(provider, userStore)).toEqual({
      skipped: ReconcileSkip.EmptyDirectory,
    });
    expect((await userStore.get("user_stays"))?.deletedAt).toBeUndefined();
  });

  it("changes nothing when the directory cannot be read", async () => {
    const { provider } = directory(async () => {
      throw new Error("WorkOS unavailable");
    });
    await expect(reconcileMembers(provider, userStore)).rejects.toThrow("WorkOS unavailable");
    expect((await userStore.get("user_removed"))?.deletedAt).toBeUndefined();
  });
});

describe("scheduleMemberReconcile", () => {
  it("registers no job for a provider that lists no members", () => {
    const registered: string[] = [];
    const scheduler = stub<Scheduler>({
      register: (job) => {
        registered.push(job.name);
        return stub({});
      },
    });
    expect(scheduleMemberReconcile(scheduler, stub<IdentityProvider>({}), userStore)).toBeNull();
    expect(registered).toEqual([]);
  });

  it("registers identity.reconcile, exclusive and at boot, for one that does", () => {
    const jobs: Parameters<Scheduler["register"]>[0][] = [];
    const scheduler = stub<Scheduler>({
      register: (job) => {
        jobs.push(job);
        return stub({});
      },
    });
    const { provider } = directory(async () => new Set(["user_stays"]));
    scheduleMemberReconcile(scheduler, provider, userStore);
    expect(jobs.map((j) => [j.name, j.exclusive, j.atBoot])).toEqual([
      ["identity.reconcile", true, true],
    ]);
  });
});
