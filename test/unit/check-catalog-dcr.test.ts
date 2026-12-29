import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  checkEntry,
  formatPromptCheck,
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

/** A response body that fails as it is read, as a connection reset mid-page does. */
function brokenBody(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.error(new Error("connection reset"));
    },
  });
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
  function vendor(authorize: (url: URL) => Response): typeof fetch {
    return (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json(asMetadata("https://mcp.example.com"));
      }
      if (url.pathname === "/register") return Response.json({ client_id: "probe-client" });
      if (url.pathname === "/authorize") return authorize(url);
      if (url.pathname === "/mcp") return new Response(null, { status: 401 });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
  }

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

  test("a redirect to the vendor's own error page fails, with what the vendor said", async () => {
    globalThis.fetch = vendor(
      () =>
        new Response(null, {
          status: 302,
          headers: {
            location:
              "https://mcp.example.com/error?error=invalid_request&error_description=The+redirect_uri+does+not+match",
          },
        }),
    );
    const r = await checkEntry(entry, REDIRECT);
    expect(r.pass).toBe(false);
    expect(r.prompt).toBeUndefined();
    expect(formatStatus(r)).toBe(
      "✗ FAIL — /authorize answered with an error: HTTP 302 → https://mcp.example.com/error with error=invalid_request: The redirect_uri does not match",
    );
  });

  test("a redirect back to our callback with an error fails: nothing retries the plain request", async () => {
    globalThis.fetch = vendor(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: `${REDIRECT}?error=unauthorized_client&state=s` },
        }),
    );
    const r = await checkEntry(entry, REDIRECT);
    expect(formatStatus(r)).toBe(
      "✗ FAIL — /authorize answered with an error: HTTP 302 → our callback with error=unauthorized_client",
    );
  });

  test("a description that spans lines is quoted on one", async () => {
    globalThis.fetch = vendor(
      () =>
        new Response(null, {
          status: 302,
          headers: {
            location: `${REDIRECT}?error=invalid_request&error_description=Bad+request.%0D%0A++Unknown+client.`,
          },
        }),
    );
    const r = await checkEntry(entry, REDIRECT);
    expect(formatStatus(r)).toBe(
      "✗ FAIL — /authorize answered with an error: HTTP 302 → our callback with error=invalid_request: Bad request. Unknown client.",
    );
  });

  test("a redirect onward that names no error passes", async () => {
    globalThis.fetch = vendor(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://mcp.example.com/login?next=%2Fauthorize" },
        }),
    );
    const r = await checkEntry(entry, REDIRECT);
    expect(formatStatus(r)).toBe("✓ ok (DCR + authorize end-to-end)");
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

  test("a page whose body breaks off still passes on its status", async () => {
    globalThis.fetch = vendor(() => new Response(brokenBody(), { status: 200 }));
    const r = await checkEntry(entry, REDIRECT);
    expect(formatStatus(r)).toBe("✓ ok (DCR + authorize end-to-end)");
  });

  test("a 400 whose body breaks off still fails on its status", async () => {
    globalThis.fetch = vendor(() => new Response(brokenBody(), { status: 400 }));
    const r = await checkEntry(entry, REDIRECT);
    expect(formatStatus(r)).toBe("✗ FAIL — /authorize rejected our redirect URI: HTTP 400: ");
  });

  test("a redirect whose body breaks off still passes on its status", async () => {
    globalThis.fetch = vendor(
      () =>
        new Response(brokenBody(), {
          status: 302,
          headers: { location: "https://mcp.example.com/login" },
        }),
    );
    const r = await checkEntry(entry, REDIRECT);
    expect(formatStatus(r)).toBe("✓ ok (DCR + authorize end-to-end)");
  });

  test("a bot challenge whose body breaks off is still a challenge", async () => {
    globalThis.fetch = vendor(
      () => new Response(brokenBody(), { status: 403, headers: { "cf-mitigated": "challenge" } }),
    );
    const r = await checkEntry(entry, REDIRECT);
    expect(r.pass).toBe(true);
    expect(r.unverified).toContain("bot challenge");
  });
});

