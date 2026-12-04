// ---------------------------------------------------------------------------
// ResourceLinkView — binary-resource render contract
//
// Pins the rule that determines which HTML primitive renders each MIME type
// returned by an MCP resource_link, and — load-bearing for the Arc /
// Chromium opaque-origin bug — that the PDF iframe carries NO `sandbox`
// attribute.
//
// Why this matters: a `sandbox` without `allow-same-origin` makes the
// iframe an opaque origin, and Chromium then refuses to navigate to a
// parent-owned `blob:` URL. Arc surfaces the refusal as "This page has
// been blocked by Arc" and the PDF preview never loads. A previous version
// of this file added `sandbox="allow-scripts"` thinking it tightened
// defense against malicious PDFs; in practice it broke PDF preview for
// every Chromium-based browser. PDFs are routed to PDFium in a separate
// sandboxed renderer process — the iframe `sandbox` attribute does not
// add isolation for them and the browser's process model already provides
// what we need. This test is the regression guard so a future contributor
// can't silently re-add it.
//
// Implementation: rendering goes through `react-dom/client` directly,
// without `@testing-library/react`. happy-dom's selector parser throws on
// some inputs testing-library produces; getElementsByTagName sidesteps
// that, and the contract we need to pin is simple enough not to need the
// fuller library.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { realClient } from "../../test/setup";

// Tell React 19 we're inside an act-aware test environment. Without this
// flag, every awaited setState inside an async useEffect logs a warning
// (the rendered output is still correct, the noise is just ugly).
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const readResourceMock = mock(
  async (_server: string, _uri: string): Promise<{ contents: unknown[] }> => ({ contents: [] }),
);

// Spread the preload's real-module snapshot (see web/test/setup.ts) so this
// whole-module mock exposes every api/client export; only `readResource` is
// overridden. The snapshot also carries the real `ApiClientError` constructor
// that ResourceLinkView's catch branch (`err instanceof ApiClientError`) needs.
mock.module("../api/client", () => ({
  ...realClient,
  readResource: readResourceMock,
}));

const React = await import("react");
const ReactDOMClient = await import("react-dom/client");
const { ResourceLinkView } = await import("../components/ResourceLinkView");
const { act } = await import("react");

beforeEach(() => {
  readResourceMock.mockReset();
  // happy-dom: createObjectURL / revokeObjectURL exist but produce ad-hoc
  // strings. Stabilise the value so assertions on `src` are deterministic.
  let counter = 0;
  URL.createObjectURL = (() => {
    counter += 1;
    return `blob:http://localhost/fake-${counter}`;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = (() => {
    /* noop */
  }) as typeof URL.revokeObjectURL;
});

interface Mounted {
  container: HTMLDivElement;
  unmount(): void;
}

let mounted: Mounted | null = null;
afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

async function mount(props: Parameters<typeof ResourceLinkView>[0]): Promise<Mounted> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = ReactDOMClient.createRoot(container);
  await act(async () => {
    root.render(React.createElement(ResourceLinkView, props));
  });
  // Allow the post-render useEffect's awaited readResource() to settle and
  // the resulting setState to commit a second render.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return {
    container,
    unmount() {
      root.unmount();
      container.remove();
    },
  };
}

const FAKE_BYTES_B64 = "JVBERi0xLjQK"; // "%PDF-1.4\n"

describe("ResourceLinkView — PDF rendering", () => {
  test("PDF result renders an iframe with NO sandbox attribute", async () => {
    readResourceMock.mockImplementation(async () => ({
      contents: [
        {
          uri: "collateral://exports/exp_test.pdf",
          mimeType: "application/pdf",
          blob: FAKE_BYTES_B64,
        },
      ],
    }));

    mounted = await mount({
      appName: "collateral",
      uri: "collateral://exports/exp_test.pdf",
      name: "Export of Test Doc",
      mimeType: "application/pdf",
    });

    const iframe = mounted.container.getElementsByTagName("iframe")[0];
    if (!iframe) {
      throw new Error(
        `iframe not rendered. readResource calls=${readResourceMock.mock.calls.length}, html=${mounted.container.innerHTML.slice(0, 400)}`,
      );
    }

    // Load-bearing: no `sandbox` attribute. Re-adding it (even just
    // `allow-scripts`) breaks PDF preview in Arc / Chromium because blob:
    // URLs cannot be navigated to from an opaque-origin iframe. PDFium
    // already provides process-level isolation for the PDF viewer.
    expect(iframe.hasAttribute("sandbox")).toBe(false);

    // Sanity: it's the blob URL we minted, so the wiring still works.
    expect(iframe.getAttribute("src")).toMatch(/^blob:/);
  });
});

