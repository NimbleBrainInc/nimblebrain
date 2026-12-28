/**
 * The one intake (`src/files/intake.ts`, CONTRACT.md §10.2–3) over an
 * in-memory files host: checks before any upload opens, begin → stream →
 * complete, a chat turn all or none with rollback, and the model's view of the
 * files it took in.
 */

import { describe, expect, test } from "bun:test";
import {
  attachmentParts,
  fileRefusal,
  type IntakeBody,
  IntakeError,
  requestRefusals,
  takeInFile,
  takeInTurn,
} from "../../../src/files/intake.ts";
import { DEFAULT_ALLOWED_TYPES } from "../../../src/files/mime.ts";
import { ContractToolError } from "../../../src/plugins/contract-answers.ts";
import { createFakeFilesHost } from "../../helpers/fake-files-host.ts";

const SCOPE = {
  workspaceId: "ws_0123456789abcdef",
  ownerId: "usr_a",
  conversationId: "conv_0123456789abcdef",
};

function body(filename: string, content: string, mimeType = "text/plain"): IntakeBody {
  const bytes = new TextEncoder().encode(content);
  return { filename, mimeType, size: bytes.byteLength, open: () => new Blob([bytes]).stream() };
}

describe("checks before any upload opens", () => {
  const limits = { maxFiles: 2, maxFileSize: 10, maxTotalSize: 15 };

  test("count and total refuse the request as a whole", () => {
    expect(requestRefusals([body("a", "1"), body("b", "2"), body("c", "3")], limits)[0]).toContain(
      "Too many files",
    );
    expect(requestRefusals([body("a", "123456789"), body("b", "123456789")], limits)[0]).toContain(
      "Total file size",
    );
    expect(requestRefusals([body("a", "1")], limits)).toEqual([]);
  });

  const checks = { maxFileSize: 10, allowedTypes: DEFAULT_ALLOWED_TYPES };

  test("size and the host's allowlist refuse one file by name; no type is octet-stream", () => {
    expect(fileRefusal(body("big.txt", "12345678901"), checks)).toContain('"big.txt"');
    expect(fileRefusal(body("a.js", "x", "text/javascript"), checks)).toContain("disallowed type");
    expect(fileRefusal(body("a.typ", "x", ""), checks)).toBeNull();
    expect(fileRefusal(body("a.md", "x", "Text/Markdown; charset=utf-8"), checks)).toBeNull();
  });

  test("a .csv sent as a legacy Excel workbook, as a browser on Windows sends it, is text/csv", () => {
    const excel = "application/vnd.ms-excel";
    expect(fileRefusal(body("ledger.csv", "a,b", excel), checks)).toBeNull();
    expect(
      fileRefusal(body("LEDGER.CSV", "a,b", "Application/VND.MS-Excel; x=1"), checks),
    ).toBeNull();
    expect(fileRefusal(body("book.xls", "x", excel), checks)).toContain(
      `disallowed type: ${excel}`,
    );
    expect(fileRefusal(body("csv", "x", excel), checks)).toContain(`disallowed type: ${excel}`);
    const noCsv = { maxFileSize: 10, allowedTypes: ["text/plain"] };
    expect(fileRefusal(body("ledger.csv", "a,b", excel), noCsv)).toContain(
      "disallowed type: text/csv",
    );
  });

  test("the allowlist is the host's configuration, compared bare and case-insensitively", () => {
    const only = { maxFileSize: 10, allowedTypes: ["Text/Plain", "video/mp4"] };
    expect(fileRefusal(body("a.mp4", "x", "video/mp4"), only)).toBeNull();
    expect(fileRefusal(body("a.txt", "x", "text/plain; charset=utf-8"), only)).toBeNull();
    expect(fileRefusal(body("a.md", "x", "text/markdown"), only)).toContain("disallowed type");
    expect(fileRefusal(body("a.bin", "x", ""), only)).toContain("application/octet-stream");
  });
});

