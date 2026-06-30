// plugins/agy/scripts/lib/agy.mjs
//
// Adapter between the plugin commands and the Antigravity CLI (`agy`).
//
// Unlike gemini-cli (which speaks ACP, a streaming JSON-RPC agent protocol), `agy`
// exposes a simple one-shot interface: `agy --print "<prompt>"` runs a single prompt
// non-interactively and prints the model's response to stdout. So this adapter shells
// out to that print mode instead of running an ACP session. The exported surface
// (runTask / runReview / parseReviewOutput / availability / login / interrupt) is kept
// signature-compatible with the old lib/gemini.mjs so the rest of the plugin (companion,
// commands, render, state) is unchanged.
//
// Trade-off vs ACP: no live token streaming and no resumable session id from print mode
// (agy can resume via --conversation <id>, but print mode does not emit the id on stdout).
// onProgress fires once ("running") and once at completion; resume is best-effort.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { binaryAvailable, runCommand } from "./process.mjs";
import { appendLogBlock, appendLogLine } from "./tracked-jobs.mjs";

const PLUGIN_LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCHEMAS_DIR = path.resolve(PLUGIN_LIB_DIR, "..", "..", "schemas");
const REVIEW_SCHEMA_PATH = path.join(SCHEMAS_DIR, "review-output.schema.json");

const BIN = "agy";
// Print mode runs a full agent turn; allow generous wall time (agy's own --print-timeout
// defaults to 5m). Override via AGY_TIMEOUT_MS.
const PRINT_TIMEOUT_MS = Number(process.env.AGY_TIMEOUT_MS ?? 600_000);

export async function getAgyAvailability() {
  if (!binaryAvailable(BIN)) {
    return { available: false, detail: `${BIN} CLI not found in PATH.` };
  }
  const result = runCommand(BIN, ["--version"], { timeoutMs: 5000 });
  const version = result.status === 0 ? result.stdout.trim() : "unknown";
  return { available: true, version, detail: "Antigravity CLI available." };
}

export async function getAgyLoginStatus() {
  // `agy models` only succeeds when the CLI is authenticated, so it doubles as a
  // cheap auth probe without spending a model turn.
  const result = runCommand(BIN, ["models"], { timeoutMs: 8000 });
  if (result.status !== 0) {
    return { loggedIn: false, detail: "agy not authenticated (run `agy` once to log in)." };
  }
  return { loggedIn: true, detail: "Antigravity auth OK." };
}

/**
 * Run a single task via `agy --print`.
 * @param {object} options
 * @param {string} [options.cwd]
 * @param {string} options.prompt
 * @param {string} [options.model]        exact agy model string (see `agy models`)
 * @param {string} [options.modeId]       "plan" leaves permissions interactive (no auto-approve)
 * @param {string} [options.resumeSessionId]  best-effort: passed as --conversation
 * @param {string} [options.logFile]
 * @param {Function} [options.onProgress]
 * @param {object} [options.env]
 * @returns {Promise<{sessionId: string|null, output: string, stopReason: string}>}
 */
export async function runTask(options = {}) {
  const {
    cwd = process.cwd(),
    prompt,
    model,
    modeId = "default",
    resumeSessionId,
    logFile,
    onProgress,
    env = process.env,
  } = options;

  if (!prompt || !prompt.trim()) throw new Error("runTask: prompt is required.");

  const args = [];
  // In non-plan modes, auto-approve tool permissions so the run is non-interactive.
  if (modeId !== "plan") args.push("--dangerously-skip-permissions");
  if (model) args.push("--model", model);
  if (cwd) args.push("--add-dir", cwd);
  if (resumeSessionId) args.push("--conversation", resumeSessionId);
  // Prompt LAST so it is unambiguous regardless of how --print binds its value.
  args.push("--print", prompt);

  onProgress?.({ message: "Running agy --print", phase: "running" });
  appendLogLine(logFile, `[agy] run (model=${model ?? "default"}, mode=${modeId})`);

  const result = runCommand(BIN, args, { timeoutMs: PRINT_TIMEOUT_MS, cwd, env });

  if (result.status !== 0) {
    const stderr = (result.stderr ?? "").trim();
    const msg = stderr || `agy exited with status ${result.status}`;
    const isRateLimit = /429|RESOURCE_EXHAUSTED|capacity|rate.?limit|quota/i.test(msg);
    const structured = new Error(
      isRateLimit
        ? `Model "${model ?? "default"}" hit rate limits. Try another model (see \`agy models\`).`
        : `agy failed: ${msg}`,
    );
    // @ts-expect-error attach metadata for the command layer
    structured.code = isRateLimit ? "RATE_LIMITED" : "AGY_ERROR";
    // @ts-expect-error
    structured.model = model ?? "default";
    appendLogLine(logFile, `[agy] error: ${msg}`);
    throw structured;
  }

  const output = (result.stdout ?? "").trim();
  appendLogLine(logFile, output);
  onProgress?.({ message: "agy completed", phase: "done" });

  return {
    // print mode does not surface a resumable conversation id on stdout
    sessionId: resumeSessionId ?? null,
    output,
    stopReason: "end_turn",
  };
}

