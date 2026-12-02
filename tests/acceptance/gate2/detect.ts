// GATE-2 harness-side prerequisite detection (plan phase-1-wave-6-7 sections 2.2, 2.3,
// 4 W6-PROBE deliverable 2, and 5; spec sections 10, 12.2 and 14).
//
// Detection inspects HARNESS and RUNNER state independently of the code under test:
//   - `harness.<h>.installed`: the harness executable resolves on PATH AND answers its
//     own read-only `--version` (no model call); when the harness version is pinned the
//     answer must carry the pinned version, so a different installed version is the
//     pinned harness being absent, never a silent substitute;
//   - `harness.<h>.version-pinned` / `model-pinned`: the pin slots (`pinChecks`, the one
//     rule the report check also applies);
//   - `harness.<h>.auth`: present only when the harness credential SOURCE is established
//     without reading a credential (BYOK: where it comes from, never its value);
//   - the route items (one per named ACP peer, `route.acp-generic.<peer>.peer`) and the
//     operator items (live-spend consent from the explicit flag).
//
// The OS items (`os.*`) are NOT detected here: they arrive as the injected runner
// provisioning report (`Phase1Context.provisioning`, the Round-A snapshot types) that
// the composition root fills from the Windows provisioning detector. The two reports
// are merged (`mergeProvisioningReports`: a contradiction throws) and bound with the
// operator declaration into the snapshot every route is classified against. A snapshot
// that does not cover the whole vocabulary is a wiring defect and THROWS — a missing
// detector can never surface as an honest `unsupported`.

import {
  HARNESS_IDS,
  ROUTE_PROVISIONING_ITEMS,
  mergeProvisioningReports,
  pinChecks,
  provisioningSnapshotError,
  provisioningSnapshotOf,
  type HarnessId,
  type Phase1Pins,
  type ProvisioningCheck,
  type ProvisioningDeclaration,
  type ProvisioningItemId,
  type ProvisioningReport,
  type ProvisioningSnapshot,
} from "@afw/schemas";
import { probeHarness } from "../lib/harness.ts";
import { liveSpendCheck } from "../lib/phase1.ts";

/** The executable each harness is launched as (independent of the drivers' own tables). */
export const HARNESS_EXECUTABLES: Readonly<Partial<Record<HarnessId, string>>> = Object.freeze({
  claude: "claude",
  codex: "codex",
  agy: "agy",
  opencode: "opencode",
  pi: "pi",
  hermes: "hermes",
  copilot: "copilot",
});

/** A harness's executable name: its table entry, else the harness id itself (the vocabulary may grow). */
export function harnessExecutable(harness: HarnessId): string {
  return (Object.hasOwn(HARNESS_EXECUTABLES, harness) ? HARNESS_EXECUTABLES[harness] : undefined) ?? harness;
}

/**
 * The runner-side state the harness detection reads. The default host reads the real
 * runner; the composition root may supply a richer one (for example the `afw doctor`
 * credential-source inventory). Nothing here ever reads a credential value.
 */
export interface HarnessHost {
  /** The resolved location of an executable on PATH, or null (it is never run here). */
  which(executable: string): string | null;
  /** The harness's own read-only `--version` answer (no model call), or undefined when it did not answer. */
  version(executable: string): string | undefined;
  /**
   * A non-secret label for WHERE the harness credential comes from (for example
   * `env:<VAR>` or `config-present`), established without reading a credential; undefined
   * when it cannot be established (the item is then missing — detection is never assumed).
   */
  credentialSource(harness: HarnessId): string | undefined;
  /** Whether the generic ACP client has the named peer configured (`route.acp-generic.<peer>.peer`). */
  acpPeerConfigured(peer: string): boolean;
  /** Whether a live check reached the OpenCode free-model provider (`route.opencode-free-model.reachable`). */
  opencodeFreeModelReachable(): boolean;
  /** Whether operator harness provisioning (hosts without a harness id) is established (`operator.harness-provisioning`). */
  operatorHarnessProvisioned(): boolean;
}

/**
 * The default host: PATH resolution and the harness's own `--version` answer in a
 * minimal, work-root-private environment. It establishes NO credential source, NO
 * ACP peer, NO free-model reachability and NO operator harness provisioning on its own:
 * each needs the composition root's own detector, so each is reported missing (with its
 * remediation) until one is supplied.
 */
