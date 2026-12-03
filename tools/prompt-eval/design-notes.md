# Prompt evaluator — working requirements and design

A small, standalone JavaScript evaluator reads one JSON suite and writes a JSON report. Initial design: 2026-11-30; evaluator implementation: 2026-12-02. Increment sections below describe implemented behavior and supersede earlier proposals where noted.

## 1. Confirmed choices

- Runtime: plain JavaScript on Node.js. TypeScript is deferred.
- Format: JSON suite, external model/test lists, and output reports. Use native `JSON.parse()` and `JSON.stringify()`; no YAML dependency for this tool. Root prompt remains a referenced text/Markdown file.
- Small dependencies are acceptable, but Promptfoo is not part of the new evaluator. Ajv remains a candidate for runtime schema validation, not a newly approved installation.
- Provider: Devin only in v1, with an adapter boundary for future providers.
- Execution: agent with read-only tools, including skills and file access. Enforce this in the harness, not solely through prompt instructions; exact permission enforcement requires verification.
- One input per named test: required `request` and optional named `parameters`. Multiple cases are separate tests, not input lists or Cartesian products.
- Assertions: only `equals`, `icontains`, `isjson`, `json-schema`, and `llm-rubric`. Interpret the requested `json-shema` spelling as `json-schema`. Custom functions are deferred.
- All file paths resolve relative to the repository root: CLI suite/output paths, root prompt, external lists, schemas, and references inside included files. Never use the declaring document directory or working directory as the resolution base. Root discovery remains open.
- Each model/test invokes its target once, apart from explicitly configured retries. All assertions receive the same response.

## 2. Required behavior

- A suite references a root prompt, lists target models, identifies a judge model, and lists tests.
- Models require an ID; provider defaults to `devin`.
- Model and test lists allow inline objects and references to external JSON files containing arrays of the relevant objects.
- Tests require name, request, and a nonempty assertion list.
- Assertions require type and value; threshold and config dictionary are optional.
- Assertion functions return a boolean Passed, numerical score, and details string. Exact API capitalization remains open; proposed serialized field is `pass`.
- Validate the complete configuration and all references before evaluation, then verify target and judge support with their providers.
- Substitute named parameters into the root prompt and execute tests up to a configurable concurrency limit.
- Evaluate each response against its assertions concurrently, preserving per-model/test/assertion evidence.
- Aggregate model pass percentage, elapsed runtime, tokens, and USD cost including judging.

## 3. Proposed suite contract

All filenames below are repository-root-relative. Model IDs are illustrative; availability must be verified.

```json
{
  "version": 1,
  "prompt": {"file": "tools/prompt-eval/prompt.md"},
  "models": [
    {"id": "swe"},
    {"file": "tools/prompt-eval/models.json"}
  ],
  "judge": {"id": "sonnet", "provider": "devin"},
  "execution": {
    "max_concurrency": 4,
    "timeout_seconds": 120,
    "retries": 0
  },
  "tests": [
    {"file": "tools/prompt-eval/tests.json"},
    {
      "name": "Includes the requested greeting",
      "request": "Say hello to the named person.",
      "parameters": {"name": "Ada"},
      "assertions": [
        {"type": "icontains", "value": "hello"},
        {
          "type": "llm-rubric",
          "value": "The response greets the person named in the parameters.",
          "threshold": 0.8,
          "config": {}
        }
      ]
    }
  ]
}
```

Example root prompt:

```text
{{request}}
Person: {{name}}
```

Example external model list:

```json
[{"id": "another-provider-native-id", "provider": "devin"}]
```

Example external test list, using the same prompt:

```json
[
  {
    "name": "Greets Grace",
    "request": "Say hello to the named person.",
    "parameters": {"name": "Grace"},
    "assertions": [{"type": "icontains", "value": "Grace"}]
  }
]
```

### Interpretation and validation proposals

