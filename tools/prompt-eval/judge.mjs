#!/usr/bin/env node
/**
 * Shared LLM-as-judge backends for DLP evaluation scripts (Node variant).
 *
 * One function — judge() — sends an artifact plus one Evaluation Criterion to a
 * model and returns a normalized verdict. Backends are selected at runtime so the
 * same evaluation script works in locked-down environments (devin CLI — no API
 * key, uses the already-approved harness) and in environments where an HTTP API
 * is allowed (fireworks, or any OpenAI-compatible endpoint via `api`).
 *
 * No third-party dependencies — uses only Node 18+ built-ins (fetch, spawn, fs).
 */

import { invokeDevin, ErrorCode } from "./harness.mjs";
import { pathToFileURL } from "node:url";
export { ErrorCode } from "./harness.mjs";

function failure(error_code, reason) {
  return { pass: false, score: null, reason, evidence_ids: [], error_code };
}

export const JUDGE_INSTRUCTIONS =
  "Assess only the stated criterion against the complete artifact. Pass only if " +
  "every relevant item satisfies it. Be strict; if a case is arguable, explain " +
  "why. In the reason, cite specific deliverable, acceptance-criteria, or other " +
  "artifact IDs where possible.";

const FIREWORKS_BASE_URL = "https://api.fireworks.ai/inference/v1/chat/completions";
const FIREWORKS_DEFAULT_MODEL = "accounts/fireworks/models/deepseek-v4p1-flash";

export function buildPrompt(criterionId, criterionText, artifactText) {
  return (
    "You are judging one evaluation criterion against an artifact.\n\n" +
    `Criterion (${criterionId}):\n${criterionText}\n\n` +
    `${JUDGE_INSTRUCTIONS}\n\n` +
    "Respond with ONLY a JSON object in this exact shape (no markdown fences, " +
    "no commentary):\n" +
    `{"criterion_id": "${criterionId}", "pass": true|false, "score": <0.0-1.0>, ` +
    '"reason": "<why, citing specific ids>", "evidence_ids": ["<id>"]}\n\n' +
    `=== ARTIFACT ===\n${artifactText}\n=== END ARTIFACT ===`
  );
}

export function extractJson(text) {
  if (typeof text !== "string") throw new TypeError("Judge response must be text");
  const match = text.match(/```json\s*([\s\S]*?)\s*```/);
  return JSON.parse(match ? match[1] : text);
}

export function normalize(raw, warn = (message) => console.warn(`judge: ${message}`)) {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TypeError("Verdict must be an object");
    let { pass, score, reason, evidence_ids } = raw;
    if (typeof pass === "string" && /^(true|false)$/i.test(pass.trim())) {
      pass = pass.trim().toLowerCase() === "true";
      warn("Coerced pass from a boolean string");
    } else if (pass === 0 || pass === 1) {
      pass = pass === 1;
      warn("Coerced pass from numeric boolean");
    }
    if (typeof pass !== "boolean") throw new TypeError("pass must be boolean");
    if (typeof score === "string" && score.trim() !== "") {
      score = Number(score);
      warn("Coerced score from a numeric string");
    }
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) throw new TypeError("score must be a finite number between 0 and 1");
    if (reason == null || ["number", "boolean"].includes(typeof reason)) {
      reason = reason == null ? "" : String(reason);
      warn("Coerced reason to a string");
    }
    if (typeof reason !== "string") throw new TypeError("reason must be a string");
    if (evidence_ids == null || typeof evidence_ids === "string") {
      evidence_ids = evidence_ids == null ? [] : [evidence_ids];
      warn("Coerced evidence_ids to an array");
    }
    if (!Array.isArray(evidence_ids) || evidence_ids.some((id) => typeof id !== "string")) throw new TypeError("evidence_ids must contain strings");
    return { pass, score, reason, evidence_ids, error_code: ErrorCode.NONE };
  } catch (error) {
    return failure(ErrorCode.INTERPRETATION, `Invalid judge verdict: ${error.message}`);
  }
}

/**
 * Run one LLM-as-judge evaluation. Returns a normalized verdict object.
 * options: { backend, model, apiBase, apiKey, timeoutMs }
 */
export async function judge(criterionId, criterionText, artifactText, options = {}) {
  const {
    backend = "devin",
    model = null,
    apiBase = null,
    apiKey = null,
    timeoutMs = 300_000,
  } = options;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) return failure(ErrorCode.CONFIGURATION, "timeoutMs must be a positive timer-safe integer");
  if (!["devin", "fireworks", "api"].includes(backend)) return failure(ErrorCode.CONFIGURATION, `unknown judge backend: ${backend}`);
  const prompt = buildPrompt(criterionId, criterionText, artifactText);
  let response;
  try {
    response = backend === "devin"
      ? await judgeViaDevin(prompt, model, timeoutMs, { ...options, testName: options.testName ?? criterionId })
      : await judgeViaApi(prompt, { backend, model, apiBase, apiKey, timeoutMs });
  } catch (error) {
    return failure(ErrorCode.RUN, `Judge invocation failed: ${error.message}`);
  }
  if (response.error_code !== ErrorCode.NONE) return { ...failure(response.error_code, response.reason), usage: response.usage ?? null };
  try {
    return { ...normalize(extractJson(response.stdout), options.warn), usage: response.usage ?? null };
  } catch (error) {
    return { ...failure(ErrorCode.INTERPRETATION, `Failed to parse judge JSON: ${error.message}`), usage: response.usage ?? null };
  }
}

