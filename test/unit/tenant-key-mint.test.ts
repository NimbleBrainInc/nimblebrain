import { describe, expect, it, spyOn } from "bun:test";
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  assertFleetIdentityProvisioned,
  buildMintRequest,
  createMintingFetch,
  MintError,
  mintServiceToken,
  protocolActsForNoOne,
  readTenantIdentityFromEnv,
  resolveAuthorizerTokenUrl,
  ServiceTokenCache,
  type TenantIdentity,
} from "../../src/oauth/tenant-key-mint.ts";
import { log } from "../../src/observability/log.ts";
import { inSingleSend } from "../../src/tools/single-send.ts";
import { fakeFetch } from "../helpers/fake-fetch.ts";

// ---------------------------------------------------------------------------
// Faithful inline mirror of the authorizer's verifier
// (platform/services/mcp-authorizer/src/tenant-assertion.ts). The MINT request
// is verified there by `verifyMac` → `verifyMintRequest`; we reproduce both so a
// drift in HKDF info / MAC framing / payload shape / field caps breaks CI on the
// runtime side. The live cross-impl proof is /tmp/tenant-key-e2e.sh, which mints
// against the deployed authorizer; this keeps the guard in-repo and offline.
// ---------------------------------------------------------------------------
const HKDF_INFO = Buffer.from("mcp-authorizer/v1");
const ALLOWED_TID = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
// Mirrors the authorizer's ALLOWED_WORKSPACE_PATTERN — a bounded, injection-safe
// opaque id, distinct from the tid DNS-label rule.
const ALLOWED_WORKSPACE = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_ENVELOPE_LIFETIME = 30 * 60;
const CLOCK_SKEW = 60;

function deriveTenantKey(master: Buffer, tid: string): Buffer {
  return Buffer.from(hkdfSync("sha256", master, Buffer.from(tid, "utf8"), HKDF_INFO, 32));
}

// The authorizer's user rules: absent or exactly `{ id, email }`.
const ALLOWED_USER_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

type VerifyResult =
  | {
      ok: true;
      tid: string;
      workspace: string;
      audience: string;
      scope: string;
      user?: { id: string; email: string };
      exp: number;
    }
  | { ok: false; reason: string };

function verifyMintAsAuthorizer(wire: string, master: Buffer, nowSeconds: number): VerifyResult {
  const parts = wire.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return { ok: false, reason: "invalid_format" };
  const payloadB64 = parts[1] as string;
  const macB64 = parts[2] as string;
  const payloadRaw = Buffer.from(payloadB64, "base64url");
  const peeked = JSON.parse(payloadRaw.toString("utf8")) as Record<string, unknown>;
  const tid = peeked.tid;
  if (typeof tid !== "string" || !ALLOWED_TID.test(tid))
    return { ok: false, reason: "invalid_tid" };

  const tenantKey = deriveTenantKey(master, tid);
  const macExpected = createHmac("sha256", tenantKey).update(`v1.${payloadB64}`).digest();
  const macProvided = Buffer.from(macB64, "base64url");
  if (macProvided.length !== macExpected.length || !timingSafeEqual(macProvided, macExpected)) {
    return { ok: false, reason: "bad_mac" };
  }

  const { workspace, audience, scope, user, iat, exp } = peeked;
  if (typeof workspace !== "string" || !ALLOWED_WORKSPACE.test(workspace)) {
    return { ok: false, reason: "invalid_workspace" };
  }
  if (typeof audience !== "string" || audience.length === 0 || audience.length > 128) {
    return { ok: false, reason: "invalid_audience" };
  }
  if (typeof scope !== "string" || scope.length === 0 || Buffer.byteLength(scope, "utf8") > 512) {
    return { ok: false, reason: "invalid_scope" };
  }
  if (typeof iat !== "number" || typeof exp !== "number" || exp <= iat) {
    return { ok: false, reason: "invalid_payload" };
  }
  if (exp - iat > MAX_ENVELOPE_LIFETIME) return { ok: false, reason: "lifetime_too_long" };
  if (nowSeconds > exp) return { ok: false, reason: "expired" };
  if (nowSeconds < iat - CLOCK_SKEW) return { ok: false, reason: "issued_in_future" };
  if (user === undefined) return { ok: true, tid, workspace, audience, scope, exp };
  const u = user as { id?: unknown; email?: unknown } | null;
  if (
    u === null ||
    typeof u !== "object" ||
    Object.keys(u).sort().join(",") !== "email,id" ||
    typeof u.id !== "string" ||
    !ALLOWED_USER_ID.test(u.id) ||
    typeof u.email !== "string" ||
    Buffer.byteLength(u.email) > 254 ||
    !/^[\x21-\x3F\x41-\x7E]+@[\x21-\x3F\x41-\x7E]+$/.test(u.email)
  ) {
    return { ok: false, reason: "invalid_user" };
  }
  return { ok: true, tid, workspace, audience, scope, user: { id: u.id, email: u.email }, exp };
}

