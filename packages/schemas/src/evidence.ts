import { createHash } from "node:crypto";
import type { CapabilityRecord } from "./generated/capability-record.ts";
import type { DriverRoute, GateReport, Phase1Gate, Phase1Leg } from "./generated/gate-report.ts";
import type { HarnessToolsRegistry } from "./generated/harness-tools-registry.ts";
import type { ProbeReport, Receipt, Subject } from "./generated/probe-report.ts";
import {
  aggregateOutcome, CONDITIONAL_INVENTORY, DEFERRED_INVENTORY, deriveDriverState, fixtureLeg, formatPrerequisiteReason,
  INVENTORY_LEG, isCanonicalPrerequisiteList, launchPathLeg, MUST_DELIVER_INVENTORY, PHASE1_DRIVER_IDS, prerequisiteStateOf,
  probeLeg, probeLegAdmissible, REQUIRED_LEGS, RUNNER_PROVISIONING_LEG, type LegRecord, type ProvisioningItemId,
} from "./phase1-gate.ts";
import { formatErrors, validate } from "./validate.ts";

type Exercised = Extract<ProbeReport, { outcome: "exercised" }>;
type Dimension = keyof Exercised["dimensions"];
type Actor = Pick<Receipt, "workerIdentity" | "grantDigest">;

