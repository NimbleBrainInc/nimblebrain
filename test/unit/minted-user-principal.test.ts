/**
 * The calling person the runtime resolves for a minted token. The per-request
 * token behaviour over a real transport is in
 * `test/integration/minted-user-principal.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import type { UserIdentity } from "../../src/identity/provider.ts";
import { createCallingUserResolver } from "../../src/runtime/calling-user.ts";
import { runForNoOne, runWithRequestContext } from "../../src/runtime/request-context.ts";

const WS = "ws_0032146faed2deb5";

describe("createCallingUserResolver", () => {
  const stored = new Map<string, { email?: string; deletedAt?: string }>([
    ["usr_owner", { email: "owner@example.test" }],
    ["usr_gone", { email: "gone@example.test", deletedAt: "2026-01-01T00:00:00Z" }],
    ["usr_noemail", {}],
  ]);
  const resolve = createCallingUserResolver({ get: async (id) => stored.get(id) ?? null });
  const as = (identity: UserIdentity | null) =>
    runWithRequestContext({ identity, workspaceId: WS }, () => resolve());

  it("names the chat user with the email their sign-in verified", async () => {
    const chat: UserIdentity = {
      id: "usr_chat",
      email: "chat@example.test",
      displayName: "Chat",
      orgRole: "member",
      preferences: {},
    };
    expect(await as(chat)).toEqual({ id: "usr_chat", email: "chat@example.test" });
  });

  it("names a run's owner with the email on their stored profile", async () => {
    expect(await as({ id: "usr_owner" } as UserIdentity)).toEqual({
      id: "usr_owner",
      email: "owner@example.test",
    });
  });

  it("resolves no one for work declared to act for no one, inside a person's request", async () => {
    const owner = { id: "usr_owner" } as UserIdentity;
    expect(
      await runWithRequestContext({ identity: owner, workspaceId: WS }, () =>
        runForNoOne(() => resolve()),
      ),
    ).toBeUndefined();
  });

  it("resolves no one without an identity, a profile, an email, or for a deactivated owner", async () => {
    expect(await resolve()).toBeUndefined();
    expect(await as(null)).toBeUndefined();
    expect(await as({ id: "usr_unknown" } as UserIdentity)).toBeUndefined();
    expect(await as({ id: "usr_noemail" } as UserIdentity)).toBeUndefined();
    expect(await as({ id: "usr_gone" } as UserIdentity)).toBeUndefined();
  });
});
