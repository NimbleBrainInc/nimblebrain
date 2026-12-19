import { describe, expect, test } from "bun:test";
import {
  connectorSourceOwner,
  createConnectorIdentity,
} from "../../../src/connectors/catalog/connector-identity.ts";

describe("createConnectorIdentity", () => {
  test("resolves once per owner and server name, and peeks the settled answer", async () => {
    let lookups = 0;
    const identity = createConnectorIdentity(async (_owner, serverName) => {
      lookups++;
      return serverName === "acme-search" ? "com.acme/search" : undefined;
    });
    const ws = { workspaceId: "ws_a" };
    expect(identity.peek(ws, "acme-search")).toBeUndefined();
    const [a, b] = await Promise.all([
      identity.resolve(ws, "acme-search"),
      identity.resolve(ws, "acme-search"),
    ]);
    expect([a, b]).toEqual(["com.acme/search", "com.acme/search"]);
    expect(identity.peek(ws, "acme-search")).toEqual({ id: "com.acme/search" });
    expect(await identity.resolve(ws, "acme-mail")).toBeUndefined();
    expect(identity.peek(ws, "acme-mail")).toEqual({ id: undefined });
    // A person's connector of the same name is another key.
    await identity.resolve({ userId: "ws_a" }, "acme-search");
    expect(lookups).toBe(3);
  });

  test("a failed lookup is custom, and stays cached until forgotten", async () => {
    let fail = true;
    const identity = createConnectorIdentity(async () => {
      if (fail) throw new Error("unreadable");
      return "com.acme/search";
    });
    const ws = { workspaceId: "ws_a" };
    expect(await identity.resolve(ws, "acme-search")).toBeUndefined();
    fail = false;
    expect(await identity.resolve(ws, "acme-search")).toBeUndefined();
    identity.forget(ws, "acme-search");
    expect(await identity.resolve(ws, "acme-search")).toBe("com.acme/search");
  });
});

describe("connectorSourceOwner", () => {
  test("a my_ source is the person's own plugin; any other the workspace's", () => {
    const who = { userId: "usr_1", workspaceId: "ws_a" };
    expect(connectorSourceOwner("my_search", who)).toEqual({
      owner: { userId: "usr_1" },
      serverName: "search",
    });
    expect(connectorSourceOwner("acme-search", who)).toEqual({
      owner: { workspaceId: "ws_a" },
      serverName: "acme-search",
    });
    expect(connectorSourceOwner("my_search", { workspaceId: "ws_a" }).owner).toBeUndefined();
  });
});
