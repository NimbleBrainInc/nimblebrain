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
```

Output is prefixed `[api]` / `[web]`. Ctrl+C stops both.

## Verification

Before submitting a PR, run the full verification suite. It is what CI runs, and it needs the
`web/` and platform app installs from Setup:

```bash
bun run verify     # format check, lint, typecheck and checks → unit, web, platform app and CLI tests → integration tests
```

Individual steps:

```bash
bun run lint       # Biome linter, over the paths in package.json's lint script
bun run check      # TypeScript type check
bun run test       # Unit + integration tests
bun run eval       # LLM evals — requires ANTHROPIC_API_KEY (not in CI)
```

LLM evals (`test/eval/`) send real messages to Claude and assert on agent behavior (e.g., correct tool discovery). They cost real money and are not part of `verify`. Run them manually when changing prompts, skills, or tool surfacing logic.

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

## License

By contributing, you agree that your contributions will be licensed under the [Apache License, Version 2.0](LICENSE).
