/**
 * The `loads` marking as the host reads it: the strings a call's arguments hold
 * at the marked pointers, and leaving out a file-loading binding with files off.
 */

import { describe, expect, test } from "bun:test";
import type { ContractBinding } from "../../../src/plugins/contracts.ts";
import type { ResolvedPlugin, ResolvedPlugins } from "../../../src/plugins/index.ts";
import { loadedUris, withoutUnloadable } from "../../../src/plugins/loads.ts";

describe("loadedUris", () => {
  test("reads a plain pointer", () => {
    expect(loadedUris({ file: "files://fl_a", sheet: "S" }, ["/file"])).toEqual(["files://fl_a"]);
  });

  test("a * segment matches every element of an array", () => {
    const args = {
      tables: [
        { name: "a", file: "files://fl_a" },
        { name: "b", file: "files://fl_b" },
      ],
    };
    expect(loadedUris(args, ["/tables/*/file"])).toEqual(["files://fl_a", "files://fl_b"]);
  });

  test("answers each string once, across pointers, in the order found", () => {
    const args = {
      file: "files://fl_b",
      tables: [{ file: "files://fl_a" }, { file: "files://fl_b" }, { file: "files://fl_a" }],
    };
    expect(loadedUris(args, ["/file", "/tables/*/file"])).toEqual(["files://fl_b", "files://fl_a"]);
  });

  test("leaves out anything that is not a string, for the implementation to refuse", () => {
    expect(loadedUris({ file: 7 }, ["/file"])).toEqual([]);
    expect(loadedUris({ file: { uri: "files://fl_a" } }, ["/file"])).toEqual([]);
    expect(loadedUris({}, ["/file"])).toEqual([]);
    expect(loadedUris(null, ["/file"])).toEqual([]);
    expect(loadedUris({ tables: "files://fl_a" }, ["/tables/*/file"])).toEqual([]);
    expect(loadedUris({ tables: [null, 3, { file: null }] }, ["/tables/*/file"])).toEqual([]);
  });

  test("never reads an inherited property, and * matches only an array", () => {
    expect(loadedUris({}, ["/toString"])).toEqual([]);
    expect(loadedUris({ tables: { a: { file: "files://fl_a" } } }, ["/tables/*/file"])).toEqual([]);
  });

  test("unescapes ~1 and ~0", () => {
    expect(loadedUris({ "a/b": { "c~d": "files://fl_a" } }, ["/a~1b/c~0d"])).toEqual([
      "files://fl_a",
    ]);
  });
});

function binding(contract: string, plugin: string, loads: Record<string, string[]>) {
  return { contract, plugin, loads } as ContractBinding;
}
const plugin = (name: string) => ({ name }) as ResolvedPlugin;
const FILES = "ai.example.files";

describe("withoutUnloadable", () => {
  test("keeps everything while something implements the files contract", () => {
    const resolved: ResolvedPlugins = {
      plugins: [plugin("files"), plugin("sheets")],
      bindings: [
        binding(FILES, "files", {}),
        binding("ai.example.sheets", "sheets", { q: ["/f"] }),
      ],
      notes: [],
    };
    expect(withoutUnloadable(resolved, FILES)).toBe(resolved);
  });

  test("with files off, leaves out a binding that loads files, and a plugin with no other", () => {
    const resolved: ResolvedPlugins = {
      plugins: [plugin("chat"), plugin("sheets"), plugin("both")],
      bindings: [
        binding("ai.example.chat", "chat", {}),
        binding("ai.example.sheets", "sheets", { q: ["/f"] }),
        binding("ai.example.charts", "both", { draw: ["/f"] }),
        binding("ai.example.notes", "both", {}),
      ],
      notes: ["a note"],
    };
    const kept = withoutUnloadable(resolved, FILES);
    expect(kept.bindings.map((b) => b.contract)).toEqual(["ai.example.chat", "ai.example.notes"]);
    expect(kept.plugins.map((p) => p.name)).toEqual(["chat", "both"]);
    expect(kept.notes).toEqual(["a note"]);
  });

  test("with files off and nothing that loads, changes nothing", () => {
    const resolved: ResolvedPlugins = {
      plugins: [plugin("chat")],
      bindings: [binding("ai.example.chat", "chat", {})],
      notes: [],
    };
    expect(withoutUnloadable(resolved, FILES)).toBe(resolved);
  });
});
