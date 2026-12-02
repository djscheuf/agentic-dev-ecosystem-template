import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSuite, planSuite } from "./config.mjs";
import { evaluate, main, preflightModels } from "./evaluator.mjs";
import { ErrorCode } from "./harness.mjs";

async function fixture(t, change = () => {}) {
  const root = await mkdtemp(join(tmpdir(), "eval-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { version: 1, prompt: { file: "prompt.md" }, models: [{ id: "target" }, { id: "other" }], judge: { id: "judge" }, execution: { max_concurrency: 2 }, tests: [
    { name: "Mixed", request: "first", assertions: [{ type: "equals", value: "hello" }, { type: "llm-rubric", value: "Greeting", threshold: 0.8 }] },
    { name: "Deterministic", request: "second", assertions: [{ type: "icontains", value: "HELLO" }] },
    { name: "Rubric", request: "third", assertions: [{ type: "llm-rubric", value: "Greeting" }] },
  ] };
  change(config);
  await writeFile(join(root, "prompt.md"), "{{request}}");
  await writeFile(join(root, "suite.json"), JSON.stringify(config));
  return { root, suite: await loadSuite("suite.json", root), config };
}

test("plans account for mixed tests, filters and every model call", async (t) => {
  const { suite } = await fixture(t);
  assert.deepEqual(planSuite(suite).counts, { tests: 3, deterministic_tests: 2, judge_tests: 2, deterministic_assertions: 4, judge_assertions: 4, target_calls: 6, judge_calls: 4, total_llm_calls: 10 });
  const d = planSuite(suite, "deterministic");
  assert.equal(d.counts.tests, 2);
  assert.equal(d.counts.total_llm_calls, 4);
  assert.equal(d.counts.judge_calls, 0);
  const j = planSuite(suite, "judge");
  assert.equal(j.counts.tests, 2);
  assert.equal(j.counts.total_llm_calls, 8);
  assert.equal(j.counts.deterministic_assertions, 0);
});

