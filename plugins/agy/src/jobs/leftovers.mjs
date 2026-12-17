// @ts-check
// Finds processes that outlive an agy run. agy starts every command in its own
// process group and the shell is gone at once, so a background process hangs
// below PID 1 and its parents say nothing. Evidence that it is ours:
//   - it, or its process group, was seen below agy while agy ran
//   - the job id is in its environment, or in that of a member of its group
//     (macOS hides the environment of system programs such as sleep)
// Anything else that only looks related is reported, never stopped.
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import { terminateIdentities } from "./process.mjs";

/** @typedef {{ pid: number, ppid: number, pgid: number, uid: number, started: string, command: string }} Proc */

const PS = ["-A", "-ww", "-o", "pid=,ppid=,pgid=,uid=,lstart=,command="];
const ENV = { ...process.env, LC_ALL: "C" };

/** @param {string} out @returns {Proc[]} */
function parse(out) {
  return out.split("\n").flatMap((l) => {
    const m = l.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/);
    return m ? [{ pid: +m[1], ppid: +m[2], pgid: +m[3], uid: +m[4], started: m[5], command: m[6] }] : [];
  });
}
const key = (/** @type {Proc} */ p) => `${p.pid} ${p.started}`;

/** @param {number} pid */
function hasMarker(pid, /** @type {string} */ marker) {
  // Compared in memory only; never logged.
  try {
    if (process.platform === "linux") return fs.readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").includes(marker);
  } catch {
    return false;
  }
  const r = spawnSync("ps", ["-E", "-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", env: ENV });
  return r.status === 0 && r.stdout.split(/\s/).includes(marker);
}

/** @param {number} pid @returns {string|null} */
function cwdOf(pid) {
  try {
    if (process.platform === "linux") return fs.readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
  const r = spawnSync("lsof", ["-a", "-d", "cwd", "-p", String(pid), "-Fn"], { encoding: "utf8", timeout: 5000 });
  return r.stdout?.split("\n").find((l) => l.startsWith("n"))?.slice(1) ?? null;
}

/**
 * @param {number} root pid of agy
 * @param {{ jobId: string|null, cwd: string }} o
 */
export function trackProcesses(root, { jobId, cwd }) {
  const startedAt = Date.now();
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {Map<number, number>} process group -> last time it was seen below agy */
  const groups = new Map();
  let busyUntil = 0;
  let stopped = false;
  /** @type {NodeJS.Timeout|undefined} */
  let timer;

  const note = (/** @type {Proc[]} */ list) => {
    const below = new Set([root]);
    for (const p of list) if (seen.has(key(p))) below.add(p.pid);
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of list) if (!below.has(p.pid) && below.has(p.ppid)) grew = !!below.add(p.pid);
    }
    const own = list.find((p) => p.pid === root)?.pgid ?? -1;
    for (const p of list) {
      if (!below.has(p.pid) || p.pid === root) continue;
      seen.add(key(p));
      // agy's own group is shared with this worker.
      if (p.pgid !== own) groups.set(p.pgid, Date.now());
    }
  };
  const tick = () => {
    if (stopped) return;
    execFile("ps", PS, { env: ENV, maxBuffer: 32 * 1024 * 1024 }, (err, out) => {
      if (!err && !stopped) note(parse(out));
      if (!stopped) timer = setTimeout(tick, Date.now() < busyUntil ? 60 : 1000);
    });
  };
  tick();

  return {
    /** A command is about to start: look closely for a moment. */
    commandStarted() {
      busyUntil = Date.now() + 3000;
      clearTimeout(timer);
      tick();
    },
    /**
     * Stops what is provably ours. Call after agy has ended.
     * @returns {Promise<{ stopped: Proc[], uncertain: Proc[] }>}
     */
    async finish() {
      stopped = true;
      clearTimeout(timer);
      /** @type {Map<string, Proc>} */
      const ended = new Map();
      /** @type {Proc[]} */
      let uncertain = [];
      // Repeated, because a process may start others while it is being stopped.
      for (let round = 0; round < 4; round++) {
        const r = spawnSync("ps", PS, { encoding: "utf8", env: ENV, maxBuffer: 32 * 1024 * 1024 });
        const list = parse(r.stdout ?? "");
        note(list);
        const mine = list.filter((p) => p.pid !== process.pid && p.pid !== root && p.uid === process.getuid?.() && Date.parse(p.started) >= startedAt - 2000);
        const candidates = mine.filter((p) => seen.has(key(p)) || groups.has(p.pgid) || p.ppid === 1);
        const marked = new Set(candidates.filter((p) => jobId && hasMarker(p.pid, `AGY_PLUGIN_JOB_ID=${jobId}`)).map((p) => p.pgid));
        const ours = mine.filter((p) => seen.has(key(p)) || groups.has(p.pgid) || marked.has(p.pgid));
        uncertain = candidates.filter((p) => !ours.includes(p) && !list.some((q) => q.pid === p.pgid && q.pid !== p.pid) && isInside(cwdOf(p.pid), cwd));
        if (!ours.length) break;
        for (const p of ours) ended.set(key(p), p);
        await terminateIdentities(ours, 3000);
      }
      return { stopped: [...ended.values()], uncertain };
    },
  };
}

/** @param {string|null} dir @param {string} root */
function isInside(dir, root) {
  return !!dir && (dir === root || dir.startsWith(`${root}/`));
}