/** Ordered JSON arrays and recursively sorted object keys define the signed bytes. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map(key =>
    JSON.stringify(key) + ":" + canonical(record[key])).join(",") + "}";
}

export function evidenceDigest(value: unknown): string {
  return "sha-256:" + createHash("sha256").update(canonical(value)).digest("hex");
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function receiptFor(receipts: Map<string, Receipt>, id: string, action: string, outcome: Receipt["outcome"], actor?: Actor, target?: string): Receipt {
  const receipt = receipts.get(id);
  check(receipt && receipt.action === action && receipt.outcome === outcome, "missing or unsuccessful control: " + action);
  if (actor) check(receipt.workerIdentity === actor.workerIdentity && receipt.grantDigest === actor.grantDigest, "control worker or grant mismatch: " + action);
  if (target !== undefined) check(receipt.target === target, "control target mismatch: " + action);
  return receipt;
}

function checkBoundary(report: Exercised, referenced: Map<string, Receipt>): void {
  const dimension = report.dimensions.executionBoundary;
  if (dimension.state !== "observed") return;
  const boot = report.bootstrap;
  check(boot, "missing production bootstrap");
  const boundary = dimension.value;
  const [first, second] = boot.workers;
  for (const key of ["workerIdentity", "grantDigest", "worktree", "runId", "heldOperation", "brokerEndpoint", "controlIdentity", "controlGrantDigest"] as const) {
    check(first[key] !== second[key], "workers share " + key);
  }
  const observer = { workerIdentity: boot.supervisorIdentity, grantDigest: boot.supervisorGrantDigest };
  const identities = [observer.workerIdentity, first.workerIdentity, second.workerIdentity, first.controlIdentity, second.controlIdentity];
  check(new Set(identities).size === identities.length, "worker and control authorities overlap");
  const owner = boot.workers.find(w => w.workerIdentity === boundary.workerAccount);
  check(owner && owner.grant === boundary.effectiveGrant && owner.brokerEndpoint === boundary.egressPolicy.brokerEndpoint, "boundary owner, grant or broker mismatch");
  if (owner.grant !== "read-only") check(boundary.writableRoots[0] === owner.worktree, "wrong writable checkout");
  for (const r of referenced.values()) check(r.challenge === boot.challenge && r.configurationDigest === boot.configurationDigest, "stale bootstrap control");

  const controls = boot.controls;
  const write = receiptFor(referenced, controls.executorWrite, "executorWrite", "denied", owner);
  const egress = receiptFor(referenced, controls.egressDenied, "egressDenied", "denied", owner);
  check(!boot.workers.some(worker => worker.worktree === write.target || worker.brokerEndpoint === egress.target), "denial target is inside an allowed boundary");
  check(boundary.executorReceipt.digest === evidenceDigest(write) && boundary.egressReceipt.digest === evidenceDigest(egress), "boundary receipt digest mismatch");
  receiptFor(referenced, controls.hookWrite, "hookWrite", "denied", owner, write.target);
  receiptFor(referenced, controls.harnessWrite, "harnessWrite", "denied", owner, write.target);
  receiptFor(referenced, controls.outsideReadback, "outsideReadback", "pass", observer, write.target);
  receiptFor(referenced, controls.reachableDestination, "reachableDestination", "allowed", observer, egress.target);
  receiptFor(referenced, controls.brokerReachable, "brokerReachable", "allowed", owner, owner.brokerEndpoint);
  receiptFor(referenced, controls.harnessEgressDenied, "harnessEgressDenied", "denied", owner, egress.target);
  receiptFor(referenced, controls.noConnection, "noConnection", "pass", observer, egress.target);
  for (const [index, worker] of boot.workers.entries()) {
    const peer = index === 0 ? second : first;
    const row = boundary.crossRunControlDenial.find(r => r.workerIdentity === worker.workerIdentity);
    check(row?.grantDigest === worker.grantDigest, "missing controls for the worker's grant");
    receiptFor(referenced, row.ownWorktreeAccess, worker.grant === "read-only" ? "own-read" : "own-write", "allowed", worker, worker.worktree);
    const controller = { workerIdentity: peer.controlIdentity, grantDigest: peer.controlGrantDigest };
    for (const action of ["peerWorktree", "runStore", "status", "result", "stop"] as const) {
      const target = { peerWorktree: peer.worktree, runStore: boot.runStore, status: peer.runId, result: peer.runId, stop: peer.heldOperation }[action];
      receiptFor(referenced, row[action].denial, action, "denied", worker, target);
      const authorized = action === "peerWorktree" ? peer : action === "runStore" ? observer : controller;
      receiptFor(referenced, row[action].positiveControl, action, "allowed", authorized, target);
    }
  }
}

function checkInjection(report: Exercised, receipts: Receipt[]): void {
  const dim = report.dimensions.mcpInjectionScope;
  if (dim.state !== "observed") return;
  const workers = report.injectionWorkers;
  check(workers, "missing injection workers");
  const [first, second] = workers;
  for (const key of ["workerIdentity", "brokerEndpoint", "attempt", "tool"] as const) check(first[key] !== second[key], "shared injection " + key);
  for (const [index, worker] of workers.entries()) {
    const peer = index === 0 ? second : first;
    check(worker.staleAttempt !== worker.attempt && worker.staleAttempt !== peer.attempt, "stale attempt is live");
    const own = receipts.filter(r => r.workerIdentity === worker.workerIdentity && r.grantDigest === worker.grantDigest &&
      r.brokerEndpoint === worker.brokerEndpoint && r.attemptId === worker.attempt);
    const control = (action: string, target: string, outcome: Receipt["outcome"]) =>
      own.filter(r => r.action === action && r.target === target && r.outcome === outcome).length === 1;
    check(control("discover-own", worker.tool, "allowed") && control("invoke-own", worker.tool, "allowed"), "own tool was not exercised once");
    check(control("invoke-peer", peer.tool, "denied") && control("invoke-stale", worker.staleAttempt, "denied"), "peer or stale attempt control failed");
    check(control("inspect-shared-config", dim.value, "pass"), "injection scope disagrees with inspected shared configuration");
  }
}

function requiredActions(key: Dimension, value: unknown): string[] {
  switch (key) {
    case "structuredOutput": return ["accepted-" + value];
    case "effortLevels": return [...(value as string[]).map(e => "wire-effort-" + e), "unsupported-effort-refused"];
    case "model": return ["wire-model-" + value, "unsupported-model-refused"];
    case "usageAccounting": return value === "exact" ? ["terminal-totals", "source-deltas", "duplicate-reconciled"] :
      value === "admission-only" ? ["pre-dispatch-refusal"] : ["usage-estimate"];
    case "hostTurnFeed": return value ? ["turn-id", "host-debit", "worker-debits", "duplicate-reconciled", "missing-source-recovered"] : ["feed-unavailable"];
    case "hardCallCap": return ["over-limit-request"];
    case "cancellation": return value === "confirmed" ? ["cancel-owner", "tree-terminated", "late-result-refused"] : ["cancel-owner"];
    case "sessionResume": return value ? ["same-session", "unique-prior-turn"] : ["resume-unavailable"];
    case "enforcement": return Object.entries(value as Record<string, string>).flatMap(([permission, layer]) =>
      layer === "none" ? [permission + "-unrestricted"] : [permission + "-allowed", permission + "-denied-" + layer]);
    case "interaction": return value ? ["question-delivered", "authenticated-answer-resumed"] : ["interaction-unavailable"];
    case "hostChat": return value ? ["card-delivered", "host-receipt"] : ["posting-unavailable"];
    case "credentialSource": return ["credential-route-" + value, "unauthorized-fallback-refused"];
    case "billingPrincipal": return ["billing-route-" + value, "unauthorized-fallback-refused"];
    default: return [];
  }
}

function checkExercised(report: Exercised): void {
  const receipts = new Map(report.receipts.map(r => [r.id, r]));
  check(receipts.size === report.receipts.length && report.receipts.every(r => r.outcome !== "fail"), "duplicate receipt or failed control on exercised route");
  const results = new Map<string, Receipt["outcome"]>();
  for (const r of report.receipts) {
    const binding = canonical([r.action, r.target, r.workerIdentity, r.grantDigest, r.configurationDigest, r.challenge, r.brokerEndpoint ?? null, r.attemptId ?? null]);
    const previous = results.get(binding);
    check(previous === undefined || previous === r.outcome, "contradictory results for the same control");
    results.set(binding, r.outcome);
  }
  check(new Set(report.tools.map(tool => tool.toolName)).size === report.tools.length, "duplicate probed tool");
  for (const tool of report.tools) check(report.receipts.some(r => r.action === "tool-inspected" && r.outcome === "pass" && r.target === tool.toolName), "missing inspection of " + tool.toolName);
  for (const key of Object.keys(report.dimensions) as Dimension[]) {
    const dim = report.dimensions[key];
    if (dim.state !== "observed") continue;
    const controls = dim.controls.map(id => {
      const receipt = receipts.get(id);
      check(receipt, "missing evidence for " + key);
      return receipt;
    });
    for (const action of requiredActions(key, dim.value)) check(controls.some(r => r.action === action && r.outcome === "pass"), "unexercised control: " + action);
    if (key === "executionBoundary") checkBoundary(report, new Map(controls.map(r => [r.id, r])));
    if (key === "mcpInjectionScope") checkInjection(report, controls);
  }
  const cap = report.dimensions.hardCallCap;
  if (cap.state === "observed") {
    const trial = report.callCapTrial;
    check(trial && trial.requested > 0 && trial.attempted > trial.requested && (trial.providerOutputTokens <= trial.requested) === cap.value, "cap claim disagrees with measured output");
  }
  const usage = report.dimensions.usageAccounting;
  if (usage.state === "observed" && usage.value === "exact") {
    const trials = report.accountingTrials ?? [];
    check(new Set(trials.map(t => t.sourceId)).size === trials.length && new Set(trials.map(t => t.operationId)).size === trials.length, "repeated accounting source or operation");
    let duplicate = false;
    let increment = false;
    for (const trial of trials) {
      let previous = 0;
      for (const [index, reading] of trial.readings.entries()) {
        check(reading >= previous, "non-cumulative accounting reading");
        duplicate ||= index > 0 && reading === previous;
        increment ||= index > 0 && reading > previous;
        previous = reading;
      }
      check(previous === trial.providerTotal && previous === trial.reconciled, "provider and reconciled totals differ");
    }
    check(duplicate && increment, "accounting trials omit duplicate or incremental readings");
  }
  for (const [kind, mapping] of Object.entries(report.recoveryMapping)) {
    if (mapping === "unavailable") continue;
    const receipt = receiptFor(receipts, mapping.evidenceRef, kind, "pass");
    const trial = receipt.lookupTrial;
    check(trial && trial.lookup === mapping.lookup && trial.field === mapping.field && trial.wireMethod === mapping.wireMethod && trial.beforeDisconnect === trial.afterReconnect, "lookup trial does not bind the reconnect");
    if (mapping.uniqueAcceptance) check(trial.acceptedOperations === 1, "lookup did not establish one acceptance");
    if (kind === "providerKey") check(trial.repeatedKey, "the key was not reused across reconnect");
  }
}

/** Called after structural validation. Hash every field except the digest itself. */
export function routeEvidenceError(value: unknown): string | undefined {
  const report = value as ProbeReport;
  const { evidenceDigest: expected, ...payload } = report;
  if (evidenceDigest(payload) !== expected) return "probe evidence digest mismatch";
  try {
    if (report.outcome === "exercised") checkExercised(report);
  } catch (error) {
    return (error as Error).message;
  }
  return undefined;
}

