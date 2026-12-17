// @ts-check
// Files that commonly hold credentials, recognised by name. They are never sent
// to agy as review material, and agy is denied access to them, also through git.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { git, repoRoot } from "../git/git.mjs";

const SAFE = /\.(example|sample|template|dist)$/i;
const SECRET = /^(\.env(\..+)?|.+\.(pem|key|p12|pfx|jks|keystore)|id_(rsa|dsa|ecdsa|ed25519)|credentials\.json|secrets\.(json|ya?ml)|service-account.*\.json|\.npmrc|\.netrc|\.pypirc)$/i;
const ALWAYS = [".env", ".env.local", ".env.production", ".env.development"];
/** Installed packages. Their certificates and test keys are public, so only these names count there. */
const PACKAGE_DIRS = new Set(["node_modules", ".venv", "venv", "site-packages", "Pods"]);
const SECRET_IN_PACKAGES = /^(\.env(\..+)?|\.npmrc|\.netrc|\.pypirc)$/i;
const MAX_RULES = 300;

/** @param {string} file */
export function isSecretPath(file) {
  const base = path.basename(file);
  return SECRET.test(base) && !SAFE.test(base);
}

/**
 * Everything below workDir that must not be read, as files or whole folders.
 * Folders that could not be listed, or not in time, are denied. Throws when no reliable
 * answer is possible, because an incomplete list would look like protection.
 * @param {string} workDir
 * @param {{ budgetMs?: number, maxRules?: number }} [o]
 * @returns {{ paths: string[], gitDirs: string[], unchecked: string[] }}
 *   gitDirs: metadata of nested repositories and submodules
 */
export function secretFiles(workDir, { budgetMs = 15000, maxRules = MAX_RULES } = {}) {
  const end = Date.now() + budgetMs;
  const paths = new Set(ALWAYS.map((n) => path.join(workDir, n)));
  const gitDirs = new Set();
  const packages = /** @type {string[]} */ ([]);
  const unreadable = /** @type {string[]} */ ([]);

  /** @param {string[]} stack @param {boolean} inPackage @returns {string[]} folders left when time ran out */
  const walk = (stack, inPackage) => {
    while (stack.length) {
      if (Date.now() > end) return stack;
      const dir = /** @type {string} */ (stack.pop());
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (err) {
        if (/** @type {any} */ (err).code === "ENOENT") continue; // removed just now
        if (dir === workDir) return [dir];
        unreadable.push(dir); // its files can still be opened by name
        continue;
      }
      for (const e of entries) {
        const abs = path.join(dir, e.name);
        if (e.name === ".git") {
          if (dir !== workDir) for (const d of gitDirsOf(dir)) gitDirs.add(d);
          continue;
        }
        if (e.isDirectory()) {
          if (!inPackage && PACKAGE_DIRS.has(e.name)) packages.push(abs);
          else stack.push(abs);
        } else if (inPackage ? SECRET_IN_PACKAGES.test(e.name) && !SAFE.test(e.name) : isSecretPath(e.name)) {
          paths.add(abs);
          if (e.isSymbolicLink()) {
            try {
              paths.add(fs.realpathSync.native(abs));
            } catch {}
          }
        }
      }
    }
    return [];
  };

  const unchecked = walk([workDir], false);
  if (unchecked.includes(workDir)) throw new Error("the project could not be searched for credential files, so no job was started");
  for (const p of packages) if (walk([p], true).length) unchecked.push(p);
  unchecked.push(...unreadable);

  let rules = [...paths];
  if (rules.length > maxRules) rules = [...new Set(rules.map((p) => (path.dirname(p) === workDir ? p : path.dirname(p))))];
  if (rules.length + unchecked.length + gitDirs.size > maxRules) throw new Error("this project has too many credential files or folders that could not be checked to protect them reliably, so no job was started");
  return { paths: [...rules, ...unchecked], gitDirs: [...gitDirs], unchecked };
}

