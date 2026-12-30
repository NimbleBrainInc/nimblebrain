import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkEntry,
  formatPromptCheck,
  formatStatus,
  isBotChallenge,
  openProbe,
  selectDcrEntries,
} from "../../scripts/check-catalog-dcr.ts";
import { readCatalogServers } from "../../src/connectors/catalog/read.ts";
import { getCredentialStore } from "../../src/tools/credential-store.ts";
import { _clearAll, register as registerFlow } from "../../src/tools/oauth-flow-registry.ts";
import { CONNECTOR_FIXTURE_DIR } from "../helpers/connector-fixtures.ts";
import {
  installTestCredentialStore,
  resetTestCredentialStore,
} from "../helpers/credential-store.ts";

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

// The probe signs in as whatever client it is given: here one whose callback and
// document sit at paths no deployment serves, as a catalog's own check may.
const REDIRECT = "https://check.example.com/sign-in-check/callback";
const DOCUMENT = "https://check.example.com/sign-in-check/client.json";
const ISSUER = "https://mcp.example.com";

type Entry = Parameters<typeof checkEntry>[0];

/** A `dcr` catalog entry at the fake vendor, with `connector` in its NimbleBrain block. */
function entryWith(connector: Record<string, unknown> = {}): Entry {
  return {
    name: "com.example/mcp",
    description: "dcr vendor",
    version: "1.0.0",
    remotes: [{ type: "streamable-http", url: `${ISSUER}/mcp` }],
    _meta: { "ai.nimblebrain/connector": { auth: "dcr", ...connector } },
  } as Entry;
}

/** A response body that fails as it is read, as a connection reset mid-page does. */
function brokenBody(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.error(new Error("connection reset"));
    },
  });
}

/** The vendor's redirect on to its own sign-in page. */
const login = () => new Response(null, { status: 302, headers: { location: `${ISSUER}/login` } });

/**
 * A redirect back to our callback carrying `error` and the `state` of
 * `request`, as a spec-following refusal is. `state` stands in for the
 * request's when given, and `null` leaves it out.
 */
function refusal(error: string, request: URL, state?: string | null): Response {
  const back = new URL(REDIRECT);
  back.searchParams.set("error", error);
  const echoed = state === undefined ? request.searchParams.get("state") : state;
  if (echoed !== null) back.searchParams.set("state", echoed);
  return new Response(null, { status: 302, headers: { location: back.toString() } });
}

interface VendorOptions {
  /** What the authorization server's metadata advertises in `scopes_supported`. */
  scopes?: string[];
  /** Answers /authorize, given the request's URL. Default: the vendor's login redirect. */
  authorize?: (request: URL) => Response;
  /** Answers /register. Default: a registered client. */
  register?: () => Response;
  /** Fields laid over the authorization server's metadata; `undefined` drops one. */
  metadata?: Record<string, unknown>;
  /** Answers the MCP endpoint by method. Default: 401. */
  endpoint?: (method: string) => Response;
}

/**
 * A vendor with an MCP endpoint and an authorization server at one origin.
 * Records each /authorize request and how many clients registered.
 */
