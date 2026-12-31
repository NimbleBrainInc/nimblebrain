# Web Shell Architecture

Subsystem architecture and state-ownership boundaries for the first-party React
shell under `web/`. For visual, layout, and UX invariants, see
[`web/DESIGN.md`](../web/DESIGN.md); for iframe bridge protocol rules, see
[`web/src/bridge/AGENTS.md`](../web/src/bridge/AGENTS.md).

## Gating a workspace write

**Workspace-scoped writes have no org-admin bypass, and the web tier must agree.**
`canWriteWorkspaceScoped` (`src/workspace/authz.ts`) allows a write only for a
workspace **member** whose membership role is `admin`; `orgRole` is never consulted.

The web tier's `useScopedRole` deliberately does the opposite — it escalates an org
admin to `org_admin` *before* reading the workspace role — because that is the right
answer for **reach** (nav, route guards, read gates), where an org admin legitimately
gets to any workspace's settings. The two must not share a helper:

- **Gate a write** with `canWriteWorkspace(membershipRole)` (`web/src/hooks/useScopedRole.ts`) —
  via `useCanWriteActiveWorkspace()` on a surface scoped to the active workspace
  (anything under `/w/:slug`), or by passing that workspace's role directly when the
  surface addresses a workspace **by id** (`/org/workspaces/:slug`, where
  `activeWorkspace` is whatever workspace the viewer last opened, or none, and says
  nothing about the workspace the page addresses).
- **Reserve `roleAtLeast(role, "ws_admin")` for reach.** Getting this backwards
  offers controls the server refuses and surfaces as a 403 on save. It shipped in
  nine places before being caught, in three shapes (`roleAtLeast(…, "ws_admin")`,
  `isOrgAdmin || <membership check>`, or no gate at all), so grepping for one shape
  never proves coverage.
- **Membership is the exception:** managing a workspace's members is gated
  server-side by `canManageWorkspaceMembers`, which admits an org admin/owner, so the
  web gate is `canManageWorkspaceMembers(orgRole, membershipRole)` in
  `useScopedRole.ts`. That org-admin bypass is intentional; do not rewrite it to
  `canWriteWorkspace`.

## Forms save as they change

A settings form whose fields stand alone saves each field when its edit is complete,
with no Save button. `web/src/pages/settings/ModelTab.tsx` is the reference.

- **Build it from `useAutosaveForm`** (`web/src/hooks/useAutosaveForm.ts`), and wrap
  each control in `AutosaveField`. There is no page-level save status: each field
  shows its own, and a save raises a notice, so a header line would only repeat them.
  A select commits on change, a text or number field on blur or Enter (Escape reverts
  it), and a textarea on blur only (never on a pause in typing or on Escape). An
  uncommitted edit is committed when the form leaves the page, including one typed
  while its field's own save was in flight. Saves run one at a time across the form
  in commit order, and each save updates only its own field, so two writes never
  race, the form never locks, and a save never overwrites another field being edited.
- **A save sends that one field** through the tool's patch: the omitted field is left
  alone, `null` clears (`src/platform/AGENTS.md` §1.3). Keep the field-to-patch
  mapping pure in its own module so a server test can send the exact same payload
  (`model-config-patch.ts`).
- **A clearable field shows the default when unset, and a clear when set.** The empty
  field renders what applies (`Default (Pacific/Honolulu)`) in normal text rather than
  placeholder styling, read from `preferenceDefaults` on `get_config` and bootstrap; a
  set value carries an × labelled **Use default** that saves `null`. `ProfileTab.tsx`
  is the reference.
- **A workspace-scoped form names its workspace on every save**
  (`callTool(…, { workspaceId })`) and is keyed by it. Saves queue, so one can run
  after the user switches workspaces. `WorkspaceGeneralTab.tsx` is the reference.
- **Check `isError` in `save` and throw.** `callTool` returns a refusal as a result,
  not an error, and an unchecked refusal reports as saved.
- **Keep an explicit Save** (`SettingsFormPage`'s `save` prop) for forms that create
  something, whose fields must change together, or that destroy something.
- **Report through the three tiers, not ad-hoc text.** The field shows its own status.
  A notice (`components/notices.tsx`: `useNotice()`, levels success / info / warning /
  error) is for what the reader would otherwise miss; a form opts fields into one via
  the hook's `notices` policy, `{ undo: true }` adding Undo (the Undo save raises no
  notice of its own). A failure the field can no longer show raises an error notice
  once (e.g., after leaving the page). Do not hand-roll a "Saved" flash.
- **Notices render in `NoticeViewport`**, which `ShellLayout` places in the main
  column so a notice never covers the docked chat. A page outside the shell renders
  its own.

## Chat state ownership

Three modules divide chat state with explicit, non-overlapping responsibilities:

### 1. Panel presentation (`ChatPanelContext` + `ChatChrome`)
- **Panel-mode constraints live inside `ChatPanelContext` state transitions**
  (`web/src/context/ChatPanelContext.tsx`), never in reactive `useEffect` hooks in
  `ChatChrome` or route wrappers. On workspace overview (`/w/:slug`), `openPanel`,
  `togglePanel`, and `toggleFullscreen` transition directly between `closed` and
  `fullscreen` (suppressing the docked `sidebar`), so every caller (`ChatToggle`,
  `CommandPalette`, `?chat=`, `nb__open_app`) obeys the One-Composer Law without
  special cases.
