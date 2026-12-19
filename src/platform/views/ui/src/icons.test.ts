import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { catalogIconNames, serializeIcons } from "../scripts/icon-paths.ts";
import { iconPathFor } from "./Icon.tsx";

describe("the icon table", () => {
  test("the committed file is what the icons package and the catalog generate", () => {
    if (readFileSync(join(import.meta.dir, "icons.json"), "utf8") !== serializeIcons()) {
      throw new Error("src/icons.json is stale. Run `bun run gen:icons` and commit the result.");
    }
  });

  test("every icon the basic catalog names has a path", () => {
    const names = catalogIconNames();
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(iconPathFor(name) ?? "").toMatch(/^[Mm]/);
  });

  test("a name outside the catalog has none, and a layout's own path is used as given", () => {
    expect(iconPathFor("constructor")).toBeUndefined();
    expect(iconPathFor("notAnIcon")).toBeUndefined();
    expect(iconPathFor({ svgPath: "M1 1h2" })).toBe("M1 1h2");
  });
});
