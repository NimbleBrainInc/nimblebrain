/**
 * A failure the conversations contract has no code for reaches the caller with a fixed
 * message: no path, file handle or other detail of the medium crosses the contract
 * (CONTRACT.md §8). The detail goes only to the plugin's log on stderr.
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { buildServer, callTool } from "../../../packages/conversations/src/server.ts";
import { type ConversationStore, createStore } from "../../../packages/conversations/src/store.ts";

const SCOPE = { workspaceId: "ws_c0c0c0c0c0c0c0c0", ownerId: "usr_internal" };
const NOW = "2030-06-01T00:00:00.000Z";

let dir: string;
let logged: string[];
let stderr: ReturnType<typeof spyOn>;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "conversations-internal-"));
  // The data directory's `workspaces` is a file, so storage cannot be made under it.
  writeFileSync(join(dir, "workspaces"), "not a directory");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

afterEach(() => stderr?.mockRestore());

function captureStderr(): void {
  logged = [];
  stderr = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    logged.push(String(chunk));
    return true;
  });
}

describe("an internal failure", () => {
  test("a private tool answers internal_error with no path; the log has the detail", async () => {
    captureStderr();
    const result = await callTool(
      createStore(dir),
      "create",
      {},
      { principal: "host", ...SCOPE, now: NOW },
    );
    expect("isError" in result && result.isError).toBe(true);
    const text = (result as { content: Array<{ text: string }> }).content[0]?.text ?? "";
    expect(JSON.parse(text).code).toBe("internal_error");
    expect(text).not.toContain(dir);
    expect(text).not.toContain("/");
    expect(logged.join("")).toContain(dir);
  });

  test("a public tool answers internal_error with no path; the log has the detail", async () => {
    const failing = `ENOTDIR: not a directory, scandir '${join(dir, "workspaces")}'`;
    const store = {
      ...createStore(dir),
      list: async () => {
        throw new Error(failing);
      },
    } as ConversationStore;
    captureStderr();
    const result = await callTool(store, "list", {}, { principal: "person", ...SCOPE, now: NOW });
    expect("isError" in result && result.isError).toBe(true);
    const text = (result as { content: Array<{ text: string }> }).content[0]?.text ?? "";
    expect(JSON.parse(text).code).toBe("internal_error");
    expect(text).not.toContain(dir);
    expect(text).not.toContain("/");
    expect(logged.join("")).toContain(failing);
  });

  test("a screen that cannot be read answers a JSON-RPC error with no path; the log has the detail", async () => {
    // A directory where the screen file should be: it exists, and reading it fails.
    const screenPath = join(dir, "screen-is-a-directory");
    mkdirSync(screenPath, { recursive: true });
    const server = buildServer({ store: createStore(dir), screenPath });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "internal-error-test", version: "1.0.0" });
    await client.connect(clientTransport);
    captureStderr();
    let message = "";
    try {
      await client.readResource({ uri: "ui://conversations/browser" });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    stderr.mockRestore();
    await client.close();
    expect(message).not.toBe("");
    expect(message).not.toContain(dir);
    expect(message).not.toContain("/");
    expect(logged.join("")).toContain("resources/read failed");
  });
});

/**
 * Storage that fails to read is an error, never absence: only a path that does not exist
 * reads as absent (CONTRACT.md §6, `internal_error`). The failures here are real
 * filesystem errors (a file where a directory should be, a directory where a file should
 * be), so they hold whoever runs the test.
 */
describe("an I/O failure is internal_error, never absence", () => {
  const ws = "ws_10e0101010101010";
  const owner = "usr_io";
  const ctx = (principal: "host" | "person") => ({
    principal,
    workspaceId: ws,
    ownerId: owner,
    now: NOW,
  });
  let root: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "conversations-io-"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const codeOf = (result: unknown) => {
    expect((result as { isError?: boolean }).isError).toBe(true);
    return JSON.parse((result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}")
      .code as string;
  };

  test("a partition that cannot be listed fails list and search, not an empty answer", async () => {
    const dir = join(root, "listing");
    mkdirSync(join(dir, "workspaces", ws, "conversations"), { recursive: true });
    writeFileSync(join(dir, "workspaces", ws, "conversations", owner), "not a directory");
    const store = createStore(dir);
    captureStderr();
    expect(codeOf(await callTool(store, "list", {}, ctx("person")))).toBe("internal_error");
    expect(codeOf(await callTool(store, "search", { query: "x" }, ctx("person")))).toBe(
      "internal_error",
    );
    expect(codeOf(await callTool(store, "stats", {}, ctx("person")))).toBe("internal_error");
  });

  test("a conversation that cannot be read fails get and events, not not_found or empty", async () => {
    const dir = join(root, "reading");
    const store = createStore(dir);
    const made = await callTool(store, "create", {}, ctx("host"));
    const id = (made.structuredContent as { conversation: { id: string } }).conversation.id;
    const file = join(dir, "workspaces", ws, "conversations", owner, `${id}.jsonl`);
    rmSync(file);
    mkdirSync(file);
    const fresh = createStore(dir);
    captureStderr();
    expect(codeOf(await callTool(fresh, "get", { id }, ctx("person")))).toBe("internal_error");
    expect(codeOf(await callTool(fresh, "events", { id }, ctx("host")))).toBe("internal_error");
    expect(codeOf(await callTool(fresh, "export", { id, format: "json" }, ctx("person")))).toBe(
      "internal_error",
    );
  });

  test("a conversation that does not exist is still absent", async () => {
    const store = createStore(join(root, "absent"));
    const id = "conv_0123456789abcdef";
    expect(codeOf(await callTool(store, "get", { id }, ctx("person")))).toBe(
      "conversation_not_found",
    );
    const page = await callTool(store, "events", { id }, ctx("host"));
    expect((page as { structuredContent: unknown }).structuredContent).toEqual({
      events: [],
      lastSeq: 0,
    });
  });
});