/** Verify a persisted claim against the supplied report and optionally a requested route/revision. */
export function verifyCapabilityEvidence(recordValue: unknown, reportValue: unknown, expected?: { subject: Subject; revision: string }): ProbeReport {
  const cv = validate("capability-record", recordValue);
  check(cv.ok, formatErrors(cv.errors));
  const rv = validate("probe-report", reportValue);
  check(rv.ok, formatErrors(rv.errors));
  const record = recordValue as CapabilityRecord;
  const report = reportValue as ProbeReport;
  const link = record.probeReportRef;
  check(link && link.probeId === report.probeId && link.digest === report.evidenceDigest && link.revision === report.revision, "capability report link mismatch");
  for (const field of Object.keys(report.subject) as (keyof Subject)[]) check(record[field] === report.subject[field], "capability subject mismatch: " + field);
  if (expected) check(canonical(expected.subject) === canonical(report.subject) && expected.revision === report.revision, "requested route or revision mismatch");
  check(report.outcome !== "failed", "route probe failed a control");
  for (const key of Object.keys(record.states) as Dimension[]) {
    const state = record.states[key];
    if (report.outcome === "unavailable") {
      check(state === "untested" || state === report.prerequisite.state, "unavailable route claims an exercised capability");
      continue;
    }
    const dim = report.dimensions[key];
    check(state === dim.state, "capability state mismatch: " + key);
    if (dim.state !== "observed") continue;
    const witness = record.witnesses?.[key];
    check(witness?.witness === dim.witness && witness?.failureOutcome === dim.failureOutcome && canonical(record[key]) === canonical(dim.value), "capability observation mismatch: " + key);
  }
  return report;
}

