/**
 * The `principal` a minted source declares, and the calling person the runtime
 * resolves for it. The per-request token behaviour over a real transport is in
 * `test/integration/minted-user-principal.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import type { UserIdentity } from "../../src/identity/provider.ts";
import { createMintedCredentialProvider } from "../../src/oauth/minted-credential-provider.ts";
import { ServiceTokenCache } from "../../src/oauth/tenant-key-mint.ts";
import { createCallingUserResolver } from "../../src/runtime/calling-user.ts";
import { runWithRequestContext } from "../../src/runtime/request-context.ts";

const WS = "ws_0032146faed2deb5";
const config = { audience: "mail", scope: "mail:send", tokenUrl: "https://authz.test/token" };
const cache = () =>
  new ServiceTokenCache({ identity: { tid: "tenant-a", tenantKey: randomBytes(32) } });

describe("minted provider `principal`", () => {
  it("builds a workspace credential with no principal, resolver or not", () => {
    expect(createMintedCredentialProvider({ cache }).credentialFor(WS, config).fetch).toBeDefined();
  });

  it('builds a user credential with `principal: "user"` and a resolver', () => {
    const provider = createMintedCredentialProvider({ cache, callingUser: async () => undefined });
    expect(provider.credentialFor(WS, { ...config, principal: "user" }).fetch).toBeDefined();
  });

  it('refuses `principal: "user"` when the runtime registered no resolver', () => {
    expect(() =>
      createMintedCredentialProvider({ cache }).credentialFor(WS, { ...config, principal: "user" }),
    ).toThrow(/principal: "user"/);
  });

  it("refuses any other principal rather than reading it as the workspace", () => {
    const provider = createMintedCredentialProvider({ cache, callingUser: async () => undefined });
    for (const principal of ["User", "workspace", true, null]) {
      expect(() => provider.credentialFor(WS, { ...config, principal })).toThrow(/principal/);
    }
  });
});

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

  it("resolves no one without an identity, a profile, an email, or for a deactivated owner", async () => {
    expect(await resolve()).toBeUndefined();
    expect(await as(null)).toBeUndefined();
    expect(await as({ id: "usr_unknown" } as UserIdentity)).toBeUndefined();
    expect(await as({ id: "usr_noemail" } as UserIdentity)).toBeUndefined();
    expect(await as({ id: "usr_gone" } as UserIdentity)).toBeUndefined();
  });
});
