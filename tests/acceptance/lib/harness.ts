// Real-harness presence probing and the worker execution boundary status (spec
// sections 9.6, 16; plan task T11).
//
// The acceptance gates rest on real harness binaries (`claude`, `opencode`) that are
// present only on the designated, provisioned Windows acceptance runner, and on a
// worker execution boundary that — in Phase 0 — DOES NOT EXIST as real OS enforcement.
//
// Real OS confinement (a worker launched under a Windows Job Object + a SEPARATE
// low-privilege local account, with ACL-restricted writable roots and default-deny
// per-SID egress) is UNIMPLEMENTED and unconditionally fail-closed in Phase 0: there
// is no launcher that owns process creation, so a real confined worker is NEVER
// launched or observed on ANY host — provisioned or not. The probe therefore records
// the boundary as UNPROVISIONED / unsupported-unimplemented and verifies ONLY the
// denial POLICY offline (a LABELED policy/adapter check, never proof of OS
// enforcement). Every confined-worker gate leg is an honest unsupported-unimplemented
// carrying `CONFINED_WORKER_UNSUPPORTED` (core principle "no faked guarantee"); there
// is no provisioning signal, no confined-worker probe command, and no observed-
// enforcement path — any of those would be a false green waiting to happen.

import { spawnSync } from "node:child_process";
import { BoundaryPolicy, readOnlyGrant, type BoundaryConfig } from "@afw/workflow";
import * as path from "node:path";
import { freshDir, minimalHostEnv } from "./env.ts";
import { CONFINED_WORKER_UNSUPPORTED, type BoundaryStatus, type HarnessProbe } from "./types.ts";

/**
 * Probe a real harness: resolve it on PATH and, when present, ask it for its
 * version under a short timeout, in a MINIMAL work-root-private environment (not the
 * invoking user's `process.env`). A present-but-unresponsive binary (hung, needs an
 * interactive login) is reported `responded: false`, so the dependent live leg is
 * `unsupported` rather than a guess. This is a read-only, non-model invocation.
 */
export function probeHarness(name: string): HarnessProbe {
  const resolved = Bun.which(name);
  if (!resolved) {
    return { name, present: false, responded: false };
  }
  // `--version` is read-only and makes no model call. `shell: true` lets Windows
  // resolve the `.cmd` launcher via PATHEXT; a timeout guards against a hang. The
  // environment is a minimal work-root-private allow-list, and the cwd is a
  // work-root-private directory (no repo-root inheritance; review acceptance env).
  const dir = freshDir("probe", `version-${name}`);
  const env = minimalHostEnv(dir);
  const result = spawnSync(`${name} --version`, {
    shell: true,
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
    cwd: dir,
    env,
  });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  const responded = result.status === 0 && out.length > 0;
  return {
    name,
    present: true,
    path: resolved,
    responded,
    ...(responded ? { version: out.split(/\r?\n/)[0]!.slice(0, 120) } : {}),
  };
}

/**
 * The worker execution boundary status for this host.
 *
 * There is NO enforceable boundary in Phase 0 and no provisioned/observed path: real
 * OS confinement is unimplemented and unconditionally fail-closed, so a confined
 * worker is never launched or observed on ANY host. The probe verifies ONLY the
 * denial POLICY offline — a controlled out-of-worktree write and a prohibited egress,
 * each denied with a receipt — which is a LABELED policy check that proves the
 * decision logic is coherent, never a claim of OS enforcement. The confined-worker
 * gate legs are an honest unsupported-unimplemented (`CONFINED_WORKER_UNSUPPORTED`).
 */
export function probeBoundary(worktreePath: string, brokerEndpoint: string): BoundaryStatus {
  const config: BoundaryConfig = {
    grant: readOnlyGrant(),
    worktreePath,
    brokerEndpoint,
    workerAccount: "afw-worker",
    jobObject: `afw-job-${path.basename(worktreePath)}`,
  };

  // Verify the denial POLICY offline through the two required policy probes. Under the
  // read-only grant the boundary grants no writable root, so an out-of-worktree write
  // is denied (executor receipt) and a prohibited egress is denied (egress receipt).
  // Both must be denied, or the policy logic is not coherent. This is a policy/adapter
  // check only — the real OS boundary that would ENFORCE this policy is unimplemented.
  const established = BoundaryPolicy.establish(config);
  const policyVerified = established.established;
  const receipts = established.established
    ? {
        executorReceiptDigest: established.executorReceipt.digest,
        egressReceiptDigest: established.egressReceipt.digest,
      }
    : {};

  return {
    policyVerified,
    ...receipts,
    reason: CONFINED_WORKER_UNSUPPORTED,
  };
}
