import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Run grants (`contracts/host-context/CONTEXT.md` §6): the host's signed record
 * that a person, in a workspace, set up one piece of work under a contract, with
 * the tools it may call, that will run as them with nobody present.
 *
 * A grant is `v1.<claims>.<signature>`: `claims` the base64url JSON
 * `{ "c": contract, "w": workspaceId, "o": ownerId, "g": grantScope, "s": subject,
 * "r": revision, "t": tools }` (`tools` sorted and unique, since the grant signs a set), `signature`
 * the base64url HMAC-SHA256 of `v1.<claims>` under the installation's grant key.
 * The format is the host's; a plugin stores it verbatim and never reads it.
 *
 * One key signs and verifies. Replacing it (deleting the credential, so the next
 * boot mints another) makes every stored grant fail `grant_invalid` until a
 * grant-marked call issues a new one, which is what the contracts say a key
 * change does. Membership is checked at every run, so a grant needs no expiry.
 *
 * A leaf on purpose: the key is read from the credential store at the
 * composition root (`Runtime.start`), so this module imports nothing.
 */

/** The instance-scope credential-store key that holds the grant key, minted on first boot. */
export const RUN_GRANT_KEY_CREDENTIAL = "nimblebrain.run_grant_key";

const VERSION = "v1";

/**
 * The grant scopes this host knows (host-context §6): `definition` admits runs of the one
 * definition its subject names. A grant naming any other scope admits nothing.
 */
export const KNOWN_GRANT_SCOPES: ReadonlySet<string> = new Set(["definition"]);

/** The claims a grant carries. */
export interface RunGrantClaims {
  contract: string;
  workspaceId: string;
  ownerId: string;
  /** What the grant admits: `definition` in version 1. */
  grantScope: string;
  /** The id of what the grant admits runs of (a task's id). */
  subject: string;
  /** The subject's revision when the grant was issued: the save it was issued for. */
  revision: number;
  /** The tool globs those runs are narrowed to, as a set: sorted, each once. */
  tools: string[];
}

export interface RunGrants {
  /** A grant for the claims. */
  sign(claims: RunGrantClaims): string;
  /**
   * The claims of a grant whose signature is this key's and whose claims are well formed;
   * null otherwise. Whether they cover a run (contract, workspace, scope, subject, tools,
   * membership) is the caller's check.
   */
  verify(grant: string): RunGrantClaims | null;
}

/** A tool list as the set a grant signs: sorted, each entry once. */
export function toolSet(tools: readonly string[]): string[] {
  return [...new Set(tools)].sort();
}

/** Whether two tool lists are the same set. */
export function sameToolSet(a: readonly string[], b: readonly string[]): boolean {
  const left = toolSet(a);
  const right = toolSet(b);
  return left.length === right.length && left.every((tool, i) => tool === right[i]);
}

/** A fresh grant key, as the credential store holds it (base64url, 32 bytes). */
export function newRunGrantKey(): string {
  return randomBytes(32).toString("base64url");
}

const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** The claims a decoded payload names, or null when any is missing or of the wrong type. */
function claimsOf(value: unknown): RunGrantClaims | null {
  const { c, w, o, g, s, r, t } = (value ?? {}) as Record<string, unknown>;
  if (!isText(c) || !isText(w) || !isText(o) || !isText(g) || !isText(s)) return null;
  if (typeof r !== "number" || !Number.isInteger(r) || r < 0) return null;
  if (!Array.isArray(t) || t.length === 0 || !t.every(isText)) return null;
  return {
    contract: c,
    workspaceId: w,
    ownerId: o,
    grantScope: g,
    subject: s,
    revision: r,
    tools: t,
  };
}

/** Grants signed and verified under `key` (the credential's base64url value). */
export function createRunGrants(key: string): RunGrants {
  const secret = Buffer.from(key, "base64url");
  if (secret.length < 32) throw new Error(`${RUN_GRANT_KEY_CREDENTIAL} holds fewer than 32 bytes`);
  const mac = (payload: string) => createHmac("sha256", secret).update(payload).digest();
  return {
    sign({ contract, workspaceId, ownerId, grantScope, subject, revision, tools }) {
      const claims = Buffer.from(
        JSON.stringify({
          c: contract,
          w: workspaceId,
          o: ownerId,
          g: grantScope,
          s: subject,
          r: revision,
          t: toolSet(tools),
        }),
      ).toString("base64url");
      const payload = `${VERSION}.${claims}`;
      return `${payload}.${mac(payload).toString("base64url")}`;
    },
    verify(grant) {
      const parts = grant.split(".");
      if (parts.length !== 3 || parts[0] !== VERSION) return null;
      const [, claims = "", signature = ""] = parts;
      const given = Buffer.from(signature, "base64url");
      const want = mac(`${VERSION}.${claims}`);
      if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
      try {
        return claimsOf(JSON.parse(Buffer.from(claims, "base64url").toString("utf-8")));
      } catch {
        return null;
      }
    },
  };
}
