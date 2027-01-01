# Architecture

On-demand subsystem architecture docs for NimbleBrain: current state ownership,
layer contracts, component boundaries, and lifecycles.

## How docs are layered in this repo

Each document has one job, organized by **load frequency × blast radius**:

| Layer | Home | Auto-loaded? | Purpose |
|---|---|---|---|
| **Operating manual & router** | Root [`AGENTS.md`](../AGENTS.md) | Always | Build/verify commands, global non-negotiables (tenancy, prompt security, layering), and pointers. Hard cap: **≤ 12 KiB**. |
| **Local gotchas & pointers** | Nested `<dir>/AGENTS.md` | On dir touch | Directory-specific test/build traps and 1-line pointers to deep docs. Root + nested chain cap: **≤ 24 KiB** (enforced by `bun run check:agents-budget`, keeping headroom under Codex's 32 KiB limit). |
| **Subsystem architecture** | `architecture/<area>.md` | On demand | How a subsystem works today: ownership boundaries, invariants, data flow, and lifecycles. Read when changing that subsystem. |
| **Domain model** | [`CONTEXT.md`](../CONTEXT.md) | On demand | What the domain nouns mean and the product-level invariants. |
| **Decisions** | [`adr/`](../adr) | On demand | Why an architectural choice was made and what alternatives were rejected. |
| **UI design standards** | [`web/DESIGN.md`](../web/DESIGN.md) | On demand | Cross-cutting visual, layout, and UX invariants for `web/`. |
| **Mechanical style rules** | [`CODE_STYLE.md`](../CODE_STYLE.md) | In CI | Lintable syntax/pattern rules enforced by Biome Grit plugins or `check:*` scripts. |
| **Dev & release runbooks** | [`CONTRIBUTING.md`](../CONTRIBUTING.md), [`RELEASING.md`](../RELEASING.md) | On demand | Local dev launchers, worktree setup, demo seeds, changelog/release procedures. |

## Documents

| File | Covers |
|---|---|
| [`plugin-connections.md`](./plugin-connections.md) | Connections several plugins name: which plugin's settings one runs on, and when an update or a removal moves it |
| [`web-shell.md`](./web-shell.md) | First-party React web shell (`web/`): workspace write gating, autosave forms & notices, chat panel state ownership, workspace scope, draft-store decoupling, and main-area route reuse |

## Shrinking oversized nested `AGENTS.md` files

`scripts/check-agents-budget.ts` enforces the 12 KiB root cap and 24 KiB chain cap
in `verify:static`. Pre-existing nested guides that currently exceed the chain cap
are locked by a shrink-only ratchet in that script:

1. Extract subsystem architecture prose from `<dir>/AGENTS.md` into `architecture/<area>.md`.
2. Leave `<dir>/AGENTS.md` thin (test traps, non-obvious local gotchas, and a 1-line pointer to `architecture/<area>.md`).
3. Lower its byte count in `GRANDFATHERED_FILE_BYTES` in `scripts/check-agents-budget.ts` after partial trims, and remove it once its chain is ≤ 24 KiB.