/**
 * Run a code review via agy: build a review prompt from a git diff, run it, validate JSON.
 * Signature-compatible with the old gemini runReview.
 */
export async function runReview(options = {}) {
  const {
    cwd = process.cwd(),
    reviewTarget,
    systemPrompt,
    focusText,
    model,
    logFile,
    onProgress,
    env = process.env,
  } = options;

  const reviewPrompt = buildReviewPrompt(reviewTarget, systemPrompt, focusText);
  const { output, stopReason } = await runTask({
    cwd,
    prompt: reviewPrompt,
    model,
    modeId: "default",
    logFile,
    onProgress,
    env,
  });

  appendLogBlock(logFile, "Review output", output);
  const reviewResult = parseReviewOutput(output);
  return { reviewResult, stopReason };
}

function buildReviewPrompt(reviewTarget, systemPrompt, focusText) {
  const parts = [];
  if (systemPrompt) parts.push(systemPrompt);
  if (reviewTarget?.diff) {
    parts.push(`\n\nGit diff to review:\n\`\`\`diff\n${reviewTarget.diff}\n\`\`\``);
  }
  if (focusText) parts.push(`\n\nAdditional focus: ${focusText}`);
  parts.push(
    `\n\nRespond with ONLY valid JSON matching this schema — no prose, no markdown fences:\n{"verdict":"no-issues"|"needs-attention"|"no-ship","summary":"...","findings":[{"severity":"critical|high|medium|low","title":"...","body":"...","file":"...","line_start":N,"line_end":N,"recommendation":"..."}],"next_steps":["..."]}`,
  );
  return parts.join("");
}

/** Parse + validate review JSON. Fails closed. (Identical to the gemini version — CLI-agnostic.) */
export function parseReviewOutput(raw) {
  const stripped = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch (err) {
    const e = new Error(`Review output is not valid JSON: ${err.message}`);
    // @ts-expect-error
    e.code = "REVIEW_PARSE_ERROR";
    // @ts-expect-error
    e.raw = raw;
    throw e;
  }

  const schema = JSON.parse(fs.readFileSync(REVIEW_SCHEMA_PATH, "utf8"));
  const validationError = validateAgainstSchema(parsed, schema);
  if (validationError) {
    const e = new Error(`Review output failed validation: ${validationError}`);
    // @ts-expect-error
    e.code = "REVIEW_VALIDATION_ERROR";
    // @ts-expect-error
    e.parsed = parsed;
    throw e;
  }
  return normalizeReviewResult(parsed);
}

function validateAgainstSchema(data, schema) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return "Expected a top-level JSON object.";
  }
  for (const field of schema.required ?? []) {
    if (!(field in data)) return `Missing required field: "${field}"`;
  }
  const verdictEnum = schema.properties?.verdict?.enum;
  if (verdictEnum && !verdictEnum.includes(data.verdict)) {
    return `Invalid verdict "${data.verdict}". Expected one of: ${verdictEnum.join(", ")}`;
  }
  if (typeof data.summary !== "string" || !data.summary.trim()) {
    return '"summary" must be a non-empty string.';
  }
  if (!Array.isArray(data.findings)) return '"findings" must be an array.';
  if (!Array.isArray(data.next_steps)) return '"next_steps" must be an array.';
  return null;
}

function normalizeReviewResult(data) {
  return {
    verdict: data.verdict.trim(),
    summary: data.summary.trim(),
    findings: data.findings.map((f, i) => ({
      severity: typeof f.severity === "string" ? f.severity : "low",
      title: typeof f.title === "string" && f.title.trim() ? f.title.trim() : `Finding ${i + 1}`,
      body: typeof f.body === "string" ? f.body.trim() : "",
      file: typeof f.file === "string" ? f.file.trim() : "unknown",
      line_start: Number.isInteger(f.line_start) && f.line_start > 0 ? f.line_start : null,
      line_end: Number.isInteger(f.line_end) && f.line_end > 0 ? f.line_end : null,
      recommendation: typeof f.recommendation === "string" ? f.recommendation.trim() : "",
    })),
    next_steps: data.next_steps.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim()),
  };
}

/**
 * Print mode is one-shot and synchronous, so there is no long-lived session to cancel.
 * Kept for API-compatibility with the gemini adapter; the command layer treats a running
 * print job as a child process and kills it via job-control instead.
 */
export async function interruptSession(_sessionId, _opts = {}) {
  return; // no-op: nothing persistent to interrupt in print mode
}
