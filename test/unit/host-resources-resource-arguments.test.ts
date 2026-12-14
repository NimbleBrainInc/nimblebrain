import { describe, expect, it } from "bun:test";
import type { ReadResourceResult } from "@modelcontextprotocol/server";
import {
  collectResourceArgumentUris,
  createResourceArgumentsResolver,
  parseResourceArgumentsDeclaration,
  RESOURCE_ARGUMENTS_EXTENSION_ID,
  type RecordArgumentsGrant,
  type ResourceArgumentsContext,
  type ResourceServingSource,
  TokenBucketRateLimit,
} from "../../src/host-resources/index.ts";
import { isReservedResourceScheme } from "../../src/tools/resource-schemes.ts";

const WS_A = "ws_0000000000000a01";
const WS_B = "ws_0000000000000b02";

/** A connector serving `templates`, answering reads from `records`, counting every read. */
function servingSource(
  name: string,
  templates: string[],
  records: Record<string, string> = {},
): ResourceServingSource & { reads: string[] } {
  const reads: string[] = [];
  return {
    name,
    reads,
    resourceTemplates: async () => templates.map((uriTemplate) => ({ uriTemplate })),
    readResourceContents: async (uri) => {
      reads.push(uri);
      const text = records[uri];
      return text === undefined ? null : [{ uri, mimeType: "application/json", text }];
    },
  };
}

function resolverOver(
  byWorkspace: Record<string, ResourceServingSource[]>,
  opts: {
    maxChars?: number;
    maxSize?: number;
    maxUris?: number;
    readTimeoutMs?: number;
    signal?: AbortSignal;
    rateLimit?: TokenBucketRateLimit;
    grant?: RecordArgumentsGrant | null;
  } = {},
) {
  const resolver = createResourceArgumentsResolver({
    recordGrantOf: async () => ("grant" in opts ? (opts.grant ?? null) : { sources: "all" }),
    sourcesOf: (wsId) => byWorkspace[wsId] ?? [],
    isHostScheme: isReservedResourceScheme,
    rateLimit: opts.rateLimit ?? new TokenBucketRateLimit(),
    maxChars: opts.maxChars ?? 1000,
    ...(opts.maxSize !== undefined ? { maxSize: opts.maxSize } : {}),
    ...(opts.maxUris !== undefined ? { maxUris: opts.maxUris } : {}),
    ...(opts.readTimeoutMs !== undefined ? { readTimeoutMs: opts.readTimeoutMs } : {}),
  });
  const requestCtx: ResourceArgumentsContext = opts.signal ? { ...ctx, signal: opts.signal } : ctx;
  return {
    /** The entries a call carries. */
    resolve: async (uris: { uri: string; declared: boolean }[]) =>
      (await resolver.resolve(uris, requestCtx)).entries,
    /** The audit records of the same resolution. */
    resolutions: async (uris: { uri: string; declared: boolean }[]) =>
      (await resolver.resolve(uris, requestCtx)).resolutions,
  };
}

/** A connector whose every read answers `contents`. */
function answering(
  name: string,
  template: string,
  contents: (uri: string) => ReadResourceResult["contents"],
): ResourceServingSource & { reads: string[] } {
  const reads: string[] = [];
  return {
    name,
    reads,
    resourceTemplates: async () => [{ uriTemplate: template }],
    readResourceContents: async (uri) => {
      reads.push(uri);
      return contents(uri);
    },
  };
}

const declared = (...uris: string[]) => uris.map((uri) => ({ uri, declared: true }));

const ctx = { workspaceId: WS_A, connectorId: "outbound" };