function vendor(opts: VendorOptions = {}) {
  const seen = { authorize: [] as URL[], register: 0 };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      const metadata: Record<string, unknown> = {
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        registration_endpoint: `${ISSUER}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        ...(opts.scopes ? { scopes_supported: opts.scopes } : {}),
        ...opts.metadata,
      };
      for (const key of Object.keys(metadata))
        if (metadata[key] === undefined) delete metadata[key];
      return Response.json(metadata);
    }
    if (url.pathname === "/register") {
      seen.register++;
      return (
        opts.register?.() ??
        Response.json({ client_id: "probe-client", redirect_uris: [REDIRECT] }, { status: 201 })
      );
    }
    if (url.pathname === "/authorize") {
      seen.authorize.push(url);
      return (opts.authorize ?? login)(url);
    }
    if (url.pathname === "/mcp" || url.pathname === "/sse") {
      return opts.endpoint?.(method) ?? new Response(null, { status: 401 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return {
    fetchImpl,
    seen,
    /** The `prompt` of each /authorize request, in order. */
    prompts: () => seen.authorize.map((u) => u.searchParams.get("prompt")),
    /** The `scope` of each /authorize request, in order. */
    scopes: () => seen.authorize.map((u) => u.searchParams.get("scope")),
  };
}

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
  _clearAll();
  resetTestCredentialStore();
});

/** Probe `entry` against `v`. */
async function probe(v: ReturnType<typeof vendor>, entry: Entry = entryWith(), document?: string) {
  globalThis.fetch = v.fetchImpl;
  return checkEntry(entry, REDIRECT, document);
}

describe("check-catalog-dcr checkEntry: sign-in starts", () => {
  test("a vendor whose registration refuses our redirect URI fails, in the vendor's words", async () => {
    const v = vendor({
      register: () =>
        Response.json(
          { error: "invalid_redirect_uri", error_description: "redirect URI not in the allowlist" },
          { status: 400 },
        ),
    });
    const r = await probe(v);
    expect(r.pass).toBe(false);
    expect(r.failureReason).toStartWith("sign-in could not start: ");
    expect(r.failureReason).toContain("redirect URI not in the allowlist");
    expect(v.seen.authorize).toHaveLength(0);
  });

  test("an authorization server with no registration endpoint fails", async () => {
    const r = await probe(vendor({ metadata: { registration_endpoint: undefined } }));
    expect(r.pass).toBe(false);
    expect(r.failureReason).toContain("does not support dynamic client registration");
  });

  test("the link sent is the one sign-in hands out: its client, callback, PKCE and state", async () => {
    const v = vendor();
    const r = await probe(v);
    expect(r.pass).toBe(true);
    expect(r.client).toBe("registered");
    expect(v.seen.register).toBe(1);
    const [link] = v.seen.authorize;
    expect(link?.searchParams.get("client_id")).toBe("probe-client");
    expect(link?.searchParams.get("redirect_uri")).toBe(REDIRECT);
    expect(link?.searchParams.get("code_challenge_method")).toBe("S256");
    // The state sign-in sends: some vendors reject a short one as missing.
    expect(link?.searchParams.get("state")?.length).toBeGreaterThanOrEqual(43);
  });

  test("what the entry configures is on the link: its scopes and its extra parameters", async () => {
    const v = vendor({ scopes: ["read", "write", "admin"] });
    await probe(
      v,
      entryWith({ requiredScopes: ["read"], additionalAuthorizationParams: { audience: "api" } }),
    );
    expect(v.scopes()).toEqual(["read"]);
    expect(v.seen.authorize[0]?.searchParams.get("audience")).toBe("api");
  });
});

describe("check-catalog-dcr checkEntry at /authorize", () => {
  test("a Cloudflare challenge passes, marked unverified", async () => {
    const r = await probe(
      vendor({
        authorize: () =>
          new Response("<title>Just a moment...</title>", {
            status: 403,
            headers: { "cf-mitigated": "challenge" },
          }),
      }),
    );
    expect(r.pass).toBe(true);
    expect(r.unverified).toContain("bot challenge");
    expect(formatStatus(r)).toStartWith("⚠ ok (DCR registered; ");
  });

  test("a vendor's own 400 fails", async () => {
    const r = await probe(
      vendor({ authorize: () => new Response("Invalid redirect URI", { status: 400 }) }),
    );
    expect(r.pass).toBe(false);
    expect(r.unverified).toBeUndefined();
    expect(formatStatus(r)).toBe(
      "✗ FAIL — /authorize rejected our redirect URI: HTTP 400: Invalid redirect URI",
    );
  });

  test("a redirect to the vendor's own error page fails, with what the vendor said", async () => {
    const r = await probe(
      vendor({
        authorize: () =>
          new Response(null, {
            status: 302,
            headers: {
              location: `${ISSUER}/error?error=invalid_request&error_description=${encodeURIComponent("Only loopback\n  redirect URIs are allowed")}`,
            },
          }),
      }),
    );
    expect(r.pass).toBe(false);
    // The description is quoted on one line.
    expect(formatStatus(r)).toBe(
      `✗ FAIL — /authorize answered with an error: HTTP 302 → ${ISSUER}/error with error=invalid_request: Only loopback redirect URIs are allowed`,
    );
  });

  test("a redirect back to our callback with an error sign-in has no link left for fails", async () => {
    const r = await probe(vendor({ authorize: (request) => refusal("access_denied", request) }));
    expect(r.pass).toBe(false);
    expect(formatStatus(r)).toBe(
      "✗ FAIL — /authorize answered with an error: HTTP 302 → our callback with error=access_denied",
    );
  });

  test("a redirect onward that names no error passes", async () => {
    const r = await probe(vendor());
    expect(formatStatus(r)).toBe("✓ ok (DCR + authorize end-to-end)");
  });

  test("a login page passes, verified end to end", async () => {
    const r = await probe(vendor({ authorize: () => new Response("<title>Sign in</title>") }));
    expect(formatStatus(r)).toBe("✓ ok (DCR + authorize end-to-end)");
  });

  test("a page whose body breaks off still passes on its status", async () => {
    const r = await probe(vendor({ authorize: () => new Response(brokenBody(), { status: 200 }) }));
    expect(r.pass).toBe(true);
  });

  test("a 400 whose body breaks off still fails on its status", async () => {
    const r = await probe(vendor({ authorize: () => new Response(brokenBody(), { status: 400 }) }));
    expect(formatStatus(r)).toBe("✗ FAIL — /authorize rejected our redirect URI: HTTP 400: ");
  });

  test("a redirect whose body breaks off still passes on its status", async () => {
    const r = await probe(
      vendor({
        authorize: () =>
          new Response(brokenBody(), { status: 302, headers: { location: `${ISSUER}/login` } }),
      }),
    );
    expect(r.pass).toBe(true);
  });

  test("a bot challenge whose body breaks off is still a challenge", async () => {
    const r = await probe(
      vendor({
        authorize: () =>
          new Response(brokenBody(), { status: 403, headers: { "cf-mitigated": "challenge" } }),
      }),
    );
    expect(r.pass).toBe(true);
    expect(r.unverified).toContain("bot challenge");
  });
});

describe("check-catalog-dcr checkEntry with the sign-in prompt", () => {
  const OIDC = ["openid", "read"];

  test("a server that advertises openid is sent sign-in's login, and a sign-in page is accepted", async () => {
    const v = vendor({ scopes: OIDC });
    const r = await probe(v);
    // The link, then the flow's link without login, sent to compare the answers.
    expect(v.prompts()).toEqual(["login", null]);
    expect(r.pass).toBe(true);
    expect(r.prompt).toEqual({
      sent: "login",
      outcome: "accepted",
      detail: `HTTP 302 → ${ISSUER}/login`,
    });
  });

  test("login joins the consent an offline_access request carries", async () => {
    const v = vendor();
    const r = await probe(v, entryWith({ requiredScopes: ["openid", "offline_access"] }));
    expect(v.prompts()).toEqual(["login consent", "consent"]);
    expect(r.prompt?.sent).toBe("login consent");
  });

  test("a server that does not advertise openid is not asked, and gets one request", async () => {
    const v = vendor({ scopes: ["read"] });
    const r = await probe(v);
    expect(v.prompts()).toEqual([null]);
    expect(r.prompt).toEqual({
      outcome: "not-asked",
      detail: "the server does not advertise openid",
    });
  });

  test("configured scopes without openid are not asked, though the server advertises it", async () => {
    const v = vendor({ scopes: OIDC });
    const r = await probe(v, entryWith({ requiredScopes: ["read"] }));
    expect(v.prompts()).toEqual([null]);
    expect(r.prompt?.detail).toBe("requiredScopes leave out openid");
  });

  test("an entry's own prompt is on the link as written, with no login and no second request", async () => {
    const v = vendor({ scopes: OIDC });
    const r = await probe(
      v,
      entryWith({ additionalAuthorizationParams: { prompt: "select_account" } }),
    );
    expect(v.prompts()).toEqual(["select_account"]);
    expect(r.pass).toBe(true);
    expect(formatPromptCheck(r.prompt!)).toBe(
      "· not asked (the entry's own prompt=select_account is on the link)",
    );
  });

  test("an entry's own prompt that the vendor refuses fails the entry: nothing retries it", async () => {
    const v = vendor({
      scopes: OIDC,
      authorize: (request) => refusal("invalid_request", request),
    });
    const r = await probe(v, entryWith({ additionalAuthorizationParams: { prompt: "consent" } }));
    expect(v.prompts()).toEqual(["consent"]);
    expect(r.pass).toBe(false);
    expect(r.failureReason).toContain("our callback with error=invalid_request");
  });

  test("a redirect back with invalid_request passes: sign-in goes on without login, and the vendor takes that", async () => {
    const v = vendor({
      scopes: OIDC,
      authorize: (request) =>
        request.searchParams.has("prompt") ? refusal("invalid_request", request) : login(),
    });
    const r = await probe(v);
    expect(v.prompts()).toEqual(["login", null]);
    expect(r.pass).toBe(true);
    expect(r.prompt?.outcome).toBe("retried");
    expect(formatPromptCheck(r.prompt!)).toBe(
      `↻ prompt=login: refused with invalid_request; sign-in goes on without it (without it, HTTP 302 → ${ISSUER}/login)`,
    );
  });

  test("a vendor that refuses login and then the link without it fails: sign-in ends there", async () => {
    const v = vendor({
      scopes: OIDC,
      authorize: (request) =>
        request.searchParams.has("prompt")
          ? refusal("invalid_request", request)
          : new Response("Invalid redirect URI", { status: 400 }),
    });
    const r = await probe(v);
    expect(v.prompts()).toEqual(["login", null]);
    expect(r.pass).toBe(false);
    expect(r.prompt).toBeUndefined();
    expect(r.failureReason).toBe(
      "/authorize rejected our redirect URI: HTTP 400: Invalid redirect URI",
    );
  });

  test.each([
    ["without the request's state", null],
    ["with another flow's state", "not-this-flows-state"],
  ])(
    "invalid_request back %s is not retried, so the entry fails and names the fix",
    async (_label, state) => {
      const v = vendor({
        scopes: OIDC,
        authorize: (request) =>
          request.searchParams.has("prompt") ? refusal("invalid_request", request, state) : login(),
      });
      const r = await probe(v);
      expect(r.pass).toBe(false);
      expect(r.prompt?.outcome).toBe("refused");
      expect(r.failureReason).toContain("Set a prompt the vendor accepts");
    },
  );

  test("a refusal that names another pending sign-in's state does not move that sign-in", async () => {
    // Every entry's flow is pending at once. A vendor that hands back one that
    // is not this link's must not get that flow's next link credited to it.
    let asked = 0;
    const other = registerFlow(
      "another-entrys-state",
      { kind: "workspace", wsId: "ws_0076759dbbe19fcc" },
      "another-entry",
      60_000,
      () => {
        asked++;
        return `${ISSUER}/authorize?state=another-entrys-state`;
      },
    );
    other.catch(() => {});
    const v = vendor({
      scopes: OIDC,
      authorize: (request) =>
        request.searchParams.get("state") === "another-entrys-state"
          ? login()
          : refusal("invalid_request", request, "another-entrys-state"),
    });
    const r = await probe(v);
    expect(asked).toBe(0);
    expect(r.pass).toBe(false);
    expect(v.seen.authorize.map((u) => u.searchParams.get("state"))).not.toContain(
      "another-entrys-state",
    );
  });

  test("a refused login whose retry meets a bot challenge is unverified, not unasked", async () => {
    const v = vendor({
      authorize: (request) =>
        request.searchParams.has("prompt")
          ? refusal("invalid_request", request)
          : new Response("challenge", { status: 403, headers: { "cf-mitigated": "challenge" } }),
    });
    const r = await probe(v, entryWith({ requiredScopes: ["read", "openid"] }));
    expect(v.prompts()).toEqual(["login", null]);
    expect(r.pass).toBe(true);
    expect(r.prompt).toEqual({
      sent: "login",
      outcome: "unverified",
      detail: "refused with invalid_request, and the link without it is behind a bot challenge",
    });
  });

  test("an authorize endpoint that already carries a prompt is not asked, and the report says why", async () => {
    const v = vendor({
      scopes: OIDC,
      metadata: { authorization_endpoint: `${ISSUER}/authorize?prompt=none` },
    });
    const r = await probe(v);
    expect(v.prompts()).toEqual(["none"]);
    expect(r.prompt).toEqual({
      sent: "none",
      outcome: "not-asked",
      detail: "the link already carries prompt=none",
    });
  });

  test("another error back for login alone fails the entry: sign-in does not go on from it", async () => {
    const v = vendor({
      scopes: OIDC,
      authorize: (request) =>
        request.searchParams.has("prompt") ? refusal("access_denied", request) : login(),
    });
    const r = await probe(v);
    expect(r.pass).toBe(false);
    expect(r.prompt).toEqual({
      sent: "login",
      outcome: "refused",
      detail: "HTTP 302 → our callback with error=access_denied",
    });
  });

  test("the vendor's own error page for login alone fails the entry and names the fix", async () => {
    const v = vendor({
      scopes: OIDC,
      authorize: (request) =>
        request.searchParams.has("prompt")
          ? new Response("Unsupported prompt value", { status: 400 })
          : login(),
    });
    const r = await probe(v);
    expect(v.prompts()).toEqual(["login", null]);
    expect(r.pass).toBe(false);
    expect(r.prompt?.outcome).toBe("error-page");
    expect(r.failureReason).toBe(
      `/authorize answers prompt=login with its own error page, which sign-in never hears of: HTTP 400: Unsupported prompt value. The link without login gets HTTP 302 → ${ISSUER}/login. Set a prompt the vendor accepts in the entry's additionalAuthorizationParams`,
    );
    expect(formatPromptCheck(r.prompt!)).toBe(
      "✗ prompt=login: the vendor's own error page (HTTP 400: Unsupported prompt value)",
    );
  });

  test("a redirect to the vendor's own error page for login alone fails the entry", async () => {
    const v = vendor({
      scopes: OIDC,
      authorize: (request) =>
        request.searchParams.has("prompt")
          ? new Response(null, {
              status: 302,
              headers: { location: `${ISSUER}/error?error=invalid_request` },
            })
          : login(),
    });
    const r = await probe(v);
    expect(r.pass).toBe(false);
    expect(r.prompt?.outcome).toBe("error-page");
  });

  test("an error page for the link with and without login is the sign-in's failure, not the prompt's", async () => {
    const v = vendor({
      scopes: OIDC,
      authorize: () => new Response("Invalid redirect URI", { status: 400 }),
    });
    const r = await probe(v);
    expect(v.prompts()).toEqual(["login", null]);
    expect(r.prompt).toBeUndefined();
    expect(r.failureReason).toBe(
      "/authorize rejected our redirect URI: HTTP 400: Invalid redirect URI",
    );
  });

  test("an answer that differs from the one without login shows both", async () => {
    const v = vendor({
      scopes: OIDC,
      authorize: (request) =>
        request.searchParams.has("prompt")
          ? new Response("<title>Something went wrong</title>")
          : login(),
    });
    const r = await probe(v);
    expect(r.pass).toBe(true);
    expect(r.prompt?.detail).toBe(
      `HTTP 200 "Something went wrong"; without it, HTTP 302 → ${ISSUER}/login`,
    );
  });

  test("a bot challenge leaves the prompt unverified", async () => {
    const v = vendor({
      scopes: OIDC,
      authorize: () =>
        new Response("challenge", { status: 403, headers: { "cf-mitigated": "challenge" } }),
    });
    const r = await probe(v);
    expect(r.pass).toBe(true);
    expect(r.prompt?.outcome).toBe("unverified");
    expect(v.prompts()).toEqual(["login"]);
  });
});

