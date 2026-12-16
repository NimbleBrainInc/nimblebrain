/**
 * `.env` loading for the dev launchers, and the origins a launch derives from its own ports.
 *
 * A launch reads one `.env`: its own checkout's (`<worktree>/.env`), never another
 * checkout's. A key reaches a launch from the shell, and the team's keys come from 1Password
 * at launch (`op run --env-file=.env.op -- bun run dev:worktree`), so no plaintext key file
 * is shared between checkouts or outlives the key it holds. A contributor without 1Password
 * copies `.env.example` to `.env` in the checkout they run.
 *
 * Merge semantics: the shell wins. Only keys not already in `process.env` are set, so a key
 * `op run` or the shell supplies is never replaced by the file.
 *
 * Silent when there is no `.env`.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface EnvFileLoadResult {
  /** Absolute path of the `.env` we loaded, or null if none found. */
  path: string | null;
  /** Variables we set on `process.env`. Excludes pre-existing keys (shell wins). */
  applied: string[];
  /** Variables we skipped because the shell already exported them. */
  skipped: string[];
}

/** The `.env` a launch from `worktreeRoot` reads, or null when it has none. */
export function findDotenvFile(worktreeRoot: string): string | null {
  const local = join(worktreeRoot, ".env");
  return existsSync(local) ? local : null;
}

/** True when the value is wrapped in matching single or double quotes. */
function isQuotedValue(value: string): boolean {
  return (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  );
}

/** Unwrap quotes, else strip a trailing ` # comment` from an unquoted value. */
function parseDotenvValue(value: string): string {
  if (isQuotedValue(value)) return value.slice(1, -1);
  // Strip trailing ` # comment` from unquoted values to match Bun. The
  // boundary is `whitespace + #` so we don't truncate values that
  // legitimately contain `#` mid-token (e.g. a base64 chunk with no
  // surrounding whitespace).
  const inlineComment = value.search(/\s+#/);
  if (inlineComment !== -1) return value.slice(0, inlineComment).trimEnd();
  return value;
}

/** Strip a leading `export ` from the key, or null when it holds whitespace. */
function parseDotenvKey(rawKey: string): string | null {
  // Strip a leading `export ` so source-able `.env` files work; matches
  // Bun's loader. A key that still contains whitespace afterward is
  // malformed (e.g. accidental `FOO BAR=baz`) — reject it rather than
  // store a never-fetchable variable.
  const key = rawKey.trim().replace(/^export\s+/, "");
  if (/\s/.test(key)) return null;
  return key;
}

/** Parse one `.env` line into a `[key, value]` pair, or null to skip it. */
function parseDotenvLine(rawLine: string): [string, string] | null {
  const line = rawLine.trim();
  if (!line || line.startsWith("#")) return null;
  const eq = line.indexOf("=");
  if (eq <= 0) return null; // no `=` or starts with `=` — skip
  const key = parseDotenvKey(line.slice(0, eq));
  if (key === null) return null;
  return [key, parseDotenvValue(line.slice(eq + 1).trim())];
}

/**
 * Parse `.env` content into a key → value map. Designed to match
 * Bun's built-in `.env` loader behavior where it matters for
 * operators — diverging from Bun was the bug class the PR review
 * round flagged. Specifically:
 *
 *  - `KEY=VALUE`, blank lines and `#` lines skipped.
 *  - A leading `export ` on the key is stripped (so an operator can
 *    keep a `.env` that's also `source`-able from a shell). Without
 *    this, `export FOO=bar` parses with key `"export FOO"` and the
 *    intended var is silently never set.
 *  - For UNQUOTED values, a trailing ` # comment` is stripped. For
 *    QUOTED values (single or double), the value is preserved
 *    verbatim — operators with `#` inside a URL fragment, an
 *    anchor, or a password must wrap the value in quotes (matches
 *    Bun + standard `.env` tooling).
 *  - Single or double wrapping quotes on the value are stripped.
 *  - No `${VAR}` interpolation. Keep this dumb; if an operator wants
 *    interpolation they're already using `direnv`.
 *
 * Exported standalone so the unit test can exercise it without an
 * fs round-trip.
 */
export function parseDotenv(content: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rawLine of content.split("\n")) {
    const parsed = parseDotenvLine(rawLine);
    if (parsed) out.set(parsed[0], parsed[1]);
  }
  return out;
}

/**
 * Load `.env` (if any) into `process.env`. Shell-exported keys win
 * over file values. Returns a structured result so the caller can
 * log which file was used and what was applied (or just discard it).
 */
export function loadDotenvIntoProcess(worktreeRoot: string): EnvFileLoadResult {
  const path = findDotenvFile(worktreeRoot);
  if (!path) return { path: null, applied: [], skipped: [] };
  const content = readFileSync(path, "utf-8");
  const parsed = parseDotenv(content);
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const [k, v] of parsed) {
    if (process.env[k] !== undefined) {
      skipped.push(k);
      continue;
    }
    process.env[k] = v;
    applied.push(k);
  }
  return { path, applied, skipped };
}

/** The ports one dev launch serves on. `web` is null under `--no-web`. */
export interface DevPorts {
  api: number | string;
  web: number | string | null;
}

/**
 * The origin-shaped variables a dev launch derives from its own ports, keyed
 * by name. The launcher owns its ports, so it owns every origin built from
 * them: a value carried in from a `.env` written for other ports would send an
 * OAuth callback, or the post-login landing, to a different dev server.
 *
 *  - `NB_PUBLIC_ORIGIN`: the web origin. Vite proxies `/v1` to the API, so
 *    vendor callbacks reach the API through it, on the origin the browser is
 *    signed in on. The API origin under `--no-web`.
 *  - `ALLOWED_ORIGINS`: that same origin, the browser's.
 *  - `NB_WEB_URL`: the web origin (`webOrigin()`); unset under `--no-web`.
 *
 * `NB_API_URL` and `NB_HOST_URL` are not here because the runtime reads
 * neither (`check:public-origin` keeps `NB_API_URL` out).
 */
export function devOrigins(ports: DevPorts): Record<string, string> {
  const api = `http://localhost:${ports.api}`;
  if (ports.web === null) return { NB_PUBLIC_ORIGIN: api, ALLOWED_ORIGINS: api };
  const web = `http://localhost:${ports.web}`;
  return { NB_PUBLIC_ORIGIN: web, ALLOWED_ORIGINS: web, NB_WEB_URL: web };
}

/**
 * The origin values to set for a dev launch: each of {@link devOrigins} unless
 * the developer set it in the shell. A key counts as shell-set when it is
 * non-empty in `env` and not in `fileKeys` (the `applied` list of
 * {@link loadDotenvIntoProcess}), so a value the `.env` supplied is replaced
 * and an exported one is kept.
 */
export function resolveDevOrigins(
  env: Readonly<Record<string, string | undefined>>,
  fileKeys: readonly string[],
  ports: DevPorts,
): Record<string, string> {
  const fromFile = new Set(fileKeys);
  const out: Record<string, string> = {};
  for (const [key, derived] of Object.entries(devOrigins(ports))) {
    const current = env[key];
    out[key] = current && !fromFile.has(key) ? current : derived;
  }
  return out;
}