const MASTER = randomBytes(32);
const TID = "hq";
const TENANT_KEY = deriveTenantKey(MASTER, TID);
const IDENTITY: TenantIdentity = { tid: TID, tenantKey: TENANT_KEY };

describe("buildMintRequest — authorizer parity", () => {
  it("produces a wire the authorizer's verifier accepts, carrying the named fields", () => {
    const now = 1_700_000_000;
    const wire = buildMintRequest({
      tid: TID,
      workspace: "ws_006ecec8527e3353",
      audience: "artifacts",
      scope: "artifacts:write",
      tenantKey: TENANT_KEY,
      now,
    });
    const v = verifyMintAsAuthorizer(wire, MASTER, now);
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v).toMatchObject({
      tid: "hq",
      workspace: "ws_006ecec8527e3353",
      audience: "artifacts",
      scope: "artifacts:write",
    });
  });

  it("carries a user the authorizer reads back, and omits the field without one", () => {
    const now = 1_700_000_000;
    const params = {
      tid: TID,
      workspace: "ws_006ecec8527e3353",
      audience: "mail",
      scope: "mail:send",
      tenantKey: TENANT_KEY,
      now,
    };
    const withUser = verifyMintAsAuthorizer(
      buildMintRequest({ ...params, user: { id: "usr_alice", email: "alice@example.test" } }),
      MASTER,
      now,
    );
    expect(withUser).toMatchObject({
      ok: true,
      user: { id: "usr_alice", email: "alice@example.test" },
    });
    const wire = buildMintRequest(params);
    const payload = JSON.parse(Buffer.from(wire.split(".")[1] ?? "", "base64url").toString());
    expect("user" in payload).toBe(false);
  });

  it("is rejected when signed with the wrong tenant key (the key is the boundary)", () => {
    const now = 1_700_000_000;
    const wrongKey = deriveTenantKey(randomBytes(32), TID);
    const wire = buildMintRequest({
      tid: TID,
      workspace: "ws_006ecec8527e3353",
      audience: "artifacts",
      scope: "artifacts:write",
      tenantKey: wrongKey,
      now,
    });
    const v = verifyMintAsAuthorizer(wire, MASTER, now);
    expect(v.ok).toBe(false);
    if (v.ok !== false) return;
    expect(v.reason).toBe("bad_mac");
  });

  it("rejects an expired request at the verifier (short request TTL is enforced end-to-end)", () => {
    const iat = 1_700_000_000;
    const wire = buildMintRequest({
      tid: TID,
      workspace: "ws_006ecec8527e3353",
      audience: "artifacts",
      scope: "artifacts:write",
      tenantKey: TENANT_KEY,
      now: iat,
      ttlSeconds: 60,
    });
    const v = verifyMintAsAuthorizer(wire, MASTER, iat + 61);
    expect(v.ok).toBe(false);
    if (v.ok !== false) return;
    expect(v.reason).toBe("expired");
  });
});

// Cross-implementation drift guard. The authorizer's tests verify this same wire.
// If either side drifts on HKDF info, MAC framing or payload shape, exactly one
// breaks. The master is a fixture, never a real key.
describe("buildMintRequest — cross-impl vector", () => {
  it("reproduces the committed wire byte-for-byte", () => {
    const vector = JSON.parse(
      readFileSync(
        new URL("./fixtures/authorizer-mint-cross-impl-v1.json", import.meta.url),
        "utf8",
      ),
    ) as {
      masterKeyB64: string;
      tid: string;
      workspace: string;
      audience: string;
      scope: string;
      iat: number;
      exp: number;
      wire: string;
    };
    const tenantKey = Buffer.from(
      hkdfSync(
        "sha256",
        Buffer.from(vector.masterKeyB64, "base64"),
        Buffer.from(vector.tid),
        Buffer.from("mcp-authorizer/v1"),
        32,
      ),
    );
    expect(
      buildMintRequest({
        tid: vector.tid,
        workspace: vector.workspace,
        audience: vector.audience,
        scope: vector.scope,
        tenantKey,
        now: vector.iat,
        ttlSeconds: vector.exp - vector.iat,
      }),
    ).toBe(vector.wire);
  });
});

