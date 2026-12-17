// @ts-check
// Session-only agy settings (passed with --settings, never saved). These are the
// real access controls; the prompt only explains them.
//
// Verified with agy 1.5.31 and 1.5.32:
//  - an explicit deny wins over an allow, and also binds subagents
//  - in headless mode anything that would ask aborts the whole turn (run.mjs recovers)
//  - the terminal sandbox blocks network and .git writes, and follows the
//    write_file / read_file rules for shell commands too
import path from "node:path";
import { secretFiles } from "../util/secrets.mjs";

/** Agent, CI and VCS configuration: code here runs later, outside any sandbox. */
export const PROTECTED = [".git", ".claude", ".claude-plugin", ".agents", ".agent", ".gemini", ".codex", ".cursor", ".vscode", ".husky", ".mcp.json", ".github/workflows", ".gitlab-ci.yml"];

/** Never useful for a delegated job; the sandbox blocks most of them anyway. */
const DENIED_COMMANDS = ["git push", "git commit", "git merge", "git rebase", "git reset", "git clean", "git checkout", "git stash", "sudo", "ssh", "gh", "agy", "claude", "codex", "gemini"];

/** @typedef {"read-only"|"write"|"research"} Mode */

/**
 * @param {{ mode: Mode, workDir: string, scope?: string[], inputDir?: string|null }} o
 *   scope: absolute paths; empty means the whole workspace
 */
export function buildSettings({ mode, workDir, scope = [], inputDir = null }) {
  const deny = ["mcp(*)", "execute_url(*)", "read_url(*)"];
  const allow = inputDir ? [`read_file(${inputDir})`] : [];
  if (mode === "write") {
    for (const p of scope.length ? scope : [workDir]) allow.push(`write_file(${p})`);
    for (const p of PROTECTED) deny.push(`write_file(${path.join(workDir, p)})`);
    for (const c of DENIED_COMMANDS) deny.push(`command(${c})`);
  } else {
    deny.push("write_file(*)", "command(*)");
  }
  if (mode !== "research") {
    for (const p of secretFiles(workDir).paths) deny.push(`read_file(${p})`, `write_file(${p})`);
  }
  return {
    agentMode: "", // not "auto": no model decides about permissions
    toolPermission: mode === "write" ? "proceed-in-sandbox" : "request-review",
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    artifactReviewPolicy: "always-proceed",
    permissions: { allow, deny },
  };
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
