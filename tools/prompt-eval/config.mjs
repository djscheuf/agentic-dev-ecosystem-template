import { readFile } from "node:fs/promises";
import { resolve, relative, isAbsolute, sep } from "node:path";
import Ajv from "ajv";

import { pathToFileURL } from "node:url";

const types = new Set(["equals", "icontains", "isjson", "json-schema", "llm-rubric", "custom"]);
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const requireValue = (condition, message) => { if (!condition) throw new Error(message); };
const text = (value) => typeof value === "string" && value.trim().length > 0;

function fields(value, allowed, location) {
  requireValue(object(value), `${location} must be an object`);
  for (const key of Object.keys(value)) requireValue(allowed.includes(key), `${location}: unknown field ${key}`);
}

export function repoPath(root, path) {
  requireValue(text(path) && !isAbsolute(path), "File paths must be nonempty repository-relative paths");
  const full = resolve(root, path);
  const rel = relative(root, full);
  requireValue(rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel), `Path escapes repository root: ${path}`);
  return full;
}

export async function loadSuite(path, root) {
  const sources = new Set();
  const read = async (name) => {
    const full = repoPath(root, name);
    sources.add(full);
    return readFile(full, "utf8");
  };
  const json = async (name) => {
    try { return JSON.parse(await read(name)); }
    catch (error) { throw new Error(`${name}: ${error.message}`); }
  };
  const suite = await json(path);
  fields(suite, ["version", "prompt", "models", "judge", "tests", "execution", "resultsPath"], "suite");
  requireValue(suite.version === 1, "suite.version must be 1");
  if (suite.resultsPath !== undefined) repoPath(root, suite.resultsPath);
  fields(suite.prompt, ["file"], "prompt");
  const prompt = await read(suite.prompt.file);
  const expand = async (entries, kind) => {
    requireValue(Array.isArray(entries) && entries.length > 0, `${kind} must be a nonempty array`);
    const result = [];
    for (const entry of entries) {
      if (object(entry) && Object.hasOwn(entry, "file")) {
        fields(entry, ["file"], `${kind} reference`);
        const children = await json(entry.file);
        requireValue(Array.isArray(children) && children.length > 0, `${entry.file} must contain a nonempty array`);
        requireValue(!children.some((child) => object(child) && Object.hasOwn(child, "file")), "Nested includes are not supported");
        result.push(...children);
      } else result.push(entry);
    }
    return result;
  };
  const model = (value) => {
    fields(value, ["id", "provider"], "model");
    requireValue(text(value.id), "model.id must be a nonempty string");
    requireValue((value.provider ?? "devin") === "devin", "Only the devin provider is supported");
    return { ...value, provider: "devin" };
  };
  const models = (await expand(suite.models, "models")).map(model);
  requireValue(new Set(models.map((m) => m.id)).size === models.length, "Duplicate model IDs");
  const judge = model(suite.judge);
  const execution = { max_concurrency: 4, timeout_seconds: 120, retries: 0, ...suite.execution };
  if (suite.execution !== undefined) fields(suite.execution, ["max_concurrency", "timeout_seconds", "retries"], "execution");
  requireValue(Number.isInteger(execution.max_concurrency) && execution.max_concurrency > 0, "max_concurrency must be a positive integer");
  requireValue(Number.isFinite(execution.timeout_seconds) && execution.timeout_seconds > 0 && execution.timeout_seconds * 1000 <= 2_147_483_647 && Number.isInteger(execution.timeout_seconds * 1000), "timeout_seconds must be positive and timer-safe");
  requireValue(execution.retries === 0, "Retries are not yet supported; execution.retries must be 0");
  const ajv = new Ajv({ allErrors: true, strict: true });
  const validators = new Map();
  const tests = [];
  for (const entry of await expand(suite.tests, "tests")) {
    fields(entry, ["name", "request", "parameters", "assertions"], "test");
    requireValue(text(entry.name) && typeof entry.request === "string", "Tests require a nonempty name and a string request");
    const slug = entry.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    requireValue(slug && !tests.some((t) => t.slug === slug), `Empty or duplicate test slug: ${entry.name}`);
    const parameters = entry.parameters ?? {};
    requireValue(object(parameters) && !Object.hasOwn(parameters, "request"), "parameters must be an object and cannot override request");
    requireValue(Object.values(parameters).every((value) => value === null || ["string", "boolean"].includes(typeof value) || typeof value === "number" && Number.isFinite(value)), "Parameters must be JSON scalars");
    const variables = { ...parameters, request: entry.request };
    const rendered = prompt.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, key) => {
      requireValue(Object.hasOwn(variables, key), `Unresolved parameter ${key} in ${entry.name}`);
      return String(variables[key]);
    });
    requireValue(Array.isArray(entry.assertions) && entry.assertions.length > 0, `${entry.name} requires assertions`);
    const assertions = [];
    for (const [index, assertion] of entry.assertions.entries()) {
      fields(assertion, ["type", "value", "threshold", "config"], "assertion");
      requireValue(types.has(assertion.type) && Object.hasOwn(assertion, "value"), "Assertion requires a supported type and value");
      if (assertion.config !== undefined) {
        requireValue(object(assertion.config), "assertion.config must be an object");
        if (assertion.type !== "custom") fields(assertion.config, [], "assertion.config");
      }
      if (assertion.threshold !== undefined) requireValue(assertion.type === "llm-rubric" && typeof assertion.threshold === "number" && assertion.threshold >= 0 && assertion.threshold <= 1, "Only rubric thresholds in [0,1] are supported");
      if (["equals", "icontains", "llm-rubric"].includes(assertion.type)) requireValue(typeof assertion.value === "string", `${assertion.type} requires a string value`);
      if (assertion.type === "isjson") requireValue(typeof assertion.value === "boolean", "isjson value must be boolean");
      let validate;
      if (assertion.type === "json-schema") {
        let schema = assertion.value;
        if (object(schema) && Object.hasOwn(schema, "file")) {
          fields(schema, ["file"], "schema reference");
          schema = await json(schema.file);
        }
        requireValue(object(schema) || typeof schema === "boolean", "json-schema requires a schema or file reference");
        const key = JSON.stringify(schema);
        if (!validators.has(key)) validators.set(key, ajv.compile(schema));
        validate = validators.get(key);
        requireValue(!validate.$async, "Asynchronous JSON Schemas are not supported");
      }
      let runCustom;
      if (assertion.type === "custom") {
        fields(assertion.value, ["file", "function"], "custom value");
        requireValue(text(assertion.value.function), "custom value.function must name an exported function");
        const full = repoPath(root, assertion.value.file);
        sources.add(full);
        const module = await import(pathToFileURL(full).href);
        runCustom = module[assertion.value.function] ?? module.default?.[assertion.value.function];
        requireValue(typeof runCustom === "function", `Custom export is not a function: ${assertion.value.file}:${assertion.value.function}`);
      }
      assertions.push({ ...assertion, key: `assertion-${index + 1}`, validate, runCustom });
    }
    tests.push({ ...entry, parameters, slug, rendered_prompt: rendered, assertions });
  }
  return { models, judge, execution, tests, resultsPath: suite.resultsPath, suitePath: relative(resolve(root), repoPath(root, path)).split(sep).join("/"), root: resolve(root), sources: [...sources] };
}

