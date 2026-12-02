// TEST-ONLY fixtures for the GATE-2 engine self-tests: synthetic runner provisioning
// reports, harness hosts and Phase-1 contexts. All original; nothing here is evidence.

import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import * as path from "node:path";
import {
  canonicalJson,
  EMPTY_PROVISIONING_DECLARATION,
  evidenceDigest,
  HARNESS_IDS,
  RUNNER_PROVISIONING_ITEMS,
  type HarnessId,
  type Phase1Pins,
  type ProbeReport,
  type ProvisioningDeclaration,
  type ProvisioningItemId,
  type ProvisioningReport,
} from "@afw/schemas";
import { OsBoundaryLauncher, PooledIdentitySource } from "@afw/workflow";
// needs-W67-INT: barrel export of the concrete route enumerator (`driverRouteEnumerator`).
import { driverRouteEnumerator } from "../../../../packages/workflow/src/drivers/route-enumerator.ts";
import { repoRoot, resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import type { Gate2Summary, Phase1Context, Phase1DaemonFactory, RouteOutcome } from "../../lib/phase1.ts";
import { readPhase1Pins } from "../../lib/phase1.ts";
import type { HarnessHost } from "../detect.ts";
import { harnessExecutable } from "../detect.ts";
import { deriveCapabilityRecord } from "../assemble.ts";
import { gate2EvidenceRoot } from "../evidence.ts";
import { productionDaemonFactory } from "./rehearsal.ts";

/** The self-test runner tuple's probe policy label (copied into the context, as composition does). */
export const SELFTEST_POLICY = "selftest-probe-policy";
/** The trusted runner tuple the self-test engine options carry. */
export const SELFTEST_RUNNER = Object.freeze({ policy: SELFTEST_POLICY });

/** A runner (OS) provisioning report: every `os.*` item, the listed ones missing. */
export function runnerReport(missing: readonly ProvisioningItemId[]): ProvisioningReport {
  return { checks: RUNNER_PROVISIONING_ITEMS.map((id) => missing.includes(id)
    ? { id, present: false, remediation: `provision ${id} on the designated runner` }
    : { id, present: true }) };
}

/**
 * Today's runner, as `scripts/provision-check.ts` observes it: a Windows host with a
 * protected run registry, but without worker accounts, SIDs, credential references,
 * creation right or egress rule group.
 */
export const TODAY_RUNNER_MISSING: readonly ProvisioningItemId[] =
  RUNNER_PROVISIONING_ITEMS.filter((id) => id !== "os.windows-host" && id !== "os.run-registry-protected");

/** A synthetic harness host: which harness answers which version, which has a credential source, and the route/operator items. */
export function fakeHarnessHost(input: {
  readonly installed?: Partial<Record<HarnessId, string>>;
  readonly binaries?: Partial<Record<HarnessId, string>>;
  readonly auth?: readonly HarnessId[];
  /** The named ACP peers configured for the generic client (each its own route item). */
  readonly acpPeers?: readonly string[];
  readonly freeModel?: boolean;
  readonly operator?: boolean;
} = {}): HarnessHost & { readonly asked: string[] } {
  const asked: string[] = [];
  const harnessOf = (executable: string) => HARNESS_IDS.find((h) => harnessExecutable(h) === executable);
  return {
    asked,
    which(executable) {
      asked.push(`which:${executable}`);
      const harness = harnessOf(executable);
      if (!harness || input.installed?.[harness] === undefined) return null;
      return input.binaries?.[harness] ?? `offline-path-of-${executable}`;
    },
    version(executable) {
      asked.push(`version:${executable}`);
      const harness = harnessOf(executable);
      const version = harness ? input.installed?.[harness] : undefined;
      return version === undefined ? undefined : `${executable} ${version}`;
    },
    credentialSource: (harness) => input.auth?.includes(harness) ? `env:AFW_OFFLINE_${harness.toUpperCase()}_SOURCE` : undefined,
    acpPeerConfigured: (peer) => input.acpPeers?.includes(peer) ?? false,
    opencodeFreeModelReachable: () => input.freeModel ?? false,
    operatorHarnessProvisioned: () => input.operator ?? false,
  };
}

/** The pins with the given slots filled over the committed ones. */
export function pinsWith(base: Phase1Pins, fill: { readonly harnesses?: Partial<Record<HarnessId, string>>; readonly models?: Partial<Record<HarnessId, string>> }): Phase1Pins {
  return {
    harnesses: Object.freeze({ ...base.harnesses, ...fill.harnesses }),
    models: Object.freeze({ ...base.models, ...fill.models }),
  };
}

/** The committed pins of this checkout. */
export function committedPins(): Phase1Pins {
  return readPhase1Pins(repoRoot());
}

const revisions: string[] = [];

/** A fresh self-test revision (its evidence directory is removed by `cleanupSelftestEvidence`). */
export function selftestRevision(): string {
  const revision = `selftest-${randomUUID()}`;
  revisions.push(revision);
  return revision;
}

/** Remove every self-test evidence directory this process created. */
export function cleanupSelftestEvidence(): void {
  const workRoot = resolveWorkRoot().workRoot;
  for (const revision of revisions.splice(0)) {
    rmSync(path.join(workRoot, ...gate2EvidenceRoot(revision).split("/")), { recursive: true, force: true });
  }
}

/** A Phase-1 context for the engine (production enumerator; injected detection, daemon and exercisers). */
export function selftestContext(overrides: Partial<Phase1Context> = {}): Phase1Context {
  const unprovisioned = () => new OsBoundaryLauncher({ platform: "win32", identitySource: new PooledIdentitySource([]) });
  return {
    workRoot: resolveWorkRoot().workRoot,
    repoRoot: repoRoot(),
    revision: selftestRevision(),
    hostOS: "windows",
    policy: SELFTEST_POLICY,
    provisioning: runnerReport(TODAY_RUNNER_MISSING),
    declaration: EMPTY_PROVISIONING_DECLARATION,
    liveSpend: false,
    pins: committedPins(),
    daemonFactory: productionDaemonFactory satisfies Phase1DaemonFactory,
    launcherFactory: unprovisioned,
    routes: driverRouteEnumerator,
    ...overrides,
  };
}

/** A declaration of the given harnesses and items. */
export function declarationOf(harnesses: readonly HarnessId[], items: readonly ProvisioningItemId[] = []): ProvisioningDeclaration {
  return { items: [...items], harnesses: HARNESS_IDS.filter((h) => harnesses.includes(h)) };
}

/** A deep copy of a summary (mutations never touch the original). */
export function cloneSummary(summary: Gate2Summary): Gate2Summary {
  return structuredClone(summary);
}

/** The mutable route row of a summary. */
export function rowOf(summary: Gate2Summary, driver: keyof Gate2Summary["drivers"], route: string): RouteOutcome & Record<string, unknown> {
  const row = summary.drivers[driver].routes.find((r) => r.route === route);
  if (!row) throw new Error(`no row ${driver}/${route}`);
  return row as RouteOutcome & Record<string, unknown>;
}

/**
 * Re-bind a mutated report into its row exactly as an honest engine would (recomputed
 * digest, re-derived record, the row's digest, and the registry provenance of that probe),
 * so the ONLY defect left is the mutation itself.
 */
export function rebindReport(summary: Gate2Summary, driver: keyof Gate2Summary["drivers"], route: string, mutate: (report: Record<string, any>) => void): void {
  const row = rowOf(summary, driver, route);
  const report = row.report as unknown as Record<string, any>;
  const previous = report.evidenceDigest as string;
  mutate(report);
  const { evidenceDigest: _old, ...payload } = report;
  report.evidenceDigest = evidenceDigest(payload);
  (row as Record<string, unknown>).digest = report.evidenceDigest;
  const record = deriveCapabilityRecord(report as unknown as ProbeReport);
  if (record) (row as Record<string, unknown>).record = record;
  for (const r of summary.registry.rows) {
    if (r.provenance.probe === row.probeId && r.provenance.digest === previous) r.provenance.digest = report.evidenceDigest;
  }
}

/** True when two JSON values are canonically equal. */
export function sameJson(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}
