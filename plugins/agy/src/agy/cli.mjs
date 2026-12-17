// @ts-check
// Locating agy and its read-only subcommands (none of these spends quota).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const MIN_VERSION = "1.5.0";

/** @returns {string|null} */
export function findAgy() {
  const explicit = process.env.AGY_BIN;
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter), path.join(os.homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const p of explicit ? [explicit] : dirs.filter(path.isAbsolute).map((d) => path.join(d, "agy"))) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

/**
 * Environment for agy. An allow-list, because agy passes its environment on to
 * the commands the model runs.
 * @param {Record<string,string>} [extra]
 */
export function agyEnv(extra = {}) {
  const keep = /^(HOME|USER|LOGNAME|SHELL|PATH|LANG|LC_.*|TERM|TMPDIR|TZ|XDG_.*|DBUS_SESSION_BUS_ADDRESS|HTTPS?_PROXY|NO_PROXY|ALL_PROXY|https?_proxy|no_proxy|all_proxy|SSL_CERT_(FILE|DIR)|NODE_EXTRA_CA_CERTS|GEMINI_API_KEY|AGY_ADC_AUTH|GOOGLE_(APPLICATION_CREDENTIALS|CLOUD_PROJECT|CLOUD_LOCATION)|FAKE_AGY_.*)$/;
  return { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => keep.test(k))), NO_COLOR: "1", AGY_PLUGIN_DEPTH: "1", ...extra };
}

/**
 * Environment for a job that runs commands. They inherit it, so a key in it
 * could be printed by `env`, whatever the file rules say.
 * @param {Record<string,string>} extra @param {{ allowKey?: boolean }} [o]
 * @returns {{ env: Record<string,string|undefined>, warnings: string[] }}
 */
export function writeJobEnv(extra, { allowKey = false } = {}) {
  const env = /** @type {Record<string,string|undefined>} */ (agyEnv(extra));
  const warnings = [];
  if (env.GEMINI_API_KEY) {
    const { GEMINI_API_KEY, ...without } = env;
    const bin = findAgy();
    // Checked without the key, which might otherwise count as signed in.
    const signedIn = !!bin && spawnSync(bin, ["login", "--status"], { env: without, timeout: 30000, stdio: "ignore" }).status === 0;
    if (signedIn) return { env: without, warnings: [...warnings, ...proxyWarning(without)] };
    if (!allowKey) throw new Error("agy is only authenticated by GEMINI_API_KEY, and commands run by a --write job could read that key. Sign in with `agy login`, or accept the risk with `/agy:setup --allow-key-in-write-jobs`");
    warnings.push("commands run by this job could read GEMINI_API_KEY");
  }
  return { env, warnings: [...warnings, ...proxyWarning(env)] };
}

/** The proxy is needed to reach the model, however agy is signed in. @param {Record<string,string|undefined>} env */
function proxyWarning(env) {
  return Object.entries(env).some(([k, v]) => /_proxy$/i.test(k) && /\/\/[^/@\s]+@/.test(v ?? "")) ? ["commands run by this job could read the password in your proxy settings"] : [];
}

/** @param {string[]} args */
export function agyQuery(args, timeout = 30000) {
  const bin = findAgy();
  if (!bin) return { ok: false, out: "", err: "agy not found" };
  const r = spawnSync(bin, args, { encoding: "utf8", timeout, env: agyEnv(), stdio: ["ignore", "pipe", "pipe"] });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr || r.error?.message || "").trim() };
}

/** @param {string} a @param {string} b true when a >= b */
export function versionAtLeast(a, b) {
  const [x, y] = [a, b].map((v) => v.split(".").map((n) => parseInt(n, 10) || 0));
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return true;
}