describe("check-catalog-dcr checkEntry with the sign-in prompt", () => {
  const origFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  const REDIRECT = "https://nb.example.com/v1/mcp-auth/callback";
  const ISSUER = "https://mcp.example.com";
  /** The vendor's redirect on to its own sign-in page. */
  const login = () =>
    new Response(null, { status: 302, headers: { location: "https://mcp.example.com/login" } });

  function entryWith(connector: Record<string, unknown> = {}) {
    return {
      name: "com.example/mcp",
      description: "dcr vendor",
      version: "1.0.0",
      remotes: [{ type: "streamable-http", url: "https://mcp.example.com/mcp" }],
      _meta: { "ai.nimblebrain/connector": { auth: "dcr", ...connector } },
    } as Parameters<typeof checkEntry>[0];
  }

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

  /**
   * A vendor whose discovery and registration succeed. `scopes` is what its
   * metadata advertises; `authorize` answers /authorize given the request's
   * `prompt` and its URL; `resourceScopes` is the scope its protected-resource
   * metadata names, and `authorizationEndpoint` replaces the endpoint its
   * metadata names. Records each `prompt` it was sent.
   */
  function vendor(
    scopes: string[],
    authorize: (prompt: string | null, request: URL) => Response,
    {
      resourceScopes,
      authorizationEndpoint,
    }: { resourceScopes?: string; authorizationEndpoint?: string } = {},
  ) {
    const prompts: (string | null)[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          ...asMetadata(ISSUER),
          scopes_supported: scopes,
          ...(authorizationEndpoint ? { authorization_endpoint: authorizationEndpoint } : {}),
        });
      }
      if (url.pathname === "/register") return Response.json({ client_id: "probe-client" });
      if (url.pathname === "/authorize") {
        const prompt = url.searchParams.get("prompt");
        prompts.push(prompt);
        return authorize(prompt, url);
      }
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp" && resourceScopes) {
        return Response.json({
          resource: "https://mcp.example.com/mcp",
          authorization_servers: [ISSUER],
          scopes_supported: resourceScopes.split(" "),
        });
      }
      if (url.pathname === "/mcp") return new Response(null, { status: 401 });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    return { fetchImpl, prompts };
  }

  test("a server that advertises openid is asked with prompt=login, and a sign-in page is accepted", async () => {
    const v = vendor(["openid", "read"], login);
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entryWith(), REDIRECT);
    expect(v.prompts).toEqual([null, "login"]);
    expect(r.pass).toBe(true);
    expect(r.prompt).toEqual({
      sent: "login",
      outcome: "accepted",
      detail: "HTTP 302 → https://mcp.example.com/login",
    });
    expect(formatPromptCheck(r.prompt!)).toBe(
      "✓ prompt=login: accepted (HTTP 302 → https://mcp.example.com/login)",
    );
  });

  test("login joins the prompt the request already carries", async () => {
    // The SDK pairs `offline_access` with `prompt=consent`.
    const v = vendor(["openid", "offline_access"], login, {
      resourceScopes: "read offline_access",
    });
    globalThis.fetch = v.fetchImpl;
    await checkEntry(entryWith(), REDIRECT);
    expect(v.prompts).toEqual(["consent", "login consent"]);
  });

  test("a server that does not advertise openid is not asked", async () => {
    const v = vendor(["read", "write"], login);
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entryWith(), REDIRECT);
    expect(v.prompts).toEqual([null]);
    expect(r.pass).toBe(true);
    expect(formatPromptCheck(r.prompt!)).toBe("· not asked (the server does not advertise openid)");
  });

  test.each(["none", "login"])(
    "a request that already carries prompt=%s is not asked, as sign-in leaves it",
    async (carried) => {
      const v = vendor(["openid"], login, {
        authorizationEndpoint: `${ISSUER}/authorize?prompt=${carried}`,
      });
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(entryWith(), REDIRECT);
      expect(v.prompts).toEqual([carried]);
      expect(r.pass).toBe(true);
      expect(formatPromptCheck(r.prompt!)).toBe(
        `· not asked (the request already carries prompt=${carried})`,
      );
    },
  );

  test("a redirect back with invalid_request passes: sign-in retries without login", async () => {
    const v = vendor(["openid"], (prompt, request) =>
      prompt ? refusal("invalid_request", request) : login(),
    );
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entryWith(), REDIRECT);
    // Step 5, the request with `login`, then the retry sign-in sends without it.
    expect(v.prompts).toEqual([null, "login", null]);
    expect(r.pass).toBe(true);
    expect(formatStatus(r)).toBe("✓ ok (DCR + authorize end-to-end)");
    expect(r.prompt?.outcome).toBe("retried");
    expect(formatPromptCheck(r.prompt!)).toBe(
      "↻ prompt=login: refused with invalid_request; sign-in retries without it (without it, HTTP 302 → https://mcp.example.com/login)",
    );
  });

  test("a retry without login that the vendor then refuses leaves the prompt unverified", async () => {
    let asked = 0;
    const v = vendor(["openid"], (prompt, request) => {
      asked++;
      if (prompt) return refusal("invalid_request", request);
      // Step 5's request passes; the same request as the retry does not.
      return asked === 1 ? login() : new Response("Try again later", { status: 503 });
    });
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entryWith(), REDIRECT);
    expect(r.pass).toBe(true);
    expect(formatPromptCheck(r.prompt!)).toBe(
      "⚠ prompt=login: unverified (the retry without it got HTTP 503: Try again later)",
    );
  });

  test.each([
    ["no state", null],
    ["another state", "not-the-request's"],
  ])(
    "invalid_request back with %s is a refusal: sign-in cannot find the flow to retry",
    async (_label, state) => {
      const v = vendor(["openid"], (prompt, request) =>
        prompt ? refusal("invalid_request", request, state) : login(),
      );
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(entryWith(), REDIRECT);
      expect(r.pass).toBe(true);
      expect(formatPromptCheck(r.prompt!)).toBe(
        "⚠ prompt=login: refused (HTTP 302 → our callback with error=invalid_request, without the request's state)",
      );
    },
  );

  test("a redirect back with another error is reported, not failed", async () => {
    const v = vendor(["openid"], (prompt, request) =>
      prompt ? refusal("access_denied", request) : login(),
    );
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entryWith(), REDIRECT);
    expect(r.pass).toBe(true);
    expect(formatPromptCheck(r.prompt!)).toBe(
      "⚠ prompt=login: refused (HTTP 302 → our callback with error=access_denied)",
    );
  });

  test("the vendor's own error page fails the entry and names the fix", async () => {
    const v = vendor(["openid"], (prompt) =>
      prompt ? new Response("Unsupported prompt value", { status: 400 }) : login(),
    );
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entryWith(), REDIRECT);
    expect(r.pass).toBe(false);
    expect(r.prompt?.outcome).toBe("error-page");
    expect(formatStatus(r)).toBe(
      "✗ FAIL — /authorize answers prompt=login with its own error page, which sign-in's retry never sees: HTTP 400: Unsupported prompt value. Set a prompt the vendor accepts in the entry's additionalAuthorizationParams",
    );
    expect(formatPromptCheck(r.prompt!)).toBe(
      "✗ prompt=login: the vendor's own error page (HTTP 400: Unsupported prompt value)",
    );
  });

  test("an error page whose body breaks off still fails the entry", async () => {
    const v = vendor(["openid"], (prompt) =>
      prompt ? new Response(brokenBody(), { status: 400 }) : login(),
    );
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entryWith(), REDIRECT);
    expect(r.pass).toBe(false);
    expect(formatPromptCheck(r.prompt!)).toBe(
      "✗ prompt=login: the vendor's own error page (HTTP 400: )",
    );
  });

  test("a redirect to the vendor's own error page fails the entry", async () => {
    const v = vendor(["openid"], (prompt) =>
      prompt
        ? new Response(null, {
            status: 302,
            headers: { location: "https://mcp.example.com/error?error=invalid_request" },
          })
        : login(),
    );
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entryWith(), REDIRECT);
    expect(r.pass).toBe(false);
    expect(formatPromptCheck(r.prompt!)).toBe(
      "✗ prompt=login: the vendor's own error page (HTTP 302 → https://mcp.example.com/error with error=invalid_request)",
    );
  });

  test("a redirect to the vendor's own error page whose body breaks off still fails the entry", async () => {
    const v = vendor(["openid"], (prompt) =>
      prompt
        ? new Response(brokenBody(), {
            status: 302,
            headers: { location: "https://mcp.example.com/error?error=invalid_request" },
          })
        : login(),
    );
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entryWith(), REDIRECT);
    expect(r.pass).toBe(false);
    expect(formatPromptCheck(r.prompt!)).toBe(
      "✗ prompt=login: the vendor's own error page (HTTP 302 → https://mcp.example.com/error with error=invalid_request)",
    );
  });

  test("an answer that differs from the plain request's shows both", async () => {
    const v = vendor(["openid"], (prompt) =>
      prompt
        ? new Response("<html><title>Something went wrong</title></html>", { status: 200 })
        : login(),
    );
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entryWith(), REDIRECT);
    expect(r.pass).toBe(true);
    expect(formatPromptCheck(r.prompt!)).toBe(
      '✓ prompt=login: accepted (HTTP 200 "Something went wrong"; without it, HTTP 302 → https://mcp.example.com/login)',
    );
  });

  test("a bot challenge leaves the prompt unverified", async () => {
    const v = vendor(
      ["openid"],
      () => new Response("challenge", { status: 403, headers: { "cf-mitigated": "challenge" } }),
    );
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entryWith(), REDIRECT);
    expect(r.pass).toBe(true);
    expect(formatPromptCheck(r.prompt!)).toBe(
      "⚠ prompt=login: unverified (/authorize is behind a bot challenge)",
    );
  });

  test("a prompt request that fails leaves the prompt unverified", async () => {
    const v = vendor(["openid"], (prompt) => {
      if (prompt) throw new TypeError("connection reset");
      return login();
    });
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entryWith(), REDIRECT);
    expect(r.pass).toBe(true);
    expect(r.prompt).toEqual({ sent: "login", outcome: "unverified", detail: "connection reset" });
  });

  describe("an entry's own prompt is on the authorize request, the one request it gets", () => {
    const own = entryWith({ additionalAuthorizationParams: { prompt: "select_account" } });

    test("it is sent as written, with no login and no second request", async () => {
      const v = vendor(["openid"], login);
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(own, REDIRECT);
      expect(v.prompts).toEqual(["select_account"]);
      expect(formatStatus(r)).toBe("✓ ok (DCR + authorize end-to-end)");
      expect(formatPromptCheck(r.prompt!)).toBe(
        "· not asked (the entry's own prompt=select_account is on the authorize request)",
      );
    });

    test("a vendor that requires it passes", async () => {
      const v = vendor(["openid"], (prompt) =>
        prompt === "select_account" ? login() : new Response("prompt is required", { status: 400 }),
      );
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(own, REDIRECT);
      expect(formatStatus(r)).toBe("✓ ok (DCR + authorize end-to-end)");
    });

    test("it has no retry, so a redirect back with invalid_request fails the entry", async () => {
      const v = vendor(["openid"], (_prompt, request) => refusal("invalid_request", request));
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(own, REDIRECT);
      expect(v.prompts).toEqual(["select_account"]);
      expect(formatStatus(r)).toBe(
        "✗ FAIL — /authorize answered with an error: HTTP 302 → our callback with error=invalid_request",
      );
    });

    test("the vendor's own error page for it fails the entry", async () => {
      const v = vendor(["openid"], () => new Response("Bad prompt", { status: 400 }));
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(own, REDIRECT);
      expect(formatStatus(r)).toBe(
        "✗ FAIL — /authorize rejected our redirect URI: HTTP 400: Bad prompt",
      );
    });
  });

  describe("what the entry configures is on both requests", () => {
    /** A vendor that grants `granted` and answers any other scope with `invalid_scope`. */
    function grants(granted: string) {
      const scopes: (string | null)[] = [];
      const v = vendor(
        ["openid", "read", "write"],
        (_prompt, request) => {
          const scope = request.searchParams.get("scope");
          scopes.push(scope);
          return scope === granted ? login() : refusal("invalid_scope", request);
        },
        { resourceScopes: "read write" },
      );
      return { ...v, scopes };
    }

    test("requiredScopes replace the discovered scope, so a vendor that refuses the discovered ones passes", async () => {
      const v = grants("openid read");
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(entryWith({ requiredScopes: ["openid", "read"] }), REDIRECT);
      expect(v.scopes).toEqual(["openid read", "openid read"]);
      expect(v.prompts).toEqual([null, "login"]);
      expect(formatStatus(r)).toBe("✓ ok (DCR + authorize end-to-end)");
      expect(r.prompt?.outcome).toBe("accepted");
    });

    test("an entry that configures no scopes asks for the discovered ones, and a refusal that outlasts sign-in's retry fails it", async () => {
      const v = grants("openid read");
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(entryWith(), REDIRECT);
      // The identity scopes join the discovered ones, and sign-in's retry leaves them out.
      expect(v.scopes).toEqual(["read write openid", "read write"]);
      expect(formatStatus(r)).toBe(
        "✗ FAIL — /authorize answered with an error: HTTP 302 → our callback with error=invalid_scope",
      );
    });

    test("additionalAuthorizationParams are sent, so a vendor that requires one passes", async () => {
      const v = vendor(["openid"], (_prompt, request) =>
        request.searchParams.get("audience") === "mcp"
          ? login()
          : new Response("audience is required", { status: 400 }),
      );
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(
        entryWith({ additionalAuthorizationParams: { audience: "mcp" } }),
        REDIRECT,
      );
      expect(v.prompts).toEqual([null, "login"]);
      expect(formatStatus(r)).toBe("✓ ok (DCR + authorize end-to-end)");
      expect(r.prompt?.outcome).toBe("accepted");
    });
  });

  describe("the identity scopes sign-in adds are on both requests", () => {
    /** A vendor that advertises OpenID Connect and answers by the request's scope. */
    function identityVendor(authorize: (scope: string | null, request: URL) => Response) {
      const scopes: (string | null)[] = [];
      const v = vendor(
        ["openid", "email", "read"],
        (_prompt, request) => {
          const scope = request.searchParams.get("scope");
          scopes.push(scope);
          return authorize(scope, request);
        },
        { resourceScopes: "read" },
      );
      return { ...v, scopes };
    }

    test("openid and email join the discovered scope, as sign-in sends them", async () => {
      const v = identityVendor(() => login());
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(entryWith(), REDIRECT);
      expect(v.scopes).toEqual(["read openid email", "read openid email"]);
      expect(v.prompts).toEqual([null, "login"]);
      expect(formatStatus(r)).toBe("✓ ok (DCR + authorize end-to-end)");
    });

    test("a vendor that refuses them with invalid_scope passes: sign-in goes on without", async () => {
      const v = identityVendor((scope, request) =>
        scope === "read" ? login() : refusal("invalid_scope", request),
      );
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(entryWith(), REDIRECT);
      // Each request is refused with the identity scopes and sent again without them.
      expect(v.scopes).toEqual(["read openid email", "read", "read openid email", "read"]);
      expect(v.prompts).toEqual([null, null, "login", "login"]);
      expect(r.pass).toBe(true);
      expect(formatStatus(r)).toBe(
        "✓ ok (DCR + authorize end-to-end; identity scopes refused, sign-in goes on without)",
      );
      expect(r.prompt?.outcome).toBe("accepted");
    });

    test("a vendor that refuses them only with login is reported: a person's sign-in goes on without", async () => {
      const v = identityVendor((scope, request) =>
        scope === "read" || !request.searchParams.has("prompt")
          ? login()
          : refusal("invalid_scope", request),
      );
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(entryWith(), REDIRECT);
      expect(v.scopes).toEqual(["read openid email", "read openid email", "read"]);
      expect(v.prompts).toEqual([null, "login", "login"]);
      expect(formatStatus(r)).toBe(
        "✓ ok (DCR + authorize end-to-end; identity scopes refused, sign-in goes on without)",
      );
      expect(r.prompt?.outcome).toBe("accepted");
    });

    test("a vendor that refuses them only without login is not: a person's sign-in keeps them", async () => {
      const v = identityVendor((scope, request) =>
        scope === "read" || request.searchParams.has("prompt")
          ? login()
          : refusal("invalid_scope", request),
      );
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(entryWith(), REDIRECT);
      expect(v.scopes).toEqual(["read openid email", "read", "read openid email"]);
      expect(v.prompts).toEqual([null, null, "login"]);
      expect(formatStatus(r)).toBe("✓ ok (DCR + authorize end-to-end)");
      expect(r.prompt?.outcome).toBe("accepted");
    });

    test("a refusal with login is still reported when the request without them then fails", async () => {
      const v = identityVendor((scope, request) => {
        if (!request.searchParams.has("prompt")) return login();
        if (scope === "read") throw new TypeError("connection reset");
        return refusal("invalid_scope", request);
      });
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(entryWith(), REDIRECT);
      expect(v.scopes).toEqual(["read openid email", "read openid email", "read"]);
      expect(formatStatus(r)).toBe(
        "✓ ok (DCR + authorize end-to-end; identity scopes refused, sign-in goes on without)",
      );
      expect(r.prompt).toEqual({
        sent: "login",
        outcome: "unverified",
        detail: "connection reset",
      });
    });

    test("a refusal without login stands when a bot challenge hides the answer with it", async () => {
      const v = identityVendor((scope, request) => {
        if (request.searchParams.has("prompt")) {
          return new Response("challenge", {
            status: 403,
            headers: { "cf-mitigated": "challenge" },
          });
        }
        return scope === "read" ? login() : refusal("invalid_scope", request);
      });
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(entryWith(), REDIRECT);
      expect(v.scopes).toEqual(["read openid email", "read", "read openid email"]);
      // The vendor never saw the request with login, so the refusal of the same
      // scopes on the request without it is the nearest answer.
      expect(formatStatus(r)).toBe(
        "✓ ok (DCR + authorize end-to-end; identity scopes refused, sign-in goes on without)",
      );
      expect(r.prompt?.outcome).toBe("unverified");
    });

    test("invalid_scope back without the request's state fails: sign-in cannot find the flow to retry", async () => {
      const v = identityVendor((scope, request) =>
        scope === "read" ? login() : refusal("invalid_scope", request, null),
      );
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(entryWith(), REDIRECT);
      expect(v.scopes).toEqual(["read openid email"]);
      expect(formatStatus(r)).toBe(
        "✗ FAIL — /authorize answered with an error: HTTP 302 → our callback with error=invalid_scope",
      );
    });

    test("configured scopes are the whole grant, so nothing joins them", async () => {
      const v = identityVendor(() => login());
      globalThis.fetch = v.fetchImpl;
      await checkEntry(entryWith({ requiredScopes: ["read"] }), REDIRECT);
      expect(v.scopes).toEqual(["read"]);
    });
  });

  describe("scope and prompt are resolved in sign-in's order", () => {
    /** A vendor that records each request's `scope` beside its `prompt`. */
    function recording(scopes: string[], resourceScopes: string) {
      const sent: { scope: string | null; prompt: string | null }[] = [];
      const v = vendor(
        scopes,
        (prompt, request) => {
          sent.push({ scope: request.searchParams.get("scope"), prompt });
          return login();
        },
        { resourceScopes },
      );
      return { ...v, sent };
    }

    test("scopes pinned narrower than a discovered offline_access keep the SDK's consent", async () => {
      const v = recording(["read"], "read offline_access");
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(entryWith({ requiredScopes: ["read"] }), REDIRECT);
      expect(v.sent).toEqual([{ scope: "read", prompt: "consent" }]);
      expect(r.pass).toBe(true);
    });

    test("a vendor that refuses that consent fails, as its sign-in does", async () => {
      const v = vendor(
        ["read"],
        (prompt) => (prompt ? new Response("consent is not supported", { status: 400 }) : login()),
        { resourceScopes: "read offline_access" },
      );
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(entryWith({ requiredScopes: ["read"] }), REDIRECT);
      expect(formatStatus(r)).toBe(
        "✗ FAIL — /authorize rejected our redirect URI: HTTP 400: consent is not supported",
      );
    });

    test("a pinned offline_access joins consent to the entry's own prompt, on one request", async () => {
      const v = recording(["read"], "read");
      globalThis.fetch = v.fetchImpl;
      const r = await checkEntry(
        entryWith({
          requiredScopes: ["read", "offline_access"],
          additionalAuthorizationParams: { prompt: "select_account" },
        }),
        REDIRECT,
      );
      expect(v.sent).toEqual([{ scope: "read offline_access", prompt: "select_account consent" }]);
      expect(r.pass).toBe(true);
    });

    test("the entry's own prompt replaces the SDK's consent", async () => {
      const v = recording(["read"], "read offline_access");
      globalThis.fetch = v.fetchImpl;
      await checkEntry(
        entryWith({ additionalAuthorizationParams: { prompt: "select_account" } }),
        REDIRECT,
      );
      expect(v.sent).toEqual([{ scope: "read offline_access", prompt: "select_account" }]);
    });

    test("a server that advertises offline_access is asked for it, with consent, as the SDK asks", async () => {
      const v = recording(["read", "offline_access"], "read");
      globalThis.fetch = v.fetchImpl;
      await checkEntry(entryWith(), REDIRECT);
      expect(v.sent).toEqual([{ scope: "read offline_access", prompt: "consent" }]);
    });

    test("pinned scopes on such a server keep the consent and leave offline_access out", async () => {
      const v = recording(["read", "offline_access"], "read write");
      globalThis.fetch = v.fetchImpl;
      await checkEntry(entryWith({ requiredScopes: ["openid", "read"] }), REDIRECT);
      expect(v.sent).toEqual([
        { scope: "openid read", prompt: "consent" },
        { scope: "openid read", prompt: "login consent" },
      ]);
    });
  });

  test("configured scopes without openid are not asked, though the server advertises it", async () => {
    const v = vendor(["openid"], login);
    globalThis.fetch = v.fetchImpl;
    const r = await checkEntry(entryWith({ requiredScopes: ["read"] }), REDIRECT);
    expect(v.prompts).toEqual([null]);
    expect(formatPromptCheck(r.prompt!)).toBe("· not asked (requiredScopes leave out openid)");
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

  test("a document client's prompt request carries the document too, and its error page fails", async () => {
    const v = vendor(true, (url) =>
      url.searchParams.has("prompt")
        ? new Response("Unsupported prompt value", { status: 400 })
        : new Response("consent", { status: 200 }),
    );
    globalThis.fetch = v.fetchImpl;
    const oidc = {
      ...entry,
      _meta: { "ai.nimblebrain/connector": { auth: "dcr", requiredScopes: ["openid"] } },
    } as Parameters<typeof checkEntry>[0];
    const r = await checkEntry(oidc, REDIRECT, DOCUMENT);
    expect(r.pass).toBe(false);
    expect(r.prompt?.outcome).toBe("error-page");
    expect(v.seen).toEqual({ register: 0, clientIds: [DOCUMENT, DOCUMENT] });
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
    // HEAD and the confirming GET. Discovery sends an OAuth-only entry's server nothing.
    expect(cancelled).toBe(2);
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
   * request. Its 401 names its protected-resource metadata, as the spec says,
   * and a scope that metadata does not.
   */
  function vendor(routes: Record<string, () => Response>, authorized: URL[]): typeof fetch {
    return (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/app/mcp") {
        return new Response(null, {
          status: 401,
          headers: {
            "www-authenticate":
              'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/app/mcp", scope="admin"',
          },
        });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource/app/mcp") {
        return Response.json({
          resource: "https://mcp.example.com/app/mcp",
          authorization_servers: ["https://mcp.example.com/app/auth"],
          scopes_supported: ["read", "write"],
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
    // The authorize request carries what sign-in sends: the resource and the
    // scope its metadata names. Sign-in's transport answers an OAuth-only
    // connection's first request itself, so the scope the server's 401 names
    // reaches no one.
    expect(authorized[0]?.searchParams.get("resource")).toBe("https://mcp.example.com/app/mcp");
    expect(authorized[0]?.searchParams.get("scope")).toBe("read write");
    expect(authorized[0]?.searchParams.get("redirect_uri")).toBe(REDIRECT);
  });

  test("an entry that binds secret headers sends its first request, so its server's 401 names the scope", async () => {
    const authorized: URL[] = [];
    globalThis.fetch = vendor(
      {
        "/.well-known/oauth-authorization-server/app/auth": () =>
          Response.json(asMetadata("https://mcp.example.com/app/auth")),
      },
      authorized,
    );
    const secretHeaders = { "X-Api-Key": { ref: "credential", key: "example_key" } };
    const r = await checkEntry(
      {
        ...entry,
        _meta: { "ai.nimblebrain/connector": { auth: "dcr", secretHeaders } },
      } as Parameters<typeof checkEntry>[0],
      REDIRECT,
    );
    expect(r.pass).toBe(true);
    expect(authorized[0]?.searchParams.get("scope")).toBe("admin");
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
