import type { Runtime } from "../runtime/runtime.ts";

/** What a personal grant names: a connection, or a plugin that has none by its address. */
export type PersonalGrantSubject = { serverName: string } | { address: string };

/** What {@link setPersonalGrant} did. `refused`: the grant may no longer be made. */
export type PersonalGrantOutcome = "changed" | "unchanged" | "refused";

/**
 * Turn a person's own connector or plugin on (`granted`) or off in a workspace,
 * and tell that person's open tabs when the stored grants changed, so every
 * surface that shows the grant (the chat's plugin list, a plugin request card,
 * the sidebar's personal apps) refetches. A write that changed nothing (a
 * re-grant, a revoke of a grant that never existed) publishes nothing: no
 * client state can be stale from it. The event reaches the person alone
 * (`SSE_ROUTES`).
 *
 * A grant is stored only while the person has a seat in `wsId`, and while
 * `stillDue` holds when it is given, both asked as it is written: an install or
 * an update takes long enough for them to leave, or to turn it off, meanwhile.
 */
export async function setPersonalGrant(
  runtime: Runtime,
  userId: string,
  subject: PersonalGrantSubject,
  wsId: string,
  granted: boolean,
  stillDue?: () => boolean,
): Promise<PersonalGrantOutcome> {
  const store = runtime.getPermissionStore();
  let refused = false;
  const admits = async () => {
    const ws = await runtime.getWorkspaceStore().get(wsId);
    const seated = ws?.members.some((m) => m.userId === userId) === true;
    refused = !seated || stillDue?.() === false;
    return !refused;
  };
  let changed: boolean;
  if ("serverName" in subject) {
    changed = granted
      ? await store.grantConnector(userId, subject.serverName, wsId, admits)
      : await store.revokeConnector(userId, subject.serverName, wsId);
  } else {
    changed = granted
      ? await store.grantPlugin(userId, subject.address, wsId, admits)
      : await store.revokePlugin(userId, subject.address, wsId);
  }
  if (!changed) return refused ? "refused" : "unchanged";
  runtime.getEventSink().emit({
    type: "connector.grant_changed",
    data: { userId, ...subject, wsId, granted },
  });
  return "changed";
}
