import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  checkEntry,
  formatStatus,
  isBotChallenge,
  selectDcrEntries,
} from "../../scripts/check-catalog-dcr.ts";
import { readCatalogServers } from "../../src/connectors/catalog/read.ts";
import { CONNECTOR_FIXTURE_DIR } from "../helpers/connector-fixtures.ts";

/**
 * Offline coverage for the DCR rot-detector's entry selection. The
 * network probe itself can't run in `verify` (it's network-dependent by
 * design), but this keeps the script exercised by CI: importing it
 * proves its imports still resolve against the platform source, and
 * running `selectDcrEntries` over the fixture catches behavioral drift
 * in the catalog read / meta accessor it depends on. Without this the
 * tool would be an in-repo orphan — nothing else invokes it until the
 * deploy-repo gate (deployments#33) lands.
 */
describe("check-catalog-dcr selectDcrEntries", () => {
  test("picks dcr entries and skips static-auth + composio", () => {
    const servers = readCatalogServers(CONNECTOR_FIXTURE_DIR);
    const names = selectDcrEntries(servers).map((s) => s.name);
    // Fixture: Notion (dcr), Dropbox (static), Asana (composio).
    expect(names).toContain("com.notion/mcp");
    expect(names).not.toContain("com.dropbox/mcp");
    expect(names).not.toContain("io.asana/mcp");
  });

  test("excludes dcr entries that have no remote to reach", () => {
    const noRemote = selectDcrEntries([
      {
        name: "com.example/mcp",
        description: "dcr but no remote",
        version: "1.0.0",
        _meta: { "ai.nimblebrain/connector": { auth: "dcr" } },
      },
    ]);
    expect(noRemote).toHaveLength(0);
  });
});

describe("check-catalog-dcr isBotChallenge", () => {
  test("recognizes Cloudflare's challenge marker", () => {
    const res = new Response("<title>Just a moment...</title>", {
      status: 403,
      headers: { "cf-mitigated": "challenge" },
    });
    expect(isBotChallenge(res)).toBe(true);
  });

  test("treats a vendor's own 4xx as a real answer", () => {
    const res = new Response("invalid redirect", { status: 400 });
    expect(isBotChallenge(res)).toBe(false);
  });
});

/** Spec-valid RFC 8414 metadata for an authorization server at `issuer`. */
function asMetadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    response_types_supported: ["code"],
    code_challenge_methods_supported: ["S256"],
  };
}