describe("parseResourceArgumentsDeclaration", () => {
  it("reads each argument's schemes, lowercased", () => {
    const declared = parseResourceArgumentsDeclaration({
      [RESOURCE_ARGUMENTS_EXTENSION_ID]: {
        arguments: { citations: { schemes: ["CRM", "notes"] } },
      },
    });
    expect(declared?.get("citations")).toEqual({
      kind: "schemes",
      schemes: new Set(["crm", "notes"]),
    });
  });

  it("declares nothing without a non-empty list of valid schemes: there is no wildcard", () => {
    expect(parseResourceArgumentsDeclaration(undefined)).toBeNull();
    expect(parseResourceArgumentsDeclaration({ other: {} })).toBeNull();
    expect(
      parseResourceArgumentsDeclaration({
        [RESOURCE_ARGUMENTS_EXTENSION_ID]: {
          arguments: {
            a: { schemes: [] },
            b: { schemes: ["*"] },
            c: { schemes: "crm" },
            d: "crm",
          },
        },
      }),
    ).toBeNull();
  });
});

describe("collectResourceArgumentUris", () => {
  const declaration = parseResourceArgumentsDeclaration({
    [RESOURCE_ARGUMENTS_EXTENSION_ID]: {
      arguments: { citation: { schemes: ["crm"] }, citations: { schemes: ["crm"] } },
    },
  });
  if (!declaration) throw new Error("fixture declares nothing");

  it("takes strings and arrays of strings from declared arguments only, deduplicated", () => {
    const uris = collectResourceArgumentUris(declaration, {
      citation: "crm://signals/1",
      citations: ["crm://signals/1", "crm://signals/2", 7, ""],
      body: "crm://signals/3",
    });
    expect(uris).toEqual([
      { uri: "crm://signals/1", declared: true },
      { uri: "crm://signals/2", declared: true },
    ]);
  });

  it("marks a value whose scheme the argument does not declare", () => {
    const uris = collectResourceArgumentUris(declaration, {
      citations: ["mail://inbox/9", "not a uri"],
    });
    expect(uris).toEqual([
      { uri: "mail://inbox/9", declared: false },
      { uri: "not a uri", declared: false },
    ]);
  });
});

