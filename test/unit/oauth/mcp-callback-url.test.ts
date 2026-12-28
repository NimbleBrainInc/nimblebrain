import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mcpAuthCallbackUrl } from "../../../src/oauth/mcp-callback-url.ts";

// The single source of truth for the OAuth redirect_uri. Every provider
// path (initiate, boot-start, revocation) resolves through this. These cases
// pin that contract: the instance's public origin (`publicOrigin()`, derived
// from the host facts); otherwise the localhost dev default.
const ENV_KEYS = [
  "NB_TENANT_ID",
  "NB_PUBLIC_ORIGIN",
  "NB_PLATFORM_HOST",
  "NB_CUSTOM_DOMAIN",
  "NB_CUSTOM_DOMAIN_CANONICAL",
  "NB_API_URL",
] as const;

describe("mcpAuthCallbackUrl — single callback-URL authority", () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      const v = saved[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("is the public origin's callback", () => {
    process.env.NB_PLATFORM_HOST = "nb.example.com";
    expect(mcpAuthCallbackUrl()).toBe("https://nb.example.com/v1/mcp-auth/callback");
  });

  it("derives from the custom domain when canonical", () => {
    process.env.NB_PLATFORM_HOST = "nb.example.com";
    process.env.NB_CUSTOM_DOMAIN = "brain.tenant-a.com";
    expect(mcpAuthCallbackUrl()).toBe("https://brain.tenant-a.com/v1/mcp-auth/callback");
  });

  it("defaults to the localhost dev callback when no host facts are set", () => {
    expect(mcpAuthCallbackUrl()).toBe("http://localhost:27247/v1/mcp-auth/callback");
  });
});