describe("buildMintRequest — cross-impl vector with a user", () => {
  it("reproduces the committed wire byte-for-byte", () => {
    const vector = JSON.parse(
      readFileSync(
        new URL("./fixtures/authorizer-mint-cross-impl-user-v1.json", import.meta.url),
        "utf8",
      ),
    ) as {
      masterKeyB64: string;
      tid: string;
      workspace: string;
      audience: string;
      scope: string;
      user: { id: string; email: string };
      iat: number;
      exp: number;
      wire: string;
    };
    const master = Buffer.from(vector.masterKeyB64, "base64");
    const wire = buildMintRequest({
      tid: vector.tid,
      workspace: vector.workspace,
      audience: vector.audience,
      scope: vector.scope,
      user: vector.user,
      tenantKey: deriveTenantKey(master, vector.tid),
      now: vector.iat,
      ttlSeconds: vector.exp - vector.iat,
    });
    expect(wire).toBe(vector.wire);
    expect(verifyMintAsAuthorizer(wire, master, vector.iat)).toMatchObject({
      ok: true,
      user: vector.user,
    });
  });
});

describe("buildMintRequest — local validation", () => {
  const base = {
    tid: TID,
    workspace: "ws_006ecec8527e3353",
    audience: "artifacts",
    scope: "artifacts:write",
    tenantKey: TENANT_KEY,
  };

  it("accepts the runtime's workspace ids (ws_<16 hex>) verbatim", () => {
    expect(() => buildMintRequest({ ...base, workspace: "ws_1a2b3c4d5e6f7a8b" })).not.toThrow();
    expect(() => buildMintRequest({ ...base, workspace: "ws_007a979c480dcf8a" })).not.toThrow();
  });

  it("rejects a slug or user-derived id", () => {
    expect(() => buildMintRequest({ ...base, workspace: "ws_acme_corp" })).toThrow(MintError);
    expect(() => buildMintRequest({ ...base, workspace: "ws_user_usr_alice" })).toThrow(MintError);
  });

  it("rejects a string that is not a NimbleBrain workspace id", () => {
    // No ws_ prefix, traversal, and whitespace all fail the runtime's own grammar.
    expect(() => buildMintRequest({ ...base, workspace: "not-a-workspace" })).toThrow(MintError);
    expect(() => buildMintRequest({ ...base, workspace: "ws_../etc" })).toThrow(MintError);
    expect(() => buildMintRequest({ ...base, workspace: "ws_00079598e311c160 b" })).toThrow(
      MintError,
    );
  });

  it("rejects an over-long audience", () => {
    expect(() => buildMintRequest({ ...base, audience: "a".repeat(129) })).toThrow(MintError);
  });

  it("rejects an empty scope", () => {
    expect(() => buildMintRequest({ ...base, scope: "" })).toThrow(MintError);
  });

  it("rejects a short tenant key", () => {
    expect(() => buildMintRequest({ ...base, tenantKey: randomBytes(16) })).toThrow(MintError);
  });

  const user = { id: "usr_alice", email: "alice@example.test" };

  it("accepts a user the authorizer accepts", () => {
    expect(() => buildMintRequest({ ...base, user })).not.toThrow();
    expect(() =>
      buildMintRequest({ ...base, user: { id: "usr_oidc_a.b:c-d", email: "a+b@x.example" } }),
    ).not.toThrow();
  });

  it.each([
    ["an empty id", { ...user, id: "" }],
    ["an id outside the grammar", { ...user, id: "usr alice" }],
    ["an over-long id", { ...user, id: "u".repeat(129) }],
    ["an email with no @", { ...user, email: "alice.example.test" }],
    ["an email with two @", { ...user, email: "a@b@example.test" }],
    ["an email with nothing before @", { ...user, email: "@example.test" }],
    ["an email with nothing after @", { ...user, email: "alice@" }],
    ["an email with whitespace", { ...user, email: "alice @example.test" }],
    ["an email with a control character", { ...user, email: "alice\u0000@example.test" }],
    ["an email over 254 bytes", { ...user, email: `${"a".repeat(250)}@x.io` }],
    ["an email with a non-ASCII local part", { ...user, email: "用户@example.test" }],
    ["an email with a non-ASCII domain", { ...user, email: "alice@exämple.test" }],
    ["an email with a DEL character", { ...user, email: "alice\u007f@example.test" }],
  ])("refuses %s, naming the field and not the value", (_label, bad) => {
    let err: unknown;
    try {
      buildMintRequest({ ...base, user: bad });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MintError);
    expect((err as MintError).code).toBe("invalid_user");
    expect((err as MintError).message).not.toContain("example.test");
  });

  it("refuses a user-bearing payload over the envelope cap with a clear error", () => {
    let err: unknown;
    try {
      buildMintRequest({
        ...base,
        scope: "s".repeat(500),
        user: { id: "u".repeat(128), email: `${"a".repeat(230)}@example.test` },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MintError);
    expect((err as MintError).code).toBe("payload_too_large");
  });
});

describe("protocolActsForNoOne", () => {
  const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });

  it("reads what the protocol sends on its own as acting for no one", () => {
    expect(protocolActsForNoOne({ method: "GET" })).toBe(true);
    expect(protocolActsForNoOne(undefined)).toBe(true);
    expect(protocolActsForNoOne({ method: "DELETE" })).toBe(true);
    for (const method of ["initialize", "ping", "notifications/initialized"]) {
      expect(protocolActsForNoOne(post({ jsonrpc: "2.0", id: 1, method }))).toBe(true);
    }
    expect(protocolActsForNoOne(post({ jsonrpc: "2.0", id: 1, result: {} }))).toBe(true);
  });

  it("leaves every other request to its context, listings and unreadable bodies included", () => {
    for (const method of ["tools/call", "tools/list", "skills/list", "resources/read"]) {
      expect(protocolActsForNoOne(post({ jsonrpc: "2.0", id: 1, method }))).toBe(false);
    }
    expect(
      protocolActsForNoOne(
        post([
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { jsonrpc: "2.0", id: 2, method: "tools/call" },
        ]),
      ),
    ).toBe(false);
    expect(protocolActsForNoOne(post([]))).toBe(false);
    expect(protocolActsForNoOne({ method: "POST", body: "not json" })).toBe(false);
    expect(protocolActsForNoOne({ method: "POST" })).toBe(false);
  });
});

