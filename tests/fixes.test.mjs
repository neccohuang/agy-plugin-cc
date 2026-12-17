import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { git, jobId, sandbox, settingsOf } from "./helpers.mjs";

const SRC = new URL("../plugins/agy/src/", import.meta.url);
const load = (f) => import(new URL(f, SRC));
const denies = (call, p) => settingsOf(call).permissions.deny.includes(`read_file(${p})`);

test("secrets are found in ignored folders, projects without git and packages", async (t) => {
  const s = sandbox(t);
  s.write(".gitignore", "private/\nnode_modules/\n");
  for (const f of ["private/deep/.env", "node_modules/p/.npmrc", "node_modules/p/test.pem", ".env.example"]) s.write(f, "x");
  await s.agy("task", "hi");
  const [c] = s.calls();
  assert.ok(denies(c, `${s.cwd}/private/deep/.env`) && denies(c, `${s.cwd}/node_modules/p/.npmrc`));
  assert.ok(!denies(c, `${s.cwd}/node_modules/p/test.pem`) && !denies(c, `${s.cwd}/.env.example`));
  const n = sandbox(t, { repo: false });
  n.write("config/.env", "x");
  await n.agy("task", "hi");
  assert.ok(denies(n.calls()[0], `${n.cwd}/config/.env`));
});

test("secret discovery never gives an incomplete answer", async (t) => {
  const { secretFiles } = await load("util/secrets.mjs");
  const s = sandbox(t);
  for (let i = 0; i < 20; i++) s.write(`certs/k${i}.pem`, "x");
  assert.ok(secretFiles(s.cwd, { maxRules: 10 }).paths.includes(`${s.cwd}/certs`));
  for (let i = 0; i < 20; i++) s.write(`d${i}/k.pem`, "x");
  assert.throws(() => secretFiles(s.cwd, { maxRules: 10 }), /too many/);
  assert.throws(() => secretFiles(s.cwd, { budgetMs: -1 }), /could not be searched/);
});

