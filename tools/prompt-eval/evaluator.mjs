#!/usr/bin/env node
import { parseArgs } from "node:util";
import { execFileSync } from "node:child_process";
import { lstat, stat, open, link, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { loadSuite, planSuite, repoPath } from "./config.mjs";
import { judge, extractJson } from "./judge.mjs";
import { invokeDevin, runCommand, ErrorCode } from "./harness.mjs";

const errorResult = (error_code, details) => ({ pass: false, score: null, details, error_code, status: "error" });
const verdict = (pass, details) => ({ pass, score: pass ? 1 : 0, details, error_code: ErrorCode.NONE, status: pass ? "pass" : "fail" });

async function parallel(items, limit, work) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

export async function preflightModels(suite, plan, runner = runCommand) {
  if (!plan.counts.target_calls) return;
  const result = await runner("devin", ["models", "list", "--format", "json"], 30_000, { cwd: suite.root });
  if (result.error_code !== ErrorCode.NONE) throw new Error(`Model preflight failed: ${result.reason}`);
  let catalog;
  try { catalog = JSON.parse(result.stdout); }
  catch { throw new Error("Model catalog is not valid JSON"); }
  const supported = new Set();
  const visit = (node) => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== "object") return;
    for (const key of ["model_uid", "family_uid", "slug"]) if (typeof node[key] === "string") supported.add(node[key]);
    if (Array.isArray(node.aliases)) node.aliases.filter((v) => typeof v === "string").forEach((v) => supported.add(v));
    Object.values(node).forEach(visit);
  };
  visit(catalog);
  if (!supported.size) throw new Error("Model catalog has no recognized model identifiers");
  const required = [...suite.models, ...(plan.counts.judge_calls ? [suite.judge] : [])];
  for (const model of required) if (!supported.has(model.id)) throw new Error(`Unsupported Devin model: ${model.id}`);
}

export function deterministic(assertion, response) {
  if (assertion.type === "equals") return verdict(response === assertion.value, "Exact response comparison");
  if (assertion.type === "icontains") return verdict(response.toLowerCase().includes(assertion.value.toLowerCase()), "Case-insensitive substring comparison");
  let parsed;
  try { parsed = extractJson(response); }
  catch {
    return assertion.type === "isjson" ? verdict(!assertion.value, "Response is not parseable JSON") : verdict(false, "Response is not parseable JSON");
  }
  if (assertion.type === "isjson") return verdict(assertion.value, "Response is parseable JSON");
  const valid = assertion.validate(parsed);
  return verdict(valid, valid ? "Response matches JSON Schema" : `JSON Schema mismatch: ${JSON.stringify(assertion.validate.errors)}`);
}

function usageTotal(calls) {
  const sum = (field) => calls.every((usage) => Number.isFinite(usage?.[field]) && usage[field] >= 0) ? calls.reduce((n, usage) => n + usage[field], 0) : null;
  return { total_tokens: sum("total_tokens"), cost_usd: sum("cost_usd") };
}

