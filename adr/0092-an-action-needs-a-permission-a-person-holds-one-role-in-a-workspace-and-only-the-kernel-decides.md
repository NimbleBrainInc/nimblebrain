# 0092. An action needs a permission, a person holds one role in a workspace, and only the kernel decides

- Status: Proposed
- Date: 2026-12-28
- Serves: secure RBAC
- Amends (on acceptance): [ADR-0007](./0007-offboarding-revokes-active-use.md) (the gate a run passes with no request also asks whether its owner is still admitted and still holds the permission), [ADR-0031](./0031-the-consent-model-reads-no-tool-annotation.md) (whether a tool may run is the caller's role as well as operator policy; it still reads no annotation), [ADR-0039](./0039-the-first-workspace-is-an-ordinary-workspace.md) (where the identity provider assigns roles, the person a first workspace is made for holds the role the provider says, and a workspace with no Admin gets one from the provider), [ADR-0043](./0043-a-tool-that-acts-on-the-caller-or-the-org-needs-no-workspace.md) (an action that names its workspace in an argument is decided against that workspace), [ADR-0058](./0058-a-connector-receives-records-from-other-connectors-by-grant-not-by-scheme.md) (a connector installed by a person who cannot manage connectors starts with no record sources), [ADR-0069](./0069-a-plugin-belongs-to-a-workspace-or-a-person-and-a-personal-plugin-acts-only-where-its-owner-grants-it.md) (granting a personal plugin in a workspace, and using one there, needs a permission there)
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

- **A connector's server is told the workspace, and the person only as the owner of the
  records a call is for.** It is told no role and holds no roster, so whatever decides
  must be the kernel.
- **What a server says about its own tools is untrusted** (ADR-0031). A statement that
  admits callers has to come from somewhere an operator vouched for.
- **A workspace runs the copy of a connector's record it installed** (ADR-0077), and the
  catalog's current listing may say something newer.
- **A kernel tool is often several actions under one name**, and what an action needs
  depends on its arguments, on state, and on who made the thing it acts on.
- **A person's agent, tasks and API clients act as the person.** Nothing downstream of a
  door can tell a click from the agent's call.
- **An org manages its people in its identity provider:** who joins, who leaves, which
  groups they are in. A second place to manage them is a second thing to keep right.
- **Two questions come before any permission:** is this person admitted to the org at all,
  which the identity provider answers at sign-in, and are they a member of this workspace,
  which the kernel answers. A run that starts with no request passes no sign-in; the gate
  it passes is ADR-0007's.

## Decision

**An action needs a permission. A role is a named set of permissions. A person holds one
role in a workspace, and the kernel alone decides whether that role holds the permission
an action needs.**

A person's membership of a workspace is their **seat**. A role is one of four **base
roles**, which the kernel defines, plus any **extras**: an app's named permission, or an
app's `write`. The identity provider says which base and extras a role bundles and who
holds it, where it can.

### Permissions, roles and seats

- **An action needs one permission, and a role is a named set of them.** A permission says
  what an action does and stays true however roles change. A role named in a tool or in a
  check bakes today's roles into every app, and the next role breaks all of them.
- **A person holds one role per workspace, and it is the whole answer.** Grants are never
  combined: whatever says the role says one. "Why can this person do this?" is then one
  lookup, and a restricted role is a ceiling by construction: under a union of grants, any
  other grant lifts it.
- **Membership decides reach and the role decides action.** Seating a person and widening
  what a role holds stay separate acts.
- **The org role keeps what it governs:** users, model configuration, and creating or
  deleting workspaces. An org admin has no bypass into a workspace, and keeps the right to
  manage any workspace's roster and name. That right is the one org-scope clause in the
  decision.
- **Roles are not ranked.** Two roles can each hold what the other lacks, so no rule may
  rest on one role being "higher".
- **An unknown role holds nothing.** A runtime that meets a role it does not know must fail
  closed, or every new role is a rollback hazard.
- **Code never compares a role's name.** It asks whether the role holds a permission. A
  comparison with a name is wrong the day another role exists.

### Whoever owns the action defines its permission

One shape: `owner:word`. The owner is `workspace` for the kernel's permissions, the app's
name for an app's, and `base` for the marker that names a base role. `workspace` and
`base` are reserved owners: no app's permission carries either. A name is read by a
person, in a provider's console and in a refusal, so the word is a plain one for what its
holder may do. The kernel defines the workspace's permissions; each app defines its own.

**Workspace permissions (the kernel's):**

| Permission | Allows |
|---|---|
| `workspace:automate` | Create, change and run their own unattended work |
| `workspace:install` | Install any connector the installation's catalogs offer |
| `workspace:connect` | Sign an account in to an installed connector that has none |
| `workspace:own-connectors` | Bring their own personal plugin into this workspace, and use it there |
| `workspace:manage` | Everything else that changes the workspace. Remove a connector or update one to a newer record; set tool policy, secrets and OAuth clients; choose which connectors may pass records to which; sign out anyone's account. Write workspace skills. The roster and its roles, within the limit under [Assigning a role](#assigning-a-role). The name, webhooks and notification routes |

- **A permission exists only where a role needs the line drawn.** Adding one later is a new
  name; removing one that roles already hold is a migration. Only Admin holds any part of
  `workspace:manage`, so it is one permission, and a role that may write skills but not
  manage the roster waits for that line to be drawn.
- **Starting and continuing a chat has no permission of its own.** Every base role would
  hold it, so it would draw no line between them. It asks the decision all the same, for a
  seat and a role with one base the kernel knows, whichever base that is: the line an
  app's reads draw. A chat spends, so a role that holds nothing starts none.

**App permissions (each app's):**

| Permission | Meaning |
|---|---|
| `<app>:read` | A read, as [defined below](#what-a-read-is) |
| `<app>:write` | Anything else |
| `<app>:manage` | The app's configuration and commitments. `adminTools` is today's spelling of it |
| named, such as an outbound app's `outbound:commitments` | An area of the app its author sets apart. A noun, with no verb |

- **An app defines permissions and requires one per tool. It grants itself nothing, defines
  no role and never checks one.** The kernel tells it whose records a call is for, never
  what that person holds, and a role that belonged to one app would stop being true the
  day a job spans two.
- **The kernel defines four base roles, in code.**

  | Role | Workspace permissions | Every app | Who |
  |---|---|---|---|
  | **Admin** | all | all | The operator |
  | **Member** | `automate`, `connect`, `own-connectors` | read, write | A colleague doing the work |
  | **Client** | `install`, `connect` | read | The owner of the connected systems |
  | **Read-only** | none | read | An observer |

- **A base role holds an app permission as a rule in code**, "this base permission on
  every app", so apps installed later are covered. There is no wildcard grammar to parse,
  store or get wrong.
- **A role is one base plus any extras.** An extra is an app's named permission or an app's
  `write`. An outbound app's operator is Member plus that app's operations permission; a
  client who may also write in one app is Client plus that app's `write`. That is a tier
  specific to one app with no role the app owns.
- **Nothing else is an extra, and nothing subtracts from a base.** The workspace's
  permissions and an app's `manage` come only with a base.
- **A role with no base, or with two, holds nothing**, its extras included. One base is
  what keeps a role a ceiling.

### Only the kernel decides

- **One function answers whether a person holds a permission in a workspace**, because
  only the kernel knows the person's seat and role. Every place that could disagree asks
  it: each tool listing, each place a person's tool call is dispatched, each kernel tool's
  handler, the routes that are not tool calls (starting or continuing a chat, signing a
  connector in, reading an app's resources, prompts and completions), and the start of a
  run with no request.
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

- **Anyone seated in a workspace can read the workspace's own state:** its skills, the
  assembled prompt, usage, the roster and the inbox. Stopping your own run needs no more
  than a seat.
- **An app's reads are a permission, `<app>:read`, and every base role holds it.** A
  person whose role has one base the kernel knows reads every app. A role that holds
  nothing reads none. Starting or continuing a chat asks for the same thing, one base the
  kernel knows, with no permission named.
- **The exception is a value that is itself the ability to act:** a secret, a delivery
  URL. Reading one needs the permission that governs it.
- **Marking a notification read needs `write` on the app that raised it.** Read state is
  shared by the workspace, and the act is on that app's item.
- **The workspace is the sharing boundary.** Whatever is connected to it is usable by every
  run in it. People who should not see each other's systems belong in different workspaces.

### Every tool requires exactly one permission

- **The requirement is stated beside the tool in code and generated into the app's record
  as one map, tool to permission.** One map cannot contradict itself, where two lists can.
- **A tool nobody classified requires the app's `write`.** The default never makes a tool
  a read. It does not stand in for `manage` or a named permission: a tool that needs one
  of those needs a classification to say so.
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
  until someone with `workspace:manage` updates the connector, and the update shows what
  it changes. A statement that admits callers must arrive with an act inside the org.
- **A tightening is believed from the current listing as well**, by tool name, as soon as
  it is published. A statement that removes callers is safe to believe from anywhere, and
  should not wait for each workspace to update.
- **Where the installed record and the current listing name different permissions for a
  tool, the caller must hold both.** Roles are sets, so no permission outranks another and
  "the stricter one" has no meaning. Holding both needs no ranking and can never loosen.
  An update ends the difference.
- **A connector with no installed record has no reads.**
- **A connector we did not write is classified in its catalog entry**, with the same base
  permissions.

### A kernel action's requirement is resolved from the call

- **Each kernel tool carries a resolver from (action, arguments, state) to one
  permission.** A fixed table from tool to permission cannot hold cases where one action
  is two different acts by its arguments, a first sign-in differs from a replacement, or
  the answer turns on who made the thing.
- **A call that acts on several things is decided for each thing it acts on.** Marking
  read notifications that two apps raised asks for each app's `write`, item by item, so
  the resolver's answer stays one permission.
- **A test lists every action of every kernel tool with its verdict**, so adding an action
  without deciding what it needs fails.
- **An action that names its workspace in an argument is decided against that workspace**,
  whichever door it arrived at.

### Assigning a role

These rules bind the kernel where it holds the assignment (see
[who holds a role](#the-kernel-defines-a-role-the-identity-provider-says-who-holds-it)).

- **A person can assign only a role whose every permission they hold.** Otherwise the
  right to manage a roster is Admin by another name.
- **The rule binds workspace authority, not org authority.** An org admin may seat a person
  in any workspace with any role, and the act is audited. They already create workspaces,
  so the rule would stop no escalation there, and someone must be able to seat a
  workspace's first Admin.
- **A workspace keeps at least one active person who holds `workspace:manage`.** The guard is
  stated as a permission for the same reason every check is.

### Lending an account, installing a connector

Two acts, two owners. *The workspace has this connector* needs `workspace:install` and
records the person who installed it. *This account is lent to it* needs
`workspace:connect` and records the person who connected it.

- **The lender can always sign their own account out, under any role.** Lending does not
  transfer the account, and they could revoke it at the vendor anyway. Signing out someone
  else's needs `workspace:manage`.
- **An account is lent only by the person who signs it in.** A connection is never taken up
  from an account another person connected earlier, and the sign-in step says the
  connection is shared with every run in the workspace.
- **An installed connector is the workspace's, whoever installed it.** Removing, updating
  or reconfiguring it needs `workspace:manage`. Removal runs the app's own removal handler
  over records the workspace shares, and an update swaps the record a loosening is believed
  from.

- **Installing spends nothing.** An app that can spend puts the spending behind a tool
  with a permission of its own, so `workspace:install` is never a way to commit money.

An install by a person who holds `workspace:install` and not `workspace:manage`:

| May | May not |
|---|---|
| Install any connector the installation's catalogs offer. The catalog is the list its operator maintains and vouches for, so there is no second list to keep. A workspace's own allow-list stays as an optional narrowing. | Receive records from other connectors. The install starts with no record sources (ADR-0058), and a person with `workspace:manage` grants them. |
| Sign an account in to it. | Go unannounced. Everyone who holds `workspace:manage` is told of each install and each sign-in, with who did it, because the connector's tools and skills reach every member's runs. |
| | Remove, update or reconfigure it afterwards. |

### A person's own records

- **A role governs shared state, outside effects, spend and unattended work. It does not
  govern a person's own chats, files, preferences and personal skills**, which are private
  by partition (ADR-0004). Governing them would mean a list of exemptions, one per tool a
  restricted person still needs.
- **Two things that look personal are not.** Unattended work needs `workspace:automate`, because
  it spends and acts with no one present. Granting a personal plugin in a workspace and
  using one there both need `workspace:own-connectors` there, because it is a path from the workspace
  to an outside system. Each use asks when it happens, as every check does, so a grant
  stands only while its owner holds the permission. Ending your own grant needs no more
  than a seat.

### Unattended work

- **At run start the owner must still hold `workspace:automate` in that workspace**, or the run
  is skipped with that reason, as a removed member's is (ADR-0007).
- **A task's tool patterns are intersected with what its owner can call now.** A task that
  names a specific tool its owner can no longer call is skipped, not run in part. Both are
  decidable at the door, and a partial run spends and then fails.
- **Reducing your own unattended work needs no more than a seat:** cancelling, pausing or
  deleting your own task. A permission gates what widens or spends, and these do neither.

### Admission: is this person still in the org

Permissions answer what a person may do here. Admission is the question before it.

- **The gate every run with no request passes asks the identity provider the question
  sign-in asks, through the same cache. Nothing is copied and nothing reconciles.** The
  provider owns the fact; a second copy can only be late or wrong.
- **It is one question on the provider interface, answerable outside a request:** is this
  user id admitted. The gate asks it beside the roster check, so every caller of the gate
  gets it, a single call made with no request as well as a run.
- **Access follows the provider both ways.** A person removed is refused at the first run
  after the cached answer expires. A person re-added runs again the same way, with no
  admin action, because no local state changed.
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

### The kernel defines a role, the identity provider says who holds it

"Where do roles live" is five facts, each with its owner.

- **What a base role holds is the kernel's.** It is every app's `read` or `write` and the
  workspace's permissions, a set that changes with every install. A provider that held it
  would need a copy of every app's permissions, kept in step by something. The runtime
  must also run on a provider that has no roles at all.
- **What an app's permission means is the app's.**
- **Which base and extras a role bundles is the identity provider's to say, when it can.**
  A job particular to one org is that org's to describe, where it manages access. An extra
  is one string an app ships, so a provider can hold it with nothing to keep in step.
- **Who holds which role is the identity provider's to say, when it can.** It is a fact
  about people, and the org already manages its people there. The provider declares
  through a capability that it can answer, and the installation chooses to take the
  answer from it.
- **Refusing a call is the kernel's**, as everything above says.

How the kernel takes the answer:

- **It asks as it asks about admission:** one question on the provider interface, the base
  and the extras this person holds in this workspace, through the same cache and the same
  stale limit. Nothing is copied and nothing reconciles. How a provider arrives at the
  answer, from a role on the person or from the groups they are in, is the provider's own.
- **The answer is one base and a set of extras, or nothing.** An answer the kernel cannot
  read as exactly one base it knows holds nothing. An extra no installed app declares
  matches no tool.
- **A provider's role names its base with a marker:** `base:admin`, `base:member`,
  `base:client` or `base:read-only`. So a role the org composes says which base it builds
  on the same way a standard one does.
- **The kernel reads three things from what a provider says a role contains:** its base
  marker, an app's named permission, and an app's `write`. Anything else there grants nothing, a
  workspace permission and an app's `manage` included, so a provider cannot widen a role
  past what an extra may be.
- **An installation takes the assignment from one place.** Where the provider answers, the
  kernel stores no role. Where it cannot, the kernel keeps a base role on the seat, as it
  does for the two roles that exist, and there are no extras. Two places would be a union
  again.
- **The roster stays the kernel's under either.** Membership decides reach, and a
  workspace is the kernel's own object.

## Consequences

- One sentence explains any decision: the person's role in this workspace, and whether it
  holds the permission the action needs.
- A third role stops being a code change at every check. The checks that compare a role's
  name, the stored role type and its generated copies have to move first.
- **Classification is real work, and unclassified means `write`.** A person whose role
  holds no `write` on an app, as Client and Read-only hold none without an extra, can use
  none of its unclassified tools, and a connector we did not write is opaque to them until
  its catalog entry classifies it.
- **A read is attested, not checked.** The declaration is about a tool's name when it was
  reviewed; a remote server can change what the name does. The kernel guarantees the
  declaration is honoured, not that it is true.
- **A role is defined in two places:** the base in code, the bundle in the provider. "Why
  can this person do this?" reads both.
- **Whoever administers the org in its provider can compose any role**, a base of Admin
  included. The assign rule does not reach the provider.
- **A permission's name is typed again in the provider.** A name that matches no declared
  permission grants nothing, and nothing reports the mistake.
- **An installation whose provider has no roles has the four bases and no extras.**
- **An org with an identity provider that assigns roles manages access in one place**, and
  the product needs no invitation, assignment or group-mapping screen of its own for it.
  A change there takes effect when the cache next refreshes.
- **A role is then only as available as the provider.** Past the stale limit there is no
  verdict, as there is none for sign-in.
- **A provider that can say a role only for the whole org gives a person the same role in
  every workspace they are seated in.** A person who should be Admin in one workspace and
  less in another then needs a provider that can say a role per workspace, or an
  installation whose seats hold the role.
- **Where the provider assigns, the kernel cannot promise a workspace an Admin.** A
  workspace whose only members hold restricted roles, the first one made for a person
  included, has no one who can manage it until the provider says otherwise.
- **An installation whose provider cannot assign roles assigns them in the product**, as
  it does now.
- **A person who should not see another's systems needs another workspace.** Every base
  role reads every app, and a connection is one shared credential.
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

- **Whether a workspace permission, or an app's `manage`, may be an extra.** Neither is.
- **A role that takes something away from a base.**
- **What a provider answers when its own records give one person several roles in a
  workspace.** The kernel takes one base or nothing.
- **How a provider's org-wide role and the org role (admin, member) sit together** on one
  person's record.
- **What an app's name is in a permission**, and what keeps two apps from sharing one.
- **Approval of a single call** (ADR-0079).
- **Record-level and argument-level grants.** Permissions stop at the workspace.
- **Seating a person before their first sign-in.** Admitting them to the org is the
  identity provider's.
- **Whether a seated person whose role the kernel cannot read is refused the workspace's
  own reads too.** A seat alone gives them here.
- **Which permission marks read a notice the kernel itself raised**, which no app's
  `write` covers.
- **Whether an operator moving a required catalog's pin is the act that lets a loosening
  in**, as a person with `workspace:manage` updating a connector is.

## Alternatives considered

- **Gate on a server's own `readOnlyHint`.** It is what an untrusted server says about
  itself (ADR-0031), so a server would declare whatever admits its callers. The hint also
  answers a different question: a tool that changes nothing can still spend or reach an
  outside party.
- **App-defined roles.** An app is told whose records a call is for, never that person's
  seat or role, so a role of its own would be a second assignment the kernel cannot see.
  A role owned by one app stops being true when a job spans two, and leads to one role per
  app per person.
- **A union of bindings across scopes**, org-wide and per workspace. A restricted seat is
  then no ceiling, and explaining a decision means reading every binding a person holds.
- **Everything a role holds defined in the identity provider**, the base included. The
  provider would hold a copy of every app's permissions that every install has to update,
  and "read on every app" cannot be written there as a rule.
- **Nothing a role holds defined in the identity provider:** the roles fixed in code, or
  the org's own roles kept by the kernel. The first leaves an app's named permission with
  Admin alone. The second is a role-management product to build beside the provider the
  org already uses. Taking the bundle from the provider costs a second place that defines
  part of a role and ties extras to a provider that has roles; both are accepted.
- **Every assignment held by the kernel.** A second place to manage people beside the
  provider the org already uses, with its own invitations, assignment and group mapping
  to build and keep right.
- **Ask the provider to decide each call.** It would put the provider on the path of every
  tool call, and it cannot know an app's permissions without the same copy.
- **A per-workspace install list as the primary control** on what a person without
  `workspace:manage` may install. A second list to keep beside the catalog its operator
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
- **Take the stricter of the record's and the listing's requirement.** It needs an order
  among permissions, and sets have none.
- **A catalog flag that makes an entry installable only by a manager**, for an app whose
  install commits cost. Simpler to hold that installing spends nothing.
- **Govern a person's own records by role too.** It needs an exemption per tool a
  restricted person still uses, and protects nothing shared.
