import type { Deps } from "./deps.ts";
import { CliError } from "./result.ts";

/**
 * The repository's refs as Git's smart HTTP protocol lists them for a clone.
 * Unlike GitHub's REST API it has no 60-requests-an-hour limit per address, so
 * a shared address (CI, an agent sandbox, an office NAT) can still find the
 * newest release; every tag is listed, not one page of them.
 */
const REFS_URL =
  "https://github.com/NimbleBrainInc/nimblebrain.git/info/refs?service=git-upload-pack";

/** A release tag: `vX.Y.Z`, optionally with a pre-release such as `-rc.1`. */
const VERSION = /^v\d+\.\d+\.\d+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

/**
 * The oldest runtime release this CLI can install: the first that publishes
 * `linux/arm64` images and reads the web port from `NIMBLEBRAIN_WEB_PORT` in
 * its Compose file. Raise it when the CLI starts to depend on something a
 * newer runtime's Compose file or API provides (ADR-0064).
 */
export const MIN_RUNTIME = "v0.73.0";

/**
 * The first runtime release on the plugin engine. It and every release after it
 * leave unread the conversations, files and scheduled tasks a release before it
 * saved, so moving an install across it is the one move `update` asks about.
 * One fixed point in the release history, not a list of releases: everything
 * after it is past it, so it never needs another entry. Its pre-releases ran
 * the engine too, so they count as past it (`onEngine`).
 */
export const FIRST_ENGINE_RUNTIME = "v0.88.0";

/**
 * What moves with the engine, and how to keep the old data. A CLI that is never
 * updated prints it for as long as it runs, so it names a section that stays put.
 */
export const ENGINE_UPGRADE_NOTES =
  "https://github.com/NimbleBrainInc/nimblebrain/blob/main/CHANGELOG.md#breaking";

/** Whether a release, or a pre-release of one, is `FIRST_ENGINE_RUNTIME` or later. */
export function onEngine(tag: string): boolean {
  return compareVersions(tag.replace(/-.*/s, ""), FIRST_ENGINE_RUNTIME) >= 0;
}

/** Whether moving an install from `from` to `to` crosses onto the engine. */
export function crossesToEngine(from: string, to: string): boolean {
  return onEngine(to) && !onEngine(from);
}

/**
 * The runtime release to install. The CLI is versioned on its own, so it does
 * not carry a runtime: `--runtime` names one, `NIMBLEBRAIN_TAG` pins one, and
 * otherwise it takes the newest plain `vX.Y.Z` release (SDK tags and
 * pre-releases do not count). Anything older than `MIN_RUNTIME` is refused
 * before a file is written.
 */
export async function runtimeTag(deps: Deps, requested?: string): Promise<string> {
  const pinned = requested ?? deps.env.NIMBLEBRAIN_TAG;
  let tag: string;
  if (pinned) {
    if (!VERSION.test(pinned)) {
      throw new CliError("USAGE", `"${pinned}" is not a runtime release tag like v1.2.3.`);
    }
    tag = pinned;
  } else {
    tag = await newestRuntime(deps);
  }
  if (compareVersions(tag, MIN_RUNTIME) < 0) {
    throw new CliError(
      "RUNTIME_UNSUPPORTED",
      `This CLI installs NimbleBrain ${MIN_RUNTIME} or newer, not ${tag}.`,
    );
  }
  return tag;
}

/** The newest plain `vX.Y.Z` runtime release on GitHub; `NETWORK` when it cannot be found. */
export async function newestRuntime(deps: Deps, timeoutMs = 10_000): Promise<string> {
  const res = await deps.getText(REFS_URL, timeoutMs);
  if (res && res.status !== 200) {
    throw new CliError(
      "NETWORK",
      `GitHub answered ${res.status} when asked for the newest NimbleBrain release. Pass --runtime vX.Y.Z to skip the lookup.`,
    );
  }
  const names = [...(res?.body ?? "").matchAll(/refs\/tags\/([^\s\0^]+)/g)].map((m) => m[1] ?? "");
  const newest = newestRelease(names);
  if (!newest) throw new CliError("NETWORK", "Could not find the newest NimbleBrain release.");
  return newest;
}

export function newestRelease(tags: string[]): string | undefined {
  const plain = tags.filter((t) => /^v\d+\.\d+\.\d+$/.test(t));
  return plain.sort(compareVersions).pop();
}

/**
 * SemVer precedence: the numbers first, then a pre-release sorts before its
 * release, and pre-release identifiers compare numerically when both are
 * numbers and as text otherwise (a number before text).
 */
export function compareVersions(a: string, b: string): number {
  const [coreA = "", preA] = a.replace(/^v/, "").split(/-(.*)/s);
  const [coreB = "", preB] = b.replace(/^v/, "").split(/-(.*)/s);
  const core = compareIdentifiers(coreA.split("."), coreB.split("."));
  if (core !== 0 || (!preA && !preB)) return core;
  if (!preA || !preB) return preA ? -1 : 1;
  return compareIdentifiers(preA.split("."), preB.split("."));
}

/** Dot-separated identifiers, left to right; when one list is a prefix of the other, the shorter is lower. */
function compareIdentifiers(a: string[], b: string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const order = compareIdentifier(a[i] ?? "", b[i] ?? "");
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

function compareIdentifier(x: string, y: string): number {
  if (x === y) return 0;
  const xn = /^\d+$/.test(x);
  const yn = /^\d+$/.test(y);
  if (xn && yn) return Number(x) - Number(y);
  if (xn !== yn) return xn ? -1 : 1;
  return x < y ? -1 : 1;
}
