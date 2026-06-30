#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import {
  getAgyAvailability,
  getAgyLoginStatus,
  interruptSession,
  runReview,
  runTask,
} from "./lib/agy.mjs";
import {
  collectReviewContext,
  ensureGitRepository,
  resolveReviewTarget,
} from "./lib/git.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst,
} from "./lib/job-control.mjs";
import { resolveModel } from "./lib/models.mjs";
import { binaryAvailable, terminateProcessTree } from "./lib/process.mjs";
import { interpolateTemplate, loadPromptTemplate } from "./lib/prompts.mjs";
import {
  renderCancelReport,
  renderJobStatusReport,
  renderReviewResult,
  renderSetupReport,
  renderStatusReport,
  renderStoredJobResult,
} from "./lib/render.mjs";
import {
  generateJobId,
  getConfig,
  listJobs,
  resolveStateDir,
  upsertJob,
  writeJobFile,
} from "./lib/state.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  runTrackedJob,
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current session state. Pick the next highest-value step and follow through until the task is resolved.";

function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/agy-companion.mjs setup [--json]",
      "  node scripts/agy-companion.mjs review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>]",
      "  node scripts/agy-companion.mjs adversarial-review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [focus text]",
      "  node scripts/agy-companion.mjs task [--background] [--write] [--resume-last|--fresh] [--model <model|pro|flash|pro-3|flash-3>] [prompt]",
      "  node scripts/agy-companion.mjs task-resume-candidate [--json]",
      "  node scripts/agy-companion.mjs status [job-id] [--all] [--json]",
      "  node scripts/agy-companion.mjs result [job-id] [--json]",
      "  node scripts/agy-companion.mjs cancel [job-id] [--json]",
      "  node scripts/agy-companion.mjs last-review [--json] [--cwd <dir>]",
    ].join("\n"),
  );
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

function normalizeArgv(argv) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw?.trim()) {
      return [];
    }
    return splitRawArgumentString(raw);
  }
  return argv;
}

function parseCommandInput(argv, config = {}) {
  return parseArgs(normalizeArgv(argv), {
    ...config,
    aliasMap: {
      C: "cwd",
      ...(config.aliasMap ?? {}),
    },
  });
}

function resolveCommandCwd(options = {}) {
  return options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
}

function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "")
    .trim()
    .replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

// --- Setup ---

async function buildSetupReport(cwd) {
  const nodeAvailable = binaryAvailable("node");
  const npmAvailable = binaryAvailable("npm");
  const agy = await getAgyAvailability();
  const auth = await getAgyLoginStatus();
  const ready = agy.available && auth.loggedIn;
  const config = getConfig(resolveWorkspaceRoot(cwd));

  const nextSteps = [];
  if (!agy.available) {
    nextSteps.push(
      "Install the Antigravity CLI: https://github.com/google-agy/agy-cli",
    );
  }
  if (agy.available && !auth.loggedIn) {
    nextSteps.push(
      "Configure auth: set GOOGLE_API_KEY or run `agy auth login`.",
    );
  }

  return {
    ready,
    node: { detail: nodeAvailable ? "available" : "NOT FOUND" },
    npm: { detail: npmAvailable ? "available" : "NOT FOUND" },
    agy,
    auth,
    reviewGateEnabled: Boolean(config.stopReviewGate),
    actionsTaken: [],
    nextSteps,
  };
}

async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"],
  });

  const report = await buildSetupReport(resolveCommandCwd(options));
  outputResult(options.json ? report : renderSetupReport(report), options.json);
}

// --- Antigravity readiness guard ---

async function ensureAntigravityReady(_cwd) {
  const agy = await getAgyAvailability();
  if (!agy.available) {
    throw new Error(
      "Antigravity CLI is not installed. Install it and rerun `/agy:setup`.",
    );
  }
  const auth = await getAgyLoginStatus();
  if (!auth.loggedIn) {
    throw new Error(
      "Antigravity CLI is not authenticated. Configure GOOGLE_API_KEY or ADC and retry.",
    );
  }
}

