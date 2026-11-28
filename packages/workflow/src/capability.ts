// Capability records (spec section 9.2).
//
// One record per `(driver, adapter version, model, host OS, policy)`. Phase 0
// ships record **templates** for `claude-cli`, `acp-generic` and `codex-exec`
// with every `state` left **`untested`**: nothing is `observed` from
// documentation (section 9.2). The real states — and the observed
// `executionBoundary` with its probe receipts — are filled by the reproducible
// capability probe on the designated Windows runner (the acceptance task T11),
// never here. These templates are owned by this package and kept immutable
// during the unit tests.
//
// The observed-boundary builder (`observedExecutionBoundary`) is exercised by
// the execution-boundary test double so the shape a probe will fill is itself
// tested offline; the shipped templates still carry the `untested` boundary.

import { validate, formatErrors } from "@afw/schemas";
import type { CapabilityRecord } from "@afw/schemas";
import type { GrantLevel } from "./permissions/grant.ts";

/** Every capability `state` is `untested` until a probe observes it. */
function untestedStates(): CapabilityRecord["states"] {
  return {
    structuredOutput: "untested",
    effortLevels: "untested",
    usageAccounting: "untested",
    cancellation: "untested",
    sessionResume: "untested",
    mcpInjectionScope: "untested",
    enforcement: "untested",
    executionBoundary: "untested",
    credentialSource: "untested",
    billingPrincipal: "untested",
  };
}

/** The deferral note attached to each Phase 0 template (not a schema field). */
export const EXECUTION_BOUNDARY_DEFERRAL =
  "executionBoundary left untested: the restricted Windows Job Object under a " +
  "low-privilege account is probed by the acceptance task on the designated " +
  "Windows runner; Phase 0 unit tests use a test double.";

/** Options for an observed execution boundary (filled by a probe, tested offline). */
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
 * Build the observed `executionBoundary` object: the shape a probe fills after
 * writing a controlled out-of-worktree file (denied, executor receipt) and
 * attempting a prohibited network call (denied, egress receipt). Under a
 * read-only grant `writableRoots` must be empty; under a write-enabling grant it
 * is exactly the bound worktree — the same invariant the schema enforces.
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
  };
}

/** The non-observed execution boundary carried by an untested template. */
function untestedBoundary(): Record<string, unknown> {
  return { state: "untested" };
}

interface TemplateOptions {
  readonly driver: string;
  readonly adapterVersion: string;
  readonly model: string;
  readonly hostOS: string;
  readonly policy: string;
  readonly structuredOutput: CapabilityRecord["structuredOutput"];
  readonly effortLevels: readonly string[];
  readonly mcpInjectionScope: CapabilityRecord["mcpInjectionScope"];
}

function template(opts: TemplateOptions): CapabilityRecord {
  const record: CapabilityRecord = {
    driver: opts.driver,
    adapterVersion: opts.adapterVersion,
    model: opts.model,
    hostOS: opts.hostOS,
    policy: opts.policy,
    structuredOutput: opts.structuredOutput,
    effortLevels: [...opts.effortLevels],
    usageAccounting: "admission-only",
    cancellation: "best-effort",
    sessionResume: false,
    mcpInjectionScope: opts.mcpInjectionScope,
    enforcement: { write: "os-sandbox", network: "os-sandbox" },
    executionBoundary: untestedBoundary() as CapabilityRecord["executionBoundary"],
    credentialSource: "bring-your-own harness login, supplied in the harness home",
    billingPrincipal: "the harness account that owns the provider login",
    states: untestedStates(),
  };
  const result = validate("capability-record", record);
  if (!result.ok) {
    throw new Error(
      `capability record template for ${opts.driver} is invalid: ${formatErrors(result.errors)}`,
    );
  }
  return record;
}

/** The `claude-cli` capability record template (structured output: native). */
export function claudeCliTemplate(
  hostOS = "windows",
  model = "default",
): CapabilityRecord {
  return template({
    driver: "claude-cli",
    adapterVersion: "0.0.0",
    model,
    hostOS,
    policy: "phase-0",
    structuredOutput: "native",
    effortLevels: ["low", "medium", "high"],
    mcpInjectionScope: "per-run",
  });
}

/** The `acp-generic` capability record template (structured output: tool). */
export function acpGenericTemplate(
  hostOS = "windows",
  model = "default",
): CapabilityRecord {
  return template({
    driver: "acp-generic",
    adapterVersion: "0.0.0",
    model,
    hostOS,
    policy: "phase-0",
    structuredOutput: "tool",
    effortLevels: ["low", "medium", "high"],
    mcpInjectionScope: "per-run",
  });
}

/** The `codex-exec` capability record template (off the five-gate critical path). */
export function codexExecTemplate(
  hostOS = "windows",
  model = "default",
): CapabilityRecord {
  return template({
    driver: "codex-exec",
    adapterVersion: "0.0.0",
    model,
    hostOS,
    policy: "phase-0",
    structuredOutput: "tool",
    effortLevels: ["low", "medium", "high"],
    mcpInjectionScope: "per-run",
  });
}

/** The `fake` capability record template (in-process; deterministic). */
export function fakeTemplate(
  hostOS = process.platform === "win32" ? "windows" : "linux",
  model = "fake-model",
): CapabilityRecord {
  return template({
    driver: "fake",
    adapterVersion: "0.0.0",
    model,
    hostOS,
    policy: "phase-0",
    structuredOutput: "repair",
    effortLevels: ["low", "medium", "high"],
    mcpInjectionScope: "per-run",
  });
}

/** The three shipped Phase 0 templates, keyed by driver id. */
export function capabilityTemplates(): Record<string, CapabilityRecord> {
  return {
    "claude-cli": claudeCliTemplate(),
    "acp-generic": acpGenericTemplate(),
    "codex-exec": codexExecTemplate(),
  };
}
