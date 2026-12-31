/**
 * The host→iframe font channel.
 *
 * An app iframe inherits no `@font-face` from the shell, so injecting a
 * `--font-*` token names a typeface the app cannot render. These tests pin the
 * two halves that make it actually render, and the two ways it silently
 * wouldn't:
 *
 *  1. Every family the iframe token set NAMES must have a face shipped for it.
 *     A palette rename that orphans a face is invisible at runtime — the text
 *     just falls back to `system-ui` and looks fine.
 *  2. The frame's CSP must permit the origin the faces are served from.
 *     `'self'` does NOT cover it: the frame is `srcdoc` without
 *     `allow-same-origin`, so it runs in an opaque origin where `'self'`
 *     matches nothing.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  FONT_SPECS,
  fontOrigin,
  getHostFontFaceCss,
  registerBrandFonts,
  registerHostFontUrls,
} from "../../../web/src/bridge/fonts.ts";
import {
  buildHostContext,
  buildHostExtensions,
  buildHostStyles,
} from "../../../web/src/bridge/host-extensions.ts";
import { buildCSP } from "../../../web/src/bridge/iframe.ts";
import { paletteToExtAppsTokens } from "../../../web/src/theme/projections.ts";

/** A real host serves the shell over http(s), so the default fixture supplies a
 *  usable origin. Faces are addressed absolutely against it, and a face with no
 *  usable address is not shipped at all — so a suite that left `window` absent
 *  would be asserting the no-fonts path while reading as the happy one. Tests
 *  that mean to exercise a bad or missing origin override this explicitly. */
const HOST_ORIGIN = "https://app.example.com";
let priorWindow: unknown;

/** The browser entry supplies these at runtime; fixtures stand in here so the
 *  mapping is exercised without `web/` dependencies. */
function registerFixtures(): void {
  registerHostFontUrls(
    Object.fromEntries(FONT_SPECS.map((s) => [s.family, `/assets/${s.family}.woff2`])),
  );
  priorWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { location: { origin: HOST_ORIGIN } };
}

/** Hand back both globals this suite borrows. `fontUrls` is module state, so a
 *  registration made here would otherwise persist into every later test file in
 *  the same bun process — nothing asserts the exact host-context styles today,
 *  so it fails silently rather than loudly. And other suites in this run install
 *  a DOM, so hand `window` back rather than deleting it. */
function restoreGlobals(): void {
  registerHostFontUrls({});
  if (priorWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = priorWindow;
  }
}

beforeEach(registerFixtures);
afterEach(restoreGlobals);

const GENERIC =
  /^(system-ui|ui-sans-serif|ui-monospace|ui-serif|sans-serif|serif|monospace|cursive|fantasy)$/;

/**
 * Families named by ANY font token the host injects into an iframe.
 *
 * Derived from the emitted token map rather than a hardcoded key list: naming
 * the keys would reopen the same silent-orphan gap one level up, since adding a
 * fourth font token to `projections.ts` would simply not be guarded. A value is
 * a font stack if it names a generic family or quotes a family name.
 */