test("git is only blocked for write jobs when its history holds a secret", async (t) => {
  const s = sandbox(t);
  await s.agy("task", "--write hi");
  assert.ok(!denies(s.calls()[0], `${s.cwd}/.git`));
  // Committed, then the branch, the reflog and the index forget about it.
  git(s.cwd, "checkout", "-qb", "tmp");
  s.write(".env", "K=1");
  git(s.cwd, "add", "-f", ".env");
  git(s.cwd, "commit", "-qm", "oops");
  git(s.cwd, "checkout", "-q", "main");
  git(s.cwd, "branch", "-qD", "tmp");
  git(s.cwd, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all");
  const r = await s.agy("task", "--write hi");
  assert.match(r.out, /git commands.*blocked.*history contains \.env/);
  assert.ok(denies(s.calls()[1], `${s.cwd}/.git`));
  const w = await s.agy("task", "--write --worktree --exclude-uncommitted hi");
  assert.match(w.out, /completed/);
  assert.ok(denies(s.calls()[2], `${s.cwd}/.git`), "a worktree must not reach the main repository");
});

test("staged secrets count, and a failed check blocks git", async (t) => {
  const { secretInHistory } = await load("util/secrets.mjs");
  const s = sandbox(t);
  assert.equal(await secretInHistory(s.cwd), null);
  assert.match(await secretInHistory(s.cwd, { timeoutMs: 0 }), /could not be checked/);
  s.write("server.key", "x");
  git(s.cwd, "add", "server.key");
  assert.match(await secretInHistory(s.cwd), /server\.key/);
});

test("uncommitted secrets are not copied into the worktree branch", async (t) => {
  const s = sandbox(t);
  s.write(".env", "OLD=1");
  git(s.cwd, "add", "-f", ".env");
  git(s.cwd, "commit", "-qm", "env");
  s.write(".env", "NEWSECRET=1");
  s.write("other.key", "NEWSECRET");
  s.write("a.mjs", "changed\n");
  const r = await s.agy("task", "--write --worktree --include-uncommitted DO_WRITE");
  assert.match(r.out, /not copied to the worktree.*\.env/);
  const branch = `agy/${jobId(r.out)}`;
  assert.match(git(s.cwd, "show", `${branch}:.env`), /OLD/);
  assert.match(git(s.cwd, "show", `${branch}:a.mjs`), /changed/);
  assert.doesNotMatch(git(s.cwd, "log", "-p", branch), /NEWSECRET/);
});

test("only secrets are uncommitted: the worktree still works", async (t) => {
  const s = sandbox(t);
  s.write("other.key", "x");
  assert.match((await s.agy("task", "--write --worktree --include-uncommitted DO_WRITE")).out, /completed/);
});

test("a resumed job does not commit what was rejected before", async (t) => {
  const s = sandbox(t);
  const first = await s.agy("task", "--write --worktree DO_PROTECTED");
  assert.match(first.out, /failed/);
  const id = jobId(first.out);
  const r = await s.agy("resume", `--job-id ${id} DO_WRITE`);
  assert.match(r.out, /nothing was committed.*\.github/);
  assert.doesNotMatch(git(s.cwd, "log", "--name-only", `agy/${id}`), /workflows|made\.txt/);
});

test("processes left behind are stopped, or reported when unsure", async (t) => {
  const s = sandbox(t);
  const r = await s.agy("task", "--write DO_LEFTOVER");
  const [node, sleep] = fs.readFileSync(s.env.FAKE_AGY_PIDFILE, "utf8").trim().split("\n").map(Number);
  t.after(() => { try { process.kill(sleep); } catch {} });
  assert.match(r.out, /completed/);
  assert.throws(() => process.kill(node, 0), "node carries the job id and must be gone");
  let alive = true;
  try { process.kill(sleep, 0); } catch { alive = false; }
  if (alive) {
    assert.match(r.out, new RegExp(`still running; check them yourself: .*${sleep}`));
    assert.match((await s.agy("task", "--write x")).out, /could still write/);
  } else assert.match(r.out, /stopped \d process.*sleep 61/);
});

test("unrelated processes in the same folder are never stopped", async (t) => {
  const s = sandbox(t);
  const pidfile = path.join(s.dir, "mine");
  setTimeout(() => spawnSync("sh", ["-c", `(exec node -e "setTimeout(()=>{},60000)") >/dev/null 2>&1 & echo $! > ${pidfile}`], { cwd: s.cwd, detached: true }), 250);
  await s.agy("task", "--write DO_DENIED");
  const pid = Number(fs.readFileSync(pidfile, "utf8"));
  process.kill(pid, 0);
  process.kill(pid);
});

test("an unanswered recovery is a failure", async (t) => {
  const s = sandbox(t);
  assert.match((await s.agy("task", "DO_QUIT")).out, /failed[\s\S]*ended without an answer/);
});

test("ignored files are reported and count for the scope", async (t) => {
  const s = sandbox(t);
  s.write(".gitignore", "made.txt\nnode_modules/\n");
  s.write("node_modules/x.js", "");
  s.write("src/x.mjs", "");
  const r = await s.agy("task", "--write DO_WRITE");
  assert.match(r.out, /completed[\s\S]*ignored by git: made\.txt[\s\S]*not checked: node_modules/);
  assert.match((await s.agy("task", "--write --scope src DO_WRITE")).out, /failed[\s\S]*outside the allowed area.*made\.txt/);
});

test("an abandoned queued job does not block edits", async (t) => {
  const s = sandbox(t);
  const job = (created_at) => {
    const d = path.join(s.env.AGY_PLUGIN_HOME, "jobs/job-abcdefgh-0000");
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "job.json"), JSON.stringify({ job_id: "job-abcdefgh-0000", status: "queued", permission_mode: "write", working_directory: s.cwd, created_at }));
    return s.hook("edit-guard-hook.mjs", { cwd: s.cwd, tool_input: { file_path: "a.mjs" } });
  };
  assert.match((await job(new Date().toISOString())).out, /"ask"/);
  assert.equal((await job("2026-01-01T00:00:00Z")).out, "");
});

