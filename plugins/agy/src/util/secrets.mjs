// @ts-check
// Files that commonly hold credentials. They are never sent to agy as review
// material and agy is denied access to them.
import fs from "node:fs";
import path from "node:path";
import { git, ignoredFiles, repoRoot } from "../git/git.mjs";

const SAFE = /\.(example|sample|template|dist)$/i;
const SECRET = /^(\.env(\..+)?|.+\.(pem|key|p12|pfx|jks|keystore)|id_(rsa|dsa|ecdsa|ed25519)|credentials\.json|secrets\.(json|ya?ml)|service-account.*\.json|\.npmrc|\.netrc|\.pypirc)$/i;
const ALWAYS = [".env", ".env.local", ".env.production", ".env.development"];
const MAX_RULES = 300;

/** @param {string} file */
export function isSecretPath(file) {
  const base = path.basename(file);
  return SECRET.test(base) && !SAFE.test(base);
}

/**
 * Absolute paths to deny, for the files that exist when the job starts.
 * @param {string} workDir
 * @returns {{ paths: string[], truncated: boolean }}
 */
export function secretFiles(workDir) {
  let names = /** @type {string[]} */ ([]);
  if (repoRoot(workDir)) {
    names = git(workDir, ["ls-files", "-co", "--exclude-standard", "-z"]).stdout.split("\0");
    names.push(...ignoredFiles(workDir));
  } else {
    try {
      names = fs.readdirSync(workDir);
    } catch {}
  }
  const found = [...new Set([...ALWAYS, ...names.filter((n) => n && isSecretPath(n))])];
  return { paths: found.slice(0, MAX_RULES).map((n) => path.join(workDir, n)), truncated: found.length > MAX_RULES };
}
