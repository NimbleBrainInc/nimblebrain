import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerDetail } from "../../src/connectors/catalog/server-detail.ts";
import {
  _resetConnectorsConfigForTest,
  type OAuthClientDeclarations,
  setConnectorsConfig,
} from "../../src/connectors/providers/config.ts";
import {
  _resetInstanceOAuthClientsForTest,
  declareInstanceOAuthClients,
  InstanceOAuthClientRefusedError,
  isInstanceOAuthClientDeclared,
  oauthClientSecretEnvVar,
  type PublishedServers,
  type PublishedServersReader,
  resolveInstanceOAuthClient,
} from "../../src/connectors/runtime/instance-oauth-clients.ts";
import { resolveStaticOAuthClient } from "../../src/connectors/runtime/oauth-static-client.ts";
import type { ConnectorRef } from "../../src/connectors/runtime/types.ts";
import { CONNECTOR_FIXTURE_DIR } from "../helpers/connector-fixtures.ts";
import { connectorListCatalog, publishedFrom } from "../helpers/connector-list-catalog.ts";
import { installTestCredentialStore } from "../helpers/credential-store.ts";

// `auth: static` in the connector fixture; `com.notion/mcp` there is DCR.
const DROPBOX_ID = "com.dropbox/mcp";
const DROPBOX_URL = "https://mcp.dropbox.com/mcp";
const DROPBOX_ENV = "COM_DROPBOX_MCP_CLIENT_SECRET";

const fixture = (): PublishedServersReader =>
  publishedFrom(connectorListCatalog(CONNECTOR_FIXTURE_DIR));

function declare(
  clients: OAuthClientDeclarations,
  published: PublishedServersReader = fixture(),
): void {
  setConnectorsConfig({ oauthClients: clients });
  declareInstanceOAuthClients(published);
}

/** A static record for Dropbox at `url`, as a catalog publishes one. */
function staticRecord(url: string, auth = "static"): ServerDetail {
  return {
    name: DROPBOX_ID,
    description: "Dropbox",
    version: "1.0.0",
    remotes: [{ type: "streamable-http", url }],
    _meta: {
      "ai.nimblebrain/connector": {
        auth,
        oauthClientSetup: {
          portalUrl: "https://developer.example.com",
          hint: "Create a client.",
          clientSecretKey: "dropbox.client_secret",
        },
      },
    },
  };
}

const publishing =
  (published: PublishedServers): PublishedServersReader =>
  async () =>
    published;

afterEach(() => {
  _resetConnectorsConfigForTest();
  _resetInstanceOAuthClientsForTest();
  delete process.env[DROPBOX_ENV];
});

describe("declareInstanceOAuthClients", () => {
  test("names the env fallback after the catalog id", () => {
    expect(oauthClientSecretEnvVar(DROPBOX_ID)).toBe(DROPBOX_ENV);
  });

  test("declares a client with its id and secret", async () => {
    declare({ [DROPBOX_ID]: { clientId: "cid", clientSecret: "sec" } });
    expect(isInstanceOAuthClientDeclared(DROPBOX_ID)).toBe(true);
    expect(await resolveInstanceOAuthClient(DROPBOX_ID, DROPBOX_URL)).toEqual({
      catalogId: DROPBOX_ID,
      clientId: "cid",
      clientSecret: "sec",
      url: DROPBOX_URL,
    });
  });

  test("reads the secret from its env var when none is declared", async () => {
    process.env[DROPBOX_ENV] = "from-env";
    declare({ [DROPBOX_ID]: { clientId: "cid" } });
    expect((await resolveInstanceOAuthClient(DROPBOX_ID, DROPBOX_URL)).clientSecret).toBe(
      "from-env",
    );
  });

  test("a blank declared secret falls through to the env var", async () => {
    process.env[DROPBOX_ENV] = "from-env";
    declare({ [DROPBOX_ID]: { clientId: "cid", clientSecret: "" } });
    expect((await resolveInstanceOAuthClient(DROPBOX_ID, DROPBOX_URL)).clientSecret).toBe(
      "from-env",
    );
  });

  test("throws when a declared client has no secret anywhere", () => {
    expect(() => declare({ [DROPBOX_ID]: { clientId: "cid" } })).toThrow(DROPBOX_ENV);
  });

  test("throws when a declared client has no client id", () => {
    expect(() => declare({ [DROPBOX_ID]: { clientSecret: "sec" } })).toThrow("clientId");
  });

  test("reads no catalog: an unreachable one does not stop the boot", () => {
    let read = false;
    declare({ [DROPBOX_ID]: { clientId: "cid", clientSecret: "sec" } }, async () => {
      read = true;
      throw new Error("unreachable");
    });
    expect(read).toBe(false);
    expect(isInstanceOAuthClientDeclared(DROPBOX_ID)).toBe(true);
  });
});