describe("check-catalog-dcr checkEntry at /authorize", () => {
  const origFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  const REDIRECT = "https://nb.example.com/v1/mcp-auth/callback";
  const entry = {
    name: "com.example/mcp",
    description: "dcr vendor",
    version: "1.0.0",
    remotes: [{ type: "streamable-http", url: "https://mcp.example.com/mcp" }],
    _meta: { "ai.nimblebrain/connector": { auth: "dcr" } },
  } as Parameters<typeof checkEntry>[0];

  /** A vendor whose discovery and registration succeed; `authorize` answers /authorize. */
  function vendor(
    authorize: (url: URL) => Response,
    root?: (init?: RequestInit) => Response,
  ): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json(asMetadata("https://mcp.example.com"));
      }
      if (url.pathname === "/register") return Response.json({ client_id: "probe-client" });
      if (url.pathname === "/authorize") return authorize(url);
      if (url.pathname === "/" && root) return root(init);
      if (url.pathname === "/mcp") return new Response(null, { status: 401 });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
  }

  const SHELL = "<!doctype html><title>App</title><app-root></app-root>";
  const html = (body: string, status = 200) =>
    new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

  test("a 404 serving the origin's own app shell passes, marked unverified", async () => {
    globalThis.fetch = vendor(
      () => html(SHELL, 404),
      () => html(SHELL),
    );
    const r = await checkEntry(entry, REDIRECT);
    expect(r.pass).toBe(true);
    expect(formatStatus(r)).toBe(
      "⚠ ok (DCR registered; /authorize is a page rendered in the browser, so the redirect check is unverified)",
    );
  });

  test.each([
    ["a 404 whose body is not the origin's root document", 404, "not found", 200],
    ["a 404 when the root is a 404 with the same body", 404, SHELL, 404],
    ["a 400 whose body matches the root document", 400, SHELL, 200],
  ])("%s still fails", async (_label, status, body, rootStatus) => {
    globalThis.fetch = vendor(
      () => html(body, status),
      () => html(SHELL, rootStatus),
    );
    const r = await checkEntry(entry, REDIRECT);
    expect(r.pass).toBe(false);
  });

  test("a 404 JSON error the root answers identically still fails", async () => {
    globalThis.fetch = vendor(
      () => Response.json({ error: "invalid_client" }, { status: 404 }),
      () => Response.json({ error: "invalid_client" }),
    );
    const r = await checkEntry(entry, REDIRECT);
    expect(r.pass).toBe(false);
  });

  test("a 404 matching only the page the root redirects to still fails", async () => {
    globalThis.fetch = vendor(
      () => html(SHELL, 404),
      (init) =>
        init?.redirect === "manual"
          ? new Response(null, { status: 302, headers: { location: "https://other.example/" } })
          : html(SHELL),
    );
    const r = await checkEntry(entry, REDIRECT);
    expect(r.pass).toBe(false);
  });

  test("a Cloudflare challenge passes, marked unverified", async () => {
    globalThis.fetch = vendor(
      () =>
        new Response("<title>Just a moment...</title>", {
          status: 403,
          headers: { "cf-mitigated": "challenge" },
        }),
    );
    const r = await checkEntry(entry, REDIRECT);
    expect(r.pass).toBe(true);
    expect(r.unverified).toContain("bot challenge");
    expect(formatStatus(r)).toStartWith("⚠ ok (DCR registered; ");
  });

  test("a vendor's own 400 still fails", async () => {
    globalThis.fetch = vendor(() => new Response("Invalid redirect URI", { status: 400 }));
    const r = await checkEntry(entry, REDIRECT);
    expect(r.pass).toBe(false);
    expect(r.unverified).toBeUndefined();
    expect(formatStatus(r)).toBe(
      "✗ FAIL — /authorize rejected our redirect URI: HTTP 400: Invalid redirect URI",
    );
  });

  test("sends a state the length sign-in sends, so a vendor that rejects a short one passes", async () => {
    globalThis.fetch = vendor((url) => {
      const state = url.searchParams.get("state") ?? "";
      return state.length >= 32
        ? new Response("login", { status: 200 })
        : new Response("Missing required OAuth parameters: state", { status: 400 });
    });
    const r = await checkEntry(entry, REDIRECT);
    expect(formatStatus(r)).toBe("✓ ok (DCR + authorize end-to-end)");
  });

  test("a login page passes, verified end to end", async () => {
    globalThis.fetch = vendor(() => new Response("login", { status: 200 }));
    const r = await checkEntry(entry, REDIRECT);
    expect(formatStatus(r)).toBe("✓ ok (DCR + authorize end-to-end)");
  });
});

describe("check-catalog-dcr checkEntry with a client metadata document", () => {
  const origFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  const REDIRECT = "https://nb.example.com/v1/mcp-auth/callback";
  const DOCUMENT = "https://nb.example.com/v1/mcp-auth/client-metadata.json";
  const entry = {
    name: "com.example/mcp",
    description: "vendor",
    version: "1.0.0",
    remotes: [{ type: "streamable-http", url: "https://mcp.example.com/mcp" }],
    _meta: { "ai.nimblebrain/connector": { auth: "dcr" } },
  } as Parameters<typeof checkEntry>[0];

  /** A vendor whose registration is closed; `documents` says whether it takes a document. */
  function vendor(documents: boolean, authorize: (url: URL) => Response) {
    const seen = { register: 0, clientIds: [] as string[] };
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          ...asMetadata("https://mcp.example.com"),
          ...(documents ? { client_id_metadata_document_supported: true } : {}),
        });
      }
      if (url.pathname === "/register") {
        seen.register++;
        return new Response("Maximum number of registered clients reached", { status: 503 });
      }
      if (url.pathname === "/authorize") {
        seen.clientIds.push(url.searchParams.get("client_id") ?? "");
        return authorize(url);
      }
      if (url.pathname === "/mcp") return new Response(null, { status: 401 });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    return { fetchImpl, seen };
  }

  test("a vendor that takes one is probed with the document as client_id, without registering", async () => {
    const v = vendor(true, () => new Response("consent", { status: 200 }));
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entry, REDIRECT, DOCUMENT);
    expect(formatStatus(r)).toBe("✓ ok (client metadata document + authorize)");
    expect(v.seen).toEqual({ register: 0, clientIds: [DOCUMENT] });
  });

  test("a vendor that refuses the document fails", async () => {
    const v = vendor(true, () => new Response("Unknown client_id", { status: 400 }));
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entry, REDIRECT, DOCUMENT);
    expect(formatStatus(r)).toBe(
      "✗ FAIL — /authorize rejected our client metadata document: HTTP 400: Unknown client_id",
    );
  });

  test("a bot challenge passes, marked unverified", async () => {
    const v = vendor(
      true,
      () => new Response("challenge", { status: 403, headers: { "cf-mitigated": "challenge" } }),
    );
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entry, REDIRECT, DOCUMENT);
    expect(r.pass).toBe(true);
    expect(formatStatus(r)).toStartWith("⚠ ok (client metadata document; ");
  });

  test("with no document given, the same vendor registers, and its closed registration fails", async () => {
    const v = vendor(true, () => new Response("consent", { status: 200 }));
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entry, REDIRECT);
    expect(r.pass).toBe(false);
    expect(r.failureReason).toContain("DCR /register rejected");
    expect(v.seen.register).toBe(1);
  });

  test("a vendor that does not advertise support registers even when a document is given", async () => {
    const v = vendor(false, () => new Response("consent", { status: 200 }));
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entry, REDIRECT, DOCUMENT);
    expect(r.pass).toBe(false);
    expect(v.seen).toEqual({ register: 1, clientIds: [] });
  });
});

