// @ts-check
// Session-only agy settings (passed with --settings, never saved). These are the
// real access controls; the prompt only explains them.
//
// Verified with agy 1.5.31 and 1.5.32:
//  - an explicit deny wins over an allow, and also binds subagents
//  - in headless mode anything that would ask aborts the whole turn (run.mjs recovers)
//  - the terminal sandbox blocks network and .git writes, and follows the
//    write_file / read_file rules for shell commands too
import fs from "node:fs";
import path from "node:path";
import { gitDirsOf, secretFiles, secretInHistory } from "../util/secrets.mjs";

/** Agent, CI and VCS configuration: code here runs later, outside any sandbox. */
export const PROTECTED = [".git", ".claude", ".claude-plugin", ".agents", ".agent", ".gemini", ".codex", ".cursor", ".vscode", ".husky", ".mcp.json", ".github/workflows", ".gitlab-ci.yml"];

/** Never useful for a delegated job; the sandbox blocks most of them anyway. */
const DENIED_COMMANDS = ["git push", "git commit", "git merge", "git rebase", "git reset", "git clean", "git checkout", "git stash", "sudo", "ssh", "gh", "agy", "claude", "codex", "gemini"];

/** @typedef {"read-only"|"write"|"research"} Mode */

/**
 * @param {{ mode: Mode, workDir: string, scope?: string[], inputDir?: string|null }} o
 *   scope: absolute paths; empty means the whole workspace
 * @returns {Promise<{ settings: object, warnings: string[] }>}
 */
export async function buildSettings({ mode, workDir, scope = [], inputDir = null }) {
  const deny = ["mcp(*)", "execute_url(*)", "read_url(*)"];
  const warnings = /** @type {string[]} */ ([]);
  const allow = inputDir ? [`read_file(${inputDir})`] : [];
  if (mode === "write") {
    for (const p of scope.length ? scope : [workDir]) allow.push(`write_file(${p})`);
    for (const p of PROTECTED) deny.push(`write_file(${path.join(workDir, p)})`);
    for (const c of DENIED_COMMANDS) deny.push(`command(${c})`);
  } else {
    deny.push("write_file(*)", "command(*)");
  }
  if (mode !== "research") {
    const secrets = secretFiles(workDir);
    for (const p of secrets.paths) deny.push(`read_file(${p})`, `write_file(${p})`);
    if (secrets.unchecked.length) warnings.push(`agy had no access to folders that could not be checked for credentials: ${secrets.unchecked.slice(0, 5).map((p) => path.relative(workDir, p)).join(", ")}`);
    // Read-only jobs run no commands, so they lose nothing without .git.
    const why = mode === "write" ? await secretInHistory(workDir) : "";
    const gitDirs = [...secrets.gitDirs, ...(why === null ? gitDirsOf(workDir).map((d) => path.join(d, "modules")) : gitDirsOf(workDir))];
    for (const d of new Set(gitDirs)) deny.push(`read_file(${d})`, `write_file(${d})`);
    if (why) warnings.push(`git commands such as log and diff were blocked for agy, because ${why}`);
    // Only its path is in the environment, but a command could open it.
    const adc = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    if (adc) {
      const files = new Set([path.resolve(workDir, adc)]); // agy and its commands run there
      for (const f of [...files]) {
        try {
          files.add(fs.realpathSync.native(f));
        } catch {}
      }
      for (const f of files) deny.push(`read_file(${f})`, `write_file(${f})`);
    }
  }
  const settings = {
    agentMode: "", // not "auto": no model decides about permissions
    toolPermission: mode === "write" ? "proceed-in-sandbox" : "request-review",
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    artifactReviewPolicy: "always-proceed",
    permissions: { allow, deny: [...new Set(deny)] },
  };
  // Linux limits a single argument to 128 KB.
  if (Buffer.byteLength(JSON.stringify(settings)) > 120_000) throw new Error("this project needs more access rules than agy can take, so no job was started");
  return { settings, warnings };
}

/**
 * Second line of defence, checked on the real changes after the run.
 * @param {string[]} files relative to root @param {string} root @param {string[]} scope absolute
 */
export function violations(files, root, scope) {
  return files.filter((f) => {
    const low = f.toLowerCase();
    if (PROTECTED.some((p) => low === p.toLowerCase() || low.startsWith(`${p.toLowerCase()}/`))) return true;
    if (!scope.length) return false;
    const abs = path.join(root, f);
    return !scope.some((s) => abs === s || abs.startsWith(s + path.sep));
  });
}
