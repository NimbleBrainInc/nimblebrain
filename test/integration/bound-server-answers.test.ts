/**
 * The kernel holds a contract server's answers to the contract, whoever implements
 * it (`BoundServer.call`, `src/plugins/contract-answers.ts`). Each default binding is
 * started on a scripted server that checks nothing, so what fails here fails at the
 * host's boundary.
 *
 * - An answer outside the tool's output schema is refused as `answer_invalid` and
 *   surfaces as a failed call: conversations `events`, files `resolve` and
 *   `begin_upload`, tasks `offer_event` (a notice past the 200/2000 bounds),
 *   conversations `create` (no `lastSeq`), and `delete_workspace` (a count that is
 *   not a non-negative integer, or a kind the contract does not name).
 * - `events` pages whose seqs repeat or skip fail the read instead of looping.
 * - `resolve` entries that name another URI, or the asked ones in another order, fail.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createContractConversations } from "../../src/conversation/contract-store.ts";
import type { EventSink } from "../../src/engine/types.ts";
import { createFilesHost } from "../../src/files/host.ts";
import {
  type BoundServer,
  startBoundServers,
  stopBoundServers,
} from "../../src/plugins/bound-servers.ts";
import { ANSWER_INVALID } from "../../src/plugins/contract-answers.ts";
import { checkConfiguredPlugins, type ResolvedPlugins } from "../../src/plugins/index.ts";
import type { RunConsentLedger } from "../../src/runtime/run-consent.ts";
import { SCRIPTED_ANSWERS_ENV, type ScriptedAnswers } from "../helpers/scripted-contract-server.ts";

const CONVERSATIONS = "ai.nimblebrain.conversations";
const FILES = "ai.nimblebrain.files";
const TASKS = "ai.nimblebrain.tasks";
const SCRIPT = resolve(import.meta.dir, "../helpers/scripted-contract-server.ts");
const SCOPE = { workspaceId: "ws-a", ownerId: "user-a" };
/** Longer than any refused read takes; a read that loops outlives it. */
const LOOP_GUARD_MS = 5_000;

const sink: EventSink = { emit() {} };
const consents: RunConsentLedger = {
  saving: () => () => {},
  record: async () => {},
  lookup: async () => null,
};

const event = (n: number) => ({ ts: "2026-01-01T00:00:00Z", type: "com.example.note", n });
const row = (seq: number) => ({ seq, event: event(seq) });
const notice = (over: Record<string, unknown> = {}) => ({
  id: "n-1",
  title: "A notice",
  body: "",
  level: "info",
  ...over,
});
const fileRecord = (id: string) => ({
  id,
  filename: "a.txt",
  mimeType: "text/plain",
  kind: "document",
  size: 1,
  tags: [],
  source: "chat",
  conversationId: null,
  runId: null,
  createdAt: "2026-01-01T00:00:00Z",
  description: null,
  folderId: null,
});
const CREATED = {
  id: "conv_0123456789abcdef",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  title: null,
  lastModel: null,
};
const found = (uri: string) => ({
  uri,
  found: true,
  file: fileRecord(uri.slice("files://".length)),
  download: { url: "http://127.0.0.1:1/d", expiresAt: "2026-01-01T00:05:00Z" },
});

/**
 * What each contract's scripted server answers, tool by tool, in call order: the
 * tests below make their calls in this order.
 */
const SCRIPTS: Record<string, ScriptedAnswers> = {
  [CONVERSATIONS]: {
    create: [
      // Outside the schema: no `lastSeq`.
      { conversation: CREATED },
      { conversation: CREATED, lastSeq: 1 },
    ],
    events: [
      // Outside the schema: a seq that is no integer.
      { events: [{ seq: "1", event: event(1) }], lastSeq: 1 },
      // Inside it, but the second page repeats seq 2 where 3 is next.
      { events: [row(1), row(2)], lastSeq: 4 },
      { events: [row(2)], lastSeq: 4 },
      // Inside it; the page skips seq 2.
      { events: [row(1), row(3)], lastSeq: 3 },
      // Consecutive from afterSeq + 1, through lastSeq.
      { events: [row(1), row(2)], lastSeq: 3 },
      { events: [row(3)], lastSeq: 3 },
    ],
  },
  [FILES]: {
    resolve: [
      // Outside the schema: an entry with no `found`.
      { files: [{ uri: "files://a" }] },
      // Inside it, but another URI than the one asked.
      { files: [found("files://b")] },
      // Inside it, the URIs asked in another order.
      { files: [{ uri: "files://b", found: false }, found("files://a")] },
      // Inside it, one entry for two URIs.
      { files: [found("files://a")] },
      // The URIs asked, in order.
      { files: [found("files://a"), { uri: "files://b", found: false }] },
    ],
    begin_upload: [
      // Outside the schema: the method is not PUT.
      {
        uploadId: "u-1",
        url: "http://127.0.0.1:1/u",
        method: "POST",
        headers: {},
        expiresAt: "2026-01-01T00:05:00Z",
      },
    ],
  },
  [TASKS]: {
    delete_workspace: [
      // Outside the schema: a negative count, then a kind tasks does not name.
      { removed: { tasks: -1, runs: 0, batches: 0 } },
      { removed: { tasks: 1, runs: 0, batches: 0, conversations: 2 } },
      { removed: { tasks: 1, runs: 0, batches: 0 } },
    ],
    offer_event: [
      // Outside the schema: a notice title past 200 characters, then a body past 2000.
      { accepted: true, notices: [notice({ title: "t".repeat(201) })] },
      { accepted: true, notices: [notice({ body: "b".repeat(2001) })] },
      { accepted: true, notices: [notice()] },
    ],
  },
};