test("write jobs do not hand an API key to commands", async (t) => {
  const s = sandbox(t);
  const key = { GEMINI_API_KEY: "AIzaTEST" };
  await s.agy("task", "--write hi", { env: key });
  assert.equal(s.calls()[0].env.GEMINI_API_KEY, undefined);
  await s.agy("task", "hi", { env: key });
  assert.equal(s.calls()[1].env.GEMINI_API_KEY, "AIzaTEST");
  const out = { ...key, FAKE_AGY_SIGNED_OUT: "1" };
  assert.match((await s.agy("task", "--write hi", { env: out })).out, /failed[\s\S]*only authenticated by GEMINI_API_KEY/);
  assert.equal(s.calls().length, 2);
  await s.agy("setup", "--allow-key-in-write-jobs");
  assert.match((await s.agy("task", "--write hi", { env: out })).out, /completed[\s\S]*could read GEMINI_API_KEY/);
  const p = await s.agy("task", "--write hi", { env: { HTTPS_PROXY: "http://u:pw@proxy:1" } });
  assert.match(p.out, /password in your proxy/);
  assert.equal(s.calls()[3].env.HTTPS_PROXY, "http://u:pw@proxy:1");
});

test("the lock has one holder, also when many find it abandoned", async (t) => {
  const s = sandbox(t);
  const dir = path.join(s.dir, "lock");
  const file = path.join(s.dir, "count");
  fs.mkdirSync(dir);
  const dead = spawnSync("true").pid;
  fs.writeFileSync(path.join(dir, "7"), JSON.stringify({ pid: dead, at: Date.now() }));
  fs.writeFileSync(file, "0");
  const code = `const {withLock}=await import(${JSON.stringify(new URL("util/fs.mjs", SRC).href)});const fs=await import("node:fs");
for(let i=0;i<8;i++)await withLock(${JSON.stringify(dir)},async()=>{const n=+fs.readFileSync(${JSON.stringify(file)},"utf8");await new Promise(r=>setTimeout(r,3));fs.writeFileSync(${JSON.stringify(file)},String(n+1))},{timeoutMs:60000});`;
  const codes = await Promise.all(Array.from({ length: 10 }, () => new Promise((r) => spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "inherit" }).on("close", r))));
  assert.deepEqual(codes, Array(10).fill(0));
  assert.equal(fs.readFileSync(file, "utf8"), "80");
});

test("model and effort: what was asked for now wins", async (t) => {
  const s = sandbox(t);
  const used = () => { const a = s.calls().at(-1).args; return ["--model", "--effort"].map((k) => (a.includes(k) ? a[a.indexOf(k) + 1] : null)); };
  await s.agy("setup", "--model m-low");
  await s.agy("task", "--effort high hi");
  assert.deepEqual(used(), ["m", "high"]);
  const first = await s.agy("task", "hi");
  assert.deepEqual(used(), ["m-low", null]);
  await s.agy("setup", "--effort high");
  assert.deepEqual((await s.agy("setup", "")).out.match(/- (model|effort): .*/g), ["- model: m", "- effort: high"]);
  await s.agy("resume", `--job-id ${jobId(first.out)} more`);
  assert.deepEqual(used(), ["m-low", null], "a resumed job keeps its own choice");
  await s.agy("task", "--model m-low hi");
  assert.deepEqual(used(), ["m-low", null]);
  await s.agy("task", "--model other hi");
  assert.deepEqual(used(), ["other", "high"]);
  const n = s.calls().length;
  const bad = await s.agy("task", "--model m-low --effort high hi");
  assert.match(bad.out + bad.err, /Use --model "m" --effort high/);
  assert.equal(s.calls().length, n);
});

test("setup warns about defaults agy would refuse", async (t) => {
  const s = sandbox(t);
  assert.match((await s.agy("setup", "--model m --effort max")).out, /m does not support effort max \(available: low, high\)/);
  assert.match((await s.agy("setup", "--model nope --effort default")).out, /nope is not in the list/);
  assert.doesNotMatch((await s.agy("setup", "--model m-high")).out, /⚠/);
  assert.doesNotMatch((await s.agy("setup", "--model default --effort low")).out, /⚠/);
});
