# 0092. An action needs a permission, a person holds one role in a workspace, and only the kernel decides

- Status: Proposed
- Date: 2026-12-28
- Serves: secure RBAC
- Amends (on acceptance): [ADR-0007](./0007-offboarding-revokes-active-use.md) (the gate a run passes with no request also asks whether its owner is still admitted and still holds the permission), [ADR-0031](./0031-the-consent-model-reads-no-tool-annotation.md) (whether a tool may run is the caller's role as well as operator policy; it still reads no annotation), [ADR-0043](./0043-a-tool-that-acts-on-the-caller-or-the-org-needs-no-workspace.md) (an action that names its workspace in an argument is decided against that workspace), [ADR-0058](./0058-a-connector-receives-records-from-other-connectors-by-grant-not-by-scheme.md) (a connector installed by a person who cannot manage connectors starts with no record sources), [ADR-0069](./0069-a-plugin-belongs-to-a-workspace-or-a-person-and-a-personal-plugin-acts-only-where-its-owner-grants-it.md) (granting a personal plugin in a workspace needs a permission there)
- Related: [ADR-0004](./0004-private-by-default-visibility-is-a-field.md) (a person's own records are private by partition), [ADR-0076](./0076-the-kernel-runs-apps-through-declared-interfaces-and-knows-none-by-name.md) (apps declare, the kernel names none), [ADR-0077](./0077-everything-installed-from-a-catalog-is-a-plugin-and-its-record-says-what-it-owns.md) (the installed record), [ADR-0079](./0079-a-tool-set-to-ask-runs-only-as-the-request-a-person-approved.md) (approval of one call, a separate control), [ADR-0080](./0080-an-agent-that-does-not-promote-tools-gets-a-fixed-list-and-calls-the-rest-through-the-call-tool.md) (the call tool is unwrapped before any check)

## Context

A workspace has two roles, `admin` and `member`. A write to the workspace asks for a
member whose role is `admin` (`canWriteWorkspaceScoped`, `src/workspace/authz.ts`), and
one declaration carries that rule onto a connector's tools: the `adminTools` list in its
catalog entry (`src/permissions/admin-tools.ts`). The kernel holds no other statement of
what a connector's tool does.

Three kinds of people share a workspace, and two roles cannot tell them apart:

| Person | Needs | Must not |
|---|---|---|
| **The operator**, who runs the work | Everything | |
| **The client**, who owns the systems the work runs on | To sign in, install and connect those systems, see the work and ask about it | Change the work, spend, or send |
| **The observer** | To see and ask | Change anything |

Client is a role anyone can hold, not a kind of company.

The forces that shape the answer:

- **A connector's server is told the workspace, never the person.** It cannot check a
  role, so whatever decides must be the kernel.
- **What a server says about its own tools is untrusted** (ADR-0031). A statement that
  admits callers has to come from somewhere an operator vouched for.
- **A workspace runs the copy of a connector's record it installed** (ADR-0077), and the
  catalog's current listing may say something newer.
- **A kernel tool is often several actions under one name**, and what an action needs
  depends on its arguments, on state, and on who made the thing it acts on.
- **A person's agent, tasks and API clients act as the person.** Nothing downstream of a
  door can tell a click from the agent's call.
- **Two questions come before any permission:** is this person admitted to the org at all,
  which the identity provider answers at sign-in, and are they a member of this workspace,
  which the kernel answers. A run that starts with no request passes no sign-in; the gate
  it passes is ADR-0007's.

## Decision

**An action needs a permission. A role is a named set of permissions. A person holds one
role in a workspace, and the kernel alone decides whether that role holds the permission
an action needs.**

A person's membership of a workspace, with its role, is their **seat**.

### Permissions, roles and seats

- **An action needs one permission, and a role is a named set of them.** A permission says
  what an action does and stays true however roles change. A role named in a tool or in a
  check bakes today's roles into every app, and the next role breaks all of them.
- **A person holds one role per workspace, and it is the whole answer.** Nothing held
  org-wide adds to it. "Why can this person do this?" is then one lookup, and a restricted
  role is a ceiling by construction: under a union of grants, any other grant lifts it.
- **Membership decides reach and the role decides action.** Seating a person and widening
  what a role holds stay separate acts.
- **The org role keeps what it governs:** users, model configuration, and creating or
  deleting workspaces. An org admin has no bypass into a workspace, and keeps the right to
  manage any workspace's roster. That right is the one org-scope clause in the decision.
- **Roles are not ranked.** Two roles can each hold what the other lacks, so no rule may
  rest on one role being "higher".
- **An unknown role holds nothing.** A runtime that meets a role it does not know must fail
  closed, or every new role is a rollback hazard.
- **Code never compares a role's name.** It asks whether the role holds a permission. A
  comparison with a name is wrong the day another role exists.

### Whoever owns the action defines its permission

One vocabulary, `<owner>:<what>.<action>`. The kernel defines the workspace's permissions,
under the reserved `nimblebrain:` owner. Each app defines its own, under its name.

**Workspace permissions (the kernel's):**

| Permission | Allows |
|---|---|
| `nimblebrain:chat.use` | Start and continue runs |
| `nimblebrain:tasks.manage` | Create, change and run their own unattended work |
| `nimblebrain:connectors.install` | Install any connector the installation's catalogs offer |
| `nimblebrain:connectors.connect` | Sign an account in to an installed connector that has none |
| `nimblebrain:connectors.manage` | Remove a connector; update one to a newer record; set tool policy, secrets and OAuth clients; choose which connectors may pass records to which; sign out anyone's account |
| `nimblebrain:plugins.grant` | Bring their own personal plugin into this workspace |
| `nimblebrain:skills.write` | Write workspace skills |
| `nimblebrain:members.manage` | The roster and its roles, within the limit under [Assigning a role](#assigning-a-role) |
| `nimblebrain:workspace.configure` | Name, webhooks, notification routes |

**App permissions (each app's):**

| Permission | Meaning |
|---|---|
| `<app>:read` | A read, as [defined below](#what-a-read-is) |
| `<app>:write` | Anything else |
| `<app>:manage` | The app's configuration and commitments. `adminTools` is today's spelling of it |
| named, such as an outbound app's `outbound:commitments.approve` | A distinction the app's author draws |

- **An app defines permissions and requires one per tool. It grants itself nothing, defines
  no role and never checks one.** It is told no person, and a role that belonged to one app
  would stop being true the day a job spans two.
- **The kernel defines the built-in roles; an org admin defines any other.**

  | Role | Workspace permissions | Every app | Who |
  |---|---|---|---|
  | **Admin** | all | all | The operator |
  | **Member** | chat, tasks, connect, grant | read, write | A colleague doing the work |
  | **Client** | chat, install, connect | read | The owner of the connected systems |
  | **Read-only** | chat | read | An observer |

  A tier that is specific to one app needs no app-specific role: an org defines, say, an
  "Outbound operator" role that holds that app's `write` and one of its named permissions.
- **A built-in role holds an app permission as a rule in code**, "this base permission on
  every app", so apps installed later are covered. There is no wildcard grammar to parse,
  store or get wrong.

### Only the kernel decides

- **One function answers whether a person holds a permission in a workspace**, because
  only the kernel knows the person. Every place that could disagree asks it: each tool
  listing, each place a person's tool call is dispatched, each kernel tool's handler, the
  routes that are not tool calls (starting a chat, signing a connector in, reading an app's
  resources, prompts and completions), and the start of a run with no request.
- **A check fails the build when a call is dispatched outside the decision.** A rule each
  new door must remember is a rule the next door forgets.
- **A refusal names the permission's description, never a role**, so it stays true when
  roles change.
- **The agent is the person.** A person's agent, tasks and API clients hold exactly the
  person's permissions. "A person must click" is a separate control (ADR-0079), and the
  call tool is unwrapped before the check (ADR-0080), so the decision sees the tool a call
  names.
- **A tool the host calls for itself is offered to no one:** a lifecycle handler, and a
  hook's declared register tool. Such a call means the host did something, and a caller
  who could make it could assert that fact.

### Seeing is open, changing is permissioned

- **Anyone seated in a workspace can read it:** its skills, the assembled prompt, usage,
  the roster and the inbox, and every app's reads. Stopping your own run needs no more than
  a seat.
- **The exception is a value that is itself the ability to act:** a secret, a delivery
  URL. Reading one needs the permission that governs it.
- **The workspace is the sharing boundary.** Whatever is connected to it is usable by every
  run in it. People who should not see each other's systems belong in different workspaces.

### Every tool requires exactly one permission

- **The requirement is stated beside the tool in code and generated into the app's record
  as one map, tool to permission.** One map cannot contradict itself, where two lists can.
- **A tool nobody classified requires the app's `write`.** The default is the one that
  admits no one a classification would have refused.
- **A tool that seems to need two permissions does two things.** Split it, or name the one
  operation it performs. "Needs both" is what a role expresses.
- **An app's resources, prompts and completions need `<app>:read`**, and must meet the
  definition of a read. They run the app's code on arguments the caller chose, as a tool
  does.
- **A kernel tool states its requirement in a field of its own.** `readOnlyHint` stays an
  ordering hint and decides nothing.

### What a read is

The author attests it and a reviewer applies it. A tool is a read when:

1. Nothing a member can later observe changes, apart from logs, audit and usage records.
2. No other party can observe an effect: no message, no write in a vendor's system.
3. Nothing is billed to the org or drawn from a workspace budget. Rate limits do not count.
4. No argument can make any of the above false. A tool that runs a caller's query or
   fetches a caller's URL is classified by its worst case.

Model spend from chatting is outside this rule; the run's own budget bounds it.

### Where a requirement is believed from

- **A loosening is believed only from the record the connector was installed from.** A
  tool is a read only if the installed record says so. A newer listing cannot open a tool
  until someone with `connectors.manage` updates the connector, and the update shows what
  it changes. A statement that admits callers must arrive with an act inside the org.
- **A tightening is believed from the current listing as well**, by tool name, as soon as
  it is published. A statement that removes callers is safe to believe from anywhere, and
  should not wait for each workspace to update.
- **A connector we did not write is classified in its catalog entry**, with the same base
  permissions.

### A kernel action's requirement is resolved from the call

- **Each kernel tool carries a resolver from (action, arguments, state) to one
  permission.** A fixed table from tool to permission cannot hold cases where one action
  is two different acts by its arguments, a first sign-in differs from a replacement, or
  the answer turns on who made the thing.
- **A test lists every action of every kernel tool with its verdict**, so adding an action
  without deciding what it needs fails.
- **An action that names its workspace in an argument is decided against that workspace**,
  whichever door it arrived at.

### Assigning a role

- **A person can assign only a role whose every permission they hold.** Otherwise
  `members.manage` is Admin by another name.
- **A workspace keeps at least one active person who holds `members.manage`.** The guard is
  stated as a permission for the same reason every check is.

### Lending an account, installing a connector

Two acts, two owners. *The workspace has this connector* needs `connectors.install` and
records the person who installed it. *This account is lent to it* needs
`connectors.connect` and records the person who connected it.

- **The lender can always sign their own account out, under any role.** Lending does not
  transfer the account, and they could revoke it at the vendor anyway. Signing out someone
  else's needs `connectors.manage`.
- **An account is lent only by the person who signs it in.** A connection is never taken up
  from an account another person connected earlier, and the sign-in step says the
  connection is shared with every run in the workspace.
- **An installed connector is the workspace's, whoever installed it.** Removing, updating
  or reconfiguring it needs `connectors.manage`. Removal runs the app's own removal handler
  over records the workspace shares, and an update swaps the record a loosening is believed
  from.

An install by a person who holds `connectors.install` and not `connectors.manage`:

| May | May not |
|---|---|
| Install any connector the installation's catalogs offer. The catalog is the list its operator maintains and vouches for, so there is no second list to keep. A workspace's own allow-list stays as an optional narrowing. | Receive records from other connectors. The install starts with no record sources (ADR-0058), and a person with `connectors.manage` grants them. |
| Sign an account in to it. | Go unannounced. Everyone who holds `connectors.manage` is told of each install and each sign-in, with who did it, because the connector's tools and skills reach every member's runs. |
| | Remove, update or reconfigure it afterwards. |

### A person's own records

- **A role governs shared state, outside effects, spend and unattended work. It does not
  govern a person's own chats, files, preferences and personal skills**, which are private
  by partition (ADR-0004). Governing them would mean a list of exemptions, one per tool a
  restricted person still needs.
- **Two things that look personal are not.** Unattended work needs `tasks.manage`, because
  it spends and acts with no one present. Using a personal plugin in a workspace needs
  `plugins.grant` there, because it is a path from the workspace to an outside system.

### Unattended work

- **At run start the owner must still hold `tasks.manage` in that workspace**, or the run
  is skipped with that reason, as a removed member's is (ADR-0007).
- **A task's tool patterns are intersected with what its owner can call now.** A task that
  names a specific tool its owner can no longer call is skipped, not run in part. Both are
  decidable at the door, and a partial run spends and then fails.

### Admission: is this person still in the org

Permissions answer what a person may do here. Admission is the question before it.

- **The gate every run with no request passes asks the identity provider the question
  sign-in asks, through the same cache. Nothing is copied and nothing reconciles.** The
  provider owns the fact; a second copy can only be late or wrong.
- **It is one question on the provider interface, answerable outside a request:** is this
  user id admitted. The gate asks it beside the roster check, so every caller of the gate
  gets it.
- **Access follows the provider both ways.** A person removed is refused at their next
  run. A person re-added runs again with no admin action, because no local state changed.
- **Three outcomes, kept apart**, because each needs a different response:

  | Outcome | What the run does |
  |---|---|
  | Not admitted | Skipped, with that reason. It resumes by itself when the person is admitted again. |
  | Admitted, but lacking a permission the run needs | Skipped, as [Unattended work](#unattended-work) says. |
  | The provider cannot answer | Deferred and tried again. Never refused as if removed. |

- **When the provider is unreachable, admission uses the rule sign-in has:** a cached
  answer may be used up to the same stale limit, and past it there is no verdict. Without
  a verdict nothing runs unattended.
- **A provider with no directory admits**, as the dev provider does. The provider says
  which kind it is through a capability, and the gate never names a provider.
- **The local deactivation mark stays, for the product's own action** of deactivating a
  user. It is not used to mirror the provider.

### Roles live in the kernel

- **The identity provider says who is in the org and which groups they are in. The kernel
  holds the roles, with the seat.** What a role grants then has one authority, and it does
  not depend on which provider an installation runs.
- **A directory group maps to a role in a workspace.** Where two groups map one person to
  different roles, the mapping's order decides, because roles are not ranked.

## Consequences

- One sentence explains any decision: the person's role in this workspace, and whether it
  holds the permission the action needs.
- A third role stops being a code change at every check. The checks that compare a role's
  name, the stored role type and its generated copies have to move first.
- **Classification is real work, and unclassified means `write`.** A Client or Read-only
  person can use nothing of an app until its reads are declared, and a connector we did not
  write is opaque to them until its catalog entry classifies it.
- **A read is attested, not checked.** The declaration is about a tool's name when it was
  reviewed; a remote server can change what the name does. The kernel guarantees the
  declaration is honoured, not that it is true.
- **One role per seat costs an org one defined role per combination it wants.**
- **A person who should not see another's systems needs another workspace.** Every seat
  reads every app, and a connection is one shared credential.
- **A lender can take an account back while others' work depends on it.**
- **Unattended work depends on the identity provider being reachable.** Past the stale
  limit an outage defers every run with no request.
- Every kernel tool gains a resolver and a row per action in the verdict test. That is the
  price of deciding per action, paid again with each new action.
- `adminTools` becomes a spelling of `<app>:manage` and the map replaces it; the published
  host schema, the docs and the server SDKs change with it.
- A stored role is data an older runtime cannot read. The release that first understands
  the Client and Read-only roles is a floor for rollback, so the roles are understood and
  enforced in one release and assignable only in a later one.

## Not decided here

- **Org-defined roles:** where a definition is stored and the screen that edits it. An
  org admin writes them, under the same assign rule.
- **Directory groups:** when a mapping writes a seat, and whether it creates one or only
  sets the role where one exists.
- **Approval of a single call** (ADR-0079).
- **Record-level and argument-level grants.** Permissions stop at the workspace.
- **Inviting a person and seating them before their first sign-in.**
- **Which permission a change to shared read-state needs**, such as marking a workspace
  notification read. It is a change to shared state.
- **How the assign rule applies to an org admin who manages a roster without a seat.**
- **How two named permissions compare** when the installed record and the current listing
  name different ones, since neither is stricter by rank.
- **Whether a connector whose install itself commits the workspace to cost** needs
  `connectors.manage` to install.

## Alternatives considered

- **Gate on a server's own `readOnlyHint`.** It is what an untrusted server says about
  itself (ADR-0031), so a server would declare whatever admits its callers. The hint also
  answers a different question: a tool that changes nothing can still spend or reach an
  outside party.
- **App-defined roles.** An app is told no person, so it could not enforce one. A role
  owned by one app stops being true when a job spans two, and leads to one role per app
  per person.
- **A union of bindings across scopes**, org-wide and per workspace. A restricted seat is
  then no ceiling, and explaining a decision means reading every binding a person holds.
- **Roles defined in the identity provider.** Two authorities for what a role grants:
  revoking in one can leave it granted in the other. It also ties the model to one
  provider's access-control features, which most providers do not have.
- **A per-workspace install list as the primary control** on what a person without
  `connectors.manage` may install. A second list to keep beside the catalog its operator
  already vouches for. The effects of an install are bounded instead, and the list stays as
  an optional narrowing.
- **A reconcile job that copies the provider's membership** and deactivates local users
  missing from it. Tried in #2405 and dropped: a second copy of a fact the provider owns,
  which needs a first run that deactivates every unmatched profile, a guard against an
  empty list, and has no way back when a person is re-added.
- **A fixed table from kernel tool to permission.** One action is two acts by its
  arguments, and some answers turn on state or on who made the thing.
- **Remove what you installed.** Unsafe for an app that holds shared records, since removal
  runs its removal handler.
- **Believe every requirement from the installed record alone.** A tightening would then
  wait on each workspace to update.
- **Govern a person's own records by role too.** It needs an exemption per tool a
  restricted person still uses, and protects nothing shared.