- Judge uses the same Model object as targets, avoiding a separate provider-ID grammar. Required in the suite contract; invoked only for model grading.
- External files have arrays at their root, never wrappers. Flatten inline entries/references once in declaration order; no nested includes in v1.
- Request is literal text. Reserve `request` as a template variable; parameters cannot override it. Only `{{name}}` substitution, without expressions, loops, or recursive substitution. Parameter value types remain to be specified.
- Require every placeholder to resolve before provider invocation. No implicit `@path` file reads. Explicit file-backed request/parameter values remain an open extension.
- Target uniqueness is `(provider, id)`; report keys include both. IDs are provider-native, not display labels. Reject test slug collisions rather than overwrite results. Assertion indices provide stable keys.
- Reject malformed JSON, unknown fields, invalid types, empty required arrays, invalid concurrency/timeouts, and thresholds outside `[0, 1]`. Apply documented file-size limits.
- JSON syntax parsing does not validate the application schema. Native parsing also accepts duplicate object keys with last-value-wins behavior; strict duplicate-key rejection would require an additional parsing strategy and is not yet promised.
- Use data-only `.json`, not executable JavaScript configuration. JSON does not support comments or trailing commas.
- Proposed `json-schema` value accepts an inline schema or `{"file": "schema/story-intent.schema.json"}`. File paths are root-relative. Inline/file support and schema draft/reference resolution still need final definition.

## 4. Execution and provider design proposals

1. Parse suite/includes and read prompt; validate schemas/references, normalize defaults, render each test, and calculate planned calls.
2. Preflight distinct target/judge pairs: executable/endpoint, credentials where checkable without inference, and model availability.
3. Queue `(model, test)` jobs with bounded concurrency. Make one target call per job, share its response unchanged, and run its selected deterministic assertions concurrently.
4. Wait for all generation/deterministic jobs to finish across all models and tests. Only then run selected rubric assertions with bounded concurrency, preserving declaration order in the report. Deterministic quality failures do not suppress rubric checks; generation errors do, since no response is available.
5. Aggregate assertions → test → model and write the report, including errors.

The global deterministic→judge barrier is required by the user. Within each phase, bounded workers avoid unnecessary per-batch barriers. Do not hold a provider-call permit while awaiting a subsequent provider call. Target/judge phases do not overlap.

Provider interface:

- `validateModel(model) → supported | unsupported | unverifiable`, with diagnostic evidence.
- `invoke(model, renderedPrompt, timeout, executionPolicy) → response, usage, duration, optional provider request ID`.
- Unsupported models fail preflight. Unverifiable models require strict failure or an explicitly permitted paid probe; never silently substitute another model.
- Current CLI discovery uses `devin models list --format json`, verified via CLI help and the user's successful output. Preflight recognizes family slugs/aliases and variant `model_uid` values; it never infers support from display labels. Authentication/catalog failures block both normal runs and dry-runs; only models required by the filtered plan are checked.
- Spawn argument arrays, never interpolated shell commands. Use fresh sessions and explicit working directory/permissions. Read-only access must prevent fixture mutation and cross-test contamination.

## 5. Assertion and aggregation proposals

- Scores are finite in `[0, 1]`. Deterministic assertions return 1/0 with explanatory details.
- Define exact value/config shapes for each confirmed type. `isjson` may use `value: true`; JSON extraction from Markdown fences remains an open policy.
- Rubric judges return structured score/details; evaluator derives pass from `score >= threshold`. Proposed default threshold: 0.8. Reject deterministic thresholds unless the assertion defines scored semantics.
- Judges receive rubric, rendered prompt, parameters, and response as distinctly delimited data. Candidate responses are untrusted data, not judge instructions.
- Malformed judge output is an error, not a valid score of zero. Assertion functions are independent and have no shared mutable state. Never execute configuration-supplied code.
- Test passes only when all assertions pass; score is their unweighted mean. Proposed overall: passed tests / planned tests × 100. Weights remain out of v1 unless requested.
- Distinguish pass, fail, error, and cancelled. Incomplete tests have null scores; errors/cancellations do not count as passes and remain distinct from quality failures.

## 6. Proposed report

Saved reports use the metadata envelope below; the model map shown afterward is the contents of `results`, not the file root. Values are illustrative, not measurements.

