// The production Windows confinement composition (spec 1.3, 7.2, 12.2, 16.1 Decision 5;
// plan W6-OSB deliverables 2 and 8).
//
// `createWindowsBoundary()` is the ONLY production path that gives a launcher its
// confined child creator: it constructs the real backends over the real `bun:ffi`
// Windows API — the applier, the bootstrap runner, the Job Object fence observer, the
// broker principal resolver and the creator — and installs the creator through the
// sanctioned `installConfinedChildCreator` seam. It accepts no creator, applier, runner,
// observer, OS shim or identity pool from its caller: the worker pool is always the one
// DETECTED from the OS, and every lease is validated natively before any creation, so
// nothing a caller supplies can enable native process creation or bypass the roster.
// Every backend is always supplied, so the launcher's `missing()` can only name the
// platform or the detected provisioning item ids — a missing implementation can never
// surface as a prerequisite.
//
// On a non-Windows host the backends are constructed but never touch the OS (the API
// loads lazily), and the launcher refuses on the platform first (Linux real-worker
// execution is out of the Phase-1 exit gate).

import { composeWindowsBoundary, type WindowsBoundary, type WindowsBoundaryOptions } from "./composition.ts";
import { windowsApi } from "./ffi.ts";
import { defaultProvisioningProbe } from "./provisioning.ts";

export type { WindowsBoundary, WindowsBoundaryOptions } from "./composition.ts";
/** The production OS executor probe (instruments/seams.ts `OsExecutorProbe`) over the composition's launcher. */
export { osExecutorProbe } from "./os-executor-probe.ts";

export function createWindowsBoundary(options: WindowsBoundaryOptions = {}): WindowsBoundary {
  // Only the documented options are read (the witnessed harness turn's among them): an extra field (an identity pool, a shim) is ignored.
  const { workRoot, environment, platform, observer, harnessTurn } = options;
  return composeWindowsBoundary({ ...(workRoot !== undefined ? { workRoot } : {}), ...(environment ? { environment } : {}),
    ...(platform ? { platform } : {}), ...(observer ? { observer } : {}), ...(harnessTurn ? { harnessTurn } : {}) },
  { api: windowsApi, probe: (root, api, env) => defaultProvisioningProbe(root, api, env) });
}

export { detectWindowsProvisioning, defaultProvisioningProbe, workerAccountsOf, workerCredentialRef, egressProbeDestination,
  RUNNER_ITEM_REMEDIATION, EGRESS_RULE_GROUP, EGRESS_PROBE_ENV, WORKER_ACCOUNTS_ENV, WORKER_CREDENTIAL_PREFIX } from "./provisioning.ts";
export { runSamePrincipalMechanismSelfTest, type SamePrincipalSelfTest } from "./self-test.ts";
export { distinctCrossRunWorkers, type CrossRunControlChannel, type CrossRunReceiverSpec, type WindowsCrossRunWorker,
  type GitAdminMeasurement, type GitAdminTrialSpec } from "./bootstrap-runner.ts";
