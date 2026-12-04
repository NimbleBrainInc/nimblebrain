/**
 * The kernel's run consent ledger (`src/runtime/run-consent.ts`): a lookup reads the provider,
 * and with no record waits for consent-marked calls in flight in the same contract and
 * workspace, so a run racing the save that created its work finds the record that save writes.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFilesystemRunConsents } from "../../../src/providers/consent/filesystem.ts";
import type { RunConsents } from "../../../src/providers/consent/types.ts";
import { createRunConsentLedger, openRunConsents } from "../../../src/runtime/run-consent.ts";

const KEY = { contract: "ai.example", workspaceId: "ws_a", ownerId: "u_1", subject: "task_1" };
const CONSENT = { tools: ["files__*"] };

let dir: string;
let consents: RunConsents;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nb-run-consent-ledger-"));
  consents = createFilesystemRunConsents({ dir });
});

afterEach(async () => {
  await consents.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("the run consent ledger", () => {
  test("a recorded consent is read back", async () => {
    const ledger = createRunConsentLedger(consents);
    await ledger.record(KEY, CONSENT);
    expect(await ledger.lookup(KEY)).toEqual(CONSENT);
  });

  test("a record replaces the owner's own; two owners sharing a subject hold independent records", async () => {
    const ledger = createRunConsentLedger(consents);
    const theirs = { ...KEY, ownerId: "u_2" };
    await ledger.record(KEY, CONSENT);
    await ledger.record(theirs, { tools: ["mail__*"] });
    expect(await ledger.lookup(KEY)).toEqual(CONSENT);
    expect(await ledger.lookup(theirs)).toEqual({ tools: ["mail__*"] });
    await ledger.record(KEY, { tools: ["calendar__*"] });
    expect(await ledger.lookup(KEY)).toEqual({ tools: ["calendar__*"] });
    expect(await ledger.lookup(theirs)).toEqual({ tools: ["mail__*"] });
    expect(await ledger.lookup({ ...KEY, ownerId: "u_3" })).toBeNull();
  });

  test("with nothing in flight, no record answers null at once (a crash before the write)", async () => {
    const ledger = createRunConsentLedger(consents, { waitMs: 60_000 });
    const started = Date.now();
    expect(await ledger.lookup(KEY)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("a run racing a create waits for the save in flight, then finds its record", async () => {
    const ledger = createRunConsentLedger(consents, { waitMs: 60_000 });
    const settle = ledger.saving(KEY.contract, KEY.workspaceId);
    const found = ledger.lookup(KEY);
    let done = false;
    void found.then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(done).toBe(false);
    await ledger.record(KEY, CONSENT);
    settle();
    expect(await found).toEqual(CONSENT);
  });

  test("a save that records nothing ends the wait with no record", async () => {
    const ledger = createRunConsentLedger(consents, { waitMs: 60_000 });
    const settle = ledger.saving(KEY.contract, KEY.workspaceId);
    const found = ledger.lookup(KEY);
    settle();
    settle();
    expect(await found).toBeNull();
  });

  test("a save in another workspace or contract is not waited for", async () => {
    const ledger = createRunConsentLedger(consents, { waitMs: 60_000 });
    ledger.saving(KEY.contract, "ws_b");
    ledger.saving("ai.other", KEY.workspaceId);
    expect(await ledger.lookup(KEY)).toBeNull();
  });

  test("a save that never answers is waited for at most the bound", async () => {
    const ledger = createRunConsentLedger(consents, { waitMs: 20 });
    ledger.saving(KEY.contract, KEY.workspaceId);
    expect(await ledger.lookup(KEY)).toBeNull();
  });

  test("a stop signal ends the wait for a save in flight", async () => {
    const ledger = createRunConsentLedger(consents, { waitMs: 60_000 });
    ledger.saving(KEY.contract, KEY.workspaceId);
    const stopping = new AbortController();
    const found = ledger.lookup(KEY, stopping.signal);
    stopping.abort();
    expect(await found).toBeNull();
  });

  test("the runtime's consents live under <workDir>/consent", async () => {
    const opened = openRunConsents(dir);
    await opened.put(KEY, CONSENT);
    await opened.close();
    const again = createFilesystemRunConsents({ dir: join(dir, "consent") });
    expect(await again.get(KEY)).toEqual(CONSENT);
    await again.close();
  });
});