test("global deterministic barrier, bounded calls, reuse and judge after failure", async (t) => {
  const { suite } = await fixture(t);
  const events = [];
  let active = 0, maximum = 0;
  const invoke = async (_prompt, options) => {
    active++; maximum = Math.max(maximum, active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    events.push(`generate:${options.testName}`);
    return { error_code: ErrorCode.NONE, stdout: "not hello" };
  };
  const runJudge = async (_id, _rubric, artifact) => {
    active++; maximum = Math.max(maximum, active);
    assert.equal(events.filter((event) => event.startsWith("det:")).length, 4);
    assert.match(artifact, /not hello/);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return { error_code: ErrorCode.NONE, pass: true, score: 0.7, reason: "partial" };
  };
  const report = await evaluate(suite, planSuite(suite), { invoke, runJudge, onEvent: (kind) => events.push(`${kind}:done`) });
  assert.equal(maximum, 2);
  assert.equal(events.filter((event) => event.startsWith("generate:")).length, 6);
  assert.equal(report["devin/target"].tests.mixed.assertions["assertion-2"].pass, false);
  assert.equal(report["devin/target"].counts.total, 3);
  assert.equal(report["devin/target"]["test-run-tokens"], null);
});

test("dry-run preflights filtered models without inference or output artifacts", async (t) => {
  const { root } = await fixture(t);
  const before = await readdir(root);
  const logs = [];
  let preflights = 0;
  const code = await main(["suite.json", "--repo-root", root, "--dry-run", "--judge-only"], {
    stdout: (line) => logs.push(line), stderr: () => {},
    preflight: async (suite, plan) => {
      preflights++;
      await preflightModels(suite, plan, async () => ({ error_code: ErrorCode.NONE, stdout: JSON.stringify({ variants: [{ model_uid: "target" }, { model_uid: "other" }, { model_uid: "judge" }] }) }));
    },
    invoke: () => { throw new Error("must not invoke"); }, runJudge: () => { throw new Error("must not judge"); },
  });
  assert.equal(code, 0);
  assert.equal(preflights, 1);
  assert.equal(JSON.parse(logs[0]).model_preflight, "passed");
  assert.equal(JSON.parse(logs[0]).counts.total_llm_calls, 8);
  assert.deepEqual(await readdir(root), before);
  assert.equal(await main(["suite.json", "--repo-root", root, "--judge-only", "--deterministic-only"], { stderr: () => {} }), 2);
});

test("dry-run rejects unsupported targets and judges, skips unused judges, and propagates catalog errors", async (t) => {
  const { root } = await fixture(t);
  const run = async (ids, mode = [], unavailable = false) => main(["suite.json", "--repo-root", root, "--dry-run", ...mode], {
    stdout: () => {}, stderr: () => {},
    preflight: (suite, plan) => preflightModels(suite, plan, async () => unavailable
      ? { error_code: ErrorCode.RUN, reason: "Not logged in" }
      : { error_code: ErrorCode.NONE, stdout: JSON.stringify({ variants: ids.map((model_uid) => ({ model_uid })) }) }),
    invoke: () => { throw new Error("must not invoke"); },
  });
  assert.equal(await run(["other", "judge"]), 2);
  assert.equal(await run(["target", "other"]), 2);
  assert.equal(await run(["target", "other"], ["--deterministic-only"]), 0);
  assert.equal(await run([], [], true), 2);
});

test("external arrays and schemas resolve from repo root and schemas validate before generation", async (t) => {
  const { root, config } = await fixture(t);
  await writeFile(join(root, "models.json"), JSON.stringify([{ id: "target" }]));
  await writeFile(join(root, "schema.json"), JSON.stringify({ $id: "urn:prompt-eval:test", type: "object", properties: { name: { type: "string" } }, required: ["name"] }));
  await writeFile(join(root, "tests.json"), JSON.stringify([{ name: "JSON shape", request: "json", assertions: [{ type: "isjson", value: true }, { type: "json-schema", value: { file: "schema.json" } }, { type: "json-schema", value: { file: "schema.json" } }] }]));
  config.models = [{ file: "models.json" }]; config.tests = [{ file: "tests.json" }];
  await writeFile(join(root, "suite.json"), JSON.stringify(config));
  const suite = await loadSuite("suite.json", root);
  const report = await evaluate(suite, planSuite(suite), { invoke: async () => ({ error_code: ErrorCode.NONE, stdout: '```json\n{"name":"Ada"}\n```' }) });
  assert.equal(report["devin/target"].overall, 100);
  await writeFile(join(root, "schema.json"), '{"type":"not-a-type"}');
  await assert.rejects(loadSuite("suite.json", root));
});

test("generation and judge errors are retained separately from assertion failures", async (t) => {
  const { suite } = await fixture(t);
  const report = await evaluate(suite, planSuite(suite), {
    invoke: async (_prompt, { model }) => model === "target" ? { error_code: ErrorCode.TIMEOUT, reason: "timeout" } : { error_code: ErrorCode.NONE, stdout: "hello" },
    runJudge: async () => ({ error_code: ErrorCode.INTERPRETATION, score: null, pass: false, reason: "invalid" }),
  });
  assert.equal(report["devin/target"].counts.errors, 3);
  assert.equal(report["devin/other"].counts.errors, 2);
  assert.equal(report["devin/other"].tests.deterministic.pass, true);
});

test("CLI writes a report, refuses existing outputs before inference and handles empty selection", async (t) => {
  const { root } = await fixture(t, (config) => { config.tests = [config.tests[1]]; });
  const dependencies = { stdout: () => {}, stderr: () => {}, preflight: async () => {}, invoke: async () => ({ error_code: ErrorCode.NONE, stdout: "hello" }) };
  assert.equal(await main(["suite.json", "--repo-root", root, "--output", "report.json"], dependencies), 0);
  assert.equal(JSON.parse(await readFile(join(root, "report.json"), "utf8")).results["devin/target"].overall, 100);
  assert.equal(await main(["suite.json", "--repo-root", root, "--output", "report.json"], { ...dependencies, invoke: () => { throw new Error("must not invoke"); } }), 2);
  assert.equal(await main(["suite.json", "--repo-root", root, "--judge-only", "--dry-run"], dependencies), 0);
});

test("suite resultsPath controls output, CLI overrides it, and report records kickoff metadata", async (t) => {
  const { root } = await fixture(t, (config) => {
    config.resultsPath = "configured-results.json";
    config.tests = [config.tests[1]];
  });
  const started = Date.now();
  let preflightTime;
  const dependencies = {
    stdout: () => {}, stderr: () => {},
    preflight: async () => { preflightTime = Date.now(); },
    invoke: async () => ({ error_code: ErrorCode.NONE, stdout: "hello" }),
  };
  assert.equal(await main(["./suite.json", "--repo-root", root], dependencies), 0);
  const report = JSON.parse(await readFile(join(root, "configured-results.json"), "utf8"));
  assert.deepEqual(Object.keys(report), ["suite", "runDate", "results"]);
  assert.equal(report.suite, "suite.json");
  assert.equal(new Date(report.runDate).toISOString(), report.runDate);
  assert.ok(Date.parse(report.runDate) >= started);
  assert.ok(Date.parse(report.runDate) <= preflightTime);
  assert.equal(report.results["devin/target"].overall, 100);
  assert.equal(await main(["suite.json", "--repo-root", root], { ...dependencies, preflight: () => { throw new Error("must not preflight"); } }), 2);
  assert.equal(await main(["suite.json", "--repo-root", root, "--output", "override.json"], dependencies), 0);
  assert.equal(JSON.parse(await readFile(join(root, "override.json"), "utf8")).suite, "suite.json");
});

test("resultsPath applies during dry-run and cannot overwrite suite inputs", async (t) => {
  const { root, config } = await fixture(t, (c) => { c.resultsPath = "planned.json"; });
  const logs = [];
  const dependencies = { stdout: (line) => logs.push(line), stderr: () => {}, preflight: async () => {} };
  assert.equal(await main(["suite.json", "--repo-root", root, "--dry-run"], dependencies), 0);
  assert.equal(JSON.parse(logs[0]).output, join(root, "planned.json"));
  await assert.rejects(readFile(join(root, "planned.json")), { code: "ENOENT" });
  config.resultsPath = "prompt.md";
  await writeFile(join(root, "suite.json"), JSON.stringify(config));
  assert.equal(await main(["suite.json", "--repo-root", root, "--dry-run"], dependencies), 2);
  assert.equal(await readFile(join(root, "prompt.md"), "utf8"), "{{request}}");
});

test("catalog preflight recognizes variant ids and family aliases, never descriptive text", async () => {
  const suite = { models: [{ id: "model-uid" }, { id: "alias" }], judge: { id: "unused" } };
  const run = async () => ({ error_code: ErrorCode.NONE, stdout: JSON.stringify({ families: [{ slug: "family", aliases: ["alias"], variants: [{ model_uid: "model-uid", label: "Human Name" }] }] }) });
  await preflightModels(suite, { counts: { judge_calls: 0, target_calls: 2 } }, run);
  await assert.rejects(preflightModels({ ...suite, models: [{ id: "Human Name" }] }, { counts: { judge_calls: 0, target_calls: 1 } }, run), /Unsupported/);
});

test("execution filters assertions and aggregates target plus judge usage", async (t) => {
  const { suite } = await fixture(t);
  for (const mode of ["deterministic", "judge"]) {
    let targets = 0, judges = 0;
    const plan = planSuite(suite, mode);
    const report = await evaluate(suite, plan, {
      invoke: async () => { targets++; return { error_code: ErrorCode.NONE, stdout: "hello", usage: { total_tokens: 10, cost_usd: 0.01 } }; },
      runJudge: async () => { judges++; return { error_code: ErrorCode.NONE, pass: false, score: 1, reason: "met", usage: { total_tokens: 20, cost_usd: 0.02 } }; },
    });
    assert.equal(targets, plan.counts.target_calls);
    assert.equal(judges, plan.counts.judge_calls);
    const result = report["devin/target"];
    assert.equal(result.overall, 100);
    assert.equal(result["test-run-tokens"], mode === "judge" ? 60 : 20);
    assert.equal(result.llm_calls.judge, mode === "judge" ? 2 : 0);
  }
});

test("CLI help, quality failure and runtime error exit codes", async (t) => {
  const { root } = await fixture(t, (config) => { config.tests = [config.tests[1]]; });
  const base = { stdout: () => {}, stderr: () => {}, preflight: async () => {} };
  for (const flag of ["-h", "--help"]) assert.equal(await main([flag], base), 0);
  assert.equal(await main(["suite.json", "--repo-root", root], { ...base, invoke: async () => ({ error_code: ErrorCode.NONE, stdout: "no" }) }), 1);
  assert.equal(await main(["suite.json", "--repo-root", root], { ...base, invoke: async () => { throw new Error("offline"); } }), 3);
});

test("invalid configuration fails locally", async (t) => {
  for (const mutate of [
    (c) => { c.tests[0].assertions[0].type = "javascript"; },
    (c) => { c.tests[0].parameters = { request: "override" }; },
    (c) => { c.execution.max_concurrency = 0; },
    (c) => { c.tests[0].assertions[1].threshold = 2; },
    (c) => { c.models[0].provider = "unknown"; },
    (c) => { c.resultsPath = null; },
    (c) => { c.resultsPath = 42; },
    (c) => { c.resultsPath = ""; },
    (c) => { c.resultsPath = "../outside.json"; },
    (c) => { c.resultsPath = "/tmp/results.json"; },
    (c) => { c.prompt.file = "missing.txt"; },
    (c) => { c.prompt.file = "../outside.txt"; },
    (c) => { c.tests[1].name = c.tests[0].name; },
    (c) => { c.models[1].id = c.models[0].id; },
    (c) => { c.tests[0].parameters = { input: [] }; },
    (c) => { c.tests[0].assertions[0] = { type: "json-schema", value: { $async: true, type: "string" } }; },
  ]) await assert.rejects(fixture(t, mutate));
});