describe("check-catalog-dcr checkEntry with the identity scopes sign-in adds", () => {
  const OIDC = ["openid", "email", "read"];

  test("with no scope discovered the link carries none, so nothing joins it", async () => {
    const v = vendor({ scopes: OIDC });
    await probe(v);
    // An absent scope asks for the server's default grant; identity scopes would narrow it.
    expect(v.scopes()[0]).toBeNull();
  });

  test("a vendor that refuses them with invalid_scope passes: sign-in goes on without", async () => {
    const withResourceScopes = vendor({ scopes: OIDC });
    const inner = withResourceScopes.fetchImpl;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({
          resource: `${ISSUER}/mcp`,
          authorization_servers: [ISSUER],
          scopes_supported: ["read"],
        });
      }
      if (url.pathname === "/authorize" && url.searchParams.get("scope")?.includes("openid")) {
        withResourceScopes.seen.authorize.push(url);
        return refusal("invalid_scope", url);
      }
      return inner(input, init);
    }) as typeof fetch;
    globalThis.fetch = fetchImpl;
    const r = await checkEntry(entryWith(), REDIRECT);
    expect(withResourceScopes.scopes()).toEqual(["read openid email", "read", "read"]);
    expect(r.pass).toBe(true);
    expect(r.identityScopesRefused).toBe(true);
    expect(formatStatus(r)).toBe(
      "✓ ok (DCR + authorize end-to-end; identity scopes refused, sign-in goes on without)",
    );
    // The fresh login stays on the link sign-in falls back to.
    expect(withResourceScopes.prompts()).toEqual(["login", "login", null]);
  });
});

