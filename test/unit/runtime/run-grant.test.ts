import { describe, expect, it } from "bun:test";
import {
  createRunGrants,
  newRunGrantKey,
  type RunGrantClaims,
  sameToolSet,
  toolSet,
} from "../../../src/runtime/run-grant.ts";

const CLAIMS: RunGrantClaims = {
  contract: "ai.nimblebrain.tasks",
  workspaceId: "ws_0123456789abcdef",
  ownerId: "usr_a",
  grantScope: "definition",
  subject: "task_1",
  revision: 3,
  tools: ["files__*", "gmail__*", "files__*"],
};

describe("run grants", () => {
  const grants = createRunGrants(newRunGrantKey());
  const grant = grants.sign(CLAIMS);

  it("verifies its own grant and answers its claims, its tools as a set", () => {
    expect(grant.startsWith("v1.")).toBe(true);
    expect(grants.verify(grant)).toEqual({ ...CLAIMS, tools: ["files__*", "gmail__*"] });
  });

  it("signs the same claims the same whatever the order of their tools", () => {
    expect(grants.sign({ ...CLAIMS, tools: ["gmail__*", "files__*"] })).toBe(grant);
  });

  it("refuses a grant signed under another key", () => {
    const other = createRunGrants(newRunGrantKey());
    expect(other.verify(grant)).toBeNull();
  });

  it("refuses claims changed after signing", () => {
    const [version, , signature] = grant.split(".");
    const claims = Buffer.from(
      JSON.stringify({
        c: CLAIMS.contract,
        w: CLAIMS.workspaceId,
        o: "usr_b",
        g: "definition",
        s: "task_1",
        t: ["*"],
      }),
    ).toString("base64url");
    expect(grants.verify(`${version}.${claims}.${signature}`)).toBeNull();
  });

  it("refuses what is not a grant", () => {
    for (const forged of ["", "v1.forged.grant", "v2.a.b", "not-a-grant"]) {
      expect(grants.verify(forged)).toBeNull();
    }
  });

  it("refuses a key shorter than 32 bytes", () => {
    expect(() => createRunGrants(Buffer.alloc(16).toString("base64url"))).toThrow();
  });

  it("compares tool lists as sets", () => {
    expect(toolSet(["b", "a", "b"])).toEqual(["a", "b"]);
    expect(sameToolSet(["a", "b"], ["b", "a", "a"])).toBe(true);
    expect(sameToolSet(["a"], ["a", "b"])).toBe(false);
    expect(sameToolSet(["*"], ["files__*"])).toBe(false);
  });
});
