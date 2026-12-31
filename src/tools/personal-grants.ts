import type { Runtime } from "../runtime/runtime.ts";

/** What a personal grant names: a connection, or a plugin that has none by its address. */
export type PersonalGrantSubject = { serverName: string } | { address: string };

/**
 * Turn a person's own connector or plugin on (`granted`) or off in a workspace,
 * and tell that person's open tabs when the stored grants changed, so every
 * surface that shows the grant (the chat's plugin list, a plugin request card,
 * the sidebar's personal apps) refetches. A write that changed nothing (a
 * re-grant, a revoke of a grant that never existed) publishes nothing: no
 * client state can be stale from it. The event reaches the person alone
 * (`SSE_ROUTES`).
 */
export async function setPersonalGrant(
  runtime: Runtime,
  userId: string,
  subject: PersonalGrantSubject,
  wsId: string,
  granted: boolean,
): Promise<void> {
  const store = runtime.getPermissionStore();
  let changed: boolean;
  if ("serverName" in subject) {
    changed = granted
      ? await store.grantConnector(userId, subject.serverName, wsId)
      : await store.revokeConnector(userId, subject.serverName, wsId);
  } else {
    changed = granted
      ? await store.grantPlugin(userId, subject.address, wsId)
      : await store.revokePlugin(userId, subject.address, wsId);
  }
  if (!changed) return;
  runtime.getEventSink().emit({
    type: "connector.grant_changed",
    data: { userId, ...subject, wsId, granted },
  });
}
