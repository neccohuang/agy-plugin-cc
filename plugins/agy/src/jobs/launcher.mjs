// @ts-check
// Turns a request into a stored job and starts a detached worker for it.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EFFORTS, chooseModel, isValidModel, loadConfig } from "../util/config.mjs";
import { ensurePrivateDir } from "../util/fs.mjs";
import { findAgy } from "../agy/cli.mjs";
import { buildPrompt, INLINE_LIMIT, MESSAGE_LIMIT } from "../agy/prompts.mjs";
import { currentBranch, headCommit, mainRepoRoot, projectId, repoRoot } from "../git/git.mjs";
import { collectReviewContext } from "../git/review-context.mjs";
import { createJobWorktree } from "../git/worktree.mjs";
import { redact } from "../util/redact.mjs";
import { leftoversOf } from "./leftovers.mjs";
import { mayBeAlive } from "./process.mjs";
import { updateJob, ACTIVE, createJob, jobDir, listJobs, newJobId, reconcile, resolveJobRef, withStoreLock, writeJobFile } from "./store.mjs";

export class UserError extends Error {}

export const REVIEW_KINDS = new Set(["review", "adversarial-review"]);
export const KINDS = new Set(["task", "rescue", "review", "adversarial-review", "research"]);

/** The project a directory belongs to; linked worktrees count as their main repository. */
export function currentProject(cwd = process.cwd()) {
  const real = fs.realpathSync.native(cwd);
  const root = repoRoot(real) ?? real;
  return { cwd: real, root, id: projectId(mainRepoRoot(real) ?? root) };
}

/**
 * Scopes are plain files or folders: agy and its sandbox enforce them as paths.
 * @param {string[]} scope @param {string} cwd @param {string} root
 * @returns {string[]} relative to root
 */
export function resolveScope(scope, cwd, root) {
  return scope.map((s) => {
    const plain = s.replace(/\/\*{1,2}$/, "").replace(/\/+$/, "");
    if (!plain || /[*?[\]{}()]/.test(plain)) throw new UserError(`--scope takes a file or folder, not a pattern: ${s}`);
    const rel = path.relative(root, path.resolve(cwd, plain));
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new UserError(`--scope must be inside the project and narrower than all of it: ${s}`);
    // A symlink could point the permission somewhere else.
    let probe = root;
    for (const part of rel.split(path.sep)) {
      probe = path.join(probe, part);
      if (fs.lstatSync(probe, { throwIfNoEntry: false })?.isSymbolicLink()) throw new UserError(`--scope must not go through a symbolic link: ${s}`);
    }
    return rel;
  });
}

/**
 * @param {{
 *  kind: string, task?: string, cwd?: string, write?: boolean, readOnly?: boolean,
 *  model?: string, effort?: string, timeoutSeconds?: number, scope?: string[], base?: string,
 *  worktree?: boolean, uncommitted?: "include"|"exclude", resume?: string|true,
 *  context?: string, sessionId?: string|null, warnings?: string[],
 * }} req
 */