export function planSuite(suite, mode = "all", { artifactPerTest = false } = {}) {
  requireValue(["all", "deterministic", "judge"].includes(mode), "Unknown evaluation mode");
  const tests = suite.tests.map((test) => ({ ...test, assertions: test.assertions.filter((a) => mode === "all" || (a.type === "llm-rubric" ? mode === "judge" : mode === "deterministic")) })).filter((test) => test.assertions.length);
  const deterministic = tests.reduce((n, t) => n + t.assertions.filter((a) => a.type !== "llm-rubric").length, 0);
  const rubric = tests.reduce((n, t) => n + t.assertions.filter((a) => a.type === "llm-rubric").length, 0);
  const unique_prompts = new Set(tests.map((t) => t.rendered_prompt)).size;
  const target_calls = (artifactPerTest ? tests.length : unique_prompts) * suite.models.length;
  const judge_calls = rubric * suite.models.length;
  return { mode, tests, counts: {
    tests: tests.length,
    unique_prompts,
    deterministic_tests: tests.filter((t) => t.assertions.some((a) => a.type !== "llm-rubric")).length,
    judge_tests: tests.filter((t) => t.assertions.some((a) => a.type === "llm-rubric")).length,
    deterministic_assertions: deterministic * suite.models.length,
    judge_assertions: rubric * suite.models.length,
    target_calls, judge_calls, total_llm_calls: target_calls + judge_calls,
  } };
}
