import { describe, expect, it } from "bun:test";
import { ProtocolError, UnauthorizedError } from "@modelcontextprotocol/client";
import { MintError } from "../../src/oauth/tenant-key-mint.ts";
import { RefusedBeforeSendError } from "../../src/tools/credential-provider.ts";
import { type ConnectionFailure, classifyConnectionFailure } from "../../src/tools/mcp-source.ts";
import { RemoteResponseTooLargeError } from "../../src/tools/response-budget.ts";

/**
 * The connection-failure taxonomy (research/SPEC-mcp-source-recovery.md) as pure,
 * tested data. `classifyConnectionFailure` is OP-INDEPENDENT — it returns only
 * connection-level classes; application outcomes (resource-miss vs app-error) are
 * op-scoped and stay in `isMcpResourceMiss`, so the resource-"miss" wire codes
 * (-32002/-32601/-32602) classify as "none" here. The recovery *policy* (what to
 * do with each class) is `policyFor`, consumed by `McpSource.recover`.
 */
describe("classifyConnectionFailure — op-independent connection classes", () => {
  const sessionLost404 = {
    code: 404,
    message: 'Error POSTing to endpoint: {"code":-32001,"message":"Session not found"}',
  };

  it("classifies a request the credential refused before sending as 'none': nothing reached the server", () => {
    expect(classifyConnectionFailure(new RefusedBeforeSendError("no valid credential"))).toBe(
      "none",
    );
    // The minting credential's refusals are that error, whatever their code.
    expect(classifyConnectionFailure(new MintError("invalid_user", "mint user email …"))).toBe(
      "none",
    );
  });

  it("classifies session loss by message (status/code-independent)", () => {
    expect(classifyConnectionFailure(sessionLost404)).toBe("session-lost");
    // The session-message match wins even when the code is -32001 (which alone is a timeout).
    expect(classifyConnectionFailure(new ProtocolError(-32001, "Session not found"))).toBe(
      "session-lost",
    );
  });

  it("classifies a request timeout (-32001) as 'timeout', NOT session-lost or transport-dead", () => {
    // The SDK throws McpError(-32001, "Request timed out") on a request timeout.
    // It's the tool being slow, not a session loss or a broken transport — so it
    // must surface (policyFor), never restart the source (#581 cascade).
    expect(classifyConnectionFailure(new ProtocolError(-32001, "Request timed out"))).toBe(
      "timeout",
    );
    expect(
      classifyConnectionFailure({ code: -32001, message: "MCP error -32001: Request timed out" }),
    ).toBe("timeout");
  });

  it("classifies the REAL production session-loss shape, status-independent", () => {
    // Ground truth (mcp/server/streamable_http_manager.py): the fleet servers'
    // Python SDK returns an unknown session as HTTP 404 with a -32600 body. The
    // client wraps it as StreamableHTTPError(code=404, message="...session not
    // found..."). The -32600 is body text, NOT err.code.
    const realProd = {
      code: 404,
      message:
        'Streamable HTTP error: Error POSTing to endpoint: {"jsonrpc":"2.0","id":"server-error","error":{"code":-32600,"message":"Session not found"}}',
    };
    expect(classifyConnectionFailure(realProd)).toBe("session-lost");
    // Same loss carried as an in-body JSON-RPC error (HTTP 200) → McpError(-32600).
    // The message match must win over the `-32600 → none` branch, or we'd strand it.
    expect(classifyConnectionFailure(new ProtocolError(-32600, "Session not found"))).toBe(
      "session-lost",
    );
    // A non-spec remote returning the loss under a different status still recovers.
    expect(classifyConnectionFailure({ code: 400, message: "Session not found" })).toBe(
      "session-lost",
    );
  });

  it("classifies transient gateway failures (status + message shapes)", () => {
    for (const code of [502, 503, 504]) {
      expect(classifyConnectionFailure({ code, message: "x" })).toBe("transient");
    }
    expect(classifyConnectionFailure({ message: '{"error":"bad_gateway"}' })).toBe("transient");
    expect(classifyConnectionFailure(new Error("Service Unavailable"))).toBe("transient");
    expect(classifyConnectionFailure(new Error("Gateway Timeout"))).toBe("transient");
  });

  it("classifies auth loss only from UnauthorizedError", () => {
    expect(classifyConnectionFailure(new UnauthorizedError("nope"))).toBe("auth-lost");
  });

  it("classifies a torn transport", () => {
    expect(classifyConnectionFailure(new ProtocolError(-32000, "Connection closed"))).toBe(
      "transport-dead",
    );
    expect(classifyConnectionFailure(new Error("fetch failed"))).toBe("transport-dead");
    expect(classifyConnectionFailure(new Error("socket hang up"))).toBe("transport-dead");
    expect(classifyConnectionFailure(new Error("read ECONNRESET"))).toBe("transport-dead");
    expect(classifyConnectionFailure(new Error("Request timed out"))).toBe("transport-dead");
  });

  it("returns 'none' for standard JSON-RPC protocol errors the server answered with", () => {
    // The transport is fine; restarting won't change the answer. (resource-miss
    // codes are also op-scoped — isMcpResourceMiss owns them per op.)
    expect(classifyConnectionFailure(new ProtocolError(-32700, "Parse error"))).toBe("none");
    expect(classifyConnectionFailure(new ProtocolError(-32600, "Invalid request"))).toBe("none");
    expect(classifyConnectionFailure(new ProtocolError(-32601, "Method not found"))).toBe("none");
    expect(classifyConnectionFailure(new ProtocolError(-32602, "Invalid params"))).toBe("none");
    expect(classifyConnectionFailure(new ProtocolError(-32603, "Internal error"))).toBe("none");
    expect(classifyConnectionFailure(new ProtocolError(-32002, "Resource not found"))).toBe("none");
  });

  it("returns 'none' for an answer past the host budget: the same call fetches it again", () => {
    expect(classifyConnectionFailure(new RemoteResponseTooLargeError(64))).toBe("none");
  });

  it("classifies recognized torn-transport shapes as transport-dead", () => {
    expect(classifyConnectionFailure(new ProtocolError(-32000, "Connection closed"))).toBe(
      "transport-dead",
    );
    expect(classifyConnectionFailure(new Error("write EPIPE"))).toBe("transport-dead");
    expect(classifyConnectionFailure(new Error("read ECONNRESET"))).toBe("transport-dead");
  });

  it("classifies a throttle as 'rate-limited', by code AND by message", () => {
    expect(classifyConnectionFailure({ code: 429, message: "Too Many Requests" })).toBe(
      "rate-limited",
    );
    // The REAL transport shape: `StreamableHTTPError` sets `code = response.status`,
    // so both signals are present together. Pinned because the two halves are
    // justified by different paths and a fixture carrying only one hides that.
    expect(
      classifyConnectionFailure({
        code: 429,
        message: 'Streamable HTTP error: Error POSTing to endpoint: {"error":"rate_limited"}',
      }),
    ).toBe("rate-limited");
    // A refused mid-stream SSE reopen — same class, statusText wording.
    expect(
      classifyConnectionFailure({
        code: 429,
        message: "Streamable HTTP error: Failed to open SSE stream: Too Many Requests",
      }),
    ).toBe("rate-limited");
    // Message-only, no numeric code — what a caller sees once the code has been
    // dropped en route. `startToolAsTask` re-throws a task-creation failure as
    // a `TaskCreationRejectedError` carrying only the reported text; a
    // heterogeneous remote can present the same way. A code-only
    // check would send these to `unknown` → `transport-dead` and restart a healthy
    // source.
    expect(
      classifyConnectionFailure(
        new Error('Streamable HTTP error: Error POSTing to endpoint: {"error":"rate_limited"}'),
      ),
    ).toBe("rate-limited");
    expect(classifyConnectionFailure(new Error("Too Many Requests"))).toBe("rate-limited");
    expect(classifyConnectionFailure(new Error("upstream rate-limit exceeded"))).toBe(
      "rate-limited",
    );
    expect(classifyConnectionFailure({ message: "server returned HTTP 429" })).toBe("rate-limited");
  });

  it("recognizes the throttle spellings servers actually use", () => {
    // `_` is a word character, so an anchored `rate[ _-]?limit\b` stem can never
    // match `rate_limit_exceeded` — one of the most common spellings. Each miss
    // here would fall through to `unknown` -> `transport-dead` and restart a
    // healthy source, which is the whole failure this class exists to stop.
    for (const msg of [
      '{"error":"rate_limit_exceeded"}',
      '{"error":{"code":429,"message":"slow down"}}',
      // `statusCode` needs its own alternative: there is no word boundary mid-token,
      // so `\b(?:…|status|…)` cannot reach the `Code` half.
      '{"statusCode":429,"body":"nope"}',
      "You have exceeded your rate limits",
      "RateLimitError: retry later",
      "Request was throttled.",
      "upstream is throttling this client",
    ]) {
      expect(classifyConnectionFailure(new Error(msg))).toBe("rate-limited");
    }
  });

  it("does NOT read a bare 429 out of address/port text as a throttle", () => {
    // `\b429\b` alone collides with the host:port fragments that appear in real
    // transport errors — misclassifying a torn transport as a throttle would
    // suppress the restart that actually heals it.
    expect(classifyConnectionFailure(new Error("connect ECONNREFUSED 10.0.2.116:4290"))).toBe(
      "transport-dead",
    );
    expect(classifyConnectionFailure(new Error("fetch failed 127.0.0.1:429"))).toBe(
      "transport-dead",
    );
  });

  it("classifies an unclassifiable throw as 'unknown' (caller decides recover vs surface)", () => {
    // Not a standard protocol error, not a recognized transport shape — e.g. a
    // server-defined code or a malformed-result parse error. The tool path
    // recovers these; reads surface them. See recover()'s recoverUnknown.
    expect(classifyConnectionFailure(new ProtocolError(-32050, "custom server error"))).toBe(
      "unknown",
    );
    expect(classifyConnectionFailure(new Error("Unexpected token < in JSON"))).toBe("unknown");
  });

  it("is null/non-object safe", () => {
    expect(classifyConnectionFailure(null)).toBe("none");
    expect(classifyConnectionFailure(undefined)).toBe("none");
    expect(classifyConnectionFailure("nope")).toBe("none");
  });
});

// Type-level guard: ConnectionFailure is exported and usable.
const _exhaustive: ConnectionFailure = "none";
void _exhaustive;