// --- Job infrastructure ---

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review") {
    return "adversarial-review";
  }
  return jobClass === "review" ? "review" : "task";
}

function createCompanionJob({
  prefix,
  kind,
  title,
  workspaceRoot,
  jobClass,
  summary,
  write = false,
}) {
  return createJobRecord({
    id: generateJobId(prefix),
    kind,
    kindLabel: getJobKindLabel(kind, jobClass),
    title,
    workspaceRoot,
    jobClass,
    summary,
    write,
  });
}

function createTrackedProgress(job, options = {}) {
  const logFile =
    options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id),
    }),
  };
}

async function runForegroundCommand(job, runner, options = {}) {
  const { logFile, progress } = createTrackedProgress(job, {
    logFile: options.logFile,
    stderr: !options.json,
  });
  const execution = await runTrackedJob(job, () => runner(progress), {
    logFile,
  });
  outputResult(
    options.json ? execution.payload : execution.rendered,
    options.json,
  );
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

function spawnDetachedTaskWorker(cwd, jobId) {
  const scriptPath = path.join(ROOT_DIR, "scripts", "agy-companion.mjs");
  const child = spawn(
    process.execPath,
    [scriptPath, "task-worker", "--cwd", cwd, "--job-id", jobId],
    {
      cwd,
      env: process.env,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    },
  );
  child.unref();
  return child;
}

function enqueueBackgroundTask(cwd, job, request) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  const child = spawnDetachedTaskWorker(cwd, job.id);
  const queuedRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    pid: child.pid ?? null,
    logFile,
    request,
  };
  writeJobFile(job.workspaceRoot, job.id, queuedRecord);
  upsertJob(job.workspaceRoot, queuedRecord);

  return {
    payload: {
      jobId: job.id,
      status: "queued",
      title: job.title,
      summary: job.summary,
      logFile,
    },
    logFile,
  };
}

// --- Task ---

function buildTaskRunMetadata({ prompt, resumeLast = false }) {
  const title = resumeLast ? "Antigravity Resume" : "Antigravity Task";
  const fallbackSummary = resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task";
  return {
    title,
    summary: shorten(prompt || fallbackSummary),
  };
}

function buildTaskJob(workspaceRoot, taskMetadata, write) {
  return createCompanionJob({
    prefix: "task",
    kind: "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    write,
  });
}

function buildTaskRequest({ cwd, model, prompt, write, jobId, resumeLast }) {
  return { cwd, model, prompt, write, jobId, resumeLast };
}

function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }
  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

async function executeTaskRun(request) {
  let resumeSessionId = null;

  if (request.resumeLast) {
    const workspaceRoot = resolveWorkspaceRoot(request.cwd);
    const jobs = sortJobsNewestFirst(listJobs(workspaceRoot));
    const candidate = jobs.find(
      (job) =>
        job.jobClass === "task" &&
        job.acpSessionId &&
        job.status !== "queued" &&
        job.status !== "running" &&
        (request.jobId ? job.id !== request.jobId : true),
    );
    if (!candidate) {
      throw new Error(
        "No previous Antigravity task session was found for this repository.",
      );
    }
    resumeSessionId = candidate.acpSessionId;
  }

  const prompt =
    request.prompt || (resumeSessionId ? DEFAULT_CONTINUE_PROMPT : "");

  const result = await runTask({
    cwd: request.cwd,
    prompt,
    model: request.model,
    resumeSessionId,
    onProgress: request.onProgress,
  });

  const rawOutput = result.output ?? "";
  const payload = {
    status: result.stopReason === "error" ? 1 : 0,
    sessionId: result.sessionId,
    rawOutput,
  };

  return {
    exitStatus: result.stopReason === "error" ? 1 : 0,
    sessionId: result.sessionId,
    payload,
    rendered: rawOutput ? `${rawOutput}\n` : "Task completed.\n",
    summary: firstMeaningfulLine(rawOutput, "Task finished."),
    jobTitle: request.jobTitle ?? "Antigravity Task",
    jobClass: "task",
    write: Boolean(request.write),
  };
}

