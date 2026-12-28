/**
 * The files plugin parses a PDF in a process of its own (`packages/files/src/extract.ts`),
 * killed past a memory limit or a time limit, so a hostile PDF costs that child and never the
 * server. A PDF whose one content stream inflates to a gibibyte is stopped, while the parent's
 * memory stays where it was; an honest PDF still reads.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { constants, deflateRawSync } from "node:zlib";
import { pdfOf } from "../../contracts/files/runner/conformance.ts";
import { runPdfWorker } from "../../packages/files/src/extract.ts";

const MIB = 1024 * 1024;

/**
 * A zlib stream of `chunks` × 8 MiB of zero bytes, about 8 KiB of input per chunk: one
 * full-flushed (byte-aligned, non-final) deflate run repeated, then a final empty block and
 * the Adler-32 of the zeros.
 */
function zerosBomb(chunks: number): Buffer {
  const chunk = 8 * MIB;
  const run = deflateRawSync(Buffer.alloc(chunk), { finishFlush: constants.Z_FULL_FLUSH });
  const total = chunk * chunks;
  const adler = Buffer.alloc(4);
  adler.writeUInt32BE((((total % 65521) << 16) | 1) >>> 0);
  return Buffer.concat([
    Buffer.from([0x78, 0x9c]),
    ...Array.from({ length: chunks }, () => run),
    Buffer.from([0x01, 0x00, 0x00, 0xff, 0xff]),
    adler,
  ]);
}

/** A one-page PDF whose content stream is `stream`, FlateDecode-compressed. */
function pdfWithStream(stream: Buffer): Buffer {
  const head = Buffer.from(
    "%PDF-1.4\n" +
      "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n" +
      "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n" +
      "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n" +
      `4 0 obj\n<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`,
  );
  const tail = Buffer.from("\nendstream\nendobj\ntrailer\n<< /Size 5 /Root 1 0 R >>\n%%EOF");
  return Buffer.concat([head, stream, tail]);
}

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "files-pdf-"));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("a PDF's extraction runs in its own process", () => {
  test("a stream that inflates to 1 GiB is killed, and the server's memory stays put", async () => {
    const path = join(dir, "bomb.pdf");
    const bomb = pdfWithStream(zerosBomb(128));
    expect(bomb.length).toBeLessThan(4 * MIB);
    writeFileSync(path, bomb);
    const before = process.memoryUsage().rss;
    let peak = before;
    const watch = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 10);
    const quiet = process.stderr.write;
    const lines: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    const started = performance.now();
    try {
      const answer = await runPdfWorker(
        { path, mode: "text", bound: MIB },
        { memoryBytes: 192 * MIB, timeoutMs: 20_000 },
      );
      expect(answer).toEqual({ ok: false });
    } finally {
      clearInterval(watch);
      process.stderr.write = quiet;
    }
    expect(performance.now() - started).toBeLessThan(25_000);
    expect(lines.join("")).toContain("a PDF extraction was stopped");
    // The child held the inflated stream; this process held its answer, nothing more.
    expect(peak - before).toBeLessThan(64 * MIB);
  }, 60_000);

  test("a hard timeout kills a worker that never answers", async () => {
    const path = join(dir, "bomb-slow.pdf");
    writeFileSync(path, pdfWithStream(zerosBomb(128)));
    const quiet = process.stderr.write;
    const lines: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    const started = performance.now();
    try {
      const answer = await runPdfWorker(
        { path, mode: "pages", pages: [1], maxBytes: MIB },
        { memoryBytes: 4096 * MIB, timeoutMs: 1_500 },
      );
      expect(answer).toEqual({ ok: false });
    } finally {
      process.stderr.write = quiet;
    }
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(lines.join("")).toContain("ran past 1500 ms");
  }, 30_000);

  test("an honest PDF reads, whole and by page", async () => {
    const path = join(dir, "honest.pdf");
    writeFileSync(path, pdfOf(["Alpha page", "Beta page"]));
    const whole = await runPdfWorker({ path, mode: "text", bound: MIB });
    expect(whole.ok).toBe(true);
    expect(JSON.stringify(whole)).toContain("Alpha page");
    const pages = await runPdfWorker({ path, mode: "pages", pages: [2, 3], maxBytes: MIB });
    expect(pages).toMatchObject({
      ok: true,
      result: { totalPages: 2, missingPages: [3], pages: [{ page: 2 }] },
    });
  }, 30_000);

  test("a PDF reads when the plugin is installed under a path with a space", async () => {
    // The worker's path comes from the module's file URL, where a space is `%20`.
    const install = join(dir, "nb files");
    mkdirSync(install);
    cpSync(resolve(import.meta.dir, "../../packages/files/src"), join(install, "src"), {
      recursive: true,
    });
    symlinkSync(resolve(import.meta.dir, "../../node_modules"), join(install, "node_modules"));
    const path = join(dir, "spaced.pdf");
    writeFileSync(path, pdfOf(["Spaced page"]));
    const script = `const { runPdfWorker } = await import(${JSON.stringify(join(install, "src/extract.ts"))});
process.stdout.write(JSON.stringify(await runPdfWorker(${JSON.stringify({ path, mode: "text", bound: MIB })})));`;
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(await child.exited, err).toBe(0);
    const answer = JSON.parse(out);
    expect(answer.ok, err).toBe(true);
    expect(out).toContain("Spaced page");
  }, 30_000);
});