/**
 * Folders that hold the metadata and objects of a checkout, including the main
 * repository of a linked worktree and borrowed object stores.
 * @param {string} cwd @returns {string[]}
 */
export function gitDirsOf(cwd) {
  const dirs = new Set([path.join(cwd, ".git")]);
  const r = git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]);
  if (r.status === 0) for (const d of r.stdout.split("\n").filter(Boolean)) dirs.add(d);
  for (const d of [...dirs]) {
    try {
      const objects = path.join(d, "objects");
      for (const alt of fs.readFileSync(path.join(objects, "info/alternates"), "utf8").split("\n")) if (alt && !alt.startsWith("#")) dirs.add(path.resolve(objects, alt));
    } catch {}
  }
  for (const d of [...dirs]) {
    try {
      dirs.add(fs.realpathSync.native(d));
    } catch {}
  }
  return [...dirs];
}

/**
 * Whether git could print a credential file: `git show` reads objects, so the
 * rule for the file itself does not help. Looks at every stored tree, also ones
 * no branch refers to any more, and at what is staged.
 * @param {string} cwd
 * @param {{ timeoutMs?: number }} [o]
 * @returns {Promise<string|null>} why git must be denied, or null
 */
export async function secretInHistory(cwd, { timeoutMs = 20000 } = {}) {
  if (!repoRoot(cwd)) return null;
  const end = Date.now() + timeoutMs;
  /** @type {string|null} */
  let found = null;
  const check = (/** @type {string} */ name) => {
    if (name && isSecretPath(name)) found = path.basename(name);
    return !!found;
  };
  // "<id> <path>" lines; also covers the index of every linked worktree.
  let rest = "";
  const listed = await stream(cwd, ["rev-list", "--objects", "--all", "--reflog", "--indexed-objects", "--missing=allow-any"], null, end, (chunk) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop() ?? "";
    return lines.some((l) => check(l.slice(l.indexOf(" ") + 1)));
  });
  if (found || check(rest.slice(rest.indexOf(" ") + 1))) return `the git history contains ${found}`;
  if (!listed) return "the git history could not be checked";

  /** @type {string[]} */
  const trees = [];
  rest = "";
  const all = await stream(cwd, ["cat-file", "--batch-all-objects", "--unordered", "--batch-check=%(objecttype) %(objectname)"], null, end, (chunk) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop() ?? "";
    for (const l of lines) if (l.startsWith("tree ")) trees.push(l.slice(5));
    return false;
  });
  // Raw tree entries are "<mode> <name>\0<id>".
  rest = "";
  const read = all && (await stream(cwd, ["cat-file", "--batch"], trees.join("\n") + "\n", end, (chunk) => {
    const text = rest + chunk;
    rest = text.slice(-600);
    for (const m of text.matchAll(/1(?:00644|00755|00664|20000) ([^\0/]{1,255})\0/g)) if (check(m[1])) return true;
    return false;
  }));
  if (found) return `the git history contains ${found}`;
  return read ? null : "the git history could not be checked";
}

/**
 * Runs git and feeds its output to onData until that returns true.
 * @param {string} cwd @param {string[]} args @param {string|null} input @param {number} end
 * @param {(chunk: string) => boolean} onData
 * @returns {Promise<boolean>} false on an error or when time ran out
 */
function stream(cwd, args, input, end, onData) {
  return new Promise((resolve) => {
    const child = spawn("git", ["-c", "core.fsmonitor=false", ...args], { cwd, stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" } });
    let done = false;
    const settle = (/** @type {boolean} */ ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve(ok);
    };
    const timer = setTimeout(() => settle(false), Math.max(0, end - Date.now()));
    child.stdout.setEncoding("latin1");
    child.stdout.on("data", (d) => {
      if (!done && onData(d)) settle(true);
    });
    child.on("error", () => settle(false));
    child.on("close", (code) => settle(code === 0));
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}