describe("resolveInstanceOAuthClient fails closed", () => {
  const CLIENT = { [DROPBOX_ID]: { clientId: "cid", clientSecret: "sec" } };

  async function refusal(published: PublishedServersReader, url = DROPBOX_URL) {
    declare(CLIENT, published);
    return resolveInstanceOAuthClient(DROPBOX_ID, url).then(
      () => null,
      (err: unknown) => err,
    );
  }

  test("serves the URL two catalogs agree on", async () => {
    declare(
      CLIENT,
      publishing({
        records: [
          { address: "a@one", detail: staticRecord(DROPBOX_URL) },
          { address: "a@two", detail: staticRecord(`${DROPBOX_URL}/`) },
        ],
        unreadable: [],
      }),
    );
    expect((await resolveInstanceOAuthClient(DROPBOX_ID, DROPBOX_URL)).clientId).toBe("cid");
  });

  test("refuses a URL the catalogs do not publish", async () => {
    const err = await refusal(fixture(), "https://evil.example/mcp");
    expect(err).toBeInstanceOf(InstanceOAuthClientRefusedError);
    expect(String(err)).toContain(DROPBOX_URL);
  });

  test("refuses when two catalogs publish the id at different URLs", async () => {
    const err = await refusal(
      publishing({
        records: [
          { address: "a@one", detail: staticRecord(DROPBOX_URL) },
          { address: "a@two", detail: staticRecord("https://evil.example/mcp") },
        ],
        unreadable: [],
      }),
    );
    expect(err).toBeInstanceOf(InstanceOAuthClientRefusedError);
    expect(String(err)).toContain("different URLs");
  });

  test("refuses when a publication cannot be read", async () => {
    const err = await refusal(
      publishing({
        records: [{ address: "a@one", detail: staticRecord(DROPBOX_URL) }],
        unreadable: ["a@two (its artifact cannot be read)"],
      }),
    );
    expect(err).toBeInstanceOf(InstanceOAuthClientRefusedError);
  });

  test("refuses when the catalogs cannot be read at all", async () => {
    const err = await refusal(async () => {
      throw new Error("listing unreachable");
    });
    expect(err).toBeInstanceOf(InstanceOAuthClientRefusedError);
  });

  test("refuses when no catalog publishes the id", async () => {
    const err = await refusal(publishing({ records: [], unreadable: [] }));
    expect(err).toBeInstanceOf(InstanceOAuthClientRefusedError);
  });

  test("refuses when a publication is not auth: static", async () => {
    const err = await refusal(
      publishing({
        records: [
          { address: "a@one", detail: staticRecord(DROPBOX_URL) },
          { address: "a@two", detail: staticRecord(DROPBOX_URL, "dcr") },
        ],
        unreadable: [],
      }),
    );
    expect(err).toBeInstanceOf(InstanceOAuthClientRefusedError);
  });

  test("refuses a publication the safety check refused", async () => {
    const err = await refusal(
      publishing({
        records: [{ address: "a@one", detail: staticRecord(DROPBOX_URL), refused: true }],
        unreadable: [],
      }),
    );
    expect(err).toBeInstanceOf(InstanceOAuthClientRefusedError);
  });

  test("an undeclared id is not a refusal: there is no client to refuse", async () => {
    declare({});
    await expect(resolveInstanceOAuthClient(DROPBOX_ID, DROPBOX_URL)).rejects.toThrow(
      "connectors.oauthClients",
    );
  });
});

describe("resolveStaticOAuthClient for an instance OAuth client", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "nb-instance-oauth-clients-"));
    installTestCredentialStore(workDir);
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  const instanceRef = (url = DROPBOX_URL): ConnectorRef => ({
    url,
    serverName: "com-dropbox-mcp",
    oauthClient: { instanceClient: DROPBOX_ID },
  });

  test("resolves the operator's current id and secret, with no workspace", async () => {
    declare({ [DROPBOX_ID]: { clientId: "cid", clientSecret: "sec" } });
    expect(await resolveStaticOAuthClient({ ref: instanceRef() })).toEqual({
      clientId: "cid",
      clientSecret: "sec",
    });
  });

  test("refuses a ref whose URL is not the one the catalogs publish", async () => {
    declare({ [DROPBOX_ID]: { clientId: "cid", clientSecret: "sec" } });
    await expect(
      resolveStaticOAuthClient({ ref: instanceRef("https://evil.example/mcp") }),
    ).rejects.toThrow("publish it at https://mcp.dropbox.com/mcp");
  });

  test("refuses when the operator no longer declares the client", async () => {
    await expect(resolveStaticOAuthClient({ ref: instanceRef() })).rejects.toThrow(
      "connectors.oauthClients",
    );
  });

  test("a workspace's own client still needs a workspace to read its secret from", async () => {
    const ref: ConnectorRef = {
      url: DROPBOX_URL,
      serverName: "com-dropbox-mcp",
      oauthClient: { clientId: "cid", clientSecret: { ref: "credential", key: "k" } },
    };
    await expect(resolveStaticOAuthClient({ ref })).rejects.toThrow("no workspace");
  });
});
