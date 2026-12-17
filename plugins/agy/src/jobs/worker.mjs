// @ts-check
// Detached worker: waits for a slot, runs agy, collects facts and closes the job.
import path from "node:path";
import { loadConfig } from "../util/config.mjs";
import { changedFiles, snapshotDir } from "../util/dir-snapshot.mjs";
import { agyEnv, findAgy } from "../agy/cli.mjs";
import { parseQuestion, REVIEW_SCHEMA } from "../agy/prompts.mjs";
import { runAgy } from "../agy/run.mjs";
import { buildSettings, violations } from "../agy/settings.mjs";
import { changedBetween, diffAgainst, git, headCommit, headOrEmptyTree, repoRoot, snapshot, statusEntries } from "../git/git.mjs";
import { commitJobChanges, mergeAdvice } from "../git/worktree.mjs";
import { REVIEW_KINDS } from "./launcher.mjs";
import { processIdentity } from "./process.mjs";
import { appendEvent, nowIso, pruneHistory, readJob, readJobFile, TERMINAL, tryAcquireSlot, updateJob, writeJobFile } from "./store.mjs";

/** @param {string} jobId */
export async function runWorker(jobId) {
  const me = processIdentity(process.pid);
  await updateJob(jobId, { worker: me ? { pid: process.pid, started: me.started, marker: jobId } : null });
  const ac = new AbortController();
  process.on("SIGTERM", () => ac.abort());
  process.on("SIGINT", () => ac.abort());
  process.on("SIGHUP", () => {});

  while (!(await tryAcquireSlot(jobId, loadConfig().maxConcurrentJobs))) {
    if (ac.signal.aborted) return finish(jobId, { status: "cancelled", error: "cancelled while queued" });
    if (TERMINAL.has(readJob(jobId).status)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }

  const job = readJob(jobId);
  const review = REVIEW_KINDS.has(job.kind);
  const write = job.permission_mode === "write";
  const workDir = job.working_directory;
  const scope = (job.scope ?? []).map((/** @type {string} */ s) => path.join(workDir, s));
  const warnings = [...(job.warnings ?? [])];
  const isGit = !!repoRoot(workDir);
  /** @type {import("../agy/run.mjs").Outcome|null} */
  let outcome = null;
  /** @type {string|null} */
  let error = null;
  /** @type {(() => string[]|null)} */
  let changes = () => [];
  try {
    if (write) {
      const before = isGit ? snapshot(workDir) : snapshotDir(workDir);
      changes = () => {
        if (isGit) return changedBetween(workDir, /** @type {any} */ (before), snapshot(workDir));
        const after = snapshotDir(workDir);
        const b = /** @type {ReturnType<typeof snapshotDir>} */ (before);
        return b.complete && after.complete ? changedFiles(b.files, after.files) : null;
      };
    }
    const binary = findAgy();
    if (!binary) throw new Error("the agy command was not found");
    outcome = await runAgy({
      binary,
      cwd: workDir,
      prompt: readJobFile(jobId, "prompt.md") ?? job.task,
      settings: buildSettings({ mode: job.permission_mode, workDir, scope, inputDir: job.input_dir }),
      env: agyEnv({ AGY_PLUGIN_JOB_ID: jobId }),
      model: job.model,
      effort: job.effort,
      schema: review ? REVIEW_SCHEMA : null,
      conversationId: job.conversation_id,
      timeoutMs: job.timeout_seconds * 1000,
      signal: ac.signal,
      onEvent: (e) => appendEvent(jobId, e),
    });
    error = outcome.error;
    if (review && !error && !Array.isArray(outcome.structured?.findings)) error = "agy did not return a structured review";
  } catch (err) {
    error = /** @type {Error} */ (err).message;
  }

  // ---- facts, independent of what the model says ----------------------------
  /** @type {string[]|null} */
  let files = [];
  let commit = null;
  let merge = null;
  if (write) {
    try {
      files = changes();
      if (files === null) warnings.push("the folder is too large to compare, so changed files are unknown");
      else if (isGit && files.length) {
        const base = job.worktree ? job.base_commit : headOrEmptyTree(workDir);
        writeJobFile(jobId, "diff.patch", job.worktree ? diffAgainst(workDir, base) : diffOf(workDir, base, files));
      }
      const bad = violations(files ?? [], workDir, scope);
      if (bad.length) error = `files outside the allowed area were changed: ${bad.join(", ")}`;
    } catch (err) {
      files = null;
      warnings.push(`changed files could not be determined: ${/** @type {Error} */ (err).message}`);
    }
  }
  const question = !error && !review ? parseQuestion(outcome?.text ?? "") : null;
  let status = "completed";
  if (outcome?.terminated === "cancelled" || ac.signal.aborted) status = "cancelled";
  else if (outcome?.terminated === "timeout") status = "timed_out";
  else if (error) status = "failed";
  else if (question) status = "needs_input";

  if (job.worktree && write) {
    try {
      if (status === "completed" && files?.length) {
        const c = commitJobChanges({ wtPath: workDir, jobId, message: job.task, expectedBranch: job.branch });
        commit = c.commit;
        if (!commit) warnings.push(`not committed: ${c.reason}`);
      } else if (files?.length) warnings.push("the changes are left uncommitted in the worktree");
      if (commit) merge = mergeAdvice({ mainRoot: job.project_root, branch: job.branch, baseCommit: job.base_commit }).advice;
    } catch (err) {
      warnings.push(`worktree follow-up failed: ${/** @type {Error} */ (err).message}`);
    }
  }
  return finish(jobId, { status, error, outcome, files, question, commit, merge, warnings, head: isGit ? headCommit(workDir) : null });
}

/** @param {string} root @param {string} base @param {string[]} files */
function diffOf(root, base, files) {
  const wanted = new Set(files);
  let patch = git(root, ["diff", "--no-color", base, "--", ...files.map((f) => `:(literal)${f}`)]).stdout;
  for (const e of statusEntries(root)) if (e.code === "??" && wanted.has(e.path)) patch += git(root, ["diff", "--no-color", "--no-index", "--", "/dev/null", e.path]).stdout;
  return patch;
}

/** @param {string} jobId @param {any} r */
async function finish(jobId, { status, error = null, outcome = null, files = [], question = null, commit = null, merge = null, warnings = [], head = null }) {
  writeJobFile(jobId, "result.json", {
    status,
    error,
    text: outcome?.text ?? "",
    review: outcome?.structured ?? null,
    question,
    files_changed: files,
    commands: outcome?.commands ?? [],
    searches: outcome?.searches ?? [],
    refused: outcome?.refused ?? [],
    recoveries: outcome?.recoveries ?? 0,
    usage: outcome?.usage ?? null,
    commit,
    merge,
    warnings,
    head,
  });
  appendEvent(jobId, { type: "finished", status, error });
  await updateJob(jobId, (/** @type {any} */ j) => ({ status, error, finished_at: nowIso(), exit_code: outcome?.exitCode ?? null, conversation_id: outcome?.conversationId ?? j.conversation_id }));
  try {
    pruneHistory();
  } catch {}
}
