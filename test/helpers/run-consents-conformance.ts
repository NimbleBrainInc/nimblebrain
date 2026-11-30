import { describe, expect, test } from "bun:test";
import type { RunConsent, RunConsentKey, RunConsents } from "../../src/providers/consent/types.ts";

/**
 * The properties every `RunConsents` has, whatever store holds the records.
 *
 * Each test checks one rule from the doc comments in
 * `src/providers/consent/types.ts`, so an implementation that passes this suite
 * keeps the contract a consumer reads there. What belongs here: anything a
 * caller of the interface can observe. What does not: files, tables. Those stay
 * in the implementation's own tests.
 *
 * Durability across close and reopen is not every implementation's: one
 * declares it in `RunConsentsCapabilities`, and its cases are skipped by name
 * for one that lacks it.
 */
export interface RunConsentsHarness {
  consents: RunConsents;
  /** Close `consents` and open the store again. Required with `capabilities.durable`. */
  reopen?: () => Promise<RunConsents>;
  /** Close every instance the harness opened and remove the store. */
  cleanup: () => Promise<void>;
}

export interface RunConsentsCapabilities {
  /** The implementation keeps records across close and reopen; its harness provides `reopen`. */
  durable?: boolean;
}

const KEY: RunConsentKey = { contract: "ai.example.work", workspaceId: "ws-a", subject: "task-1" };
const CONSENT: RunConsent = { ownerId: "user-1", tools: ["files__*", "gmail__send"] };

async function rejects(promise: Promise<unknown>): Promise<void> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(Error);
}

