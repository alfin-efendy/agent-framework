import { createHash } from "node:crypto";
import type { CheckerReceipt } from "./drivers/types.ts";
import type { CommitReceipt } from "./contracts/commit-service.ts";
import { isFullCommitId, type GitRunner } from "./worktree.ts";

export interface EffectEvidence {
  readonly opId?: string;
  readonly callIdentity?: string;
  readonly branch?: string;
  readonly commit?: string;
  readonly checkerReceipt?: CheckerReceipt;
  readonly backendHandle?: string;
  readonly artifactPath?: string;
}

export interface VerifiedEffectReceipt {
  readonly opId: string;
  readonly callIdentity: string;
  readonly branch: string;
  readonly commit: string;
  readonly checkerReceipt: CheckerReceipt;
  readonly backendHandle: string;
  readonly artifactPath: string;
}

type EffectVerification =
  | { readonly ok: true; readonly receipt: VerifiedEffectReceipt }
  | { readonly ok: false; readonly reason: string };

/** Verify a written effect against the supervisor's dispatch and retained Git objects. */
export async function verifyEffectReceipt(
  git: GitRunner,
  repoDir: string,
  evidence: EffectEvidence,
  expected: { readonly opId: string; readonly callIdentity: string; readonly branch: string },
  phase: "settlement" | "resume",
): Promise<EffectVerification> {
  if (evidence.opId !== expected.opId || evidence.callIdentity !== expected.callIdentity) {
    return { ok: false, reason: "the receipt identifies a different dispatch" };
  }
  const ref = `refs/heads/${expected.branch}`;
  if (evidence.branch !== expected.branch && evidence.branch !== ref) {
    return { ok: false, reason: "the receipt names a branch other than the assigned branch" };
  }
  const { commit, checkerReceipt, backendHandle, artifactPath } = evidence;
  if (!isFullCommitId(commit)) {
    return { ok: false, reason: "the receipt must use a full commit object ID" };
  }
  if (typeof backendHandle !== "string" || backendHandle.trim().length === 0) {
    return { ok: false, reason: "the durable backend handle is missing" };
  }
  if (
    checkerReceipt?.outcome !== "pass" || checkerReceipt.evidenceLevel !== "verified" ||
    !Number.isInteger(checkerReceipt.revision) || checkerReceipt.revision < 1 ||
    typeof checkerReceipt.digest !== "string" || !/^sha-256:[0-9a-f]{64}$/.test(checkerReceipt.digest)
  ) {
    return { ok: false, reason: "the receipt must contain a verified passing checker result and digest" };
  }
  if (
    typeof artifactPath !== "string" || /[\\\0]/.test(artifactPath) || /^[a-z]:/i.test(artifactPath) ||
    artifactPath.split("/").some(component => component === "" || component === "." || component === "..")
  ) {
    return { ok: false, reason: "the receipt must identify a repository-relative committed artifact" };
  }

  try {
    const branchTip = await git.run(["show-ref", "--hash", "--verify", ref], repoDir);
    const tip = branchTip.stdout.trim();
    if (branchTip.code !== 0 || !isFullCommitId(tip)) {
      return { ok: false, reason: "the assigned branch is missing" };
    }
    const oid = await git.run(["rev-parse", "--verify", "--end-of-options", `${commit}^{commit}`], repoDir);
    if (oid.code !== 0 || oid.stdout.trim() !== commit) {
      return { ok: false, reason: "the receipt does not name a retained commit object" };
    }
    if (tip !== commit) {
      // A later call may advance the branch after this effect was acknowledged.
      if (phase === "settlement" || (await git.run(["merge-base", "--is-ancestor", commit, tip], repoDir)).code !== 0) {
        return { ok: false, reason: "the commit does not match the assigned branch" };
      }
    }
    const blob = await git.run(["cat-file", "blob", `${commit}:${artifactPath}`], repoDir);
    if (blob.code !== 0 || !blob.stdoutBytes) {
      return { ok: false, reason: "Git could not read the identified committed blob as bytes" };
    }
    const digest = "sha-256:" + createHash("sha256").update(blob.stdoutBytes).digest("hex");
    if (digest !== checkerReceipt.digest) {
      return { ok: false, reason: "the checker digest differs from the committed artifact bytes" };
    }
  } catch {
    return { ok: false, reason: "Git verification could not complete" };
  }

  return {
    ok: true,
    receipt: {
      ...expected,
      commit,
      checkerReceipt: {
        outcome: checkerReceipt.outcome,
        evidenceLevel: checkerReceipt.evidenceLevel,
        revision: checkerReceipt.revision,
        digest: checkerReceipt.digest,
      },
      backendHandle,
      artifactPath,
    },
  };
}

function receiptDigest(value: unknown): string {
  return "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** A trusted-side verification of a supervisor commit receipt (section 7.4). */
export type CommitReceiptVerification =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * Verify a supervisor-issued `CommitReceipt` entirely against the trusted
 * repository and the receipt itself — never against any worker-supplied field
 * (spec section 7.4, the §7.1 gap this closes). It confirms the candidate is a
 * single-parent child of the expected base with the receipt's tree, that the full
 * base-to-candidate diff matches the receipt's digest, that the receipt's checker
 * evidence digest was derived from its own evidence, and — when `published` — that
 * the assigned branch points at exactly the candidate. The checker outcome is read
 * from the receipt the trusted side wrote; a worker never contributes to it.
 */
export async function verifyCommitReceipt(
  git: GitRunner,
  repoDir: string,
  receipt: CommitReceipt,
  published: boolean,
): Promise<CommitReceiptVerification> {
  if (!isFullCommitId(receipt.candidateId) || !isFullCommitId(receipt.expectedBase) || !isFullCommitId(receipt.tree)) {
    return { ok: false, reason: "the receipt must use full object ids" };
  }
  if (receipt.checkerOutcome.outcome !== "pass" || receipt.checkerOutcome.exitCode !== 0) {
    return { ok: false, reason: "only a passing, exit-zero checker outcome issues a receipt" };
  }
  if (receiptDigest(receipt.checkerOutcome.evidence) !== receipt.checkerOutcome.evidenceDigest) {
    return { ok: false, reason: "the checker evidence digest was not derived from its evidence" };
  }
  try {
    const identity = await git.run(["show", "-s", "--format=%T %P", receipt.candidateId, "--"], repoDir);
    if (identity.code !== 0 || identity.stdout.trim() !== `${receipt.tree} ${receipt.expectedBase}`) {
      return { ok: false, reason: "the candidate is not a single-parent child of the expected base with the receipt's tree" };
    }
    const diff = await git.run(
      ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", receipt.expectedBase, receipt.candidateId, "--"],
      repoDir,
    );
    if (diff.code !== 0 || !diff.stdoutBytes) {
      return { ok: false, reason: "Git could not read the candidate diff as bytes" };
    }
    if ("sha-256:" + createHash("sha256").update(diff.stdoutBytes).digest("hex") !== receipt.fullDiffDigest) {
      return { ok: false, reason: "the candidate diff differs from the receipt's full-diff digest" };
    }
    if (published) {
      const ref = `refs/heads/${receipt.branch}`;
      const tip = await git.run(["show-ref", "--hash", "--verify", ref], repoDir);
      if (tip.code !== 0 || tip.stdout.trim() !== receipt.candidateId) {
        return { ok: false, reason: "the assigned branch does not point at the verified candidate" };
      }
    }
  } catch {
    return { ok: false, reason: "Git verification could not complete" };
  }
  return { ok: true };
}
