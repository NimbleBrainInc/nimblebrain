/**
 * Builds the icon table `src/icons.json` holds: for every icon name the basic
 * catalog's `Icon` accepts, the path of the Material icon it stands for.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { basicCatalog } from "@a2ui/web_core/v1_0";

const ICONS_DIR = join(import.meta.dir, "../node_modules/@material-design-icons/svg/filled");

/** Catalog names whose Material icon goes by another name. */
const RENAMED: Record<string, string> = {
  play: "play_arrow",
  rewind: "fast_rewind",
  favoriteOff: "favorite_border",
  starOff: "star_border",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The icon names the catalog document lists, in its order. */
export function catalogIconNames(): string[] {
  const components: unknown = basicCatalog.toJson().components;
  const icon = isRecord(components) ? components.Icon : undefined;
  const properties = isRecord(icon) ? icon.properties : undefined;
  const name = isRecord(properties) ? properties.name : undefined;
  const alternatives = isRecord(name) && Array.isArray(name.oneOf) ? name.oneOf : [];
  for (const alternative of alternatives) {
    if (isRecord(alternative) && Array.isArray(alternative.enum)) {
      return alternative.enum.filter((value): value is string => typeof value === "string");
    }
  }
  throw new Error("The basic catalog's Icon lists no names.");
}

/** One icon's path data: every `<path>` of its 24x24 SVG, joined into one. */
function iconPath(name: string): string {
  const file = RENAMED[name] ?? name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
  const svg = readFileSync(join(ICONS_DIR, `${file}.svg`), "utf8");
  const body = svg.replace(/^<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "");
  const paths = [...body.matchAll(/<path d="([^"]*)"\/>/g)].map((match) => match[1]);
  if (paths.length === 0 || body.replace(/<path d="[^"]*"\/>/g, "") !== "") {
    throw new Error(`Icon "${file}" is not made of plain paths only.`);
  }
  return paths.join(" ");
}

export function buildIcons(): Record<string, string> {
  return Object.fromEntries(catalogIconNames().map((name) => [name, iconPath(name)]));
}

/** The bytes of `src/icons.json`. */
export function serializeIcons(): string {
  return `${JSON.stringify(buildIcons(), null, 2)}\n`;
}
