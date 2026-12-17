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
 * @param {{ jobId: string|null, cwd: string, groupMs?: number }} o
 *   groupMs: how long a process group without a known member still counts as ours
 */
export function trackProcesses(root, { jobId, cwd, groupMs = 5000 }) {
  const startedAt = Date.now();
  /** @type {Set<string>} */
  const seen = new Set();
  /**
   * Process group -> last time a process known to be ours was in it. The number
   * cannot be given to anyone else while such a process lives, but later it can.
   * @type {Map<number, number>}
   */
  const groups = new Map();
  let busyUntil = 0;
  let stopped = false;
  /** @type {NodeJS.Timeout|undefined} */
  let timer;

  /** @param {Proc[]} list @returns {number} the group agy was started in; others share it, so it proves nothing */
  const sharedGroup = (list) => list.find((p) => p.pid === process.pid)?.pgid ?? -1;

  const note = (/** @type {Proc[]} */ list) => {
    const now = Date.now();
    const shared = sharedGroup(list);
    if (shared === -1) return; // incomplete
    for (const p of list) if (p.pgid !== shared && now - (groups.get(p.pgid) ?? 0) < groupMs) seen.add(key(p));
    const below = new Set([root]);
    for (const p of list) if (seen.has(key(p))) below.add(p.pid);
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of list) if (!below.has(p.pid) && below.has(p.ppid)) grew = !!below.add(p.pid);
    }
    for (const p of list) {
      if (!below.has(p.pid) || p.pid === root) continue;
      seen.add(key(p));
      if (p.pgid !== shared) groups.set(p.pgid, now);
    }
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
        const candidates = mine.filter((p) => seen.has(key(p)) || groups.has(p.pgid) || p.ppid === 1);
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

/** @param {string|null} dir @param {string} root */
function isInside(dir, root) {
  return !!dir && (dir === root || dir.startsWith(`${root}/`));
}
