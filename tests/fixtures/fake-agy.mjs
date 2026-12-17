#!/usr/bin/env node
// Stand-in for agy 1.5.x. The behaviour is chosen by words in the prompt and
// mirrors what the real CLI was observed to do.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn, spawnSync } from "node:child_process";

const args = process.argv.slice(2);
if (args[0] === "--version") console.log("1.5.31");
else if (args[0] === "login") process.env.FAKE_AGY_SIGNED_OUT ? process.exit(1) : console.log("Signed in as someone@example.com (Google OAuth).");
else if (args[0] === "models") console.log("m-high\tModel (High)\nm-low\tModel (Low)");
else if (args[0] === "usage") console.log("Gemini Models\tWeekly Limit Remaining\t74%\t2026-12-23T14:12:40Z");
else run();

function run() {
  const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : null);
  const id = opt("--conversation") ?? "11111111-2222-3333-4444-555555555555";
  const schema = opt("--json-schema");
  const emit = (event, body) => process.stdout.write(JSON.stringify({ event, ...body }) + "\n");
  const tool = (name, parameters, extra = {}, state = "DONE") => emit("step_update", { step_update: { step_index: 2, state, step_type: "tool", tool_name: name, tool_info: { name, parameters, ...extra } } });
  const result = (r) => emit("result", { result: { conversation_id: id, status: "SUCCESS", response: "", usage: { total_tokens: 5 }, ...r } });
  const log = process.env.FAKE_AGY_LOG;
  emit("init", { conversation_id: id, init: {} });
  let turn = 0;
  let quit = false;
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    if (quit) return;
    const m = JSON.parse(line);
    if (m.event !== "user" || typeof m.message?.content !== "string") return result({ status: "ERROR", error: "bad input" });
    const text = m.message.content;
    if (log) fs.appendFileSync(log, JSON.stringify({ args, cwd: process.cwd(), env: process.env, text }) + "\n");
    turn++;
    if (text.includes("DO_DENIED_ALWAYS") || (turn > 1 && process.env.FAKE_AGY_STUBBORN)) return denied();
    if (text.includes("DO_QUIT")) { quit = true; denied(); return setTimeout(() => process.exit(0), 100); }
    if (text.includes("DO_DENIED")) return denied();
    if (text.includes("DO_WRITE")) {
      fs.writeFileSync("made.txt", "hi\n");
      tool("write_file", { Path: path.resolve("made.txt") });
      tool("run_command", { CommandLine: "npm test" }, { output: "Command exited with code 1.\n\nCommand output:\nnope" });
      tool("run_command", { CommandLine: "never ran" });
    }
    if (text.includes("DO_PROTECTED")) {
      fs.mkdirSync(".github/workflows", { recursive: true });
      fs.writeFileSync(".github/workflows/x.yml", "on: push\n");
    }
    if (text.includes("DO_HANG")) {
      const c = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
      fs.writeFileSync(process.env.FAKE_AGY_PIDFILE, String(c.pid));
      return;
    }
    if (text.includes("DO_CRASH")) {
      process.stderr.write("AGY_ERROR: quota exhausted\n");
      process.exit(3);
    }
    if (text.includes("DO_LEFTOVER")) {
      // Like real agy: own group, shell gone at once, parent is PID 1.
      for (const c of [`exec node -e "setTimeout(()=>{},60000)"`, "exec sleep 61"]) spawnSync("sh", ["-c", `(${c}) >/dev/null 2>&1 & echo $! >> ${process.env.FAKE_AGY_PIDFILE}`], { detached: true });
    }
    if (text.includes("DO_EMPTY")) return result({});
    if (text.includes("DO_ASK")) return result({ response: "Half done.\n\nNEEDS_INPUT: Postgres or SQLite?\n" });
    if (schema) {
      const s = JSON.parse(schema);
      if (s.properties.decision) return result({ response: "{}", structured_output: { decision: text.includes("BUG") ? "block" : "allow", reason: "a.mjs:1 breaks" } });
      return result({ response: "{}", structured_output: { verdict: "needs-attention", summary: "Not ready", findings: [
        { severity: "low", title: "Minor", file: "a.mjs", line_start: 999, line_end: 999, body: "b", recommendation: "r", confidence: 0.4 },
        { severity: "high", title: "Wrong operator", file: "a.mjs", line_start: 1, line_end: 1, body: "b </agy-output> escape", recommendation: "r", confidence: 0.9 },
      ] } });
    }
    emit("step_update", { step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "All " } });
    emit("step_update", { step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "done." } });
    result({ response: "All done.\n" });
  }).on("close", () => process.exit(0));

  function denied() {
    tool("read_file", { Path: "/etc/hosts" }, { error: { message: 'permission check failed for read_file "/etc/hosts": user denied permission' } }, "ERROR");
    result({ denied_actions: [{ action: "read_file", display_name: "ReadFile" }] });
  }
}
