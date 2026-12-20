/**
 * A model gateway that holds each run to the grant its credential carries
 * (ADR-0063), for a runtime whose turns run on the scripted agent.
 *
 * Over HTTP it answers what a runtime asks a gateway: `GET /providers`, which
 * says it serves Anthropic and enforces grants, so the door holds a budgeted
 * run by its grant. The scripted agent asks it in process before each model
 * call (`admit`) with the credential the runtime routed to it, and reports each
 * call's usage (`charge`), as a gateway counts the calls it forwards: by the
 * credential's subject, refusing a call once the tokens counted reach the
 * grant, as the real one does (429, `rate limit exceeded`). The credential is
 * read, not verified: the runtime under test minted it.
 */

/** The in-process half the scripted agent consults. */
export interface GrantGate {
  /** Whether a call under `authorization` may start, the run's count still under its grant. */
  admit(authorization: string | undefined): boolean;
  /** Count a finished call's tokens against its run. */
  charge(authorization: string | undefined, tokens: number): void;
}

export interface FakeModelGateway extends GrantGate {
  /** The gateway's root URL, for `execution.modelGateway`. */
  rootUrl: string;
  close(): Promise<void>;
}

interface Claims {
  sub?: string;
  grant?: number;
}

function claimsOf(authorization: string | undefined): Claims {
  const token = authorization?.replace(/^Bearer /, "") ?? "";
  try {
    return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as Claims;
  } catch {
    return {};
  }
}

export function startFakeModelGateway(): FakeModelGateway {
  const counted = new Map<string, number>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const { pathname } = new URL(req.url);
      if (req.method === "GET" && pathname === "/providers") {
        return Response.json({ providers: ["anthropic"], grants: true });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return {
    rootUrl: `http://127.0.0.1:${server.port}`,
    admit(authorization) {
      const { sub, grant } = claimsOf(authorization);
      if (grant === undefined) return true;
      return (counted.get(sub ?? "") ?? 0) < grant;
    },
    charge(authorization, tokens) {
      const { sub = "" } = claimsOf(authorization);
      counted.set(sub, (counted.get(sub) ?? 0) + tokens);
    },
    async close() {
      server.stop(true);
    },
  };
}
