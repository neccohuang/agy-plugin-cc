// @ts-check
// User-level plugin settings. Nothing is read from the repository, so a cloned
// project can never change how agy is run.
import path from "node:path";
import { pluginHome, readJson, writeJsonAtomic } from "./fs.mjs";

export const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];
export const DEFAULTS = {
  model: /** @type {string|null} */ (null), // null: agy's own default
  effort: /** @type {string|null} */ (null),
  language: /** @type {string|null} */ (null), // null: follow the request
  timeoutSeconds: 1800,
  maxConcurrentJobs: 3,
  allowKeyInWriteJobs: false, // see writeJobEnv
  reviewGate: /** @type {Record<string, boolean>} */ ({}), // by project id
};

function configFile() {
  return path.join(pluginHome(), "config.json");
}

/** @returns {typeof DEFAULTS} */
export function loadConfig() {
  return { ...DEFAULTS, ...readJson(configFile(), {}) };
}

/** @param {Partial<typeof DEFAULTS>} patch */
export function saveConfig(patch) {
  const next = { ...loadConfig(), ...patch };
  writeJsonAtomic(configFile(), next);
  return next;
}

/** @param {string} m */
export function isValidModel(m) {
  return /^[A-Za-z0-9][A-Za-z0-9 ._:/()-]{0,99}$/.test(m);
}
