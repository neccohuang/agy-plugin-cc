import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { git, jobId, sandbox, settingsOf } from "./helpers.mjs";

test("a task is read-only by default and gets a clean environment", async (t) => {
  const s = sandbox(t);
  s.write(".env", "X=1");
  const r = await s.agy("task", "explain `$(touch pwned)` it's --write");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /task · completed/);
  assert.match(r.out, /All done\./);
  assert.match(r.out, /--write inside the text was not used/);
  const [call] = s.calls();
  const { allow, deny } = settingsOf(call).permissions;
  assert.deepEqual(allow, []);
  for (const d of ["write_file(*)", "command(*)", "mcp(*)", `read_file(${s.cwd}/.env)`]) assert.ok(deny.includes(d), d);
  assert.ok(call.args.includes("--sandbox"));
  assert.ok(!call.args.some((a) => a.includes("dangerously")));
  assert.equal(call.env.SECRET_TOKEN, undefined);
  assert.ok(call.text.includes("$(touch pwned)"));
  assert.ok(!fs.existsSync(path.join(s.cwd, "pwned")));
});

test("write jobs report real changes and real exit codes", async (t) => {
  const s = sandbox(t);
  const r = await s.agy("task", "--write --model m-low --effort low DO_WRITE");
  assert.match(r.out, /- made\.txt/);
  assert.match(r.out, /`npm test` → exit 1/);
  assert.doesNotMatch(r.out, /never ran/);
  const [call] = s.calls();
  assert.ok(settingsOf(call).permissions.allow.includes(`write_file(${s.cwd})`));
  assert.equal(call.args[call.args.indexOf("--model") + 1], "m-low");
  assert.match((await s.agy("result", "--diff")).out, /\+hi/);
});

test("files in a folder without git are still detected", async (t) => {
  const s = sandbox(t, { repo: false });
  const r = await s.agy("task", "--write DO_WRITE");
  assert.match(r.out, /- made\.txt/);
  assert.match(r.out, /not a git repository/);
});

test("scope limits the permission and is checked afterwards", async (t) => {
  const s = sandbox(t);
  s.write("src/x.mjs", "");
  const r = await s.agy("task", "--write --scope src/** DO_WRITE");
  assert.deepEqual(settingsOf(s.calls()[0]).permissions.allow, [`write_file(${s.cwd}/src)`]);
  assert.match(r.out, /task · failed/);
  assert.match(r.out, /outside the allowed area were changed: made\.txt/);
  for (const bad of ["../x", "src/*.js", "."]) assert.match((await s.agy("task", `--write --scope ${bad} hi`)).out, /^Error: --scope/);
  fs.symlinkSync("/tmp", path.join(s.cwd, "link"));
  assert.match((await s.agy("task", "--write --scope link/a hi")).out, /symbolic link/);
});

test("changes to protected files fail the job", async (t) => {
  const s = sandbox(t);
  assert.match((await s.agy("task", "--write DO_PROTECTED")).out, /failed[\s\S]*\.github\/workflows\/x\.yml/);
});

test("a turn aborted by a refused action is continued", async (t) => {
  const s = sandbox(t);
  const r = await s.agy("task", "DO_DENIED");
  assert.match(r.out, /completed/);
  assert.match(r.out, /All done\./);
  assert.match(r.out, /Refused by the access rules[\s\S]*read_file \/etc\/hosts/);
  assert.match(s.calls()[1].text, /refused by the access rules/);
});

test("endless refusals, empty answers and crashes are failures, not successes", async (t) => {
  const s = sandbox(t);
  const stuck = await s.agy("task", "DO_DENIED", { env: { FAKE_AGY_STUBBORN: "1" } });
  assert.match(stuck.out, /failed[\s\S]*without an answer/);
  assert.equal(s.calls().length, 7);
  assert.match((await s.agy("task", "DO_EMPTY")).out, /failed[\s\S]*empty answer/);
  assert.match((await s.agy("task", "DO_CRASH")).out, /failed[\s\S]*code 3[\s\S]*quota exhausted/);
});

