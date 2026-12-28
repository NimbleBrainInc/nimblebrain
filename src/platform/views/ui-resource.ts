import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const FALLBACK_HTML =
  "<html><body><p>View renderer not built. Run: bun run build:platform-apps</p></body></html>";

const UI_PATH = resolve(import.meta.dirname, "./ui/dist/index.html");

/**
 * Read the view renderer's built document. The in-process app awaits this on
 * every `resources/read`, so a rebuild (`bun run build:platform-apps`) is
 * served on the next read without restarting the platform.
 */
export async function loadViewsUi(): Promise<string> {
  if (existsSync(UI_PATH)) return readFileSync(UI_PATH, "utf-8");
  return FALLBACK_HTML;
}
