/**
 * The identity reconcile: a person the identity provider's directory no longer
 * admits is deactivated here.
 *
 * Sign-in asks the provider on every uncached request, so a removed person
 * loses interactive access on their own. Unattended work never asks: a
 * scheduled or event-triggered run checks only the local roster and the local
 * tombstone (`Runtime.isPrincipalWorkspaceMember`). Without this job, a person
 * removed in the directory keeps their automations running until an admin
 * deactivates them by hand. Deactivation is the same soft delete as
 * `manage_users` `delete`, so `restore` brings the person back, and a person the
 * directory admits again is never restored by this job: re-admission is an
 * admin's decision.
 */

import { log } from "../observability/log.ts";
import type { JobHandle, Scheduler } from "../scheduling/types.ts";
import type { IdentityProvider } from "./provider.ts";
import type { UserStore } from "./user.ts";

/** How often the reconcile runs: the bound on how long a removed person's work keeps running. */
export const IDENTITY_RECONCILE_INTERVAL_MS = 5 * 60_000;

/** How long one pass may take before its run counts as an overrun. */
export const IDENTITY_RECONCILE_DEADLINE_MS = 2 * 60_000;

/** Why a pass changed nothing without looking at the local users. */
export const ReconcileSkip = {
  /** The provider keeps no member list (`listMemberIds` answered null). */
  NoDirectory: "no_directory",
  /** The directory listed no one, which is refused rather than applied. */
  EmptyDirectory: "empty_directory",
} as const;
export type ReconcileSkip = (typeof ReconcileSkip)[keyof typeof ReconcileSkip];

/** What one pass did. */
export type MemberReconcileResult = { skipped: ReconcileSkip } | { deactivated: string[] };

/**
 * One pass: deactivate every active local user the provider's directory does
 * not list, and drop each one's cached identity.
 *
 * A directory that lists no one is refused, not applied. Every instance has at
 * least the person who set it up, so an empty list is a misconfigured
 * organization or a bad answer, and applying it would lock everyone out.
 * An unreadable directory throws, and the pass changes nothing.
 */
export async function reconcileMembers(
  provider: IdentityProvider,
  userStore: UserStore,
): Promise<MemberReconcileResult> {
  const memberIds = await provider.listMemberIds?.();
  if (!memberIds) return { skipped: ReconcileSkip.NoDirectory };
  if (memberIds.size === 0) {
    log.warn("[identity] reconcile skipped: the directory lists no members");
    return { skipped: ReconcileSkip.EmptyDirectory };
  }

  const deactivated: string[] = [];
  for (const user of await userStore.list()) {
    if (user.deletedAt || memberIds.has(user.id)) continue;
    await userStore.softDelete(user.id);
    provider.invalidateUser?.(user.id);
    deactivated.push(user.id);
    log.warn("[identity] deactivated: no longer a member in the identity provider", {
      userId: user.id,
    });
  }
  return { deactivated };
}

/**
 * Register the job `identity.reconcile`: at boot, then every
 * {@link IDENTITY_RECONCILE_INTERVAL_MS}. Exclusive, since two processes would
 * deactivate against one store. Registered only for a provider that lists its
 * members.
 */
export function scheduleMemberReconcile(
  scheduler: Scheduler,
  provider: IdentityProvider,
  userStore: UserStore,
): JobHandle | null {
  if (!provider.listMemberIds) return null;
  return scheduler.register({
    name: "identity.reconcile",
    atBoot: true,
    every: IDENTITY_RECONCILE_INTERVAL_MS,
    deadlineMs: IDENTITY_RECONCILE_DEADLINE_MS,
    exclusive: true,
    run: async () => {
      await reconcileMembers(provider, userStore);
    },
  });
}
