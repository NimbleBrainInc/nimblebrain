import { join } from "node:path";
import { log } from "../observability/log.ts";
import { createFilesystemRunConsents } from "../providers/consent/filesystem.ts";
import type { RunConsent, RunConsentKey, RunConsents } from "../providers/consent/types.ts";

/**
 * Run consent (`contracts/host-context/CONTEXT.md` §6): the kernel's own record
 * that a person, in a workspace, set up one piece of work under a contract with
 * the tools its runs may call. The bound-server transport writes a record after
 * a person's successful call to a consent-marked tool, before it releases the
 * answer (`src/plugins/bound-servers.ts`); the run worker looks it up before
 * every run (`run-worker.ts`). Records live in the `RunConsents` provider
 * (`src/providers/consent/`); nothing here names a contract.
 */

/** Where run consents live under the work directory: instance-level, never under a workspace. */
export const RUN_CONSENTS_DIR = "consent";

/**
 * The consent scopes this host knows (host-context §6): `definition` admits runs of the one
 * definition its subject names. Binding refuses a document whose marking names another.
 */
export const KNOWN_CONSENT_SCOPES: ReadonlySet<string> = new Set(["definition"]);

/**
 * How long a run whose work has no record waits for consent-marked calls in flight in its
 * workspace before it ends without one. A call's answer is held until its record is written,
 * so this bounds only a call the server never answers.
 */
export const CONSENT_WAIT_MS = 30_000;

/** Open the runtime's run consents. The filesystem implementation is the only one. */
export function openRunConsents(workDir: string): RunConsents {
  return createFilesystemRunConsents({ dir: join(workDir, RUN_CONSENTS_DIR) });
}

/**
 * The kernel's side of run consent over the provider: what the transport writes through and
 * what the run worker reads through.
 */
export interface RunConsentLedger {
  /**
   * A consent-marked call was sent in `workspaceId` under `contract`. Returns its settle,
   * which the transport calls once the call stops holding runs: after its record was written
   * or it was decided that none would be, before the answer is released, or when its caller
   * gives up on it. Calls after the first do nothing.
   */
  saving(contract: string, workspaceId: string): () => void;
  /**
   * Write a record, replacing one of the same owner. A record held by another owner means the
   * implementation answered one subject to two owners, which its contract forbids
   * (host-context §6): the host removes that record and writes none, so neither owner's work
   * runs as the other, and every run of the subject ends without consent until a record is
   * written again.
   */
  record(key: RunConsentKey, consent: RunConsent): Promise<void>;
  /**
   * The record for `key`. When there is none, wait for the consent-marked calls in flight
   * under its contract and workspace (a save's subject is known only from its answer, so
   * every one there), at most `CONSENT_WAIT_MS` or until `signal` aborts, and read again: a
   * run that races the save that created its work finds the record that save writes.
   */
  lookup(key: RunConsentKey, signal?: AbortSignal): Promise<RunConsent | null>;
}

export function createRunConsentLedger(
  consents: RunConsents,
  opts: { waitMs?: number } = {},
): RunConsentLedger {
  const waitMs = opts.waitMs ?? CONSENT_WAIT_MS;
  /** The settles still to come, per contract and workspace. */
  const inFlight = new Map<string, Set<Promise<void>>>();
  const scopeOf = (contract: string, workspaceId: string) =>
    JSON.stringify([contract, workspaceId]);

  return {
    saving(contract, workspaceId) {
      const scope = scopeOf(contract, workspaceId);
      let settle = () => {};
      const done = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const set = inFlight.get(scope) ?? new Set();
      set.add(done);
      inFlight.set(scope, set);
      let settled = false;
      return () => {
        if (settled) return;
        settled = true;
        set.delete(done);
        if (set.size === 0 && inFlight.get(scope) === set) inFlight.delete(scope);
        settle();
      };
    },
    async record(key, consent) {
      const held = await consents.get(key);
      if (held && held.ownerId !== consent.ownerId) {
        await consents.delete(key);
        log.warn("[run-consent] an implementation answered one subject to two owners; removed", {
          contract: key.contract,
        });
        return;
      }
      await consents.put(key, consent);
    },
    async lookup(key, signal) {
      const found = await consents.get(key);
      if (found) return found;
      const pending = inFlight.get(scopeOf(key.contract, key.workspaceId));
      if (!pending || pending.size === 0 || signal?.aborted) return null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let stop = () => {};
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
        stop = resolve;
        signal?.addEventListener("abort", stop, { once: true });
      });
      try {
        await Promise.race([Promise.all([...pending]), timeout]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
      }
      return consents.get(key);
    },
  };
}