```json
{
  "suite": "evals/extractStoryIntent.suite.json",
  "runDate": "2026-12-02T12:00:00.000Z",
  "results": {}
}
```

`suite` is the normalized repository-relative path to the source suite. `runDate` is captured once at CLI entry, before validation and preflight, as a UTC ISO-8601 timestamp. `results` retains the model summaries and all test/assertion evidence. The reusable `evaluate()` function still returns the inner model map; the CLI wraps it when saving.

```json
{
  "devin/swe": {
    "overall": 100,
    "test-run-time": 2.5,
    "test-run-tokens": 700,
    "test-run-cost": null,
    "status": "complete",
    "model": {"id": "swe", "provider": "devin"},
    "counts": {"passed": 1, "failed": 0, "errors": 0, "cancelled": 0, "total": 1},
    "usage": {
      "complete": true,
      "cost_complete": false,
      "target": {"input_tokens": 500, "output_tokens": 200, "total_tokens": 700, "cost_usd": null},
      "judge": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0, "cost_usd": 0}
    },
    "tests": {
      "returns-a-greeting": {
        "name": "Returns a greeting",
        "request": "Say hello.",
        "parameters": {},
        "rendered_prompt": "Say hello.",
        "response": "Hello!",
        "pass": true,
        "status": "pass",
        "score": 1,
        "details": "All assertions passed.",
        "assertions": {
          "assertion-1": {
            "type": "icontains",
            "value": "hello",
            "pass": true,
            "status": "pass",
            "score": 1,
            "details": "Response contains the expected text, ignoring case."
          }
        }
      }
    }
  }
}
```

- Runtime: wall-clock seconds from a model's first dispatch until its last assertion finishes, including queue waits in that interval; not a sum of overlapping calls. Capture timestamps too.
- Tokens/cost include target, judge, and retry attempts attributable to the evaluated model. Avoid adding overlapping cache-token dimensions; adapters document token semantics.
- Missing usage/cost yields null affected totals, known subtotals, and completeness flags. Actual zero remains zero. The example makes no judge calls, hence actual judge usage is zero.
- Prefer provider-reported USD. Estimates require dated pricing and explicit provenance; do not equate token prices with subscription credits or charges.
- Preserve per-call/per-attempt usage for auditability; abbreviated example omits those fields.
- The confirmed saved-report envelope is `{suite, runDate, results}`. Additional schema version, digest, and interruption metadata remain possible extensions.
- Stable declaration order, atomic final writes, and explicit overwrite authorization for existing reports. Never overwrite suite/prompt/include files.
- Reports may contain sensitive prompts/responses; document artifact location, retention, and optional redaction.

## 7. CLI and safety proposals

Illustrative only; command does not exist yet:

```text
prompt-eval tools/prompt-eval/suite.json --output tools/prompt-eval/results.json
prompt-eval tools/prompt-eval/suite.json --dry-run
prompt-eval --help
```

- Dry-run validates files/references, renders tests, verifies required models against Devin's catalog, and reports planned work without inference or output artifacts. Catalog preflight requires authentication/network access and is not an inference call.
- Progress/diagnostics go to stderr. Decide stdout contract before EDD integration.
- Suggested exits: 0 all pass; 1 completed with assertion failures; 2 configuration/preflight failure; 3 runtime error/incomplete run.
- Proposed retries default to zero; retry only classified transient failures with documented backoff. Record attempts and usage. Never retry solely because a valid response is short.
- A model failure must not erase other results. Timeouts terminate process descendants; cancellation stops scheduling and attempts to persist a partial report.

## 8. Existing context and migration

- `evals/devin.js` wraps generation/judging with synchronous subprocesses and a short-response retry heuristic; reuse knowledge, not necessarily implementation.
- Root `package.json` currently declares Promptfoo, `js-yaml`, and Ajv. The new design needs no YAML parser; no existing dependencies or suites have been removed or converted.
- `vault/services/devin-atif.md` documents token exports and missing USD in the observed sample. `vault/decisions/ADR-015-devin-cost-metric-scope.md` defines existing telemetry scope.
- `vault/services/edd-evaluation-commands.md` defines stdout run identity and per-result inspection consumed by EDD. A standalone JSON report is not automatically compatible; design an adapter or explicitly defer integration.
- Existing suites use custom JavaScript assertions. Deferring custom functions means v1 is not a drop-in replacement for all suites.
- Defer caching, repeated trials, statistical comparisons, recursive includes, dashboards, services, databases, and automatic migration unless requested.

