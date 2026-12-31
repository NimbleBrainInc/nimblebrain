# Web design standards

Rules for authoring UI in `web/`. Rules that govern a single selector live as
comments beside that selector in `index.css` — this file holds the ones that span
files, which is to say the ones you need *before* you write the component.

## Where values come from

`src/theme/palette.ts` is canonical. It generates `src/theme/tokens.generated.css`
(the `:root` / `.dark` blocks) via `bun run gen:theme`. Never edit the generated
file, and never edit a token value anywhere downstream.

`check:theme` runs in `verify:static`, and it is worth knowing exactly what it
does: it regenerates the CSS and fails if the committed output differs. It is a
**freshness guard on the generation step**. Component-level colour discipline is
enforced separately in `src/theme/__tests__/contrast.test.ts`, which scans
`components/` and `pages/` and fails the build if raw Tailwind colour hues
(`text-amber-600`, `bg-emerald-500`, etc.) or undeclared `text-<token>/N` ramps
enter the tree, and verifies that every shared avatar swatch clears 4.5:1
against white text.

## Type

Three faces, each with one job:

| Face | Used for |
|---|---|
| Hanken Grotesk | Display and UI. There is no separate heading face — a heading is Hanken larger and heavier. |
| Newsreader | Agent prose in chat. Nowhere else. |
| JetBrains Mono | Code and monospace accents. |

Chat is the one surface in the product built for **reading**, which is why the
serif appears there and only there. A serif anywhere else reads as decoration.

## Names are for readers

Show an identifier as words: a skill's name goes through `skillDisplayName`
(`src/lib/skill-name.ts`), so `meeting-recaps` reads "Meeting recaps". Links,
lookups and tool calls keep the stored name. The raw form shows only where
someone needs it exactly, such as an editor or a call's input.

## The opacity ramp

The canonical opacity modifiers for colour utilities (the `/N` suffix on `text-`,
`bg-`, and `border-`). Six steps. Pick by intent, and don't invent values in
between — no `/55`, `/70`, `/8`.

| Step | Intent |
|---|---|
| `/5` | Passive hover, resting subtle fill (nav rows, search box at rest) |
| `/10` | Active or selected fill, stronger hover for a discrete control |
| `/20` | Soft border (foreground / sidebar-foreground), faint surface (muted header strips) |
| `/50` | Faint text (placeholder, disabled), default muted surface (muted cards) |
| `/60` | Muted or secondary text, softened border token (`border-border`) |
| `/80` | Emphasized text, primary action hover (`bg-primary`) |

Two pairs are deliberately close and must stay distinct: `/5` vs `/10` (passive
versus control fill), and `/20` vs `/50` (faint versus default muted surface).

shadcn primitives under `components/ui/*` keep their vendored values.

## Chat chrome is ambient until it has something to say

Chrome follows cognitive weight. An element not conveying live information reads
as muted text beside the content, not as a box.

**Use the `.disclosure` primitive.** It already carries the behaviour: text-only
head at rest, box treatment only on `data-expanded="true"`, brand colour on the
leading dot only once active. A new collapsible chat surface should compose it
rather than re-derive at-rest opacity values. The rules live with it in
`index.css`; the tone axis that layers on top is documented at `.turn-pill`.

The bar is stricter than it sounds. Consolidating six status surfaces into a
single activity pill was still judged too loud at rest — one well-designed element
was too visually present. If you are adding chrome so the user knows a thing
exists, that is the signal to make it quieter, not louder.

## Chat and composer UX invariants

Hard rules for the chat shell, workspace overview, and composer surfaces. Breaking
any of these is a UX regression, not a variation.

- **One composer per viewport.** Never render two visible chat input boxes on
  screen at the same time, and never bind two mounted composers to the same draft
  key. On workspace overview (`/w/:slug`), the docked side drawer is suppressed
  (opening chat goes fullscreen over overview), and the overview composer always
  owns an isolated fresh draft that starts a new conversation on send.
- **Zero inline shortcut noise.** Do not render persistent `<kbd>` hint strips
  beneath composers or controls. Keyboard shortcuts live in button tooltips, the
  command palette (`⌘K`), and the `?` shortcuts modal.
- **Web-safe global chords across shell and iframes.** Never rely on
  browser-reserved chords (`⌘N`, `⌘T`, `⌘W`, `⌘⇧N`) as the only binding for a
  core shell action. Primary chords (such as `⇧⌘O` for new chat) must work in
  standard browser tabs and relay from embedded Synapse app iframes via
  `ai.nimblebrain/keydown`.
