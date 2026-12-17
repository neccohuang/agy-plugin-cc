// @ts-check
// Git worktree isolation for write jobs.
// Rules: never auto-merge, never push, never delete a worktree that has
// uncommitted changes, never run reset --hard / clean -fd.
import fs from "node:fs";
import path from "node:path";
import { isSecretPath } from "../util/secrets.mjs";
import { git, ignoredEntries, mainRepoRoot, headCommit, statusEntries, branchExists, isValidBranchName, conflictReport, currentBranch } from "./git.mjs";

const COMMIT_IDENTITY = ["-c", "user.name=Agy Plugin", "-c", "user.email=agy-plugin@localhost"];

function commitArgs(cwd) {
  // Use the user's identity when configured, otherwise a local placeholder.
  const name = git(cwd, ["config", "user.name"]).stdout.trim();
  const email = git(cwd, ["config", "user.email"]).stdout.trim();
  return name && email ? [] : COMMIT_IDENTITY;
}

export function defaultWorktreeRoot(mainRoot) {
  return path.join(path.dirname(mainRoot), `${path.basename(mainRoot)}-worktrees`);
}

/**
 * Create a dedicated worktree + branch for a job.
 * @param {{ cwd:string, jobId:string, uncommitted: "include"|"exclude"|undefined }} opts
 */
export function createJobWorktree({ cwd, jobId, uncommitted }) {
  const mainRoot = mainRepoRoot(cwd);
  if (!mainRoot) throw new Error("--worktree requires a git repository");
  const base = headCommit(cwd);
  if (!base) throw new Error("--worktree requires at least one commit (HEAD is unborn)");
  const dirty = statusEntries(cwd);
  if (dirty.length && !uncommitted) {
    const list = dirty.slice(0, 15).map((e) => `  ${e.code} ${e.path}`).join("\n");
    const err = new Error(
      `the current working tree has ${dirty.length} uncommitted change(s):\n${list}${dirty.length > 15 ? "\n  …" : ""}\n` +
      "Decide whether the new task should include them: re-run with --include-uncommitted (copy them into the worktree) or --exclude-uncommitted (start from HEAD only). Your working tree is never modified either way."
    );
    /** @type {any} */ (err).code = "DIRTY_WORKTREE";
    throw err;
  }
  const branch = `agy/${jobId}`;
  if (!isValidBranchName(cwd, branch)) throw new Error(`invalid branch name: ${branch}`);
  if (branchExists(cwd, branch)) throw new Error(`branch ${branch} already exists`);
  const root = defaultWorktreeRoot(mainRoot);
  fs.mkdirSync(root, { recursive: true, mode: 0o755 });
  const wtPath = path.join(fs.realpathSync.native(root), jobId);
  if (fs.existsSync(wtPath)) throw new Error(`worktree path already exists: ${wtPath}`);
  git(cwd, ["worktree", "add", "-b", branch, wtPath, base], { allowFail: false });

  let baseCommit = base;
  let includedUncommitted = 0;
  let skippedSecrets = /** @type {string[]} */ ([]);
  if (dirty.length && uncommitted === "include") {
    // Copy tracked modifications as a binary patch (staged + unstaged), then untracked files.
    // Credentials are left out: a commit would keep them in the history.
    skippedSecrets = [...new Set([...git(cwd, ["diff", "--name-only", "-z", "HEAD"]).stdout.split("\0"), ...dirty.map((e) => e.path)])].filter((f) => f && isSecretPath(f));
    const patch = git(cwd, ["diff", "--binary", "HEAD", "--", ".", ...skippedSecrets.map((f) => `:(exclude,literal)${f}`)]).stdout;
    if (patch) git(wtPath, ["apply", "--whitespace=nowarn", "-"], { input: patch, allowFail: false });
    const srcRoot = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
    for (const e of dirty.filter((x) => x.code === "??")) {
      if (isSecretPath(e.path)) continue; // never commit credentials
      const from = path.join(srcRoot, e.path);
      const st = fs.lstatSync(from);
      if (!st.isFile()) continue; // skip symlinks/special files
      const to = path.join(wtPath, e.path);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }
    git(wtPath, ["add", "-A"], { allowFail: false });
    if (statusEntries(wtPath).length) git(wtPath, [...commitArgs(wtPath), "commit", "--no-verify", "-q", "-m", `agy(${jobId}): snapshot of uncommitted changes used as task base`], { allowFail: false });
    baseCommit = headCommit(wtPath);
    includedUncommitted = dirty.length - skippedSecrets.length;
  }
  return { path: wtPath, branch, baseCommit, originalHead: base, mainRoot, includedUncommitted, skippedSecrets };
}

