import { describe, expect, test } from "bun:test";
import {
  type AuthorizeRequestConfig,
  buildSignInAuthorizeRequest,
  leaveOutRefused,
} from "../../src/tools/oauth-authorize-request.ts";

const OIDC = { scopesSupported: ["openid", "email", "read"] };
const PLAIN = { scopesSupported: ["read", "write"] };

/** An SDK-built authorize URL carrying `scope` and `prompt`, where given. */
function sdkUrl(scope?: string, prompt?: string): URL {
  const url = new URL("https://auth.example.com/authorize?client_id=c&state=s");
  if (scope !== undefined) url.searchParams.set("scope", scope);
  if (prompt !== undefined) url.searchParams.set("prompt", prompt);
  return url;
}

/** Build the request a person sees, and read back what it asks for. */
function forPerson(
  url: URL,
  config: AuthorizeRequestConfig,
  identity: { scopesSupported: string[] } | undefined,
) {
  const added = buildSignInAuthorizeRequest(url, config, { personWillSee: true, identity });
  return { added, scope: url.searchParams.get("scope"), prompt: url.searchParams.get("prompt") };
}

describe("buildSignInAuthorizeRequest", () => {
  test("sets every additional parameter as written, over what the SDK built", () => {
    const url = sdkUrl("read", "consent");
    buildSignInAuthorizeRequest(
      url,
      { additionalAuthorizationParams: { audience: "mcp", prompt: "select_account" } },
      { personWillSee: false, identity: undefined },
    );
    expect(url.searchParams.get("audience")).toBe("mcp");
    expect(url.searchParams.getAll("prompt")).toEqual(["select_account"]);
  });

  test("configured scopes replace the SDK's scope and keep the consent the SDK paired", () => {
    const r = forPerson(sdkUrl("read offline_access", "consent"), { scopes: ["read"] }, OIDC);
    expect(r.scope).toBe("read");
    expect(r.prompt).toBe("consent");
  });

  test("a configured offline_access joins consent to the operator's prompt, once", () => {
    const config = {
      scopes: ["read", "offline_access"],
      additionalAuthorizationParams: { prompt: "select_account" },
    };
    expect(forPerson(sdkUrl("read"), config, OIDC).prompt).toBe("select_account consent");
    expect(forPerson(sdkUrl("read", "consent"), { scopes: config.scopes }, OIDC).prompt).toBe(
      "consent",
    );
  });

  test("consent is the whole prompt when the operator's is empty", () => {
    const config = {
      scopes: ["read", "offline_access"],
      additionalAuthorizationParams: { prompt: "" },
    };
    expect(forPerson(sdkUrl("read"), config, OIDC).prompt).toBe("consent");
  });

  test("consent never joins prompt=none", () => {
    const config = {
      scopes: ["read", "offline_access"],
      additionalAuthorizationParams: { prompt: "none" },
    };
    expect(forPerson(sdkUrl("read"), config, OIDC).prompt).toBe("none");
  });

  describe("the fresh login", () => {
    test("joins the prompt when the server advertises openid and no scopes are configured", () => {
      const r = forPerson(sdkUrl("read"), {}, OIDC);
      expect(r.prompt).toBe("login");
      expect(r.added.freshLogin).toBe(true);
      expect(r.added.noFreshLogin).toBeUndefined();
    });

    test("goes in front of the consent the request carries", () => {
      expect(forPerson(sdkUrl("read offline_access", "consent"), {}, OIDC).prompt).toBe(
        "login consent",
      );
    });

    test("is not asked of a server that does not advertise openid, or has no metadata", () => {
      for (const identity of [PLAIN, undefined]) {
        const r = forPerson(sdkUrl("read"), {}, identity);
        expect(r.prompt).toBeNull();
        expect(r.added).toMatchObject({ freshLogin: false, noFreshLogin: "not-openid" });
      }
    });

    test("configured scopes decide, whatever the server advertises", () => {
      expect(forPerson(sdkUrl("x"), { scopes: ["openid", "read"] }, PLAIN).prompt).toBe("login");
      const without = forPerson(sdkUrl("x"), { scopes: ["read"] }, OIDC);
      expect(without.prompt).toBeNull();
      expect(without.added.noFreshLogin).toBe("not-openid");
    });

    test("an operator's own prompt stands as written", () => {
      const r = forPerson(
        sdkUrl("read"),
        { additionalAuthorizationParams: { prompt: "select_account" } },
        OIDC,
      );
      expect(r.prompt).toBe("select_account");
      expect(r.added.noFreshLogin).toBe("operator-prompt");
    });

    test.each(["none", "login"])("a request that already carries %s is left alone", (carried) => {
      const r = forPerson(sdkUrl("read", carried), {}, OIDC);
      expect(r.prompt).toBe(carried);
      expect(r.added.noFreshLogin).toBe("prompt-set");
    });

    test("is not asked on a request no person will see", () => {
      const url = sdkUrl("read");
      const added = buildSignInAuthorizeRequest(url, {}, { personWillSee: false, identity: OIDC });
      expect(url.searchParams.get("prompt")).toBeNull();
      expect(added).toMatchObject({ freshLogin: false, noFreshLogin: "unseen" });
    });
  });

  describe("the identity scopes", () => {
    test("join the SDK's scope when the server advertises them, seen by a person or not", () => {
      for (const personWillSee of [true, false]) {
        const url = sdkUrl("read");
        const added = buildSignInAuthorizeRequest(url, {}, { personWillSee, identity: OIDC });
        expect(url.searchParams.get("scope")).toBe("read openid email");
        expect(added.scopeBeforeIdentity).toBe("read");
      }
    });

    test("never join configured scopes, which are the whole grant", () => {
      const r = forPerson(sdkUrl("read"), { scopes: ["read"] }, OIDC);
      expect(r.scope).toBe("read");
      expect(r.added.scopeBeforeIdentity).toBeNull();
    });

    test("never join an absent scope, which asks for the server's default grant", () => {
      const r = forPerson(sdkUrl(), {}, OIDC);
      expect(r.scope).toBeNull();
      expect(r.added.scopeBeforeIdentity).toBeNull();
    });

    test("add nothing when the scope already carries them", () => {
      const r = forPerson(sdkUrl("read openid email"), {}, OIDC);
      expect(r.scope).toBe("read openid email");
      expect(r.added.scopeBeforeIdentity).toBeNull();
    });
  });
});

