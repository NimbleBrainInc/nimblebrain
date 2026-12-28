/**
 * Which tool names an unattended dispatch refuses.
 *
 * An unattended call has no human in the loop and no model deciding what to
 * name: the name comes from stored configuration. This file bars names by what
 * the tool does. Who may call a tool at all is decided elsewhere, by its
 * visibility (`toolVisibility`, `src/run/types.ts`): a run is held to its
 * listing, and a dispatch has its tool's visibility read by the router
 * (`IdentityToolRouter`), so a tool only its app's view calls needs no entry
 * here.
 *
 * The set is one rule: **a surface that grows the principal's future
 * capability**. A new task fires again later as them; a new skill loads
 * itself into their later sessions. Reaching either is how an unattended call
 * would widen its own reach, which is the foothold the unattended wall exists
 * to deny. That is narrower than "changes something durable", which is true of
 * every write tool and would bar most of them. Everything else an unattended
 * caller may name, subject to the gates every door applies (`assertToolAllowed`,
 * the personal-connector grant, the workspace wall, tool visibility).
 *
 * Both arms are the SAME predicates a run's tool list subtracts with, not a copy
 * of their policy: what a bound contract's document marks `unattended:
 * "refused"` (passed in, since only the runtime holds the bindings), and the
 * skills namespace's allowlist, which fails closed.
 *
 * This is a name policy and nothing more, and it is only half the boundary. The
 * other half is ambient: a source refuses its own barred tools whenever
 * `RequestContext.unattended` is set, whatever router dispatched the call.
 * What the names buy is an answer of "denied" up front, from the
 * policy, instead of a source-specific error raised three layers down.
 */

import { isTaskForbiddenSkillTool } from "../platform/skills/source.ts";

/**
 * Whether a bare `<source>__<tool>` wire name is barred from an unattended
 * dispatch. See the module doc for the rule; `false` for every name outside
 * the two surfaces, which is most of them. `refusedByContract` answers for
 * the tools bound contracts mark `unattended: "refused"`.
 */
export function isUnattendedForbiddenTool(
  wireName: string,
  refusedByContract: (wireName: string) => boolean,
): boolean {
  return refusedByContract(wireName) || isTaskForbiddenSkillTool(wireName);
}
