# 0081. A task may declare its own routes, and its owner is their principal

- Status: Proposed
- Date: 2026-12-08
- Serves: orchestrate remote MCP, secure RBAC
- Amends: [ADR-0008](./0008-notifications-are-pulled-and-routed-by-the-operator.md) (who may declare a route)

## Context

A scheduled task's result reaches a person only if they open the Scheduled page.
Asking the model to "email it to me" at the end of its prompt makes delivery
depend on the model remembering a tool call, under whatever tool failures the
run met; a run that wrote its result and then skipped the call looks the same
as one that delivered.

ADR-0008 already has the shape of a deterministic delivery: a route names a
tool call on a connector the workspace installed, and the runtime makes that call
through the unattended dispatch door as the route's author. Routes there are
written by a workspace admin and fire on notifications. A task's owner is any
member, and what fires is the run's end.

## Decision

**A task may declare its own routes, and like any route its principal is its
author: the task's owner.** The tasks contract's `deliver` (1.1) names the tool
calls; after a run ends `complete` the kernel makes each through the unattended
dispatch door as the owner, which applies membership, the unattended policy, the
workspace wall, the owner's permissions, the timeout and the audit line. A
delivery is held to the owner's run consent and the run's `allowedTools`, the
two lists the run itself was held to, so declaring a route grants nothing the
task's runs could not already reach. The kernel never knows what a delivery's
tool does.

## Consequences

- A delivery channel costs a connector tool, never kernel code, as ADR-0008
  promised for routes.
- A member delivers to themselves without an admin, and only within tools they
  stated when they saved the task. An admin route stays the way to send a
  workspace's notifications anywhere else.
- Delivery is at least once, with the attempt policy routes use: a call that
  timed out may have run, so a target can be called twice.
- The run's output reaches a tool's input. That is what the owner asked for, and
  it never reaches the workspace inbox: a delivery that fails raises the same
  content-free notice other run failures raise.
- A workspace admin forbids a tool for deliveries the way they forbid it for
  runs, by its tool permission. There is no separate switch for sending a run's
  whole output.

## Alternatives considered

- **A route an admin writes, matching the tasks notice** — rejected: the notice is
  content-free by design (ADR-0008's inbox is workspace-readable), so a route on
  it cannot carry the result, and the owner would need an admin to receive their
  own result.
- **Kernel-side senders (mail from the runtime)** — rejected for ADR-0008's
  reasons: a channel per vendor in the kernel, and credentials the workspace's
  connectors already hold.
- **A `call` work kind, run through `due` and `begin_run`** — deferred: it would
  make each delivery an occurrence with its own run record, which fits a judge's
  call better than a delivery that belongs to the run it reports.
