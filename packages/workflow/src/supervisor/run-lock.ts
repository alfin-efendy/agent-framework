import { Database, SQLiteError } from "bun:sqlite";
import { readFileSync } from "node:fs";
import * as path from "node:path";

const owners = new WeakMap<() => void, string>();

/** Verify that the caller still holds this directory's live SQLite transaction. */
export function ownsRunLock(release: (() => void) | undefined, dir: string): boolean {
  return release !== undefined && owners.get(release) === path.resolve(dir);
}

/**
 * Hold SQLite's per-file writer lock until execution and finalization finish.
 * SQLite releases it on connection close or process death, even if the owner
 * dies while checking legacy state. Keep the database at its stable path so all
 * contenders lock the same file.
 */
export function tryAcquireRunLock(dir: string): (() => void) | undefined {
  const database = new Database(path.join(dir, "run.lock.sqlite"));
  let acquired = false;
  try {
    database.exec("BEGIN IMMEDIATE");
    if (hasLegacyOwner(path.join(dir, "run.lock"))) return undefined;
    acquired = true;
    const release = () => {
      owners.delete(release);
      database.close();
    };
    owners.set(release, path.resolve(dir));
    return release;
  } catch (error) {
    if (error instanceof SQLiteError && error.code === "SQLITE_BUSY") return undefined;
    throw error;
  } finally {
    if (!acquired) database.close();
  }
}

function hasLegacyOwner(lockPath: string): boolean {
  const record = readLegacyFile(lockPath);
  if (record === undefined) return false;

  let pid: unknown;
  try {
    pid = (JSON.parse(record) as { pid?: unknown } | null)?.pid;
  } catch (error) {
    if (error instanceof SyntaxError) return true;
    throw error;
  }
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") return true;
  }

  // The old reclaimer only ever created an empty sentinel. A dead owner and
  // that sentinel can survive process death. Leave legacy files in place and
  // serialize recovery on the SQLite lock. Refuse unexpected sentinel contents.
  const sentinel = readLegacyFile(`${lockPath}.reclaim`);
  return sentinel !== undefined && sentinel.length > 0;
}

function readLegacyFile(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
