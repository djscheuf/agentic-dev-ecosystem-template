import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ErrorCode = Object.freeze({
  NONE: "NONE",
  CONFIGURATION: "CONFIGURATION",
  RUN: "RUN",
  TIMEOUT: "TIMEOUT",
  INTERPRETATION: "INTERPRETATION",
});

export function runCommand(command, args, timeoutMs, options = {}) {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      resolve({ error_code: ErrorCode.CONFIGURATION, reason: "Process-group cleanup requires a POSIX harness", stdout: "" });
      return;
    }
    let proc;
    try {
      proc = spawn(command, args, { ...options, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ error_code: ErrorCode.RUN, reason: error.message, stdout: "" });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnError;
    const killGroup = () => {
      if (!proc.pid) return;
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") spawnError = error;
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
    proc.stdout.on("data", (data) => { stdout += data; });
    proc.stderr.on("data", (data) => { stderr += data; });
    proc.on("error", (error) => { spawnError = error; });
    proc.on("close", (code) => {
      clearTimeout(timer);
      killGroup();
      resolve({
        stdout,
        error_code: timedOut ? ErrorCode.TIMEOUT : spawnError || code !== 0 ? ErrorCode.RUN : ErrorCode.NONE,
        reason: timedOut ? `Timed out after ${timeoutMs}ms` : spawnError?.message || (code !== 0 ? `Process exited ${code}: ${stderr.trim().slice(-500)}` : ""),
      });
    });
  });
}

export async function invokeDevin(prompt, { model, timeoutMs, testName = "judge", instanceId = "", cwd, agentArgs = [], runner = runCommand }) {
  let directory;
  try {
    const salt = createHash("sha256").update(JSON.stringify([testName, instanceId])).digest("hex").slice(0, 16);
    directory = await mkdtemp(join(tmpdir(), `judge-${salt}-${Date.now()}-`));
    const promptPath = join(directory, "prompt.md");
    await writeFile(promptPath, prompt, { encoding: "utf8", mode: 0o600 });
    const args = ["-p", "--prompt-file", promptPath, ...agentArgs];
    if (model) args.push("--model", model);
    return await runner("devin", args, timeoutMs, { cwd });
  } catch (error) {
    return { error_code: ErrorCode.RUN, reason: `Devin harness failed: ${error.message}`, stdout: "" };
  } finally {
    if (directory) {
      try {
        await rm(directory, { recursive: true, force: true });
      } catch (error) { /* best effort */
        console.warn(`Devin harness: temporary-file cleanup failed (${error.code})`);
      }
    }
  }
}