export async function evaluate(suite, plan, { invoke = invokeDevin, runJudge = judge, onEvent = () => {}, artifactPerTest = false } = {}) {
  const jobs = suite.models.flatMap((model) => plan.tests.map((test) => ({ model, test, assertions: new Map(), judgeUsage: [] })));
  const groups = new Map();
  for (const job of jobs) {
    const key = artifactPerTest ? job : `${job.model.id}${job.test.rendered_prompt}`;
    if (!groups.has(key)) groups.set(key, { model: job.model, jobs: [] });
    groups.get(key).jobs.push(job);
    job.group = groups.get(key);
  }
  const generations = [...groups.values()];
  const timings = new Map();
  const limit = suite.execution.max_concurrency;
  const common = { timeoutMs: suite.execution.timeout_seconds * 1000, cwd: suite.root };
  const generation = async (group) => {
    const key = group.model.id;
    if (!timings.has(key)) timings.set(key, { start: performance.now() });
    const representative = group.jobs[0].test;
    let result;
    try {
      result = await invoke(representative.rendered_prompt, { ...common, model: key, testName: representative.name, instanceId: randomUUID() });
      if (result.error_code === ErrorCode.NONE && typeof result.stdout !== "string") result = { error_code: ErrorCode.INTERPRETATION, reason: "Harness returned no text response" };
    } catch (error) {
      result = { error_code: ErrorCode.RUN, reason: error.message };
    }
    group.result = result;
    for (const job of group.jobs) job.generation = result;
    await Promise.all(group.jobs.flatMap((job) => job.test.assertions.filter((a) => a.type !== "llm-rubric").map(async (assertion) => {
      let result;
      try {
        if (job.generation.error_code !== ErrorCode.NONE) result = errorResult(job.generation.error_code, job.generation.reason);
        else if (assertion.type === "custom") {
          const raw = await assertion.runCustom(job.generation.stdout, {
            config: structuredClone(assertion.config ?? {}),
            vars: structuredClone({ ...job.test.parameters, request: job.test.request, assert_config: assertion.config ?? {} }),
          });
          result = raw && typeof raw.pass === "boolean" && Number.isFinite(raw.score) && raw.score >= 0 && raw.score <= 1 && typeof raw.reason === "string"
            ? { ...verdict(raw.pass, raw.reason), score: raw.score }
            : errorResult(ErrorCode.INTERPRETATION, "Custom assertion must return { pass: boolean, score: number in [0,1], reason: string }");
        } else result = deterministic(assertion, job.generation.stdout);
      } catch (error) { result = errorResult(ErrorCode.RUN, error.message); }
      job.assertions.set(assertion.key, result);
      onEvent("det");
    })));
    timings.get(key).end = performance.now();
  };
  onEvent("phase:deterministic");
  await parallel(generations, limit, generation);
  onEvent("phase:judge");
  const rubricJobs = jobs.flatMap((job) => job.test.assertions.filter((a) => a.type === "llm-rubric").map((assertion) => ({ job, assertion })));
  await parallel(rubricJobs, limit, async ({ job, assertion }) => {
    let result;
    if (job.generation.error_code !== ErrorCode.NONE) {
      result = errorResult(job.generation.error_code, `Target generation failed: ${job.generation.reason}`);
    } else {
      try {
        const raw = await runJudge(assertion.key, assertion.value, JSON.stringify({ request: job.test.request, parameters: job.test.parameters, rendered_prompt: job.test.rendered_prompt, response: job.generation.stdout }), { ...common, backend: "devin", model: suite.judge.id, testName: job.test.name, instanceId: randomUUID() });
        job.judgeUsage.push(raw.usage);
        if (raw.error_code !== ErrorCode.NONE) result = errorResult(raw.error_code, raw.reason);
        else if (typeof raw.score !== "number" || !Number.isFinite(raw.score) || raw.score < 0 || raw.score > 1) result = errorResult(ErrorCode.INTERPRETATION, "Judge returned an invalid score");
        else result = { ...verdict(raw.score >= (assertion.threshold ?? 0.8), raw.reason), score: raw.score };
        result.usage = raw.usage ?? null;
      } catch (error) {
        job.judgeUsage.push(undefined);
        result = errorResult(ErrorCode.RUN, error.message);
      }
    }
    job.assertions.set(assertion.key, result);
    timings.get(job.model.id).end = performance.now();
    onEvent("judge");
  });
  const report = {};
  for (const model of suite.models) {
    const selected = jobs.filter((job) => job.model.id === model.id);
    const tests = Object.fromEntries(selected.map((job) => {
      const assertions = Object.fromEntries(job.test.assertions.map((assertion) => [assertion.key, { type: assertion.type, value: assertion.value, ...(assertion.threshold !== undefined ? { threshold: assertion.threshold } : {}), ...job.assertions.get(assertion.key) }]));
      const values = Object.values(assertions);
      const error = values.find((a) => a.error_code !== ErrorCode.NONE);
      const pass = values.every((a) => a.pass);
      return [job.test.slug, {
        name: job.test.name, request: job.test.request, parameters: job.test.parameters, rendered_prompt: job.test.rendered_prompt,
        response: job.generation.stdout ?? null, target_usage: job.generation.usage ?? null, artifact_shared: job.group.jobs.length > 1,
        pass, status: error ? "error" : pass ? "pass" : "fail",
        score: error ? null : values.reduce((sum, a) => sum + a.score, 0) / values.length,
        details: error ? error.details : pass ? "All selected assertions passed" : "One or more selected assertions failed",
        error_code: error?.error_code ?? ErrorCode.NONE, assertions,
      }];
    }));
    const values = Object.values(tests);
    const counts = { passed: values.filter((t) => t.status === "pass").length, failed: values.filter((t) => t.status === "fail").length, errors: values.filter((t) => t.status === "error").length, total: values.length };
    const target = usageTotal(generations.filter((group) => group.model.id === model.id).map((group) => group.result?.usage));
    const judging = usageTotal(selected.flatMap((job) => job.judgeUsage));
    const total = usageTotal([target, judging]);
    const timing = timings.get(model.id);
    report[`${model.provider}/${model.id}`] = {
      model, mode: plan.mode, artifact_mode: artifactPerTest ? "per-test" : "shared", overall: counts.total ? counts.passed / counts.total * 100 : null,
      "test-run-time": timing ? (timing.end - timing.start) / 1000 : 0,
      "test-run-tokens": total.total_tokens, "test-run-cost": total.cost_usd,
      usage: { target, judge: judging, complete: total.total_tokens !== null, cost_complete: total.cost_usd !== null },
      llm_calls: { target: generations.filter((group) => group.model.id === model.id).length, judge: selected.reduce((n, job) => n + job.judgeUsage.length, 0) },
      status: counts.errors ? "error" : "complete", counts, tests,
    };
  }
  return report;
}

