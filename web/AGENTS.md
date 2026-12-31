# Web client

Scope: the first-party React shell under `web/` (a separate `package.json`).

## Where to look

- **Architecture & state ownership:** [`../architecture/web-shell.md`](../architecture/web-shell.md) — workspace write gating, autosave forms & notices, chat panel state (`ChatPanelContext`, `ChatChrome`, `chatStore`, `ChatProvider`), shell lifecycle rules, and param-only route reuse.
- **Visual, layout, and UX invariants:** [`./DESIGN.md`](./DESIGN.md) — tokens, type, opacity ramp, ambient chrome, chat/composer UX invariants, container queries, and page gutter.
- **Iframe bridge protocol:** [`./src/bridge/AGENTS.md`](./src/bridge/AGENTS.md).
- **Server-side write authz mirrored here:** [`../src/workspace/AGENTS.md`](../src/workspace/AGENTS.md).

## Tests & static checks

- **Run `bun run test` (inside `web/`), never bare `bun test`.** The script passes `--isolate`. `mock.module` is process-global and never unwinds, so without isolation a test file's mock rewrites imports for later files (`test/setup.ts` snapshots included) and tests pass or fail by file order. `bunfig.toml` does not honor `isolate`, so the flag lives on the script.
- **`check:web-tests` (in `verify:static`)** typechecks `src/**/*.test.ts(x)`, `src/**/__tests__`, and `test/` under `tsconfig.test.json`. Type stubs against the real signature (`mock<typeof ApiClient.fn>(…)` with `import type * as ApiClient from "../api/client"`), not inline bodies. Import test APIs from `bun:test` (never `vitest`, which `tsc` leaves untyped).
- **Never leak web-only *value* imports into `web/src/bridge/*`** — backend unit tests (`Unit Tests (root deps only)`) import the shared bridge protocol without `web/node_modules`. Keep web-only deps type-only and inject values at the browser entry (`web/src/sentry.ts`).

## High-blast-radius gotchas

- **Workspace writes:** gate writes with `canWriteWorkspace(membershipRole)` (no org-admin bypass), never `roleAtLeast(role, "ws_admin")` (that is for reach). Membership management (`canManageWorkspaceMembers`) is the one intentional org-admin bypass.
- **Shell performance:** shell chrome components must consume `ChatConfigContext`, never `ChatContext` (which updates per streamed token).
- **Chat enabled gate:** every chat surface, shortcut, and deep link must respect `useChatConfigContext().chat`; `?ask=` links pre-fill only and never auto-send.
- **No raw Tailwind hues or hand-edited tokens:** edit `src/theme/palette.ts` and run `bun run gen:theme`; `check:theme` and `src/theme/__tests__/contrast.test.ts` fail CI on drift or raw palette classes in `components/` and `pages/`.