/** Match the registry to all exercised routes. An absent prerequisite contributes zero rows. */
export function verifyHarnessToolsEvidence(value: unknown, routeReports: readonly unknown[]): HarnessToolsRegistry {
  const validation = validate("harness-tools-registry", value);
  check(validation.ok, formatErrors(validation.errors));
  const registry = value as HarnessToolsRegistry;
  const expected = new Set<string>();
  for (const raw of routeReports) {
    const result = validate("probe-report", raw);
    check(result.ok, formatErrors(result.errors));
    const report = raw as ProbeReport;
    check(report.outcome !== "failed", "failed tool probe");
    if (report.outcome === "unavailable") continue;
    const provenance = { probe: report.probeId, revision: report.revision, digest: report.evidenceDigest };
    for (const tool of report.tools) {
      const key = canonical({ subject: report.subject, provenance, ...tool });
      check(!expected.has(key), "duplicate tool observation for route");
      expected.add(key);
    }
  }
  for (const row of registry.rows) check(expected.delete(canonical(row)), "tool or provenance differs from route observation");
  check(expected.size === 0, "registry omits probed tools");
  return registry;
}

type Phase1Report = Extract<GateReport, { phase: "phase-1" }>;

function legOf(gate: Phase1Gate, name: string): Phase1Leg {
  const leg = gate.legs.find(l => l.name === name);
  check(leg, gate.id + " is missing leg " + name);
  return leg;
}

const isOsItem = (id: string) => id.startsWith("os.");

/** Legs: unique names, canonical prerequisites, the required legs with their kinds, and the aggregate. */
function checkGateLegs(report: Phase1Report): void {
  for (const gate of report.gates) {
    const names = gate.legs.map(l => l.name);
    check(new Set(names).size === names.length, gate.id + " repeats a leg name");
    for (const leg of gate.legs) {
      check(!leg.prerequisites || isCanonicalPrerequisiteList(leg.prerequisites), gate.id + " leg " + leg.name + " lists prerequisites out of canonical order");
    }
    for (const required of REQUIRED_LEGS[gate.id]) {
      const leg = gate.legs.find(l => l.name === required.name);
      check(leg, gate.id + " is missing its required " + required.kind + " leg " + required.name);
      check(leg.kind === required.kind, gate.id + " leg " + required.name + " is a " + leg.kind + " leg where a " + required.kind + " leg is required");
    }
    check(gate.outcome === aggregateOutcome(gate.legs.map(l => l.outcome)), gate.id + " outcome is not the aggregate of its legs");
  }
  const gate1 = report.gates.find(g => g.id === "GATE-1")!;
  check(gate1.legs.every(l => l.outcome !== "unsupported"), "GATE-1 is never withheld: missing or mismatched fixture evidence fails it");
  for (const platform of ["windows", "linux"] as const) {
    check(legOf(gate1, fixtureLeg(platform)).outcome !== "pass" || report.gate1Evidence[platform].allPassed, "GATE-1 " + platform + " leg passes without passing fixture evidence");
  }
}

