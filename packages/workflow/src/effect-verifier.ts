import { createHash } from "node:crypto";
import type { CheckerReceipt } from "./drivers/types.ts";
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
