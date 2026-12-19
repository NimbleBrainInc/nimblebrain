import { JSDOM } from "jsdom";

/**
 * Test support: one jsdom window's globals, installed on `globalThis`.
 *
 * The reference catalog's components are custom elements that register
 * themselves when their module loads, so a test calls `installDom()` before it
 * imports anything that draws, and imports those modules dynamically.
 *
 * jsdom fetches no subresource, so a test cannot count requests. What it
 * counts instead is every way the renderer could start one: the transport
 * globals below are replaced with recorders (`network.calls`), and
 * `remoteReferences` lists the URLs the drawn document would make a browser
 * load.
 */

const WINDOW_GLOBALS = [
  "document",
  "Document",
  "navigator",
  "customElements",
  "Node",
  "Element",
  "HTMLElement",
  "SVGElement",
  "DocumentFragment",
  "ShadowRoot",
  "Event",
  "CustomEvent",
  "EventTarget",
  "MutationObserver",
  "CSSStyleSheet",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
];

/** Globals that open a connection. Each is replaced with a recorder that refuses. */
const TRANSPORTS = ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "Image"];

export interface TestDom {
  window: JSDOM["window"];
  /** Every attempt to use a transport global since install: its name and first argument. */
  network: { calls: string[] };
}

function define(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

export function installDom(): TestDom {
  const { window } = new JSDOM('<!DOCTYPE html><body><div id="root"></div></body>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  define("window", window);
  for (const name of WINDOW_GLOBALS) define(name, Reflect.get(window, name));
  define("IS_REACT_ACT_ENVIRONMENT", true);

  const network = { calls: [] as string[] };
  for (const name of TRANSPORTS) {
    const refuse = function refuse(first?: unknown): never {
      network.calls.push(`${name}(${String(first ?? "")})`);
      throw new Error(`${name} is not available in a view.`);
    };
    define(name, refuse);
    Reflect.set(window, name, refuse);
  }
  return { window, network };
}

/** Every element under `root`, through shadow roots. */
export function allElements(root: ParentNode): Element[] {
  const found: Element[] = [];
  for (const element of root.querySelectorAll("*")) {
    found.push(element);
    if (element.shadowRoot) found.push(...allElements(element.shadowRoot));
  }
  return found;
}

const URL_ATTRIBUTES = ["src", "href", "xlink:href", "poster", "srcset", "data", "action"];

/**
 * The URLs a browser would load or navigate to for the elements under `root`:
 * any URL-bearing attribute that is not a `data:` URL or a fragment, and any
 * inline style that names a URL.
 */
export function remoteReferences(root: ParentNode): string[] {
  const found: string[] = [];
  for (const element of allElements(root)) {
    for (const name of URL_ATTRIBUTES) {
      const value = element.getAttribute(name)?.trim();
      if (value && !value.startsWith("data:") && !value.startsWith("#")) {
        found.push(`${element.tagName.toLowerCase()}[${name}=${value}]`);
      }
    }
    const style = element.getAttribute("style");
    if (style && /url\(/i.test(style))
      found.push(`${element.tagName.toLowerCase()}[style=${style}]`);
  }
  return found;
}

/** Wait for custom elements and effects to settle. */
export async function settle(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 10));
}