export async function prepareJob(req) {
  if (process.env.AGY_PLUGIN_DEPTH) throw new UserError("recursive delegation refused: this already runs inside an agy job");
  if (req.write && req.readOnly) throw new UserError("--write and --read-only exclude each other");
  if (req.model && !isValidModel(req.model)) throw new UserError(`invalid model name: ${req.model}`);
  if (req.effort && !EFFORTS.includes(req.effort)) throw new UserError(`--effort must be one of ${EFFORTS.join(", ")}`);
  if (req.timeoutSeconds !== undefined && !(req.timeoutSeconds >= 30 && req.timeoutSeconds <= 86400)) throw new UserError("--timeout is in seconds (30-86400)");
  if (!findAgy()) throw new UserError("the agy command was not found. Install the Antigravity CLI, then run /agy:setup");
  await reconcile();

  const config = loadConfig();
  const clash = chooseModel(req, config).error;
  if (clash) throw new UserError(clash);
  const project = currentProject(req.cwd);
  const warnings = [...(req.warnings ?? [])];
  const jobId = newJobId();
  const task = (req.task ?? "").trim();

  const prev = req.resume
    ? resolveJobRef(req.resume === true ? "latest" : req.resume, { projectId: project.id, predicate: (j) => !!j.conversation_id && !ACTIVE.has(j.status) })
    : null;
  if (prev && !fs.existsSync(prev.working_directory)) throw new UserError(`the folder of ${prev.job_id} no longer exists: ${prev.working_directory}`);

  const kind = prev ? (prev.kind === "research" ? "research" : "task") : req.kind;
  if (!KINDS.has(kind)) throw new UserError(`unknown kind of job: ${kind}`);
  const review = REVIEW_KINDS.has(kind);
  if (!task && !review) throw new UserError("describe what agy should do");
  if (req.base && !review) throw new UserError("--base only applies to reviews");
  if (prev && (req.worktree || req.scope?.length)) throw new UserError("a continued job keeps its folder and scope; --worktree and --scope do not apply");

  /** @type {"read-only"|"write"|"research"} */
  let mode = "read-only";
  if (kind === "research") mode = "research";
  else if (req.write || (prev?.permission_mode === "write" && !req.readOnly)) mode = "write";
  if (req.write && (review || kind === "research")) throw new UserError(`${kind} jobs never change files; --write does not apply`);
  if ((req.worktree || req.scope?.length) && mode !== "write") throw new UserError("--worktree and --scope need --write");
  if (prev && mode === "write" && !req.write) warnings.push(`keeps the write access given to ${prev.job_id}`);

  const scope = prev ? (prev.scope ?? []) : resolveScope(req.scope ?? [], project.cwd, project.root);

  // ---- material that does not fit into the message --------------------------
  let context = req.context ?? null;
  let reviewFiles = /** @type {string[]} */ ([]);
  let describe = "";
  if (review) {
    if (!repoRoot(project.root)) throw new UserError("reviews need a git repository");
    let ctx;
    try {
      ctx = collectReviewContext(project.root, { base: req.base });
    } catch (err) {
      throw new UserError(/** @type {Error} */ (err).message);
    }
    if (ctx.omitted.length) warnings.push(`not sent to agy because they may hold credentials: ${ctx.omitted.slice(0, 10).join(", ")}`);
    if (ctx.empty) throw new UserError(`nothing to review: there are no ${ctx.description}${req.base ? "" : ". Use --base <ref> to review a branch"}`);
    if (ctx.truncated) warnings.push("the diff is larger than 2 MB and was cut; split the review for full coverage");
    reviewFiles = ctx.files;
    describe = ctx.description;
    context = ctx.text;
  }
  if (Buffer.byteLength(task) > MESSAGE_LIMIT - INLINE_LIMIT) throw new UserError("the description is too long; put the material in a file of the project and refer to it");

  // ---- working directory ----------------------------------------------------
  let workDir = project.root;
  /** @type {ReturnType<typeof createJobWorktree>|null} */
  let wt = null;
  if (prev) workDir = prev.working_directory;
  else if (kind === "research") workDir = fs.realpathSync.native(ensurePrivateDir(path.join(jobDir(jobId), "work")));
  else if (req.worktree) {
    try {
      wt = createJobWorktree({ cwd: project.root, jobId, uncommitted: req.uncommitted });
    } catch (err) {
      throw new UserError(/** @type {Error} */ (err).message);
    }
    workDir = wt.path;
    if (wt.skippedSecrets.length) warnings.push(`not copied to the worktree because they may hold credentials: ${wt.skippedSecrets.slice(0, 10).join(", ")}`);
  }
  if (mode === "write" && !repoRoot(workDir)) warnings.push("not a git repository: there is no diff and no undo. Run git init and commit first");

  let inputDir = prev?.input_dir ?? null; // follow-ups may look at the material again
  if (context) {
    context = redact(context);
    const list = reviewFiles.length ? `Changed files (${reviewFiles.length}):\n${reviewFiles.slice(0, 300).map((f) => `- ${f}`).join("\n")}\n` : "";
    if (Buffer.byteLength(context) <= INLINE_LIMIT) context = `<material>\n${describe ? `${describe}\n` : ""}${list}\n${context}\n</material>`;
    else {
      inputDir = fs.realpathSync.native(ensurePrivateDir(path.join(jobDir(jobId), "input")));
      const file = path.join(inputDir, review ? "changes.diff" : "material.md");
      fs.writeFileSync(file, /** @type {string} */ (context), { mode: 0o600 });
      context = `<material>\n${describe ? `${describe}\n` : ""}${list}\nThe full material has ${context.split("\n").length} lines and is in this file: ${file}\nRead all of it, in parts if needed, before you answer.\n</material>`;
    }
  }

  const subdir = !prev && kind !== "research" ? path.relative(project.root, project.cwd) : "";
  const prompt = prev
    ? `${task}\n\n(Follow-up to your earlier work. ${mode === "write" ? "You may edit files and run sandboxed commands." : "You have read-only access."} The same rules apply, including NEEDS_INPUT.)`
    : buildPrompt({ kind, mode, task, workDir, subdir, scope, language: config.language, context });

  if (mode === "write") {
    for (const j of listJobs()) {
      if (!j.cleanup_unchecked || j.working_directory !== workDir || ACTIVE.has(j.status)) continue;
      const left = leftoversOf(j);
      if (!left) throw new UserError(`it still cannot be checked whether ${j.job_id} left processes running that could write in ${workDir}, because ps failed. Try again later, or use --worktree`);
      // Remembered, because it may leave the folder, which is all that gives it away.
      if (left.length) await updateJob(j.job_id, (/** @type {any} */ o) => ({ unattributed_processes: [...(o.unattributed_processes ?? []), ...left.map(({ pid, started }) => ({ pid, started }))] }));
      if (left.length) throw new UserError(`process ${left.map((p) => p.pid).join(", ")} may be left over from ${j.job_id} and could still write in ${workDir}. Check and stop it, or use --worktree`);
      await updateJob(j.job_id, () => ({ cleanup_unchecked: false }));
    }
  }
  const job = await withStoreLock(() => {
    if (mode === "write") {
      for (const j of listJobs()) {
        if (j.permission_mode !== "write" || j.working_directory !== workDir) continue;
        if (ACTIVE.has(j.status)) throw new UserError(`job ${j.job_id} is already writing in ${workDir}. Wait for it, cancel it, or use --worktree`);
        if (j.cleanup_unchecked) throw new UserError(`job ${j.job_id} ended just now and has to be checked for processes it left. Try again`);
        const alive = (j.unattributed_processes ?? []).filter(mayBeAlive);
        if (alive.length) throw new UserError(`process ${alive.map((/** @type {any} */ p) => p.pid).join(", ")} may be left over from ${j.job_id} and could still write in ${workDir}. Check and stop it, or use --worktree`);
      }
    }
    // A resumed job keeps its model and effort as a pair.
    const choice = chooseModel(req, prev?.model || prev?.effort ? { model: prev.model ?? null, effort: prev.effort ?? null } : config);
    return createJob({
      job_id: jobId,
      kind,
      permission_mode: mode,
      project_id: project.id,
      project_root: wt?.mainRoot ?? prev?.project_root ?? project.root,
      working_directory: workDir,
      worktree: wt?.path ?? prev?.worktree ?? null,
      branch: wt?.branch ?? (prev ? prev.branch : currentBranch(workDir)),
      base_commit: wt?.baseCommit ?? (prev ? prev.base_commit : headCommit(workDir)),
      scope,
      input_dir: inputDir,
      review_files: reviewFiles.slice(0, 2000),
      review_target: describe || null,
      task: task.slice(0, 4000),
      model: choice.model,
      effort: choice.effort,
      timeout_seconds: req.timeoutSeconds ?? config.timeoutSeconds,
      parent_session_id: req.sessionId ?? null,
      conversation_id: prev?.conversation_id ?? null,
      resume_of: prev?.job_id ?? null,
      warnings,
    });
  });
  writeJobFile(jobId, "prompt.md", prompt);
  return job;
}

const COMPANION = fileURLToPath(new URL("../../scripts/agy-companion.mjs", import.meta.url));

/** Detached, so it survives the Claude Code turn and session. @param {string} jobId */
export function spawnWorker(jobId) {
  const log = fs.openSync(path.join(jobDir(jobId), "worker.log"), "a", 0o600);
  const env = { ...process.env };
  // The worker and agy run in other folders, where a relative path would mean another file.
  if (env.GOOGLE_APPLICATION_CREDENTIALS) env.GOOGLE_APPLICATION_CREDENTIALS = path.resolve(env.GOOGLE_APPLICATION_CREDENTIALS);
  const child = spawn(process.execPath, [COMPANION, "_worker", jobId], { detached: true, stdio: ["ignore", log, log], cwd: "/", env });
  child.unref();
  fs.closeSync(log);
}
