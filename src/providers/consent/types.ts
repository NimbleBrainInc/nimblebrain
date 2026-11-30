/**
 * The run consents provider (ADR-0076, "Providers carry the infrastructure").
 *
 * A run that no person starts still acts for a person. Run consent is the
 * kernel's own record that a person, in a workspace, set up one piece of work
 * under a contract with the tools its runs may call
 * (`contracts/host-context/CONTEXT.md` §6). The kernel writes one after a
 * person's successful call to a consent-marked contract tool, and reads it
 * before every unattended run of that work. This file is the contract every
 * implementation is held to, and `test/helpers/run-consents-conformance.ts`
 * tests each rule stated here.
 *
 * ## Keys and values
 *
 * A record is named by its key, `(contract, workspaceId, subject)`: three
 * non-empty strings, opaque to the provider, compared exactly. Keys that differ
 * in any part never collide, however their parts are split
 * (`("a:b", "w", "c")` and `("a", "w", "b:c")` are two records).
 *
 * Its value is `{ ownerId, tools }`: the person the work's runs act as, and the
 * tool globs those runs may call, as the person stated them (order and
 * repeats kept). `ownerId` is non-empty; `tools` holds at least one entry, each
 * non-empty. A value that breaks a rule, or a key with an empty part, is
 * rejected and changes nothing.
 *
 * ## What an implementation needs
 *
 * A write replaces the record whole: a reader sees the record before or the
 * record after, never a mix. Two writes of one key settle on one of them, whole.
 * That needs only an atomic put per key; nothing orders writes across keys.
 */

/** What a run consent record is named by. */
export interface RunConsentKey {
  /** The contract the work is under (`ai.nimblebrain.tasks`). Non-empty. */
  contract: string;
  /** The workspace the work belongs to. Non-empty. */
  workspaceId: string;
  /** What the consent admits runs of, as the contract's marking names it (a task's id). Non-empty. */
  subject: string;
}

/** What a run consent record holds. */
export interface RunConsent {
  /** The person the work's runs act as. Non-empty. */
  ownerId: string;
  /** The tool globs the work's runs may call, as stated. At least one, each non-empty. */
  tools: string[];
}

export interface RunConsents {
  /**
   * Record `consent` for `key`, replacing any record there. Resolves once a
   * `get` from this instance (and, for a durable implementation, from one
   * opened again on the same store) returns it.
   *
   * Rejects a key with an empty part, an empty `ownerId`, and a `tools` that is
   * empty or holds an empty entry, changing nothing. The provider keeps its own
   * copy: changing `consent` after the call changes nothing it keeps.
   */
  put(key: RunConsentKey, consent: RunConsent): Promise<void>;

  /**
   * The record for `key`, or null when there is none. The value is the
   * caller's own copy, deep-equal to what the last settled `put` stored.
   * Rejects a key with an empty part.
   */
  get(key: RunConsentKey): Promise<RunConsent | null>;

  /**
   * Remove the record for `key`. Idempotent: a key with no record is already removed.
   * Rejects a key with an empty part.
   */
  delete(key: RunConsentKey): Promise<void>;

  /**
   * Remove every record whose `workspaceId` is `workspaceId`, under every
   * contract, and nothing else. Idempotent: a workspace with no records is
   * already removed. Rejects an empty `workspaceId`.
   */
  deleteWorkspace(workspaceId: string): Promise<void>;

  /**
   * Release what the provider holds. Idempotent. Every other method rejects
   * once it has been called. A durable implementation shows every record, as
   * it was, to a provider opened again on the same store; whether an
   * implementation is durable is its own to state.
   */
  close(): Promise<void>;

  /**
   * Whether more than one runtime process may use this provider's store at
   * once. One that says false serves one process only, so a deployment of
   * several runtime processes needs one that says true (ADR-0076).
   */
  readonly multiProcess: boolean;
}