function familiesNamedByTokens(): string[] {
  const named = new Set<string>();
  for (const value of Object.values(paletteToExtAppsTokens("light"))) {
    const parts = value.split(",").map((p) => p.trim());
    const looksLikeFontStack = parts.some((p) => GENERIC.test(p)) || /^['"]/.test(parts[0] ?? "");
    if (!looksLikeFontStack) continue;
    // First entry is the intended face; the rest is the web-safe tail.
    const first = (parts[0] ?? "").replace(/^['"]|['"]$/g, "");
    // A bare generic is a fallback, not a face we must ship.
    if (first && !GENERIC.test(first)) named.add(first);
  }
  return [...named];
}

describe("host font faces cover what the tokens name", () => {
  test("every family named by an iframe font token has a face shipped", () => {
    // The silent-failure guard. Rename a family in `palette.ts` without
    // updating `fonts.ts` and nothing throws — the iframe just renders in
    // `system-ui` and looks plausible. This is what catches that.
    const shipped = new Set<string>(FONT_SPECS.map((f) => f.family));
    for (const family of familiesNamedByTokens()) {
      expect(shipped.has(family), `no font spec for token family "${family}"`).toBe(true);
    }
  });

  test("each rule is a parseable @font-face the app can inject", () => {
    // The app injects this string verbatim into a `<style>` element. A browser
    // discards a rule it cannot parse and reports nothing — so a malformed rule
    // fails open and silently, exactly like the orphan case above.
    const rules = getHostFontFaceCss().split("\n");
    expect(rules.length).toBe(FONT_SPECS.length);
    for (const rule of rules) {
      expect(rule).toStartWith("@font-face {");
      expect(rule).toEndWith("}");
      expect(rule).toMatch(/font-family: '[^']+';/);
      expect(rule).toMatch(/src: url\('[^']+'\) format\('woff2'\);/);
      expect(rule).toContain("font-display: swap;");
    }
  });

  test("faces are variable and cover the type scale's weight range", () => {
    // One variable file per family serves every weight, so the type scale
    // can't outrun what's loaded.
    for (const face of FONT_SPECS) {
      expect(face.weight).toMatch(/^\d+ \d+$/);
      const [lo, hi] = face.weight.split(" ").map(Number);
      expect(lo).toBeLessThanOrEqual(400);
      expect(hi).toBeGreaterThanOrEqual(700);
    }
  });
});

describe("faces reach the app through the host context", () => {
  test("published as the spec's styles.css.fonts", () => {
    const styles = buildHostStyles({}) as { css?: { fonts?: string } };
    expect(styles.css?.fonts).toContain("@font-face");
  });

  test("published on host-context-changed too", () => {
    // The app loads the CSS once, at the handshake, so this carries nothing new
    // — but one `styles` builder serves both payloads, and a second shape here
    // would be the copy that drifts.
    const ctx = buildHostContext("dark", null);
    const styles = ctx.styles as { css?: { fonts?: string } };
    expect(styles.css?.fonts).toContain("@font-face");
  });

  test("the rules ride styles.css, never styles.variables", () => {
    // `styles.variables` is a strict enum of CSS var names: a spec client
    // rejects the whole host context over one key outside it. `styles.css.fonts`
    // is the spec's own slot for this, which is why there is no extension key
    // here any more.
    const ctx = buildHostContext("light", null);
    const styles = ctx.styles as { variables: Record<string, string> };
    expect(Object.keys(styles.variables).some((k) => k.includes("font-face"))).toBe(false);
    expect(Object.keys(buildHostExtensions(null))).not.toContain("styles");
  });
});

describe("CSP permits the origin the faces are served from", () => {
  test("font-src names the host origin, not just 'self'", () => {
    // `'self'` matches NOTHING in an opaque-origin srcdoc frame, so a policy of
    // `font-src 'self' data:` would block every face while looking permissive.
    // Naming the origin is the whole point of the directive change, so assert the
    // exact directive rather than reading the ambient origin and comparing it to
    // itself — a self-comparison degrades to a no-op wherever the origin is
    // empty, and the directive could then be deleted with every suite green.
    const fontSrc = buildCSP()
      .split("; ")
      .find((d) => d.startsWith("font-src"));
    expect(fontSrc).toBe(`font-src 'self' data: ${HOST_ORIGIN}`);
  });

  test("the served URLs are absolute, so an opaque origin can resolve them", () => {
    // A relative `/assets/…` URL resolves against the FRAME's origin, which is
    // opaque — so it 404s. Absolute is required, not stylistic.
    const urls = [...getHostFontFaceCss().matchAll(/url\('([^']+)'\)/g)].map((m) => m[1]);
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      expect(url).toStartWith(`${HOST_ORIGIN}/`);
    }
    expect(fontOrigin()).toBe(HOST_ORIGIN);
  });

  test("no window (SSR / prerender) degrades without throwing", () => {
    // The bridge modules get imported in non-browser contexts; building
    // descriptors must not be the thing that breaks that. Remove the global
    // explicitly — the fixture installs one, and other suites in this run
    // install a DOM, so asserting on ambient absence would be order-dependent.
    delete (globalThis as { window?: unknown }).window;
    expect(() => getHostFontFaceCss()).not.toThrow();
    expect(fontOrigin()).toBe("");
    expect(getHostFontFaceCss()).toBe("");
  });

  test("declared resourceDomains still append", () => {
    const csp = buildCSP({ resourceDomains: ["https://cdn.example.com"] });
    const fontSrc = csp.split("; ").find((d) => d.startsWith("font-src"));
    expect(fontSrc).toContain("https://cdn.example.com");
    // Sources are space-delimited, so a gap where an unusable origin would have
    // gone parses fine — but it reads as a missing source to anyone auditing the
    // header. The directive is assembled from present parts only.
    expect(fontSrc).not.toContain("  ");
  });

  test("no directive injection via the added origin", () => {
    // The origin is derived from `window.location`, never from connector input,
    // but assert the shape anyway: exactly the directives we expect.
    const csp = buildCSP();
    const names = csp.split("; ").map((d) => d.split(" ")[0]);
    expect(names).toEqual([
      "default-src",
      "script-src",
      "style-src",
      "img-src",
      "font-src",
      "connect-src",
      "frame-src",
      "object-src",
      "base-uri",
      "form-action",
    ]);
  });
});

describe("building the font CSS can never break the host", () => {
  // `buildHostStyles` runs during a placement render (SlotRenderer), so a throw
  // in here unmounts the app. An earlier draft called `new URL(path, origin)`
  // unguarded and took down five SlotRenderer tests when the test DOM reported
  // an origin that isn't a URL. Typography must fail soft: no fonts rather than
  // no app.
  const BAD_ORIGINS = ["null", "", "about:blank", "not a url"];

  for (const origin of BAD_ORIGINS) {
    test(`origin ${JSON.stringify(origin)} degrades instead of throwing`, () => {
      (globalThis as { window?: unknown }).window = { location: { origin } };
      expect(() => getHostFontFaceCss()).not.toThrow();
      expect(() => buildHostStyles({})).not.toThrow();
      expect(() => buildCSP()).not.toThrow();
      // An unusable origin must not be smuggled into the policy, and must not
      // leave a hole where it would have gone.
      expect(fontOrigin()).toBe("");
      expect(buildCSP().split("; ")).toContain("font-src 'self' data:");
      // URLs ARE registered here (see the fixture) — the origin is what's
      // unusable. Every rule would carry an address nothing can fetch, so ship
      // none and omit `css`, rather than rules that are doomed to fail.
      expect(getHostFontFaceCss()).toBe("");
      expect("css" in buildHostStyles({})).toBe(false);
    });
  }

  test("a window with no location at all is survivable", () => {
    (globalThis as { window?: unknown }).window = {};
    expect(() => getHostFontFaceCss()).not.toThrow();
    expect(fontOrigin()).toBe("");
    expect(getHostFontFaceCss()).toBe("");
  });
});

describe("unregistered URLs mean no fonts, not a broken host", () => {
  test("backend and root-unit importers get no faces, and `css` is omitted", () => {
    // `bridge/fonts.ts` is reachable from the shared bridge protocol, which the
    // root unit suite exercises without `web/` deps. It must therefore never
    // import the font packages — the browser entry injects the URLs. Absent
    // that call, no faces, which is the supported "host sends no fonts" state.
    //
    // Omitted, NOT sent as `""`: an app injects whatever string it is handed,
    // and an empty `<style>` element is a thing to look at later and wonder
    // about.
    registerHostFontUrls({});
    expect(getHostFontFaceCss()).toBe("");
    expect("css" in buildHostStyles({})).toBe(false);
    const styles = buildHostContext("dark", null).styles as Record<string, unknown>;
    expect("css" in styles).toBe(false);
  });

  test("a partial registration degrades to fewer faces, not a malformed one", () => {
    registerHostFontUrls({});
    registerHostFontUrls({ [FONT_SPECS[0].family]: "/assets/one.woff2" });
    const rules = getHostFontFaceCss().split("\n");
    expect(rules).toHaveLength(1);
    expect(rules[0]).toContain(`font-family: '${FONT_SPECS[0].family}';`);
  });
});

describe("a brand's faces ride the same channel", () => {
  const BRAND_FACE = {
    family: "Instrument Sans",
    url: "https://static.example.com/brands/acme/fonts/instrument-sans.woff2",
    weight: "400 700",
  };

  afterEach(() => registerBrandFonts([]));

  test("font-src carries each brand font's origin", () => {
    registerBrandFonts([BRAND_FACE]);
    const fontSrc = buildCSP()
      .split("; ")
      .find((d) => d.startsWith("font-src"));
    expect(fontSrc).toBe(`font-src 'self' data: ${HOST_ORIGIN} https://static.example.com`);
  });

  test("the host font CSS declares the brand face after the host's own", () => {
    registerBrandFonts([BRAND_FACE]);
    const rules = getHostFontFaceCss().split("\n");
    expect(rules).toHaveLength(FONT_SPECS.length + 1);
    expect(rules.at(-1)).toBe(
      `@font-face { font-family: 'Instrument Sans'; src: url('${BRAND_FACE.url}') format('woff2'); font-weight: 400 700; font-style: normal; font-display: swap; }`,
    );
  });

  test("a face with no weight omits the descriptor", () => {
    registerBrandFonts([{ family: "Plain", url: "https://fonts.example.com/plain.woff2" }]);
    expect(getHostFontFaceCss().split("\n").at(-1)).not.toContain("font-weight");
  });

  test("a face whose URL is not absolute http(s) is dropped", () => {
    registerBrandFonts([{ family: "Bad", url: "/relative.woff2" }]);
    expect(getHostFontFaceCss()).not.toContain("Bad");
    expect(buildCSP()).not.toContain("relative");
  });

  test("clearing the brand removes its faces and origins", () => {
    registerBrandFonts([BRAND_FACE]);
    registerBrandFonts([]);
    expect(getHostFontFaceCss()).not.toContain("Instrument Sans");
    expect(buildCSP()).not.toContain("static.example.com");
  });
});
