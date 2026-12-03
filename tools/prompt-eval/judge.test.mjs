import test from "node:test";
import assert from "node:assert/strict";
import { judge, normalize, extractJson, ErrorCode } from "./judge.mjs";
import { runCommand, invokeDevin } from "./harness.mjs";
import { readFile, stat, writeFile } from "node:fs/promises";

test("harness preserves exported usage, including on failed invocations", async () => {
  const result = await invokeDevin("prompt", { timeoutMs: 1000, runner: async (_command, args) => {
    await writeFile(args[args.indexOf("--export") + 1], JSON.stringify({ final_metrics: { total_prompt_tokens: 10, total_completion_tokens: 5, total_cached_tokens: 4 } }));
    return { error_code: ErrorCode.RUN, reason: "failed", stdout: "" };
  } });
  assert.equal(result.error_code, ErrorCode.RUN);
  assert.equal(result.usage.total_tokens, 15);
  assert.equal(result.usage.cached_tokens, 4);
  assert.equal(result.usage.cost_usd, null);
});

test("parallel harness calls use private unique prompt files and clean them on failure", async () => {
  const paths = [];
  const results = await Promise.all(Array.from({ length: 20 }, (_, index) => invokeDevin(`artifact ${index}`, {
    testName: "same test", instanceId: "same instance", timeoutMs: 1000,
    runner: async (_command, args) => {
      const path = args[2];
      paths.push(path);
      assert.equal(await readFile(path, "utf8"), `artifact ${index}`);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      if (index % 2) throw new Error("mock failure");
      return { error_code: ErrorCode.NONE, stdout: "ok" };
    },
  })));
  results.forEach((result, index) => {
    assert.equal(result.error_code, index % 2 ? ErrorCode.RUN : ErrorCode.NONE);
    if (index % 2) assert.match(result.reason, /mock failure/);
  });
  assert.equal(new Set(paths).size, 20);
  for (const path of paths) await assert.rejects(stat(path), { code: "ENOENT" });
});

test("normalizes explicit boolean/numeric strings with warnings", () => {
  const warnings = [];
  const result = normalize({ pass: "false", score: "0.2", reason: 42, evidence_ids: "A" }, (message) => warnings.push(message));
  assert.equal(result.pass, false);
  assert.equal(result.score, 0.2);
  assert.equal(result.reason, "42");
  assert.deepEqual(result.evidence_ids, ["A"]);
  assert.equal(result.error_code, ErrorCode.NONE);
  assert.equal(warnings.length, 4);
});

test("invalid verdicts are interpretation errors, not failed evaluations", () => {
  for (const raw of [null, {}, [], { pass: true, score: 4 }, { pass: "maybe", score: 0.5 }, { pass: true, score: NaN }]) {
    const result = normalize(raw, () => {});
    assert.equal(result.error_code, ErrorCode.INTERPRETATION);
    assert.equal(result.score, null);
  }
  assert.equal(normalize({ pass: false, score: 0, reason: "Not met" }).error_code, ErrorCode.NONE);
});

test("extracts fenced JSON or a complete JSON response", () => {
  assert.deepEqual(extractJson('prose {ignored}\n```json\n{"pass":true}\n```'), { pass: true });
  assert.deepEqual(extractJson('{"pass":false}'), { pass: false });
  assert.throws(() => extractJson('prose {"pass":true}'));
  assert.throws(() => extractJson('```json\ninvalid\n```'));
});

test("unknown backend returns configuration error", async () => {
  const result = await judge("id", "criterion", "artifact", { backend: "unknown" });
  assert.equal(result.error_code, ErrorCode.CONFIGURATION);
  assert.equal(result.score, null);
});

test("API distinguishes malformed output, HTTP errors, and valid failures", async (t) => {
  const options = { backend: "api", apiBase: "https://example.invalid", apiKey: "fake", model: "mock" };
  const mock = t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: "bad json" } }] }) }));
  assert.equal((await judge("id", "c", "a", options)).error_code, ErrorCode.INTERPRETATION);
  mock.mock.mockImplementation(async () => ({ ok: false, status: 503, text: async () => "unavailable" }));
  assert.equal((await judge("id", "c", "a", options)).error_code, ErrorCode.RUN);
  mock.mock.mockImplementation(async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"pass":false,"score":0,"reason":"No"}' } }] }) }));
  assert.equal((await judge("id", "c", "a", options)).error_code, ErrorCode.NONE);
});

test("process runner handles exit, spawn errors, and timeouts", async () => {
  assert.equal((await runCommand(process.execPath, ["-e", "console.log('ok')"], 2000)).error_code, ErrorCode.NONE);
  assert.equal((await runCommand("/nonexistent-judge-command", [], 2000)).error_code, ErrorCode.RUN);
  const result = await runCommand(process.execPath, ["-e", "setInterval(()=>{},1000)"], 100);
  assert.equal(result.error_code, ErrorCode.TIMEOUT);
});

test("timeout kills descendant processes sharing the harness process group", async () => {
  const code = "const {spawn}=require('node:child_process'); const p=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); console.log(p.pid); setInterval(()=>{},1000)";
  const result = await runCommand(process.execPath, ["-e", code], 500);
  assert.equal(result.error_code, ErrorCode.TIMEOUT);
  const pid = Number(result.stdout.trim());
  assert.ok(pid > 0);
  let alive = true;
  for (let attempt = 0; attempt < 30; attempt++) {
    try { process.kill(pid, 0); } catch (error) { if (error.code === "ESRCH") { alive = false; break; } throw error; }
    const { readFile } = await import("node:fs/promises");
    try { if ((await readFile(`/proc/${pid}/stat`, "utf8")).split(") ")[1].startsWith("Z")) { alive = false; break; } } catch (error) { if (error.code === "ENOENT") { alive = false; break; } throw error; }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(alive, false);
});