export function defaultHarnessHost(): HarnessHost {
  return {
    which: (executable) => Bun.which(executable) ?? null,
    version: (executable) => {
      const probe = probeHarness(executable);
      return probe.responded ? probe.version : undefined;
    },
    credentialSource: () => undefined,
    acpPeerConfigured: () => false,
    opencodeFreeModelReachable: () => false,
    operatorHarnessProvisioned: () => false,
  };
}

function check(id: ProvisioningItemId, present: boolean, remediation: string): ProvisioningCheck {
  return present ? { id, present } : { id, present, remediation };
}

/** Whether a version answer carries the pinned version as a whole token. */
function carriesVersion(answer: string, pinned: string): boolean {
  const escaped = pinned.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^0-9A-Za-z.])v?${escaped}($|[^0-9A-Za-z])`).test(answer);
}

/** The `harness.<h>.installed` check for one harness. */
function installedCheck(host: HarnessHost, harness: HarnessId, pinnedVersion: string | null): ProvisioningCheck {
  const id = `harness.${harness}.installed` as ProvisioningItemId;
  const executable = harnessExecutable(harness);
  if (host.which(executable) === null) return check(id, false, `install the ${harness} harness CLI on this runner`);
  const answer = host.version(executable);
  if (answer === undefined) return check(id, false, `the ${harness} harness CLI did not answer its version probe; repair the installation`);
  if (pinnedVersion !== null && !carriesVersion(answer, pinnedVersion)) {
    return check(id, false, `the installed ${harness} harness CLI is not the pinned version; install the pinned version`);
  }
  return check(id, true, "");
}

/**
 * Detect every harness-side item (all per-harness items, the route items and the
 * operator items) from the host, the pin slots and the live-spend flag. The result
 * carries no secret and no machine path.
 */
export function detectHarnessProvisioning(host: HarnessHost, pins: Phase1Pins, liveSpend: boolean): ProvisioningReport {
  const checks: ProvisioningCheck[] = [];
  for (const harness of HARNESS_IDS) {
    const pinned: string | null | undefined = (pins.harnesses as Readonly<Partial<Record<HarnessId, string | null>>>)[harness];
    checks.push(installedCheck(host, harness, pinned ?? null));
    const source = host.credentialSource(harness);
    checks.push(check(`harness.${harness}.auth` as ProvisioningItemId, typeof source === "string" && source.trim() !== "",
      `establish the ${harness} harness credential source (bring your own login; it is recorded by source, never read)`));
  }
  checks.push(...pinChecks(pins));
  checks.push(check("route.pi-acp.peer", false, "no Pi ACP peer is shipped for this runner; the Pi ACP route stays withheld"));
  // One item per named ACP peer: a missing single peer withholds only its own route.
  for (const item of ROUTE_PROVISIONING_ITEMS) {
    const peer = /^route.acp-generic.(.+).peer$/.exec(item)?.[1];
    if (peer) checks.push(check(item, host.acpPeerConfigured(peer), `configure the named ACP peer ${peer} for the generic ACP client`));
  }
  checks.push(check("route.opencode-free-model.reachable", host.opencodeFreeModelReachable(),
    "establish reachability of the OpenCode free-model provider from this runner"));
  checks.push(liveSpendCheck(liveSpend));
  checks.push(check("operator.harness-provisioning", host.operatorHarnessProvisioned(),
    "provision the hosts that have no harness id and record the provisioning"));
  return mergeProvisioningReports({ checks });
}

/** The merged detection and the snapshot the routes are classified against. */
export interface Gate2Provisioning {
  readonly report: ProvisioningReport;
  readonly snapshot: ProvisioningSnapshot;
}

/** A GATE-2 input the engine cannot classify against (a wiring defect: never `unsupported`). */
export class Gate2InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Gate2InputError";
  }
}

/**
 * Merge the injected runner report with the harness detection and bind the operator
 * declaration. Throws `Gate2InputError` on contradictory detection (the same item
 * detected both present and missing) and on a snapshot that does not cover the whole
 * vocabulary and every declared item.
 */
export function gate2Provisioning(
  runnerReport: ProvisioningReport,
  harnessReport: ProvisioningReport,
  declaration: ProvisioningDeclaration,
): Gate2Provisioning {
  let report: ProvisioningReport;
  try {
    report = mergeProvisioningReports(runnerReport, harnessReport);
  } catch (error) {
    throw new Gate2InputError(`the provisioning detection is contradictory: ${(error as Error).message}`);
  }
  const snapshot = provisioningSnapshotOf(report, declaration);
  const problem = provisioningSnapshotError(snapshot);
  if (problem) throw new Gate2InputError(`the provisioning snapshot is incomplete: ${problem}`);
  return { report, snapshot };
}
