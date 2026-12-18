import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginsConfig } from "../../../src/config/plugins.ts";
import { type ContractRegistry, loadContracts } from "../../../src/plugins/contracts.ts";
import {
  checkConfiguredPlugins,
  formatPluginError,
  type ResolvedPlugins,
  type ResolvePluginsResult,
  resolvePlugins,
} from "../../../src/plugins/index.ts";
import { withoutUnloadable } from "../../../src/plugins/loads.ts";

const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
const CONVERSATIONS = "ai.nimblebrain.conversations";
const CONTRACTS: ContractRegistry = loadContracts();

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "resolve-plugins-"));
  dirs.push(d);
  return d;
}

/** Write a plugin directory under `base/<dir>` and return the base. */
function writePlugin(
  base: string,
  dir: string,
  manifest: Record<string, unknown>,
  mcpServers?: Record<string, unknown>,
): void {
  mkdirSync(join(base, dir), { recursive: true });
  writeFileSync(
    join(base, dir, "plugin.json"),
    JSON.stringify({ $schema: PLUGIN_SCHEMA, ...manifest }),
  );
  if (mcpServers) {
    writeFileSync(join(base, dir, "mcp.json"), JSON.stringify({ $schema: MCP_SCHEMA, mcpServers }));
  }
}

/** A conversations implementation: one local server serving the contract's tools. */
function writeConversations(base: string, dir = "conversations", name = "conversations"): void {
  writePlugin(
    base,
    dir,
    {
      name,
      version: "0.1.0",
      extensions: {
        "ai.nimblebrain": {
          implements: [
            {
              contract: CONVERSATIONS,
              version: "1.0",
              server: "store",
            },
          ],
        },
      },
    },
    {
      store: { type: "stdio", command: "./bin/store", args: ["--data", "${PLUGIN_DATA}"] },
    },
  );
}

// `in`, not `ok`: the test tsconfig runs without strictNullChecks, which does
// not narrow a union on a boolean discriminant.
function errorsOf(result: ResolvePluginsResult): string[] {
  if (!("errors" in result)) throw new Error("expected errors");
  return result.errors.map(formatPluginError);
}

function resolvedOf(result: ResolvePluginsResult): ResolvedPlugins {
  if ("errors" in result) throw new Error(result.errors.map(formatPluginError).join("\n"));
  return result.resolved;
}