const help = `Usage: node tools/prompt-eval/evaluator.mjs <suite.json> [options]
Reads a JSON suite, generates one response per model/unique rendered prompt,
runs deterministic assertions concurrently, then runs all selected rubric
assertions after a global barrier.
Flags filter assertions, not whole mixed tests; empty tests are omitted.

  -h, --help                 Show this help without reading files or calling models
  --dry-run                  Validate models and print a plan; no inference/output files
  --deterministic-only       Select equals, icontains, isjson, json-schema and custom
  --judge-only               Select llm-rubric; mutually exclusive with deterministic-only
  --artifact-per-test        Disable artifact reuse; generate one response per test
  -o, --output <path>         New JSON report path (never overwrites existing files)
  --repo-root <directory>    Explicit root; default: Git root of current directory
  --max-concurrency <n>      Positive call limit; overrides config (default 4)
  -v, --verbose              Report phase transitions on stderr
  -q, --quiet                Suppress phase diagnostics; machine output remains on stdout

All file paths are repository-root-relative. Output precedence: --output, suite
resultsPath, then <suite>.<UTC YYYYMMDDHHmm>.results.json beside the suite
(-N is appended if that name is already taken within the same minute).
Parent directories must exist; existing files are never overwritten.
Reports contain {suite, runDate, results}: repository-relative suite path,
UTC ISO run-start timestamp (before preflight), and per-model results.
Normal and dry runs query Devin's model catalog (authentication/network required).
Only models needed by the selected mode are checked; no selected tests means no query.
By default tests that render to the identical prompt share one generated
artifact per model (artifact_mode "shared"); --artifact-per-test restores one
call per test. Model usage/llm_calls count actual generations; per-test
target_usage may repeat across tests marked artifact_shared.
Dry-run makes no inference calls; counts include targets even for deterministic-only.
Named deterministic/judge test counts may overlap; assertion counts expand over models.
LLM counts are planned counts; target failures can prevent actual judge calls.
Retries and nonempty assertion.config on built-in assertions are rejected.
Custom assertions use value: {file, function} and optional config. Trusted local
CommonJS/ESM modules load during validation (including dry-run); their exported
function(output, context) runs only during evaluation, with raw response text,
context.config and context.vars (request plus parameters). Sync/async functions
must return {pass: boolean, score: number in [0,1], reason: string}. Exceptions
and malformed results are runtime errors. Custom modules are not sandboxed.
JSON Schema uses Ajv's strict draft-07 support; external $ref loading is not enabled.
Normal runs create harness temporary files, invoke Devin, and create one report.
Exit: 0 pass/empty/help/dry-run; 1 assertion failures; 2 config/preflight; 3 runtime errors.
Examples:
  node tools/prompt-eval/evaluator.mjs evals/suite.json --output evals/results.json
  node tools/prompt-eval/evaluator.mjs evals/suite.json --dry-run --judge-only
`;