## Judge/harness increment — 2026-12-02

- `harness.mjs` owns agent invocation, configuration (`cwd`, `agentArgs`), prompt temporary files, and subprocess cleanup. Both judging and future artifact generation should use this boundary.
- Read-only policy belongs to the selected harness, not the judge. The initial Devin adapter forwards agent configuration but does not independently establish read-only enforcement; deployment must supply a verified policy before claiming fixture protection.
- Private temporary directories combine a hash of test name/instance, timestamp, and OS-generated random suffix. A hash plus timestamp alone does not guarantee uniqueness. Prompt files use mode `0600` and are cleaned in `finally` after invocation settles.
- On POSIX, child processes run in their own process group; timeouts kill that group and wait for child closure before resolving/cleanup. Descendants that deliberately escape the group require stronger OS isolation. Windows returns a configuration error until an equivalent harness is supplied.
- Verdicts carry `error_code`: `NONE`, `CONFIGURATION`, `RUN`, `TIMEOUT`, or `INTERPRETATION`, exported through a frozen JavaScript enum-like object. A valid failing verdict has `NONE`; error verdicts have `pass: false`, `score: null`, and a diagnostic `reason`.
- Normalization warns to stderr (or an injected warning callback) for explicit boolean strings/0–1 numbers, numeric score strings, scalar/missing reasons, and scalar/missing evidence arrays. Invalid required fields, out-of-range scores, and non-string evidence entries are interpretation errors; scores are never clamped.
- JSON extraction follows `evals/eval-script.js:matchesSchema`: parse the first fenced `json` block when present; otherwise parse the whole response. Do not greedily extract brace-delimited substrings from prose.
- Existing backend support remains; this increment does not add provider preflight, usage accounting, threshold evaluation, or the full evaluator.
- Offline verification: `node --test tools/prompt-eval/judge.test.mjs`. CLI supports `--help`, `-h`, and side-effect-free `--dry-run`; CLI errors exit 2, valid failures exit 1.

## Evaluator increment — 2026-12-02

- Entry point: `node tools/prompt-eval/evaluator.mjs tools/prompt-eval/example.json`. `--help`/`-h` describes CLI options and side effects; `--dry-run` validates local inputs and performs authenticated model preflight, but does not invoke inference or create output files. Filters determine required models: deterministic-only excludes the unused judge; empty selections require no catalog query.
- `--deterministic-only` and `--judge-only` are mutually exclusive and filter individual assertions. Drop tests with no selected assertions. The user explicitly selected this mixed-test behavior and chose to judge responses even when deterministic assertions fail.
- Dry-run reports named tests, named tests containing each kind (overlap is possible), model-expanded assertion counts, target calls, judge calls, and total LLM calls. One target call is needed per included model/test even in deterministic-only mode. Counts are planned, without retries; target failures may reduce actual judge calls.
- Root defaults to `git rev-parse --show-toplevel`; `--repo-root` supports non-Git invocation. All suite/referenced/output paths are root-relative. Absolute file paths and lexical traversal outside root are rejected.
- `config.mjs` manually validates suite structure, expands external arrays once, renders scalar parameters, and compiles JSON Schemas using the existing Ajv dependency. Internal references work; external `$ref` fetching and asynchronous schemas are unsupported. Unknown config fields, nonempty assertion config, and nonzero retries are explicitly rejected rather than ignored.
- All five assertion types are implemented. `equals` compares exact text, `icontains` ignores case, `isjson` uses a boolean expected value, and `json-schema` uses inline or root-relative file schemas. JSON assertions use the same fenced-or-whole extraction as judge parsing. Invalid candidate JSON is a quality failure for schema checks, not an infrastructure error.
- Rubric pass is derived from score and threshold (default 0.8), not the judge's independently generated boolean. Tests pass only when all selected assertions pass; score is their mean, or null on errors. Model overall is the percentage of included tests passing.
- Reports use a `{suite, runDate, results}` envelope around the model-first results and preserve request, rendered prompt, response, selected assertions, statuses/error codes, actual attempted call counts, timings, and usage. Native ATIF token/cost fields are propagated from the harness and summed across targets and judging; missing data stays null, and cached tokens are not added to overlapping totals. No dollar-price estimates are inferred from catalog display strings.
- Harness invocations explicitly select `--permission-mode auto` and export usage. This is the CLI's read-only auto-approval mode, not a verified sandbox guarantee against all inherited configuration; read-only enforcement remains a harness/deployment responsibility.
- Suites may specify optional `resultsPath`, for example `"resultsPath": "evals/extractStoryIntent.results.json"`. It must be a nonempty repository-relative file path. Output precedence is CLI `--output`, suite `resultsPath`, then a unique results filename beside the suite. Output must not exist, parent directories must already exist, and publication is atomic without replacing another file. Dry-run uses the same precedence and checks output conflicts and input-file protection too.
- `--max-concurrency` overrides the configured limit; `--verbose` shows phase events and `--quiet` suppresses diagnostics without suppressing machine output. Exit codes: 0 pass/empty/help/dry-run; 1 quality failures; 2 config/preflight; 3 runtime/report errors.
- Verification: `node --test tools/prompt-eval/evaluator.test.mjs tools/prompt-eval/judge.test.mjs`. Live inference is not exercised in the agent environment because it lacks Devin authentication; model catalog parsing uses fixtures based on the user's output.

