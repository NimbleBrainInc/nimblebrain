# Views: the A2UI renderer

The document the web shell draws a declarative (A2UI v1.0) view with, and the
platform source that serves it. ADR-0087 is the decision; `src/platform/AGENTS.md`
has the rules every platform app follows.

## The source

- **It has a UI and no tools, and it is not an app.** `source.ts` serves one
  resource, `ui://views/layout`, and declares no placement. Its name is in
  `HOST_DOCUMENT_SOURCES` (`src/tools/host-document-sources.ts`), which keeps it
  out of `nb__status` and out of a workspace's `resources/list`. Never give it a
  tool, a placement or `instructions`: each one shows it to a model or a person
  as an app.
- **`catalogs.ts` lists the catalog ids the renderer draws**, for the runtime to
  read, and imports nothing. `ui/src/catalogs.test.ts` holds it equal to what the
  renderer registers. Change the two together.

## The document (`ui/`)

- **It acts on one message and sends nothing back.** The host sends one
  `ui/notifications/tool-result`; `hydrate.ts` applies it in the extension's
  order: `_meta["org.a2ui/ui"].messages`, then each `application/a2ui+json`
  embedded resource, then `structuredContent` as a surface's root data. It calls
  no tool and reads no resource. An `event` action is not sent; the person sees
  a notice where they acted. The basic catalog's `openUrl` is the one request it
  makes, through the bridge's open-link.
- **It loads nothing from the network.** The frame's content policy allows no
  connection, so a remote URL in an element is a broken element. `Image`,
  `Video`, `AudioPlayer` and `Icon` are ours for that reason (`ui/src/catalogs.ts`).
  A reference component that needs the network gets the same replacement.
- **A chart spec is hostile input.** `chart.ts` is the only place a Vega view is
  built: `ast: true`, the expression interpreter, and a loader that refuses every
  URL. Never add `vega-embed`, a compiled expression, or a loader that fetches.
  A paint (`fill`, `stroke`) and a cursor reach the page as CSS without passing
  the loader, so the interpreter's encoders refuse text CSS could read as naming
  a resource. Signal bindings are off and the `cursor` signal is removed: each
  writes to the page with no encoder between. A new channel or feature that
  writes a spec's value to the page gets the same check before it draws.
  Inline CSV or TSV text is the one input Vega reads with generated code; the
  frame refuses that, so such a chart shows a note. Rows given as JSON draw.
- **A value from a result is text.** Cells and labels are React text nodes. The
  one string that becomes HTML is `Text`'s Markdown: sanitized by the reference
  renderer, then stripped of images, links and URL attributes (`markdown.ts`).
- **One processor per tool result** (`createView`), so a surface belongs to the
  call that made it. **Messages apply one at a time**, so one that fails
  validation is skipped and the rest apply. A view with no surface that has a
  `root` component says it could not be drawn; it never leaves an empty frame.
- **Colors and fonts are the host's CSS variables.** `index.css` maps the
  reference catalog's `--a2ui-*` variables onto them and `theme.ts` reads them
  for a chart. No literal color.
- **`ui/src` imports nothing outside `ui/`.** The image build copies each UI
  directory alone before it builds it. Tests may import `../catalogs.ts`.

## Dependencies and emitted files

- **`@a2ui/*` and `vega*` are pinned to exact versions** in `ui/package.json`.
  An upgrade is a change that passes this package's tests.
- **`schemas/a2ui/catalogs/table/v1/catalog.json` is emitted** from
  `ui/src/table-catalog.ts` by `bun run gen:views-table-catalog`, and
  **`ui/src/icons.json`** from the icons package by `bun run gen:icons` in `ui/`.
  A test fails when either differs from its source. Never edit the output.

## Tests

`bun run test:platform-apps`. Both kinds are required: layouts the renderer must
draw, and hostile layouts and chart specs that must load nothing and run nothing.
A hostile case asserts three things: no transport was used
(`network.calls`), no element names a remote URL (`remoteReferences`), and, for
a chart, nothing reached `Function` or `eval`. A test calls `installDom()`
before it imports anything that draws.
