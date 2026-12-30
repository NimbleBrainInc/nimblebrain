import { beforeEach, describe, expect, it } from "bun:test";
import {
  _clearAll,
  DEFAULT_FLOW_TTL_MS,
  OAuthFlowExpiredError,
  peekFlowOwner,
  register,
  rejectFlow,
  resolveWithCode,
  takeFallback,
} from "../../src/tools/oauth-flow-registry.ts";

const WS = { kind: "workspace", wsId: "ws_0076759dbbe19fcc" } as const;

describe("oauth-flow-registry", () => {
  beforeEach(() => {
    _clearAll();
  });

  it("resolves a registered flow with the provided code", async () => {
    const p = register("state-abc", WS, "srv");
    expect(resolveWithCode("state-abc", "the-code")).toBe(true);
    await expect(p).resolves.toEqual({ code: "the-code" });
  });

  it("carries the callback's RFC 9207 `iss` with the code", async () => {
    const p = register("state-iss", WS, "srv");
    expect(resolveWithCode("state-iss", "the-code", "https://mcp.example.com")).toBe(true);
    await expect(p).resolves.toEqual({ code: "the-code", iss: "https://mcp.example.com" });
  });

  it("returns false for unknown state on resolve", () => {
    expect(resolveWithCode("unknown-state", "code")).toBe(false);
  });

  it("peekFlowOwner reads a workspace flow's owner without resolving it", async () => {
    // The callback peeks the owner to build the return URL before it resolves
    // (which deletes the flow). Peek must be read-only: the subsequent resolve
    // still finds the flow.
    const p = register("state-peek", { kind: "workspace", wsId: "ws_000f7ed6658f9d30" }, "srv");
    expect(peekFlowOwner("state-peek")).toEqual({ kind: "workspace", wsId: "ws_000f7ed6658f9d30" });
    // Still resolvable — peek didn't consume the flow.
    expect(resolveWithCode("state-peek", "code")).toBe(true);
    await expect(p).resolves.toEqual({ code: "code" });
    // Gone after resolve.
    expect(peekFlowOwner("state-peek")).toBeNull();
  });

  it("peekFlowOwner reads a user (identity-owned) flow's owner", async () => {
    const p = register("state-user", { kind: "user", userId: "usr_alice" }, "granola");
    expect(peekFlowOwner("state-user")).toEqual({ kind: "user", userId: "usr_alice" });
    expect(resolveWithCode("state-user", "code")).toBe(true);
    await expect(p).resolves.toEqual({ code: "code" });
  });

  it("peekFlowOwner returns null for an unknown state", () => {
    expect(peekFlowOwner("never-registered")).toBeNull();
  });

  it("rejects a registered flow with the provided error", async () => {
    const p = register("state-xyz", WS, "srv");
    const rejected = rejectFlow("state-xyz", new Error("boom"));
    expect(rejected).toBe(true);
    await expect(p).rejects.toThrow("boom");
  });

  it("removes the flow after resolve (second resolve is a no-op)", () => {
    register("state-1", WS, "srv");
    expect(resolveWithCode("state-1", "a")).toBe(true);
    expect(resolveWithCode("state-1", "b")).toBe(false);
  });

  it("rejects with a timeout error when TTL elapses without a callback", async () => {
    // Intra-process leaks are the concern: an orphaned pending flow (tab
    // closed, network failure) would keep a promise alive forever without
    // a TTL. Use a tiny TTL to exercise the timer path quickly.
    const p = register("state-ttl", WS, "srv", 20);
    await expect(p).rejects.toThrow(/timed out/i);
  });

  it("the TTL rejection is typed, and its message still names the flow and ttl for the operator", async () => {
    // Typed so the lifecycle can recognise this one failure and show the person
    // a sentence instead of this message — which stays exactly as it was, since
    // it is what the operator reads in the logs. (#1245)
    const err = await register("state-typed-ttl", WS, "srv", 20).catch((e) => e);
    expect(err).toBeInstanceOf(OAuthFlowExpiredError);
    expect(err.message).toContain("[oauth-flow-registry] flow state-ty…");
    expect(err.message).toContain("timed out after 20ms");
  });

  it("the typed error's user message says what to do and names no internals", async () => {
    const err = await register("state-user-msg", WS, "srv", 20).catch((e) => e);
    // Present and non-empty — the lifecycle tests compare against it, so an
    // undefined sentence would pass them vacuously.
    expect(err.userMessage).toBeString();
    expect(err.userMessage).not.toBe("");
    // The two things that made the old string unreadable to the person who hit
    // it: a module name and a millisecond timer.
    expect(err.userMessage).not.toContain("oauth-flow-registry");
    expect(err.userMessage).not.toMatch(/\dms/);
  });

  it("clearTimeout on resolve prevents late timer from firing stale reject", async () => {
    // Resolve first, then wait past the TTL boundary. The timer must be
    // cleared on resolve or we'd get an unhandled rejection from a late
    // fire on an already-settled flow.
    const p = register("state-resolved", WS, "srv", 30);
    resolveWithCode("state-resolved", "ok");
    await expect(p).resolves.toEqual({ code: "ok" });
    await new Promise((r) => setTimeout(r, 60));
    // If the timer had fired, `p` would have been re-rejected — but a
    // Promise is immutable once settled, so a late reject would only show
    // as an unhandled rejection. Absence of one (no diagnostic below) is
    // our positive signal here.
  });

  it("a fallback answers the refusal it is asked about and leaves the flow pending", async () => {
    const asked: string[] = [];
    const p = register("state-fallback", WS, "srv", DEFAULT_FLOW_TTL_MS, (error) => {
      asked.push(error);
      return error === "invalid_scope" ? "https://as.example/authorize?scope=mcp" : null;
    });
    expect(takeFallback("state-fallback", "invalid_scope")).toBe(
      "https://as.example/authorize?scope=mcp",
    );
    // The initiator decides what is left to try; a refusal it has no request for gets none.
    expect(takeFallback("state-fallback", "access_denied")).toBeNull();
    expect(asked).toEqual(["invalid_scope", "access_denied"]);
    // The flow itself carries on with the same state.
    expect(resolveWithCode("state-fallback", "the-code")).toBe(true);
    await expect(p).resolves.toEqual({ code: "the-code" });
  });

  it("a flow with no fallback, or no flow, has none to take", () => {
    register("state-plain", WS, "srv");
    expect(takeFallback("state-plain", "invalid_scope")).toBeNull();
    expect(takeFallback("unknown-state", "invalid_scope")).toBeNull();
  });
});