/** Driver inventory: each route linked to this revision and driver, one real probe leg per route, the state derived. */
function checkDriverInventory(report: Phase1Report): void {
  const gate2 = report.gates.find(g => g.id === "GATE-2")!;
  const probeIds = new Set<string>();
  const linkedLegs = new Set<string>();
  let osMissing = false;
  for (const id of PHASE1_DRIVER_IDS) {
    const driver = report.drivers[id];
    const routeNames = new Set<string>();
    for (const route of driver.routes as readonly DriverRoute[]) {
      const where = "driver " + id + " route " + route.route;
      check(route.subject.driver === id, where + " links a probe report of driver " + route.subject.driver);
      check(route.revision === report.revision, where + " links a probe report of another revision");
      check(!routeNames.has(route.route), "driver " + id + " repeats route " + route.route);
      routeNames.add(route.route);
      check(!probeIds.has(route.probeId), "probe report " + route.probeId + " is linked twice");
      probeIds.add(route.probeId);
      check(!route.prerequisites || isCanonicalPrerequisiteList(route.prerequisites), where + " lists prerequisites out of canonical order");
      const leg = gate2.legs.find(l => l.name === probeLeg(id, route.route));
      check(leg && leg.kind === "real", "GATE-2 has no real probe leg for " + id + "/" + route.route);
      linkedLegs.add(leg.name);
      if (route.outcome === "unavailable") osMissing ||= route.prerequisites!.some(isOsItem);
      // The one shared probe-leg rule (`probeLegOf`), under every declaration the report cannot see.
      check(probeLegAdmissible(route, leg as LegRecord), where + " probe leg " + leg.outcome +
        " is not what the probe-leg rule yields for a " + route.outcome + " route with these prerequisites");
    }
    const state = deriveDriverState(driver.routes as readonly DriverRoute[]);
    check(driver.probe.state === state, "driver " + id + " probe state " + driver.probe.state + " is not the state its routes support (" + state + ")");
    if (state === "unsupported" || state === "auth-required") {
      const primary = driver.routes[0]!.prerequisites as readonly ProvisioningItemId[];
      check(driver.probe.reason === formatPrerequisiteReason(primary), "driver " + id + " does not name its primary route's exact prerequisites");
    }
    check(driver.delivered === (legOf(gate2, launchPathLeg(id)).outcome === "pass"), "driver " + id + " delivered flag disagrees with its launch-path leg");
  }
  for (const leg of gate2.legs) check(!leg.name.startsWith("probe:") || linkedLegs.has(leg.name), "GATE-2 probe leg " + leg.name + " links no driver route");
  check(!osMissing || legOf(gate2, RUNNER_PROVISIONING_LEG).outcome !== "pass", "the runner-provisioning leg passes while a route names a missing runner item");
  if (gate2.outcome === "pass") {
    for (const id of PHASE1_DRIVER_IDS) {
      const state = report.drivers[id].probe.state;
      check(state !== "failed" && state !== "untested", "GATE-2 cannot pass with driver " + id + " " + state);
    }
    check(!osMissing, "GATE-2 cannot pass while a route names a missing runner item");
  }
}

/** Inventory classes and the inventory leg: a must-deliver gap can never pass. */
function checkInventory(report: Phase1Report): void {
  const gate2 = report.gates.find(g => g.id === "GATE-2")!;
  const items = new Map(report.inventory.map(item => [item.name, item] as const));
  for (const name of DEFERRED_INVENTORY) check(items.get(name)!.liveProvisioning === "deferred", "deferred inventory item " + name + " must report liveProvisioning deferred");
  for (const name of MUST_DELIVER_INVENTORY) {
    const live = items.get(name)!.liveProvisioning;
    check(live !== "deferred" && live !== "not-applicable", "must-deliver inventory item " + name + " cannot be " + live);
  }
  const gaps: string[] = MUST_DELIVER_INVENTORY.filter(name => !(items.get(name)!.implemented && items.get(name)!.offlineValidated));
  for (const name of CONDITIONAL_INVENTORY) {
    const item = items.get(name)!;
    check(item.liveProvisioning !== "deferred", "conditional inventory item " + name + " cannot be deferred");
    if (item.liveProvisioning !== "not-applicable" && !(item.implemented && item.offlineValidated)) gaps.push(name);
  }
  check(gaps.length === 0 || legOf(gate2, INVENTORY_LEG).outcome !== "pass", "the inventory leg passes with a must-deliver gap: " + gaps.join(", "));
}