test("review: structured, sorted, locations checked, output fenced", async (t) => {
  const s = sandbox(t);
  assert.match((await s.agy("review")).out, /nothing to review/);
  s.write("a.mjs", "export const add = (a, b) => a * b;\n");
  s.write("new.mjs", "export {};\n");
  s.write(".env.prod", "TOKEN=abc");
  const r = await s.agy("review", "check the maths");
  assert.match(r.out, /Verdict: needs-attention/);
  assert.ok(r.out.indexOf("Wrong operator") < r.out.indexOf("Minor"));
  assert.match(r.out, /a\.mjs:999.*the file has only/);
  assert.equal(r.out.match(/<\/agy-output>/g).length, 1);
  assert.match(r.out, /not sent to agy.*\.env\.prod/);
  const { text } = s.calls()[0];
  assert.ok(text.includes("a * b") && text.includes("new.mjs") && text.includes("check the maths"));
  assert.ok(!text.includes("TOKEN=abc"));
  assert.match((await s.agy("review", "--write x")).out, /never change files/);
  assert.match((await s.agy("review", "--base nope")).out, /unknown base ref/);
});

test("a large diff goes through a readable file, because agy cuts long messages", async (t) => {
  const s = sandbox(t);
  s.write("big.txt", "line of text\n".repeat(20000) + "THE_END\n");
  await s.agy("review");
  const [call] = s.calls();
  assert.ok(call.text.length < 20000);
  const file = call.text.match(/in this file: (.*)/)[1];
  assert.match(fs.readFileSync(file, "utf8"), /THE_END/);
  assert.deepEqual(settingsOf(call).permissions.allow, [`read_file(${path.dirname(file)})`]);
});

test("branch review uses the merge base", async (t) => {
  const s = sandbox(t);
  git(s.cwd, "checkout", "-qb", "feature");
  s.write("f.mjs", "export const f = 1;\n");
  git(s.cwd, "add", ".");
  git(s.cwd, "commit", "-qm", "feature");
  assert.match((await s.agy("review", "--base main")).out, /branch changes main\.\.\.HEAD/);
  assert.ok(s.calls()[0].text.includes("f.mjs"));
});

test("worktree jobs commit on their own branch and can be cleaned up", async (t) => {
  const s = sandbox(t);
  s.write("a.mjs", "dirty\n");
  assert.match((await s.agy("task", "--write --worktree DO_WRITE")).out, /Error:[\s\S]*--include-uncommitted/);
  const r = await s.agy("task", "--write --worktree --exclude-uncommitted DO_WRITE");
  const id = jobId(r.out);
  assert.match(r.out, /commit [0-9a-f]{10}/);
  assert.match(r.out, /nothing was merged/);
  assert.ok(!fs.existsSync(path.join(s.cwd, "made.txt")));
  assert.match(git(s.cwd, "show", "--stat", `agy/${id}`), /made\.txt/);
  assert.match((await s.agy("cleanup", id)).out, /Removed the worktree.*was kept/);
});

test("questions, and resuming with the same conversation and access", async (t) => {
  const s = sandbox(t);
  const r = await s.agy("task", "--write DO_ASK");
  assert.match(r.out, /needs_input/);
  const n = await s.agy("resume", `--job-id ${jobId(r.out)} use SQLite`);
  assert.match(n.out, /completed[\s\S]*keeps the write access/);
  const call = s.calls()[1];
  assert.equal(call.args[call.args.indexOf("--conversation") + 1], "11111111-2222-3333-4444-555555555555");
  assert.ok(settingsOf(call).permissions.allow.includes(`write_file(${s.cwd})`));
  await s.agy("resume", "--read-only and now only explain");
  assert.ok(settingsOf(s.calls()[2]).permissions.deny.includes("write_file(*)"));
});

test("research runs outside of the project", async (t) => {
  const s = sandbox(t);
  await s.agy("research", "what is new in node");
  const [call] = s.calls();
  assert.ok(!call.cwd.startsWith(s.cwd));
  assert.ok(!call.text.includes(s.cwd));
  assert.match((await s.agy("resume", "--write change it")).out, /never change files/);
});

