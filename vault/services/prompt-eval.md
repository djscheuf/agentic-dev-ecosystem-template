# prompt-eval (tools/prompt-eval)

A standalone, promptfoo-free Node.js evaluator that runs JSON prompt-eval
suites against Devin CLI models. Lives in `tools/prompt-eval/`.

## Run it

```bash
node tools/prompt-eval/evaluator.mjs evals/suite.json --output evals/results.json
node tools/prompt-eval/evaluator.mjs evals/suite.json --dry-run
```

Requires the `devin` CLI (preflights models via `devin models list --format json`).
All suite file paths are repository-root-relative and must not escape the root.

## Components

- `evaluator.mjs` — CLI entry. Loads suite, preflights model catalog, runs
  generations with bounded concurrency, judges, writes a JSON report (never
  overwrites existing files).
- `config.mjs` — Suite loader/validator (Ajv). `version: 1`; assertion types:
  `equals`, `icontains`, `isjson`, `json-schema`, `llm-rubric`, `custom`.
- `judge.mjs` — LLM judge for `llm-rubric` assertions; `extractJson` parses
  judge responses.
- `harness.mjs` — Spawns `devin`/command processes; defines `ErrorCode`
  (`CONFIGURATION`, `RUN`, `TIMEOUT`, `INTERPRETATION`).
- `evaluator.test.mjs`, `judge.test.mjs` — `node:test` suite.
- `migrate-promptfoo-suite.prompt.md` — Prompt for converting an existing
  promptfoo `.tests.yaml` suite into this JSON format (output goes to
  `evals/<name>.suite.json`).

## Useful flags

- `--dry-run` — validate + print plan (call counts) without inference.
- `--deterministic-only` / `--judge-only` — filter assertion kinds; mutually exclusive.
- `--artifact-per-test` — one generation per test; default is one shared
  artifact per model (`artifact_mode "shared"`) to save calls.
- `--max-concurrency <n>`, `-o/--output`, `--repo-root`, `-v`, `-q`.

## Gotchas

- Deterministic assertions run behind a global barrier before judging starts.
- A test marked `artifact_shared` reuses the model's generation; its
  `target_usage` may repeat across tests.
- Results object reports `usage` split into target/judge/totals; `complete`
  flags indicate whether token/cost fields were fully reported.
