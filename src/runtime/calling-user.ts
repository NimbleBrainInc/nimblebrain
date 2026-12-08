import type { CallingUserResolver, MintUser } from "../oauth/tenant-key-mint.ts";
import { getRequestContext } from "./request-context.ts";

/** The part of a stored profile the resolver reads. */
interface StoredUser {
  email?: string;
  deletedAt?: string;
}

/**
 * The person the current request acts for, as a minted token names them: the
 * verified chat user, or the owner of an unattended run. Read from the request
 * context each time it is called, so one connection serves every caller.
 *
 * A run acts as `{ id: owner }` with no email, so the email comes from the
 * owner's stored profile, the record every other read of a person uses. A chat
 * identity carries the email its sign-in verified. No identity, a deactivated
 * owner, or no email on record resolves to `undefined`, which a caller that
 * needs a person refuses rather than replaces.
 */
export function createCallingUserResolver(users: {
  get(id: string): Promise<StoredUser | null>;
}): CallingUserResolver {
  return async (): Promise<MintUser | undefined> => {
    const identity = getRequestContext()?.identity;
    if (!identity?.id) return undefined;
    if (typeof identity.email === "string" && identity.email.length > 0) {
      return { id: identity.id, email: identity.email };
    }
    const stored = await users.get(identity.id);
    if (!stored || stored.deletedAt || !stored.email) return undefined;
    return { id: identity.id, email: stored.email };
  };
}