describe("readTenantIdentityFromEnv", () => {
  it("throws unprovisioned with the missing var named", () => {
    expect(() => readTenantIdentityFromEnv({ NB_TENANT_ID: "hq" } as NodeJS.ProcessEnv)).toThrow(
      /NB_MCP_AUTHORIZER_TENANT_KEY/,
    );
    expect(() =>
      readTenantIdentityFromEnv({
        NB_MCP_AUTHORIZER_TENANT_KEY: TENANT_KEY.toString("base64"),
      } as NodeJS.ProcessEnv),
    ).toThrow(/NB_TENANT_ID/);
  });

  it("reads and decodes a provisioned identity", () => {
    const id = readTenantIdentityFromEnv({
      NB_TENANT_ID: "hq",
      NB_MCP_AUTHORIZER_TENANT_KEY: TENANT_KEY.toString("base64"),
    } as NodeJS.ProcessEnv);
    expect(id.tid).toBe("hq");
    expect(id.tenantKey.equals(TENANT_KEY)).toBe(true);
  });

  it("refuses a tenant id outside the DNS-label grammar", () => {
    expect(() =>
      readTenantIdentityFromEnv({
        NB_TENANT_ID: "Not_A_Label",
        NB_MCP_AUTHORIZER_TENANT_KEY: TENANT_KEY.toString("base64"),
      } as NodeJS.ProcessEnv),
    ).toThrow(/DNS-label/);
  });

  it("refuses a truncated key and a placeholder key", () => {
    for (const key of [Buffer.alloc(16, 7), Buffer.alloc(32, 0), Buffer.alloc(32, 0xff)]) {
      expect(() =>
        readTenantIdentityFromEnv({
          NB_TENANT_ID: "hq",
          NB_MCP_AUTHORIZER_TENANT_KEY: key.toString("base64"),
        } as NodeJS.ProcessEnv),
      ).toThrow(/NB_MCP_AUTHORIZER_TENANT_KEY/);
    }
  });
});

describe("assertFleetIdentityProvisioned", () => {
  const url = { NB_FLEET_AUTHORIZER_TOKEN_URL: "http://authorizer.example/token" };

  it("does nothing without a token endpoint, even with no identity", () => {
    expect(() => assertFleetIdentityProvisioned({} as NodeJS.ProcessEnv)).not.toThrow();
  });

  it("does nothing when only the issuer is set: the token endpoint is the signal", () => {
    expect(() =>
      assertFleetIdentityProvisioned({
        NB_FLEET_AUTHORIZER_ISSUER: "http://authorizer.example",
      } as NodeJS.ProcessEnv),
    ).not.toThrow();
  });

  it("refuses a token endpoint with no tenant id or key", () => {
    expect(() =>
      assertFleetIdentityProvisioned({
        ...url,
        NB_MCP_AUTHORIZER_TENANT_KEY: TENANT_KEY.toString("base64"),
      } as NodeJS.ProcessEnv),
    ).toThrow(/NB_TENANT_ID/);
    expect(() =>
      assertFleetIdentityProvisioned({ ...url, NB_TENANT_ID: "hq" } as NodeJS.ProcessEnv),
    ).toThrow(/NB_MCP_AUTHORIZER_TENANT_KEY/);
  });

  it("passes with a provisioned identity, whether or not the issuer is also set", () => {
    const env = {
      ...url,
      NB_TENANT_ID: "hq",
      NB_MCP_AUTHORIZER_TENANT_KEY: TENANT_KEY.toString("base64"),
    };
    expect(() => assertFleetIdentityProvisioned(env as NodeJS.ProcessEnv)).not.toThrow();
    expect(() =>
      assertFleetIdentityProvisioned({
        ...env,
        NB_FLEET_AUTHORIZER_ISSUER: "http://authorizer.example",
      } as NodeJS.ProcessEnv),
    ).not.toThrow();
  });
});

