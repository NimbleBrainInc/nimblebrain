// Lists and quotes in rendered markdown keep their markers, indents and bar.
// Tailwind's preflight removes the browser's markers and indents, and most of
// Streamdown's classes for all three have no rule in our build, so `index.css` styles the elements by the
// `data-streamdown` names Streamdown gives them. A Streamdown release that
// renames one, or a rule that goes, fails here.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { Streamdown } from "streamdown";

const css = readFileSync(join(import.meta.dir, "../src/index.css"), "utf8");

/** The hand-written rules whose every selector is one `data-streamdown` element. */
const rules = (
  css.match(
    /^\[data-streamdown="[a-z-]+"\][.a-z-]*(?:,\s*\[data-streamdown="[a-z-]+"\])*\s*\{[^}]*\}/gm,
  ) ?? []
).join("\n");

const PREFLIGHT = "ol, ul { list-style: none; padding: 0; } blockquote { border: 0 solid; }";

const markdown = `1. First step
2. Second step
   - A point under it

- [ ] A task
- A plain point

> A quote`;

let style: HTMLStyleElement;

beforeEach(() => {
  style = document.createElement("style");
  style.textContent = `${PREFLIGHT}\n${rules}`;
  document.head.append(style);
});

afterEach(() => {
  cleanup();
  style.remove();
});

/** The element's indent as a number, in the unit the rule gives; NaN with no rule. */
function indentOf(style: CSSStyleDeclaration): number {
  return Number.parseFloat(style.getPropertyValue("padding-inline-start"));
}

function styleOf(selector: string): CSSStyleDeclaration {
  const { container } = render(<Streamdown mode="static">{markdown}</Streamdown>);
  const element = container.querySelector(selector);
  if (!element) throw new Error(`no ${selector} in the rendered markdown`);
  return getComputedStyle(element);
}

describe("lists and quotes in rendered markdown", () => {
  it("numbers an ordered list, outside the text", () => {
    const list = styleOf("ol");
    expect(list.listStyleType).toBe("decimal");
    expect(list.listStylePosition).toBe("outside");
    expect(indentOf(list)).toBeGreaterThan(0);
  });

  it("marks and indents a list inside a list", () => {
    const list = styleOf("ol ul");
    expect(list.listStyleType).toBe("disc");
    expect(list.listStylePosition).toBe("outside");
    expect(indentOf(list)).toBeGreaterThan(0);
  });

  it("gives a task its checkbox and no bullet", () => {
    expect(styleOf('li:has(> input[type="checkbox"])').listStyleType).toBe("none");
    expect(styleOf('li:has(> input[type="checkbox"]) + li').listStyleType).toBe("disc");
  });

  it("draws a bar beside a quote", () => {
    const quote = styleOf("blockquote");
    expect(quote.getPropertyValue("border-inline-start")).toMatch(/^[1-9]\d*px solid /);
    expect(indentOf(quote)).toBeGreaterThan(0);
  });
});
