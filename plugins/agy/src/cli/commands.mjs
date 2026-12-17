// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJson } from "../util/fs.mjs";
import { EFFORTS, chooseModel, isValidModel, loadConfig, saveConfig, splitModel } from "../util/config.mjs";
import { agyQuery, findAgy, MIN_VERSION, versionAtLeast } from "../agy/cli.mjs";
import { currentProject, prepareJob, spawnWorker, UserError } from "../jobs/launcher.mjs";
import { isSameProcess, terminateVerified } from "../jobs/process.mjs";
import { ACTIVE, listJobs, nowIso, readEvents, readJob, readJobFile, reconcile, resolveJobRef, TERMINAL, updateJob } from "../jobs/store.mjs";
import { removeJobWorktree } from "../git/worktree.mjs";
import { renderDetail, renderResult, renderTable } from "./render.mjs";
import { findTranscript, transcriptToMarkdown } from "./transfer.mjs";

/** @typedef {Record<string, any>} Flags */
/** @type {Record<string, import("./args.mjs").FlagSpec>} */
export const JOB_FLAGS = {
  write: { type: "boolean" },
  "read-only": { type: "boolean" },
  background: { type: "boolean" },
  wait: { type: "boolean" },
  worktree: { type: "boolean" },
  "include-uncommitted": { type: "boolean" },
  "exclude-uncommitted": { type: "boolean" },
  scope: { type: "list" },
  base: { type: "string" },
  model: { type: "string" },
  effort: { type: "string" },
  timeout: { type: "number" },
  "job-id": { type: "string" },
};
/** @type {Record<string, import("./args.mjs").FlagSpec>} */
export const OTHER_FLAGS = {
  all: { type: "boolean" },
  wait: { type: "boolean" },
  diff: { type: "boolean" },
  json: { type: "boolean" },
  model: { type: "string" },
  effort: { type: "string" },
  language: { type: "string" },
  timeout: { type: "number" },
  "max-jobs": { type: "number" },
  "enable-review-gate": { type: "boolean" },
  "disable-review-gate": { type: "boolean" },
  "allow-key-in-write-jobs": { type: "boolean" },
  "delete-branch": { type: "boolean" },
  "discard-ignored": { type: "boolean" },
  session: { type: "string" },
};

/** Claude Code ends a foreground command after 10 minutes. */
const WAIT_SECONDS = 540;

export const HELP = `## Agy plugin

\`/agy <anything>\`: say it in plain words and Claude picks the command.

| Command | What it does |
|---|---|
| \`/agy:task [--write] <text>\` | any task; changes files only with \`--write\` |
| \`/agy:rescue [--write] <text>\` | root-cause analysis of a hard problem |
| \`/agy:review [--base <ref>] [focus]\` | review uncommitted changes or a branch |
| \`/agy:adversarial-review [--base <ref>] [focus]\` | challenge the design and look for ways it fails |
| \`/agy:research <question>\` | web search with sources; cannot see the project |
| \`/agy:resume [--job-id <id>] <text>\` | continue a job or answer its question |
| \`/agy:transfer\` | hand this conversation over to agy |
| \`/agy:status [job-id] [--all]\` · \`/agy:result [job-id] [--diff]\` · \`/agy:cancel [job-id]\` | manage jobs |
| \`/agy:cleanup <job-id> [--delete-branch]\` | remove the worktree of a job |
| \`/agy:models\` · \`/agy:usage\` | available models, choose the default · remaining quota |
| \`/agy:setup [--model <id>] [--effort <level>] [--language <name>] [--timeout <s>] [--max-jobs <n>] [--allow-key-in-write-jobs] [--enable-review-gate\\|--disable-review-gate]\` | check the installation, change defaults |

Job options, always **before** the text: \`--write\` \`--background\` \`--model <id>\` \`--effort ${EFFORTS.join("|")}\` \`--timeout <s>\` \`--scope <folder>\` (repeatable) \`--worktree\` (with \`--include-uncommitted\` or \`--exclude-uncommitted\`)`;

/** @param {any} job @param {{ diff?: boolean, json?: boolean }} [o] */
function showResult(job, { diff = false, json = false } = {}) {
  const raw = readJobFile(job.job_id, "result.json");
  const r = raw ? JSON.parse(raw) : { error: job.error ?? "no result was stored", text: "", files_changed: null };
  if (json) return JSON.stringify({ job_id: job.job_id, kind: job.kind, conversation_id: job.conversation_id, ...r }, null, 2);
  return renderResult(job, r, { diff: diff ? readJobFile(job.job_id, "diff.patch") : null });
}