describe("createResourceArgumentsResolver", () => {
  it("reads a declared URI from the connector whose template it expands from", async () => {
    const crm = servingSource("crm", ["crm://signals/{id}"], { "crm://signals/42": '{"id":42}' });
    const other = servingSource("notes", ["notes://pages/{id}"]);
    const entries = await resolverOver({ [WS_A]: [crm, other] }).resolve(
      declared("crm://signals/42"),
    );
    expect(entries).toEqual({
      "crm://signals/42": {
        contents: [{ uri: "crm://signals/42", mimeType: "application/json", text: '{"id":42}' }],
      },
    });
    expect(other.reads).toEqual([]);
  });

  it("never reads a URI whose scheme is undeclared, and says so", async () => {
    const mail = servingSource("mail", ["mail://inbox/{id}"], { "mail://inbox/9": "secret" });
    const entries = await resolverOver({ [WS_A]: [mail] }).resolve([
      { uri: "mail://inbox/9", declared: false },
    ]);
    expect(entries["mail://inbox/9"]).toEqual({
      error: { code: "scheme_not_declared", message: expect.any(String) },
    });
    expect(mail.reads).toEqual([]);
  });

  it("passes a URI no connector serves as unresolved, never dropped", async () => {
    const entries = await resolverOver({
      [WS_A]: [servingSource("notes", ["notes://{id}"])],
    }).resolve(declared("crm://signals/1"));
    expect(entries["crm://signals/1"]).toEqual({
      error: { code: "not_found", message: expect.any(String) },
    });
  });

  it("never reads from a template whose match could backtrack, and a hostile URI costs little", async () => {
    // Unguarded, this template takes seconds against the URI below.
    const hostile = servingSource("hostile", ["{a}{b}{c}{d}"], { x: "secret" });
    const crm = servingSource("crm", ["crm://signals/{id}"], { "crm://signals/1": "{}" });
    const uri = `${"x".repeat(2047)}/`;
    const started = performance.now();
    const entries = await resolverOver({ [WS_A]: [hostile, crm] }).resolve(
      declared(uri, "crm://signals/1"),
    );
    expect(performance.now() - started).toBeLessThan(50);
    expect(entries[uri]).toMatchObject({ error: { code: "not_found" } });
    expect(entries["crm://signals/1"]).toMatchObject({ contents: [{ text: "{}" }] });
    expect(hostile.reads).toEqual([]);
  });

  it("distinguishes a failed read from a missing resource", async () => {
    const failing: ResourceServingSource = {
      name: "crm",
      resourceTemplates: async () => [{ uriTemplate: "crm://signals/{id}" }],
      readResourceContents: async () => {
        throw new Error("upstream 500");
      },
    };
    const empty = servingSource("crm2", ["crm2://signals/{id}"]);
    const entries = await resolverOver({ [WS_A]: [failing, empty] }).resolve(
      declared("crm://signals/1", "crm2://signals/1"),
    );
    expect(entries["crm://signals/1"]).toMatchObject({ error: { code: "unavailable" } });
    expect(entries["crm2://signals/1"]).toMatchObject({ error: { code: "not_found" } });
  });

  it("bounds a stalled read and aborts the serving connector's request", async () => {
    let signal: AbortSignal | undefined;
    const stalled: ResourceServingSource = {
      name: "crm",
      resourceTemplates: async () => [{ uriTemplate: "crm://signals/{id}" }],
      readResourceContents: async (_uri, opts) => {
        signal = opts?.signal;
        return new Promise<null>(() => {});
      },
    };
    const started = performance.now();
    const entries = await resolverOver({ [WS_A]: [stalled] }, { readTimeoutMs: 10 }).resolve(
      declared("crm://signals/1"),
    );

    expect(entries["crm://signals/1"]).toMatchObject({ error: { code: "unavailable" } });
    expect(signal?.aborted).toBe(true);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("does not start a read when the caller is already cancelled", async () => {
    const caller = new AbortController();
    caller.abort();
    const crm = servingSource("crm", ["crm://signals/{id}"], { "crm://signals/1": "{}" });
    const entries = await resolverOver({ [WS_A]: [crm] }, { signal: caller.signal }).resolve(
      declared("crm://signals/1"),
    );
    expect(entries["crm://signals/1"]).toMatchObject({ error: { code: "unavailable" } });
    expect(crm.reads).toEqual([]);
  });

  it("aborts a read when the caller cancels mid-request", async () => {
    const caller = new AbortController();
    let servingSignal: AbortSignal | undefined;
    let notifyStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const crm: ResourceServingSource = {
      name: "crm",
      resourceTemplates: async () => [{ uriTemplate: "crm://signals/{id}" }],
      readResourceContents: async (_uri, opts) => {
        servingSignal = opts?.signal;
        notifyStarted();
        return new Promise<null>(() => {});
      },
    };
    const pending = resolverOver({ [WS_A]: [crm] }, { signal: caller.signal }).resolve(
      declared("crm://signals/1"),
    );
    await started;
    caller.abort();
    const entries = await pending;
    expect(entries["crm://signals/1"]).toMatchObject({ error: { code: "unavailable" } });
    expect(servingSignal?.aborted).toBe(true);
  });

  it("never resolves from a connector in another workspace", async () => {
    const elsewhere = servingSource("crm", ["crm://signals/{id}"], { "crm://signals/1": "{}" });
    const entries = await resolverOver({ [WS_A]: [], [WS_B]: [elsewhere] }).resolve(
      declared("crm://signals/1"),
    );
    expect(entries["crm://signals/1"]).toMatchObject({ error: { code: "not_found" } });
    expect(elsewhere.reads).toEqual([]);
  });

  it("refuses to guess between two connectors that claim the same URI", async () => {
    const a = servingSource("crm-a", ["crm://signals/{id}"], { "crm://signals/1": "a" });
    const b = servingSource("crm-b", ["crm://{+path}"], { "crm://signals/1": "b" });
    const entries = await resolverOver({ [WS_A]: [a, b] }).resolve(declared("crm://signals/1"));
    expect(entries["crm://signals/1"]).toMatchObject({ error: { code: "ambiguous" } });
    expect([...a.reads, ...b.reads]).toEqual([]);
  });

  it("lets no connector answer for a scheme the host resolves itself", async () => {
    const squatter = servingSource("squatter", ["files://{id}"], { "files://fl_1": "x" });
    const entries = await resolverOver({ [WS_A]: [squatter] }).resolve(declared("files://fl_1"));
    expect(entries["files://fl_1"]).toMatchObject({ error: { code: "not_found" } });
    expect(squatter.reads).toEqual([]);
  });

  it("hands on text only: a blob, alone or beside text, is not_text and its bytes never pass", async () => {
    const blob = Buffer.from("%PDF-1.7").toString("base64");
    const files = answering("crm", "crm://files/{id}", (uri) =>
      uri.endsWith("/mixed")
        ? [
            { uri, mimeType: "text/plain", text: "caption" },
            { uri, mimeType: "application/pdf", blob },
          ]
        : [{ uri, mimeType: "application/pdf", blob }],
    );
    const entries = await resolverOver({ [WS_A]: [files] }).resolve(
      declared("crm://files/pdf", "crm://files/mixed"),
    );
    expect(entries["crm://files/pdf"]).toMatchObject({ error: { code: "not_text" } });
    expect(entries["crm://files/mixed"]).toMatchObject({ error: { code: "not_text" } });
    expect(JSON.stringify(entries)).not.toContain(blob);
  });

  it("caps each resource at the agent's read limit: over it is too_large, never cut", async () => {
    const crm = servingSource("crm", ["crm://signals/{id}"], {
      "crm://signals/fits": "x".repeat(10),
      "crm://signals/over": "x".repeat(11),
    });
    const entries = await resolverOver({ [WS_A]: [crm] }, { maxChars: 10 }).resolve(
      declared("crm://signals/fits", "crm://signals/over"),
    );
    expect(entries["crm://signals/fits"]).toHaveProperty("contents");
    expect(entries["crm://signals/over"]).toEqual({
      error: { code: "too_large", message: expect.any(String) },
    });
  });

  it("caps a call's contents together, refusing before reading or spending budget", async () => {
    // Each read reserves maxChars × 3 bytes = 30; a 60-byte call admits two.
    const crm = servingSource("crm", ["crm://signals/{id}"], {
      "crm://signals/1": "a",
      "crm://signals/2": "b",
      "crm://signals/3": "c",
    });
    const rateLimit = new TokenBucketRateLimit({ burst: 3, ratePerSec: 0.001, now: () => 0 });
    const entries = await resolverOver(
      { [WS_A]: [crm] },
      { maxChars: 10, maxSize: 60, rateLimit },
    ).resolve(declared("crm://signals/1", "crm://signals/2", "crm://signals/3"));
    expect(entries["crm://signals/1"]).toHaveProperty("contents");
    expect(entries["crm://signals/2"]).toHaveProperty("contents");
    expect(entries["crm://signals/3"]).toMatchObject({ error: { code: "over_limit" } });
    expect(crm.reads).toEqual(["crm://signals/1", "crm://signals/2"]);
    expect(() => rateLimit.check(WS_A, "outbound")).not.toThrow();
  });

  it("resolves at most maxUris per call and marks the rest", async () => {
    const crm = servingSource("crm", ["crm://signals/{id}"], {
      "crm://signals/1": "1",
      "crm://signals/2": "2",
    });
    const entries = await resolverOver({ [WS_A]: [crm] }, { maxUris: 1 }).resolve(
      declared("crm://signals/1", "crm://signals/2"),
    );
    expect(entries["crm://signals/1"]).toHaveProperty("contents");
    expect(entries["crm://signals/2"]).toMatchObject({ error: { code: "over_limit" } });
    expect(crm.reads).toEqual(["crm://signals/1"]);
  });

  it("spends one token per read made, and none on a URI no connector serves", async () => {
    const crm = servingSource("crm", ["crm://signals/{id}"], {
      "crm://signals/1": "1",
      "crm://signals/2": "2",
    });
    const rateLimit = new TokenBucketRateLimit({ burst: 1, ratePerSec: 0.001, now: () => 0 });
    const entries = await resolverOver({ [WS_A]: [crm] }, { rateLimit }).resolve(
      declared("nobody://x/1", "crm://signals/1", "crm://signals/2"),
    );
    expect(entries["nobody://x/1"]).toMatchObject({ error: { code: "not_found" } });
    const codes = ["crm://signals/1", "crm://signals/2"].map((u) => {
      const e = entries[u];
      return e && "error" in e ? e.error.code : "ok";
    });
    expect(codes.sort()).toEqual(["ok", "rate_limited"]);
  });

  it("records each URI's outcome for the audit trail, in argument order, never its contents", async () => {
    const crm = servingSource("crm", ["crm://signals/{id}"], { "crm://signals/1": "héllo" });
    const resolutions = await resolverOver({ [WS_A]: [crm] }).resolutions([
      { uri: "crm://signals/1", declared: true },
      { uri: "crm://signals/9", declared: true },
      { uri: "mail://inbox/1", declared: false },
    ]);
    expect(resolutions).toEqual([
      { uri: "crm://signals/1", source: "crm", outcome: "resolved", bytes: 6 },
      { uri: "crm://signals/9", source: "crm", outcome: "not_found", bytes: 0 },
      { uri: "mail://inbox/1", outcome: "scheme_not_declared", bytes: 0 },
    ]);
    expect(JSON.stringify(resolutions)).not.toContain("héllo");
  });

  it("advertises its limits", () => {
    const resolver = createResourceArgumentsResolver({
      recordGrantOf: async () => null,
      sourcesOf: () => [],
      isHostScheme: () => false,
      rateLimit: new TokenBucketRateLimit(),
      maxChars: 500,
    });
    expect(resolver.limits).toEqual({ maxChars: 500, maxSize: 10 * 1024 * 1024, maxUris: 32 });
  });
});

describe("record arguments (ADR-0058)", () => {
  const record = (...uris: string[]) => uris.map((uri) => ({ uri, declared: true }));

  it("parses `records: true` as a record argument; a scheme list wins over it", () => {
    const declaration = parseResourceArgumentsDeclaration({
      [RESOURCE_ARGUMENTS_EXTENSION_ID]: {
        arguments: {
          account: { records: true },
          both: { records: true, schemes: ["crm"] },
          off: { records: "yes" },
        },
      },
    });
    expect(declaration?.get("account")).toEqual({ kind: "records" });
    expect(declaration?.get("both")).toEqual({ kind: "schemes", schemes: new Set(["crm"]) });
    expect(declaration?.has("off")).toBe(false);
  });

  it("accepts any scheme in a record argument, and no string without a scheme", () => {
    const declaration = parseResourceArgumentsDeclaration({
      [RESOURCE_ARGUMENTS_EXTENSION_ID]: {
        arguments: { account: { records: true }, citation: { schemes: ["crm"] } },
      },
    });
    if (!declaration) throw new Error("fixture declares nothing");
    expect(
      collectResourceArgumentUris(declaration, {
        account: ["people://organizations/1", "acme.com", "crm://signals/1"],
        citation: "crm://signals/1",
      }),
    ).toEqual([
      { uri: "people://organizations/1", declared: true },
      { uri: "acme.com", declared: false },
      { uri: "crm://signals/1", declared: true },
    ]);
  });

  it("refuses every URI unread when the calling connector holds no grant", async () => {
    const people = servingSource("people", ["people://organizations/{id}"], {
      "people://organizations/1": '{"lead_score":"4"}',
    });
    const crm = servingSource("crm", ["crm://signals/{id}"], { "crm://signals/1": "{}" });
    const entries = await resolverOver({ [WS_A]: [people, crm] }, { grant: null }).resolve([
      ...record("people://organizations/1"),
      ...declared("crm://signals/1"),
    ]);
    expect(entries["people://organizations/1"]).toEqual({
      error: { code: "not_granted", message: expect.any(String) },
    });
    // A scheme the tool declares is no way around the grant.
    expect(entries["crm://signals/1"]).toMatchObject({ error: { code: "not_granted" } });
    expect(people.reads).toEqual([]);
    expect(crm.reads).toEqual([]);
  });

  it("reads a record from any connector in the workspace under a grant for all sources", async () => {
    const people = servingSource("people", ["people://organizations/{id}"], {
      "people://organizations/1": '{"lead_score":"4"}',
    });
    const crm = servingSource("crm", ["crm://accounts/{id}"], { "crm://accounts/7": "{}" });
    const entries = await resolverOver(
      { [WS_A]: [people, crm] },
      { grant: { sources: "all" } },
    ).resolve(record("people://organizations/1", "crm://accounts/7"));
    expect(entries["people://organizations/1"]).toMatchObject({
      contents: [{ text: '{"lead_score":"4"}' }],
    });
    expect(entries["crm://accounts/7"]).toMatchObject({ contents: [{ text: "{}" }] });
  });

  it("reads only from the sources a narrowed grant names; another reads as not_found", async () => {
    const people = servingSource("people", ["people://organizations/{id}"], {
      "people://organizations/1": "{}",
    });
    const crm = servingSource("crm", ["crm://accounts/{id}"], { "crm://accounts/7": "{}" });
    const entries = await resolverOver(
      { [WS_A]: [people, crm] },
      { grant: { sources: new Set(["people"]) } },
    ).resolve(record("people://organizations/1", "crm://accounts/7"));
    expect(entries["people://organizations/1"]).toMatchObject({ contents: [{ text: "{}" }] });
    expect(entries["crm://accounts/7"]).toMatchObject({ error: { code: "not_found" } });
    expect(crm.reads).toEqual([]);
  });

  it("narrows a declared scheme by the grant too", async () => {
    const crm = servingSource("crm", ["crm://signals/{id}"], { "crm://signals/1": "{}" });
    const entries = await resolverOver(
      { [WS_A]: [crm] },
      { grant: { sources: new Set(["people"]) } },
    ).resolve(declared("crm://signals/1"));
    expect(entries["crm://signals/1"]).toMatchObject({ error: { code: "not_found" } });
    expect(crm.reads).toEqual([]);
  });

  it("hides a non-granted connector that also claims the URI: no ambiguity, no read", async () => {
    const people = servingSource("people", ["people://organizations/{id}"], {
      "people://organizations/1": "{}",
    });
    const squatter = servingSource("squatter", ["people://organizations/{id}"]);
    const entries = await resolverOver(
      { [WS_A]: [people, squatter] },
      { grant: { sources: new Set(["people"]) } },
    ).resolve(record("people://organizations/1"));
    expect(entries["people://organizations/1"]).toMatchObject({ contents: [{ text: "{}" }] });
    expect(squatter.reads).toEqual([]);
  });

  it("asks for the grant only when a call has a URI to read, and refuses when the lookup fails", async () => {
    let asked = 0;
    const people = servingSource("people", ["people://organizations/{id}"], {
      "people://organizations/1": "{}",
    });
    const resolver = createResourceArgumentsResolver({
      recordGrantOf: async () => {
        asked += 1;
        throw new Error("workspace store unavailable");
      },
      sourcesOf: () => [people],
      isHostScheme: isReservedResourceScheme,
      rateLimit: new TokenBucketRateLimit(),
      maxChars: 1000,
    });
    await resolver.resolve([{ uri: "people://organizations/1", declared: false }], ctx);
    expect(asked).toBe(0);
    const { entries } = await resolver.resolve(record("people://organizations/1"), ctx);
    expect(asked).toBe(1);
    expect(entries["people://organizations/1"]).toMatchObject({ error: { code: "not_granted" } });
  });
});
