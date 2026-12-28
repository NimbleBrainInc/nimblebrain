/**
 * `runToolFilter`: an unattended run reaches a tool only when it matches a glob in its work's
 * `allowedTools` and one in its owner's run consent, so the work narrows the consent and never
 * widens it.
 */

import { describe, expect, test } from "bun:test";
import { runToolFilter, toolNameMatchesPattern } from "../../../src/tools/tool-pattern.ts";

const TOOLS = [
  "files__read",
  "files__write",
  "gmail__send",
  "gmail__read",
  "calendar__list",
  "my_gmail__send",
];

function reached(input: { allowedTools?: string[]; consentedTools?: string[] }): string[] {
  const allows = runToolFilter(input);
  return allows ? TOOLS.filter(allows) : TOOLS;
}

describe("runToolFilter", () => {
  test("every character but `*` matches itself, `?` included", () => {
    expect(toolNameMatchesPattern("mai__send", "mail?__*")).toBe(false);
    expect(toolNameMatchesPattern("mail?__send", "mail?__*")).toBe(true);
    expect(
      runToolFilter({ allowedTools: ["*"], consentedTools: ["mail?__*"] })?.("mai__send"),
    ).toBe(false);
  });

  test("neither list narrows nothing", () => {
    expect(runToolFilter({})).toBeUndefined();
  });

  test("a consent narrower than the work: the consent bounds the run", () => {
    expect(
      reached({ allowedTools: ["files__*", "gmail__*"], consentedTools: ["files__*"] }),
    ).toEqual(["files__read", "files__write"]);
  });

  test("a work narrower than the consent: the work bounds the run", () => {
    expect(
      reached({ allowedTools: ["gmail__send"], consentedTools: ["files__*", "gmail__*"] }),
    ).toEqual(["gmail__send"]);
  });

  test("overlapping globs on each side meet in the tools both match", () => {
    expect(reached({ allowedTools: ["gmail__*"], consentedTools: ["*__send"] })).toEqual([
      "gmail__send",
    ]);
    expect(reached({ allowedTools: ["*__read"], consentedTools: ["files__*"] })).toEqual([
      "files__read",
    ]);
  });

  test("a work that widens past its consent reaches only what was consented", () => {
    expect(reached({ allowedTools: ["*"], consentedTools: ["calendar__*"] })).toEqual([
      "calendar__list",
    ]);
  });

  test("disjoint lists reach no tool but the discovery tools", () => {
    const allows = runToolFilter({ allowedTools: ["files__*"], consentedTools: ["gmail__*"] });
    expect(TOOLS.filter((t) => allows?.(t))).toEqual([]);
    expect(allows?.("nb__search")).toBe(true);
  });

  test("one list alone bounds the run by itself", () => {
    expect(reached({ consentedTools: ["gmail__*"] })).toEqual(["gmail__send", "gmail__read"]);
    expect(reached({ allowedTools: ["my_gmail__*"] })).toEqual(["my_gmail__send"]);
  });
});
