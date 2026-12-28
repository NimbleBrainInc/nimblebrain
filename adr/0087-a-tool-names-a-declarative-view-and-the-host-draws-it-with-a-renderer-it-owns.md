# 0087. A tool names a declarative view, and the host draws it with a renderer it owns

- Status: Accepted
- Date: 2026-12-19
- Serves: orchestrate remote MCP
- Related: [ADR-0085](./0085-a-dataset-is-a-view-over-files-and-a-plugin-answers-it-with-sql.md) (a chart of a query's result), [ADR-0079](./0079-a-tool-set-to-ask-runs-only-as-the-request-a-person-approved.md) (a call a person approves)

## Context

A tool shows its result in chat one way: as an MCP App. The tool names a `ui://`
resource, its server ships an HTML document, and the web shell runs that document in a
sandboxed frame and hands it the result's `structuredContent`.

- **A view that only shows a result costs a whole app.** A table or a chart of rows
  needs a bundle, a build, the bridge handshake and its own handling of theme and size,
  once per server.
- **Without a view, the model draws.** A remote tool's rows reach the model as text, and
  it retypes them into a table. The rows are paid for twice, and a retyped number can be
  wrong. ADR-0085 keeps arithmetic out of the model; drawing has the same problem.
- **A2UI separates a view's layout from its data.** Under the
  [A2UI MCP extension](https://github.com/google/A2UI/blob/main/specification/v1_0/extensions/mcp/docs/a2ui_extension_specification.md)
  (`org.a2ui/ui`), a server publishes a layout as an `a2ui://` resource: components, as
  JSON, bound to paths in a data model. A tool names the layout, and its result's
  `structuredContent` is the data. No code crosses, and the host draws with components of
  its own, so a client that runs no web view can draw the same layout.
- **What the runtime does with a result depends on whether its tool has a view.** With
  one, `structuredContent` is the view's: it is not carried to the model as text, a
  result over the model's bound is replaced by a pointer to the view, and the result is
  stored with the call so a reopened conversation draws it again. Without one, a remote
  server's `structuredContent` is carried to the model as text. A second kind of view
  has to get the first treatment, from one rule.
- **A declarative view is still untrusted input.** The layout is the server's, and the
  data may hold strings a third party wrote. A chart grammar reads URLs and evaluates
  expressions: Vega loads data, lookups and images through its loader, and compiles
  expressions to code unless it runs them with its interpreter. The reference chart
  component embeds Vega with its defaults, so it needs `unsafe-eval` and fetches what a
  chart names.
- **The protocol is at 1.0 and its packages are not.** The reference renderer packages
  are 0.x and change incompatibly between releases. Its published catalogs hold layout,
  text, inputs, media and a chart, and no table.

## Decision

**A view is a description. A tool names a layout its server publishes, its result is the
data, and a renderer the host owns draws it. The model gets the result's text, and
nothing the view is drawn from.**

### The runtime speaks the A2UI MCP extension

**The runtime claims `org.a2ui/ui` to every server**, with the catalogs its renderer
draws as its renderer capabilities, as it claims MCP Apps.

**One rule answers "which view does this call have".** It reads the result's
`_meta["org.a2ui/ui"].resourceUri`, then the tool's, by the extension's precedence, and
then the tool's `_meta.ui.resourceUri`. A tool with both an A2UI layout and an MCP App
draws the layout, the extension's default, and never both. A result that names an empty
list draws no layout.

**Everything the runtime does for a call with a view follows from that one answer**,
whichever kind the view is:

- the result's `structuredContent` is not carried to the model as text;
- a result over the model's bound is replaced by the pointer to the view;
- the result's `structuredContent` is stored with the call, under the bound stored view
  state already has;
- the conversation's event names the view, so the web shell mounts it.

**Visibility is read from `_meta["org.a2ui/ui"].visibility`, then `_meta.ui.visibility`.**
The extension's four reserved tool names are never offered to a model, whatever their
server declares.

**A layout is read from the tool's own server**, by `resources/read`, and only for an
`a2ui://` URI.

### One renderer, in the frame an app runs in

**The host serves one renderer document**, from a platform app of its own. A call's view
is that document in a sandboxed frame of its own, as an app's view is. The shell reads the layout, hands the
frame the layout and the result, and the renderer applies them in the extension's order.

- **The frame loads nothing from the network.** Its content policy allows no connection
  and no remote image, script, style or font. An app's frame allows remote images; a
  layout is drawn from data the server did not write, so this one does not.
- **One frame per call.** A surface belongs to the call that made it, which is the
  isolation the extension requires between conversations and between servers. A second
  call draws its own view and never updates an earlier one.
- **The host's theme reaches the renderer** as it reaches an app, so a view looks like
  the workspace it is in.
- **The reference packages are pinned to exact versions**, and an upgrade is a change
  that passes the renderer's own tests: layouts it must draw, and hostile layouts and
  chart specs that must make no request. The wire is the standard's; the renderer is
  ours to replace.

Drawing in a frame is not what the extension has in mind, which is the host's own
components in the host's own document. The frame is the trust boundary the shell already
has for a server's content, and it costs a view nothing a person can see.

### What it draws

- **The A2UI basic catalog**, as the reference renderer implements it. A component that
  needs the network (a remote image, audio, video) shows that it could not load.
- **Charts, by the A2UI `VegaChart` catalog**: its identifier and its schema, with an
  implementation of our own. It runs Vega's interpreter, never compiled expressions, and
  its loader refuses every URL, so a chart's data is in its spec or it has none.
- **A table, by one component of our own**, `Table`, in a catalog NimbleBrain publishes
  beside its contract documents. No published catalog has a grid whose columns align.
  It is the only component we define, and it goes when a standard catalog has one.
- **Not the A2UI MCP catalog.** Its `callMcpTool` and its embedded app are calls a view
  makes, which the first version does not send.

### The first version draws, and sends nothing back

**A view changes only its own state**: a tab, a sort, a field. An event a layout would
send to its server is not sent, and the renderer says so where the person acted. The
runtime sends no renderer data model, and follows no resource subscription.

A call a view makes on a person's click is a call nobody typed. Whether it runs at once
or waits for the person is ADR-0079's rule, and views send nothing until that rule holds
for them.

### What a reopened conversation draws

**The result's `structuredContent` is stored; the layout is not.** A reopened
conversation reads the layout from the server again and draws the stored data with it.
A stored call names its view only when those two draw it: one layout, and no data the
result carried another way (messages of its own, an embedded A2UI resource, a named
surface for its data). Otherwise, and when the data is over the bound, the server is gone
or the layout no longer reads, the call shows its text, which every result carries.

### The first view: a chart of a query's result

**The datasets plugin gains a tool that shows a query's result** (ADR-0085, "a chart of
a result"), as a minor of its contract. It runs the statement `query` runs and answers:

- as text, what the model needs to talk about the result: its row count, its columns
  and its first rows;
- as `structuredContent`, the rows and the chart built from the caller's description of
  it;
- a layout of the plugin's own, a `VegaChart` over a `Table`.

The model writes the SQL and says what to plot. It never types a row.

### Later, each on its own

- **Views that act**: an event to the server, and a tool call from a view, once ADR-0079
  decides how a person approves one.
- **A view the agent composes** over a result it holds by reference. Without the
  reference the model types the rows, which is what this decision removes.
- **Drawing without a frame**: natively in a mobile client, or in the shell's own
  document, from the same layouts.
- **Live views**: a layout or its data updated after the call.

## Consequences

- Showing a result costs a server one JSON layout and the rows. A server needs no
  bundle, build or bridge code for it.
- A drawn result is exact: the numbers on screen are the tool's, not the model's copy.
- The model knows of a view's rows only what the tool's text says. A tool that says too
  little leaves the model unable to discuss what the person is looking at.
- There are two kinds of view to explain. An app is for something a person works in; a
  layout is for showing a result.
- The renderer is a dependency that moves. Each upgrade is deliberate work, and the
  renderer document is large, because a chart grammar is. It loads only when a view
  mounts.
- A layout's remote image does not show, and a chart cannot load data by URL. A server
  that depends on either shows less here than on a host that draws in its own document.
- A view over the stored bound is drawn once and is text when the conversation is
  reopened. The datasets plugin's own answer bound is under it.
- A server that requires the MCP catalog gets our capabilities, finds it missing, and
  answers text.
- The claim is true of the web shell. A client that reads a conversation through the
  conversations contract gets a call's text and draws nothing.
- Until a server outside NimbleBrain publishes a layout, or a client draws one natively,
  a single shared chart app would look the same to a person. The standard wire is what
  this buys before then.

## Alternatives considered

- **Draw in the shell's own document.** What the extension intends, and it puts a
  server's layout, a third party's strings and a chart grammar in the origin that holds
  the person's session.
- **Each server bundles a renderer in an MCP App.** Works on any MCP Apps host, and every
  server ships and upgrades its own copy of a renderer that moves.
- **The model writes the A2UI messages.** The most flexible, and the rows pass through
  the model to be drawn.
- **One shared chart-and-table app, and no new protocol.** The same picture today, behind
  a private agreement between our servers and our app that no other server or client can
  use.
- **The reference chart component as shipped.** Needs `unsafe-eval` in the frame and
  fetches the URLs a chart names.
- **A chart component with a schema of our own.** Charts written for it draw nowhere
  else, when the standard catalog's schema already carries them.
- **Build a table from the basic catalog's rows and columns.** Each row lays out alone,
  so columns do not align.
- **Store the layout with the result.** A reopened view would never change, and every
  call would carry a copy of the same layout.