describe("ResourceLinkView — non-PDF binary fallback", () => {
  test("unknown binary MIME falls through to a download link, no iframe", async () => {
    readResourceMock.mockImplementation(async () => ({
      contents: [
        {
          uri: "app://misc/blob.bin",
          mimeType: "application/octet-stream",
          blob: FAKE_BYTES_B64,
        },
      ],
    }));

    mounted = await mount({
      appName: "misc",
      uri: "app://misc/blob.bin",
      mimeType: "application/octet-stream",
    });

    const anchor = Array.from(mounted.container.getElementsByTagName("a")).find((a) =>
      a.hasAttribute("download"),
    );
    if (!anchor) {
      throw new Error(`download anchor missing. html=${mounted.container.innerHTML.slice(0, 400)}`);
    }
    expect(mounted.container.getElementsByTagName("iframe").length).toBe(0);
    expect(anchor.getAttribute("href")).toMatch(/^blob:/);
  });
});

describe("ResourceLinkView — a blob URL never carries a type that runs script", () => {
  /** The Blob each object URL was minted from, in order. */
  function captureBlobs(): Blob[] {
    const blobs: Blob[] = [];
    URL.createObjectURL = ((obj: Blob) => {
      blobs.push(obj);
      return `blob:http://localhost/fake-${blobs.length}`;
    }) as typeof URL.createObjectURL;
    return blobs;
  }

  for (const [mimeType, body] of [
    ["text/html", { text: "<script>alert(1)</script>" }],
    ["text/html; charset=utf-8", { text: "<script>alert(1)</script>" }],
    ["image/svg+xml", { blob: btoa("<svg onload='alert(1)'/>") }],
    ["application/xhtml+xml", { blob: btoa("<html/>") }],
  ] as const) {
    test(`a ${mimeType} resource's blob URL is application/octet-stream`, async () => {
      const blobs = captureBlobs();
      readResourceMock.mockImplementation(async () => ({
        contents: [{ uri: "files://fl_x", mimeType, ...body }],
      }));
      mounted = await mount({ appName: "files", uri: "files://fl_x", name: "x", mimeType });
      expect(blobs).toHaveLength(1);
      expect(blobs[0]?.type).toBe("application/octet-stream");
      expect(mounted.container.getElementsByTagName("img").length).toBe(0);
      expect(mounted.container.getElementsByTagName("iframe").length).toBe(0);
    });
  }

  test("a raster image and a PDF keep their type, for the <img> and the viewer", async () => {
    for (const mimeType of ["image/png", "application/pdf"]) {
      const blobs = captureBlobs();
      readResourceMock.mockImplementation(async () => ({
        contents: [{ uri: "files://fl_y", mimeType, blob: FAKE_BYTES_B64 }],
      }));
      mounted?.unmount();
      mounted = await mount({ appName: "files", uri: "files://fl_y", mimeType });
      expect(blobs[0]?.type).toBe(mimeType);
    }
  });
});

describe("ResourceLinkView — image rendering", () => {
  test("image/* result renders an <img>, never an iframe", async () => {
    readResourceMock.mockImplementation(async () => ({
      contents: [
        {
          uri: "app://render/preview.png",
          mimeType: "image/png",
          blob: FAKE_BYTES_B64,
        },
      ],
    }));

    mounted = await mount({
      appName: "render",
      uri: "app://render/preview.png",
      mimeType: "image/png",
    });

    const img = mounted.container.getElementsByTagName("img")[0];
    if (!img) {
      throw new Error(`img not rendered. html=${mounted.container.innerHTML.slice(0, 400)}`);
    }
    expect(mounted.container.getElementsByTagName("iframe").length).toBe(0);
    expect(img.getAttribute("src")).toMatch(/^blob:/);
  });
});

describe("ResourceLinkView — a files:// link offers a download", () => {
  /** The header's Download anchor: a blob URL saved under the link's name. */
  function downloadAnchor(container: HTMLElement): HTMLAnchorElement {
    const anchor = Array.from(container.getElementsByTagName("a")).find((a) =>
      a.hasAttribute("download"),
    );
    if (!anchor) throw new Error(`download anchor missing. html=${container.innerHTML}`);
    return anchor;
  }

  for (const [name, mimeType, content] of [
    ["red.png", "image/png", { blob: FAKE_BYTES_B64 }],
    ["report.pdf", "application/pdf", { blob: FAKE_BYTES_B64 }],
    ["data.csv", "text/csv", { text: "a,b\n1,2\n" }],
  ] as const) {
    test(`${mimeType} is read through the host and downloads as ${name}`, async () => {
      readResourceMock.mockImplementation(async () => ({
        contents: [{ uri: "files://fl_abc", mimeType, ...content }],
      }));
      mounted = await mount({ appName: "files", uri: "files://fl_abc", name, mimeType });
      expect(readResourceMock.mock.calls[0]).toEqual(["files", "files://fl_abc"]);
      const anchor = downloadAnchor(mounted.container);
      expect(anchor.getAttribute("href")).toMatch(/^blob:/);
      expect(anchor.getAttribute("download")).toBe(name);
    });
  }
});
