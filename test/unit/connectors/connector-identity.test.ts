import { describe, expect, test } from "bun:test";
import { connectorSourceOwner } from "../../../src/connectors/catalog/connector-identity.ts";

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