async function judgeViaDevin(prompt, model, timeoutMs, options) {
  // devin -p --prompt-file <f> [--model m] — no API key; uses the participant's
  // already-approved harness. The point for restricted environments.
  return invokeDevin(prompt, { ...options, model, timeoutMs });
}

async function judgeViaApi(prompt, { backend, model, apiBase, apiKey, timeoutMs }) {
  // OpenAI-compatible chat-completions. fireworks: preset base + FIREWORKS_API_KEY
  // + default model. api: --judge-api-base + JUDGE_API_KEY (or --judge-api-key)
  // + --judge-model.
  let base = apiBase;
  let key = apiKey;
  let mdl = model;
  if (backend === "fireworks") {
    base = base || FIREWORKS_BASE_URL;
    key = key || process.env.FIREWORKS_API_KEY;
    mdl = mdl || FIREWORKS_DEFAULT_MODEL;
  } else {
    key = key || process.env.JUDGE_API_KEY;
  }
  if (!base) return { error_code: ErrorCode.CONFIGURATION, reason: "api backend requires --judge-api-base" };
  if (!key) {
    const envName = backend === "fireworks" ? "FIREWORKS_API_KEY" : "JUDGE_API_KEY";
    return { error_code: ErrorCode.CONFIGURATION, reason: `api backend requires ${envName} (or --judge-api-key)` };
  }
  if (!mdl) return { error_code: ErrorCode.CONFIGURATION, reason: "api backend requires --judge-model" };

  const body = {
    model: mdl,
    messages: [{ role: "user", content: prompt }],
    temperature: 0,
  };
  let payload;
  try {
    const response = await fetch(base, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 500);
      return { error_code: ErrorCode.RUN, reason: `judge API HTTP ${response.status}: ${detail}` };
    }
    payload = await response.json();
  } catch (e) {
    return { error_code: e.name === "TimeoutError" || e.name === "AbortError" ? ErrorCode.TIMEOUT : e instanceof SyntaxError ? ErrorCode.INTERPRETATION : ErrorCode.RUN, reason: `judge API call failed: ${e.message}` };
  }
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    return { error_code: ErrorCode.INTERPRETATION, reason: "judge API returned no text content" };
  }
  return { error_code: ErrorCode.NONE, stdout: content };
}

// Smoke test: node judge.mjs "<artifact text>" [backend] [model]
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log('Usage: node judge.mjs "<artifact text>" [devin|fireworks|api] [model] [--dry-run]\nJudges one criterion. Devin creates private temporary prompt files and removes them after exit.\nAPI backends send the artifact remotely. Defaults: devin, harness-selected model.\nAPI configuration uses JUDGE_API_KEY; Fireworks uses FIREWORKS_API_KEY.\nThe standalone smoke CLI has no API URL option; use the imported judge() options for apiBase/apiKey.\n--dry-run prints the prompt without files, processes or network calls.\nExit: 0 pass/help/dry-run, 1 valid failure, 2 execution/interpretation/configuration error.\nExamples: node judge.mjs "User can add an item" devin swe\n          node judge.mjs "User can add an item" --dry-run');
    process.exit(0);
  }
  const dryRun = process.argv.includes("--dry-run");
  const positional = process.argv.slice(2).filter((arg) => arg !== "--dry-run");
  const artifact = positional[0] || "deliverable PANTRY-001: user can add an item";
  const backend = positional[1] || "devin";
  const model = positional[2] || null;
  if (dryRun) {
    if (!["devin", "fireworks", "api"].includes(backend)) {
      console.error(`Unknown backend: ${backend}`);
      process.exit(2);
    }
    console.log(`Would judge 1 artifact using ${backend}/${model ?? "default"}; no invocation performed.`);
    console.log(buildPrompt("EC-J0", "The artifact describes user-observable behavior, not implementation detail.", artifact));
    process.exit(0);
  }
  const verdict = await judge(
    "EC-J0",
    "The artifact describes user-observable behavior, not implementation detail.",
    artifact,
    { backend, model }
  );
  console.log(JSON.stringify(verdict, null, 2));
  process.exit(verdict.error_code !== ErrorCode.NONE ? 2 : verdict.pass ? 0 : 1);
}