# Prompt evaluator — working requirements and design

A small, standalone JavaScript evaluator reads one JSON suite and writes a JSON report. This working design is dated 2026-11-30; implementation is not yet authorized, and proposals below remain open unless explicitly confirmed.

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
3. Queue `(model, test)` jobs. Make one target call per job and share its response unchanged across assertions.
4. Dispatch assertions independently, collecting in declaration order. Judge calls use the same provider-call limiter as targets.
5. Aggregate assertions → test → model and write the report, including errors.

Use bounded workers rather than rigid batch barriers. Never hold a provider-call permit while awaiting assertions, or judges may deadlock. Combined target/judge concurrency must not exceed the configured cap.

Provider interface:

- `validateModel(model) → supported | unsupported | unverifiable`, with diagnostic evidence.
- `invoke(model, renderedPrompt, timeout, executionPolicy) → response, usage, duration, optional provider request ID`.
- Unsupported models fail preflight. Unverifiable models require strict failure or an explicitly permitted paid probe; never silently substitute another model.
- Reviewed Devin documentation does not establish a machine-readable model-list command; discovery is an implementation spike.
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

Keep model-first summaries and retain request/parameters/response/assertion evidence directly under each test. Values below are illustrative, not measurements.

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
- Consider a versioned envelope (`run`, `models`) for identity, schema version, timestamps, config digest, and interruption status; model-first versus envelope remains open.
- Stable declaration order, atomic final writes, and explicit overwrite authorization for existing reports. Never overwrite suite/prompt/include files.
- Reports may contain sensitive prompts/responses; document artifact location, retention, and optional redaction.

## 7. CLI and safety proposals

Illustrative only; command does not exist yet:

```text
prompt-eval tools/prompt-eval/suite.json --output tools/prompt-eval/results.json
prompt-eval tools/prompt-eval/suite.json --dry-run
prompt-eval --help
```

- Dry-run validates local files/references, renders tests, and reports planned work without inference or output artifacts. Separate explicit remote preflight if model discovery requires network access.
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

## 9. Remaining decisions

- Repository-root discovery and behavior outside a Git repository.
- Exact request/parameter value types and explicit file-backed input support.
- Assertion value/config contracts, JSON extraction policy, schema drafts/references, default rubric threshold, and API `Passed` versus serialized `pass`.
- Runtime schema validation approach: Ajv or focused manual validation; strict duplicate-key policy.
- Strict failure versus explicit paid probe when model discovery is unavailable.
- Unknown/estimated USD cost policy and pricing source.
- Weights, report envelope/metadata, output naming, and overwrite behavior.
- Standalone delivery versus initial EDD run/inspect integration.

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
