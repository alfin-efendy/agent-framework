// The Phase-1 worker-confinement layer (spec sections 7.2, 7.7, 12.2, Decision 5).
//
// This barrel is owned by W3-B. It assembles the real OS execution-boundary
// launcher and its parts — the per-worker effective identity, the per-worker broker
// endpoint, the launcher-owned bootstrap probe and the cross-run control-denial
// probe, the trusted fence witness, and the verified worker profile. The main
// `@afw/workflow` barrel re-exports these through the wave-3 integration task.

// The real launcher + os-enforced variant + honest-defer prerequisites.
export {
  OsBoundaryLauncher,
  defaultOsBoundaryLauncher,
  LAUNCHER_REVISION,
  OS_BOUNDARY_PREREQUISITE,
  OS_BOUNDARY_UNPROVISIONED_REASON,
  NON_WINDOWS_BACKEND_PREREQUISITE,
} from "./os-launcher.ts";
export type {
  LaunchRequest,
  LaunchOutcome,
  EstablishedConfinement,
  ConfinementRefused,
  OsBoundaryLauncherBackends,
} from "./os-launcher.ts";

// Per-worker effective identity.
export {
  PooledIdentitySource,
  defaultIdentitySource,
  IDENTITY_POOL_PREREQUISITE,
} from "./identity.ts";
export type {
  WorkerIdentity,
  WorkerIdentitySource,
  WorkerIsolationKind,
} from "./identity.ts";

// Per-worker broker endpoint.
export {
  PerWorkerBrokerEndpoint,
  allocateBrokerEndpoint,
  allocatePerWorkerBrokers,
} from "./broker-endpoint.ts";
export type { PerWorkerBrokerConfig } from "./broker-endpoint.ts";

// Launcher-owned bootstrap probe + cross-run control denial (F42).
export {
  bootstrapConfigDigest,
  runBootstrapPolicyProbe,
  probeCrossRunControlDenial,
} from "./bootstrap-probe.ts";
export type {
  BootstrapConfigDigestInput,
  BootstrapPolicyReceipts,
  BootstrapPolicyOutcome,
  ConfinedBootstrapRunner,
  ControlExercise,
  CrossRunControlEntry,
  CrossRunWorker,
} from "./bootstrap-probe.ts";

// Trusted fence witness (the launcher's observe; wave-2 commit-service seam).
export {
  LauncherFenceSource,
  TestDoubleFenceSource,
  fenceEvidenceDigest,
} from "./fence-witness.ts";
export type { FenceObservation, ProcessFenceObserver } from "./fence-witness.ts";

// Verified worker profile.
export {
  verifyWorkerProfile,
  freshSessionId,
  BROWSER_CONTROL_PREREQUISITE,
} from "./worker-profile.ts";
export type {
  VerifiedWorkerProfile,
  InheritedConfiguration,
  ExclusionRecord,
  ProfilePolicyViolation,
  BrowserControlOutcome,
} from "./worker-profile.ts";
