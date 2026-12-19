import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auth } from "@modelcontextprotocol/client";
import type { FetchLike } from "@modelcontextprotocol/server";
import { requireCredentialStore } from "../../src/tools/credential-store.ts";
import { mcpOAuthKey } from "../../src/tools/mcp-oauth-records.ts";
import { WorkspaceOAuthProvider } from "../../src/tools/workspace-oauth-provider.ts";
import {
  installTestCredentialStore,
  resetTestCredentialStore,
} from "../helpers/credential-store.ts";
import { seedWorkspaceRoot } from "../helpers/test-workspace.ts";

/**
 * The provider with a Client ID Metadata Document: which client the SDK's own
 * `auth()` ends up with against a server that takes a URL as the `client_id`
 * and one that does not, and what happens to the stored client afterwards.
 */

const WS = "ws_0076759dbbe19fcc";
const SERVER = "cimd-srv";
const MCP_URL = "https://mcp.vendor.example/mcp";
const ISSUER = "https://auth.vendor.example";
const CALLBACK = "https://nb.example.com/v1/mcp-auth/callback";
const DOCUMENT = "https://nb.example.com/v1/mcp-auth/client-metadata.json";

/** A vendor's discovery and registration endpoints; nothing answers the authorize probe. */
function vendor(opts: { metadataDocuments: boolean }) {
  const registrations: unknown[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return json({ resource: MCP_URL, authorization_servers: [ISSUER] });
    }
    if (
      url.pathname.startsWith("/.well-known/oauth-authorization-server") ||
      url.pathname.startsWith("/.well-known/openid-configuration")
    ) {
      return json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/oauth/authorize`,
        token_endpoint: `${ISSUER}/oauth/token`,
        registration_endpoint: `${ISSUER}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        ...(opts.metadataDocuments ? { client_id_metadata_document_supported: true } : {}),
      });
    }
    if (url.href === `${ISSUER}/oauth/register`) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { redirect_uris: string[] };
      registrations.push(body);
      return json({ ...body, client_id: "registered-client" }, 201);
    }
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, registrations };
}

function makeProvider(
  opts: {
    clientMetadataUrl?: string;
    staticClient?: { clientId: string };
    onAuthorize?: (url: string) => void;
  } = {},
): WorkspaceOAuthProvider {
  return new WorkspaceOAuthProvider({
    owner: { type: "workspace", wsId: WS },
    serverName: SERVER,
    callbackUrl: CALLBACK,
    ...(opts.clientMetadataUrl ? { clientMetadataUrl: opts.clientMetadataUrl } : {}),
    ...(opts.staticClient ? { staticClient: opts.staticClient } : {}),
    ...(opts.onAuthorize ? { onInteractiveAuthRequired: opts.onAuthorize } : {}),
  });
}

/** Run a user-initiated authorization as far as the browser hand-off; returns the authorize URL. */
async function authorize(
  provider: WorkspaceOAuthProvider,
  fetchFn: FetchLike,
  captured: string[],
): Promise<URL> {
  provider.setInteractiveAuthAllowed(true);
  await auth(provider, { serverUrl: MCP_URL, fetchFn }).catch(() => {});
  const url = captured.at(-1);
  if (!url) throw new Error("the provider never reached the authorize hand-off");
  return new URL(url);
}

async function storedClient(): Promise<Record<string, unknown> | null> {
  const value = await requireCredentialStore().get(
    { kind: "workspace", wsId: WS },
    mcpOAuthKey(SERVER, "client"),
    { caller: "test", purpose: "reading the stored client" },
  );
  return value ? (JSON.parse(value.reveal()) as Record<string, unknown>) : null;
}