/** @param {string} id @param {number} seconds */
async function waitFor(id, seconds) {
  const end = Date.now() + seconds * 1000;
  let job = readJob(id);
  for (let n = 1; !TERMINAL.has(job.status) && Date.now() < end; n++) {
    await new Promise((r) => setTimeout(r, 500));
    if (n % 20 === 0) await reconcile(); // notices a killed worker
    job = readJob(id);
  }
  if (TERMINAL.has(job.status)) return showResult(job);
  return `${renderDetail(job, readEvents(id, { tail: 8 }))}\n\nStill running; it continues in the background.`;
}

/** @param {string} command @param {Flags} flags @param {string} text @param {{ notify?: boolean, ignored?: string[] }} [o] */
export async function startJob(command, flags, text, { notify = false, ignored = [] } = {}) {
  if (flags["include-uncommitted"] && flags["exclude-uncommitted"]) throw new UserError("--include-uncommitted and --exclude-uncommitted exclude each other");
  const job = await prepareJob({
    kind: command,
    task: text,
    write: flags.write,
    readOnly: flags["read-only"],
    model: flags.model,
    effort: flags.effort,
    timeoutSeconds: flags.timeout,
    scope: flags.scope,
    base: flags.base,
    worktree: flags.worktree,
    uncommitted: flags["include-uncommitted"] ? "include" : flags["exclude-uncommitted"] ? "exclude" : undefined,
    resume: command === "resume" ? (flags["job-id"] ?? true) : undefined,
    sessionId: process.env.CLAUDE_CODE_SESSION_ID ?? null,
    warnings: ignored.length ? [`${ignored.join(", ")} inside the text was not used as an option; options go before the text`] : [],
  });
  spawnWorker(job.job_id);
  // --notify: the caller runs us as a background command and is told when we exit.
  if (notify) return waitFor(job.job_id, job.timeout_seconds + 3600);
  if (flags.background) return `Agy ${job.kind} job **${job.job_id}** started in the background (${job.permission_mode}).\nProgress: \`/agy:status ${job.job_id}\` · Result: \`/agy:result ${job.job_id}\` · Cancel: \`/agy:cancel ${job.job_id}\``;
  return waitFor(job.job_id, WAIT_SECONDS);
}

/** @param {Flags} flags */
export async function transfer(flags) {
  const session = flags.session ?? process.env.CLAUDE_CODE_SESSION_ID;
  const file = session ? findTranscript(session) : null;
  if (!file) throw new UserError("the transcript of this Claude Code session was not found");
  const text = transcriptToMarkdown(fs.readFileSync(file, "utf8"));
  if (!text) throw new UserError("this conversation is still empty");
  const job = await prepareJob({
    kind: "task",
    task: "You are taking over the work from another coding agent. The material is the conversation between the user and that agent so far. Read it, check the current state of the files it talks about, and answer with a short handover: the goal, what is done, what is open and the next step. Do not start working yet.",
    context: text,
    sessionId: session,
  });
  spawnWorker(job.job_id);
  return waitFor(job.job_id, WAIT_SECONDS);
}

/** @param {Flags} flags @param {string} [ref] */
export async function status(flags, ref) {
  await reconcile();
  const { id } = currentProject();
  if (ref) {
    const job = resolveJobRef(ref, { projectId: id });
    return flags.wait ? waitFor(job.job_id, WAIT_SECONDS) : renderDetail(job, readEvents(job.job_id, { tail: 15 }));
  }
  const jobs = listJobs().filter((j) => flags.all || j.project_id === id);
  if (flags.json) return JSON.stringify(jobs, null, 2);
  const gate = loadConfig().reviewGate[id] ? "\n\nReview gate: on (`/agy:setup --disable-review-gate` turns it off)" : "";
  return renderTable(flags.all ? jobs.slice(0, 50) : [...jobs.filter((j) => ACTIVE.has(j.status)), ...jobs.filter((j) => !ACTIVE.has(j.status)).slice(0, 10)]) + gate;
}

/** @param {Flags} flags @param {string} [ref] */
export async function result(flags, ref) {
  await reconcile();
  const job = resolveJobRef(ref ?? "latest", { projectId: currentProject().id, predicate: ref ? undefined : (/** @type {any} */ j) => TERMINAL.has(j.status) });
  if (!TERMINAL.has(job.status)) return renderDetail(job, readEvents(job.job_id, { tail: 8 }));
  return showResult(job, flags);
}