async function handleTask(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "cwd", "prompt-file"],
    booleanOptions: [
      "json",
      "write",
      "background",
      "resume-last",
      "resume",
      "fresh",
    ],
    aliasMap: { m: "model" },
  });

  const resumeLast = Boolean(options["resume-last"] || options.resume);
  const fresh = Boolean(options.fresh);

  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const model = resolveModel(options.model);
  const prompt = readTaskPrompt(cwd, options, positionals);
  const write = Boolean(options.write);

  if (!prompt && !resumeLast) {
    throw new Error(
      "Provide a prompt, a prompt file, piped stdin, or use --resume-last.",
    );
  }

  const taskMetadata = buildTaskRunMetadata({ prompt, resumeLast });

  if (options.background) {
    await ensureAntigravityReady(cwd);
    const job = buildTaskJob(workspaceRoot, taskMetadata, write);
    const request = buildTaskRequest({
      cwd,
      model,
      prompt,
      write,
      jobId: job.id,
      resumeLast,
    });
    const { payload } = enqueueBackgroundTask(cwd, job, request);
    outputCommandResult(
      payload,
      `${payload.title} started in the background as ${payload.jobId}. Check /agy:status ${payload.jobId} for progress.\n`,
      options.json,
    );
    return;
  }

  const job = buildTaskJob(workspaceRoot, taskMetadata, write);
  await runForegroundCommand(
    job,
    (progress) =>
      executeTaskRun({
        cwd,
        model,
        prompt,
        write,
        jobId: job.id,
        resumeLast,
        onProgress: progress,
        jobTitle: taskMetadata.title,
      }),
    { json: options.json },
  );
}

function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"],
  });

  const workspaceRoot = resolveCommandWorkspace(options);
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot));
  const candidate = jobs.find(
    (job) =>
      job.jobClass === "task" &&
      job.acpSessionId &&
      job.status !== "queued" &&
      job.status !== "running",
  );

  const payload = candidate
    ? {
        available: true,
        candidate: {
          id: candidate.id,
          status: candidate.status,
          title: candidate.title ?? candidate.kind ?? "task",
          summary: candidate.summary ?? null,
          acpSessionId: candidate.acpSessionId,
        },
      }
    : { available: false, candidate: null };

  outputResult(
    options.json ? payload : `${JSON.stringify(payload, null, 2)}\n`,
    options.json,
  );
}

async function handleTaskWorker(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"],
  });

  if (!options["job-id"]) {
    throw new Error("Missing required --job-id for task-worker.");
  }

  const _cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const storedJob = readStoredJob(workspaceRoot, options["job-id"]);
  if (!storedJob) {
    throw new Error(`No stored job found for ${options["job-id"]}.`);
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(
      `Stored job ${options["job-id"]} is missing its task request payload.`,
    );
  }

  const { logFile, progress } = createTrackedProgress(
    { ...storedJob, workspaceRoot },
    { logFile: storedJob.logFile ?? null },
  );
  await runTrackedJob(
    { ...storedJob, workspaceRoot, logFile },
    () => executeTaskRun({ ...request, onProgress: progress }),
    { logFile },
  );
}

// --- Last-review persistence ---

function resolveLastReviewPath(workspaceRoot) {
  return path.join(resolveStateDir(workspaceRoot), "last-review.md");
}