describe("leaveOutRefused", () => {
  /** A person's request to an OpenID Connect server: both additions present. */
  function request() {
    const url = sdkUrl("read offline_access", "consent");
    const added = buildSignInAuthorizeRequest(url, {}, { personWillSee: true, identity: OIDC });
    return { url, remaining: { ...added } };
  }

  test("invalid_scope takes the identity scopes out and keeps the login", () => {
    const { url, remaining } = request();
    expect(leaveOutRefused(url, remaining, "invalid_scope")).toBe("identity-scopes");
    expect(url.searchParams.get("scope")).toBe("read offline_access");
    expect(url.searchParams.get("prompt")).toBe("login consent");
  });

  test("invalid_request takes the login out and keeps the consent and the scopes", () => {
    const { url, remaining } = request();
    expect(leaveOutRefused(url, remaining, "invalid_request")).toBe("fresh-login");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("scope")).toBe("read offline_access openid email");
  });

  test("a login that was the whole prompt takes the parameter with it", () => {
    const url = sdkUrl("read");
    const added = buildSignInAuthorizeRequest(url, {}, { personWillSee: true, identity: OIDC });
    leaveOutRefused(url, { ...added }, "invalid_request");
    expect(url.searchParams.has("prompt")).toBe(false);
  });

  test("each addition is left out once, and then the refusal ends the sign-in", () => {
    const { url, remaining } = request();
    expect(leaveOutRefused(url, remaining, "invalid_request")).toBe("fresh-login");
    expect(leaveOutRefused(url, remaining, "invalid_request")).toBeNull();
    expect(leaveOutRefused(url, remaining, "invalid_scope")).toBe("identity-scopes");
    expect(leaveOutRefused(url, remaining, "invalid_scope")).toBeNull();
  });

  test("an error that names nothing sign-in added ends the sign-in", () => {
    const { url, remaining } = request();
    const before = url.toString();
    expect(leaveOutRefused(url, remaining, "access_denied")).toBeNull();
    expect(url.toString()).toBe(before);
  });

  test("a request with nothing added has nothing to leave out", () => {
    const url = sdkUrl("read");
    const added = buildSignInAuthorizeRequest(
      url,
      { scopes: ["read"] },
      { personWillSee: true, identity: undefined },
    );
    expect(leaveOutRefused(url, { ...added }, "invalid_request")).toBeNull();
    expect(leaveOutRefused(url, { ...added }, "invalid_scope")).toBeNull();
  });
});