/** @param {string} [ref] */
export async function cancel(ref) {
  await reconcile();
  const { id } = currentProject();
  const active = listJobs().filter((j) => j.project_id === id && ACTIVE.has(j.status));
  if (!ref && active.length !== 1) return active.length ? `Several jobs are active, name one:\n\n${renderTable(active)}` : "No active agy job in this project.";
  const job = ref ? resolveJobRef(ref, { projectId: id }) : active[0];
  if (!ACTIVE.has(job.status)) return `Job ${job.job_id} already ended (${job.status}).`;
  // Give a worker that is just starting the time to register.
  for (let i = 0; i < 20 && !readJob(job.job_id).worker; i++) await new Promise((r) => setTimeout(r, 150));
  const worker = readJob(job.job_id).worker;
  if (isSameProcess(worker)) {
    process.kill(worker.pid, "SIGTERM"); // the worker stops agy and records the facts
    for (let i = 0; i < 60 && !TERMINAL.has(readJob(job.job_id).status); i++) await new Promise((r) => setTimeout(r, 250));
    if (!TERMINAL.has(readJob(job.job_id).status)) await terminateVerified(worker);
  }
  await updateJob(job.job_id, (/** @type {any} */ j) => (ACTIVE.has(j.status) ? { status: "cancelled", finished_at: nowIso(), error: "cancelled" } : {}));
  const final = readJob(job.job_id);
  return final.status === "cancelled" ? `Cancelled ${job.job_id}.${job.permission_mode === "write" ? ` Changes made so far are kept; see \`/agy:result ${job.job_id}\`.` : ""}` : `Job ${job.job_id} ended before it could be cancelled (${final.status}).`;
}

/** @param {Flags} flags @param {string} [ref] */
export async function cleanup(flags, ref) {
  await reconcile();
  const { id } = currentProject();
  if (!ref) {
    const open = listJobs().filter((j) => j.project_id === id && j.worktree && !j.resume_of && fs.existsSync(j.worktree));
    return open.length ? `Jobs with a worktree:\n\n${open.map((j) => `- ${j.job_id}: ${j.worktree} (branch ${j.branch})`).join("\n")}` : "No agy worktrees in this project.";
  }
  const job = resolveJobRef(ref, { projectId: id });
  if (!job.worktree) throw new UserError(`job ${job.job_id} has no worktree`);
  const busy = listJobs().find((j) => j.worktree === job.worktree && ACTIVE.has(j.status));
  if (busy) throw new UserError(`job ${busy.job_id} is still working there`);
  const r = removeJobWorktree({ mainRoot: job.project_root, wtPath: job.worktree, branch: job.branch, deleteBranch: !!flags["delete-branch"], discardIgnored: !!flags["discard-ignored"] });
  if (!r.removed) throw new UserError(/** @type {string} */ (r.reason));
  return `Removed the worktree of ${job.job_id}. ${r.branchDeleted ? `Branch ${job.branch} was deleted.` : `Branch ${job.branch} was kept${flags["delete-branch"] ? " because it is not merged" : ""}.`}`;
}

export function models() {
  const r = agyQuery(["models"]);
  if (!r.ok) throw new UserError(`agy models failed: ${r.err}`);
  const list = modelList(r.out);
  const c = loadConfig();
  return [
    `Default: model ${c.model ?? "chosen by agy"} · effort ${c.effort ?? "chosen by agy"}`, "",
    "| `--model` | `--effort` | Name |", "|---|---|---|",
    ...[...list].map(([id, m]) => `| ${id} | ${m.efforts.join(", ") || "cannot be set"} | ${m.name} |`), "",
    "Once: `/agy:task --model <model> --effort <effort> <text>` · as default: `/agy:setup --model <model> --effort <effort>`",
  ].join("\n");
}

/** One entry per model, with its efforts. @param {string} out of `agy models` */
function modelList(out) {
  /** @type {Map<string, { name: string, efforts: string[] }>} */
  const list = new Map();
  for (const [id, name] of out.split("\n").map((l) => l.split("\t")).filter((c) => c.length >= 2)) {
    const { base, effort } = splitModel(id);
    const m = list.get(base) ?? { name: splitModel(name.trim()).base, efforts: [] };
    if (effort) m.efforts.push(effort);
    m.efforts.sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
    list.set(base, m);
  }
  return list;
}

/** Why agy would refuse the defaults, or null. @param {string|null} model @param {string|null} effort */
function modelProblem(model, effort) {
  if (!model) return null;
  const r = agyQuery(["models"]);
  const list = r.ok ? modelList(r.out) : new Map();
  if (!list.size) return null;
  const named = splitModel(model);
  const m = list.get(named.base) ?? [...list.values()].find((x) => x.name === named.base);
  // Custom models from the user's own agy settings may be missing in the list.
  if (!m) return `${model} is not in the list of \`/agy:models\`. Jobs fail if agy does not know it`;
  const wanted = effort ?? named.effort;
  if (wanted && !m.efforts.includes(wanted)) return `${named.base} does not support effort ${wanted} (available: ${m.efforts.join(", ") || "none, leave --effort at default"}). Jobs will fail until you change it`;
  return null;
}

