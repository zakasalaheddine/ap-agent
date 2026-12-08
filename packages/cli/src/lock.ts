import { closeSync, constants, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { CliError } from "./errors.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function lockIsLive(lockPath: string): boolean {
  let text = "";
  let mtime = 0;
  try {
    text = readFileSync(lockPath, "utf8").trim();
    mtime = statSync(lockPath).mtimeMs;
  } catch {
    return false;
  }
  if (text.length === 0) return Date.now() - mtime < 5_000;
  return pidAlive(Number(text));
}

async function acquire(lockPath: string, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
      writeSync(fd, `${process.pid}\n`);
      return fd;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      if (!lockIsLive(lockPath)) {
        try {
          unlinkSync(lockPath);
        } catch {
          // Another process took it.
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new CliError("post_locked", "another post holds the lock");
      }
      await sleep(40);
    }
  }
}

/** Only one post runs at a time. A dead owner's lock is replaced. */
export async function withPostLock<T>(home: string, fn: () => Promise<T>, timeoutMs = 15_000): Promise<T> {
  const lockPath = join(home, "post.lock");
  const fd = await acquire(lockPath, timeoutMs);
  try {
    return await fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // already removed
    }
  }
}