/** Every path a commit of this worktree would contain. @param {string} wtPath */
export function pendingPaths(wtPath) {
  return [...new Set(statusEntries(wtPath).flatMap((e) => (e.from ? [e.path, e.from] : [e.path])))];
}

/** Commit exactly the checked paths on the job's own branch (never on the user's branch). */
export function commitJobChanges({ wtPath, jobId, message, expectedBranch, paths }) {
  const branch = currentBranch(wtPath);
  if (!branch || branch !== expectedBranch) return { commit: null, reason: `refusing to commit: worktree is on ${branch ?? "detached HEAD"}, expected ${expectedBranch}` };
  if (["main", "master"].includes(branch)) return { commit: null, reason: "refusing to commit on main/master" };
  if (!paths.length) return { commit: null, reason: "no changes" };
  git(wtPath, ["--literal-pathspecs", "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: paths.join("\0"), allowFail: false });
  git(wtPath, [...commitArgs(wtPath), "commit", "--no-verify", "-q", "-m", `agy(${jobId}): ${message.split("\n")[0].slice(0, 72)}`], { allowFail: false });
  return { commit: headCommit(wtPath) };
}

/** Merge advice; never performs the merge. */
export function mergeAdvice({ mainRoot, branch, baseCommit }) {
  const target = currentBranch(mainRoot) ?? "HEAD";
  const rep = conflictReport(mainRoot, { base: baseCommit, branch, target });
  const lines = [];
  lines.push(`Review: git -C ${JSON.stringify(mainRoot)} diff ${target}...${branch}`);
  if (rep.mergeTree === "conflicts") lines.push(`⚠ merging into ${target} would conflict in: ${rep.conflicted.join(", ") || rep.overlap.join(", ")}`);
  else if (rep.overlap.length) lines.push(`⚠ ${target} also changed: ${rep.overlap.join(", ")} (merge-tree: ${rep.mergeTree})`);
  else lines.push(`No overlapping changes with ${target} (merge-tree: ${rep.mergeTree}).`);
  lines.push(`If approved: git -C ${JSON.stringify(mainRoot)} merge --no-ff ${branch}   (manual; the plugin never merges or pushes)`);
  return { target, ...rep, advice: lines };
}

/** Remove a job worktree only if it is clean. Branch is kept unless asked. */
export function removeJobWorktree({ mainRoot, wtPath, branch, deleteBranch = false, discardIgnored = false }) {
  if (!fs.existsSync(wtPath)) return { removed: false, reason: "worktree path does not exist" };
  const dirty = statusEntries(wtPath);
  if (dirty.length) return { removed: false, reason: `worktree has ${dirty.length} uncommitted change(s); not removed` };
  // git itself deletes ignored files (.env, local databases, ...) without asking.
  const ignored = ignoredEntries(wtPath);
  if (ignored.length && !discardIgnored) return { removed: false, reason: `worktree contains git-ignored files that would be deleted: ${ignored.slice(0, 10).join(", ")}${ignored.length > 10 ? ", …" : ""}. Save what you need, then add --discard-ignored` };
  const r = git(mainRoot, ["worktree", "remove", wtPath]); // no --force: git itself refuses dirty trees
  if (r.status !== 0) return { removed: false, reason: r.stderr.trim() };
  let branchDeleted = false;
  if (deleteBranch && branch) {
    // -d (not -D): only deletes if merged.
    branchDeleted = git(mainRoot, ["branch", "-d", branch]).status === 0;
  }
  return { removed: true, branchDeleted };
}