describe("check-catalog-dcr checkEntry reachability", () => {
  const origFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  const REDIRECT = "https://nb.example.com/v1/mcp-auth/callback";
  const entry = {
    name: "com.example/mcp",
    description: "dcr vendor",
    version: "1.0.0",
    remotes: [{ type: "sse", url: "https://mcp.example.com/sse" }],
    _meta: { "ai.nimblebrain/connector": { auth: "dcr" } },
  } as Parameters<typeof checkEntry>[0];

  /** A vendor whose OAuth chain works; `endpoint` answers the MCP URL by method. */
  function vendor(endpoint: (method: string) => Response): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/sse") return endpoint(init?.method ?? "GET");
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json(asMetadata("https://mcp.example.com"));
      }
      if (url.pathname === "/register") return Response.json({ client_id: "probe-client" });
      if (url.pathname === "/authorize") return new Response("login", { status: 200 });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
  }

  test("a retired endpoint (410 Gone) fails", async () => {
    globalThis.fetch = vendor(() => new Response("moved to /mcp", { status: 410 }));
    const r = await checkEntry(entry, REDIRECT);
    expect(r.pass).toBe(false);
    expect(formatStatus(r)).toBe("✗ FAIL — unreachable (HTTP 410)");
  });

  test("a 404 on HEAD and GET is not trusted when POST answers", async () => {
    globalThis.fetch = vendor(
      (method) => new Response(null, { status: method === "POST" ? 401 : 404 }),
    );
    const r = await checkEntry(entry, REDIRECT);
    expect(r.pass).toBe(true);
  });

  test("a 404 on every method fails", async () => {
    globalThis.fetch = vendor(() => new Response(null, { status: 404 }));
    const r = await checkEntry(entry, REDIRECT);
    expect(r.pass).toBe(false);
    expect(formatStatus(r)).toBe("✗ FAIL — unreachable (HTTP 404)");
  });

  test("a 404 on HEAD alone is not trusted when GET answers", async () => {
    globalThis.fetch = vendor(
      (method) => new Response(null, { status: method === "HEAD" ? 404 : 401 }),
    );
    const r = await checkEntry(entry, REDIRECT);
    expect(r.pass).toBe(true);
    expect(r.reachability.status).toBe(401);
  });

  test("cancels an open response body instead of waiting on it", async () => {
    let cancelled = 0;
    const openStream = () =>
      new ReadableStream({
        cancel() {
          cancelled++;
        },
      });
    globalThis.fetch = vendor((method) =>
      method === "HEAD"
        ? new Response(openStream(), { status: 404 })
        : new Response(openStream(), { status: 401 }),
    );
    const r = await checkEntry(entry, REDIRECT);
    expect(r.pass).toBe(true);
    // HEAD, the confirming GET, and discovery's initialize POST.
    expect(cancelled).toBe(3);
  });
});