describe("resolvePlugins", () => {
  test("no block, or only plugins turned off, resolves nothing", () => {
    for (const config of [undefined, {}, { tasks: false }] as (PluginsConfig | undefined)[]) {
      const result = resolvePlugins(config, CONTRACTS, { baseDir: "/", dataDir: "/data" });
      expect(result).toEqual({ ok: true, resolved: { plugins: [], bindings: [], notes: [] } });
    }
  });

  test("a system plugin by path: its servers, its binding, its data directory", () => {
    const base = tmp();
    writeConversations(base, "plugins/conversations");
    const result = resolvePlugins(
      { conversations: { source: "./plugins/conversations", system: true } },
      CONTRACTS,
      { baseDir: base, dataDir: "/work/plugin-data" },
    );
    const resolved = resolvedOf(result);
    const [plugin] = resolved.plugins;
    expect(plugin!.system).toBe(true);
    expect(plugin!.root).toBe(join(base, "plugins/conversations"));
    expect(plugin!.servers.store!.spec).toMatchObject({
      type: "stdio",
      command: join(base, "plugins/conversations/bin/store"),
      args: ["--data", "/work/plugin-data/conversations"],
    });
    expect(resolved.bindings).toEqual([
      {
        contract: CONVERSATIONS,
        version: "1.0",
        plugin: "conversations",
        server: "store",
        hostVersion: "1.0",
        privateTools: ["create", "events", "append_events", "delete", "delete_workspace"],
        unattendedRefused: [
          "update",
          "create",
          "events",
          "append_events",
          "delete",
          "delete_workspace",
        ],
        consents: {},
        writeTools: ["update"],
        loads: {},
        document: CONTRACTS.get(CONVERSATIONS)?.document,
      },
    ]);
  });

  test("system comes from the operator only; a stdio server needs it or a url", () => {
    const base = tmp();
    writeConversations(base);
    const notSystem = resolvePlugins({ conversations: { source: "./conversations" } }, CONTRACTS, {
      baseDir: base,
      dataDir: "/d",
    });
    expect(errorsOf(notSystem)).toEqual([
      'conversations (servers.store): server "store" is a stdio server, which the runtime starts only for a system plugin; set "system": true or give it a url',
    ]);

    const byUrl = resolvePlugins(
      {
        conversations: {
          source: "./conversations",
          servers: { store: { url: "http://store.internal:8080/mcp" } },
        },
      },
      CONTRACTS,
      { baseDir: base, dataDir: "/d" },
    );
    expect(resolvedOf(byUrl).plugins[0]!.servers.store!.url).toBe("http://store.internal:8080/mcp");
  });

  test("an operator server entry names a server key, with an http(s) URL", () => {
    const base = tmp();
    writeConversations(base);
    const result = resolvePlugins(
      {
        conversations: {
          source: "./conversations",
          system: true,
          servers: {
            store: { url: "ftp://nope" },
            nothing: { url: "https://x.example" },
          },
        },
      },
      CONTRACTS,
      { baseDir: base, dataDir: "/d" },
    );
    expect(errorsOf(result)).toEqual([
      "conversations (servers.store.url): must be an absolute http or https URL",
      'conversations (servers.nothing.url): "nothing" is not a server of the plugin',
    ]);
  });

  test("a missing source, an unknown builtin, and a name that is not the key are refused", () => {
    const base = tmp();
    writeConversations(base, "renamed", "something-else");
    const result = resolvePlugins(
      {
        missing: { source: "./missing" },
        "no-such-builtin": { source: "builtin" },
        conversations: { source: "./renamed", system: true },
      },
      CONTRACTS,
      { baseDir: base, dataDir: "/d", builtinDir: join(base, "builtin") },
    );
    expect(errorsOf(result)).toEqual([
      `missing: ${join(base, "missing")} holds no plugin.json`,
      'no-such-builtin: no builtin plugin is named "no-such-builtin"',
      'conversations (plugin.json name): the manifest\'s name "something-else" is not the plugin\'s key "conversations"',
    ]);
  });

  test("a builtin resolves under the builtin directory", () => {
    const base = tmp();
    writeConversations(join(base, "builtin"));
    const result = resolvePlugins(
      { conversations: { source: "builtin", system: true } },
      CONTRACTS,
      {
        baseDir: "/",
        dataDir: "/d",
        builtinDir: join(base, "builtin"),
      },
    );
    expect(result.ok).toBe(true);
  });

  test("manifest problems are reported with the plugin, file and field", () => {
    const base = tmp();
    writePlugin(base, "bad", { name: "bad", extensions: { "ai.nimblebrain": { servers: [] } } });
    const result = resolvePlugins({ bad: { source: "./bad" } }, CONTRACTS, {
      baseDir: base,
      dataDir: "/d",
    });
    expect(errorsOf(result)).toEqual([
      'bad (plugin.json extensions["ai.nimblebrain"].servers): must be object',
    ]);
  });

  test("two plugins implementing the singleton conversations contract refuse together", () => {
    const base = tmp();
    writeConversations(base, "one", "one");
    writeConversations(base, "two", "two");
    const result = resolvePlugins(
      { one: { source: "./one", system: true }, two: { source: "./two", system: true } },
      CONTRACTS,
      { baseDir: base, dataDir: "/d" },
    );
    const errors = errorsOf(result);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatch(/^one \(ai\.nimblebrain\.conversations\): .*singleton/);
  });

  test("an implementation below the version this runtime consumes is refused", () => {
    const base = tmp();
    writePlugin(
      base,
      "old",
      {
        name: "old",
        extensions: {
          "ai.nimblebrain": {
            implements: [{ contract: CONVERSATIONS, version: "0.9", server: "app" }],
          },
        },
      },
      { app: { type: "streamable-http", url: "https://c.example/mcp" } },
    );
    const result = resolvePlugins({ old: { source: "./old" } }, CONTRACTS, {
      baseDir: base,
      dataDir: "/d",
    });
    expect(errorsOf(result)).toEqual([
      "old (ai.nimblebrain.conversations): version 0.9 does not meet 1.0, the version this runtime consumes (same major, minor at least)",
    ]);
  });
});

