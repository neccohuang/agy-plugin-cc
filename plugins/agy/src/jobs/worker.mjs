// @ts-check
// Detached worker: waits for a slot, runs agy, collects facts and closes the job.
import path from "node:path";
import { loadConfig } from "../util/config.mjs";
import { changedFiles, snapshotDir, snapshotIgnored } from "../util/dir-snapshot.mjs";
import { isSecretPath } from "../util/secrets.mjs";
import { agyEnv, findAgy, writeJobEnv } from "../agy/cli.mjs";
import { parseQuestion, REVIEW_SCHEMA } from "../agy/prompts.mjs";
import { runAgy } from "../agy/run.mjs";
import { buildSettings, violations } from "../agy/settings.mjs";
import { changedBetween, diffAgainst, git, headCommit, headOrEmptyTree, ignoredFiles, repoRoot, snapshot, statusEntries } from "../git/git.mjs";
import { commitJobChanges, mergeAdvice, pendingPaths } from "../git/worktree.mjs";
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
  /** @type {() => ReturnType<typeof snapshotIgnored>} */
  const ignoredNow = () => snapshotIgnored(workDir, ignoredFiles(workDir));
  /** @type {ReturnType<typeof snapshotIgnored>|null} */
  let ignoredBefore = null;
  try {
    const config = loadConfig();
    const rules = await buildSettings({ mode: job.permission_mode, workDir, scope, inputDir: job.input_dir });
    const extra = { AGY_PLUGIN_JOB_ID: jobId };
    const env = write ? writeJobEnv(extra, { allowKey: config.allowKeyInWriteJobs }) : { env: agyEnv(extra), warnings: [] };
    warnings.push(...rules.warnings, ...env.warnings);
    if (write) {
      if (isGit) ignoredBefore = ignoredNow();
      if (scope.length && ignoredBefore && !ignoredBefore.complete) throw new Error("git ignores too many files here to check that --scope was respected, so the job was not started. Use --worktree, or leave out --scope");
      const before = isGit ? snapshot(workDir) : snapshotDir(workDir);
      if (scope.length && "complete" in before && !before.complete) throw new Error("this folder has too many files to check that --scope was respected, so the job was not started. Leave out --scope, or use git and --worktree");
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
      settings: rules.settings,
      env: env.env,
      jobId,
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
  /** @type {{ changed: string[], skipped: string[], complete: boolean }|null} */
  let ignored = null;
  const { stopped = [], surviving = [], checked = true } = outcome?.leftovers ?? {};
  const uncertain = [...(outcome?.leftovers.uncertain ?? []), ...surviving]; // all of them block the next write job here
  if (write && surviving.length) error ??= `processes started by agy could not be stopped and may still change files: ${surviving.map((p) => p.pid).join(", ")}`;
  if (write && !checked) error ??= "it could not be checked whether agy left processes running that may still change files";
  if (stopped.length) warnings.push(`stopped ${stopped.length} process(es) that agy had left running: ${stopped.slice(0, 5).map((p) => p.command.slice(0, 80)).join("; ")}`);
  if (uncertain.length) warnings.push(`these processes may have been left by agy and are still running; check them yourself: ${uncertain.slice(0, 5).map((p) => `${p.pid} (${p.command.slice(0, 80)})`).join("; ")}`);
  let merge = null;
  if (write) {
    try {
      files = changes();
      if (files === null) {
        warnings.push("the folder is too large to compare, so changed files are unknown");
        if (scope.length) error ??= "changed files are unknown, so it could not be checked whether --scope was respected";
      }
      else if (isGit && files.length) {
        const base = job.worktree ? job.base_commit : headOrEmptyTree(workDir);
        writeJobFile(jobId, "diff.patch", job.worktree ? diffAgainst(workDir, base) : diffOf(workDir, base, files));
      }
      if (ignoredBefore) {
        const after = ignoredNow();
        ignored = { changed: changedFiles(ignoredBefore.files, after.files), skipped: [...new Set([...ignoredBefore.skipped, ...after.skipped])].sort(), complete: ignoredBefore.complete && after.complete };
        if (!ignored.complete) {
          if (scope.length) error ??= "not all files that git ignores could be compared, so it is unknown whether --scope was respected";
          else warnings.push("not all files that git ignores could be compared, so changes to them may be missing here");
        }
        // A file that only became ignored or tracked is in the other list already.
        ignored.changed = ignored.changed.filter((f) => !files?.includes(f));
        // Claude Code itself writes here while a job runs.
        const own = ignored.changed.filter((f) => f.startsWith(".claude/"));
        if (own.length) warnings.push(`changed during the job, probably by Claude Code itself: ${own.slice(0, 5).join(", ")}`);
      }
      const bad = violations([...(files ?? []), ...(ignored?.changed.filter((f) => !f.startsWith(".claude/")) ?? [])], workDir, scope);
      if (bad.length) error = `files outside the allowed area were changed: ${bad.join(", ")}`;
    } catch (err) {
      files = null;
      if (scope.length) error ??= "the changes could not be compared, so it is unknown whether --scope was respected";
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
      // Everything a commit would contain, also from before this job was resumed.
      const pending = pendingPaths(workDir);
      const blocked = [...new Set([...violations(pending, workDir, scope), ...pending.filter(isSecretPath)])];
      if (status === "completed" && files !== null && pending.length) {
        if (uncertain.length) warnings.push(`nothing was committed, because processes that may belong to this job are still running and could change files. Check them, then commit in ${workDir} yourself`);
        else if (blocked.length) warnings.push(`nothing was committed, because the worktree contains changes that are not allowed in a commit (outside the scope, protected or possible credentials): ${blocked.slice(0, 10).join(", ")}. Check them in ${workDir}`);
        else {
          const c = commitJobChanges({ wtPath: workDir, jobId, message: job.task, expectedBranch: job.branch, paths: pending });
          commit = c.commit;
          if (!commit) warnings.push(`not committed: ${c.reason}`);
        }
      } else if (files?.length) warnings.push("the changes are left uncommitted in the worktree");
      if (commit) merge = mergeAdvice({ mainRoot: job.project_root, branch: job.branch, baseCommit: job.base_commit }).advice;
    } catch (err) {
      warnings.push(`worktree follow-up failed: ${/** @type {Error} */ (err).message}`);
    }
  }
  return finish(jobId, { status, error, outcome, files, ignored, uncertain, question, commit, merge, warnings, head: isGit ? headCommit(workDir) : null });
}

/** @param {string} root @param {string} base @param {string[]} files */
function diffOf(root, base, files) {
  const wanted = new Set(files);
  let patch = git(root, ["diff", "--no-color", base, "--", ...files.map((f) => `:(literal)${f}`)]).stdout;
  for (const e of statusEntries(root)) if (e.code === "??" && wanted.has(e.path)) patch += git(root, ["diff", "--no-color", "--no-index", "--", "/dev/null", e.path]).stdout;
  return patch;
}

/** @param {string} jobId @param {any} r */
async function finish(jobId, { status, error = null, outcome = null, files = [], ignored = null, uncertain = [], question = null, commit = null, merge = null, warnings = [], head = null }) {
  writeJobFile(jobId, "result.json", {
    status,
    error,
    text: outcome?.text ?? "",
    review: outcome?.structured ?? null,
    question,
    files_changed: files,
    ignored_files: ignored,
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
  await updateJob(jobId, (/** @type {any} */ j) => ({ status, error, finished_at: nowIso(), ...(outcome?.leftovers.checked === false ? { cleanup_unchecked: true } : {}), ...(uncertain.length ? { unattributed_processes: uncertain.map((/** @type {any} */ p) => ({ pid: p.pid, started: p.started })) } : {}), exit_code: outcome?.exitCode ?? null, conversation_id: outcome?.conversationId ?? j.conversation_id }));
  try {
    pruneHistory();
  } catch {}
}