- **Composer controls separate configure from execute.** Attachments and the
  model selector sit on the left of the composer action row; the sole primary
  action (Send / Stop) sits on the right. Provider marks in the model selector
  print in one monochrome ink (`currentColor`), never multi-colour vendor badges,
  and all control chevrons/checkmarks use Lucide icons rather than Unicode glyphs.
- **One live indicator per work phase.** An in-flight assistant phase renders at
  most one active status row with stable vertical height — never two simultaneous
  active indicators and never a `1 → 2 → 1` row jump between tool calls and
  post-tool analysis. Active status labels use foreground text (never action-blue
  body text); the brand accent lives on the pulsing leading dot (`.live-dot`),
  which transitions seamlessly into the static `.disclosure__dot` once settled.
- **Dark surfaces earn their boundaries.** Text contrast alone (4.5:1) is not
  enough in dark mode: interactive inputs (especially the resting composer) carry
  an explicit `border-input` boundary on `bg-card` rather than `border-transparent`
  on a near-identical ground.

## Main-area views are not viewport-width

Routed views under `/w/:slug/...` render in the main-area slot **left of the
docked chat**. Their width is that chat-adjacent column, which shrinks as the chat
docks or the window narrows. It is not the viewport.

Lay them out single-column, or with `@container` queries. Never viewport `md:` /
`lg:` breakpoints — a viewport breakpoint lies about the slot's real width, and a
two-pane master/detail collapses into nested unreadable scroll regions the moment
the chat is docked. Reference: `pages/ContextInspectorPage.tsx`, one scrolling
column with each layer's body expanding in place.

## The page gutter

The gutter is the host's token, like colour, font and radius: `spacing` in
`src/theme/palette.ts` holds the wide and narrow values and the breakpoint, all
equal to the Synapse kit's defaults. Host chrome and pages inset by
`--page-gutter`, never a hand-picked `px-*`; it narrows when the main column
(`@container main`) is at or under the breakpoint, the same column an app's
iframe fills, so the shell's inset and an app's line up at every width.
A settings page takes it from `SettingsShell`'s content column and sets no
inset of its own; any other routed page puts it on its outermost content
container, or on each full-bleed section of a page whose sections run edge to
edge (`pages/ContextInspectorPage.tsx`). Padding inside a component (a card, a
row's control, a menu) is not the gutter.

The host never pads an app's slot. An app gets both values (`--nb-gutter-wide`
and `--nb-gutter-narrow` in its style block) and decides where to inset, because some panes run edge to
edge. Never send an app `--nb-gutter`: the kit reads it at every width, so it
would stop the app's gutter narrowing.

## Settings pages

Every settings page renders in `SettingsShell`, which sets the one content width
(`max-w-4xl`, left-aligned beside the nav). A page or template sets no width of
its own, so moving between tabs never moves the content. A page's header title is
its tab's label in the settings nav.

A settings page's layout steps query the `settings` container, the shell's
content column (`@xl/settings:grid-cols-3`), never `main`: the side nav takes
part of `main`, so the main column overstates the page's width.

## Tooltips

Every icon-only control gets a `Tooltip` (`components/ui/tooltip.tsx`); a
control with a visible text label gets none. The trigger keeps its own
`aria-label`, because the tooltip is not its accessible name. Never use a
native `title` on an icon button: it shows late, unstyled, and never with a
shortcut.

- **Status, not a name:** a control with a visible label may take a tooltip
  for status that label cannot show, shown only while that status holds
  (`disabled` otherwise): the workspace switcher names which other workspaces
  have unread items.
- **Label:** what the control does, in a few words, sentence case: "Search",
  "Close sidebar", "New chat". Not its icon's name, not a sentence.
- **Shortcut:** pass the chord from `lib/shortcuts` (`shortcut={SHORTCUTS.chat}`),
  never a typed string, and set the trigger's `aria-keyshortcuts` from the same
  entry (`ariaKeyShortcuts`). The registry is the one definition the key
  handler, the tooltip, and the shortcuts sheet all read, so they cannot
  disagree, and it shows ⌘ on Apple and Ctrl elsewhere.
- **Side:** away from the nearest screen edge: `right` on the sidebar rail,
  `bottom` in a top toolbar (the default), `left` on the right edge.
- **Groups:** wrap a toolbar or rail in `TooltipProvider` so the first tooltip
  waits and its neighbors then show at once.

## Motion

Reveal motion is gated on `prefers-reduced-motion`. Anything new that animates
follows the same gate.