describe("check-catalog-dcr discovery follows sign-in", () => {
  const origFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  const REDIRECT = "https://nb.example.com/v1/mcp-auth/callback";
  const entry = {
    name: "com.example/mcp",
    description: "dcr vendor",
    version: "1.0.0",
    remotes: [{ type: "streamable-http", url: "https://mcp.example.com/app/mcp" }],
    _meta: { "ai.nimblebrain/connector": { auth: "dcr" } },
  } as Parameters<typeof checkEntry>[0];

  /**
   * A vendor that answers only at the given paths, and records every authorize
   * request. Its 401 names its protected-resource metadata, as the spec says.
   */
  function vendor(routes: Record<string, () => Response>, authorized: URL[]): typeof fetch {
    return (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/app/mcp") {
        return new Response(null, {
          status: 401,
          headers: {
            "www-authenticate":
              'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/app/mcp", scope="read write"',
          },
        });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource/app/mcp") {
        return Response.json({
          resource: "https://mcp.example.com/app/mcp",
          authorization_servers: ["https://mcp.example.com/app/auth"],
        });
      }
      if (url.pathname === "/app/auth/register")
        return Response.json({ client_id: "probe-client" });
      if (url.pathname === "/app/auth/authorize") {
        authorized.push(url);
        return new Response("login", { status: 200 });
      }
      const route = routes[url.pathname];
      return route ? route() : new Response("not found", { status: 404 });
    }) as typeof fetch;
  }

  test("finds metadata at the path-aware RFC 8414 location, as sign-in does", async () => {
    const authorized: URL[] = [];
    globalThis.fetch = vendor(
      {
        "/.well-known/oauth-authorization-server/app/auth": () =>
          Response.json(asMetadata("https://mcp.example.com/app/auth")),
      },
      authorized,
    );
    const r = await checkEntry(entry, REDIRECT);
    expect(formatStatus(r)).toBe("✓ ok (DCR + authorize end-to-end)");
    // The authorize request carries what sign-in sends: the resource and the scope.
    expect(authorized[0]?.searchParams.get("resource")).toBe("https://mcp.example.com/app/mcp");
    expect(authorized[0]?.searchParams.get("scope")).toBe("read write");
    expect(authorized[0]?.searchParams.get("redirect_uri")).toBe(REDIRECT);
  });

  test("finds metadata published only by OpenID Connect discovery", async () => {
    globalThis.fetch = vendor(
      {
        "/.well-known/openid-configuration/app/auth": () =>
          Response.json({
            ...asMetadata("https://mcp.example.com/app/auth"),
            jwks_uri: "https://mcp.example.com/app/auth/jwks",
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["RS256"],
          }),
      },
      [],
    );
    const r = await checkEntry(entry, REDIRECT);
    expect(r.pass).toBe(true);
    expect(r.registrationEndpoint).toBe("https://mcp.example.com/app/auth/register");
  });

  test("fails when no location sign-in reads holds the metadata", async () => {
    globalThis.fetch = vendor({}, []);
    const r = await checkEntry(entry, REDIRECT);
    expect(formatStatus(r)).toBe(
      "✗ FAIL — no AS metadata advertised registration_endpoint (RFC 7591)",
    );
  });
});

/**
 * The script's argument handling, run as a process. Every case stays offline:
 * a usage error exits before the catalog is read, and the accepted cases point
 * at a catalog file with no DCR entry, so the run ends before any probe.
 */
describe("check-catalog-dcr arguments", () => {
  const NO_DCR_CATALOG = join(CONNECTOR_FIXTURE_DIR, "composio.yaml");
  const REDIRECT = "https://nb.example.com/v1/mcp-auth/callback";
  const DOCUMENT = "https://nb.example.com/v1/mcp-auth/client-metadata.json";

  async function run(...args: string[]) {
    const proc = Bun.spawn({
      cmd: ["bun", "run", "--no-env-file", "scripts/check-catalog-dcr.ts", ...args],
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  }

  test.each([
    ["malformed", "not a url"],
    ["http", "http://nb.example.com/v1/mcp-auth/client-metadata.json"],
    ["https with no path", "https://nb.example.com/"],
  ])("a %s client metadata URL is a usage error", async (_label, url) => {
    // The catalog path does not exist: reading it would throw, not exit 2.
    const r = await run(join(CONNECTOR_FIXTURE_DIR, "absent.yaml"), REDIRECT, url);
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain("Usage: bun run scripts/check-catalog-dcr.ts");
    expect(r.stdout).toBe("");
  });

  test("accepts a client metadata document URL", async () => {
    const r = await run(NO_DCR_CATALOG, REDIRECT, DOCUMENT);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("No DCR entries found");
  });

  test("accepts no client metadata document URL", async () => {
    const r = await run(NO_DCR_CATALOG, REDIRECT);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("No DCR entries found");
  });
});
