// The detached-client GATE-3 legs (spec 8.4, 15 GATE-3; plan phase-1-wave-6-7 W6-DETACH
// and section 6): `detached-client-cli`, `detached-client-mcp`, `detached-client-library`.
//
// Each is a REAL leg that needs no provisioning: it runs real processes over the real
// OS-local transport on the designated runner (and on Linux), so its outcome is pass or
// fail — never `unsupported`. A pass carries exactly the MECHANISM evidence
// `REQUIRED_LEG_EVIDENCE` asks for: one production artifact of the leg's own mechanism
// under `suites/gate-3/<revision>/detached/`, digest-bound. The same verifier that
// decided the pass is exported for the gate runner's `legArtifactVerifiers`.
//
// Composes only against the Round-A contract (`tests/acceptance/lib/phase1.ts`): the
// providers read `workRoot`, `repoRoot`, `revision` and `signal` from the context and
// nothing else — no provisioning snapshot or declaration is read, built or carried.

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { redactWorkRoot, type LegProvider, type Phase1Context, type Phase1Leg } from "../lib/phase1.ts";
import {
  committedFromGit,
  DETACHED_CREATORS,
  detachedArtifactEvidence,
  detachedLegArtifactVerifiers,
  mechanismOf,
  verifyDetachedArtifact,
  type CommittedReader,
  type DetachedCreator,
  type DetachedProofArtifact,
} from "./artifact.ts";
import { runDetachedProof, type DetachedProofContext } from "./proof.ts";

export {
  DETACHED_CREATORS,
  DETACHED_MECHANISMS,
  DETACHED_PROOF_FORMAT,
  detachedArtifactPath,
  detachedLegArtifactVerifiers,
  verifyDetachedArtifact,
  mechanismOf,
} from "./artifact.ts";
export type { DetachedCreator, DetachedMechanism, DetachedProofArtifact } from "./artifact.ts";

/** The context fields a detached-client leg reads (nothing provisioning-related). */
export type DetachedLegContext = Pick<Phase1Context, "workRoot" | "repoRoot" | "revision" | "signal">;

/**
 * Run one creator's proof and judge the PERSISTED artifact with THE verifier. Any
 * error, or any reason the verifier gives, is a FAILING real leg (a missing
 * implementation or a broken control fails; nothing here can be withheld).
 */
export async function detachedClientLeg(
  creator: DetachedCreator, ctx: DetachedLegContext, committed: CommittedReader = committedFromGit,
): Promise<Phase1Leg> {
  const name = mechanismOf(creator);
  // A reason never carries a physical path: the work root prints as its token, the repository as `<repo>`.
  const redact = (text: string): string => {
    let out = redactWorkRoot(text, ctx.workRoot);
    for (const variant of new Set([ctx.repoRoot, ctx.repoRoot.replace(/\\/g, "/"), ctx.repoRoot.replace(/\//g, "\\")])) {
      if (variant) out = out.split(variant).join("<repo>");
    }
    return out;
  };
  const fail = (reason: string): Phase1Leg => ({ name, kind: "real", outcome: "fail", reason: redact(reason) });
  const proofContext: DetachedProofContext = {
    workRoot: ctx.workRoot, repoRoot: ctx.repoRoot, revision: ctx.revision, ...(ctx.signal ? { signal: ctx.signal } : {}),
  };
  try {
    const { artifactPath } = await runDetachedProof(creator, proofContext);
    const persisted = JSON.parse(readFileSync(path.join(ctx.workRoot, ...artifactPath.split("/")), "utf8")) as DetachedProofArtifact;
    const problem = verifyDetachedArtifact(persisted, { revision: ctx.revision, leg: name, routes: [] }, committed);
    if (problem) return fail(`the detached-client proof does not establish the leg: ${problem}`);
    return { name, kind: "real", outcome: "pass", evidence: [detachedArtifactEvidence(persisted, artifactPath)] };
  } catch (error) {
    return fail(`the detached-client proof failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The GATE-3 leg provider of one creator (one real leg named `detached-client-<creator>`). */
export function detachedClientLegProvider(creator: DetachedCreator): LegProvider {
  return {
    gate: "GATE-3",
    kind: "real",
    name: mechanismOf(creator),
    async provide(ctx: Phase1Context): Promise<readonly Phase1Leg[]> {
      const legContext: DetachedLegContext = {
        workRoot: ctx.workRoot, repoRoot: ctx.repoRoot, revision: ctx.revision, ...(ctx.signal ? { signal: ctx.signal } : {}),
      };
      return [await detachedClientLeg(creator, legContext)];
    },
  };
}

/** The three detached-client leg providers, in creator order (CLI, installed MCP server, library). */
export const DETACHED_CLIENT_LEG_PROVIDERS: readonly LegProvider[] = Object.freeze(DETACHED_CREATORS.map(detachedClientLegProvider));

/** The verifiers for the gate runner's `legArtifactVerifiers` (reads the committed install from git). */
export const DETACHED_CLIENT_LEG_ARTIFACT_VERIFIERS = detachedLegArtifactVerifiers();