function saveLastReview(workspaceRoot, content) {
  try {
    const dir = resolveStateDir(workspaceRoot);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(resolveLastReviewPath(workspaceRoot), content, {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch {
    // best-effort: save failure must not block review output
  }
}

async function handleLastReview(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"],
  });
  const workspaceRoot = resolveCommandWorkspace(options);
  let content = null;
  try {
    content = fs.readFileSync(resolveLastReviewPath(workspaceRoot), "utf8");
  } catch {
    // missing or unreadable file is treated as "not available"
  }
  const available = content !== null;
  if (options.json) {
    outputResult(
      available ? { available: true, content } : { available: false },
      true,
    );
  } else if (available) {
    process.stdout.write(content);
  }
}

// --- Review ---

function buildAdversarialReviewPrompt(context, focusText) {
  const template = loadPromptTemplate(ROOT_DIR, "adversarial-review");
  return interpolateTemplate(template, {
    REVIEW_KIND: "Adversarial Review",
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_INPUT: context.content,
  });
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: `Antigravity ${reviewName}`,
    summary: `${reviewName} ${target.label}`,
  };
}

async function executeReviewRun(request) {
  await ensureAntigravityReady(request.cwd);
  ensureGitRepository(request.cwd);

  const target = resolveReviewTarget(request.cwd, {
    base: request.base,
    scope: request.scope,
  });
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";

  let reviewResult, stopReason;

  if (reviewName === "Review") {
    ({ reviewResult, stopReason } = await runReview({
      cwd: request.cwd,
      reviewTarget: target,
      model: request.model,
      logFile: request.logFile,
      onProgress: request.onProgress,
    }));
  } else {
    const context = collectReviewContext(request.cwd, target);
    const prompt = buildAdversarialReviewPrompt(context, focusText);
    ({ reviewResult, stopReason } = await runReview({
      cwd: request.cwd,
      reviewTarget: target,
      model: request.model,
      focusText,
      systemPrompt: prompt,
      logFile: request.logFile,
      onProgress: request.onProgress,
    }));
  }

  const payload = {
    review: reviewName,
    target,
    reviewResult,
    stopReason,
  };

  return {
    exitStatus: 0,
    payload,
    rendered: renderReviewResult(
      { parsed: reviewResult },
      { reviewLabel: reviewName, targetLabel: target.label },
    ),
    summary: reviewResult.summary ?? `${reviewName} finished.`,
    jobTitle: `Antigravity ${reviewName}`,
    jobClass: "review",
    targetLabel: target.label,
  };
}

async function handleReviewCommand(argv, config) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "cwd"],
    booleanOptions: ["json", "background", "wait"],
    aliasMap: { m: "model" },
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const focusText = positionals.join(" ").trim();
  const target = resolveReviewTarget(cwd, {
    base: options.base,
    scope: options.scope,
  });
  const metadata = buildReviewJobMetadata(config.reviewName, target);

  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary,
  });

  const execution = await runForegroundCommand(
    job,
    (progress) =>
      executeReviewRun({
        cwd,
        base: options.base,
        scope: options.scope,
        model: resolveModel(options.model),
        focusText,
        reviewName: config.reviewName,
        onProgress: progress,
      }),
    { json: options.json },
  );
  if (execution.exitStatus === 0) {
    saveLastReview(workspaceRoot, execution.rendered);
  }
}

async function handleReview(argv) {
  return handleReviewCommand(argv, { reviewName: "Review" });
}

// --- Status ---

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = Math.max(
    0,
    Number(options.timeoutMs) || DEFAULT_STATUS_WAIT_TIMEOUT_MS,
  );
  const pollIntervalMs = Math.max(
    100,
    Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS,
  );
  const deadline = Date.now() + timeoutMs;
  let snapshot = buildSingleJobSnapshot(cwd, reference);

  while (isActiveJobStatus(snapshot.job?.status) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJobStatus(snapshot.job?.status),
    timeoutMs,
  };
}

