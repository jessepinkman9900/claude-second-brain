// Cross-process locks: a directory created atomically with mkdir, holding the
// owner's pid. A lock whose pid is gone is stale and taken over.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fail } from "./core.js"

const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code === "EPERM" } }
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/** Try once. Returns a release function, or null if someone else holds it. */
export function tryLock(dir) {
  mkdirSync(dirname(dir), { recursive: true })
  try {
    mkdirSync(dir)
  } catch (e) {
    if (e.code !== "EEXIST") throw e
    let pid = 0
    try { pid = Number(readFileSync(join(dir, "pid"), "utf8")) } catch {}
    if (pid && alive(pid)) return null
    rmSync(dir, { recursive: true, force: true })
    try { mkdirSync(dir) } catch { return null }
  }
  writeFileSync(join(dir, "pid"), String(process.pid))
  return () => rmSync(dir, { recursive: true, force: true })
}

/** Wait up to `timeoutMs` for the lock, else throw LOCKED. */
export function lock(dir, timeoutMs = 30_000) {
  const start = Date.now()
  for (;;) {
    const release = tryLock(dir)
    if (release) return release
    if (Date.now() - start > timeoutMs) fail("LOCKED", `Another write to this brain has held ${dir} for over ${Math.round(timeoutMs / 1000)}s.`, "Try again in a moment")
    sleep(100)
  }
}

export const writeLockDir = vault => join(vault, ".csb", "write.lock")