- **`ChatChrome` is the sole owner of route-change fullscreen collapse**
  (`web/src/components/ChatChrome.tsx`). Route wrappers such as `AppWithChat` must
  not add competing pathname-collapse effects (two functional `toggleFullscreen()`
  calls in the same flush cancel each other out).

### 2. Conversation cache vs. composer drafts (`chatStore`)
- **Conversation slices (`allSlices`, LRU-capped at `MAX_SLICES = 30`)** hold
  server-backed transcripts, streaming state, and SSE connections — safe to evict
  when idle because the server is the source of truth. `evict(exclude)` protects only
  active and streaming slices (plus the incoming slice during `createSlice`), and
  `markInactive` considers only the released slice for eviction when over capacity.
- **Composer drafts (`drafts` map)** are client-owned unsent `{ text, files }` entries
  stored **outside** `ConversationSlice` (`web/src/hooks/chat-store.ts`). Writing a
  draft never allocates or pins a conversation slice, and evicting an idle transcript
  never loses typed text or attachments. `aliasDraft` migrates pre-ID drafts across
  `draft:N → conversationId` remapping when a first turn resolves.
- **Deterministic launcher slots:** Workspace Overview uses `overviewDraftKey(workspaceId)`
  (`overview:<workspaceId>`) and clears its own slot on send while `startNewConversation`
  mints a fresh conversation slice, leaving the panel's unsent chat key untouched.
- **Identity isolation:** `chatStore.syncUser(currentUserId)` owns per-store user
  ownership and resets both slices and drafts whenever a different authenticated user
  mounts or updates in place (and logout calls `chatStore.reset()`).

### 3. Workspace scope (`ChatProvider`)
`ChatProvider` (`web/src/context/ChatContext.tsx`) watches the **focus** workspace,
derived from the `/w/:slug` route and membership-gated — never from
`WorkspaceContext`'s `activeWorkspace`, which reconciles a render after the route
changes and would look like a workspace switch during per-tab restore. Reading
`activeWorkspace` is fine for display-only consumers; the *focus* decision must come
from the route.

The panel holds only a conversation of the focus workspace, because the server finds
a conversation only in the workspace a request names (`404 conversation_not_found`
otherwise on `conversations__get`, the event stream, and Stop):

- **A conversation opens in the focus workspace.** A `?chat=` link names its workspace
  through the `/w/<slug>` route it sits on. The panel never navigates to another
  workspace on the strength of a by-id read.
- **Event streams and Stop name the conversation's own workspace:**
  `conversationMeta.workspaceId`, captured when `conversations__get` reads it or its
  first turn starts (`web/src/hooks/chat-store.ts`), never the active workspace at
  call time.
- **When focus and conversation disagree, the conversation gives.** Re-scoping uses
  the narrow `newConversation()` (returning to the panel's unsent chat, or a fresh one
  once a send was attempted), **not** `chatStore.reset()` (reserved for identity
  change).
- **Two triggers:**
  1. *In-session switch (`A → B`):* re-scopes and clears the open conversation. A
     `null` focus on home/identity routes is *held* (`A → home → A` keeps context).
  2. *Mount / async-focus reconcile:* once `conversationMeta.workspaceId` is known,
     re-scopes if it differs from focus. A not-yet-loaded conversation is left alone.
- **The reconcile is the single guard.** `useChat` knows nothing about workspaces; do
  not add a send-time backstop.

## Shell rules & lifecycle

- **Chat surfaces render only when the instance offers chat**
  (`useChatConfigContext().chat`, from bootstrap `config.chat`): the docked panel and
  its push-over, the top bar's Chat button, the palette's chat action, overview's
  composer and conversation/question rows, `?chat=`/`?ask=` deep links, an app's
  `ui/message` (answered as an error), and `conversation://` opens. Gate any new chat
  surface on that flag, never on a failing call.
- **A link never sends.** `?ask=` fills the composer and waits for the person to press
  send, so an external page or email cannot make the agent act with their tools.
- **`SlotRenderer` effect depends only on `placementKey`** (pass callbacks via refs).
- **Shell components must not consume `ChatContext`** (which re-renders on every
  streamed token); read `ChatConfigContext` instead.
- **The agent moves the screen only from a turn this tab sent and is watching live.**
  Host UI driven by a tool call (`nb__open_app`) subscribes to `chatStore.onToolDone`,
  which fires once per call only on a connection `sendTurn` opened. Never drive UI
  from a rendered transcript or a resumed stream.
- **Auth vs. workspace lifecycle hooks:** `setAuthToken` (`web/src/api/client.ts`)
  fires auth lifecycle handlers on real changes only (equality-guarded);
  `setActiveWorkspaceId` fires the separate workspace lifecycle handlers
  (`addWorkspaceLifecycleHandler`). Holders of identity- or workspace-bound state
  (SSE clients) register there; stateless REST and `/mcp` callers read current values
  per request.

## Main-area views beside the docked chat

`ShellLayout` renders `left-nav | routed main area | docked chat (ChatChrome)`.
Routed views under `/w/:slug/...` render in the chat-adjacent column — not the full
viewport (use `@container` queries per [`web/DESIGN.md`](../web/DESIGN.md)).

- **A routed element is reused across a param-only change.** The `/w/` prefix keeps
  `ChatChrome` mounted, so React Router reuses the same component instance across
  param switches (e.g., `context/:convId` A → B). On a param change, you **must**
  (1) reset per-entity view state (selection, expansion, `useRef` latches) and (2)
  cancel the previous entity's in-flight reads via an effect-cleanup flag so a stale
  `.then` cannot overwrite entity B's view (`ContextInspectorPage.tsx` is the
  reference).
