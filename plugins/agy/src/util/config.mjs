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

/**
 * Most model names end with an effort: `gemini-4-neon-low`, `Gemini 4 Neon (Low)`.
 * @param {string} model @returns {{ base: string, effort: string|null }}
 */
export function splitModel(model) {
  const m = new RegExp(`^(.+?)(?:-(${EFFORTS.join("|")})| \\((${EFFORTS.join("|")})\\))$`, "i").exec(model);
  return m ? { base: m[1], effort: (m[2] ?? m[3]).toLowerCase() } : { base: model, effort: null };
}

/**
 * agy refuses a model name whose effort differs from --effort. What was asked for
 * now wins over what was stored; `asked` with both in conflict is an error.
 * @param {{ model?: string|null, effort?: string|null }} asked undefined: not given, null: agy's default
 * @param {{ model: string|null, effort: string|null }} stored
 * @returns {{ model: string|null, effort: string|null, error?: string }}
 */
export function chooseModel(asked, stored) {
  const model = asked.model !== undefined ? asked.model : stored.model;
  const effort = asked.effort !== undefined ? asked.effort : stored.effort;
  const named = model ? splitModel(model) : null;
  if (!model || !effort || !named?.effort || named.effort === effort) return { model, effort };
  if (asked.model && asked.effort) return { model, effort, error: `--model ${model} already means effort ${named.effort}, which conflicts with --effort ${effort}. Use --model "${named.base}" --effort ${effort}` };
  return asked.effort ? { model: named.base, effort } : { model, effort: null };
}

/** @param {string} m */
export function isValidModel(m) {
  return /^[A-Za-z0-9][A-Za-z0-9 ._:/()-]{0,99}$/.test(m);
}