/** A fake authorizer `/token` endpoint: verifies the inbound mint and returns a
 *  token whose value encodes the requested audience, so the test can assert the
 *  right token reached the caller. Counts calls for single-flight assertions. */
function fakeAuthorizer(
  opts: { expiresIn?: number; failStatus?: number; now?: () => number } = {},
) {
  let calls = 0;
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const fetchImpl = fakeFetch(async (input, init) => {
    calls++;
    const url = String(input);
    if (!url.endsWith("/token")) return new Response("not found", { status: 404 });
    if (opts.failStatus) {
      return new Response(`{"error":"invalid_request"}`, { status: opts.failStatus });
    }
    const body = new URLSearchParams(String(init?.body));
    expect(body.get("grant_type")).toBe("urn:nimblebrain:params:oauth:grant-type:tenant-key");
    const wire = body.get("tenant_assertion") ?? "";
    const v = verifyMintAsAuthorizer(wire, MASTER, now());
    if (v.ok === false) return new Response(`{"error":"${v.reason}"}`, { status: 400 });
    return Response.json({
      access_token: `tok-${v.audience}-${calls}`,
      token_type: "Bearer",
      expires_in: opts.expiresIn ?? 300,
    });
  });
  return { fetchImpl, calls: () => calls };
}

describe("mintServiceToken", () => {
  it("mints a token and computes absolute expiry from expires_in", async () => {
    const { fetchImpl } = fakeAuthorizer({ expiresIn: 300, now: () => 1000 });
    const tok = await mintServiceToken({
      tokenUrl: "https://authz.test/token",
      workspace: "ws_006ecec8527e3353",
      audience: "artifacts",
      scope: "artifacts:write",
      identity: IDENTITY,
      fetchImpl,
      now: () => 1000,
    });
    expect(tok.accessToken).toBe("tok-artifacts-1");
    expect(tok.expiresAt).toBe(1300);
  });

  it("throws http_error with the authorizer's detail on a non-200", async () => {
    const { fetchImpl } = fakeAuthorizer({ failStatus: 400 });
    await expect(
      mintServiceToken({
        tokenUrl: "https://authz.test/token",
        workspace: "ws_006ecec8527e3353",
        audience: "artifacts",
        scope: "artifacts:write",
        identity: IDENTITY,
        fetchImpl,
      }),
    ).rejects.toThrow(/rejected 400: \{"error":"invalid_request"\}/);
  });
});

describe("ServiceTokenCache", () => {
  const req = {
    tokenUrl: "https://authz.test/token",
    workspace: "ws_006ecec8527e3353",
    audience: "artifacts",
    scope: "artifacts:write",
  };

  it("serves a cached token until the renew skew, then re-mints", async () => {
    let clock = 1000;
    const authz = fakeAuthorizer({ expiresIn: 300, now: () => clock });
    const cache = new ServiceTokenCache({
      identity: IDENTITY,
      fetchImpl: authz.fetchImpl,
      now: () => clock,
    });

    expect(await cache.getToken(req)).toBe("tok-artifacts-1");
    clock = 1100; // well within 300s - 30s skew → cache hit
    expect(await cache.getToken(req)).toBe("tok-artifacts-1");
    expect(authz.calls()).toBe(1);

    clock = 1271; // past expiresAt(1300) - 30s skew → re-mint
    expect(await cache.getToken(req)).toBe("tok-artifacts-2");
    expect(authz.calls()).toBe(2);
  });

  it("dedupes concurrent mints for the same key (single-flight)", async () => {
    const authz = fakeAuthorizer({ expiresIn: 300, now: () => 1000 });
    const cache = new ServiceTokenCache({
      identity: IDENTITY,
      fetchImpl: authz.fetchImpl,
      now: () => 1000,
    });

    const [a, b, c] = await Promise.all([
      cache.getToken(req),
      cache.getToken(req),
      cache.getToken(req),
    ]);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(authz.calls()).toBe(1);
  });

  it("forceRefresh discards the cached token and re-mints (the 401-retry path)", async () => {
    const authz = fakeAuthorizer({ expiresIn: 300, now: () => 1000 });
    const cache = new ServiceTokenCache({
      identity: IDENTITY,
      fetchImpl: authz.fetchImpl,
      now: () => 1000,
    });

    expect(await cache.getToken(req)).toBe("tok-artifacts-1");
    expect(await cache.getToken(req, { forceRefresh: true })).toBe("tok-artifacts-2");
    expect(authz.calls()).toBe(2);
  });

  it("does not pin callers to a failed mint (in-flight marker cleared on error)", async () => {
    let mode: "fail" | "ok" = "fail";
    const okAuthz = fakeAuthorizer({ now: () => 1000 });
    const fetchImpl = fakeFetch(async (input, init) => {
      if (mode === "fail") return new Response(`{"error":"boom"}`, { status: 500 });
      return okAuthz.fetchImpl(input, init);
    });
    const cache = new ServiceTokenCache({ identity: IDENTITY, fetchImpl, now: () => 1000 });

    await expect(cache.getToken(req)).rejects.toThrow(MintError);
    mode = "ok";
    expect(await cache.getToken(req)).toBe("tok-artifacts-1");
  });

  it("drops an expired slot, so a person who stopped calling leaves no token behind", async () => {
    let clock = 1000;
    const authz = fakeAuthorizer({ expiresIn: 300, now: () => clock });
    const cache = new ServiceTokenCache({
      identity: IDENTITY,
      fetchImpl: authz.fetchImpl,
      now: () => clock,
    });
    await cache.getToken({ ...req, user: { id: "usr_alice", email: "alice@example.test" } });
    await cache.getToken(req);
    expect(cache.size).toBe(2);

    clock = 1400; // both tokens expired at 1300
    await cache.getToken(req);
    // Alice's slot is gone; the workspace slot was read and re-minted.
    expect(cache.size).toBe(1);
  });
});

