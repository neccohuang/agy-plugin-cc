// @ts-check
// Markdown output. Facts come from git and real tool events; everything the
// model wrote is fenced in <agy-output> so the caller treats it as data.
import fs from "node:fs";
import path from "node:path";
import { ACTIVE } from "../jobs/store.mjs";

const RANK = { critical: 0, high: 1, medium: 2, low: 3 };
const MAX_OUTPUT = 60_000;

/** @param {string} text */
function fence(text) {
  return `<agy-output>\n${text.replace(/<(\/?)agy-output>/gi, "&lt;$1agy-output&gt;")}\n</agy-output>`;
}

/** @param {any} job */
export function duration(job) {
  const from = Date.parse(job.started_at ?? job.created_at);
  const s = Math.max(0, Math.round(((job.finished_at ? Date.parse(job.finished_at) : Date.now()) - from) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

/** @param {string} s */
const cell = (s) => s.replace(/\s+/g, " ").replace(/\|/g, "\\|").slice(0, 60);

/** Lines the model cites are checked, because models invent them. @param {string} root @param {any} f */
function locationNote(root, f) {
  const abs = path.resolve(root, String(f.file));
  if (!abs.startsWith(root + path.sep)) return " ⚠ not a file of this project";
  try {
    const lines = fs.readFileSync(abs, "utf8").split("\n").length;
    return f.line_start >= 1 && f.line_start <= lines ? "" : ` ⚠ the file has only ${lines} lines`;
  } catch {
    return " ⚠ file not found (deleted or wrong path)";
  }
}

/** @param {any} review @param {string} root */
export function renderReview(review, root) {
  const findings = [...review.findings].sort((a, b) => (RANK[/** @type {keyof typeof RANK} */ (a.severity)] ?? 9) - (RANK[/** @type {keyof typeof RANK} */ (b.severity)] ?? 9) || (b.confidence ?? 0) - (a.confidence ?? 0));
  const out = [`**Verdict: ${review.verdict}** · ${findings.length} finding(s)`, "", String(review.summary ?? "")];
  findings.forEach((f, i) => {
    const end = f.line_end > f.line_start ? `-${f.line_end}` : "";
    out.push("", `### ${i + 1}. [${f.severity}] ${f.title}`, `\`${f.file}:${f.line_start}${end}\` · confidence ${Math.round((f.confidence ?? 0) * 100)}%${locationNote(root, f)}`, "", String(f.body));
    if (f.recommendation) out.push("", `**Fix:** ${f.recommendation}`);
  });
  return out.join("\n");
}

/** @param {any} job @param {any} r @param {{ diff?: string|null }} [o] */
export function renderResult(job, r, { diff = null } = {}) {
  const write = job.permission_mode === "write";
  const out = [`## Agy ${job.kind} · ${job.status} · ${job.job_id}`, `${job.permission_mode} · model ${job.model ?? "default"}${job.effort ? ` · effort ${job.effort}` : ""} · ${duration(job)}${job.review_target ? ` · ${job.review_target}` : ""}`];
  if (r.error) out.push("", `**Error:** ${r.error}`);
  if (write) {
    out.push("", "**Files changed** (checked by the plugin)");
    if (r.files_changed === null) out.push("- unknown");
    else if (!r.files_changed.length) out.push("- none");
    else out.push(...r.files_changed.slice(0, 50).map((/** @type {string} */ f) => `- ${f}`), ...(r.files_changed.length > 50 ? [`- and ${r.files_changed.length - 50} more`] : []));
    const ig = r.ignored_files;
    if (ig?.changed.length) out.push(`- ignored by git: ${ig.changed.slice(0, 20).join(", ")}${ig.changed.length > 20 ? ` and ${ig.changed.length - 20} more` : ""}`);
    if (ig && (ig.skipped.length || !ig.complete)) out.push(`- not checked: ${[...ig.skipped.slice(0, 8), ...(ig.skipped.length > 8 ? [`${ig.skipped.length - 8} more folders`] : []), ...(ig.complete ? [] : ["some ignored files"])].join(", ")}`);
    if (job.worktree) out.push(`- worktree: ${job.worktree} (branch ${job.branch}${r.commit ? `, commit ${r.commit.slice(0, 10)}` : ""})`);
  }
  if (r.commands?.length) out.push("", "**Commands run** (real exit codes)", ...r.commands.slice(-20).map((/** @type {any} */ c) => `- \`${c.command.replace(/\s+/g, " ").replace(/`/g, "'").slice(0, 160)}\` → exit ${c.exitCode}`));
  if (r.refused?.length) out.push("", "**Refused by the access rules**", ...r.refused.slice(0, 10).map((/** @type {string} */ x) => `- ${x.replace(/\s+/g, " ")}`));
  for (const w of r.warnings ?? []) out.push("", `⚠ ${w}`);
  const body = r.review?.findings ? renderReview(r.review, job.working_directory) : r.text;
  if (body) out.push("", fence(body.length > MAX_OUTPUT ? `${body.slice(0, MAX_OUTPUT)}\n[cut; the rest is in result.json of the job]` : body));
  if (r.merge) out.push("", "**Merging** (nothing was merged)", ...r.merge.map((/** @type {string} */ l) => `- ${l}`));
  if (diff) out.push("", "**Diff**", "````diff", diff.length > MAX_OUTPUT ? `${diff.slice(0, MAX_OUTPUT)}\n[cut]` : diff, "````");
  if (job.status === "needs_input") out.push("", `Agy needs an answer: \`/agy:resume --job-id ${job.job_id} <answer>\``);
  if (job.conversation_id) out.push("", `Continue here: \`/agy:resume --job-id ${job.job_id} <text>\` · in agy itself: \`agy --conversation ${job.conversation_id}\``);
  return out.join("\n");
}

/** @param {any[]} jobs */
export function renderTable(jobs) {
  if (!jobs.length) return "No agy jobs in this project yet.";
  return ["| Job | Kind | Access | Status | Time | Task |", "|---|---|---|---|---|---|", ...jobs.map((j) => `| ${j.job_id} | ${j.kind} | ${j.permission_mode} | ${j.status} | ${duration(j)} | ${cell(j.task || j.review_target || "")} |`)].join("\n");
}

/** @param {any} job @param {any[]} events */
export function renderDetail(job, events) {
  const line = (/** @type {any} */ e) => {
    const t = String(e.ts ?? "").slice(11, 19);
    if (e.type === "tool") return `${t} ${e.tool} ${e.target}${e.state === "DONE" ? "" : ` [${e.state}]`}`;
    if (e.type === "text") return `${t} says: ${e.text}`;
    if (e.type === "recovery") return `${t} continued after a refused action (${e.attempt})`;
    return `${t} ${e.type}`;
  };
  const out = [`## Agy ${job.kind} · ${job.status} · ${job.job_id}`, `${job.permission_mode} · model ${job.model ?? "default"} · ${duration(job)} · ${job.working_directory}`];
  if (job.error) out.push(`**Error:** ${job.error}`);
  if (events.length) out.push("", "Recent activity:", fence(events.map((e) => line(e).replace(/\s+/g, " ").slice(0, 240)).join("\n")));
  out.push("", ACTIVE.has(job.status) ? `Cancel: \`/agy:cancel ${job.job_id}\`` : `Result: \`/agy:result ${job.job_id}\``);
  return out.join("\n");
}
