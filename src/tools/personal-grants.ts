import { IdentityConnectorStore } from "../identity/connector-store.ts";
import type { Runtime } from "../runtime/runtime.ts";

/** What a personal grant names: a connection, or a plugin that has none by its address. */
export type PersonalGrantSubject = { serverName: string } | { address: string };

/** What {@link setPersonalGrant} did. `refused`: the grant may not, or no longer, be made. */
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
 * A grant is stored only while the person has a seat in `wsId` and what it names
 * is installed, and while `stillDue` holds when it is given, all asked as it is
 * written: an install or an update takes long enough for them to leave, to
 * remove it, or to turn it off, meanwhile.
 */
export async function setPersonalGrant(
  runtime: Runtime,
  userId: string,
  subject: PersonalGrantSubject,
  wsId: string,
  granted: boolean,
  stillDue?: () => boolean,
): Promise<PersonalGrantOutcome> {
  const connectors = new IdentityConnectorStore({ workDir: runtime.getWorkDir() });
  let refused = false;
  const admits = async () => {
    const ws = await runtime.getWorkspaceStore().get(wsId);
    const seated = ws?.members.some((m) => m.userId === userId) === true;
    // `setPluginGrant` asks this of a plugin itself.
    const installed =
      "address" in subject || (await connectors.get(userId, subject.serverName)) !== null;
    refused = !seated || !installed || stillDue?.() === false;
    return !refused;
  };
  let outcome: PersonalGrantOutcome;
  if ("address" in subject) {
    outcome = await connectors.setPluginGrant(userId, subject.address, wsId, granted, admits);
  } else {
    const store = runtime.getPermissionStore();
    const changed = granted
      ? await store.grantConnector(userId, subject.serverName, wsId, admits)
      : await store.revokeConnector(userId, subject.serverName, wsId);
    outcome = changed ? "changed" : refused ? "refused" : "unchanged";
  }
  if (outcome !== "changed") return outcome;
  runtime.getEventSink().emit({
    type: "connector.grant_changed",
    data: { userId, ...subject, wsId, granted },
  });
  return "changed";
}