let workDir = "";
let bound: Map<string, BoundServer>;

/** The default plugins, each contract's server replaced by the scripted one with its script. */
function scriptedDefaults(): ResolvedPlugins {
  workDir = mkdtempSync(join(tmpdir(), "nb-bound-answers-"));
  // Datasets is left out: its binding needs the runtime's loader, and no case here scripts it.
  const resolved = checkConfiguredPlugins({ datasets: false }, { workDir }) as ResolvedPlugins;
  for (const binding of resolved.bindings) {
    const server = resolved.plugins.find((p) => p.name === binding.plugin)?.servers[binding.server];
    if (!server) throw new Error(`no server for ${binding.contract}`);
    server.spec = {
      type: "stdio",
      command: process.execPath,
      args: ["--no-env-file", SCRIPT],
      env: { [SCRIPTED_ANSWERS_ENV]: JSON.stringify(SCRIPTS[binding.contract] ?? {}) },
      cwd: workDir,
    };
  }
  return resolved;
}

function server(contract: string): BoundServer {
  const s = bound.get(contract);
  if (!s) throw new Error(`${contract} is not bound`);
  return s;
}

/** `promise`, or a rejection naming a loop when it outlives {@link LOOP_GUARD_MS}. */
function guarded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const loop = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the read did not end")), LOOP_GUARD_MS);
  });
  return Promise.race([promise, loop]).finally(() => clearTimeout(timer));
}

beforeAll(async () => {
  bound = await startBoundServers(scriptedDefaults(), sink, new Map(), consents);
}, 30_000);

afterAll(async () => {
  if (bound) await stopBoundServers(bound);
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

const refused = { code: ANSWER_INVALID };

const OFFER = {
  taskId: "task-1",
  event: {
    id: "e-1",
    source: "s",
    name: "n",
    level: "info",
    title: "T",
    receivedAt: "2026-01-01T00:00:00Z",
  },
};

describe("an answer outside its schema is refused at the boundary, as a failed call", () => {
  it("conversations events", async () => {
    await expect(server(CONVERSATIONS).call("events", { id: "c" }, SCOPE)).rejects.toMatchObject(
      refused,
    );
  });

  it("files resolve", async () => {
    const files = createFilesHost(server(FILES));
    await expect(files.resolve(SCOPE, ["files://a"])).rejects.toMatchObject(refused);
  });

  it("files begin_upload", async () => {
    const files = createFilesHost(server(FILES));
    await expect(
      files.beginUpload(SCOPE, {
        filename: "a.txt",
        mimeType: "text/plain",
        size: 1,
        source: "chat",
      }),
    ).rejects.toMatchObject(refused);
  });

  it("tasks offer_event: notices keep the 200/2000 bounds", async () => {
    const tasks = server(TASKS);
    await expect(tasks.call("offer_event", OFFER, SCOPE)).rejects.toMatchObject(refused);
    await expect(tasks.call("offer_event", OFFER, SCOPE)).rejects.toMatchObject(refused);
    await expect(tasks.call("offer_event", OFFER, SCOPE)).resolves.toEqual({
      accepted: true,
      notices: [notice()],
    });
  });
});

describe("the private tools' answer shapes are held at the boundary", () => {
  it("conversations create answers the conversation and its lastSeq", async () => {
    const conversations = server(CONVERSATIONS);
    await expect(conversations.call("create", {}, SCOPE)).rejects.toMatchObject(refused);
    await expect(conversations.call("create", {}, SCOPE)).resolves.toMatchObject({ lastSeq: 1 });
  });

  it("delete_workspace answers { removed: { <kind>: integer ≥ 0 } } for its own kinds", async () => {
    const tasks = server(TASKS);
    const scope = { workspaceId: SCOPE.workspaceId };
    await expect(tasks.call("delete_workspace", {}, scope)).rejects.toMatchObject(refused);
    await expect(tasks.call("delete_workspace", {}, scope)).rejects.toMatchObject(refused);
    await expect(tasks.call("delete_workspace", {}, scope)).resolves.toEqual({
      removed: { tasks: 1, runs: 0, batches: 0 },
    });
  });
});

describe("events pages must advance", () => {
  const store = () =>
    createContractConversations(
      (tool, args, scope) => server(CONVERSATIONS).call(tool, args, scope),
      {
        assertWorkspace: () => {},
      },
    ).forScope(SCOPE);

  it("a page that repeats a seq fails the read, never loops", async () => {
    await expect(guarded(store().readEvents("c"))).rejects.toMatchObject(refused);
  });

  it("a page that skips a seq fails the read", async () => {
    await expect(guarded(store().readEvents("c"))).rejects.toMatchObject(refused);
  });

  it("consecutive pages through lastSeq are read whole", async () => {
    const events = await guarded(store().readEvents("c"));
    expect(events.map((e) => (e as { n?: number }).n)).toEqual([1, 2, 3]);
  });
});

describe("resolve answers the URIs asked, position by position", () => {
  it("refuses another URI, another order, or another count; takes the ones asked", async () => {
    const files = createFilesHost(server(FILES));
    await expect(files.resolve(SCOPE, ["files://a"])).rejects.toMatchObject(refused);
    await expect(files.resolve(SCOPE, ["files://a", "files://b"])).rejects.toMatchObject(refused);
    await expect(files.resolve(SCOPE, ["files://a", "files://b"])).rejects.toMatchObject(refused);
    const answers = await files.resolve(SCOPE, ["files://a", "files://b"]);
    expect(answers.map((a) => [a.uri, a.found])).toEqual([
      ["files://a", true],
      ["files://b", false],
    ]);
  });
});