describe("server names are the plugin's own", () => {
  test("a server named __proto__ survives resolution and binds its contract", () => {
    const base = tmp();
    writePlugin(base, "conversations", {
      name: "conversations",
      extensions: {
        "ai.nimblebrain": {
          implements: [{ contract: CONVERSATIONS, version: "1.0", server: "__proto__" }],
        },
      },
    });
    // Written as text: an object literal's `__proto__` key sets its prototype instead.
    writeFileSync(
      join(base, "conversations", "mcp.json"),
      `{"$schema":"${MCP_SCHEMA}","mcpServers":{"__proto__":{"type":"stdio","command":"./bin/store"}}}`,
    );
    const resolved = resolvedOf(
      resolvePlugins({ conversations: { source: "./conversations", system: true } }, CONTRACTS, {
        baseDir: base,
        dataDir: "/d",
      }),
    );
    const [plugin] = resolved.plugins;
    expect(Object.keys(plugin!.servers)).toEqual(["__proto__"]);
    expect(Object.hasOwn(plugin!.servers, "__proto__")).toBe(true);
    expect(resolved.bindings[0]?.server).toBe("__proto__");
  });

  test("an operator override naming an inherited name is refused", () => {
    const base = tmp();
    writeConversations(base);
    const result = resolvePlugins(
      {
        conversations: {
          source: "./conversations",
          system: true,
          servers: { constructor: { url: "https://example.test/mcp" } },
        },
      },
      CONTRACTS,
      { baseDir: base, dataDir: "/d" },
    );
    expect(errorsOf(result)).toContain(
      'conversations (servers.constructor.url): "constructor" is not a server of the plugin',
    );
  });
});

