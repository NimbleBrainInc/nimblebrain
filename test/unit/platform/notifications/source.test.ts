/**
 * The notifications door is walled to ONE workspace.
 *
 * Notifications are workspace-owned, so every read and every mark resolves
 * inside exactly one workspace — `RequestContext.workspaceId`, set by the door
 * the request came through, exactly as it works for `conversations__*` and
 * `files__*` (see `conversations-workspace-scope.test.ts`).
 *
 * The property that matters: the workspace is AMBIENT and validated, never a
 * coordinate the caller supplies. A caller that omits it gets a denial, not a
 * cross-workspace read; and an id that is real in another workspace marks
 * nothing here.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoopEventSink } from "../../../../src/adapters/noop-events.ts";
import type { ConnectorLifecycleManager } from "../../../../src/connectors/runtime/lifecycle.ts";
import { parseNotificationEnvelope } from "../../../../src/notifications/envelope.ts";
import { resolvePollConfig } from "../../../../src/notifications/poll-config.ts";
import { NotificationStore } from "../../../../src/notifications/store.ts";
import { createNotificationsSource } from "../../../../src/platform/notifications/source.ts";
import {
  NotificationsListInput,
  type NotificationsListOutput,
  NotificationsMarkReadInput,
  type NotificationsMarkReadOutput,
} from "../../../../src/platform/schemas/notifications.ts";
import type { ToolResult } from "../../../../src/run/types.ts";
import { runWithRequestContext } from "../../../../src/runtime/request-context.ts";
import type { Runtime } from "../../../../src/runtime/runtime.ts";
import type { McpSource } from "../../../../src/tools/mcp-source.ts";
import { WorkspaceContext } from "../../../../src/workspace/context.ts";
import { WorkspaceStore } from "../../../../src/workspace/workspace-store.ts";
import { makeIdentity } from "../../../helpers/identity.ts";
import { stub } from "../../../helpers/stub.ts";
import { seedWorkspaceRoot } from "../../../helpers/test-workspace.ts";

const OWNER_ID = "usr_test";
const WS_A = "ws_aaaaaaaaaaaaaaaa";
const WS_B = "ws_bbbbbbbbbbbbbbbb";

let workDir: string;
let source: McpSource;

function storeFor(wsId: string): NotificationStore {
  return new NotificationStore(new WorkspaceContext({ wsId, workDir }), {
    eventSink: new NoopEventSink(),
  });
}

/** Write one fixture into a workspace's inbox, the way the poller will. */
function seed(wsId: string, source_: string, eventId: string, extra: Record<string, unknown> = {}) {
  const envelope = parseNotificationEnvelope({
    eventId,
    name: "domain.active",
    timestamp: "2026-09-01T18:42:10Z",
    data: { workspace: wsId },
    ...extra,
  });
  if (!envelope) throw new Error("fixture did not parse");
  return storeFor(wsId).append(source_, envelope).item;
}

/**
 * The Runtime surface this source reaches at construction.
 *
 * Beyond the store it reads, the factory also builds the poller and the route
 * dispatcher — so the stub has to answer what those need to exist. With no
 * lifecycle instances there is nothing to poll and no workspace holds a route,
 * which is what these tests want: they are about the tool door, and the loops
 * are exercised in `notifications/poller.test.ts` and
 * `notifications/routes.test.ts`.
 */
function makeRuntime(): Runtime {
  return stub<Runtime>({
    getNotificationStore: (wsId: string) => storeFor(wsId),
    getWorkspaceStore: () => new WorkspaceStore(workDir),
    getCurrentIdentity: () => makeIdentity({ id: OWNER_ID }),
    resolveRequestUserId: (identity?: { id: string }) => identity?.id ?? OWNER_ID,
    dispatchUnattended: async () => ({ outcome: "ok" }),
    getLifecycle: () => stub<ConnectorLifecycleManager>({ getInstances: () => [] }),
    getNotificationsDeclaration: async () => undefined,
    getNotificationsPollConfig: () => resolvePollConfig(),
  });
}

/** Run a notifications tool with `wsId` as the request's bound workspace. */
function exec(
  tool: string,
  args: Record<string, unknown>,
  wsId: string | undefined,
): Promise<ToolResult> {
  return runWithRequestContext(
    { identity: makeIdentity({ id: OWNER_ID }), ...(wsId ? { workspaceId: wsId } : {}) },
    () => source.execute(tool, args),
  );
}

function payload<T>(result: ToolResult): T {
  const first = result.content[0];
  if (first?.type !== "text") throw new Error("expected a text block");
  return JSON.parse(first.text) as T;
}

beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), "nb-notify-source-"));
  seedWorkspaceRoot(workDir, WS_A);
  seedWorkspaceRoot(workDir, WS_B);
  source = createNotificationsSource(makeRuntime(), new NoopEventSink());
  await source.start();
  // List first, as the engine does: the SDK client validates a result against
  // its tool's output schema only once it holds the `tools/list` that declares it.
  await source.tools();
});

afterEach(async () => {
  await source.stop();
  rmSync(workDir, { recursive: true, force: true });
});

describe("the door exposes no workspace coordinate", () => {
  // The guard against reintroducing the bug rather than the bug's effect: as
  // soon as `workspaceId` is on the input schema, a caller can name another
  // workspace — or omit it, which is what produced a full-tenant read on the
  // conversations door.
  test("neither input schema has a workspaceId", () => {
    expect(Object.keys(NotificationsListInput.properties)).not.toContain("workspaceId");
    expect(Object.keys(NotificationsMarkReadInput.properties)).not.toContain("workspaceId");
  });

  test("no workspace in scope denies rather than guessing", async () => {
    seed(WS_A, "acme", "a1");
    const result = await exec("list", {}, undefined);
    expect(result.isError).toBe(true);
    expect(payload<{ error: string }>(result).error).toContain("no workspace in scope");
  });
});

describe("list", () => {
  test("returns only the bound workspace's items, newest first", async () => {
    seed(WS_A, "acme", "a1");
    seed(WS_A, "acme", "a2");
    seed(WS_B, "acme", "b1");

    const a = payload<NotificationsListOutput>(await exec("list", {}, WS_A));
    expect(a.notifications.map((n) => n.id)).toEqual(["acme:a2", "acme:a1"]);
    expect(a.cursor).toBe(2);

    const b = payload<NotificationsListOutput>(await exec("list", {}, WS_B));
    expect(b.notifications.map((n) => n.id)).toEqual(["acme:b1"]);
  });

  test("projects the presentation and forwards `data` verbatim", async () => {
    seed(WS_A, "acme", "a1", {
      _meta: {
        "ai.nimblebrain/notification": {
          level: "attention",
          title: "acme-outreach.test is active",
          subject: "acme-outreach.test",
          body: "DNS propagated.",
          link: { resource: "acme://campaigns/1" },
        },
      },
    });
    const out = payload<NotificationsListOutput>(await exec("list", {}, WS_A));
    expect(out.notifications[0]).toMatchObject({
      id: "acme:a1",
      seq: 1,
      source: "acme",
      name: "domain.active",
      level: "attention",
      title: "acme-outreach.test is active",
      subject: "acme-outreach.test",
      body: "DNS propagated.",
      link: { resource: "acme://campaigns/1" },
      data: { workspace: WS_A },
    });
  });

  test("an item with a clamped level, delivery records, and read state passes its output schema", async () => {
    const envelope = parseNotificationEnvelope({
      eventId: "a1",
      name: "domain.active",
      timestamp: "2026-09-01T18:42:10Z",
      data: { workspace: WS_A },
      _meta: { "ai.nimblebrain/notification": { level: "attention", title: "Active" } },
    });
    if (!envelope) throw new Error("fixture did not parse");
    const store = storeFor(WS_A);
    store.append("acme", envelope, "info");
    const ref = { source: "acme", eventId: "a1" };
    store.recordDeliveries(ref, [
      {
        routeId: "rt_1",
        target: "slack__post",
        index: 0,
        kind: "tool",
        attempts: 3,
        lastError: "timeout",
        outcome: "pending",
        classification: "timeout",
        updatedAt: "2026-09-01T18:43:00Z",
        nextAttemptAt: "2026-09-01T18:48:00Z",
      },
      {
        routeId: "rt_1",
        target: "digest",
        index: 1,
        kind: "agent",
        attempts: 1,
        outcome: "delivered",
        updatedAt: "2026-09-01T18:43:00Z",
      },
    ]);
    store.markRead([ref], OWNER_ID);

    // The client validates the result against `list`'s output schema; a
    // mismatch comes back as an error result.
    const result = await exec("list", {}, WS_A);
    expect(result.isError).toBeFalsy();
    const [item] = payload<NotificationsListOutput>(result).notifications;
    expect(item).toMatchObject({ level: "attention", effectiveLevel: "info", readBy: OWNER_ID });
    expect(item?.deliveries?.map((d) => d.outcome)).toEqual(["pending", "delivered"]);
  });

  test("a `since` that is not an instant is refused, not read as no filter", async () => {
    seed(WS_A, "acme", "e1");
    const result = await exec("list", { since: "last tuesday" }, WS_A);
    expect(result.isError).toBe(true);
    expect(payload<{ error: string }>(result).error).toContain("since");
  });

  test("an empty inbox returns no cursor", async () => {
    const out = payload<NotificationsListOutput>(await exec("list", {}, WS_A));
    expect(out.notifications).toEqual([]);
    expect(out.cursor).toBeUndefined();
  });
});