describe("createMintingFetch", () => {
  const req = {
    tokenUrl: "https://authz.test/token",
    workspace: "ws_006ecec8527e3353",
    audience: "artifacts",
    scope: "artifacts:write",
  };

  it("attaches a freshly-minted bearer to each outbound request", async () => {
    const authz = fakeAuthorizer({ now: () => 1000 });
    const cache = new ServiceTokenCache({
      identity: IDENTITY,
      fetchImpl: authz.fetchImpl,
      now: () => 1000,
    });
    let seenAuth: string | null = null;
    const baseFetch = fakeFetch(async (_input, init) => {
      seenAuth = new Headers(init?.headers).get("Authorization");
      return new Response("ok", { status: 200 });
    });
    const f = createMintingFetch({ cache, ...req, baseFetch });

    const res = await f("https://artifacts.test/v1/artifacts", { method: "POST" });
    expect(res.status).toBe(200);
    expect(seenAuth).toBe("Bearer tok-artifacts-1");
  });

  it("force-re-mints and retries exactly once on a 401", async () => {
    const authz = fakeAuthorizer({ now: () => 1000 });
    const cache = new ServiceTokenCache({
      identity: IDENTITY,
      fetchImpl: authz.fetchImpl,
      now: () => 1000,
    });
    let serviceCalls = 0;
    const seen: (string | null)[] = [];
    const baseFetch = fakeFetch(async (_input, init) => {
      serviceCalls++;
      seen.push(new Headers(init?.headers).get("Authorization"));
      // Reject the first token, accept the (re-minted) second.
      return serviceCalls === 1
        ? new Response("no", { status: 401 })
        : new Response("ok", { status: 200 });
    });
    const f = createMintingFetch({ cache, ...req, baseFetch });

    const res = await f("https://artifacts.test/v1/artifacts");
    expect(res.status).toBe(200);
    expect(serviceCalls).toBe(2);
    expect(authz.calls()).toBe(2); // initial mint + one forced re-mint
    expect(seen).toEqual(["Bearer tok-artifacts-1", "Bearer tok-artifacts-2"]);
  });

  it("with a calling user, names each person in their call's token and the workspace in upkeep", async () => {
    const minted: (string | undefined)[] = [];
    const authz = fakeFetch(async (_input, init) => {
      const wire = new URLSearchParams(String(init?.body)).get("tenant_assertion") ?? "";
      const v = verifyMintAsAuthorizer(wire, MASTER, 1000);
      if (!v.ok) return new Response("bad", { status: 400 });
      minted.push(v.user?.id);
      return Response.json({ access_token: `tok-${v.user?.id ?? "ws"}`, expires_in: 300 });
    });
    const cache = new ServiceTokenCache({ identity: IDENTITY, fetchImpl: authz, now: () => 1000 });
    const seen: (string | null)[] = [];
    const baseFetch = fakeFetch(async (_input, init) => {
      seen.push(new Headers(init?.headers).get("Authorization"));
      return new Response("ok");
    });
    let current: { id: string; email: string } | undefined;
    const f = createMintingFetch({ cache, ...req, baseFetch, callingUser: async () => current });
    const call = {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }),
    };

    current = { id: "usr_alice", email: "alice@example.test" };
    await f("https://mail.test/mcp", call);
    current = { id: "usr_bob", email: "bob@example.test" };
    await f("https://mail.test/mcp", call);
    await f("https://mail.test/mcp", { method: "GET" });
    current = { id: "usr_alice", email: "alice@example.test" };
    await f("https://mail.test/mcp", call);

    expect(seen).toEqual([
      "Bearer tok-usr_alice",
      "Bearer tok-usr_bob",
      "Bearer tok-ws",
      "Bearer tok-usr_alice",
    ]);
    // One mint per person and one for the workspace: tokens are cached per user.
    expect(minted).toEqual(["usr_alice", "usr_bob", undefined]);
  });

  it.each([
    [
      "an email that is not ASCII",
      { scope: req.scope, user: { id: "usr_alice", email: "用户@example.com" } },
    ],
    [
      "a payload over the cap",
      {
        scope: "s".repeat(500),
        user: { id: "u".repeat(128), email: `${"a".repeat(230)}@example.com` },
      },
    ],
  ])(
    "with a person it cannot name (%s), sends naming no one and warns by id only",
    async (_label, c) => {
      const users: (string | undefined)[] = [];
      const authz = fakeFetch(async (_input, init) => {
        const wire = new URLSearchParams(String(init?.body)).get("tenant_assertion") ?? "";
        const v = verifyMintAsAuthorizer(wire, MASTER, 1000);
        if (!v.ok) return new Response("bad", { status: 400 });
        users.push(v.user?.id);
        return Response.json({ access_token: "tok-ws", expires_in: 300 });
      });
      const cache = new ServiceTokenCache({
        identity: IDENTITY,
        fetchImpl: authz,
        now: () => 1000,
      });
      const seen: (string | null)[] = [];
      const baseFetch = fakeFetch(async (_input, init) => {
        seen.push(new Headers(init?.headers).get("Authorization"));
        return new Response("ok");
      });
      const f = createMintingFetch({
        cache,
        ...req,
        scope: c.scope,
        baseFetch,
        callingUser: async () => c.user,
      });
      const warn = spyOn(log, "warn").mockImplementation(() => {});
      try {
        const res = await f("https://mail.test/mcp", {
          method: "POST",
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }),
        });
        expect(res.status).toBe(200);
        expect(seen).toEqual(["Bearer tok-ws"]);
        expect(users).toEqual([undefined]);
        expect(warn).toHaveBeenCalledTimes(1);
        const logged = JSON.stringify(warn.mock.calls);
        expect(logged).toContain(c.user.id);
        expect(logged).not.toContain("example.com");
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("sends a call with no person on a token naming no one, leaving the refusal to the server", async () => {
    const users: (string | undefined)[] = [];
    const authz = fakeFetch(async (_input, init) => {
      const wire = new URLSearchParams(String(init?.body)).get("tenant_assertion") ?? "";
      const v = verifyMintAsAuthorizer(wire, MASTER, 1000);
      if (!v.ok) return new Response("bad", { status: 400 });
      users.push(v.user?.id);
      return Response.json({ access_token: "tok-ws", expires_in: 300 });
    });
    const cache = new ServiceTokenCache({ identity: IDENTITY, fetchImpl: authz, now: () => 1000 });
    const seen: (string | null)[] = [];
    const baseFetch = fakeFetch(async (_input, init) => {
      seen.push(new Headers(init?.headers).get("Authorization"));
      return new Response("ok");
    });
    const f = createMintingFetch({ cache, ...req, baseFetch, callingUser: async () => undefined });
    const call = {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }),
    };
    expect((await f("https://mail.test/mcp", call)).status).toBe(200);
    expect(seen).toEqual(["Bearer tok-ws"]);
    expect(users).toEqual([undefined]);
  });

  it("never attaches one person's token to another's call when their mints interleave", async () => {
    // Alice's mint is slow and Bob's is fast, so Bob's resolves first.
    const authz = fakeFetch(async (_input, init) => {
      const wire = new URLSearchParams(String(init?.body)).get("tenant_assertion") ?? "";
      const v = verifyMintAsAuthorizer(wire, MASTER, 1000);
      if (!v.ok) return new Response("bad", { status: 400 });
      if (v.user?.id === "usr_alice") await new Promise((r) => setTimeout(r, 40));
      return Response.json({ access_token: `tok-${v.user?.id}`, expires_in: 300 });
    });
    const cache = new ServiceTokenCache({ identity: IDENTITY, fetchImpl: authz, now: () => 1000 });
    const seen: { body: string; authorization: string | null }[] = [];
    const baseFetch = fakeFetch(async (_input, init) => {
      seen.push({
        body: String(init?.body),
        authorization: new Headers(init?.headers).get("Authorization"),
      });
      return new Response("ok");
    });
    // The person comes from the async context each call runs in, as in the runtime.
    const { AsyncLocalStorage } = await import("node:async_hooks");
    const who = new AsyncLocalStorage<{ id: string; email: string }>();
    const f = createMintingFetch({
      cache,
      ...req,
      baseFetch,
      callingUser: async () => who.getStore(),
    });
    const callAs = (id: string, n: number) =>
      who.run({ id, email: `${id}@example.test` }, () =>
        f("https://mail.test/mcp", {
          method: "POST",
          body: JSON.stringify({ jsonrpc: "2.0", id: n, method: "tools/call", params: { id } }),
        }),
      );

    await Promise.all([
      callAs("usr_alice", 1),
      callAs("usr_bob", 2),
      callAs("usr_alice", 3),
      callAs("usr_bob", 4),
    ]);
    expect(seen).toHaveLength(4);
    for (const { body, authorization } of seen) {
      const caller = (JSON.parse(body) as { params: { id: string } }).params.id;
      expect(authorization).toBe(`Bearer tok-${caller}`);
    }
  });

  it("does not retry on a non-auth error (e.g. 500)", async () => {
    const authz = fakeAuthorizer({ now: () => 1000 });
    const cache = new ServiceTokenCache({
      identity: IDENTITY,
      fetchImpl: authz.fetchImpl,
      now: () => 1000,
    });
    let serviceCalls = 0;
    const baseFetch = fakeFetch(async () => {
      serviceCalls++;
      return new Response("boom", { status: 500 });
    });
    const f = createMintingFetch({ cache, ...req, baseFetch });

    const res = await f("https://artifacts.test/v1/artifacts");
    expect(res.status).toBe(500);
    expect(serviceCalls).toBe(1); // 500 is surfaced, not retried
  });
});