async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
    booleanOptions: ["json", "all", "wait"],
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";

  if (reference) {
    const snapshot = options.wait
      ? await waitForSingleJobSnapshot(cwd, reference, {
          timeoutMs: options["timeout-ms"],
          pollIntervalMs: options["poll-interval-ms"],
        })
      : buildSingleJobSnapshot(cwd, reference);
    outputCommandResult(
      snapshot,
      renderJobStatusReport(snapshot.job),
      options.json,
    );
    return;
  }

  if (options.wait) {
    throw new Error("`status --wait` requires a job id.");
  }

  const report = buildStatusSnapshot(cwd, { all: options.all });
  outputResult(
    options.json ? report : renderStatusReport(report),
    options.json,
  );
}

// --- Result ---

function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"],
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveResultJob(cwd, reference);
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const payload = { job, storedJob };
  outputCommandResult(
    payload,
    renderStoredJobResult(job, storedJob),
    options.json,
  );
}

// --- Cancel ---

async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"],
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveCancelableJob(cwd, reference);
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  const acpSessionId = existing.acpSessionId ?? job.acpSessionId ?? null;

  if (acpSessionId) {
    try {
      await interruptSession(acpSessionId, { cwd });
      appendLogLine(
        job.logFile,
        `Requested Antigravity session interrupt for ${acpSessionId}.`,
      );
    } catch {
      appendLogLine(job.logFile, "Antigravity session interrupt failed.");
    }
  }

  terminateProcessTree(job.pid ?? Number.NaN);
  appendLogLine(job.logFile, "Cancelled by user.");

  const completedAt = nowIso();
  const nextJob = {
    ...job,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    completedAt,
    errorMessage: "Cancelled by user.",
  };

  writeJobFile(workspaceRoot, job.id, {
    ...existing,
    ...nextJob,
    cancelledAt: completedAt,
  });
  upsertJob(workspaceRoot, {
    id: job.id,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    errorMessage: "Cancelled by user.",
    completedAt,
  });

  const payload = {
    jobId: job.id,
    status: "cancelled",
    title: job.title,
    sessionInterrupted: Boolean(acpSessionId),
  };

  outputCommandResult(payload, renderCancelReport(nextJob), options.json);
}

// --- Main ---

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help") {
    printUsage();
    return;
  }

  switch (subcommand) {
    case "setup":
      await handleSetup(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, { reviewName: "Adversarial Review" });
      break;
    case "task":
      await handleTask(argv);
      break;
    case "task-resume-candidate":
      handleTaskResumeCandidate(argv);
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "status":
      await handleStatus(argv);
      break;
    case "result":
      handleResult(argv);
      break;
    case "cancel":
      await handleCancel(argv);
      break;
    case "last-review":
      await handleLastReview(argv);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

main().then(
  () => {
    process.exit(process.exitCode ?? 0);
  },
  (error) => {
    if (error?.code === "RATE_LIMITED" || error?.code === "MODEL_UNAVAILABLE") {
      const lines = [
        `# Antigravity Error`,
        ``,
        `Model: ${error.model ?? "unknown"}`,
        `Status: ${error.code === "RATE_LIMITED" ? "rate limited" : "unavailable"}`,
        ``,
        error.message,
      ];
      if (error.suggestions?.length > 0) {
        lines.push(``, `Try instead:`);
        for (const s of error.suggestions) {
          lines.push(`- --model ${s}`);
        }
      }
      process.stderr.write(`${lines.join("\n")}\n`);
    } else if (error?.code === "ACP_PROCESS_EXIT") {
      const lines = [
        `# Antigravity Error`,
        ``,
        `The Antigravity ACP process exited unexpectedly (code ${error.exitCode ?? "unknown"}).`,
        ``,
        `This can happen when multiple Antigravity sessions are already running and the`,
        `CLI cannot initialize a new one. Cancel active jobs or wait for them to finish:`,
        ``,
        `  /agy:status   — see what is running`,
        `  /agy:cancel   — cancel a specific job`,
      ];
      process.stderr.write(`${lines.join("\n")}\n`);
    } else {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${message}\n`);
    }
    process.exit(1);
  },
);
