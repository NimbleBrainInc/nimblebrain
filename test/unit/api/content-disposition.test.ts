import { describe, expect, test } from "bun:test";
import {
  contentDisposition,
  parseRange,
  servedType as served,
  serveFileDownload,
} from "../../../src/api/file-serve.ts";
import { DEFAULT_ALLOWED_TYPES } from "../../../src/files/mime.ts";
import type { ByteRange } from "../../../src/files/transfer.ts";
import { createFakeFilesHost } from "../../helpers/fake-files-host.ts";

describe("contentDisposition", () => {
  test("keeps an ordinary name, in both forms", () => {
    expect(contentDisposition("report-2026.pdf")).toBe(
      `inline; filename="report-2026.pdf"; filename*=UTF-8''report-2026.pdf`,
    );
  });

  test("replaces quotes, backslashes, path separators and control characters", () => {
    const header = contentDisposition('a"b\\c/d\r\ne\x00f.txt');
    expect(header).toStartWith(`inline; filename="a_b_c_d__e_f.txt"; filename*=`);
    for (const c of ["\r", "\n", "\u0000"]) expect(header).not.toContain(c);
  });

  test("a non-ASCII name falls back to ASCII and travels whole as filename*", () => {
    const header = contentDisposition("レポート.pdf");
    expect(header).toContain(`filename="____.pdf"`);
    expect(header).toContain(`filename*=UTF-8''${encodeURIComponent("レポート.pdf")}`);
  });

  test("an empty name is a placeholder", () => {
    expect(contentDisposition("")).toContain(`filename="file"`);
  });
});

describe("servedType", () => {
  const servedType = (type: string, allowed: readonly string[] = DEFAULT_ALLOWED_TYPES) =>
    served(type, allowed);

  test("an allowlisted type is served as recorded", () => {
    expect(servedType("image/png")).toBe("image/png");
  });

  test("the serving allowlist is the host's configuration", () => {
    expect(servedType("video/mp4", ["video/mp4"])).toBe("video/mp4");
    expect(servedType("image/png", ["video/mp4"])).toBe("application/octet-stream");
    expect(servedType("text/html", [])).toBe("application/octet-stream");
  });

  test("an allowlisted type keeps its parameters: it is judged bare (CONTRACT.md §5)", () => {
    expect(servedType("text/plain;charset=utf-8")).toBe("text/plain;charset=utf-8");
    expect(servedType(" Text/Markdown; charset=UTF-8 ")).toBe("Text/Markdown; charset=UTF-8");
  });

  test("anything else is octet-stream, and so is a type that would break the header", () => {
    expect(servedType("text/javascript")).toBe("application/octet-stream");
    expect(servedType("text/javascript; charset=utf-8")).toBe("application/octet-stream");
    expect(servedType("text/plain\r\nSet-Cookie: x")).toBe("application/octet-stream");
    expect(servedType("text/plain; charset=utf-8\r\nSet-Cookie: x")).toBe(
      "application/octet-stream",
    );
    expect(servedType('text/plain; charset="utf-8"')).toBe("application/octet-stream");
    expect(servedType("text/plain; charset")).toBe("application/octet-stream");
  });
});

describe("parseRange", () => {
  test("one bytes range, open-ended and suffix forms", () => {
    expect(parseRange("bytes=0-9", 100)).toEqual({ start: 0, end: 9 });
    expect(parseRange("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=95-200", 100)).toEqual({ start: 95, end: 99 });
  });

  test("past the end is unsatisfiable; several ranges or another unit is the whole body", () => {
    expect(parseRange("bytes=100-", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=0-1,4-5", 100)).toBeNull();
    expect(parseRange("items=0-1", 100)).toBeNull();
    expect(parseRange(null, 100)).toBeNull();
  });
});

describe("the download door's ranges", () => {
  const scope = { workspaceId: "ws_0123456789abcdef", ownerId: "usr_a" };

  // A download URL need answer only bytes=a-b (CONTRACT.md §7): the door resolves every single
  // range from the record's size, and answers an unsatisfiable one itself.
  test("every single range reaches the URL as bytes=a-b within the body", async () => {
    const files = createFakeFilesHost();
    const file = files.seed(scope, {
      filename: "r.bin",
      mimeType: "text/plain",
      body: "0123456789",
    });
    const sent: Array<ByteRange | undefined> = [];
    const download = files.transfer.download;
    files.transfer.download = async (url, expect) => {
      sent.push(expect.range);
      return download(url, expect);
    };
    for (const [header, want, body] of [
      ["bytes=2-4", { start: 2, end: 4 }, "234"],
      ["bytes=7-", { start: 7, end: 9 }, "789"],
      ["bytes=-3", { start: 7, end: 9 }, "789"],
      ["bytes=8-99", { start: 8, end: 9 }, "89"],
    ] as const) {
      const res = await serveFileDownload(files, scope, file.id, header, DEFAULT_ALLOWED_TYPES);
      expect(res.status).toBe(206);
      expect(sent.at(-1)).toEqual(want);
      expect(await res.text()).toBe(body);
    }
    const before = sent.length;
    const past = await serveFileDownload(files, scope, file.id, "bytes=10-", DEFAULT_ALLOWED_TYPES);
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe("bytes */10");
    const several = await serveFileDownload(
      files,
      scope,
      file.id,
      "bytes=0-1,4-5",
      DEFAULT_ALLOWED_TYPES,
    );
    expect(several.status).toBe(200);
    expect(sent.slice(before)).toEqual([undefined]);
  });
});