describe("WorkspaceOAuthProvider — client metadata document", () => {
  beforeEach(() => {
    const workDir = mkdtempSync(join(tmpdir(), "nb-oauth-cimd-"));
    seedWorkspaceRoot(workDir, WS);
    installTestCredentialStore(workDir);
  });

  afterEach(() => {
    resetTestCredentialStore();
  });

  it("uses the document URL as client_id, without registering, when the server takes one", async () => {
    const v = vendor({ metadataDocuments: true });
    const captured: string[] = [];
    const provider = makeProvider({
      clientMetadataUrl: DOCUMENT,
      onAuthorize: (u) => captured.push(u),
    });

    const url = await authorize(provider, v.fetchImpl, captured);

    expect(url.searchParams.get("client_id")).toBe(DOCUMENT);
    expect(url.searchParams.get("redirect_uri")).toBe(CALLBACK);
    expect(v.registrations).toHaveLength(0);
    expect(await storedClient()).toMatchObject({ client_id: DOCUMENT });
  });

  it("registers dynamically when the server does not take one", async () => {
    const v = vendor({ metadataDocuments: false });
    const captured: string[] = [];
    const provider = makeProvider({
      clientMetadataUrl: DOCUMENT,
      onAuthorize: (u) => captured.push(u),
    });

    const url = await authorize(provider, v.fetchImpl, captured);

    expect(url.searchParams.get("client_id")).toBe("registered-client");
    expect(v.registrations).toHaveLength(1);
  });

  it("registers dynamically when the instance offers no document", async () => {
    const v = vendor({ metadataDocuments: true });
    const captured: string[] = [];
    const provider = makeProvider({ onAuthorize: (u) => captured.push(u) });

    const url = await authorize(provider, v.fetchImpl, captured);

    expect(url.searchParams.get("client_id")).toBe("registered-client");
    expect(v.registrations).toHaveLength(1);
  });

  it("never offers the document in place of a pre-registered client", () => {
    const provider = makeProvider({
      clientMetadataUrl: DOCUMENT,
      staticClient: { clientId: "pre-registered" },
    });
    expect(provider.clientMetadataUrl).toBeUndefined();
  });

  it("keeps a stored document client across reads, where a registered client with no redirect URIs is dropped", async () => {
    const provider = makeProvider({ clientMetadataUrl: DOCUMENT });
    await provider.saveClientInformation({ client_id: DOCUMENT, issuer: ISSUER });

    // A second provider is another process, or the next start: it reads the store.
    const next = makeProvider({ clientMetadataUrl: DOCUMENT });
    next.setInteractiveAuthAllowed(true);
    expect((await next.clientInformation())?.client_id).toBe(DOCUMENT);
    expect(next.redirectUrl).toBe(CALLBACK);
    expect(await storedClient()).toMatchObject({ client_id: DOCUMENT });

    const other = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: WS },
      serverName: "corrupt-srv",
      callbackUrl: CALLBACK,
      clientMetadataUrl: DOCUMENT,
    });
    await other.saveClientInformation({ client_id: "opaque-id" });
    const reread = new WorkspaceOAuthProvider({
      owner: { type: "workspace", wsId: WS },
      serverName: "corrupt-srv",
      callbackUrl: CALLBACK,
      clientMetadataUrl: DOCUMENT,
    });
    expect(await reread.clientInformation()).toBeUndefined();
  });

  it("keeps a client that names another document on a background read, and drops it on a user's reconnect", async () => {
    const moved = "https://old.example.com/v1/mcp-auth/client-metadata.json";
    const first = makeProvider({ clientMetadataUrl: moved });
    await first.saveClientInformation({ client_id: moved, issuer: ISSUER });

    // Background (refresh, boot): a refresh sends only the client_id, so it stays.
    const background = makeProvider({ clientMetadataUrl: DOCUMENT });
    expect((await background.clientInformation())?.client_id).toBe(moved);

    // The same holds when the instance has stopped offering a document.
    const turnedOff = makeProvider();
    expect((await turnedOff.clientInformation())?.client_id).toBe(moved);

    const reconnect = makeProvider({ clientMetadataUrl: DOCUMENT });
    reconnect.setInteractiveAuthAllowed(true);
    expect(await reconnect.clientInformation()).toBeUndefined();
    expect(await storedClient()).toBeNull();
  });

  it("leaves a client registered before the document existed in place", async () => {
    const before = makeProvider();
    await before.saveClientInformation({
      client_id: "registered-client",
      redirect_uris: [CALLBACK],
    });

    const v = vendor({ metadataDocuments: true });
    const captured: string[] = [];
    const provider = makeProvider({
      clientMetadataUrl: DOCUMENT,
      onAuthorize: (u) => captured.push(u),
    });
    const url = await authorize(provider, v.fetchImpl, captured);

    expect(url.searchParams.get("client_id")).toBe("registered-client");
    expect(v.registrations).toHaveLength(0);
  });
});
