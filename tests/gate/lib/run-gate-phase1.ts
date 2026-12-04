// The Phase-1 exit-gate executor and the two-pass sign-off (spec 15, 15.4; plan
// phase-1-wave-6-7 sections 1.1 item 3 and 7, W7-GATE deliverables 1 and 4).
//
// Pass 1, `executePhase1Gate(deps)`: assert the CI wiring; require a clean checkout at
// HEAD; run GATE-1 (this host's fixture evidence), GATE-2 and GATE-3 through the
// INJECTED `GateRunners` (exactly one result per gate id: a missing, duplicate or
// mis-identified result is structural); load the Linux GATE-1 evidence; derive the
// 21-item inventory and the eight-driver inventory; assemble the unsigned candidate
// and its evidence bundle; validate it with the contract's
// `validateGateReportCandidate` against the trusted inputs; exit through the contract's
// `phase1GateExit`; write the candidate and bundle under
// `<AFW_WORK_ROOT>/suites/gate/<revision>/` for every exit but 2.
//
// Pass 2, `finalizePhase1Gate(deps)`: re-run no gate. Re-verify the candidate from disk
// (revision = HEAD on a clean checkout, the digest recomputed, the full contract
// validation over the bundled reports, records, registry, artifacts and codex decision
// against the trusted inputs, the inventory re-derived), consume the trusted review
// receipt through the contract, exit through `phase1GateExit`, and write the signed
// `gate-report.json` only for an accepted review with no failing gate.
//
// The provisioning context is the ONE independent revision-bound snapshot
// (`trusted.provisioningSnapshot`): the GATE-2 summary must agree with it before
// assembly and the candidate must carry it at finalize (structural otherwise). The
// conformance artifact is bound by the candidate's `inventoryConformanceDigest`.
// GATE-3 is taken exactly as its runner returned it (never re-aggregated);
// GATE-2 receives the executor's derived `inventory` leg (a runner-supplied failing
// inventory leg is never laundered) and is aggregated by the contract's
// `aggregatePhase1`. A reported failure is never structural, and a structural fault is
// never a reported failure. Nothing here prints the physical work root.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  INVENTORY_LEG,
  PHASE1_DRIVER_IDS,
  PHASE1_GATE_IDS,
  THIRD_FAMILY_UNAVAILABLE,
  canonicalJson,
  formatErrors,
  formatPrerequisiteReason,
  isGate3ArtifactPath,
  phase1GateExit,
  probeLeg,
  requiresHarnessTurn,
  routeInventoryDigest,
  validate,
  verifyBoundProvisioningSnapshot,
  validateGateReportCandidate,
  type Phase1CandidateEvidence,
  type Phase1FixtureEvidence,
  type Phase1GateExit,
  type ProvisioningItemId,
  type ProvisioningSnapshot,
} from "@afw/schemas";
import {
  GATE_RUNNER_EVIDENCE_DIR,
  WORK_ROOT_TOKEN,
  aggregatePhase1,
  phase1ProbePolicy,
  printableEvidencePath,
  redactWorkRoot,
  toReportGate,
  verifyGate2SummaryProvisioning,
  type Gate2Run,
  type GateRunners,
  type LinuxEvidenceSource,
  type Phase1Context,
  type Phase1GateResult,
  type Phase1Leg,
  type TrustedGateInputs,
} from "../../acceptance/lib/phase1.ts";
import { assertWorkflows } from "./ci-config.ts";
import {
  conformanceArtifactOf,
  conformanceDigestOf,
  conformanceOfArtifact,
  deriveInventory,
  inventoryConformanceOf,
  type InventoryConformance,
  type InventoryDerivation,
} from "./inventory.ts";
import {
  CANDIDATE_FILE,
  EVIDENCE_BUNDLE_FILE,
  StructuralError,
  assembleCandidate,
  candidateDigestOf,
  candidateEvidenceOf,
  driverInventoryOf,
  evidenceBundleOf,
  committedPinsAt,
  gate1Of,
  isFullCommitId,
  parseEvidenceBundle,
  signedReportOf,
  type Phase1Candidate,
} from "./report-phase1.ts";
import { consumePhase1Review, type Phase1ReviewOutcome, type Phase1ReviewSource } from "./review.ts";

// ---- The checkout --------------------------------------------------------------------

/** The source identity of the checkout the candidate binds. */
export interface SourceState {
  /** The full commit id HEAD resolves to (undefined when git cannot say). */
  readonly head: string | undefined;
  /** Porcelain status entries, untracked files included (undefined when unreadable). */
  readonly dirty: readonly string[] | undefined;
}

