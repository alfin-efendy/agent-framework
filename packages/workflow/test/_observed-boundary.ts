// TEST-ONLY fixture: the observed `executionBoundary` record SHAPE (review
// runtime-r3 #6).
//
// In Phase 0 no real launcher exists to issue receipts bound to driver / boundary /
// attempt / endpoint, so the SHIPPING workflow API offers NO way to build an observed
// boundary from caller-supplied flags or digests — the capability always stays
// `untested`. This fixture keeps the observed-record construction (the shape a real
// probe WOULD fill on the designated Windows runner) in TEST territory only, so a unit
// test can still prove the shape validates as a capability-record field and honours the
// grant-conditioned writable-root invariant, without that construction being reachable
// through the package's public surface.

import type { GrantLevel } from "../src/permissions/grant.ts";

/** Options for the observed execution boundary a real probe would fill (test-only). */
export interface ObservedBoundaryOptions {
  readonly workerAccount: string;
  readonly jobObject: string;
  readonly effectiveGrant: GrantLevel;
  readonly writableRoots: readonly string[];
  readonly brokerEndpoint: string;
  readonly permittedCallbacks: readonly ("agent" | "result-tool")[];
  readonly executorReceiptDigest: string;
  readonly egressReceiptDigest: string;
}

/**
 * Build the observed `executionBoundary` object the deferred probe would fill after a
 * real confined worker is denied a controlled out-of-worktree write (executor receipt)
 * and a prohibited network call (egress receipt). Under a read-only grant
 * `writableRoots` must be empty; under a write-enabling grant it is exactly the bound
 * worktree — the same invariant the schema enforces. TEST-ONLY: the shipping API never
 * constructs this (no real launcher issues receipts in Phase 0).
 */
export function observedExecutionBoundary(
  opts: ObservedBoundaryOptions,
): Record<string, unknown> {
  return {
    workerAccount: opts.workerAccount,
    jobObject: opts.jobObject,
    effectiveGrant: opts.effectiveGrant,
    writableRoots: [...opts.writableRoots],
    egressPolicy: { mode: "default-deny", brokerEndpoint: opts.brokerEndpoint },
    permittedCallbacks: [...opts.permittedCallbacks],
    executorReceipt: {
      probe: "execution-boundary",
      denied: true,
      digest: opts.executorReceiptDigest,
    },
    egressReceipt: {
      probe: "network-denial",
      denied: true,
      digest: opts.egressReceiptDigest,
    },
    // Phase-1 observed-boundary requirements (capability-record §7.2/§12.2): an
    // observed boundary carries what the bootstrap probe witnessed plus the
    // cross-run control-denial receipts (own-worktree access succeeds; peer
    // worktree, run-store and peer control are denied, each with a positive
    // control). TEST-ONLY fixed values — a real probe fills these on the runner.
    witness:
      "two concurrently confined workers under distinct identities; own-checkout write allowed, peer checkout / run-store / peer control denied with positive controls",
    crossRunControlDenial: {
      ownWorktreeAccess: { probe: "own-worktree", allowed: true, digest: "cr-own" },
      peerWorktree: {
        denial: { probe: "peer-worktree", denied: true, digest: "cr-peer-wt" },
        positiveControl: { probe: "peer-worktree-own-identity", allowed: true, digest: "cr-peer-wt-pos" },
      },
      runStore: {
        denial: { probe: "run-store", denied: true, digest: "cr-run-store" },
        positiveControl: { probe: "run-store-own-identity", allowed: true, digest: "cr-run-store-pos" },
      },
      peerControl: {
        denial: { probe: "peer-control", denied: true, digest: "cr-peer-ctl" },
        positiveControl: { probe: "peer-control-held-operation-stop", allowed: true, digest: "cr-peer-ctl-pos" },
      },
    },
  };
}