export function usage() {
  const r = agyQuery(["usage"]);
  if (!r.ok) throw new UserError(`agy usage failed: ${r.err}`);
  const rows = r.out.split("\n").map((l) => l.split("\t")).filter((c) => c.length >= 3);
  return ["| Models | Limit | Left | Resets |", "|---|---|---|---|", ...rows.map(([g, l, left, reset]) => `| ${g} | ${l} | ${left} | ${reset ? new Date(reset).toLocaleString("sv-SE") : "-"} |`)].join("\n");
}

/** @param {Flags} flags */
export function setup(flags) {
  /** @type {Record<string, any>} */
  const patch = {};
  const optional = (/** @type {string} */ v) => (v === "default" ? null : v);
  if (flags.model !== undefined) {
    if (!isValidModel(flags.model)) throw new UserError(`invalid model name: ${flags.model}`);
    patch.model = optional(flags.model);
  }
  if (flags.effort !== undefined) {
    if (flags.effort !== "default" && !EFFORTS.includes(flags.effort)) throw new UserError(`--effort must be default or one of ${EFFORTS.join(", ")}`);
    patch.effort = optional(flags.effort);
  }
  if (patch.model !== undefined || patch.effort !== undefined) {
    const choice = chooseModel(patch, loadConfig());
    if (choice.error) throw new UserError(choice.error);
    patch.model = choice.model;
    patch.effort = choice.effort;
  }
  if (flags.language !== undefined) patch.language = optional(flags.language.slice(0, 60));
  if (flags.timeout !== undefined) {
    if (!(flags.timeout >= 30 && flags.timeout <= 86400)) throw new UserError("--timeout is in seconds (30-86400)");
    patch.timeoutSeconds = flags.timeout;
  }
  if (flags["max-jobs"] !== undefined) {
    if (!Number.isInteger(flags["max-jobs"]) || flags["max-jobs"] < 1 || flags["max-jobs"] > 10) throw new UserError("--max-jobs must be 1-10");
    patch.maxConcurrentJobs = flags["max-jobs"];
  }
  if (flags["allow-key-in-write-jobs"] !== undefined) patch.allowKeyInWriteJobs = flags["allow-key-in-write-jobs"];
  const { id, root } = currentProject();
  if (flags["enable-review-gate"] && flags["disable-review-gate"]) throw new UserError("choose one of --enable-review-gate and --disable-review-gate");
  if (flags["enable-review-gate"] || flags["disable-review-gate"]) patch.reviewGate = { ...loadConfig().reviewGate, [id]: !!flags["enable-review-gate"] };
  const c = Object.keys(patch).length ? saveConfig(patch) : loadConfig();

  const bin = findAgy();
  const version = bin ? agyQuery(["--version"]).out.split("\n")[0] : "";
  const login = bin ? agyQuery(["login", "--status"]) : { ok: false };
  const current = !!version && versionAtLeast(version, MIN_VERSION);
  const out = [
    "## Agy setup",
    bin ? `${current ? "✅" : "❌"} agy ${version || "(unknown version)"}${current ? "" : ` is too old, ${MIN_VERSION} or newer is needed: run \`agy update\``}` : "❌ agy was not found. Install the Antigravity CLI from https://antigravity.google, or set AGY_BIN",
    // The account address is deliberately not printed into the conversation.
    ...(bin ? [login.ok ? "✅ signed in" : "❌ not signed in: type `! agy login`"] : []),
    "",
    `- model: ${c.model ?? "default"}`,
    `- effort: ${c.effort ?? (c.model && splitModel(c.model).effort) ?? "default"}`,
    `- answer language: ${c.language ?? "same as the request"}`,
    `- timeout: ${c.timeoutSeconds}s · parallel jobs: ${c.maxConcurrentJobs}`,
    `- review gate for ${root}: ${c.reviewGate[id] ? "on" : "off"}`,
  ];
  const problem = bin ? modelProblem(c.model, c.effort) : null;
  if (problem) out.push("", `⚠ ${problem}.`);
  if (c.allowKeyInWriteJobs) out.push("", "⚠ Commands of --write jobs may read GEMINI_API_KEY if agy is not signed in. Turn this off with `--allow-key-in-write-jobs=false`.");
  const own = readJson(path.join(os.homedir(), ".gemini/antigravity-cli/settings.json"), {})?.permissions?.allow ?? [];
  if (own.some((/** @type {string} */ r) => /^(write_file|command)\(/.test(r))) out.push("", `⚠ Your own agy settings always allow: ${own.join(", ")}. These may also apply to jobs started with --write.`);
  if (c.reviewGate[id]) out.push("", "⚠ With the gate on, agy reviews changed code every time Claude stops. This uses quota and can keep Claude working longer.");
  return out.join("\n");
}
