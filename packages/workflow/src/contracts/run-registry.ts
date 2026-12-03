import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { isRunId, parseRegistryEntry, serializeRegistryEntry } from "@afw/schemas";
import type { RunRegistryEntry, RunRegistryStatus } from "@afw/schemas";
import { ensureRegistryRootExists } from "../boundary/os-launcher.ts";
import { ownsRunLock, tryAcquireRunLock } from "../supervisor/run-lock.ts";

export type { RunRegistryEntry };
export type RunLifecycle = RunRegistryStatus;
export const RUN_REGISTRY_DIRNAME = "runs";
export const RUN_REGISTRY_ENTRY_FILENAME = "registry.json";
export const GC_PROTECTED_LIFECYCLES = ["created", "running", "paused", "awaiting-input", "awaiting-reconciliation"] as const;

/** Unknown future lifecycles also stay protected. */
export function isGcProtected(lifecycle: unknown): boolean {
  return lifecycle !== "completed" && lifecycle !== "failed" && lifecycle !== "cancelled";
}

function child(parent: string, segment: string): string {
  const location = path.resolve(parent, segment);
  if (path.relative(parent, location) !== segment) throw new Error("invalid run registry path");
  const stat = lstatSync(location, { throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || path.relative(location, realpathSync(location)) !== "")) {
    throw new Error("redirected run registry path");
  }
  return location;
}

export function registryRoot(workRoot: string): string {
  const absolute = path.resolve(workRoot);
  const root = lstatSync(absolute, { throwIfNoEntry: false }) ? realpathSync(absolute) : absolute;
  return child(root, RUN_REGISTRY_DIRNAME);
}
export function runDir(workRoot: string, runId: string): string {
  if (!isRunId(runId)) throw new Error("invalid run id: expected one portable directory component");
  return child(registryRoot(workRoot), runId);
}
export function runRegistryEntryPath(workRoot: string, runId: string): string {
  return child(runDir(workRoot, runId), RUN_REGISTRY_ENTRY_FILENAME);
}

export interface RunRegistryReader {
  list(): Promise<readonly RunRegistryEntry[]>;
  get(runId: string): Promise<RunRegistryEntry | undefined>;
}
/** Re-checked retention at the moment of deletion (lifecycle + expiry together). */
export interface RemoveRetention {
  readonly retentionMs: number;
  readonly now: number;
}
export interface RunRegistryWriter {
  put(entry: RunRegistryEntry, owner?: () => void): Promise<void>;
  removeIfTerminal(runId: string, retention?: RemoveRetention): Promise<boolean>;
}

/** Lock files that make the run-lock protocol stable; never removed by collection. */
function isRunLockArtifact(name: string): boolean {
  return name === "run.lock" || name.startsWith("run.lock.");
}

/** Discovery metadata. Every replacement and final collection decision holds the run lock. */
export class RunRegistry implements RunRegistryReader, RunRegistryWriter {
  constructor(private readonly workRoot: string) {}

  async get(id: string): Promise<RunRegistryEntry | undefined> {
    const file = runRegistryEntryPath(this.workRoot, id);
    try {
      return parseRegistryEntry(readFileSync(file, "utf8"), id);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  }

  async list(): Promise<RunRegistryEntry[]> {
    const root = registryRoot(this.workRoot);
    if (!lstatSync(root, { throwIfNoEntry: false })) return [];
    const entries: RunRegistryEntry[] = [];
    for (const dir of readdirSync(root, { withFileTypes: true })) {
      if (!dir.isDirectory() || !isRunId(dir.name)) continue;
      const entry = await this.get(dir.name);
      if (entry) entries.push(entry);
    }
    return entries;
  }

  async put(entry: RunRegistryEntry, owner?: () => void): Promise<void> {
    const body = serializeRegistryEntry(entry);
    const dir = runDir(this.workRoot, entry.runId);
    if (owner && !ownsRunLock(owner, dir)) throw new Error("invalid registry lock owner");
    const root = path.dirname(dir);
    try { ensureRegistryRootExists(root); }
    catch (error) { throw new Error("The trusted registry root could not be created", { cause: error }); }
    try { mkdirSync(dir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !lstatSync(runDir(this.workRoot, entry.runId)).isDirectory()) {
        throw error;
      }
    }
    const release = owner ? undefined : tryAcquireRunLock(dir);
    if (!owner && !release) throw new Error("run registry is busy");
    try {
      const file = runRegistryEntryPath(this.workRoot, entry.runId);
      const temp = file + "." + randomUUID() + ".tmp";
      const fd = openSync(temp, "wx", 0o600);
      try {
        try {
          writeFileSync(fd, body);
          fsyncSync(fd);
        } finally { closeSync(fd); }
        renameSync(temp, file);
        if (process.platform !== "win32") {
          const directory = openSync(dir, "r");
          try { fsyncSync(directory); } finally { closeSync(directory); }
        }
      } catch (err) {
        if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
        throw err;
      }
    } finally { release?.(); }
  }

  async removeIfTerminal(id: string, retention?: RemoveRetention): Promise<boolean> {
    const dir = runDir(this.workRoot, id);
    if (!lstatSync(dir, { throwIfNoEntry: false })) return false;
    const release = tryAcquireRunLock(dir);
    if (!release) return false;
    try {
      // Re-check lifecycle AND expiry together under the lock: a row refreshed to a
      // new terminal timestamp (a takeover that completed between discovery and
      // collection) is no longer expired and is NOT collected (spec 10).
      const current = await this.get(id);
      if (!current || isGcProtected(current.lifecycle)) return false;
      if (retention && !(retention.now - Date.parse(current.updatedAt) > retention.retentionMs)) return false;
      // Remove the discovery row and every run payload (transcripts, reports,
      // receipts, decisions, journal) while preserving the run-lock artifacts, so the
      // lock protocol stays stable and a later sweep cannot race a half-collected run.
      this.removePayloads(dir);
      return true;
    } finally { release(); }
  }

  /** Remove every run-directory entry except the stable run-lock artifacts. */
  private removePayloads(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (isRunLockArtifact(entry.name)) continue;
      rmSync(path.join(dir, entry.name), { recursive: true, force: true });
    }
  }
}