function gitText(repoRoot: string, args: readonly string[]): string | undefined {
  try {
    return execFileSync("git", [...args], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  } catch {
    return undefined;
  }
}

/** Read HEAD and the porcelain status (untracked files count as dirty). */
export function readGitSourceState(repoRoot: string): SourceState {
  const head = gitText(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])?.trim() || undefined;
  const status = gitText(repoRoot, ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"]);
  return { head, dirty: status === undefined ? undefined : status.split("\n").map((line) => line.trimEnd()).filter(Boolean) };
}

/** Why the checkout cannot bind a candidate (undefined: a clean checkout at a full commit id). */
export function sourceProblem(state: SourceState): string | undefined {
  if (!isFullCommitId(state.head)) return "HEAD does not resolve to a full commit id (git unavailable, or not a checkout)";
  if (state.dirty === undefined) return "the working tree status cannot be read";
  if (state.dirty.length > 0) {
    return `the working tree is dirty (${state.dirty.length} entr${state.dirty.length === 1 ? "y" : "ies"}); the gate binds a clean checkout at HEAD only`;
  }
  return undefined;
}

/** Why the checkout is no longer the pinned clean revision (undefined: still pinned). */
function pinnedProblem(read: () => SourceState, revision: string, stage: string): string | undefined {
  const state = read();
  const problem = sourceProblem(state);
  if (problem || state.head !== revision) {
    return `the checkout is no longer the clean revision ${revision} ${stage} (${problem ?? `HEAD is ${state.head}`})`;
  }
  return undefined;
}

// ---- Shared plumbing -------------------------------------------------------------------

/** The process exit and printable lines of one gate pass (never calls `process.exit`). */
export interface Phase1GateExecution {
  readonly code: 0 | 1 | 2 | 3;
  readonly lines: readonly string[];
  /** The named prerequisite of an exit 3 caused by the review stage. */
  readonly prerequisite?: typeof THIRD_FAMILY_UNAVAILABLE;
  /** The structural fault (exit 2). */
  readonly structural?: string;
  readonly candidate?: Phase1Candidate;
  /** Physical paths, for the caller only (the lines print `<AFW_WORK_ROOT>`). */
  readonly candidateFile?: string;
  readonly bundleFile?: string;
  readonly reportFile?: string;
  /** Every file this pass wrote. */
  readonly written: readonly string[];
  readonly inventory?: InventoryDerivation;
  readonly review?: Phase1ReviewOutcome;
}

function defaultWriteFile(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function structural(header: string, reason: string, workRoot: string): Phase1GateExecution {
  const redacted = redactWorkRoot(reason, workRoot);
  return { code: 2, lines: [`${header} — structural error (exit 2; nothing written): ${redacted}`], structural: redacted, written: [] };
}

/** Whether any string inside `value` contains the physical work root (any slash form, case-folded). */
export function leaksWorkRoot(value: unknown, workRoot: string): boolean {
  const fold = (text: string) => text.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const needle = fold(workRoot.trim());
  if (needle === "" || needle === "/") return false;
  const visit = (node: unknown): boolean => {
    if (typeof node === "string") return fold(node).includes(needle);
    if (Array.isArray(node)) return node.some(visit);
    if (node !== null && typeof node === "object") return Object.entries(node).some(([key, child]) => visit(key) || visit(child));
    return false;
  };
  return visit(value);
}

function outcomeTag(outcome: string): string {
  return outcome.toUpperCase().padEnd(12, " ");
}

function gateLines(candidate: Phase1Candidate): string[] {
  return candidate.gates.flatMap((gate) => [
    `${gate.id}  ${outcomeTag(gate.outcome)}${gate.outcome === "pass" ? "" : `— ${gate.reason ?? gate.outcome}`}`,
    ...capHistoryLines(gate),
  ]);
}

/**
 * Round 32 (decision D17 item 9): a harness-dependent GATE-3 leg withheld by the per-run cap AFTER spent attempts prints
 * its own reason exactly as the contract derived and verified it (`gate3TurnWithholdingReason`: the cap, the number of
 * spent attempts and their outcomes) — never a sentence rebuilt here — so it never reads like a route refused before
 * spending, whose reason is just the prerequisite list the gate line already names.
 */
function capHistoryLines(gate: Phase1Candidate["gates"][number]): string[] {
  if (gate.id !== "GATE-3") return [];
  return gate.legs.flatMap((leg) => leg.outcome === "unsupported" && requiresHarnessTurn(leg.name) && typeof leg.reason === "string" &&
    leg.reason !== formatPrerequisiteReason((leg.prerequisites ?? []) as ProvisioningItemId[]) ? [`  ${leg.name} withheld — ${leg.reason}`] : []);
}

function inventoryLine(items: Phase1Candidate["inventory"], gaps: readonly string[]): string {
  const implemented = items.filter((item) => item.implemented).length;
  const validated = items.filter((item) => item.offlineValidated).length;
  return `inventory: ${implemented}/${items.length} implemented, ${validated}/${items.length} offline-validated; must-deliver gaps: ${gaps.length === 0 ? "none" : gaps.join(", ")}`;
}

function candidateDir(workRoot: string, revision: string): { physical: string; relative: string } {
  const relative = `${GATE_RUNNER_EVIDENCE_DIR}/${revision}`;
  return { physical: path.join(workRoot, ...relative.split("/")), relative };
}

/** Read a GATE-3 artifact by its `suites/gate-3/<revision>/` path under the work root (undefined when absent or not JSON). */
export function workRootArtifactReader(workRoot: string, revision: string): (relative: string) => unknown | undefined {
  return (relative: string) => {
    if (!isGate3ArtifactPath(relative, revision)) return undefined;
    try {
      return JSON.parse(readFileSync(path.join(workRoot, ...relative.split("/")), "utf8")) as unknown;
    } catch {
      return undefined;
    }
  };
}

/**
 * A `loadLinuxEvidence` for the composition root: the `--linux-evidence` file, parsed.
 * A missing source, an unreadable file or a non-JSON file is MISSING evidence (it fails
 * GATE-1, never `unsupported`); the reasons name no path.
 */
export function linuxEvidenceFromFile(readFile: (file: string) => string = (file) => readFileSync(file, "utf8")): GateRunners["loadLinuxEvidence"] {
  return async (source: string | undefined): Promise<LinuxEvidenceSource> => {
    if (source === undefined || source.trim() === "") return { found: false, reason: "no --linux-evidence file was supplied" };
    let text: string;
    try {
      text = readFile(source.trim());
    } catch (error) {
      return { found: false, reason: `the --linux-evidence file cannot be read (${(error as NodeJS.ErrnoException).code ?? "read error"})` };
    }
    try {
      return { found: true, raw: JSON.parse(text) as unknown };
    } catch {
      return { found: false, reason: "the --linux-evidence file is not JSON" };
    }
  };
}

function linuxSourceOf(value: unknown): LinuxEvidenceSource {
  const v = value as { found?: unknown; reason?: unknown; raw?: unknown } | null;
  if (v && v.found === true && "raw" in v) return { found: true, raw: v.raw };
  if (v && v.found === false && typeof v.reason === "string" && v.reason.trim() !== "") return { found: false, reason: v.reason };
  return { found: false, reason: "the Linux evidence loader returned no evidence source" };
}

/** Exactly one result per gate id, in GATE-1..GATE-3 order (throws `StructuralError`). */
export function gateResultsInOrder(results: readonly (Pick<Phase1GateResult, "id"> | undefined)[]): void {
  const ids = results.map((result) => result?.id);
  const unknown = ids.filter((id) => id !== undefined && !(PHASE1_GATE_IDS as readonly unknown[]).includes(id));
  if (unknown.length > 0) throw new StructuralError(`mis-identified gate result(s): ${unknown.map((id) => JSON.stringify(id)).join(", ")}`);
  for (const id of PHASE1_GATE_IDS) {
    const count = ids.filter((x) => x === id).length;
    if (count === 0) throw new StructuralError(`no result for ${id}`);
    if (count > 1) throw new StructuralError(`${count} results for ${id} (duplicate)`);
  }
}

/**
 * The final GATE-2 `inventory` leg: the derived leg, except that a FAILING
 * runner-supplied inventory leg is kept failing (a failure is never laundered).
 */
export function finalInventoryLeg(derived: Phase1Leg, supplied: readonly Phase1Leg[]): Phase1Leg {
  if (derived.outcome !== "pass") return derived;
  const failed = supplied.find((leg) => leg.outcome !== "pass");
  if (!failed) return derived;
  return { name: INVENTORY_LEG, kind: "deliverable", outcome: "fail", reason: `the GATE-2 runner's inventory leg did not pass: ${failed.reason ?? failed.outcome}` };
}

function routeOfProbeLeg(summary: Gate2Run["summary"]): (legName: string) => { driver: string; route: string; subjectHarness: string } | undefined {
  const map = new Map<string, { driver: string; route: string; subjectHarness: string }>();
  for (const driver of PHASE1_DRIVER_IDS) {
    for (const route of summary.drivers[driver]?.routes ?? []) {
      map.set(probeLeg(driver, route.route), { driver, route: route.route, subjectHarness: route.subject.harness });
    }
  }
  return (legName) => map.get(legName);
}

// ---- Pass 1: the executor ----------------------------------------------------------------

/**
 * The Phase-1 context fields the composition root copies from the TRUSTED runner tuple
 * at the revision when it builds the gate runners' `Phase1Context` (the probe policy
 * label is one of them; it is never chosen by the caller).
 */
export function trustedContextFields(trusted: Pick<TrustedGateInputs, "runnerTuple">, revision: string): Pick<Phase1Context, "revision" | "hostOS" | "policy" | "pins"> {
  const runner = trusted.runnerTuple(revision);
  return { revision, hostOS: runner.hostOS, policy: runner.policy, pins: runner.pins };
}

/** What `executePhase1Gate` runs against (everything injected, so it is unit-testable). */
export interface Phase1GateDeps {
  /** The three gates, the Linux evidence, the tagged conformance and the trusted inputs. */
  readonly runners: GateRunners;
  readonly repoRoot: string;
  /** The physical external work root (never printed). */
  readonly workRoot: string;
  /** `--linux-evidence`: handed to `runners.loadLinuxEvidence`. */
  readonly linuxEvidence?: string;
  /** `implemented` per inventory item: the `@afw/build` registry's `implementedInventory()`. */
  readonly implementedInventory: () => Readonly<Record<string, unknown>>;
  /**
   * The `Phase1Context.policy` label the gate runners were built with (copied from the
   * trusted runner tuple, `trustedContextFields`). It must equal the trusted tuple's
   * policy at HEAD (`phase1ProbePolicy`) and every probe subject must carry it; any
   * mismatch is structural.
   */
  readonly policy: string;
  /** The CI-wiring assertion (default: `assertWorkflows(repoRoot)`). */
  readonly assertCiWiring?: () => void;
  /** The checkout reader (default: git). */
  readonly readSourceState?: () => SourceState;
  /** The report pins at a revision (default: the committed `scripts/pins.json`). */
  readonly readPins?: (revision: string) => Record<string, unknown>;
  /** The GATE-3 artifact reader (default: JSON under the work root). */
  readonly readArtifact?: (relativePath: string) => unknown | undefined;
  readonly writeFile?: (file: string, content: string) => void;
}

const HEADER = "afw gate (phase 1)";

/** Run the three Phase-1 gates and write the unsigned candidate (never calls `process.exit`). */
export async function executePhase1Gate(deps: Phase1GateDeps): Promise<Phase1GateExecution> {
  const fault = (reason: string) => structural(HEADER, reason, deps.workRoot);
  const runners = deps.runners;

  // 1. The CI wiring has not regressed.
  try {
    (deps.assertCiWiring ?? (() => assertWorkflows(deps.repoRoot)))();
  } catch (error) {
    return fault(`CI wiring regressed: ${message(error)}`);
  }

  // 2. A clean checkout at a full HEAD commit id.
  const readState = deps.readSourceState ?? (() => readGitSourceState(deps.repoRoot));
  const before = readState();
  const checkout = sourceProblem(before);
  if (checkout) return fault(checkout);
  const revision = before.head!;

  // 2b. The probe policy label: the context's label is the trusted runner tuple's, before any probe runs.
  let policy: string;
  try {
    policy = phase1ProbePolicy({ policy: deps.policy }, runners.trusted.runnerTuple(revision));
  } catch (error) {
    return fault(`the probe policy label is not the designated runner's: ${message(error)}`);
  }

  // 3. Run the gates. A runner that throws or returns nothing yields no result for its id.
  let windows: Phase1FixtureEvidence;
  let gate2: Gate2Run;
  let gate3: Phase1GateResult;
  // The checkout must stay the pinned clean revision across EVERY asynchronous step.
  const pinned = (stage: string) => pinnedProblem(readState, revision, stage);
  try {
    windows = await runners.runGate1();
    if (windows === undefined || windows === null) throw new StructuralError("no result for GATE-1 (the fixture runner returned no evidence)");
  } catch (error) {
    return fault(error instanceof StructuralError ? error.message : `no result for GATE-1 (the fixture runner failed: ${message(error)})`);
  }
  const afterGate1 = pinned("after GATE-1 ran");
  if (afterGate1) return fault(afterGate1);
  try {
    gate2 = await runners.runGate2();
    if (!gate2?.summary || typeof gate2.summary !== "object") throw new StructuralError("no result for GATE-2 (no GATE-2 summary)");
  } catch (error) {
    return fault(error instanceof StructuralError ? error.message : `no result for GATE-2 (the GATE-2 runner failed: ${message(error)})`);
  }
  const afterGate2 = pinned("after GATE-2 ran");
  if (afterGate2) return fault(afterGate2);
  try {
    gate3 = await runners.runGate3(gate2.summary);
  } catch (error) {
    return fault(`no result for GATE-3 (the GATE-3 runner failed: ${message(error)})`);
  }
  const afterGate3 = pinned("after GATE-3 ran");
  if (afterGate3) return fault(afterGate3);
  let linux: LinuxEvidenceSource;
  try {
    linux = linuxSourceOf(await runners.loadLinuxEvidence(deps.linuxEvidence));
  } catch (error) {
    linux = { found: false, reason: `the Linux evidence loader failed: ${redactWorkRoot(message(error), deps.workRoot)}` };
  }
  const gate1 = gate1Of({ found: true, raw: windows }, linux, revision);
  try {
    gateResultsInOrder([gate1.result, gate2.result, gate3]);
    if (gate2.result.id !== "GATE-2") throw new StructuralError(`the GATE-2 runner returned a result identified as ${gate2.result.id}`);
    if (gate3.id !== "GATE-3") throw new StructuralError(`the GATE-3 runner returned a result identified as ${gate3.id}`);
  } catch (error) {
    return fault(message(error));
  }

  // 4. The checkout did not move while the gates ran.
  const afterGates = pinned("after the gates ran (HEAD moved or the tree became dirty)");
  if (afterGates) return fault(`the checkout changed while the gates ran: ${afterGates}`);
  if (gate2.summary.revision !== revision) return fault(`the GATE-2 summary is for revision ${gate2.summary.revision}, not HEAD ${revision}`);
  // Every probe subject carries the one trusted policy label (the contract's `phase1ProbePolicy`).
  try {
    const runner = runners.trusted.runnerTuple(revision);
    for (const driver of PHASE1_DRIVER_IDS) {
      for (const route of gate2.summary.drivers?.[driver]?.routes ?? []) phase1ProbePolicy({ policy }, runner, route.subject?.policy);
    }
  } catch (error) {
    return fault(`a GATE-2 probe subject carries another policy label: ${message(error)}`);
  }

  // 5. The provisioning context: the ONE independently produced revision-bound snapshot
  //    (`trusted.provisioningSnapshot`); the GATE-2 summary must agree with it before
  //    anything is assembled (`verifyGate2SummaryProvisioning`), and it drives the rest.
  let snapshot: ProvisioningSnapshot;
  try {
    snapshot = verifyGate2SummaryProvisioning(gate2.summary, runners.trusted.provisioningSnapshot(revision));
  } catch (error) {
    return fault(`the GATE-2 summary is not bound to the independent provisioning snapshot: ${message(error)}`);
  }
  let pins: Record<string, unknown>;
  let host: string;
  let inventoryDigest: string;
  try {
    const runner = runners.trusted.runnerTuple(revision);
    host = runner.host;
    inventoryDigest = routeInventoryDigest(runners.trusted.routeInventory(revision));
    pins = (deps.readPins ?? ((rev: string) => committedPinsAt(deps.repoRoot, rev)))(revision);
  } catch (error) {
    return fault(`the provisioning context or a trusted input cannot be read: ${message(error)}`);
  }

  // 6. The inventory (deliverable 2): each flag from its own source.
  let conformance: InventoryConformance;
  try {
    conformance = inventoryConformanceOf(await runners.runInventoryConformance());
  } catch (error) {
    conformance = { ok: false, error: `the tagged conformance run failed: ${redactWorkRoot(message(error), deps.workRoot)}` };
  }
  const afterConformance = pinned("after the inventory conformance ran");
  if (afterConformance) return fault(afterConformance);
  const conformanceArtifact = conformanceArtifactOf(revision, conformance);
  let codex: { readonly decision: unknown; readonly conformance: unknown } | undefined;
  try {
    codex = await runners.trusted.codexPortableDecision();
  } catch {
    codex = undefined; // no readable decision: codex-native stays a deliverable (fail closed)
  }
  const afterCodex = pinned("after the codex decision was read");
  if (afterCodex) return fault(afterCodex);
  let implemented: Readonly<Record<string, unknown>>;
  try {
    implemented = deps.implementedInventory();
  } catch (error) {
    return fault(`the build registry cannot be read: ${message(error)}`);
  }
  const inventory = deriveInventory({ revision, implemented, conformance, snapshot, pins, codex, codexInstallRun: runners.trusted.codexInstallRun });

  // 7. GATE-2 with the derived inventory leg, aggregated by the contract; GATE-3 as returned.
  let candidate: Phase1Candidate;
  let evidence: Phase1CandidateEvidence;
  let bundleText: string;
  try {
    const supplied = gate2.result.legs.filter((leg) => leg.name === INVENTORY_LEG);
    const legs = [...gate2.result.legs.filter((leg) => leg.name !== INVENTORY_LEG), finalInventoryLeg(inventory.leg, supplied)];
    const finalGate2 = aggregatePhase1("GATE-2", legs, snapshot.declaration, { snapshot, routeOf: routeOfProbeLeg(gate2.summary) });
    const drivers = driverInventoryOf(gate2.summary, finalGate2.legs);
    candidate = assembleCandidate({
      revision, host, pins, provisioning: snapshot, routeInventoryDigest: inventoryDigest,
      inventoryConformanceDigest: conformanceDigestOf(conformanceArtifact),
      gates: [toReportGate(gate1.result), toReportGate(finalGate2), toReportGate(gate3)],
      drivers, inventory: inventory.items, gate1Evidence: gate1.evidence,
    });
    const bundle = evidenceBundleOf({
      revision, evidenceDigest: candidate.evidenceDigest, summary: gate2.summary, gate3,
      readArtifact: deps.readArtifact ?? workRootArtifactReader(deps.workRoot, revision),
      codex, inventoryConformance: conformanceArtifact,
    });
    if (leaksWorkRoot(candidate, deps.workRoot) || leaksWorkRoot(bundle, deps.workRoot)) {
      throw new StructuralError("the candidate or its bundle would carry the physical work root (reports print <AFW_WORK_ROOT>)");
    }
    evidence = candidateEvidenceOf(bundle, runners.trusted, revision);
    bundleText = `${JSON.stringify(bundle, null, 2)}\n`;
  } catch (error) {
    return fault(`the candidate cannot be assembled: ${message(error)}`);
  }

  // 8. The contract decides: validation against the trusted inputs, then the exit.
  const validation = validateGateReportCandidate(candidate, evidence);
  if (!validation.ok) return fault(`the candidate does not validate against the contract: ${formatErrors(validation.errors)}`);
  const exit: Phase1GateExit = phase1GateExit(candidate, { stage: "initial" }, evidence);
  if (exit.exit === 2) return fault("the contract refused the candidate (phase1GateExit)");

  // 9. Write the bundle, then the candidate (every exit but 2 leaves an unsigned candidate),
  //    only while the checkout is still the pinned clean revision.
  const beforePublish = pinned("immediately before the candidate is published");
  if (beforePublish) return fault(beforePublish);
  const write = deps.writeFile ?? defaultWriteFile;
  const dir = candidateDir(deps.workRoot, revision);
  const bundleFile = path.join(dir.physical, EVIDENCE_BUNDLE_FILE);
  const candidateFile = path.join(dir.physical, CANDIDATE_FILE);
  write(bundleFile, bundleText);
  write(candidateFile, `${JSON.stringify(candidate, null, 2)}\n`);

  const outcomes = candidate.gates.map((gate) => gate.outcome);
  const meaning = exit.exit === 3
    ? "no gate failed and at least one leg is withheld on a named prerequisite"
    : outcomes.includes("fail")
      ? "a gate failed; the unsigned candidate records the failure"
      : "all three gates pass; the unsigned candidate awaits the independent review (bun run gate --finalize <candidate> --review <receipt>)";
  const lines = [
    `${HEADER} — revision ${revision} · host ${host} · work root ${WORK_ROOT_TOKEN}`,
    "",
    ...gateLines(candidate),
    "",
    inventoryLine(candidate.inventory, inventory.gaps),
    `unsigned candidate: ${printableEvidencePath(`${dir.relative}/${CANDIDATE_FILE}`)}`,
    `evidence bundle: ${printableEvidencePath(`${dir.relative}/${EVIDENCE_BUNDLE_FILE}`)}`,
    `revision ${revision} · evidence digest ${candidate.evidenceDigest}`,
    `exit ${exit.exit}: ${meaning}`,
  ].map((line) => redactWorkRoot(line, deps.workRoot));
  return { code: exit.exit, lines, candidate, candidateFile, bundleFile, written: [bundleFile, candidateFile], inventory };
}

// ---- Pass 2: finalize --------------------------------------------------------------------

/** What `finalizePhase1Gate` runs against. */
export interface Phase1FinalizeDeps {
  readonly trusted: TrustedGateInputs;
  readonly repoRoot: string;
  readonly workRoot: string;
  /** `--finalize <candidate>`: the unsigned candidate (its bundle is the sibling `evidence-bundle.json`). */
  readonly candidateFile: string;
  /** `--review <receipt>`: the trusted review receipt (unsupplied: no reviewer was reachable). */
  readonly review: Phase1ReviewSource;
  /** Where the signed `gate-report.json` is written. */
  readonly reportFile: string;
  readonly implementedInventory: () => Readonly<Record<string, unknown>>;
  readonly assertCiWiring?: () => void;
  readonly readSourceState?: () => SourceState;
  readonly readFile?: (file: string) => string;
  readonly writeFile?: (file: string, content: string) => void;
}

const FINALIZE_HEADER = "afw gate --finalize (phase 1)";

function readJson(read: (file: string) => string, file: string, what: string): unknown {
  let text: string;
  try {
    text = read(file);
  } catch (error) {
    throw new StructuralError(`the ${what} cannot be read (${(error as NodeJS.ErrnoException).code ?? message(error)})`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new StructuralError(`the ${what} is not JSON`);
  }
}

/**
 * Re-derive the inventory from the bundled tally, HEAD's build registry, the candidate's
 * bound snapshot and pins and the bundled codex decision; the candidate's items and its
 * inventory leg must be what the derivation yields (a hand-set flag is structural).
 */
function inventoryDrift(candidate: Phase1Candidate, derived: InventoryDerivation): string | undefined {
  if (canonicalJson(candidate.inventory) !== canonicalJson(derived.items)) return "the candidate's inventory is not what the derivation yields (a hand-set or stale flag)";
  const leg = candidate.gates.find((gate) => gate.id === "GATE-2")?.legs.find((l) => l.name === INVENTORY_LEG);
  if (!leg) return "the candidate's GATE-2 has no inventory leg";
  if (leg.outcome !== "fail" && derived.leg.outcome !== "pass") return "the candidate's inventory leg passes although the derivation finds a must-deliver gap";
  if (leg.outcome !== "fail" && leg.outcome !== derived.leg.outcome) return "the candidate's inventory leg is not what the derivation yields";
  return undefined;
}

/** Re-verify the unsigned candidate, consume the review and write the signed report (never calls `process.exit`). */
export async function finalizePhase1Gate(deps: Phase1FinalizeDeps): Promise<Phase1GateExecution> {
  const fault = (reason: string) => structural(FINALIZE_HEADER, reason, deps.workRoot);
  try {
    (deps.assertCiWiring ?? (() => assertWorkflows(deps.repoRoot)))();
  } catch (error) {
    return fault(`CI wiring regressed: ${message(error)}`);
  }
  const readState = deps.readSourceState ?? (() => readGitSourceState(deps.repoRoot));
  const state = readState();
  const checkout = sourceProblem(state);
  if (checkout) return fault(checkout);
  const head = state.head!;
  const read = deps.readFile ?? ((file: string) => readFileSync(file, "utf8"));

  let candidate: Phase1Candidate;
  let evidence: Phase1CandidateEvidence;
  let derived: InventoryDerivation;
  try {
    const raw = readJson(read, deps.candidateFile, "candidate") as Record<string, unknown> | null;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new StructuralError("the candidate is not a JSON object");
    if ("independentVerification" in raw) throw new StructuralError("the candidate already carries a review (finalize signs an unsigned candidate only)");
    if (raw.revision !== head) throw new StructuralError(`the candidate was built for revision ${String(raw.revision)}, not HEAD ${head}`);
    if (raw.evidenceDigest !== candidateDigestOf(raw)) throw new StructuralError("the candidate's evidence digest does not recompute (edited after pass 1)");
    candidate = raw as unknown as Phase1Candidate;
    // The candidate's provisioning must be the ONE independent snapshot for HEAD.
    try {
      verifyBoundProvisioningSnapshot(head, deps.trusted.provisioningSnapshot(head), candidate.provisioning as unknown as ProvisioningSnapshot);
    } catch (error) {
      throw new StructuralError(`the candidate is not bound to the independent provisioning snapshot: ${message(error)}`);
    }
    const bundle = parseEvidenceBundle(readJson(read, path.join(path.dirname(deps.candidateFile), EVIDENCE_BUNDLE_FILE), "evidence bundle"));
    if (bundle.revision !== candidate.revision || bundle.evidenceDigest !== candidate.evidenceDigest) {
      throw new StructuralError("the evidence bundle belongs to another candidate (revision or digest)");
    }
    evidence = candidateEvidenceOf(bundle, deps.trusted, head);
    const validation = validateGateReportCandidate(candidate, evidence);
    if (!validation.ok) throw new StructuralError(`the bundled evidence fails re-verification: ${formatErrors(validation.errors)}`);
    // The contract verified `inventoryConformanceDigest` against the bundled artifact; the
    // inventory is then re-derived from that bound artifact and HEAD's build registry.
    derived = deriveInventory({
      revision: head, implemented: deps.implementedInventory(), conformance: conformanceOfArtifact(bundle.inventoryConformance),
      snapshot: candidate.provisioning as unknown as ProvisioningSnapshot, pins: candidate.pins,
      codex: bundle.codex ?? undefined, codexInstallRun: deps.trusted.codexInstallRun,
    });
    const drift = inventoryDrift(candidate, derived);
    if (drift) throw new StructuralError(drift);
  } catch (error) {
    return fault(message(error));
  }

  const review = await consumePhase1Review({
    source: deps.review,
    candidate: { revision: candidate.revision, evidenceDigest: candidate.evidenceDigest },
    trusted: deps.trusted,
  });
  const afterReview = pinnedProblem(readState, head, "after the review was verified");
  if (afterReview) return fault(afterReview);
  const exit = phase1GateExit(candidate, { stage: "finalize", review: review.stage }, evidence);
  if (exit.exit === 2) return fault("the contract refused the candidate (phase1GateExit)");

  const written: string[] = [];
  let reportFile: string | undefined;
  if (review.stage === "accepted" && (exit.exit === 0 || exit.exit === 3)) {
    const report = signedReportOf(candidate, review.record);
    const validation = validate("gate-report", report);
    if (!validation.ok) return fault(`the signed report does not validate: ${formatErrors(validation.errors)}`);
    const beforeSign = pinnedProblem(readState, head, "immediately before the signed report is published");
    if (beforeSign) return fault(beforeSign);
    (deps.writeFile ?? defaultWriteFile)(deps.reportFile, `${JSON.stringify(report, null, 2)}\n`);
    reportFile = deps.reportFile;
    written.push(deps.reportFile);
  }

  const producer = review.producer.ok ? `{${review.producer.families.join(", ")}} over ${review.producer.range}` : `unknown (${review.producer.error})`;
  const reviewLine = review.stage === "accepted"
    ? `independent verification: accepted — ${review.record.observedReviewerFamily} reviewer "${review.record.observedReviewerIdentity}" outside the producer family set ${producer}`
    : review.stage === "rejected"
      ? `independent verification: rejected (${review.rejection}) — ${review.reason}`
      : `independent verification: unavailable — ${review.reason} (prerequisite ${THIRD_FAMILY_UNAVAILABLE})`;
  const meaning = exit.exit === 0
    ? "all three gates pass and the independent review is accepted; gate-report.json written (aggregateUnsupported: false)"
    : exit.exit === 3 && exit.prerequisite
      ? `no gate failed; no third-family reviewer is reachable (prerequisite ${exit.prerequisite}); the candidate stays unsigned`
      : exit.exit === 3
        ? "no gate failed and a leg is withheld; the accepted review signs gate-report.json with aggregateUnsupported: true"
        : review.stage === "rejected"
          ? "the supplied review is rejected; the candidate stays unsigned"
          : "a gate failed; the candidate stays unsigned";
  const lines = [
    `${FINALIZE_HEADER} — revision ${candidate.revision} · evidence digest ${candidate.evidenceDigest}`,
    "",
    ...gateLines(candidate),
    "",
    `producer family set: ${producer}`,
    reviewLine,
    reportFile ? "signed report written: gate-report.json" : "signed report: not written",
    `exit ${exit.exit}: ${meaning}`,
  ].map((line) => redactWorkRoot(line, deps.workRoot));
  return {
    code: exit.exit, lines, candidate, written, review, inventory: derived,
    ...(exit.prerequisite ? { prerequisite: exit.prerequisite } : {}),
    ...(reportFile ? { reportFile } : {}),
  };
}