test("background, one writer per folder, cancel stops the whole tree", async (t) => {
  const s = sandbox(t);
  const id = jobId((await s.agy("task", "--write --background DO_HANG")).out);
  for (let i = 0; i < 100 && !fs.existsSync(s.env.FAKE_AGY_PIDFILE); i++) await new Promise((r) => setTimeout(r, 100));
  const pid = Number(fs.readFileSync(s.env.FAKE_AGY_PIDFILE, "utf8"));
  process.kill(pid, 0);
  assert.match((await s.agy("task", "--write x")).out, /already writing/);
  const edit = (f) => s.hook("edit-guard-hook.mjs", { cwd: s.cwd, tool_input: { file_path: f } });
  assert.match((await edit("new/deep/file.txt")).out, /"ask"/);
  assert.equal((await edit("/etc/hosts")).out, "");
  assert.match((await s.agy("status")).out, new RegExp(`${id}.*running`));
  assert.match((await s.agy("cancel")).out, /^Cancelled/);
  assert.throws(() => process.kill(pid, 0));
  assert.match((await s.agy("status", id)).out, /cancelled/);
  assert.equal((await edit("a.mjs")).out, "");
});

test("timeouts are reported", async (t) => {
  const { runAgy } = await import("../plugins/agy/src/agy/run.mjs");
  const s = sandbox(t);
  const r = await runAgy({ binary: s.env.AGY_BIN, cwd: s.cwd, prompt: "DO_HANG", settings: {}, env: s.env, timeoutMs: 1500 });
  assert.equal(r.terminated, "timeout");
  assert.match(r.error, /timed out/);
});

test("review gate: off by default, blocks on findings, spends nothing without changes, gives up", async (t) => {
  const s = sandbox(t);
  const gate = (o = {}) => s.hook("stop-review-gate-hook.mjs", { cwd: s.cwd, ...o }).then((r) => r.out);
  s.write("a.mjs", "BUG\n");
  assert.equal(await gate(), "");
  assert.equal(s.calls().length, 0);
  await s.agy("setup", "--enable-review-gate");
  assert.equal(JSON.parse(await gate()).decision, "block");
  assert.equal(await gate({ stop_hook_active: true }), "");
  assert.equal(s.calls().length, 1);
  s.write("a.mjs", "BUG 2\n");
  assert.equal(JSON.parse(await gate({ stop_hook_active: true })).decision, "block");
  s.write("a.mjs", "BUG 3\n");
  assert.match(JSON.parse(await gate({ stop_hook_active: true })).systemMessage, /stopped after 2 rounds/);
  s.write("a.mjs", "fine\n");
  assert.equal(await gate(), "");
  s.write("a.mjs", "DO_CRASH\n");
  const failed = JSON.parse(await gate());
  assert.match(failed.systemMessage, /skipped/);
  assert.equal(failed.decision, undefined);
});

test("transfer sends only the visible conversation", async (t) => {
  const s = sandbox(t);
  const id = "abcdefab-1234-1234-1234-abcdefabcdef";
  const dir = path.join(s.dir, ".claude/projects/p");
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    { type: "user", message: { content: "Build a parser<system-reminder>CONFIDENTIAL</system-reminder>" } },
    { type: "assistant", message: { content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Parser half done" }, { type: "tool_use", input: { x: "TOOLDATA" } }] } },
  ];
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n"));
  const r = await s.agy("transfer", "", { env: { CLAUDE_CODE_SESSION_ID: id } });
  assert.match(r.out, /agy --conversation 1111/);
  const { text } = s.calls()[0];
  assert.ok(text.includes("Build a parser") && text.includes("Parser half done"));
  for (const no of ["CONFIDENTIAL", "hmm", "TOOLDATA"]) assert.ok(!text.includes(no), no);
});

test("setup, models, usage and bad input", async (t) => {
  const s = sandbox(t);
  const r = await s.agy("setup", "--model m-high --effort high --language 繁體中文");
  assert.match(r.out, /✅ agy 1\.5\.31[\s\S]*✅ signed in[\s\S]*model: m-high/);
  assert.ok(!r.out.includes("someone@"));
  await s.agy("task", "hi");
  assert.match(s.calls()[0].text, /繁體中文/);
  assert.match((await s.agy("setup", "--model default")).out, /model: default/);
  assert.match((await s.agy("setup", "--efort low")).out, /unknown option/);
  assert.match((await s.agy("task", "--effort silly x")).out, /--effort must be/);
  assert.match((await s.agy("task", "")).out, /describe what/);
  assert.match((await s.agy("models")).out, /\| m \| low, high \| Model \|/);
  assert.match((await s.agy("usage")).out, /74%/);
  assert.match((await s.agy("setup", "", { env: { AGY_BIN: "/nope" } })).out, /❌ agy was not found/);
  assert.match((await s.agy("task", "x", { env: { AGY_PLUGIN_DEPTH: "1" } })).out, /recursive/);
});
