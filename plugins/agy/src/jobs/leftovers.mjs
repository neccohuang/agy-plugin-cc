// @ts-check
// Finds processes that outlive an agy run. agy starts every command in its own
// process group and the shell is gone at once, so a background process hangs
// below PID 1 and its parents say nothing. Evidence that it is ours:
//   - it was seen below agy while agy ran, or in a process group with such a
//     process; never the group agy itself was started in, which others share
//   - the job id is in its environment, or in that of a member of its group
//     (macOS hides the environment of system programs such as sleep)
// Anything else that only looks related is reported, never stopped.
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import { terminateIdentities } from "./process.mjs";

/** @typedef {{ pid: number, ppid: number, pgid: number, uid: number, started: string, command: string }} Proc */

const PS = ["-A", "-ww", "-o", "pid=,ppid=,pgid=,uid=,stat=,lstart=,command="];
const ENV = { ...process.env, LC_ALL: "C" };

/** Without zombies: they cannot write any more. @param {string} out @returns {Proc[]} */
function parse(out) {
  return out.split("\n").flatMap((l) => {
    const m = l.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/);
    return m && !m[5].startsWith("Z") ? [{ pid: +m[1], ppid: +m[2], pgid: +m[3], uid: +m[4], started: m[6], command: m[7] }] : [];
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

/** @returns {Proc[]|null} null when ps failed, which must not look like "nothing is running" */
function snapshot() {
  for (let i = 0; i < 3; i++) {
    const r = spawnSync("ps", PS, { encoding: "utf8", env: ENV, maxBuffer: 32 * 1024 * 1024 });
    const list = r.status === 0 ? parse(r.stdout) : [];
    if (list.some((p) => p.pid === process.pid)) return list;
  }
  return null;
}

/** @typedef {{ stopped: Proc[], uncertain: Proc[], surviving: Proc[], checked: boolean }} Leftovers */

/**
 * @param {number} root pid of agy
 * @param {{ jobId: string|null, cwd: string }} o
 */
export function trackProcesses(root, { jobId, cwd }) {
  const startedAt = Date.now();
  /** @type {Set<string>} */
  const seen = new Set();
  /** Process groups that were ours once. The number may belong to others by now, so this alone proves nothing. @type {Set<number>} */
  const pastGroups = new Set();
  let busyUntil = 0;
  let stopped = false;
  /** @type {NodeJS.Timeout|undefined} */
  let timer;

  /** @param {Proc[]} list @returns {number} the group agy was started in; others share it, so it proves nothing */
  const sharedGroup = (list) => list.find((p) => p.pid === process.pid)?.pgid ?? -1;

  const note = (/** @type {Proc[]} */ list) => {
    const shared = sharedGroup(list);
    if (shared === -1) return; // incomplete
    const ours = new Set([root]);
    // A group number cannot be reused while a process of ours is in the group.
    const groups = new Set();
    const add = (/** @type {Proc} */ p) => {
      ours.add(p.pid);
      if (p.pgid !== shared) groups.add(p.pgid);
    };
    for (const p of list) if (seen.has(key(p))) add(p);
    for (let size = 0; size !== ours.size; ) {
      size = ours.size;
      for (const p of list) if (!ours.has(p.pid) && (ours.has(p.ppid) || groups.has(p.pgid))) add(p);
    }
    for (const p of list) if (ours.has(p.pid) && p.pid !== root) seen.add(key(p));
    for (const g of groups) pastGroups.add(g);
  };
  const tick = () => {
    if (stopped) return;
    execFile("ps", PS, { env: ENV, maxBuffer: 32 * 1024 * 1024 }, (err, out) => {
      if (!err && !stopped) note(parse(out));
      if (!stopped) {
        clearTimeout(timer); // another look may have been started meanwhile
        timer = setTimeout(tick, Date.now() < busyUntil ? 60 : 1000);
      }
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
     * @returns {Promise<Leftovers>} surviving: ours, but could not be stopped
     */
    async finish() {
      stopped = true;
      clearTimeout(timer);
      /** @type {Map<string, Proc>} */
      const ended = new Map();
      /** @type {Proc[]} */
      let uncertain = [];
      // Repeated, because a process may start others while it is being stopped.
      for (let round = 0; ; round++) {
        const list = snapshot();
        if (!list) return { stopped: [], uncertain: [...ended.values()], surviving: [], checked: false };
        note(list);
        const shared = sharedGroup(list);
        const mine = list.filter((p) => p.pid !== process.pid && p.pid !== root && p.uid === process.getuid?.() && Date.parse(p.started) >= startedAt - 2000);
        const candidates = mine.filter((p) => seen.has(key(p)) || pastGroups.has(p.pgid) || p.ppid === 1);
        const marked = candidates.filter((p) => jobId && hasMarker(p.pid, `AGY_PLUGIN_JOB_ID=${jobId}`));
        const markedGroups = new Set(marked.map((p) => p.pgid).filter((g) => g !== shared));
        const ours = mine.filter((p) => seen.has(key(p)) || marked.includes(p) || markedGroups.has(p.pgid));
        uncertain = candidates.filter((p) => !ours.includes(p) && !list.some((q) => q.pid === p.pgid && q.pid !== p.pid) && isInside(cwdOf(p.pid), cwd));
        if (!ours.length || round === 4) {
          const left = new Set(ours.map(key));
          return { stopped: [...ended.values()].filter((p) => !left.has(key(p))), uncertain, surviving: ours, checked: true };
        }
        for (const p of ours) ended.set(key(p), p);
        await terminateIdentities(ours, 3000);
      }
    },
  };
}

/**
 * Looks again for what a finished job may have left, when nobody could look at
 * its end. Nothing is stopped here.
 * @param {{ job_id: string, working_directory: string, created_at: string, started_at?: string, finished_at?: string }} job
 * @returns {Proc[]|null} null: still not possible to tell
 */
export function leftoversOf(job) {
  const list = snapshot();
  if (!list) return null;
  const since = Date.parse(job.started_at ?? job.created_at) - 2000;
  const until = Date.parse(job.finished_at ?? "") + 2000;
  const mine = list.filter((p) => p.pid !== process.pid && p.uid === process.getuid?.() && Date.parse(p.started) >= since);
  const marker = `AGY_PLUGIN_JOB_ID=${job.job_id}`;
  /** @type {Set<number>} */
  let marked;
  if (process.platform === "linux") marked = new Set(mine.filter((p) => hasMarker(p.pid, marker)).map((p) => p.pid));
  else {
    const r = spawnSync("ps", ["-A", "-E", "-ww", "-o", "pid=,command="], { encoding: "utf8", env: ENV, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) return null;
    marked = new Set(r.stdout.split("\n").filter((l) => l.split(/\s/).includes(marker)).map((l) => Number.parseInt(l, 10)));
  }
  // A marked process may have started others after the job ended. Without the
  // marker, later ones are more likely the user's own.
  return mine.filter((p) => marked.has(p.pid) || (p.ppid === 1 && Date.parse(p.started) <= until && isInside(cwdOf(p.pid), job.working_directory)));
}

/** @param {string|null} dir @param {string} root */
function isInside(dir, root) {
  return !!dir && (dir === root || dir.startsWith(`${root}/`));
}