async function outputAvailable(path) {
  await stat(dirname(path)).then((parent) => { if (!parent.isDirectory()) throw new Error("Output parent must be a directory"); });
  try { await lstat(path); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  throw new Error(`Output already exists: ${path}`);
}

async function writeReport(path, report) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(`${JSON.stringify(report, null, 2)}\n`);
    await file.sync();
    await file.close();
    await link(temporary, path);
  } finally {
    await file.close();
    await unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; });
  }
}

export async function main(args = process.argv.slice(2), dependencies = {}) {
  const runDate = new Date().toISOString();
  const stdout = dependencies.stdout ?? console.log;
  const stderr = dependencies.stderr ?? console.error;
  let running = false;
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      help: { type: "boolean", short: "h" }, "dry-run": { type: "boolean" },
      "deterministic-only": { type: "boolean" }, "judge-only": { type: "boolean" },
      "artifact-per-test": { type: "boolean" },
      output: { type: "string", short: "o" }, "repo-root": { type: "string" },
      "max-concurrency": { type: "string" }, verbose: { type: "boolean", short: "v" }, quiet: { type: "boolean", short: "q" },
    } });
    if (values.help) { stdout(help); return 0; }
    if (positionals.length !== 1) throw new Error("Provide exactly one suite JSON file; use --help");
    if (values["deterministic-only"] && values["judge-only"]) throw new Error("Mode flags are mutually exclusive");
    if (values.verbose && values.quiet) throw new Error("verbose and quiet are mutually exclusive");
    const root = values["repo-root"] ? resolve(values["repo-root"]) : execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const suite = await loadSuite(positionals[0], root);
    if (values["max-concurrency"] !== undefined) {
      const n = Number(values["max-concurrency"]);
      if (!Number.isInteger(n) || n <= 0) throw new Error("max-concurrency must be a positive integer");
      suite.execution.max_concurrency = n;
    }
    const plan = planSuite(suite, values["deterministic-only"] ? "deterministic" : values["judge-only"] ? "judge" : "all", { artifactPerTest: values["artifact-per-test"] });
    let defaultOutput;
    if (!values.output && !suite.resultsPath) {
      const stamp = runDate.replace(/[-:T]/g, "").slice(0, 12);
      const base = `${positionals[0].replace(/\.json$/i, "")}.${stamp}`;
      for (let attempt = 0; attempt < 100; attempt++) {
        const candidate = `${base}${attempt ? `-${attempt + 1}` : ""}.results.json`;
        try { await lstat(repoPath(root, candidate)); }
        catch (error) {
          if (error.code !== "ENOENT") throw error;
          defaultOutput = candidate;
          break;
        }
      }
      if (!defaultOutput) throw new Error("Could not find an available results filename");
    }
    const output = repoPath(root, values.output ?? suite.resultsPath ?? defaultOutput);
    if (suite.sources.includes(output)) throw new Error("Output cannot replace an input file");
    await outputAvailable(output);
    await (dependencies.preflight ?? preflightModels)(suite, plan);
    if (values["dry-run"]) {
      stdout(JSON.stringify({ dry_run: true, mode: plan.mode, artifact_mode: values["artifact-per-test"] ? "per-test" : "shared", counts: plan.counts, max_concurrency: suite.execution.max_concurrency, output, model_preflight: plan.counts.target_calls ? "passed" : "not needed (no selected tests)" }, null, 2));
      return 0;
    }
    running = true;
    const report = await evaluate(suite, plan, { ...dependencies, artifactPerTest: values["artifact-per-test"], onEvent: (event) => { if (values.verbose) stderr(event); dependencies.onEvent?.(event); } });
    await writeReport(output, { suite: suite.suitePath, runDate, results: report });
    const models = Object.values(report);
    const code = models.some((m) => m.counts.errors) ? 3 : models.some((m) => m.counts.failed) ? 1 : 0;
    stdout(JSON.stringify({ output, mode: plan.mode, counts: plan.counts, exit_code: code }));
    return code;
  } catch (error) {
    stderr(error.message);
    return running ? 3 : 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
