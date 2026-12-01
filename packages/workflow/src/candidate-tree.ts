import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import * as path from "node:path";
import { isRunId } from "@afw/schemas";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import type { Journal } from "./journal/journal.ts";
import type { OperationAssignment } from "./contracts/commit-service.ts";

export function gitBytes(repo: string, args: string[], env = process.env, input?: Buffer): Buffer {
  return execFileSync("git", ["--no-replace-objects", ...args], {
    cwd: repo, env, input, maxBuffer: 128 * 1024 * 1024, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
}

/** Scratch is created and removed by the trusted supervisor, outside worker checkouts. */
export function runScratch(runId: string, prefix: string): string {
  if (!isRunId(runId)) throw new Error("Invalid scratch run binding");
  let parent = resolveWorkRoot().workRoot;
  for (const component of ["tmp", runId]) {
    parent = path.join(parent, component);
    mkdirSync(parent, { recursive: true });
    if (path.relative(parent, realpathSync(parent)) !== "") throw new Error("Run scratch directory is redirected");
  }
  return mkdtempSync(path.join(parent, prefix));
}

interface Entry { mode: string; oid: string }
export function treeEntries(repo: string, revision: string): Map<string, Entry> {
  const entries = new Map<string, Entry>();
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(gitBytes(repo, ["ls-tree", "-rz", revision]));
  for (const line of raw.split("\0").filter(Boolean)) {
    const tab = line.indexOf("\t");
    const [mode, type, oid] = line.slice(0, tab).split(" ");
    if (tab < 0 || !mode || !oid || type !== "blob") throw new Error("Unsupported candidate tree entry");
    entries.set(line.slice(tab + 1), { mode, oid });
  }
  return entries;
}

function identical(a?: Entry, b?: Entry): boolean {
  return a?.oid === b?.oid && a?.mode === b?.mode;
}

type Edit = { name: string; entry?: Entry; bytes?: Buffer };

/** Build a tree from exact blob identities. No checkout, filters or merge drivers are involved. */
function applyEdits(repo: string, base: string, edits: Edit[], runId: string): string {
  const scratch = runScratch(runId, "index-");
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(scratch, "index") };
    gitBytes(repo, ["read-tree", base], env);
    const updates = [];
    for (const { name, entry, bytes } of edits) {
      if (entry && bytes) {
        const oid = gitBytes(repo, ["hash-object", "-w", "--stdin", "--no-filters"], env, bytes).toString().trim();
        if (oid !== entry.oid) throw new Error("Captured blob identity differs");
      }
      updates.push(entry ? entry.mode + " " + entry.oid + "\t" + name : "0 " + "0".repeat(base.length) + "\t" + name);
    }
    if (updates.length) gitBytes(repo, ["update-index", "-z", "--index-info"], env, Buffer.from(updates.join("\0") + "\0"));
    return gitBytes(repo, ["write-tree"], env).toString().trim();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export type CaptureDenial = "scope-denied" | "credential-bearing-input";

/** Walk the fenced filesystem itself, including ignored files. Stage exactly the bytes inspected. */
export function captureTree(repo: string, checkout: string, a: OperationAssignment, journal: Journal, quarantine = false):
    { tree: string } | { reason: CaptureDenial } {
  const base = treeEntries(repo, a.expectedBase);
  const pending = new Map(base);
  const permitted = new Set(a.permitted.map(change => change.path));
  const edits: Edit[] = [];
  function inspect(directory: string, prefix: string): CaptureDenial | undefined {
    for (const file of readdirSync(directory, { withFileTypes: true })) {
      if (!prefix && file.name === ".git") continue;
      if (file.name.toLowerCase() === ".git" || file.name.includes("\\")) return "scope-denied";
      const name = prefix + file.name;
      const full = path.join(directory, file.name);
      const stat = lstatSync(full);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        const refusal = inspect(full, name + "/");
        if (refusal) return refusal;
        continue;
      }
      if (!stat.isFile() && !stat.isSymbolicLink()) return "scope-denied";
      const bytes = stat.isSymbolicLink() ? readlinkSync(full, { encoding: "buffer" }) : readFileSync(full);
      const old = base.get(name);
      const executable = process.platform === "win32" ? old?.mode === "100755" : (stat.mode & 0o111) !== 0;
      const mode = stat.isSymbolicLink() ? "120000" : executable ? "100755" : "100644";
      const oid = createHash(a.expectedBase.length === 64 ? "sha256" : "sha1")
        .update("blob " + bytes.length + "\0").update(bytes).digest("hex");
      pending.delete(name);
      if (identical(old, { oid, mode })) continue;
      if (!quarantine && !permitted.has(name)) return "scope-denied";
      const inspected = journal.projectEvidence(new Uint8Array(bytes));
      if (!Buffer.from(inspected).equals(bytes)) return "credential-bearing-input";
      edits.push({ name, entry: { mode, oid }, bytes });
    }
  }
  if (lstatSync(checkout).isSymbolicLink()) return { reason: "scope-denied" };
  const reason = inspect(checkout, "");
  if (reason) return { reason };
  for (const name of pending.keys()) {
    if (!quarantine && !permitted.has(name)) return { reason: "scope-denied" };
    edits.unshift({ name });
  }
  return { tree: applyEdits(repo, a.expectedBase, edits, a.runId) };
}

/**
 * Whether a checkout's WHOLE filesystem content (ignored and untracked files included,
 * the top-level `.git` link excluded) is exactly the tree of `revision`: the same paths,
 * blob identities and modes, computed as `captureTree` computes them. Read-only: it
 * writes no Git object and no index. Any unreadable or unsupported entry is "not equal".
 */
export function checkoutEqualsTree(repo: string, checkout: string, revision: string): boolean {
  try {
    const expected = treeEntries(repo, revision);
    const algorithm = revision.length === 64 ? "sha256" : "sha1";
    if (lstatSync(checkout).isSymbolicLink()) return false;
    const seen = new Set<string>();
    const walk = (directory: string, prefix: string): boolean => {
      for (const file of readdirSync(directory, { withFileTypes: true })) {
        if (!prefix && file.name === ".git") continue;
        const name = prefix + file.name;
        const full = path.join(directory, file.name);
        const stat = lstatSync(full);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          if (!walk(full, name + "/")) return false;
          continue;
        }
        if (!stat.isFile() && !stat.isSymbolicLink()) return false;
        const entry = expected.get(name);
        if (!entry) return false;
        const bytes = stat.isSymbolicLink() ? readlinkSync(full, { encoding: "buffer" }) : readFileSync(full);
        const executable = process.platform === "win32" ? entry.mode === "100755" : (stat.mode & 0o111) !== 0;
        const mode = stat.isSymbolicLink() ? "120000" : executable ? "100755" : "100644";
        const oid = createHash(algorithm).update("blob " + bytes.length + "\0").update(bytes).digest("hex");
        if (!identical(entry, { oid, mode })) return false;
        seen.add(name);
      }
      return true;
    };
    return walk(checkout, "") && seen.size === expected.size;
  } catch {
    return false;
  }
}

/** Reject overlapping approved paths, including directory/file prefix collisions. */
export function expectedMergeTree(repo: string, baseId: string, commits: readonly string[], runId: string): string {
  const base = treeEntries(repo, baseId);
  const taken = new Set<string>();
  const edits: Edit[] = [];
  for (const commit of commits) {
    const after = treeEntries(repo, commit);
    const changed = [...new Set([...base.keys(), ...after.keys()])].filter(name => !identical(base.get(name), after.get(name)));
    for (const name of changed) {
      if ([...taken].some(other => other === name || other.startsWith(name + "/") || name.startsWith(other + "/"))) {
        throw new Error("Approved changes overlap");
      }
      const entry = after.get(name);
      if (entry) edits.push({ name, entry });
      else edits.unshift({ name });
    }
    for (const name of changed) taken.add(name);
  }
  return applyEdits(repo, baseId, edits, runId);
}
