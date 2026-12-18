// ---------------------------------------------------------------------------
// artifact-kind — routing contract for resource_link document artifacts.
//
// The load-bearing case is the ALLOWLIST: a resource_link with NO declared
// MIME must NOT route to the document panel (which decodes blobs as text and
// would render binary bytes as garbage). It falls back to ResourceLinkView,
// which degrades to a download card. This pins that flip so it can't regress
// back to the old no-mime → document default.
// ---------------------------------------------------------------------------

import { describe, expect, test } from "bun:test";
import {
  downloadFilename,
  isDocumentArtifact,
  isMarkdownMime,
  isTableMime,
  normalizeMime,
} from "./artifact-kind";

describe("isDocumentArtifact", () => {
  test("a no-mime resource_link does NOT route to the document panel", () => {
    expect(isDocumentArtifact(undefined)).toBe(false);
    expect(isDocumentArtifact("")).toBe(false);
  });

  test("markdown and plain text route to the document panel", () => {
    expect(isDocumentArtifact("text/markdown")).toBe(true);
    expect(isDocumentArtifact("text/x-markdown")).toBe(true);
    expect(isDocumentArtifact("text/plain")).toBe(true);
  });

  test("tolerates parameters and casing on the MIME header", () => {
    expect(isDocumentArtifact("text/markdown; charset=utf-8")).toBe(true);
    expect(isDocumentArtifact("TEXT/PLAIN")).toBe(true);
    expect(isDocumentArtifact("  text/markdown  ")).toBe(true);
  });

  test("a table stored as text routes to the document panel, never printed in the stream", () => {
    expect(isDocumentArtifact("text/csv")).toBe(true);
    expect(isDocumentArtifact("text/tab-separated-values; charset=utf-8")).toBe(true);
    expect(isTableMime("text/csv")).toBe(true);
    expect(isTableMime("text/plain")).toBe(false);
  });

  test("a workbook is not text, so it keeps the download card", () => {
    const xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    expect(isDocumentArtifact(xlsx)).toBe(false);
    expect(isTableMime(xlsx)).toBe(false);
  });

  test("binary / unknown types fall back to the inline preview", () => {
    expect(isDocumentArtifact("application/pdf")).toBe(false);
    expect(isDocumentArtifact("application/octet-stream")).toBe(false);
    expect(isDocumentArtifact("image/png")).toBe(false);
    expect(isDocumentArtifact("text/html")).toBe(false);
  });
});

describe("isMarkdownMime", () => {
  test("markdown variants render as markdown; plain text does not", () => {
    expect(isMarkdownMime("text/markdown")).toBe(true);
    expect(isMarkdownMime("text/x-markdown; charset=utf-8")).toBe(true);
    expect(isMarkdownMime("text/plain")).toBe(false);
    expect(isMarkdownMime(undefined)).toBe(false);
  });
});

describe("normalizeMime", () => {
  test("strips parameters, trims, and lowercases; undefined for absent", () => {
    expect(normalizeMime("Text/Markdown; charset=UTF-8")).toBe("text/markdown");
    expect(normalizeMime("  text/plain ")).toBe("text/plain");
    expect(normalizeMime(undefined)).toBeUndefined();
    expect(normalizeMime("")).toBeUndefined();
  });
});

describe("downloadFilename", () => {
  test("a name that ends in a document extension is kept", () => {
    expect(downloadFilename("files://fl_1", "ledger.csv", "text/csv")).toBe("ledger.csv");
    expect(downloadFilename("files://fl_1", "rows.TSV", "text/tab-separated-values")).toBe(
      "rows.TSV",
    );
    expect(downloadFilename("files://fl_1", "notes.md", "text/markdown")).toBe("notes.md");
  });

  test("a name with none gets the extension its MIME implies", () => {
    expect(downloadFilename("files://fl_1", "Ledger", "text/csv; charset=utf-8")).toBe(
      "Ledger.csv",
    );
    expect(downloadFilename("files://fl_1", "Rows", "text/tab-separated-values")).toBe("Rows.tsv");
    expect(downloadFilename("files://fl_1", "Notes", "text/plain")).toBe("Notes.txt");
    expect(downloadFilename("files://fl_1", "report.final", "text/markdown")).toBe(
      "report.final.md",
    );
    expect(downloadFilename("files://fl_1", undefined, undefined)).toBe("fl_1.md");
  });
});
