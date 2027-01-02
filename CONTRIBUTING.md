# Contributing to NimbleBrain

Thanks for your interest in contributing. This guide covers how to set up the development environment, run tests, and submit changes.

## Prerequisites

- [Bun](https://bun.sh) >= 1.2 (the repo pins the exact version in `package.json`'s `packageManager`)
- [Node.js](https://nodejs.org) >= 22 (required by some web tooling)
- Docker (optional, for container-based development)

## Setup

```bash
git clone https://github.com/NimbleBrainInc/nimblebrain.git
cd nimblebrain

# Install API dependencies
bun install

# Install web client dependencies
cd web && bun install && cd ..

# Install each platform app's UI dependencies (src/platform/*/ui)
bun run install:platform-apps

# Copy the environment template and fill in at least one LLM provider key
cp .env.example .env
# Edit .env — set ANTHROPIC_API_KEY (or OPENAI_API_KEY / GEMINI_API_KEY / GREENPT_API_KEY / NEBIUS_API_KEY / XAI_API_KEY / CLOUDFLARE_API_KEY with CLOUDFLARE_ACCOUNT_ID)
```

## Running Locally

```bash
bun run dev        # API (:27247, auto-restart) + web client (:27246, HMR) — single terminal
bun run dev:api    # API only
bun run dev:web    # Web client only
bun run dev:worktree     # Isolated workdir on alt ports (:27271 / :27270), no login
bun run dev:plugins-demo # Seeded mock catalog on alt ports (:27255 / :27254), no login
```

Output is prefixed `[api]` / `[web]`. Ctrl+C stops both.

### Dev launcher behavior

- **Fresh checkout prep:** `dev`, `dev:empty`, `dev:minimal`, `dev:docs-demo`, `dev:plugins-demo`, and `dev:worktree` install `web/` dependencies and build any platform app UI missing its `dist/index.html`; `dev:worktree` also installs root dependencies. Only what is absent is done.
- **Dev identity provider:** `serve` refuses a workdir with no `instance.json` (ADR-0040), so every launcher goes through `scripts/dev.ts`, which writes `{"auth":{"adapter":"dev"}}` when absent. Never make the runtime or server infer dev from a missing file.
- **Agent worker:** `scripts/dev.ts` starts the pinned `nimblebrain-agent` worker (`serve`, `NB_AGENT_AUTH=none` on `127.0.0.1`, port = API port + 100 or `NB_AGENT_PORT`, `NB_AGENT_BIN` for another build, no provider keys) and sets `NB_AGENT_RUNTIME=nimblebrain-agent`, unless `NB_AGENT_RUNTIME` is set or `<workdir>/nimblebrain.json` sets `execution` (the file wins over env). The runtime refuses to start with no worker named.
- **App UI rebuilds:** `bun run dev` does **not** watch or rebuild app UIs (`src/platform/<name>/ui/dist/index.html`, `packages/<name>/ui/dist/index.html`). After editing an app UI, run `bun run build:platform-apps` and restart the dev server.

### Worktree dev (`bun run dev:worktree`)

Runs the platform from any git worktree against a worktree-local workdir, on alt ports, with no login, so a feature branch can be QA'd without disturbing `~/.nimblebrain` or another worktree.

| Setting | Value |
|---|---|
| Workdir | `<worktree>/.nimblebrain-worktree/` (auto-seeded; gitignored) |
| Config | `<worktree>/.nimblebrain-worktree/nimblebrain.json` (auto-seeded on first run) |
| API / Web ports | 27271 / 27270 (override via `NB_API_PORT` / `NB_WEB_PORT`) |
| Auth | `dev` adapter, written to `<workdir>/instance.json` when absent |
| Agent worker | `nimblebrain-agent` on `127.0.0.1:27371` (override via `NB_AGENT_PORT`; exported `NB_AGENT_RUNTIME` starts none) |
| Origins | `NB_PUBLIC_ORIGIN`, `ALLOWED_ORIGINS`, `NB_WEB_URL` = `http://localhost:<web port>`, unless exported in shell |
| LLM keys | Shell env first, else `<worktree>/.env`; never another checkout's `.env` |

- **Port-owned origins:** `scripts/dev.ts` loads `.env` itself and overrides origins for the alt-port launchers (`dev:worktree`, `dev:empty`, `dev:minimal`, `dev:docs-demo`, `dev:plugins-demo`, which run under `bun --no-env-file` so `.env` doesn't masquerade as shell env). `dev` and `dev:api` keep Bun's `.env` load. Under `--no-web`, origins use the API port and `NB_WEB_URL` is left alone.
- **1Password keys:** `op run --env-file=.env.op -- bun run dev:worktree` injects keys from the `dev-env` item in your 1Password `Employee` vault as shell variables; `.env.example` is for contributors without 1Password.
- Reset with `rm -rf .nimblebrain-worktree && bun run dev:worktree`. Share state across worktrees with `NB_WORK_DIR=/abs/path bun run dev:worktree`.

### Plugins demo (`bun run dev:plugins-demo`)

`scripts/dev-plugins-demo.ts` starts mock MCP servers, seeds `.environments/plugins-demo/`, and runs `scripts/dev.ts` with the demo catalog (`.environments/plugins-demo/catalog/`, converted into `listing/`) on API / Web ports 27255 / 27254 so plugin/skill pages and chat labels can be QA'd at scale without sign-in. Fixtures live in `scripts/lib/plugins-demo/fixtures.ts`; `test/integration/plugins-demo-seed.test.ts` verifies every state.

- **Dev tooling, not a migration:** runs before every launch, writes only the demo workdir, and goes through the runtime's stores (`WorkspaceStore`, `IdentityConnectorStore`, `PermissionStore`, `McpOAuthRecords`, skill writer, plugin record store, managed-skill writer, conversation store) idempotently so boot derives each state cleanly.
- **How each state is produced:** Connected = mock server added by URL; Failed = refusing/503/404 URL; Needs sign-in = catalog row without tokens; Sign-in expired = `auth_lost` flag without tokens; Needs setup = static-auth row without client secret; connected personal plugin holds placeholder tokens (`.example` host); Installed from the catalog (a skill on its own, and a plugin with a server and unbound skills) = an installed-plugin record plus its managed skills, listed at a fictional artifact URL.
- Mock ports are OS-assigned and rewritten each launch. Reset with `git clean -fdX .environments/plugins-demo`.

## Verification

Before submitting a PR, run the full verification suite. It is what CI runs, and it needs the
`web/` and platform app installs from Setup:

```bash
bun run verify     # format check, lint, typecheck and checks → unit, web, platform app and CLI tests → integration tests
```

- **Changing CI checks:** `.github/workflows/ci.yml` runs the `verify:*` subscripts in `package.json`. To add or change a check, edit the matching subscript; if CI catches something `verify` missed, fix the subscript rather than a checklist.
- **Frozen lockfiles:** CI, Dockerfiles, and `install:platform-apps` pass `--frozen-lockfile`. If a frozen install fails, a `package.json` moved without its `bun.lock` — run `bun install` in that package directory and commit the lockfile.

Individual steps:

```bash
bun run lint       # Biome linter, over the paths in package.json's lint script
bun run check      # TypeScript type check
bun run test       # Unit + integration tests
bun run eval       # LLM evals — requires ANTHROPIC_API_KEY (not in CI)
```

LLM evals (`test/eval/`) send real messages to Claude and assert on agent behavior (e.g., correct tool discovery). They cost real money and are not part of `verify`. Run them manually when changing prompts, skills, or tool surfacing logic.

### Testing conventions

- **Every bun process in the test path passes `--no-env-file`.** Bun auto-loads `.env`, which would otherwise expose local developer keys to test runs and break unconfigured-path assertions. The flag does not propagate to child processes, so pass it on every `test:*` script, spawned `bun` in tests, and ad-hoc runs (`bun test --no-env-file <file>`). Exported shell vars still apply. `test:web` and `test:platform-apps` run in their own directories without credentials. (Tracked repo-wide in #839.)
- **Biome in `test/`:** lints with the same rules as `src/` except `noExcessiveCognitiveComplexity` (protocol fakes dispatch in one table) and `noTemplateCurlyInString` (literal `${VAR}` is test data). Web tests also turn off `noComponentHookFactories`: a probe component defined inside a test closes over that test's variables and is created once, so it never remounts.
- **Biome skips Markdown:** the `.md` files under `src/` include skills and prompts, where a reformat changes the text a model reads and the size of a budgeted guide.
- **One-off data migrations:** write and run from a work branch (dry-run, then apply with runtime stopped), then delete — never commit completed migration scripts. Boot-time reconciles live beside the store that owns the storage.
- **CHANGELOG entries:** target ~250–350 words per release (`### Highlights` with 3–5 one-sentence bullets, then `Breaking` / `Added` / `Changed` / `Fixed` / `Removed`, one line per bullet, link out for depth). Under `Breaking`, state stored-data changes and the upgrade floor, never a script to run. Omit internal refactors and CI tweaks.

## Code Style

- Formatter and linter: [Biome](https://biomejs.dev). Run `bun run format` to auto-fix.
- TypeScript strict mode is enabled. No `any` without justification.
- No default exports in `src/` — named exports only.
- Tests live in `test/` and mirror the `src/` directory structure.

## Making Changes

1. Fork the repo and create a branch from `main`.
2. Make your changes in `src/` or `web/src/`.
3. Add or update tests in `test/` for any logic changes.
4. Run `bun run verify` and ensure it passes cleanly.
5. Open a pull request against `main`.

## Commit checks (optional)

Two quick checks can run each time you commit: Biome on the files you changed, and a check that
no internal hostname slips into this public repo. They are off until you turn them on, and CI
runs the same checks whether you do or not.

Install [prek](https://prek.j178.dev/installation/), then run this once in your clone:

```bash
prek install --allow-missing-config
```

The flag lets you commit on branches that predate the checks. If you already use
[pre-commit](https://pre-commit.com), it reads the same file: `pre-commit install
--allow-missing-config`.

When Biome fixes something, the commit stops so you can look at the change. Run `git add` and
commit again. `git commit --no-verify` skips the checks once, and `prek uninstall` removes them.

On Windows, clone with
`git clone -c core.autocrlf=false https://github.com/NimbleBrainInc/nimblebrain.git`.
Biome writes LF line endings, and with Git's default setting a file it checked can show as
modified when nothing in it changed.

## Pull Request Guidelines

- Keep PRs focused — one logical change per PR.
- Describe *why* the change is needed, not just what it does.
- If the PR resolves an issue, link it with a closing keyword (`Closes #123`) so it auto-closes on merge. Use `Related to #123` for issues the PR touches but doesn't fully resolve.

## Reporting Issues

Use [GitHub Issues](https://github.com/NimbleBrainInc/nimblebrain/issues). Include:
- What you expected to happen
- What actually happened
- Steps to reproduce
- Bun version (`bun --version`) and OS

Do not open an issue for a security vulnerability. Follow [SECURITY.md](SECURITY.md) instead.

### How we prioritize

A new issue starts with the `needs-triage` label. A maintainer reads it, then either accepts it
and gives it a priority, or closes it and says why. If we close yours and you disagree, reply on
the issue with who is affected and we will look again.

Priority says when we plan to do the work. It is the **Priority** field on the issue:

| Priority | When we do it | Typical reason |
|---|---|---|
| `P0` | Now, before anything else | Harm is happening: an outage, or data being lost or leaked |
| `P1` | Next, before planned work | Someone is blocked with no workaround, or data or security is exposed |
| `P2` | In its turn | There is a workaround, or it is ordinary planned work |
| `P3` | When there is room | Worth doing, and nobody is hurt by waiting |

Maintainers set the priority. You can help by saying who is affected, how often it happens, and
whether you found a workaround. A priority is not a promise of a date, and a `P3` is a good one to
pick up yourself: comment on the issue first so we can tell you if someone has started.

## License

By contributing, you agree that your contributions will be licensed under the [Apache License, Version 2.0](LICENSE).
