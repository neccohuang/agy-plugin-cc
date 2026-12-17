import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const SCRIPTS = path.join(here, "../plugins/agy/scripts");

export function git(cwd, ...args) {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
}

/** A temporary project with its own plugin state and the fake agy. */
export function sandbox(t, { repo = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-test-")));
  const cwd = path.join(dir, "proj");
  fs.mkdirSync(cwd);
  if (repo) {
    git(cwd, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(cwd, "a.mjs"), "export const add = (a, b) => a - b;\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "init");
  }
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: os.tmpdir(), AGY_PLUGIN_HOME: path.join(dir, "state"), AGY_BIN: path.join(here, "fixtures/fake-agy.mjs"), FAKE_AGY_LOG: path.join(dir, "log.ndjson"), FAKE_AGY_PIDFILE: path.join(dir, "pid"), SECRET_TOKEN: "do-not-pass" };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const exec = (script, args, input, o = {}) =>
    new Promise((resolve) => {
      const c = spawn(process.execPath, [path.join(SCRIPTS, script), ...args], { cwd: o.cwd ?? cwd, env: { ...env, ...o.env } });
      let out = "";
      c.stdout.on("data", (d) => (out += d));
      c.stderr.on("data", (d) => (out += d));
      c.on("close", (code) => resolve({ code, out: out.trim() }));
      c.stdin.end(input);
    });
  return {
    dir, cwd, env,
    agy: (command, input = "", o) => exec("agy-companion.mjs", [command, ...(o?.args ?? []), "--args-stdin"], input, o),
    hook: (script, input, o) => exec(script, [], JSON.stringify(input), o),
    write: (f, s) => (fs.mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true }), fs.writeFileSync(path.join(cwd, f), s)),
    read: (f) => fs.readFileSync(path.join(cwd, f), "utf8"),
    calls: () => (fs.existsSync(env.FAKE_AGY_LOG) ? fs.readFileSync(env.FAKE_AGY_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []),
  };
}
export const jobId = (out) => out.match(/job-[a-z0-9]+-[a-f0-9]{4}/)?.[0];
export const settingsOf = (call) => JSON.parse(call.args[call.args.indexOf("--settings") + 1]);
