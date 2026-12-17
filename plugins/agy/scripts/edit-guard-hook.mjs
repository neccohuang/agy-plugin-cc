#!/usr/bin/env node
// @ts-check
// PreToolUse: asks before Claude edits a file that a running agy write job may
// be changing. Any problem here means no decision.
import fs from "node:fs";
import path from "node:path";

async function main() {
  if (process.env.AGY_PLUGIN_DEPTH) return;
  const input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  const target = input?.tool_input?.file_path ?? input?.tool_input?.notebook_path;
  if (!target) return;
  const { pluginHome } = await import("../src/util/fs.mjs");
  if (!fs.existsSync(path.join(pluginHome(), "jobs"))) return;

  // The file or some of its folders may not exist yet.
  let dir = path.resolve(input.cwd || process.cwd(), target);
  let rest = "";
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) {
    rest = path.join(path.basename(dir), rest);
    dir = path.dirname(dir);
  }
  const real = path.join(fs.realpathSync.native(dir), rest);

  const { listJobs, ACTIVE } = await import("../src/jobs/store.mjs");
  const { isSameProcess } = await import("../src/jobs/process.mjs");
  for (const job of listJobs()) {
    if (!ACTIVE.has(job.status) || job.permission_mode !== "write") continue;
    if (job.worker && !isSameProcess(job.worker)) continue;
    if (!job.worker && Date.now() - Date.parse(job.created_at) > 15000) continue; // never started
    const areas = job.scope?.length ? job.scope.map((/** @type {string} */ s) => path.join(job.working_directory, s)) : [job.working_directory];
    if (!areas.some((/** @type {string} */ a) => real === a || real.startsWith(a + path.sep))) continue;
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: `Agy job ${job.job_id} is writing in ${job.working_directory} right now, so this edit may conflict. Wait for it (/agy:status ${job.job_id}) or cancel it first.` } }));
    return;
  }
}

main().catch(() => {});
