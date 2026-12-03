/**
 * `set_preferences` writes a display name where the identity provider reads it
 * from, so the provider's next sync keeps it.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkosIdentityProvider } from "../../../src/identity/providers/workos.ts";
import type { SetPreferencesOutput } from "../../../src/platform/schemas/preferences.ts";
import { runWithRequestContext } from "../../../src/runtime/request-context.ts";
import { Runtime } from "../../../src/runtime/runtime.ts";
import { createCoreToolDefs } from "../../../src/tools/core-source.ts";
import { devProvider } from "../../helpers/dev-provider.ts";
import { createEchoModel } from "../../helpers/echo-model.ts";
import {
  stubWorkosUserManagement,
  workosMembership,
  workosMembershipList,
  workosUser,
} from "../../helpers/workos-sdk.ts";

const testDir = join(tmpdir(), `nimblebrain-set-name-${Date.now()}`);
afterAll(() => rmSync(testDir, { recursive: true, force: true }));

const ID = "user_bo";

/** A runtime on a fake WorkOS directory holding one user with no name. */
async function start(name: string, opts: { failUpdate?: boolean } = {}) {
  const workDir = join(testDir, name);
  mkdirSync(workDir, { recursive: true });
  let remote = workosUser({ id: ID, email: "bo@example.com" });
  let provider: WorkosIdentityProvider | undefined;
  const runtime = await Runtime.start({
    identityProvider: ({ userStore }) => {
      provider = new WorkosIdentityProvider(
        { adapter: "workos", clientId: "c", organizationId: "org_1", apiKey: "sk_test_fake" },
        userStore,
      );
      stubWorkosUserManagement(provider, {
        getUser: async () => remote,
        updateUser: async (payload) => {
          if (opts.failUpdate) throw new Error("WorkOS is unavailable");
          remote = { ...remote, ...payload, id: ID };
          return remote;
        },
        listOrganizationMemberships: async () =>
          workosMembershipList([workosMembership({ id: "om_bo", slug: "member" })]),
      });
      return provider;
    },
    languageModel: createEchoModel(),
    workDir,
  });
  if (!provider) throw new Error("provider not built");
  const p = provider;
  // biome-ignore lint/complexity/useLiteralKeys: resolveUser is private; this is the sync every uncached request runs
  const resolve = () => p["resolveUser"](ID);
  const set = async (input: Record<string, unknown>) => {
    const identity = await resolve();
    if (!identity) throw new Error("not resolved");
    const tool = createCoreToolDefs(runtime).find((d) => d.name === "set_preferences");
    if (!tool) throw new Error("set_preferences not found");
    return runWithRequestContext({ identity }, () => tool.handler(input));
  };
  return { runtime, resolve, set, stored: () => runtime.getUserStore().get(ID) };
}

describe("set_preferences display name", () => {
  it("survives the next sync from WorkOS", async () => {
    const t = await start("survives");
    try {
      const res = await t.set({ displayName: "  Bo Van Dyke ", timezone: "Pacific/Honolulu" });
      expect(res.isError).toBe(false);
      const next = await t.resolve();
      expect(next?.displayName).toBe("Bo Van Dyke");
      expect(next?.preferences).toEqual({ timezone: "Pacific/Honolulu" });
    } finally {
      await t.runtime.shutdown();
    }
  });

  it("reports a failed provider write and stores nothing", async () => {
    const t = await start("fails", { failUpdate: true });
    try {
      const res = await t.set({ displayName: "Bo", timezone: "Pacific/Honolulu" });
      expect(res.isError).toBe(true);
      const stored = await t.stored();
      expect(stored?.displayName).toBe("bo@example.com");
      expect(stored?.preferences).toEqual({});
    } finally {
      await t.runtime.shutdown();
    }
  });

  it("saves the name and clears another preference in one call", async () => {
    const t = await start("name-and-clear");
    try {
      await t.set({ timezone: "Pacific/Honolulu", locale: "fr-FR" });
      const res = await t.set({ displayName: " Bo  Van Dyke ", timezone: null });
      expect(res.isError).toBe(false);
      const out = res.structuredContent as SetPreferencesOutput;
      // The name as the provider stored it, beside the cleared preference's default.
      expect(out.displayName).toBe("Bo Van Dyke");
      expect(out.preferences).toEqual({ locale: "fr-FR" });
      expect(out.effective.timezone.source).toBe("default");

      const next = await t.resolve();
      expect(next?.displayName).toBe("Bo Van Dyke");
      expect(next?.preferences).toEqual({ locale: "fr-FR" });
    } finally {
      await t.runtime.shutdown();
    }
  });

  it("keeps a preference the same call would clear when the provider write fails", async () => {
    const t = await start("fails-clear", { failUpdate: true });
    try {
      await t.set({ timezone: "Pacific/Honolulu" });
      const res = await t.set({ displayName: "Bo", timezone: null });
      expect(res.isError).toBe(true);
      expect((await t.stored())?.preferences).toEqual({ timezone: "Pacific/Honolulu" });
    } finally {
      await t.runtime.shutdown();
    }
  });

  it("refuses an empty or null name", async () => {
    const t = await start("empty");
    try {
      for (const displayName of ["", "  ", null]) {
        expect((await t.set({ displayName })).isError).toBe(true);
      }
      expect((await t.stored())?.displayName).toBe("bo@example.com");
    } finally {
      await t.runtime.shutdown();
    }
  });
});

describe("set_preferences display name without a provider directory", () => {
  it("writes the local profile", async () => {
    const workDir = join(testDir, "dev");
    mkdirSync(workDir, { recursive: true });
    const runtime = await Runtime.start({
      identityProvider: devProvider,
      languageModel: createEchoModel(),
      workDir,
    });
    try {
      const user = await runtime
        .getUserStore()
        .create({ email: "p@example.com", displayName: "P" });
      const tool = createCoreToolDefs(runtime).find((d) => d.name === "set_preferences");
      if (!tool) throw new Error("set_preferences not found");
      await runWithRequestContext({ identity: user }, () => tool.handler({ displayName: "Pat" }));
      expect((await runtime.getUserStore().get(user.id))?.displayName).toBe("Pat");
    } finally {
      await runtime.shutdown();
    }
  });
});
