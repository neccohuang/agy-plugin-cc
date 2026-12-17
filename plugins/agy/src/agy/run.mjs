// @ts-check
// One agy run: prompts go in as NDJSON on stdin, events come out as NDJSON.
import { spawn } from "node:child_process";
import { trackProcesses } from "../jobs/leftovers.mjs";
import { terminateTree } from "../jobs/process.mjs";

/** How often a run may continue after agy aborted a turn over a refused action. */
export const MAX_RECOVERIES = 6;
/** agy may wait for background commands after its answer; it gets this long to exit. */
const EXIT_GRACE_MS = 60_000;

/**
 * @typedef {{ command: string, exitCode: number|null, output: string }} CommandRun
 * @typedef {{
 *   text: string, structured: any, conversationId: string|null, error: string|null,
 *   exitCode: number|null, terminated: "cancelled"|"timeout"|null, recoveries: number,
 *   commands: CommandRun[], refused: string[], searches: string[],
 *   usage: Record<string, number>|null,
 *   leftovers: import("../jobs/leftovers.mjs").Leftovers,
 * }} Outcome
 */

/** @param {string} text */
function message(text) {
  return JSON.stringify({ event: "user", message: { role: "user", content: text } }) + "\n";
}

/** @param {import("node:child_process").ChildProcess} child */
async function stopAgy(child) {
  await terminateTree(/** @type {number} */ (child.pid));
  // terminateTree needs ps; agy itself is our child and can be stopped without it.
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

/** @param {string[]} refused */
function recoveryPrompt(refused) {
  return `An action was refused by the access rules of this job${refused.length ? `: ${refused.join("; ")}` : ""}. It will not be approved, so do not try it again or work around it. Continue with the rest of the task without it, then give your complete final answer. Mention what you could not do.`;
}

/**
 * @param {{
 *  binary: string, cwd: string, prompt: string, settings: object, env: Record<string,string|undefined>,
 *  jobId?: string|null,
 *  model?: string|null, effort?: string|null, schema?: object|null, conversationId?: string|null,
 *  timeoutMs: number, signal?: AbortSignal, onEvent?: (e: any) => void,
 * }} o
 * @returns {Promise<Outcome>}
 */
export function runAgy(o) {
  const args = ["--sandbox", "--disable-slash-commands", "--input-format", "stream-json", "--output-format", "stream-json", "--settings", JSON.stringify(o.settings)];
  if (o.model) args.push("--model", o.model);
  if (o.effort) args.push("--effort", o.effort);
  if (o.schema) args.push("--json-schema", JSON.stringify(o.schema));
  if (o.conversationId) args.push("--conversation", o.conversationId);
  args.push("-p", "");
  const onEvent = o.onEvent ?? (() => {});

  /** @type {Outcome} */
  const out = { text: "", structured: null, conversationId: o.conversationId ?? null, error: null, exitCode: null, terminated: null, recoveries: 0, commands: [], refused: [], searches: [], usage: null, leftovers: { stopped: [], uncertain: [], surviving: [], checked: true } };
  /** @type {string[]} refused since the last message we sent */
  let refusedNow = [];
  let stderr = "";
  let answered = false; // the latest message has its final result
  /** @type {NodeJS.Timeout|undefined} */
  let exitTimer;
  /** @type {Map<number, string>} */
  const texts = new Map();

  return new Promise((resolve) => {
    const child = spawn(o.binary, args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"] });
    const tracker = child.pid ? trackProcesses(child.pid, { jobId: o.jobId ?? null, cwd: o.cwd }) : null;
    /** @type {Promise<unknown>|null} */
    let stopping = null;
    const stop = (/** @type {"cancelled"|"timeout"} */ why) => {
      out.terminated ??= why;
      // agy leaves running shell commands behind, so the whole tree is stopped.
      if (child.pid) stopping ??= stopAgy(child);
    };
    const timer = setTimeout(() => stop("timeout"), o.timeoutMs);
    const onAbort = () => stop("cancelled");
    if (o.signal?.aborted) onAbort();
    o.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdin.on("error", () => {}); // agy exited early; reported through its exit

    const onStep = (/** @type {any} */ s) => {
      if (s.step_type === "agent_response") {
        texts.set(s.step_index, (texts.get(s.step_index) ?? "") + (s.text_delta ?? ""));
        if (s.state === "DONE") {
          const t = (texts.get(s.step_index) ?? "").trim();
          texts.delete(s.step_index);
          if (t) onEvent({ type: "text", text: t.slice(0, 2000) });
        }
        return;
      }
      if (s.tool_name && s.state === "ACTIVE") tracker?.commandStarted();
      if (!s.tool_name || s.state === "ACTIVE") return;
      const params = s.tool_info?.parameters ?? {};
      const target = String(params.CommandLine ?? params.Path ?? params.query ?? "");
      const error = s.tool_info?.error?.message ?? null;
      const refused = !!error && /permission check failed|Permission denied for|denied permission/i.test(error);
      if (refused) {
        const label = `${s.tool_name} ${target}`.trim().slice(0, 300);
        refusedNow.push(label);
        if (!out.refused.includes(label)) out.refused.push(label);
      } else if (s.tool_name === "run_command") {
        const output = String(s.tool_info?.output ?? "");
        const m = output.match(/exited with code (-?\d+)/);
        // Without an exit code the command was cancelled with its turn, not run.
        if (m) out.commands.push({ command: target.slice(0, 500), exitCode: Number(m[1]), output: output.slice(-4000) });
      } else if (s.tool_name === "search_web" && target) out.searches.push(target.slice(0, 300));
      onEvent({ type: "tool", tool: s.tool_name, target: target.slice(0, 500), state: refused ? "REFUSED" : s.state, ...(error ? { error: error.slice(0, 500) } : {}) });
    };

    const onResult = (/** @type {any} */ r) => {
      answered = true;
      if (r.conversation_id) out.conversationId = r.conversation_id;
      if (r.usage) out.usage = r.usage;
      out.text = String(r.response ?? "").trim();
      out.structured = r.structured_output ?? null;
      out.error = r.status === "SUCCESS" ? null : String(r.error ?? r.finished_reason ?? "agy reported an error");
      const denied = (r.denied_actions ?? []).map((/** @type {any} */ d) => d.display_name ?? d.action);
      // A refused action ends the turn with "SUCCESS" and no answer at all.
      const unfinished = !out.error && !out.text && (denied.length || refusedNow.length);
      if (unfinished && out.recoveries < MAX_RECOVERIES && !out.terminated) {
        out.recoveries++;
        answered = false;
        onEvent({ type: "recovery", attempt: out.recoveries, refused: refusedNow.length ? refusedNow : denied });
        child.stdin.write(message(recoveryPrompt(refusedNow.length ? refusedNow : denied)));
        refusedNow = [];
        return;
      }
      if (unfinished) out.error = `agy stopped without an answer because actions were refused: ${(out.refused.length ? out.refused : denied).join("; ")}`;
      else if (!out.error && !out.text && !out.structured) out.error = "agy returned an empty answer";
      child.stdin.end();
      exitTimer = setTimeout(() => {
        if (child.pid) stopping ??= stopAgy(child);
      }, EXIT_GRACE_MS);
    };

    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) >= 0; ) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        if (e.event === "init") {
          out.conversationId = e.conversation_id ?? out.conversationId;
          onEvent({ type: "init", conversation_id: out.conversationId });
        } else if (e.event === "step_update" && e.step_update) onStep(e.step_update);
        else if (e.event === "result" && e.result) onResult(e.result);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => {
      stderr = (stderr + d).slice(-8000);
    });

    let settled = false;
    const finish = async (/** @type {number|null} */ code, /** @type {string|null} */ spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(exitTimer);
      o.signal?.removeEventListener("abort", onAbort);
      const stoppedByUs = !!stopping;
      if (stopping) await stopping;
      // Before anyone looks at the files: these could still be writing.
      if (tracker) out.leftovers = await tracker.finish();
      out.exitCode = code;
      if (spawnError) out.error = `could not start agy: ${spawnError}`;
      else if (out.terminated) out.error = out.terminated === "timeout" ? `timed out after ${Math.round(o.timeoutMs / 1000)}s` : "cancelled";
      else if (!answered) out.error = code === 0 ? "agy ended without an answer" : `agy exited with code ${code}`;
      else if (code !== 0 && !stoppedByUs) out.error ??= `agy exited with code ${code}`;
      if (out.error && !out.terminated) {
        const detail = stderr.split("\n").filter((l) => /^(AGY_ERROR|error:|warning:)/i.test(l.trim())).slice(-3).join(" | ");
        if (detail && !detail.includes(out.error)) out.error += ` (${detail.slice(0, 1000)})`;
      }
      resolve(out);
    };
    child.on("error", (err) => finish(null, err.message));
    child.on("close", (code) => finish(code, null));
    // A leftover process may hold the pipes open, so "close" might never come.
    child.on("exit", (code) => setTimeout(() => finish(code, null), 3000));
    child.stdin.write(message(o.prompt));
  });
}
