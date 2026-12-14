# 0078. The kernel ages out ended runs, by a cutoff it passes to the tasks contract

- Status: Accepted
- Date: 2026-12-01
- Serves: orchestrate remote MCP
- Amends: [ADR-0061](./0061-an-ended-runs-data-expires-after-a-retention-window.md) (who holds the window, who runs the sweep, and the hot window)
- Related: [ADR-0076](./0076-the-kernel-runs-apps-through-declared-interfaces-and-knows-none-by-name.md) (contracts, and a kernel that names no plugin)

## Context

ADR-0061 bounds what ended runs leave on disk by one window the operator sets.
It puts the sweep in the tasks app, which owns the storage. Under ADR-0076 the
tasks app is one implementation of a contract: the operator may bind another,
possibly on another machine. A window held by the implementation is then a
setting each implementation invents, on a clock and a timer each runs, and the
operator's guarantee that the volume does not fill depends on which one is
bound.

The kernel already owns the parts retention needs: the operator's
configuration, the clock every contract call is judged at, and the scheduler
every periodic job runs on. What it does not own is the storage.

Two kinds of data are in view. **Run data is system output**: a schedule writes
it whether or not anyone reads it, as fast as run slots turn over, so it needs a
limit by default. **Conversations and files are people's content**: a person
wrote or kept each one, and expects to find it later.

## Decision

**The operator owns the policy, the kernel holds it and decides when, and the
implementation only deletes.**

- **The period is `runs.retentionDays`**, beside the other operator limits on
  unattended runs. It is 180 days by default, from 1 to 36500. There is no
  "forever" value. A value out of range is refused at load, and never clamped:
  the nearest bound to 0 is one day, which deletes almost everything.
- **The kernel passes an instant, never a period.** The private tool
  `delete_runs({ endedBefore })` removes a bounded, atomic batch of the runs of
  one workspace that ended before it, earliest first, and says whether a repeat
  would remove more. The scheduler job `runs.retention` computes one cutoff a
  pass and repeats the call until it would not.
- **An implementation never removes run data by age on its own.** A storage
  limit of its own refuses new work; it does not delete.
- **"Older than N days is gone" has no exception.** ADR-0061's hot window, which
  kept a task's newest runs whatever their age, is dropped. A task's last
  outcome, counts, budget usage and failure streak live on the task, so they
  outlast its runs.
- **What is in use is still never deleted**: an open run, a run of an unsettled
  batch, a saved task, a batch, or a one-off a batch names.
- **A deleted workspace is skipped**, so a restore returns it whole.
- **The first pass waits after a boot.** That delay is the only window to revert
  a period shortened by mistake.

**Conversations and files are kept until a call removes them.** Their contracts
say an implementation never removes one because of its age. Unfinished uploads
and transfer URLs, which are not yet anyone's file, keep their expiry. No
retention for conversations or files is designed here. The rule is worded as "a
call of this contract", so a host-driven cutoff call can join either contract
later as a minor.

## Consequences

- The operator's guarantee holds for every implementation, including a remote
  one that never receives start-time settings, and it is one key whichever is
  bound.
- An implementation has no clock or timer of its own for runs. Every answer is
  reproducible from a stated `now`, and a conformance runner can check
  retention.
- **A cutoff per call leaves room for a per-workspace period later** with no
  contract change: the kernel computes a different instant per workspace.
- Lowering the period is irreversible, and there is no dry run or confirmation.
- A low-volume task no longer keeps old runs: one that runs twice a year may
  show no runs, only its last outcome.
- A settled batch older than the period lists its items without their
  deliverables. A batch left paused holds its runs until it is settled.
- An idempotency key lasts as long as its run, and an event is deduplicated
  until a cutoff passes it. One day, the shortest period, is longer than the
  host retries either.
- Adding this after the contract is released would need a major: the tool alone
  is a minor, but forbidding self-expiry changes meaning.

## Alternatives considered

For who decides, and how:

- **A fixed period in the plugin.** The operator cannot size it to the volume,
  and each implementation picks its own.
- **A per-plugin setting.** Every implementation invents a key, a range and a
  timer, and a remote server never receives start-time settings.
- **The period carried on ordinary calls.** A poll that reads what is due would
  also delete, so reads write; or the implementation keeps a timer anyway.
- **An expiry stamped on each run when it ends.** A changed policy would not
  reach the runs already stored, which are the ones filling the volume.
- **A cap by size.** What is kept becomes unpredictable for people, who expect
  an age, and "size" differs per implementation.
- **An exception for a task's newest runs.** It breaks the one-sentence rule,
  and what people need from an old run is on the task.

For where the setting lives:

- **A plugin setting.** The policy is the operator's and holds across
  implementations, so it would be lost or reread differently when the binding
  changes.
- **A separate `retention` block.** It groups keys by verb, away from the thing
  each configures, and invites settings for data nobody has decided to age out.
  `workspaces.deletedRetentionDays` already sits with what it configures.
