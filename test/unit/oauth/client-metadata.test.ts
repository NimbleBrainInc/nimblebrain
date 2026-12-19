import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { _resetBouncerModeForTest } from "../../../src/oauth/bouncer-config.ts";
import {
  MCP_CLIENT_METADATA_PATH,
  mcpClientMetadataDocument,
  mcpClientMetadataUrl,
} from "../../../src/oauth/client-metadata.ts";

// The instance's Client ID Metadata Document: where it lives, when the
// instance offers one, and what it tells an authorization server.
const ENV_KEYS = [
  "NB_OAUTH_BOUNCER_CALLBACK_URL",
  "NB_OAUTH_BOUNCER_TENANT_KEY",
  "NB_TENANT_ID",
  "NB_PUBLIC_ORIGIN",
  "NB_PLATFORM_HOST",
  "NB_CUSTOM_DOMAIN",
  "NB_CUSTOM_DOMAIN_CANONICAL",
  "NB_OAUTH_CLIENT_METADATA_DOCUMENT",
] as const;

const IDENTITY = {
  name: "Acme Assistant",
  clientUri: "https://acme.example",
  logoUri: "https://acme.example/logo.png",
};

describe("the MCP client metadata document", () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    _resetBouncerModeForTest();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      const v = saved[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    _resetBouncerModeForTest();
  });

  it("lives on the public origin, and its client_id is its own URL", () => {
    process.env.NB_PLATFORM_HOST = "nb.example.com";
    const url = `https://nb.example.com${MCP_CLIENT_METADATA_PATH}`;
    expect(mcpClientMetadataUrl()).toBe(url);
    expect(mcpClientMetadataDocument(IDENTITY)).toEqual({
      client_id: url,
      client_name: "Acme Assistant",
      client_uri: "https://acme.example",
      logo_uri: "https://acme.example/logo.png",
      redirect_uris: ["https://nb.example.com/v1/mcp-auth/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });

  it("follows a canonical custom domain", () => {
    process.env.NB_PLATFORM_HOST = "nb.example.com";
    process.env.NB_CUSTOM_DOMAIN = "brain.acme.example";
    expect(mcpClientMetadataUrl()).toBe(`https://brain.acme.example${MCP_CLIENT_METADATA_PATH}`);
  });

  it("omits a homepage and logo the brand does not set", () => {
    process.env.NB_PLATFORM_HOST = "nb.example.com";
    const document = mcpClientMetadataDocument({ name: "Acme Assistant" });
    expect(document).not.toHaveProperty("client_uri");
    expect(document).not.toHaveProperty("logo_uri");
  });

  it("lists the shared callback when callbacks go through one, served from the public origin", () => {
    const shared = "https://connect.example.com/v1/mcp-auth/callback";
    process.env.NB_OAUTH_BOUNCER_CALLBACK_URL = shared;
    process.env.NB_OAUTH_BOUNCER_TENANT_KEY = randomBytes(32).toString("base64");
    process.env.NB_TENANT_ID = "tenant-a";
    process.env.NB_PLATFORM_HOST = "nb.example.com";
    _resetBouncerModeForTest();
    const document = mcpClientMetadataDocument(IDENTITY);
    expect(document?.client_id).toBe(`https://nb.example.com${MCP_CLIENT_METADATA_PATH}`);
    expect(document?.redirect_uris).toEqual([shared]);
  });

  it("is not offered on an http origin: a client_id URL must be https", () => {
    expect(mcpClientMetadataUrl()).toBeUndefined();
    expect(mcpClientMetadataDocument(IDENTITY)).toBeUndefined();
    process.env.NB_PUBLIC_ORIGIN = "http://localhost:27246";
    expect(mcpClientMetadataUrl()).toBeUndefined();
  });

  it("is not offered when the operator turns it off", () => {
    process.env.NB_PLATFORM_HOST = "nb.example.com";
    process.env.NB_OAUTH_CLIENT_METADATA_DOCUMENT = "false";
    expect(mcpClientMetadataUrl()).toBeUndefined();
    expect(mcpClientMetadataDocument(IDENTITY)).toBeUndefined();
  });
});
