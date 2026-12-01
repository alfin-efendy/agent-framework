// The GATE-2 evidence layout (plan phase-1-wave-6-7 sections 2.5 and 4 W6-PROBE
// deliverable 6). Every artifact of one GATE-2 run lives under
// `<AFW_WORK_ROOT>/suites/gate-2/<revision>/` (`gateEvidenceDir`):
//
//   summary.json                                   the Gate2Summary (routes inline)
//   provisioning.json                              merged detection, declaration, bound snapshot
//   route-inventory.json                           the trusted inventory the rows came from
//   registry.json                                  the harness-tools registry
//   routes/<driver>/<route>/probe-report.json      one probe report per route
//   routes/<driver>/<route>/capability-record.json the derived record (absent for a failed route)
//   diagnostics/<driver>/<route>.json              a failure's redacted diagnostics (never evidence)
//
// Paths inside the summary are relative to the evidence root; printed paths use
// `<AFW_WORK_ROOT>`. The directory is regenerated whole on every run at a revision.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { canonicalJson, routeInventoryDigest, type Phase1DriverId, type ProbeReport, type ProvisioningSnapshot } from "@afw/schemas";
import { gateEvidenceDir, printableEvidencePath, type Gate2Summary } from "../lib/phase1.ts";
import { carriesMachinePath } from "./paths.ts";

/** The evidence root of a revision, relative to the work root. */
export function gate2EvidenceRoot(revision: string): string {
  return gateEvidenceDir("gate-2", revision);
}

export const SUMMARY_PATH = "summary.json";
export const PROVISIONING_PATH = "provisioning.json";
export const ROUTE_INVENTORY_PATH = "route-inventory.json";
export const REGISTRY_PATH = "registry.json";

/** A route's probe-report path, relative to the evidence root. */
export function reportPathOf(driver: Phase1DriverId, route: string): string {
  return `routes/${driver}/${route}/probe-report.json`;
}
/** A route's capability-record path, relative to the evidence root. */
export function recordPathOf(driver: Phase1DriverId, route: string): string {
  return `routes/${driver}/${route}/capability-record.json`;
}
/** A route's diagnostics path, relative to the evidence root. */
export function diagnosticsPathOf(driver: Phase1DriverId, route: string): string {
  return `diagnostics/${driver}/${route}.json`;
}

/** A failure's diagnostics for one route (redacted; never linked as evidence). */
export interface RouteDiagnostics {
  readonly driver: Phase1DriverId;
  readonly route: string;
  readonly reason: string;
  /** The exercised report the engine assembled but could not verify (kept for diagnosis only). */
  readonly unverified?: ProbeReport;
}

function serialize(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Write one run's evidence under the work root (the revision's directory is replaced
 * whole). Refuses to write any artifact that carries the physical work root or the
 * repository root. Returns the printable evidence root.
 */
export function writeGate2Evidence(input: {
  readonly workRoot: string;
  readonly repoRoot?: string;
  readonly summary: Gate2Summary;
  readonly snapshot: ProvisioningSnapshot;
  readonly diagnostics: readonly RouteDiagnostics[];
}): string {
  const { summary } = input;
  const files = new Map<string, string>();
  files.set(SUMMARY_PATH, serialize(summary));
  files.set(PROVISIONING_PATH, serialize({ report: summary.provisioning, declaration: summary.declaration, snapshot: input.snapshot }));
  files.set(ROUTE_INVENTORY_PATH, serialize({ inventory: summary.routeInventory, digest: routeInventoryDigest(summary.routeInventory) }));
  files.set(summary.registryPath, serialize(summary.registry));
  for (const driver of Object.values(summary.drivers)) {
    for (const route of driver.routes) {
      files.set(route.reportPath, serialize(route.report));
      if (route.record && route.recordPath) files.set(route.recordPath, serialize(route.record));
    }
  }
  for (const item of input.diagnostics) files.set(diagnosticsPathOf(item.driver, item.route), serialize(item));
  for (const [relative, text] of files) {
    if (carriesMachinePath(text, input)) throw new Error(`the GATE-2 artifact ${relative} carries a machine path`);
  }
  const root = path.join(input.workRoot, ...summary.evidenceRoot.split("/"));
  rmSync(root, { recursive: true, force: true });
  for (const [relative, text] of files) {
    const target = path.join(root, ...relative.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text, "utf8");
  }
  return printableEvidencePath(summary.evidenceRoot);
}

/** Read a written summary back (for finalize or an independent re-evaluation). */
export function readGate2Summary(workRoot: string, revision: string): Gate2Summary {
  const root = path.join(workRoot, ...gate2EvidenceRoot(revision).split("/"));
  return JSON.parse(readFileSync(path.join(root, SUMMARY_PATH), "utf8")) as Gate2Summary;
}

/** True when every linked report and record on disk equals the summary's inline copy. */
export function evidenceOnDiskMatches(workRoot: string, summary: Gate2Summary): boolean {
  const root = path.join(workRoot, ...summary.evidenceRoot.split("/"));
  const read = (relative: string) => JSON.parse(readFileSync(path.join(root, ...relative.split("/")), "utf8")) as unknown;
  try {
    if (canonicalJson(read(summary.registryPath)) !== canonicalJson(summary.registry)) return false;
    for (const driver of Object.values(summary.drivers)) {
      for (const route of driver.routes) {
        if (canonicalJson(read(route.reportPath)) !== canonicalJson(route.report)) return false;
        if (route.record && (!route.recordPath || canonicalJson(read(route.recordPath)) !== canonicalJson(route.record))) return false;
      }
    }
  } catch {
    return false;
  }
  return true;
}