describe("check-catalog-dcr openProbe", () => {
  test("closing puts back the credential store that was installed before", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-probe-store-"));
    try {
      const mine = installTestCredentialStore(dir);
      const opened = openProbe([entryWith()], REDIRECT);
      try {
        expect(getCredentialStore()).not.toBe(mine);
      } finally {
        opened.close();
      }
      expect(getCredentialStore()).toBe(mine);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("check-catalog-dcr report lines", () => {
  const base = {
    name: "com.example/mcp",
    url: `${ISSUER}/mcp`,
    pass: true,
    reachability: { ok: true },
    identityScopesRefused: true as const,
    unverified: "/authorize is behind a bot challenge, so the redirect check is unverified",
  };

  test("an unverified entry still says the identity scopes were refused", () => {
    expect(formatStatus({ ...base, client: "registered" })).toBe(
      "⚠ ok (DCR registered; /authorize is behind a bot challenge, so the redirect check is unverified; identity scopes refused, sign-in goes on without)",
    );
    expect(formatStatus({ ...base, client: "metadata-document" })).toEndWith(
      "; identity scopes refused, sign-in goes on without)",
    );
  });

  test("a refused prompt reads as the end of sign-in", () => {
    expect(
      formatPromptCheck({ sent: "login", outcome: "refused", detail: "HTTP 302 → our callback" }),
    ).toBe("✗ prompt=login: refused, and sign-in ends there (HTTP 302 → our callback)");
  });
});

describe("check-catalog-dcr checkEntry with a client metadata document", () => {
  /** A vendor whose registration is closed; `documents` says whether it takes a document. */
  function documentVendor(documents: boolean, authorize: (request: URL) => Response) {
    return vendor({
      authorize,
      register: () => new Response("Maximum number of registered clients reached", { status: 503 }),
      metadata: documents ? { client_id_metadata_document_supported: true } : {},
    });
  }
  const clientIds = (v: ReturnType<typeof vendor>) =>
    v.seen.authorize.map((u) => u.searchParams.get("client_id"));

  test("a vendor that takes one is sent the document as client_id, without registering", async () => {
    const v = documentVendor(true, () => new Response("consent", { status: 200 }));
    const r = await probe(v, entryWith(), DOCUMENT);
    expect(formatStatus(r)).toBe("✓ ok (client metadata document + authorize)");
    expect(v.seen.register).toBe(0);
    expect(clientIds(v)).toEqual([DOCUMENT]);
  });

  test("a vendor that refuses the document fails", async () => {
    const v = documentVendor(true, () => new Response("Unknown client_id", { status: 400 }));
    const r = await probe(v, entryWith(), DOCUMENT);
    expect(formatStatus(r)).toBe(
      "✗ FAIL — /authorize rejected our client metadata document: HTTP 400: Unknown client_id",
    );
  });

  test("a bot challenge passes, marked unverified", async () => {
    const v = documentVendor(
      true,
      () => new Response("challenge", { status: 403, headers: { "cf-mitigated": "challenge" } }),
    );
    const r = await probe(v, entryWith(), DOCUMENT);
    expect(r.pass).toBe(true);
    expect(formatStatus(r)).toStartWith("⚠ ok (client metadata document; ");
  });

  test("the link without login carries the document too, and an error page for login alone fails", async () => {
    const v = documentVendor(true, (request) =>
      request.searchParams.has("prompt")
        ? new Response("Unsupported prompt value", { status: 400 })
        : new Response("consent", { status: 200 }),
    );
    const r = await probe(v, entryWith({ requiredScopes: ["openid"] }), DOCUMENT);
    expect(r.pass).toBe(false);
    expect(r.prompt?.outcome).toBe("error-page");
    expect(v.seen.register).toBe(0);
    expect(clientIds(v)).toEqual([DOCUMENT, DOCUMENT]);
  });

  test("with no document given, the same vendor registers, and its closed registration fails", async () => {
    const v = documentVendor(true, () => new Response("consent", { status: 200 }));
    const r = await probe(v);
    expect(r.pass).toBe(false);
    expect(r.failureReason).toStartWith("sign-in could not start: ");
    expect(v.seen.register).toBe(1);
  });

  test("with no document given, the instance's own document is not presented in its place", async () => {
    // An instance with an https public origin serves a document of its own, which
    // sign-in presents by default. The probe signs in as the client it was given.
    const before = process.env.NB_PUBLIC_ORIGIN;
    process.env.NB_PUBLIC_ORIGIN = "https://prod.example.com";
    try {
      const v = vendor({ metadata: { client_id_metadata_document_supported: true } });
      const r = await probe(v);
      expect(r.client).toBe("registered");
      expect(v.seen.register).toBe(1);
      expect(clientIds(v)).toEqual(["probe-client"]);
    } finally {
      if (before === undefined) delete process.env.NB_PUBLIC_ORIGIN;
      else process.env.NB_PUBLIC_ORIGIN = before;
    }
  });

  test("a vendor that does not advertise support registers even when a document is given", async () => {
    const v = documentVendor(false, () => new Response("consent", { status: 200 }));
    const r = await probe(v, entryWith(), DOCUMENT);
    expect(r.pass).toBe(false);
    expect(v.seen.register).toBe(1);
    expect(clientIds(v)).toEqual([]);
  });
});

describe("check-catalog-dcr checkEntry reachability", () => {
  const sse = {
    ...entryWith(),
    remotes: [{ type: "sse", url: `${ISSUER}/sse` }],
  } as Entry;

  test("a retired endpoint (410 Gone) fails", async () => {
    const r = await probe(
      vendor({ endpoint: () => new Response("moved to /mcp", { status: 410 }) }),
      sse,
    );
    expect(r.pass).toBe(false);
    expect(formatStatus(r)).toBe("✗ FAIL — unreachable (HTTP 410)");
  });

  test("a 404 on HEAD and GET is not trusted when POST answers", async () => {
    const r = await probe(
      vendor({
        endpoint: (method) => new Response(null, { status: method === "POST" ? 401 : 404 }),
      }),
      sse,
    );
    expect(r.reachability).toEqual({ ok: true, status: 401 });
  });

  test("a 404 on every method fails", async () => {
    const r = await probe(vendor({ endpoint: () => new Response(null, { status: 404 }) }), sse);
    expect(r.pass).toBe(false);
    expect(formatStatus(r)).toBe("✗ FAIL — unreachable (HTTP 404)");
  });

  test("a 404 on HEAD alone is not trusted when GET answers", async () => {
    const r = await probe(
      vendor({
        endpoint: (method) => new Response(null, { status: method === "HEAD" ? 404 : 401 }),
      }),
      sse,
    );
    expect(r.reachability).toEqual({ ok: true, status: 401 });
  });

  test("cancels an open response body instead of waiting on it", async () => {
    let cancelled = 0;
    const openStream = () =>
      new ReadableStream({
        cancel() {
          cancelled++;
        },
      });
    let asked = 0;
    const r = await probe(
      vendor({
        endpoint: (method) => {
          asked++;
          return method === "HEAD"
            ? new Response(openStream(), { status: 404 })
            : new Response(openStream(), { status: 401 });
        },
      }),
      sse,
    );
    expect(r.reachability.ok).toBe(true);
    // HEAD and the confirming GET. Sign-in sends an OAuth-only entry's server nothing.
    expect(asked).toBe(2);
    expect(cancelled).toBe(2);
  });
});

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