describe("takeInFile", () => {
  test("begins as the uploader with the turn in the context, streams, completes", async () => {
    const files = createFakeFilesHost();
    const record = await takeInFile(files, SCOPE, body("a.typ", "hello", ""), {
      source: "app",
      tags: ["t"],
    });
    expect(record.filename).toBe("a.typ");
    expect(files.calls.map((c) => c.tool)).toEqual(["begin_upload", "complete_upload"]);
    expect(files.calls[0]).toMatchObject({
      scope: SCOPE,
      args: {
        filename: "a.typ",
        mimeType: "application/octet-stream",
        size: 5,
        source: "app",
        tags: ["t"],
      },
    });
  });

  test("a .csv sent as a legacy Excel workbook is begun as text/csv", async () => {
    const files = createFakeFilesHost();
    const sent = body("ledger.csv", "a,b\n1,2\n", "application/vnd.ms-excel");
    await takeInFile(files, SCOPE, sent, { source: "chat" });
    expect(files.calls[0]).toMatchObject({
      tool: "begin_upload",
      args: { filename: "ledger.csv", mimeType: "text/csv" },
    });
  });

  test("a failure is an IntakeError naming the file, never a URL", async () => {
    const files = createFakeFilesHost();
    files.transfer.upload = async () => {
      throw new Error("http://127.0.0.1:1/t/secret.token refused");
    };
    const err = await takeInFile(files, SCOPE, body("a.txt", "x"), { source: "app" }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(IntakeError);
    expect((err as Error).message).toContain('"a.txt"');
    expect((err as Error).message).not.toContain("secret");
  });

  test("the plugin not reached is unavailable, which a door answers as retryable", async () => {
    const files = createFakeFilesHost();
    files.beginUpload = async () => {
      throw Object.assign(new Error("Connection closed"), { code: "CONNECTION_CLOSED" });
    };
    const err = await takeInFile(files, SCOPE, body("a.txt", "x"), { source: "app" }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(IntakeError);
    expect((err as IntakeError).unavailable).toBe(true);
  });

  test("an upload the plugin ended is begun once more, from the same body", async () => {
    const files = createFakeFilesHost();
    const complete = files.completeUpload;
    let restarted = false;
    files.completeUpload = async (scope, id) => {
      if (!restarted) {
        restarted = true;
        files.endUploads();
      }
      return complete(scope, id);
    };
    const record = await takeInFile(files, SCOPE, body("a.txt", "again"), { source: "app" });
    expect(files.calls.map((c) => c.tool)).toEqual([
      "begin_upload",
      "complete_upload",
      "begin_upload",
      "complete_upload",
    ]);
    const [got] = await files.resolve(SCOPE, [`files://${record.id}`]);
    expect(got?.found).toBe(true);
    if (!got?.found) return;
    const answer = await files.transfer.download(got.download.url, { size: record.size });
    expect(await new Response(answer.body).text()).toBe("again");
  });

  test("an upload ended twice fails the body, and is begun no third time", async () => {
    const files = createFakeFilesHost();
    files.completeUpload = async () => {
      throw new ContractToolError("upload_not_found", "ended");
    };
    const err = await takeInFile(files, SCOPE, body("a.txt", "x"), { source: "app" }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(IntakeError);
    expect(files.calls.filter((c) => c.tool === "begin_upload")).toHaveLength(2);
  });

  test("another refusal from complete_upload is never retried", async () => {
    const files = createFakeFilesHost();
    files.completeUpload = async () => {
      throw new ContractToolError("quota_exceeded", "full");
    };
    const err = await takeInFile(files, SCOPE, body("a.txt", "x"), { source: "app" }).catch(
      (e: unknown) => e,
    );
    expect((err as IntakeError).message).toContain("does not fit");
    expect(files.calls.filter((c) => c.tool === "begin_upload")).toHaveLength(1);
  });

  test("the plugin's refusal is not unavailable", async () => {
    const files = createFakeFilesHost();
    files.beginUpload = async () => {
      throw new ContractToolError("too_large", "too large");
    };
    const err = await takeInFile(files, SCOPE, body("a.txt", "x"), { source: "app" }).catch(
      (e: unknown) => e,
    );
    expect((err as IntakeError).unavailable).toBe(false);
    expect((err as IntakeError).message).toContain("larger than the files plugin accepts");
  });
});

describe("takeInTurn", () => {
  test("opens every upload, then streams every body, then completes every one", async () => {
    const files = createFakeFilesHost();
    const records = await takeInTurn(files, SCOPE, [body("a.txt", "a"), body("b.txt", "b")]);
    expect(records.map((r) => r.filename)).toEqual(["a.txt", "b.txt"]);
    expect(files.calls.map((c) => c.tool)).toEqual([
      "begin_upload",
      "begin_upload",
      "complete_upload",
      "complete_upload",
    ]);
  });

  test("a failed PUT completes nothing", async () => {
    const files = createFakeFilesHost();
    const put = files.transfer.upload;
    let n = 0;
    files.transfer.upload = async (url, upload) => {
      if (++n === 2) throw new Error("refused");
      return put(url, upload);
    };
    await expect(
      takeInTurn(files, SCOPE, [body("a.txt", "a"), body("b.txt", "b")]),
    ).rejects.toThrow(IntakeError);
    expect(files.calls.some((c) => c.tool === "complete_upload")).toBe(false);
  });

  test("a turn's upload the plugin ended is begun once more, and the turn completes", async () => {
    const files = createFakeFilesHost();
    const complete = files.completeUpload;
    let n = 0;
    files.completeUpload = async (scope, id) => {
      if (++n === 2) files.endUploads();
      return complete(scope, id);
    };
    const records = await takeInTurn(files, SCOPE, [body("a.txt", "a"), body("b.txt", "b")]);
    expect(records.map((r) => r.filename)).toEqual(["a.txt", "b.txt"]);
    expect(files.calls.map((c) => c.tool)).toEqual([
      "begin_upload",
      "begin_upload",
      "complete_upload",
      "complete_upload",
      "begin_upload",
      "complete_upload",
    ]);
  });

  test("a failed complete deletes, as host walled to the uploader, every file already completed", async () => {
    const files = createFakeFilesHost();
    const complete = files.completeUpload;
    let n = 0;
    files.completeUpload = async (scope, id) => {
      if (++n === 2) throw new ContractToolError("upload_incomplete", "x");
      return complete(scope, id);
    };
    await expect(
      takeInTurn(files, SCOPE, [body("a.txt", "a"), body("b.txt", "b")]),
    ).rejects.toThrow(IntakeError);
    const deletes = files.calls.filter((c) => c.tool === "delete");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.scope).toMatchObject({ workspaceId: SCOPE.workspaceId, ownerId: "usr_a" });
    expect((await files.list(SCOPE, {})).files).toEqual([]);
  });
});

describe("attachmentParts", () => {
  test("text comes from read with the host's bound; images and PDFs travel as resource links", async () => {
    const files = createFakeFilesHost();
    const note = files.seed(SCOPE, { filename: "n.md", mimeType: "text/markdown", body: "# hi" });
    const pic = files.seed(SCOPE, { filename: "p.png", mimeType: "image/png", body: "x" });
    const pdf = files.seed(SCOPE, { filename: "d.pdf", mimeType: "application/pdf", body: "x" });
    const zip = files.seed(SCOPE, { filename: "z.zip", mimeType: "application/zip", body: "x" });
    files.texts.set(note.id, "# hi there, long text");
    const { contentParts, fileRefs } = await attachmentParts(
      files,
      SCOPE,
      [note, pic, pdf, zip],
      8,
    );
    expect(files.calls.find((c) => c.tool === "read")).toMatchObject({
      args: { id: note.id, maxBytes: 8 },
    });
    expect(contentParts[0]).toMatchObject({ type: "text" });
    expect((contentParts[0] as { text: string }).text).toContain("# hi the");
    expect((contentParts[0] as { text: string }).text).toContain("truncated");
    expect(contentParts[1]).toEqual({
      type: "resource_link",
      uri: `files://${pic.id}`,
      mimeType: "image/png",
      name: "p.png",
    });
    expect(contentParts[2]).toMatchObject({ type: "resource_link", uri: `files://${pdf.id}` });
    expect((contentParts[3] as { text: string }).text).toContain("binary file");
    expect(fileRefs.map((r) => r.extracted)).toEqual([true, false, false, false]);
  });

  test("with a table preview bound, a table is read for no more than it and says where to query", async () => {
    const files = createFakeFilesHost();
    const rows = "site,amount\nNorth,1\nSouth,2\n";
    const csv = files.seed(SCOPE, { filename: "gl.csv", mimeType: "text/csv", body: rows });
    const small = files.seed(SCOPE, { filename: "s.csv", mimeType: "text/csv", body: "a,b\n" });
    const note = files.seed(SCOPE, { filename: "n.md", mimeType: "text/markdown", body: rows });
    files.texts.set(csv.id, rows);
    files.texts.set(small.id, "a,b\n");
    files.texts.set(note.id, rows);
    const { contentParts } = await attachmentParts(files, SCOPE, [csv, small, note], 1_000, 12);
    const reads = files.calls.filter((c) => c.tool === "read").map((c) => c.args);
    expect(reads).toEqual([
      { id: csv.id, maxBytes: 12 },
      { id: small.id, maxBytes: 12 },
      { id: note.id, maxBytes: 1_000 },
    ]);
    const [table, fits, text] = contentParts.map((p) => (p as { text: string }).text);
    expect(table).toContain("search your tools for one that queries datasets");
    expect(table).toContain(`files://${csv.id}`);
    // It would answer the same preview, so the table is never pointed back at it.
    expect(table).not.toContain("files__read");
    expect(fits).not.toContain("Preview");
    expect(text).not.toContain("Preview");
  });

  test("the preview bound never raises the host's own text bound", async () => {
    const files = createFakeFilesHost();
    const csv = files.seed(SCOPE, { filename: "gl.csv", mimeType: "text/csv", body: "x" });
    files.texts.set(csv.id, "site,amount\n");
    await attachmentParts(files, SCOPE, [csv], 5, 8_192);
    expect(files.calls.find((c) => c.tool === "read")?.args).toEqual({ id: csv.id, maxBytes: 5 });
  });
});
