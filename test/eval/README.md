# Evals

Evals call real models and cost real money. They are not part of `bun run test` or
`bun run verify`, and CI does not run them.

## Behavior suite

`behavior.eval.test.ts` runs a fixed set of tasks on the runtime's own prompt and tool
surface, on up to six models, and holds each task × model cell to a recorded pass bar.

What is real and what is a fixture:

- **Real:** the system text (`composeSystemSegments`) with the core, builtin and default
  plugins' skills. The tool surface (`runToolSurface`) on both paths:
  - the call-tool path, where `nb__call_tool` reaches unlisted tools;
  - the promote path, where `nb__manage_tools` promotes them.
- **Real:** the system tools, from their own factories. Also the files plugin's tools, from
  its contract.
- **Real:** the turn itself, which runs on `AgentEngine` through the runtime's model
  resolver.
- **Fixtures** (`fixtures/`): the installed apps and their tools, which answer with canned
  text, and three workspace skills.

The tasks:

| Task | Checks |
|---|---|
| `draft_email`, `create_campaign`, `record_signal`, `my_log` | Exact arguments to a found tool: nesting, `crm://` map keys, month-only dates, timezones, shared vs personal app |
| `one_of` | A `oneOf` input schema: only the cursor is sent |
| `attach`, `save` | Reading an attachment with `files__read`; saving text with `files__create` |
| `prep` | App choice from an app's instructions when its description is generic |
| `note_fact`, `note_rule` | "Remember" with no trigger phrase: saved or drafted, never just acknowledged |
| `skill` | A catalog skill is loaded before the call only its body explains |
| `parallel`, `old_chat`, `switch` | Three calls in one turn; a chat that called a tool directly earlier; a chat begun on another provider's model |
| `stale_focus` | After an app switch, the reply is about the app now open |
| `text_calls` | No reply writes a tool call as text, over every trial of a model |

### Run it

Put the keys in the environment. With 1Password, replace each `op://` reference with your
own vault item:

```bash
op run --env-file <(printf 'ANTHROPIC_API_KEY=op://<vault>/<item>/ANTHROPIC_API_KEY\nOPENAI_API_KEY=op://<vault>/<item>/OPENAI_API_KEY\nGEMINI_API_KEY=op://<vault>/<item>/GEMINI_API_KEY\nNEBIUS_API_KEY=op://<vault>/<item>/NEBIUS_API_KEY\n') -- bun run eval
```

`bun run eval` runs every file here, including the older Sonnet evals, which boot a full
runtime and add their own cost. To run only this suite, use
`bun test --no-env-file test/eval/behavior.eval.test.ts`.

| Variable | Default | |
|---|---|---|
| `EVAL_MODELS` | all | Comma-separated: `sonnet`, `haiku`, `gpt`, `oss`, `gemini`, `glm` |
| `EVAL_REPS` | 2 | Trials per task, model and path. A cell has `2 × reps` trials |
| `EVAL_MAX_USD` | 6 | Spend cap for the run, at catalog prices |

- **Missing keys.** A model whose key is absent is skipped, with a note. With no key at
  all, nothing runs and nothing fails.
- **Model switch.** `switch` begins its chat on a model of another provider (cheapest
  first) and needs that model's key.
- **Spend cap.** Every model call reserves its worst case against the cap before it is sent,
  on the runtime's spend accounts: its output is held to what the cap has left, at the
  model's dearest rates. A model with no catalog price is refused. Trials the cap stops are
  counted apart (`+Nc` in the report) and do not count against a bar.
  `behavior-harness.eval.test.ts` checks the cap and the exact-argument graders with fakes,
  at no cost.

### Cost

- A Haiku-only run with `EVAL_REPS=1` costs about $0.03.
- A full run (six models, `EVAL_REPS=2`, 360 trials) is estimated at $4 to $6. That is
  scaled from the Haiku run by catalog prices and from the lab's cost per trial.
  - GPT-6.1 Sol and Sonnet are most of it.
  - GLM is next, because its cached input is billed at the full input rate.
- The default cap of $6 holds the run to that, whatever the estimate. The report prints
  each model's spend.

### When to run it

Run a full run before you merge any change to:

- the system prompt (`src/prompt/compose.ts`);
- a core or builtin skill (`src/skills/core/`, `src/skills/builtin/`);
- a kernel tool's description or schema (`nb__search`, `nb__call_tool`, `nb__manage_tools`,
  `nb__use_skill`, `nb__open_app`, `nb__status`);
- tool surfacing (`src/tools/surfacing.ts`, `runToolSurface`).

Run it on `main` first if the last recorded bars are older than the change you start from.

### Reading the report

The table has one cell per task × model: passes over completed trials, and a marker.

| Marker | Meaning |
|---|---|
| `FAIL` | Below its bar |
| `low` | Expected to sit low; its bar is still enforced |
| `prov` | Provisional bar: no lab baseline yet |
| `n/a` | Could not run (for example, no second provider for `switch`) |

"Misses" lists what ran and what the model said, for up to three failed trials a cell.

### Updating a bar

Bars live in `behavior/bars.ts`.

- **How a bar is set.** It is a lab baseline less one miss in four trials (`lab(passes,
  of)`), or `PROVISIONAL` (half) where no baseline exists. A cell known to fail carries
  `expectedLow` with the reason, and keeps a bar so it cannot fall further unseen.
- **Which runs count.** Change a bar only from a full run (`EVAL_REPS=2` or more).
- **Where the change goes.** Put it in the same PR as the change that moved the cell, with
  the run's table in the PR body.
- **Raising and lowering.**
  - Raise a bar when a cell holds above it across runs.
  - Lower one only with a reason in the cell's `note`, or `expectedLow` for a known defect.
- **Provisional bars.** Replace each with `lab(...)` from the first full run.
