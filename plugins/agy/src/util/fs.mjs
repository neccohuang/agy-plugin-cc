// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

/** Root directory for all plugin state. Never inside a repository. */
export function pluginHome() {
  if (process.env.AGY_PLUGIN_HOME) return path.resolve(process.env.AGY_PLUGIN_HOME);
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), ".config");
  return path.join(base, "agy-plugin");
}

/** mkdir -p with 0700 and tighten an existing dir we own. */
export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) throw new Error(`refusing to use symlinked state directory: ${dir}`);
    if ((st.mode & 0o077) !== 0 && st.uid === process.getuid?.()) fs.chmodSync(dir, 0o700);
  } catch (err) {
    if (/symlinked/.test(String(err))) throw err;
  }
  return dir;
}

/** Atomic write (tmp file + rename) with 0600 permissions. */
export function writeFileAtomic(file, data) {
  ensurePrivateDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export function writeJsonAtomic(file, value) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (/** @type {any} */ (err).code === "ENOENT") return fallback;
    throw new Error(`cannot parse ${file}: ${/** @type {Error} */ (err).message}`);
  }
}

export function appendPrivate(file, line) {
  ensurePrivateDir(path.dirname(file));
  fs.appendFileSync(file, line, { mode: 0o600 });
}

/**
 * Cross-process mutex without ever deleting a lock someone may hold. Each
 * holder owns a numbered file; the highest number is the current one. When it
 * is free or its owner is gone, the next number is created, which only one
 * process can do.
 * @template T
 * @param {string} dir @param {() => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withLock(dir, fn, { timeoutMs = 15000 } = {}) {
  ensurePrivateDir(dir);
  const numbers = () => fs.readdirSync(dir).filter((n) => /^\d+$/.test(n)).map(Number).sort((a, b) => b - a);
  const start = Date.now();
  let mine = 0;
  for (;;) {
    const top = numbers()[0] ?? 0;
    if (!top || (await isFree(path.join(dir, String(top))))) {
      const tmp = path.join(dir, `tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 });
      try {
        fs.linkSync(tmp, path.join(dir, String(top + 1))); // fails if it exists; never half written
        mine = top + 1;
      } catch (err) {
        if (/** @type {any} */ (err).code !== "EEXIST") throw err;
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      // We may have looked long ago: a higher number means we are too late.
      if (mine && numbers()[0] === mine) break;
      if (mine) fs.rmSync(path.join(dir, String(mine)), { force: true });
      mine = 0;
    }
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for lock ${dir}`);
    await new Promise((r) => setTimeout(r, 20 + Math.random() * 80));
  }
  try {
    // Old numbers stay for a while, so a slow reader still sees the order.
    for (const n of numbers()) if (n < mine - 50) fs.rmSync(path.join(dir, String(n)), { force: true });
    return await fn();
  } finally {
    writeFileAtomic(path.join(dir, String(mine)), JSON.stringify({ free: true }));
  }
}

/** @param {string} file */
async function isFree(file) {
  let o;
  try {
    o = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return false; // replaced or removed right now; look again
  }
  if (o.free || !pidAlive(o.pid)) return true;
  if (Date.now() - o.at < 5000) return false;
  // The number may belong to another program by now.
  const { processIdentity } = await import("../jobs/process.mjs");
  const id = processIdentity(o.pid);
  if (!id) return !pidAlive(o.pid); // not being able to look is no proof that it is gone
  return Date.parse(id.started) > o.at + 2000;
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {any} */ (err).code === "EPERM";
  }
}
