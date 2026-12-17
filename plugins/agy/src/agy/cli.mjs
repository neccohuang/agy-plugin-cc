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
