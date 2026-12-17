// @ts-check
// Review material, collected with fixed git arguments (the agent runs no
// commands in read-only mode).
import { git, statusEntries, headOrEmptyTree } from "./git.mjs";
import { isSecretPath } from "../util/secrets.mjs";

const MAX_BYTES = 2_000_000;

/**
 * @param {string} root repository root
 * @param {{ base?: string }} [o]
 * @returns {{ empty: boolean, text: string, description: string, files: string[], omitted: string[], truncated: boolean }}
 */
export function collectReviewContext(root, { base } = {}) {
  const untracked = base ? [] : statusEntries(root).filter((e) => e.code === "??").map((e) => e.path);
  let range = headOrEmptyTree(root);
  let description = "uncommitted changes (staged, unstaged and untracked)";
  let text = "";
  if (base) {
    if (base.startsWith("-") || git(root, ["rev-parse", "--verify", "-q", `${base}^{commit}`]).status !== 0) throw new Error(`unknown base ref: ${base}`);
    if (git(root, ["merge-base", base, "HEAD"]).status !== 0) throw new Error(`${base} and HEAD have no common history`);
    range = `${base}...HEAD`;
    description = `branch changes ${range}`;
    text = git(root, ["log", "--oneline", "--no-decorate", "-n", "50", `${base}..HEAD`]).stdout + "\n";
  }
  const tracked = git(root, ["diff", "--name-only", "-z", range]).stdout.split("\0").filter(Boolean);
  const all = [...tracked, ...untracked];
  const omitted = all.filter(isSecretPath);
  const files = all.filter((f) => !isSecretPath(f));
  if (!files.length) return { empty: true, text: "", description, files, omitted, truncated: false };

  const skip = tracked.filter(isSecretPath).map((f) => `:(exclude,literal)${f}`);
  text += git(root, ["diff", "--no-color", range, "--", ".", ...skip]).stdout;
  let truncated = false;
  for (const f of untracked.filter((f) => !isSecretPath(f))) {
    if (text.length > MAX_BYTES) break;
    text += git(root, ["diff", "--no-color", "--no-index", "--", "/dev/null", f]).stdout;
  }
  if (text.length > MAX_BYTES) {
    truncated = true;
    text = `${text.slice(0, MAX_BYTES)}\n[diff cut here; read the remaining files directly]\n`;
  }
  return { empty: false, text, description, files, omitted, truncated };
}
