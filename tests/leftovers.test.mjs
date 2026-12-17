import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { sandbox, settingsOf } from "./helpers.mjs";

const SRC = new URL("../plugins/agy/src/", import.meta.url).href;

/** A `ps` in front of the real one; `script` sees the original arguments. */
function fakePs(s, script) {
  const bin = path.join(s.dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const real = fs.existsSync("/bin/ps") ? "/bin/ps" : "/usr/bin/ps";
  fs.writeFileSync(path.join(bin, "ps"), `#!/bin/sh\nreal=${real}\ncase "$*" in *-A*) all=1 ;; *) all= ;; esac\n${script}\nexec $real "$@"\n`, { mode: 0o755 });
  return { PATH: `${bin}:${process.env.PATH}` };
}

/** Runs code in a process group of its own, so nothing here can reach the test runner. */
function isolated(s, code, env = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", `import { spawn } from "node:child_process"; import fs from "node:fs";
const { trackProcesses } = await import("${SRC}jobs/leftovers.mjs");
const wait = (ms) => new Promise((r) => setTimeout(r, ms)); const names = (l) => l.map((p) => p.command).sort();
${code}`], { cwd: s.dir, detached: true, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.on("close", () => resolve(JSON.parse(out)));
  });
}

test("a program in the group agy was started in is not touched", async (t) => {
  const r = await isolated(sandbox(t), `
const root = spawn("sh", ["-c", "sleep 40 & sleep 2"], { stdio: "ignore" });
const t = trackProcesses(root.pid, { jobId: null, cwd: "/nonexistent" });
const other = spawn("sleep", ["41"], { stdio: "ignore" });
await wait(3000);
const l = await t.finish();
console.log(JSON.stringify({ stopped: names(l.stopped), surviving: l.surviving.length, checked: l.checked, other: other.exitCode === null && other.signalCode === null }));
other.kill();`);
  assert.deepEqual(r, { stopped: ["sleep 40"], surviving: 0, checked: true, other: true });
});

test("a reused process group number does not make a program ours", async (t) => {
  const s = sandbox(t);
  // ps shows a child of agy in group 88888 first, and later another program there.
  const env = fakePs(s, `[ "$all" ] && [ -e "${s.dir}/phase" ] && { $real "$@" | awk -v phase="$(cat "${s.dir}/phase")" -v root="$(cat "${s.dir}/root")" -v other="$(cat "${s.dir}/other")" '
    phase == 2 && $1 == other { sub(/^ *[0-9]+ +[0-9]+ +[0-9]+/, $1 " 1 88888") } { print }
    phase == 1 && $1 == root { sub(/^ *[0-9]+ +[0-9]+ +[0-9]+/, "99998 " root " 88888"); print }'; exit; }`);
  const run = (pause) => isolated(s, `
fs.rmSync("phase", { force: true });
const root = spawn("sleep", ["30"], { stdio: "ignore" }); const other = spawn("sleep", ["41"], { stdio: "ignore", detached: true });
fs.writeFileSync("root", String(root.pid)); fs.writeFileSync("other", String(other.pid)); fs.writeFileSync("phase", "1");
const t = trackProcesses(root.pid, { jobId: null, cwd: "/nonexistent", groupMs: 900 });
await wait(400);
fs.writeFileSync("phase", "0"); await wait(${pause}); fs.writeFileSync("phase", "2");
root.kill();
const l = await t.finish();
console.log(JSON.stringify({ stopped: names(l.stopped) }));
other.kill();`, env);
  assert.deepEqual(await run(1500), { stopped: [] });
  assert.deepEqual(await run(0), { stopped: ["sleep 41"] }, "within the window the group still counts");
});

test("a process that cannot be stopped is not reported as stopped", async (t) => {
  const s = sandbox(t);
  // Process 99998 does not react to signals because only ps knows it; pid 1 stands in for "alive".
  const env = fakePs(s, `[ "$all" ] && [ -e "${s.dir}/root" ] && { $real "$@"; $real "$@" | awk -v root="$(cat "${s.dir}/root")" '$1 == ENVIRON["SELF"] { sub(/^ *[0-9]+ +[0-9]+ +[0-9]+/, "99998 " root " 99998"); print; exit }'; exit; }`);
  const r = await isolated(s, `
process.env.SELF = String(process.pid);
const root = spawn("true"); fs.writeFileSync("root", String(root.pid));
const { trackProcesses: track } = await import("${SRC}jobs/leftovers.mjs?self");
const t = track(root.pid, { jobId: null, cwd: "/nonexistent" });
await wait(500);
const l = await t.finish();
console.log(JSON.stringify({ stopped: l.stopped.length, surviving: l.surviving.map((p) => p.pid) }));`, env);
  assert.deepEqual(r, { stopped: 0, surviving: [99998] });
});

test("a failed process check makes a write job fail, and nothing is committed", async (t) => {
  const s = sandbox(t);
  const env = fakePs(s, `[ "$all" ] && exit 1`);
  const r = await s.agy("task", "--write --worktree DO_WRITE", { env });
  assert.match(r.out, /failed[\s\S]*could not be checked whether agy left processes/);
  assert.match(r.out, /left uncommitted/);
  assert.match((await s.agy("task", "hi", { env })).out, /completed/, "read-only jobs run no commands");
});

test("cancelling works without ps", async (t) => {
  const s = sandbox(t);
  const r = await isolated(s, `
const { runAgy } = await import("${SRC}agy/run.mjs");
const ac = new AbortController(); setTimeout(() => ac.abort(), 500);
const o = await runAgy({ binary: "${s.dir}/hang", cwd: "${s.cwd}", prompt: "x", settings: {}, env: process.env, timeoutMs: 60000, signal: ac.signal });
console.log(JSON.stringify({ t: o.terminated, checked: o.leftovers.checked }));`, (fs.writeFileSync(path.join(s.dir, "hang"), "#!/bin/sh\nexec sleep 50\n", { mode: 0o755 }), fakePs(s, "exit 1")));
  assert.deepEqual(r, { t: "cancelled", checked: false });
});

test("a lock is kept while its owner cannot be inspected", async (t) => {
  const s = sandbox(t);
  const holder = spawn("sleep", ["60"]);
  t.after(() => holder.kill());
  const code = `const { withLock } = await import("${SRC}util/fs.mjs"); fs.mkdirSync("lock", { mode: 0o700, recursive: true });
fs.writeFileSync("lock/1", JSON.stringify({ pid: ${holder.pid}, at: Date.now() - 6000 }));
console.log(JSON.stringify(await withLock("lock", () => "taken", { timeoutMs: 700 }).catch(() => "kept")));`;
  assert.equal(await isolated(s, code, fakePs(s, "exit 1")), "kept");
});

test("folders that cannot be listed are blocked", { skip: process.getuid?.() === 0 }, async (t) => {
  const s = sandbox(t);
  s.write("closed/.env", "K=1");
  fs.chmodSync(path.join(s.cwd, "closed"), 0o311);
  const r = await s.agy("task", "hi");
  fs.chmodSync(path.join(s.cwd, "closed"), 0o755); // or the cleanup fails
  assert.ok(settingsOf(s.calls()[0]).permissions.deny.includes(`read_file(${s.cwd}/closed)`));
  assert.match(r.out, /could not be checked for credentials: closed/);
});

test("a relative Google credentials path protects the right file", async (t) => {
  const s = sandbox(t);
  s.write("google-auth.json", "{}");
  await s.agy("task", "--write hi", { env: { GOOGLE_APPLICATION_CREDENTIALS: "./google-auth.json" } });
  const [c] = s.calls();
  assert.ok(settingsOf(c).permissions.deny.includes(`read_file(${s.cwd}/google-auth.json)`));
  assert.ok([undefined, `${s.cwd}/google-auth.json`].includes(c.env.GOOGLE_APPLICATION_CREDENTIALS));
});

test("--scope needs a complete comparison of ignored files", async (t) => {
  const s = sandbox(t);
  s.write(".gitignore", "data/\n");
  s.write("src/x.mjs", "");
  for (let i = 0; i < 20050; i++) (i || s.write("data/0", ""), fs.writeFileSync(path.join(s.cwd, "data", String(i)), ""));
  assert.match((await s.agy("task", "--write --scope src hi")).out, /failed[\s\S]*ignores too many files/);
  assert.equal(s.calls().length, 0);
  assert.match((await s.agy("task", "--write hi")).out, /completed[\s\S]*may be missing here/);
});