describe("checkConfiguredPlugins", () => {
  test("with every plugin turned off it reads nothing, not even the contracts", () => {
    const contracts = new Proxy(new Map(), {
      get() {
        throw new Error("contracts read");
      },
    }) as ContractRegistry;
    expect(
      checkConfiguredPlugins(
        { conversations: false, tasks: false, files: false, datasets: false },
        { workDir: "/w", contracts },
      ),
    ).toBeNull();
  });

  test("with no plugins block it binds the built-in conversations, tasks, files and datasets plugins, as explicit entries do", () => {
    const byDefault = checkConfiguredPlugins(undefined, { workDir: "/w" });
    const explicit = checkConfiguredPlugins(
      {
        conversations: { source: "builtin", system: true },
        tasks: { source: "builtin", system: true },
        files: { source: "builtin", system: true },
        datasets: { source: "builtin", system: true },
      },
      { workDir: "/w" },
    );
    expect(byDefault).toEqual(explicit);
    expect(byDefault?.plugins.map((p) => [p.name, p.system])).toEqual([
      ["conversations", true],
      ["tasks", true],
      ["files", true],
      ["datasets", true],
    ]);
    expect(byDefault?.bindings.map((b) => b.contract)).toEqual([
      "ai.nimblebrain.conversations",
      "ai.nimblebrain.tasks",
      "ai.nimblebrain.files",
      "ai.nimblebrain.datasets",
    ]);
  });

  test("tasks: false leaves the other default plugins alone", () => {
    const resolved = checkConfiguredPlugins({ tasks: false }, { workDir: "/w" });
    expect(resolved?.plugins.map((p) => p.name)).toEqual(["conversations", "files", "datasets"]);
  });

  test("files: false leaves the other default plugins resolved; the runtime leaves out what reads files", () => {
    const resolved = checkConfiguredPlugins({ files: false }, { workDir: "/w" });
    expect(resolved?.plugins.map((p) => p.name)).toEqual(["conversations", "tasks", "datasets"]);
    const kept = resolved && withoutUnloadable(resolved, "ai.nimblebrain.files");
    expect(kept?.plugins.map((p) => p.name)).toEqual(["conversations", "tasks"]);
    expect(kept?.bindings.map((b) => b.contract)).not.toContain("ai.nimblebrain.datasets");
    expect(resolved?.bindings.map((b) => b.contract)).not.toContain("ai.nimblebrain.files");
  });

  test("the files binding carries the contract's writing tools, from its annotations", () => {
    const resolved = checkConfiguredPlugins(undefined, { workDir: "/w" });
    const files = resolved?.bindings.find((b) => b.contract === "ai.nimblebrain.files");
    expect(files?.privateTools.sort()).toEqual(
      ["begin_upload", "complete_upload", "delete_workspace", "resolve"].sort(),
    );
    expect(files?.writeTools.sort()).toEqual(
      ["create", "create_folder", "delete", "delete_folder", "move", "tag", "update_folder"].sort(),
    );
  });

  test("transferOrigins are origins, normalised, and anything else names the field", () => {
    const resolved = checkConfiguredPlugins(
      {
        files: {
          source: "builtin",
          system: true,
          transferOrigins: ["https://Store.Example.com:443"],
        },
      },
      { workDir: "/w" },
    );
    expect(resolved?.plugins.find((p) => p.name === "files")?.transferOrigins).toEqual([
      "https://store.example.com",
    ]);
    expect(() =>
      checkConfiguredPlugins(
        {
          files: {
            source: "builtin",
            system: true,
            transferOrigins: ["https://store.example.com/bucket", "ftp://x", "nope"],
          },
        },
        { workDir: "/w" },
      ),
    ).toThrow(/transferOrigins\[0\].*\n.*transferOrigins\[1\].*\n.*transferOrigins\[2\]/);
  });

  test("an operator's entry of the default's name replaces it", () => {
    const base = tmp();
    writeConversations(base);
    const resolved = checkConfiguredPlugins(
      {
        conversations: { source: "./conversations", system: true },
        tasks: false,
        files: false,
        datasets: false,
      },
      { workDir: "/w", configPath: join(base, "nimblebrain.json") },
    );
    expect(resolved?.plugins.map((p) => p.root)).toEqual([join(base, "conversations")]);
  });

  test("resolves relative to the config file, and throws naming every error", () => {
    const base = tmp();
    writeConversations(base);
    const resolved = checkConfiguredPlugins(
      {
        conversations: { source: "./conversations", system: true },
        tasks: false,
        files: false,
        datasets: false,
      },
      { workDir: "/w", configPath: join(base, "nimblebrain.json") },
    );
    if (!resolved) throw new Error("expected a resolved set");
    expect(resolved.plugins.map((p) => p.name)).toEqual(["conversations"]);
    expect(resolved.plugins[0]!.servers.store!.spec).toMatchObject({
      args: ["--data", "/w/plugin-data/conversations"],
    });

    expect(() =>
      checkConfiguredPlugins(
        {
          conversations: { source: "./conversations" },
          tasks: false,
          files: false,
          gone: { source: "./gone" },
        },
        { workDir: "/w", configPath: join(base, "nimblebrain.json") },
      ),
    ).toThrow(/cannot run:\n {2}- conversations \(servers\.store\).*\n {2}- gone: /);
  });
});