describe("order is what makes the cursor a pager", () => {
  // The replay the SSE stream cannot do: a client that was away walks forward
  // through what it missed, one page at a time, from the cursor it holds.
  test("ascending pages forward from the returned cursor", async () => {
    for (const id of ["a1", "a2", "a3"]) seed(WS_A, "acme", id);

    const first = payload<NotificationsListOutput>(
      await exec("list", { order: "asc", limit: 2 }, WS_A),
    );
    expect(first.notifications.map((n) => n.seq)).toEqual([1, 2]);
    expect(first.cursor).toBe(2);

    const second = payload<NotificationsListOutput>(
      await exec("list", { order: "asc", limit: 2, after: first.cursor }, WS_A),
    );
    expect(second.notifications.map((n) => n.seq)).toEqual([3]);
  });

  test("descending is the default and returns the newest page", async () => {
    for (const id of ["a1", "a2", "a3"]) seed(WS_A, "acme", id);
    const out = payload<NotificationsListOutput>(await exec("list", { limit: 2 }, WS_A));
    expect(out.notifications.map((n) => n.seq)).toEqual([3, 2]);
    expect(out.cursor).toBe(3);
  });

  test("ascending stays inside the bound workspace", async () => {
    seed(WS_A, "acme", "a1");
    seed(WS_B, "acme", "b1");
    const out = payload<NotificationsListOutput>(await exec("list", { order: "asc" }, WS_A));
    expect(out.notifications.map((n) => n.id)).toEqual(["acme:a1"]);
  });
});

describe("mark_read by filter", () => {
  test("marks every match in the bound workspace only, and answers with a count", async () => {
    for (let i = 0; i < 120; i++) seed(WS_A, "acme", `a${i}`);
    seed(WS_B, "acme", "b1");
    const list = payload<NotificationsListOutput>(await exec("list", { limit: 1 }, WS_A));
    expect(list.unreadMatching).toBe(120);

    const result = await exec("mark_read", { matching: { through: list.cursor } }, WS_A);
    expect(payload<NotificationsMarkReadOutput>(result)).toEqual({ markedCount: 120 });
    expect(storeFor(WS_A).unreadCount()).toBe(0);
    expect(storeFor(WS_B).unreadCount()).toBe(1);
  });

  test("refuses both forms, neither, no cutoff, and a `since` that is not an instant", async () => {
    seed(WS_A, "acme", "a1");
    for (const args of [
      {},
      { ids: ["acme:a1"], matching: { through: 1 } },
      { matching: {} },
      { matching: { through: 1, since: "last tuesday" } },
    ]) {
      expect((await exec("mark_read", args, WS_A)).isError).toBe(true);
    }
    expect(storeFor(WS_A).unreadCount()).toBe(1);
  });

  test("refuses a filter it would ignore, rather than marking everything", async () => {
    seed(WS_A, "acme", "a1");
    seed(WS_A, "beta", "b1");
    for (const args of [
      { matching: { through: 2, app: "acme" } },
      { matching: { through: 2, after: 1 } },
      { matching: { through: 2, source: "" } },
      { matching: { through: 2 }, source: "acme" },
    ]) {
      expect((await exec("mark_read", args, WS_A)).isError).toBe(true);
    }
    expect(storeFor(WS_A).unreadCount()).toBe(2);
  });
});

describe("mark_read fails closed across the wall", () => {
  test("an id from another workspace marks nothing and is reported skipped", async () => {
    seed(WS_A, "acme", "a1");
    seed(WS_B, "acme", "b1");

    const out = payload<NotificationsMarkReadOutput>(
      await exec("mark_read", { ids: ["acme:b1"] }, WS_A),
    );
    expect(out.marked).toEqual([]);
    expect(out.skipped).toEqual(["acme:b1"]);
    expect(storeFor(WS_B).list()[0]?.readAt).toBeUndefined();
  });

  test("an id in the bound workspace is marked", async () => {
    seed(WS_A, "acme", "a1");
    const out = payload<NotificationsMarkReadOutput>(
      await exec("mark_read", { ids: ["acme:a1", "acme:missing", "not-an-id"] }, WS_A),
    );
    expect(out.marked).toEqual(["acme:a1"]);
    expect(out.skipped).toEqual(["acme:missing", "not-an-id"]);
    expect(storeFor(WS_A).list()[0]?.readAt).toBeDefined();
  });
});

describe("the tool surface frames its content as data", () => {
  test("list says returned content is untrusted connector data, not instruction", async () => {
    const tools = await source.tools();
    const list = tools.find((t) => t.name === "notifications__list");
    expect(list?.description).toContain("untrusted");
    expect(list?.description?.toLowerCase()).toContain("never followed");
  });
});
