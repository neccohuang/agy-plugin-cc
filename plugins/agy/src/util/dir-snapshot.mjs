// @ts-check
// Bounded before/after comparison for directories that are not git repositories.
import fs from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set([".git", "node_modules"]);
/** Installed packages and caches: tools rewrite them all the time. */
const CACHE_DIRS = new Set(["node_modules", ".venv", "venv", "__pycache__", "Pods", "target", ".gradle", ".cache", ".next", ".nuxt", ".turbo", ".parcel-cache", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", "coverage"]);
const NOISE = /^(\.DS_Store|Thumbs\.db|.*\.sw[a-p]|.*~)$/;

/**
 * State of the files git ignores, which `git status` never mentions.
 * @param {string} root @param {string[]} entries ignored paths; folders end with "/"
 * @param {{ maxFiles?: number }} [opts]
 */
export function snapshotIgnored(root, entries, { maxFiles = 20000 } = {}) {
  /** @type {Map<string, string>} */
  const files = new Map();
  const skipped = new Set();
  const stack = entries.map((e) => e.replace(/\/$/, ""));
  let complete = true;
  while (stack.length) {
    const rel = /** @type {string} */ (stack.pop());
    const base = path.basename(rel);
    if (NOISE.test(base)) continue;
    try {
      const st = fs.lstatSync(path.join(root, rel));
      if (!st.isDirectory()) {
        if (files.size >= maxFiles) return { files, skipped, complete: false };
        files.set(rel, `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`);
      } else if (CACHE_DIRS.has(base)) skipped.add(rel);
      else if (base !== ".git") for (const n of fs.readdirSync(path.join(root, rel))) stack.push(`${rel}/${n}`);
    } catch (err) {
      if (/** @type {any} */ (err).code !== "ENOENT") complete = false;
    }
  }
  return { files, skipped, complete };
}

/**
 * @param {string} root
 * @param {{ maxFiles?: number }} [opts]
 * @returns {{ files: Map<string, string>, complete: boolean, skipped: string[] }}
 *   complete is false when the limit was hit or something was unreadable;
 *   a comparison based on it would not be trustworthy.
 */
export function snapshotDir(root, { maxFiles = 20000 } = {}) {
  /** @type {Map<string, string>} */
  const files = new Map();
  /** @type {string[]} */
  const skipped = [];
  const stack = [""];
  while (stack.length) {
    const rel = /** @type {string} */ (stack.pop());
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      return { files, complete: false, skipped };
    }
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) skipped.push(child);
        else stack.push(child);
        continue;
      }
      if (files.size >= maxFiles) return { files, complete: false, skipped };
      try {
        // Symlinks are compared as links, never followed. ctime cannot be set back by a program.
        const st = fs.lstatSync(path.join(root, child));
        files.set(child, `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`);
      } catch {
        return { files, complete: false, skipped };
      }
    }
  }
  return { files, complete: true, skipped };
}

/** @param {Map<string,string>} before @param {Map<string,string>} after */
export function changedFiles(before, after) {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((n) => before.get(n) !== after.get(n)).sort();
}