describe("resolveAuthorizerTokenUrl", () => {
  const ENV = ["NB_FLEET_AUTHORIZER_TOKEN_URL", "NB_FLEET_AUTHORIZER_ISSUER"] as const;
  function withEnv(
    vals: Partial<Record<(typeof ENV)[number], string | undefined>>,
    fn: () => void,
  ): void {
    const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    try {
      for (const k of ENV) {
        const v = vals[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fn();
    } finally {
      for (const k of ENV) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k] as string;
      }
    }
  }

  it("reads NB_FLEET_AUTHORIZER_TOKEN_URL", () => {
    withEnv({ NB_FLEET_AUTHORIZER_TOKEN_URL: "http://mcp-authorizer.auth.svc/token" }, () =>
      expect(resolveAuthorizerTokenUrl()).toBe("http://mcp-authorizer.auth.svc/token"),
    );
  });

  it("derives nothing from NB_FLEET_AUTHORIZER_ISSUER", () => {
    withEnv(
      {
        NB_FLEET_AUTHORIZER_TOKEN_URL: undefined,
        NB_FLEET_AUTHORIZER_ISSUER: "http://mcp-authorizer.mcp-shared.svc",
      },
      () => expect(resolveAuthorizerTokenUrl()).toBeUndefined(),
    );
  });

  it("a per-connection tokenUrl wins over the global env (a pinned authorizer is never redirected)", () => {
    withEnv({ NB_FLEET_AUTHORIZER_TOKEN_URL: "http://global-authorizer.svc/token" }, () =>
      expect(resolveAuthorizerTokenUrl("http://pinned.example/token")).toBe(
        "http://pinned.example/token",
      ),
    );
  });
});

describe("createMintingFetch in a single-send scope", () => {
  for (const status of [401, 403]) {
    it(`does not send an approved call again after a ${status}`, async () => {
      const authz = fakeAuthorizer({ now: () => 1000 });
      const cache = new ServiceTokenCache({
        identity: IDENTITY,
        fetchImpl: authz.fetchImpl,
        now: () => 1000,
      });
      let sends = 0;
      const f = createMintingFetch({
        cache,
        tokenUrl: "https://authz.test/token",
        workspace: "ws_006ecec8527e3353",
        audience: "artifacts",
        scope: "artifacts:write",
        baseFetch: fakeFetch(async () => {
          sends++;
          return new Response(null, { status: sends === 1 ? status : 200 });
        }),
      });
      const send = () => f("https://artifacts.test/mcp", { method: "POST", body: "{}" });
      expect((await inSingleSend({ sent: false }, send)).status).toBe(status);
      expect(sends).toBe(1);
    });
  }
});