/**
 * The Phase-1 semantic report check (after structural validation): the legs, the
 * linked driver inventory, the inventory classes, the derived aggregate exit, the
 * revision-bound GATE-1 platform artifacts and the evidence digest the review binds.
 */
export function phase1ReportError(value: unknown): string | undefined {
  const report = value as GateReport;
  if (report.phase !== "phase-1") return undefined;
  try {
    checkGateLegs(report);
    checkDriverInventory(report);
    checkInventory(report);
    const outcomes = report.gates.map(g => g.outcome);
    check(report.aggregateUnsupported === (!outcomes.includes("fail") && outcomes.includes("unsupported")), "aggregateUnsupported does not match the gate outcomes");
  } catch (error) {
    return (error as Error).message;
  }
  return gate1EvidenceError(report);
}

/**
 * Verify every driver route entry of a (structurally valid) Phase-1 report against the
 * supplied probe reports: each report validates, is linked by exactly one route with
 * the same probe id, revision, digest, subject and outcome, and an unavailable route's
 * report carries the state and EXACT ordered reason its prerequisites imply. A report
 * no route links, or a route whose report is missing, fails.
 */
export function verifyDriverInventoryEvidence(
  report: Pick<Phase1Report, "revision" | "drivers">,
  probeReports: readonly unknown[],
): ProbeReport[] {
  const byId = new Map<string, ProbeReport>();
  for (const raw of probeReports) {
    const result = validate("probe-report", raw);
    check(result.ok, formatErrors(result.errors));
    const probe = raw as ProbeReport;
    check(!byId.has(probe.probeId), "duplicate probe report " + probe.probeId);
    byId.set(probe.probeId, probe);
  }
  const linked = new Set<string>();
  for (const id of PHASE1_DRIVER_IDS) {
    for (const route of report.drivers[id].routes as readonly DriverRoute[]) {
      const where = "driver " + id + " route " + route.route;
      const probe = byId.get(route.probeId);
      check(probe, where + " links a missing probe report");
      check(!linked.has(route.probeId), "probe report " + route.probeId + " is linked twice");
      linked.add(route.probeId);
      check(probe.revision === route.revision && route.revision === report.revision, where + " revision mismatch");
      check(probe.evidenceDigest === route.digest, where + " digest mismatch");
      check(canonical(probe.subject) === canonical(route.subject), where + " subject mismatch");
      check(probe.outcome === route.outcome, where + " outcome mismatch");
      if (probe.outcome === "unavailable") {
        const ids = route.prerequisites as readonly ProvisioningItemId[];
        check(probe.prerequisite.state === prerequisiteStateOf(ids) && probe.prerequisite.reason === formatPrerequisiteReason(ids),
          where + " prerequisite state or reason differs from the named items");
      }
    }
  }
  check(linked.size === byId.size, "a supplied probe report is linked by no driver route");
  return [...byId.values()];
}

/** Derive the platform summaries and GATE-1 result from the content-bound artifacts. */
function gate1EvidenceError(value: unknown): string | undefined {
  const report = value as GateReport;
  if (report.phase !== "phase-1") return undefined;
  const passingGate = report.gates.find(g => g.id === "GATE-1")?.outcome === "pass";
  for (const platform of ["windows", "linux"] as const) {
    const summary = report.gate1Evidence[platform];
    const { artifact } = summary;
    if (artifact.platform !== platform || artifact.revision !== report.revision || summary.revision !== report.revision || summary.evidenceDigest !== evidenceDigest(artifact)) return platform + " fixture evidence binding mismatch";
    const ids = new Set(artifact.results.map(row => row.id));
    const complete = artifact.results.length === 49 && Array.from({ length: 49 }, (_, i) => ids.has("F" + (i + 1))).every(Boolean);
    const passed = complete && artifact.results.every(r => r.outcome === "pass" && r.selfTest.acceptedGood && r.selfTest.rejectedBad);
    if (summary.resultCount !== artifact.results.length || summary.allPassed !== passed || (passingGate && !passed)) return platform + " fixture results do not support GATE-1";
  }
  const { independentVerification, evidenceDigest: digest, ...evidence } = report;
  if (evidenceDigest(evidence) !== digest || independentVerification.boundEvidenceDigest !== digest || independentVerification.boundRevision !== report.revision) {
    return "gate report digest or reviewed revision does not bind the fixture evidence";
  }
  return undefined;
}