export function describeRunConsentsConformance(
  label: string,
  open: () => Promise<RunConsentsHarness>,
  capabilities: RunConsentsCapabilities = {},
): void {
  async function withConsents(fn: (h: RunConsentsHarness) => Promise<void>): Promise<void> {
    const h = await open();
    try {
      await fn(h);
    } finally {
      await h.cleanup();
    }
  }

  describe(`${label} — RunConsents conformance`, () => {
    test("multiProcess is a boolean", () =>
      withConsents(async ({ consents }) => {
        expect(typeof consents.multiProcess).toBe("boolean");
      }));

    describe("get and put", () => {
      test("a key with no record reads null", () =>
        withConsents(async ({ consents }) => {
          expect(await consents.get(KEY)).toBeNull();
        }));

      test("a put is read back deep-equal, order and repeats kept", () =>
        withConsents(async ({ consents }) => {
          const consent = { ownerId: "user-1", tools: ["b__*", "a__*", "b__*"] };
          await consents.put(KEY, consent);
          expect(await consents.get(KEY)).toEqual(consent);
        }));

      test("a put replaces the record whole", () =>
        withConsents(async ({ consents }) => {
          await consents.put(KEY, CONSENT);
          const next = { ownerId: "user-2", tools: ["files__read"] };
          await consents.put(KEY, next);
          expect(await consents.get(KEY)).toEqual(next);
        }));

      test("keys that differ in any part are distinct records", () =>
        withConsents(async ({ consents }) => {
          const keys: RunConsentKey[] = [
            KEY,
            { ...KEY, contract: "ai.example.other" },
            { ...KEY, workspaceId: "ws-b" },
            { ...KEY, subject: "task-2" },
          ];
          for (const [i, key] of keys.entries()) {
            await consents.put(key, { ownerId: `user-${i}`, tools: [`t${i}`] });
          }
          for (const [i, key] of keys.entries()) {
            expect(await consents.get(key)).toEqual({ ownerId: `user-${i}`, tools: [`t${i}`] });
          }
        }));

      test("no split of a key's parts aliases another key", () =>
        withConsents(async ({ consents }) => {
          const a = { contract: "a:b", workspaceId: "w", subject: "c" };
          const b = { contract: "a", workspaceId: "w", subject: "b:c" };
          await consents.put(a, { ownerId: "o-a", tools: ["x"] });
          expect(await consents.get(b)).toBeNull();
          await consents.put(b, { ownerId: "o-b", tools: ["y"] });
          expect((await consents.get(a))?.ownerId).toBe("o-a");
        }));

      test("the stored copy is the provider's: changing what was put or got changes nothing", () =>
        withConsents(async ({ consents }) => {
          const consent = { ownerId: "user-1", tools: ["files__*"] };
          await consents.put(KEY, consent);
          consent.tools.push("gmail__*");
          const got = await consents.get(KEY);
          got?.tools.push("calendar__*");
          expect(await consents.get(KEY)).toEqual({ ownerId: "user-1", tools: ["files__*"] });
        }));

      test("two puts of one key settle on one of them, whole", () =>
        withConsents(async ({ consents }) => {
          const one = { ownerId: "user-1", tools: ["a"] };
          const two = { ownerId: "user-2", tools: ["b", "c"] };
          await Promise.all([consents.put(KEY, one), consents.put(KEY, two)]);
          expect([one, two]).toContainEqual((await consents.get(KEY)) as RunConsent);
        }));

      test("a key with an empty part is rejected, and nothing is written", () =>
        withConsents(async ({ consents }) => {
          for (const part of ["contract", "workspaceId", "subject"] as const) {
            const key = { ...KEY, [part]: "" };
            await rejects(consents.put(key, CONSENT));
            await rejects(consents.get(key));
          }
          expect(await consents.get(KEY)).toBeNull();
        }));

      test("an empty owner, no tools or an empty tool is rejected, and nothing is written", () =>
        withConsents(async ({ consents }) => {
          await consents.put(KEY, CONSENT);
          await rejects(consents.put(KEY, { ownerId: "", tools: ["a"] }));
          await rejects(consents.put(KEY, { ownerId: "user-9", tools: [] }));
          await rejects(consents.put(KEY, { ownerId: "user-9", tools: ["a", ""] }));
          expect(await consents.get(KEY)).toEqual(CONSENT);
        }));
    });

    describe("delete", () => {
      test("removes the one record, and nothing else", () =>
        withConsents(async ({ consents }) => {
          const other = { ...KEY, subject: "task-2" };
          await consents.put(KEY, CONSENT);
          await consents.put(other, CONSENT);
          await consents.delete(KEY);
          expect(await consents.get(KEY)).toBeNull();
          expect(await consents.get(other)).toEqual(CONSENT);
        }));

      test("is idempotent, and rejects a key with an empty part", () =>
        withConsents(async ({ consents }) => {
          await consents.delete(KEY);
          await consents.put(KEY, CONSENT);
          await consents.delete(KEY);
          await consents.delete(KEY);
          expect(await consents.get(KEY)).toBeNull();
          await rejects(consents.delete({ ...KEY, subject: "" }));
        }));
    });

    describe("deleteWorkspace", () => {
      test("removes every record of the workspace, under every contract, and nothing else", () =>
        withConsents(async ({ consents }) => {
          const other = { ...KEY, contract: "ai.example.other", subject: "s" };
          const elsewhere = { ...KEY, workspaceId: "ws-b" };
          for (const key of [KEY, other, elsewhere]) await consents.put(key, CONSENT);
          await consents.deleteWorkspace("ws-a");
          expect(await consents.get(KEY)).toBeNull();
          expect(await consents.get(other)).toBeNull();
          expect(await consents.get(elsewhere)).toEqual(CONSENT);
        }));

      test("is idempotent, and a workspace with no records is already removed", () =>
        withConsents(async ({ consents }) => {
          await consents.deleteWorkspace("ws-none");
          await consents.put(KEY, CONSENT);
          await consents.deleteWorkspace("ws-a");
          await consents.deleteWorkspace("ws-a");
          expect(await consents.get(KEY)).toBeNull();
        }));

      test("a record put after the delete stands", () =>
        withConsents(async ({ consents }) => {
          await consents.put(KEY, CONSENT);
          await consents.deleteWorkspace("ws-a");
          await consents.put(KEY, CONSENT);
          expect(await consents.get(KEY)).toEqual(CONSENT);
        }));

      test("an empty workspace id is rejected", () =>
        withConsents(async ({ consents }) => {
          await rejects(consents.deleteWorkspace(""));
        }));
    });

    describe("close", () => {
      test("is idempotent, and every other method rejects after it", () =>
        withConsents(async ({ consents }) => {
          await consents.close();
          await consents.close();
          await rejects(consents.put(KEY, CONSENT));
          await rejects(consents.get(KEY));
          await rejects(consents.delete(KEY));
          await rejects(consents.deleteWorkspace("ws-a"));
        }));

      const durable = capabilities.durable ? test : test.skip;
      durable("a durable store shows every record, as it was, when opened again", () =>
        withConsents(async ({ consents, reopen }) => {
          if (!reopen) throw new Error("a durable harness provides reopen");
          const removed = { ...KEY, workspaceId: "ws-gone" };
          await consents.put(KEY, CONSENT);
          await consents.put(removed, CONSENT);
          await consents.deleteWorkspace("ws-gone");
          const again = await reopen();
          expect(await again.get(KEY)).toEqual(CONSENT);
          expect(await again.get(removed)).toBeNull();
        }),
      );
    });
  });
}
