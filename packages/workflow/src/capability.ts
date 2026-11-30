// Capability records (spec section 9.2).
//
// One record per `(driver, adapter version, model, host OS, policy)`. Each of the
// eight production drivers ships its record **template** co-located in its own
// driver file; this module (the wave-3 integration owner) IMPORTS and AGGREGATES
// those templates into `capabilityTemplates()` and keeps the in-process `fake`
// template. Every `state` is left **`untested`**: nothing is `observed` from
// documentation (section 9.2). The real states — and the observed
// `executionBoundary` with its probe receipts — are filled by the reproducible
// capability probe on the designated Windows runner (GATE-2), never here. These
// templates are kept immutable during the unit tests.
//
// The observed-boundary RECORD SHAPE (the object a real launcher's probe would
// fill) is NOT part of the shipping API: in Phase 0 no real launcher exists to
// issue receipts bound to driver/boundary/attempt/endpoint, so the shipping surface
// must offer no way to fabricate an observed boundary from caller-supplied flags or
// digests (review runtime-r3 #6). The shape proof + synthetic observations live in
// the unit-test fixtures only (`packages/workflow/test/_observed-boundary.ts`).

import { validate, formatErrors } from "@afw/schemas";
import type { CapabilityRecord } from "@afw/schemas";

// The eight production driver templates are CO-LOCATED in their driver files (each
// driver owns its own template). This module aggregates them (W3-INT) and keeps the
// in-process `fake` template. There is exactly ONE definition/export of each.
import { claudeCliTemplate } from "./drivers/claude-cli.ts";
import { codexExecTemplate } from "./drivers/codex-exec.ts";
import { agyCliTemplate } from "./drivers/agy-cli.ts";
import { acpGenericTemplate } from "./drivers/acp-generic.ts";
import { opencodeTemplate } from "./drivers/opencode.ts";
import { hermesTemplate } from "./drivers/hermes.ts";
import { piRpcTemplate } from "./drivers/pi-rpc.ts";
import { copilotTemplate } from "./drivers/copilot.ts";

// Re-export the co-located templates so the workflow barrel sources every template
// from ONE place (this module), never duplicating a driver file's export.
export {
  claudeCliTemplate,
  codexExecTemplate,
  agyCliTemplate,
  acpGenericTemplate,
  opencodeTemplate,
  hermesTemplate,
  piRpcTemplate,
  copilotTemplate,
};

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

/**
 * The single, exact reason every confined-worker leg is UNSUPPORTED in Phase 0.
 * There is no real OS confinement to observe or apply: the interface is defined,
 * but the launcher that OWNS process creation (the Windows Job Object + restricted
 * low-privilege account) and its provisioning are deferred. Every refusal and every
 * deferral note reuses this one string so the honest state is stated identically
 * wherever it surfaces (the native launcher refusal, the capability deferral).
 */
export const CONFINEMENT_UNIMPLEMENTED_REASON =
  "real OS confinement is not implemented in Phase 0 (interface defined; the Windows " +
  "Job Object + restricted-account launcher that owns process creation, and its " +
  "provisioning, are deferred)";

/**
 * The deferral note attached to each Phase 0 template (not a schema field). The
 * executionBoundary stays `untested` because the real enforcement does not exist to
 * be observed: Phase 0 unit tests exercise only the denial POLICY through a test
 * double (a policy/adapter check), never real OS enforcement. A probe on the
 * designated Windows runner would fill it ONLY once the deferred launcher exists.
 */
export const EXECUTION_BOUNDARY_DEFERRAL =
  "executionBoundary left untested (unsupported-unimplemented): " +
  CONFINEMENT_UNIMPLEMENTED_REASON +
  ". Phase 0 unit tests prove only the denial policy through a test double (a " +
  "policy/adapter check, never proof of real OS enforcement); a probe on the " +
  "designated Windows runner would fill it only once the launcher exists.";

/**
 * The single, exact reason the standalone `afw` executable's real ACP transport (to
 * `opencode acp`) is UNSUPPORTED in Phase 0: the real Agent Client Protocol transport
 * that would drive a live `opencode acp` session is not implemented in the shipping
 * entry — it is exercised only on the designated Windows acceptance runner (task
 * T11). The CLI's ACP transport reuses THIS one string so the honest cause is stated
 * identically wherever the deferral surfaces (the CLI stub, the acp-live acceptance
 * leg — review acceptance-r3 #10). It is a transport-wiring deferral, distinct from
 * the OS-confinement deferral (`CONFINEMENT_UNIMPLEMENTED_REASON`).
 */
export const ACP_TRANSPORT_UNIMPLEMENTED_REASON =
  "the real ACP transport to `opencode acp` is not implemented in the shipping `afw` " +
  "entry (the live Agent Client Protocol session that would drive `opencode acp` is " +
  "wired and proven only on the designated Windows acceptance runner, task T11); off " +
  "that runner the standalone entry has no ACP transport to attempt";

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

/** The eight shipped production driver templates, keyed by driver id. */
export function capabilityTemplates(): Record<string, CapabilityRecord> {
  return {
    "claude-cli": claudeCliTemplate(),
    "codex-exec": codexExecTemplate(),
    "agy-cli": agyCliTemplate(),
    "acp-generic": acpGenericTemplate(),
    opencode: opencodeTemplate(),
    hermes: hermesTemplate(),
    "pi-rpc": piRpcTemplate(),
    copilot: copilotTemplate(),
  };
}
