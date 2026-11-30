import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { CandidateCapture, ChangeKind, CommitReceipt, OperationAssignment } from "../contracts/commit-service.ts";

function git(repository: string, ...args: string[]): Buffer {
  return execFileSync("git", ["--no-replace-objects", ...args], {
    cwd: repository, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Idempotent recovery also handles a crash between update-ref and the JSONL fsync. */
export function promoteCandidate(repository: string, receipt: CommitReceipt): void {
  const ref = "refs/heads/" + receipt.branch;
  git(repository, "check-ref-format", ref);
  const tip = git(repository, "show-ref", "--verify", "--hash", ref).toString().trim();
  if (tip !== receipt.candidateId) git(repository, "update-ref", ref, receipt.candidateId, receipt.expectedBase);
}

/** Verify immutable Git evidence and, for a published effect, the exact current tip. */
export function inspectCandidate(
  repository: string, assignment: OperationAssignment, candidate: CandidateCapture, receipted: boolean, published: boolean,
): void {
  const inspect = (...args: string[]) => git(repository, ...args);
  const { expectedBase: base, candidateId: commit } = candidate;
  const identity = inspect("show", "-s", "--format=%T %P", commit, "--").toString().trim();
  if (identity !== candidate.tree + " " + base) throw new Error("Candidate tree or single parent differs");
  const diff = inspect("diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", base, commit, "--");
  if ("sha-256:" + createHash("sha256").update(diff).digest("hex") !== candidate.fullDiffDigest) {
    throw new Error("Candidate full diff differs from its checkpoint");
  }
  // A captured but unchecked candidate may be out of scope. Only passing receipts authorize its diff.
  if (!receipted) return;
  const raw = inspect("diff", "--raw", "--no-abbrev", "-z", "--no-ext-diff", "--no-textconv", "--find-renames", base, commit, "--");
  const fields = new TextDecoder("utf-8", { fatal: true }).decode(raw).split("\0");
  const permitted = new Map(assignment.permitted.map(p => [p.path, p.kinds]));
  function check(path: string | undefined, kind: ChangeKind): void {
    if (!path || !permitted.get(path)?.includes(kind)) throw new Error("Candidate changes exceed the assigned scope");
  }
  for (let i = 0; i < fields.length - 1;) {
    const entry = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([ADMRT])\d*$/.exec(fields[i++]!);
    if (!entry) throw new Error("Unsupported Git change in candidate");
    const [, oldMode, newMode, oldBlob, newBlob, status] = entry;
    const oldPath = fields[i++];
    const newPath = status === "R" ? fields[i++] : oldPath;
    if (status === "R") {
      check(oldPath, "rename");
      check(newPath, "rename");
    }
    if (status === "A") check(newPath, "add");
    else if (status === "D") check(oldPath, "delete");
    else if (oldBlob !== newBlob) check(newPath, "modify");
    if (oldMode !== newMode && oldMode !== "000000" && newMode !== "000000") check(newPath, "mode");
    if (oldMode === "120000") check(oldPath, "symlink");
    if (newMode === "120000") check(newPath, "symlink");
  }
  if (published) {
    const ref = "refs/heads/" + assignment.branch;
    inspect("check-ref-format", ref);
    const tip = inspect("show-ref", "--verify", "--hash", ref).toString().trim();
    if (tip !== commit) throw new Error("Assigned ref does not point to the verified candidate");
  }
}