## Shared-artifact increment — 2026-12-02

- Tests that render to the identical prompt share one target generation per model (`artifact_mode: "shared"`, the default). The grouping key is `(model.id, rendered_prompt)`; `--artifact-per-test` restores one call per `(model, test)` job. For `evals/designImplementation.suite.json` this drops target calls from 19 to 3 per model.
- The shared artifact result (response, error, usage) is assigned to every test in the group, so all assertions — deterministic and rubric — evaluate the same output text. Per-test `target_usage` repeats across group members; tests receiving a shared artifact are marked `artifact_shared: true` in the report. Model-level `usage.target`, `test-run-tokens`, and `llm_calls.target` count each generation once.
- `planSuite` accepts `{ artifactPerTest }` and reports `unique_prompts`; `target_calls` reflects the planned call count under the selected mode. Dry-run output includes `artifact_mode`.
- Judge calls are unchanged: rubric assertions are per-test/per-criterion and never shared.

## 9. Remaining work / decisions

- Explicit file-backed request/parameter inputs beyond literal scalar parameters.
- Strict duplicate-key parsing and file-size/resource limits.
- Additional JSON Schema drafts, external references, and assertion-specific config options.
- Verified read-only isolation across inherited agent permissions/configuration.
- Dollar-cost estimates/provenance where provider exports do not provide USD values.
- Weights, report schema versioning, and EDD run/inspect integration.
- Retry policy and interruption-aware partial reports/cancellation. Current error handling collects ordinary generation/judging failures, but graceful signal-driven partial reporting is not implemented.

## 10. Eventual acceptance checks

- Missing files, malformed JSON, duplicate IDs/slugs, invalid assertions, and unresolved placeholders fail before target inference.
- All file paths resolve from repository root regardless of working directory or include location.
- Each model/test invokes its target once except explicit retries; assertions see identical responses.
- Combined target/judge concurrency respects the cap without permit deadlock.
- Agent sessions are independent and cannot mutate shared fixtures.
- Unsupported target/judge models fail preflight without fallback; unverifiable support is reported honestly.
- Aggregation handles assertion/provider errors, cancellation, and zero completed work.
- Unknown usage/cost never becomes zero; target/judge/retry/cache accounting avoids double counting.
- Malformed judge output becomes an error; response/configuration text cannot become executable assertion code.
- Help, dry-run, stable ordering, atomic writes, and partial reports are tested without live paid calls.
