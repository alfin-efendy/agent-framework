import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { CandidateCapture, ChangeKind, CommitReceipt, OperationAssignment } from "../contracts/commit-service.ts";

function git(repository: string, ...args: string[]): Buffer {
  return execFileSync("git", ["--no-replace-objects", ...args], {
    cwd: repository, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
}

/** The full base-to-candidate diff bytes (the exact bytes `fullDiffDigest` covers). */
export function candidateFullDiff(repository: string, base: string, commit: string): Buffer {
  return git(repository, "diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", base, commit, "--");
}

/** The digest over the full base-to-candidate diff bytes. */
export function fullDiffDigestOf(repository: string, base: string, commit: string): string {
  return "sha-256:" + createHash("sha256").update(candidateFullDiff(repository, base, commit)).digest("hex");
}

/** Bind the supervisor's complete fenced checkout inspection to the immutable base. */
export function noChangeEvidenceDigest(repository: string, assignment: OperationAssignment, checkoutTree?: string): string {
  const { runId, opId, attemptId, expectedBase: base } = assignment;
  const baseTree = git(repository, "rev-parse", base + "^{tree}").toString().trim();
  if (checkoutTree !== undefined && checkoutTree !== baseTree) throw new Error("Checkout differs from its assigned base");
  const evidence = { runId, opId, attemptId, base, checkoutTree: baseTree, fullDiffDigest: fullDiffDigestOf(repository, base, base) };
  return "sha-256:" + createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
}

/**
 * Verify the candidate's immutable identity: exactly one parent (the expected
 * base), the recorded tree, and a full base-to-candidate diff that matches its
 * checkpoint. Throws on any mismatch. (Scope is a separate, later check: a
 * captured candidate may be integrity-sound yet out of its assigned scope.)
 */
export function checkCandidateIntegrity(repository: string, candidate: CandidateCapture): void {
  const { expectedBase: base, candidateId: commit } = candidate;
  const identity = git(repository, "show", "-s", "--format=%T %P", commit, "--").toString().trim();
  if (identity !== candidate.tree + " " + base) throw new Error("Candidate tree or single parent differs");
  if (fullDiffDigestOf(repository, base, commit) !== candidate.fullDiffDigest) {
    throw new Error("Candidate full diff differs from its checkpoint");
  }
}

/** One change in the candidate diff that the assignment does not permit. */
export interface ScopeViolation {
  readonly path: string | undefined;
  readonly kind: ChangeKind;
}

/**
 * Return every change in the full base-to-candidate diff that the operation's
 * permitted paths and kinds do not allow — both sides of renames, deletions, new
 * files, modes and link types. An empty list means the whole candidate is in
 * scope; any entry (an unexpected file included) denies the whole candidate
 * (spec section 7.4). This does not throw for an out-of-scope change; it reports
 * it. An unparseable raw-diff line still throws, as the diff is corrupt.
 */
export function scopeViolations(
  repository: string, assignment: OperationAssignment, candidate: CandidateCapture,
): ScopeViolation[] {
  const { expectedBase: base, candidateId: commit } = candidate;
  const raw = git(repository, "diff", "--raw", "--no-abbrev", "-z", "--no-ext-diff", "--no-textconv", "--find-renames", base, commit, "--");
  const fields = new TextDecoder("utf-8", { fatal: true }).decode(raw).split("\0");
  const permitted = new Map(assignment.permitted.map(p => [p.path, p.kinds]));
  const violations: ScopeViolation[] = [];
  const check = (path: string | undefined, kind: ChangeKind): void => {
    if (!path || !permitted.get(path)?.includes(kind)) violations.push({ path, kind });
  };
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
  return violations;
}

/** The current tip of the assigned branch, or undefined when the ref is absent. */
export function assignedRefTip(repository: string, branch: string): string | undefined {
  const ref = "refs/heads/" + branch;
  git(repository, "check-ref-format", ref);
  try {
    return git(repository, "show-ref", "--verify", "--hash", ref).toString().trim();
  } catch {
    return undefined;
  }
}

/** Only a fresh, eligible promotion may CAS the recorded old value. */
export function promoteCandidate(repository: string, receipt: CommitReceipt): void {
  const ref = "refs/heads/" + receipt.branch;
  git(repository, "check-ref-format", ref);
  git(repository, "update-ref", ref, receipt.candidateId, receipt.expectedBase);
}

/** Verify immutable Git evidence and, for a published effect, the exact current tip. */
export function inspectCandidate(
  repository: string, assignment: OperationAssignment, candidate: CandidateCapture, receipted: boolean, published: boolean,
): void {
  checkCandidateIntegrity(repository, candidate);
  // A captured but unchecked candidate may be out of scope. Only passing receipts authorize its diff.
  if (!receipted) return;
  if (scopeViolations(repository, assignment, candidate).length > 0) {
    throw new Error("Candidate changes exceed the assigned scope");
  }
  if (published) {
    const tip = assignedRefTip(repository, assignment.branch);
    if (tip !== candidate.candidateId) throw new Error("Assigned ref does not point to the verified candidate");
  }
}
