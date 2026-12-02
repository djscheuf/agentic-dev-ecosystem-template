# Migrate a promptfoo eval suite to the standalone evaluator format

You are converting a promptfoo YAML eval suite into the JSON suite format
consumed by `tools/prompt-eval/evaluator.mjs` in this repository.

**Input:** {{suite_path}} — the repo-relative path to the root promptfoo
`<name>.tests.yaml` file. Any path in this prompt is repository-root-relative
unless stated otherwise.

## Step 1 — Read the source suite and the evaluator contract

1. Read the root YAML suite at {{suite_path}} and every file it references:
   `prompts`, `tests`, `providers`, `defaultTest.options.provider`,
   `assert[].config`, and any `javascript` assertion scripts
   (`file://...:functionName`). Resolve `file://` paths relative to the YAML
   file's directory; `@path` inside `vars` values is relative to repo root.
2. Read `tools/prompt-eval/config.mjs` (the suite loader — it is the source of
   truth for valid fields, assertion types, and validation rules) and
   `tools/prompt-eval/example.json` for the shape.
3. Read `evals/AGENTS.md` for eval naming/design standards.

## Step 2 — Produce the JSON suite

Write `evals/<name>.suite.json` (same basename stem as the source suite):

```json
{
  "version": 1,
  "prompt": { "file": "<repo-relative prompt template path>" },
  "models": [{ "id": "<model uid from catalog>" }],
  "judge": { "id": "<model uid from catalog>" },
  "execution": { "max_concurrency": 4, "timeout_seconds": 600 },
  "tests": [{ "file": "<repo-relative child test set>" }]
}
```

Field rules:

- `prompt.file`: reuse the existing prompt template file referenced by the
  source `prompts:` entry. Keep it unchanged unless the source substituted
  variables the evaluator cannot express — then adapt `{{var}}` placeholders
  to `request`/named `parameters` and note the change.
- `models` / `judge`: translate promptfoo provider labels to real Devin
  catalog IDs. List candidates with `devin models list` (or check
  `devin models list --format json` output for `model_uid`, `family_uid`,
  `slug`, `aliases`). Do not guess IDs — promptfoo labels like
  `SWE-1.7-Medium` are NOT catalog IDs. Confirm via `evaluator.mjs --dry-run`
  (Step 4). The grader in `defaultTest.options.provider` maps to `judge`.
- `execution`: `timeout_seconds` should cover agentic runs (default 600).
  `retries` must be 0 or omitted.
- `tests`: reference child JSON test-set files. Put them in the skill's test
  folder — the same directory the source suite's external `tests:` lived in
  (typically `.agents/skills/<skill>/_tests/`), split by concern, e.g.
  `tests.canary.json`, `tests.schema.json`, `tests.rubrics.json`. Each file
  is a JSON array of test objects; nested `file` includes are not allowed.

## Step 3 — Convert each test

Each child test object:

```json
{
  "name": "<unique behavior-focused name>",
  "request": "<string input>",
  "parameters": { "<name>": <scalar> },        // optional
  "assertions": [{ "type": "...", "value": ..., "threshold": 0.0-1.0 }]
}
```

Mapping rules:

- **One behavior per test.** Split bundled promptfoo assertions into separate
  named tests (evals/AGENTS.md). Name by behavior under test
  ("extracted intent for admin story is valid per schema"), never
  "test case 3". Derived slugs must be unique across the whole expanded
  suite — include the input/case name in the test name.
- **Vars expansion**: a promptfoo var whose value is a list becomes one test
  per element. Preserve each case.
- **`request` is a plain string — no `@file` inlining.** For document inputs,
  pass the repo-relative file path as `request` (the agent harness has file
  access; match how the skill is normally invoked). If the source passed raw
  text, pass the text. Parameters must be JSON scalars and may not define a
  `request` key.
- **Assertion mapping** (`equals`, `icontains`, `isjson`, `json-schema`,
  `llm-rubric`, and `custom` exist):
  - JavaScript script assertions become `custom` with
    `value: { "file": "<repo-relative module path>", "function": "<export name>" }`.
    Preserve deterministic checks; do not replace them with LLM judging.
    CommonJS and ESM exports may be sync or async and receive `(output, context)`;
    return `{ pass: boolean, score: number in [0,1], reason: string }`.
    Assertion `config` is available as `context.config` and, for legacy helpers,
    `context.vars.assert_config`. Request and parameters are in `context.vars`.
    Modules are trusted local code, imported even during dry-run; functions run
    only during evaluation. Python checks need a JavaScript adapter or explicit
    follow-up rather than silently changing semantics.
  - Schema validators become `json-schema` with `value: { "file": "<schema path>" }`;
    the schema must be self-contained draft-07 (no `$ref`, no async).
  - `llm-rubric`: keep `value` text and `threshold`. Drop `metric` and
    `weight` — unsupported; record dropped weights in your summary.
  - Preserve `assertion.config` for custom assertions, including legacy
    `vars.assert_config` settings. For schema assertions, move the schema path
    into the `value.file` reference.
- Keep the original `tests.yaml` files; do not delete the promptfoo suite —
  it is still runnable until migration is fully verified.

## Step 4 — Verify

1. Offline load check (no model calls):
   `node -e "import('./tools/prompt-eval/config.mjs').then(m => m.loadSuite('evals/<name>.suite.json', process.cwd()).then(s => console.log(JSON.stringify(m.planSuite(s).counts))))"`
   Confirm test count covers all source cases and report the plan.
2. `node tools/prompt-eval/evaluator.mjs evals/<name>.suite.json --dry-run`
   — must pass model preflight. If a model ID is rejected, fix it from the
   catalog and retry.
3. Do NOT run paid inference unless the user asked for it.

## Step 5 — Report

Summarize: files created, test/assertion counts vs. the source, model ID
mappings, any dropped fields (metric/weight/config), any semantic changes
(script assertions without a built-in equivalent), and the verified
`--dry-run` counts.
