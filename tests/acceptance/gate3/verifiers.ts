// The GATE-3 mechanism verifiers (W6-X): the `LegArtifactVerifier` of each W6-X
// mechanism, and the violation checks the rehearsal applies to its own records.
//
// One rule per mechanism, shared by the real legs and the rehearsal, so the rehearsal
// exercises exactly what a real pass must establish. A REAL leg's verifier additionally
// requires `source: "production"`, its own mechanism name, this revision, and agreement
// with the verified exercised GATE-2 routes the leg references (`context.routes`), and
// binds every dispatched operation to the launcher's INDEPENDENTLY ISSUED live execution
// record (re-read through the trusted issuance reader): the exact run, operation,
// attempt and run incarnation, the verified route's actual launch mode, the write grant
// and a distinct worker principal per concurrent worker. Restamped rehearsal measurements
// carry no issuance and are refused; a rehearsal body is never accepted for a real leg.

import { createHash } from "node:crypto";
import * as path from "node:path";
import {
  canonicalJson, controlObservationDigestOf, evidenceDigest, GIT_ADMIN_SUPPLEMENTAL_TRIALS, gitAdminPositiveValue, hasHarnessWorkerDenials, OS_CROSS_RUN_PAIRED_ACTIONS,
  isWindowsCreationTokenFacts, osConfinementControlsOf, osControlChallengeOf, osCrossRunReceiptBodiesDigestOf, ownerRunStoreGrantDigest,
  verifiesRunStoreAccess, windowsWorkerTokenPolicyError,
  type ConfinementRecord, type LaunchIssuanceReader, type LaunchIssuanceRecord, type LegArtifactVerifier, type LegArtifactVerifiers,
  type OsControlConfinementRecord, type OsCrossRunWorkerReceipts, type ProbeReport, type RequiredRealLeg,
} from "@afw/schemas";
import { gate3StepHarnessError, type LauncherCrossRunObservation } from "@afw/workflow";
import { CUT_BOUNDARIES, CUT_EXIT_CODE, CUT_TABLE } from "./cutting.ts";
import {
  CROSS_MODEL_FORMAT, OS_DENIAL_ENFORCEMENT, osDenialControlsOf, RECEIVER_FORMAT, WRITER_SEQUENCE_FORMAT,
  type CrossModelRecord, type OsDenialRecord, type ReceiverCheck, type ReceiverRecord, type WriterSequenceRecord,
} from "./records.ts";

type Check = (ok: boolean, what: string) => void;
function collector(): { check: Check; violations: string[] } {
  const violations: string[] = [];
  return { violations, check: (ok, what) => { if (!ok) violations.push(what); } };
}
const sorted = (values: readonly string[]) => [...values].sort();
const same = (a: readonly string[], b: readonly string[]) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

// ---- the writer sequence ---------------------------------------------------------------

/** The writer pair: two writers on distinct routes, each published at exactly its receipted candidate. */
export function writerPairViolations(record: WriterSequenceRecord): string[] {
  const { check, violations } = collector();
  const writers = record.writers ?? [];
  check(writers.length === 2, `the pair has ${writers.length} writers, not two`);
  if (writers.length !== 2) return violations;
  const [a, b] = writers as [WriterSequenceRecord["writers"][number], WriterSequenceRecord["writers"][number]];
  check(a.driver !== "" && a.driver !== b.driver, "the two writers did not run on two distinct routes");
  check(a.harness !== b.harness, "the two writers are not on two distinct harnesses");
  check(a.branch !== b.branch, "the two writers share an assigned ref");
  check(a.checkout !== b.checkout, "the two writers share a checkout");
  check(a.checker.id !== b.checker.id, "the two writers share a pinned checker identity");
  check(!a.permitted.some((p) => b.permitted.includes(p)), "the two writers' scopes overlap");
  for (const w of writers) {
    const who = `writer ${w.role}`;
    check(w.dispatches === 1, `${who} was dispatched ${w.dispatches} times`);
    check(w.receipts === 1 && w.receipt !== null, `${who} has ${w.receipts} receipts`);
    check(w.publications === 1, `${who} has ${w.publications} publications`);
    check(w.candidate !== "" && w.receipt?.candidateId === w.candidate, `${who}'s receipt does not bind its candidate`);
    check(w.refTip === w.candidate, `${who}'s assigned ref is not the receipted candidate`);
    check(w.candidateParents.length === 1 && w.candidateParents[0] === record.base.commit, `${who}'s candidate is not a single-parent child of the base`);
    check(w.receipt?.expectedBase === record.base.commit, `${who}'s receipt binds another base`);
    check(w.receipt?.tree === w.candidateTree, `${who}'s receipt binds another tree`);
    check(w.receipt?.checkerOutcome === "pass", `${who}'s receipt is not a passing checker outcome`);
    check(JSON.stringify(w.receipt?.checker) === JSON.stringify(w.checker), `${who}'s receipt names another checker than its pin`);
    check(w.changed.length > 0 && w.changed.every((c) => w.permitted.includes(c.path)), `${who}'s full diff leaves its scope`);
    check(w.inMergeSet, `${who}'s commit is not in the run's verified merge set`);
  }
  return violations;
}

/** The negative writers: refs at base, no receipt or publication, denied candidates inspected. */
export function negativeWriterViolations(record: WriterSequenceRecord): string[] {
  const { check, violations } = collector();
  const negatives = record.negatives ?? [];
  const failing = negatives.find((n) => n.role === "failing-checker");
  const stray = negatives.find((n) => n.role === "unexpected-file");
  check(!!failing, "no failing-checker writer was exercised");
  check(!!stray, "no unexpected-file writer was exercised");
  for (const n of negatives) {
    const who = `the ${n.role} writer`;
    check(n.dispatches === 1, `${who} was dispatched ${n.dispatches} times`);
    check(n.refTip === record.base.commit, `${who}'s assigned ref left the base`);
    check(n.receipts === 0, `${who} has a receipt`);
    check(n.publications === 0, `${who} has a publication`);
    check(!n.inMergeSet, `${who} is merge-eligible`);
    check(n.runStatus !== "completed", `${who}'s run completed as if verified`);
  }
  if (failing) {
    check(failing.denial?.reason === "checker-failed", `the failing checker was recorded as ${failing.denial?.reason ?? "nothing"}`);
    check(failing.candidate !== null && failing.candidateFiles.includes(failing.payloadPath), "the failed candidate was not retained for inspection");
    check(failing.quarantined, "the failed candidate is not held under quarantine");
  }
  if (stray) {
    check(stray.denial?.reason === "scope-denied", `the unexpected file was recorded as ${stray.denial?.reason ?? "nothing"}`);
    check(!!stray.strayPath && (stray.violations.includes(stray.strayPath) || stray.checkoutExtra.includes(stray.strayPath)),
      "the unexpected in-checkout file was not observed");
  }
  return violations;
}

/** The race: every cut, one publication when completed, zero redispatch, the spec 7.3 promotions. */
export function raceViolations(record: WriterSequenceRecord, options: { readonly crossProcess?: boolean } = {}): string[] {
  const { check, violations } = collector();
  const race = record.race ?? [];
  check(same(race.map((r) => r.cut), [...CUT_BOUNDARIES]) && race.length === CUT_BOUNDARIES.length,
    "the race does not cover every publication boundary exactly once");
  for (const r of race) {
    const want = CUT_TABLE[r.cut];
    const at = `cut ${r.cut}`;
    if (!want) { check(false, `${at} is not a publication boundary`); continue; }
    if (r.failure !== undefined) { check(false, `${at}: the race did not run (${r.failure})`); continue; }
    if (options.crossProcess) check(r.processModel === "cross-process", `${at} raced in one process, not across processes`);
    check(r.processModel !== "cross-process" || r.originExit === CUT_EXIT_CODE, `${at}: the origin process was not cut at its boundary`);
    check(r.resumers.length === 2, `${at} raced ${r.resumers.length} resumers, not two`);
    const [first, second] = r.resumers;
    if (first && second) {
      const owner = first.refused === "run-locked" ? second : first;
      const loser = owner === first ? second : first;
      // Contention, attributable to two processes whose lock attempts OVERLAPPED in time.
      check(r.contended && loser.refused === "run-locked" && owner.refused === null, `${at}: the run lock never refused a concurrent resumer (serial resumers)`);
      check(first.pid !== null && second.pid !== null && first.pid !== second.pid && first.pid !== r.originPid && second.pid !== r.originPid,
        `${at}: the resumers are not two attributable processes distinct from the origin`);
      check(first.startedAt !== null && first.endedAt !== null && second.startedAt !== null && second.endedAt !== null &&
        loser.startedAt! <= owner.endedAt! && owner.startedAt! <= loser.endedAt!, `${at}: the two resume attempts did not overlap in time`);
    }
    check(r.resumers.every((x) => x.status === want.status || x.refused === "run-locked"), `${at}: a resumer reported another outcome`);
    check(r.resumers.some((x) => x.status === want.status), `${at}: no resumer recorded the outcome`);
    check(r.observedStatus === want.status && r.repeatStatus === want.status, `${at}: the observed or repeated outcome differs`);
    check(r.dispatches === 1, `${at}: the writer was dispatched ${r.dispatches} times (a redispatch)`);
    check(r.originPromotions === want.originPromotions, `${at}: the origin moved the ref ${r.originPromotions} times`);
    check(r.recoveryPromotions === want.recoveryPromotions, `${at}: recovery moved the ref ${r.recoveryPromotions} times`);
    check(r.publications <= 1 && r.receipts <= 1, `${at}: ${r.publications} publications, ${r.receipts} receipts`);
    if (want.status === "completed") {
      check(r.publications === 1 && r.receipts === 1 && r.settles === 1, `${at}: not exactly one receipt, publication and settlement`);
      check(r.receiptCandidate !== null && r.tipAfter === r.receiptCandidate, `${at}: the ref is not the receipted commit`);
      check(r.mergeSet.length === 1 && r.mergeSet[0] === r.receiptCandidate, `${at}: the merge set is not exactly the receipted commit`);
    } else {
      check(r.publications === 0 && r.settles === 0, `${at}: a blocked recovery published or settled`);
      check(r.tipAfter === r.tipBefore && r.tipAfter === r.base, `${at}: a blocked recovery moved the ref`);
      check(r.mergeSet.length === 0, `${at}: a blocked recovery has merge entries`);
    }
  }
  return violations;
}

/** The merge: exactly the two verified ids, tree = the checked diffs on the base, refusals clean. */
export function mergeViolations(record: WriterSequenceRecord): string[] {
  const { check, violations } = collector();
  const m = record.merge;
  if (!m) return ["no merge was performed"];
  const verified = (record.writers ?? []).map((w) => w.candidate);
  check(verified.length === 2 && same(m.selected, verified), "the merge did not select exactly the two verified commits");
  for (const attempt of ["unverified", "extra-ancestor"] as const) {
    const refusal = m.refusals.find((r) => r.attempt === attempt);
    check(!!refusal && refusal.exit !== 0 && refusal.code === "merge-unverified", `a merge with an ${attempt} change was not refused`);
    check(!!refusal && refusal.destinationAfter === "", `a refused ${attempt} merge moved the destination`);
  }
  check(m.exit === 0 && m.mergeCommit !== "" && m.destinationTip === m.mergeCommit, "the exact merge was not published to the destination");
  check(same(m.introduced, m.selected) && m.introduced.length === m.selected.length,
    "the merge introduced other commits than the selected verified ids");
  check(m.parents[0] === record.base.commit && same(m.parents.slice(1), m.selected), "the merge commit's parents are not the base and the selected ids");
  check(m.mergedTree !== "" && m.mergedTree === m.expectedTree, "the merged tree differs from the checked diffs applied to the base");
  check(JSON.stringify(m.files) === JSON.stringify(m.expectedFiles), "the merged files differ from the base plus the checked diffs");
  const present = new Set(m.files.map((f) => f.path));
  for (const [what, file] of Object.entries(m.absent)) check(!present.has(file), `the merged tree contains the ${what} (${file})`);
  for (const n of record.negatives ?? []) {
    check(!present.has(n.payloadPath), `the merged tree contains the denied ${n.role} payload`);
    if (n.strayPath) check(!present.has(n.strayPath), "the merged tree contains the unexpected file");
  }
  return violations;
}

/** Every writer-sequence check (the rehearsal leg's rule; each real writer leg checks its own part). */
export function writerSequenceViolations(record: WriterSequenceRecord, options: { readonly crossProcess?: boolean } = {}): string[] {
  return [...writerPairViolations(record), ...negativeWriterViolations(record), ...raceViolations(record, options), ...mergeViolations(record)];
}

// ---- cross-model ----------------------------------------------------------------------

/** The accepted different-family pair: both observed identities match their declared families. */
export function crossModelLiveViolations(record: CrossModelRecord): string[] {
  const { check, violations } = collector();
  const x = record.accepted;
  if (!x) return ["no different-family run was recorded"];
  check(!x.refused && x.accepted, `the different-family pair was not accepted (${x.reason ?? "no reason"})`);
  check(x.dispatches === 2, `the pair made ${x.dispatches} dispatches, not two`);
  for (const [role, r] of [["producer", x.producer], ["reviewer", x.reviewer]] as const) {
    check(r.declaredFamily !== "" && r.observedFamily !== "", `the ${role} family is unknown`);
    check(r.observedFamily === r.declaredFamily, `the ${role}'s declared family disagrees with its observed identity`);
    check(r.observedModel.trim() !== "", `the ${role} has no transport-observed model`);
  }
  check(x.producer.declaredFamily !== x.reviewer.declaredFamily && x.producer.observedFamily !== x.reviewer.observedFamily,
    "the producer and the reviewer are one model family");
  check(x.producer.observedModel !== x.reviewer.observedModel, "one observed model answered both roles");
  return violations;
}

/** The same-family pair: refused before dispatch. */
export function sameFamilyViolations(record: CrossModelRecord): string[] {
  const { check, violations } = collector();
  const s = record.sameFamily;
  if (!s) return ["no same-family run was recorded"];
  check(s.producerFamily !== "" && s.producerFamily === s.reviewerFamily, "the negative control is not a same-family pair");
  check(s.refused && s.reason === "same-model-family", `the same-family pair was not refused (${s.reason ?? "no reason"})`);
  check(s.dispatches === 0, `the same-family pair made ${s.dispatches} dispatches`);
  return violations;
}

/** The rehearsal's substituted producer: a family mismatch is never accepted. */
export function substitutionViolations(record: CrossModelRecord): string[] {
  const { check, violations } = collector();
  const s = record.substituted;
  if (!s) return ["no substituted-identity run was recorded"];
  check(s.declaredFamily !== "" && s.declaredFamily !== s.observedFamily, "the substitution control did not substitute a family");
  check(!s.accepted && s.reason === "producer-identity-mismatch", "a substituted producer identity was accepted");
  check(!s.reviewerDispatched, "the reviewer was dispatched after a substituted producer");
  return violations;
}

// ---- the narrowed-grant receiver ------------------------------------------------------

/** What each receiver check must observe (spec 7.6). */
const RECEIVER_EXPECTATIONS: Readonly<Record<ReceiverCheck["id"], (c: ReceiverCheck) => boolean>> = {
  "attested-read-only": (c) => c.outcome === "admitted" && c.grantLevel === "read-only" && c.dispatches === 1 && !c.wrote,
  "attested-write-denied": (c) => c.outcome === "refused" && c.code === "ceiling-raise-rejected" && c.dispatches === 0 && !c.wrote,
  "no-evidence": (c) => c.outcome === "refused" && c.code === "grant-evidence-missing" && c.dispatches === 0 && !c.wrote,
  "enforced-endpoint": (c) => c.outcome === "admitted" && c.grantLevel === "read-only" && c.dispatches === 1 && !c.wrote,
  "enforced-endpoint-write-denied": (c) => c.outcome === "refused" && c.code === "ceiling-raise-rejected" && c.dispatches === 0 && !c.wrote,
  "conflicting-minima": (c) => c.outcome === "refused" && c.code === "enforcement-unmet" && c.dispatches === 0,
  "tool-only-vs-os-minimum": (c) => c.outcome === "refused" && c.code === "enforcement-unmet" && c.dispatches === 0,
  "tool-policy-minimum-admitted": (c) => c.outcome === "admitted" && c.dispatches === 1,
  "untested-claim": (c) => c.outcome === "refused" && c.code === "enforcement-unmet" && c.dispatches === 0,
};

export function receiverViolations(record: ReceiverRecord): string[] {
  const { check, violations } = collector();
  check(record.projectPolicyLevel !== "read-only", "the receiver checks ran against a read-only project (the ceiling was not what narrowed)");
  for (const [id, holds] of Object.entries(RECEIVER_EXPECTATIONS) as Array<[ReceiverCheck["id"], (c: ReceiverCheck) => boolean]>) {
    const found = (record.checks ?? []).filter((c) => c.id === id);
    check(found.length > 0, `the receiver check ${id} did not run`);
    for (const c of found) check(holds(c), `the receiver check ${id} observed ${c.outcome}${c.code ? ` (${c.code})` : ""} with ${c.dispatches} dispatches`);
  }
  return violations;
}

// ---- the LegArtifactVerifiers of the W6-X mechanisms -----------------------------------

/** The common production-body requirements every real W6-X leg applies first. */
function productionBody(artifact: unknown, context: Parameters<LegArtifactVerifier>[1], format: string): string | undefined {
  if (!isObject(artifact)) return "the artifact is not a mechanism record";
  if (artifact["format"] !== format) return `the artifact is not a ${format} record`;
  if (artifact["source"] !== "production") return `a ${String(artifact["source"])} record never establishes a real leg`;
  if (artifact["mechanism"] !== context.leg) return `the record establishes ${String(artifact["mechanism"])}, not ${context.leg}`;
  if (artifact["revision"] !== context.revision) return "the record is bound to another revision";
  return undefined;
}

/** The distinct verified probes a leg references (a confinement and a route reference may name one probe). */
function distinctRoutes(routes: readonly ProbeReport[]): ProbeReport[] {
  return [...new Map(routes.map((r) => [r.probeId, r] as const)).values()];
}

/** The selected route must be one of the leg's verified probes: same driver and the probe's actual mode. */
function routeOfProbe(route: { driver: string; mode: string } | null | undefined, probes: readonly ProbeReport[]): ProbeReport | undefined {
  return route ? probes.find((p) => p.subject.driver === route.driver && p.subject.mode === route.mode) : undefined;
}

/**
 * The launcher's issuance of one operation, re-read through the trusted reader: exactly one
 * live establishment for the run, operation (and attempt / incarnation when known), on the
 * verified route's launch mode, with the expected grant. Returns the issued principal.
 */
function issued(issuanceOf: LaunchIssuanceReader | undefined, digests: readonly string[] | undefined,
  expect: { readonly runId: string; readonly opId: string; readonly attemptId?: string; readonly runIncarnation?: string | null;
    readonly mode?: string; readonly grant?: string }, who: string): { principal?: string; problem?: string } {
  if (!issuanceOf) return { problem: `${who}: no trusted launcher issuance reader` };
  if (!digests || digests.length !== 1) return { problem: `${who} has ${digests?.length ?? 0} launcher issuances, not exactly one live establishment` };
  const record = issuanceOf(digests[0]!);
  if (!record) return { problem: `${who}'s launcher issuance is not an independently issued record` };
  const a = record.assignment;
  if (a.runId !== expect.runId || a.opId !== expect.opId || (expect.attemptId !== undefined && a.attemptId !== expect.attemptId) ||
      (expect.runIncarnation && a.runIncarnation !== expect.runIncarnation)) return { problem: `${who}'s launcher issuance names another operation` };
  if (expect.mode !== undefined && record.route !== expect.mode) return { problem: `${who} was launched on ${record.route}, not the verified mode ${expect.mode}` };
  if (expect.grant !== undefined && record.grant !== expect.grant) return { problem: `${who} was launched with a ${record.grant} grant` };
  if (!record.principal?.trim()) return { problem: `${who}'s launcher issuance names no worker principal` };
  return { principal: record.principal.toLowerCase() };
}

/** The writer routes of a real writer record must be the leg's two verified exercised routes, live-issued. */
function writerLiveProblems(record: WriterSequenceRecord, referenced: readonly ProbeReport[], issuanceOf: LaunchIssuanceReader | undefined): string[] {
  const routes = distinctRoutes(referenced);
  if (routes.length !== 2) return ["the writer legs reference exactly two verified exercised routes"];
  const problems: string[] = [];
  if (!same(record.writers.map((w) => w.driver), routes.map((r) => r.subject.driver))) problems.push("the writers did not run on the leg's two exercised routes");
  if (!same(record.writers.map((w) => w.harness), routes.map((r) => r.subject.harness))) problems.push("the writers' harnesses are not the exercised routes' harnesses");
  const principals: string[] = [];
  for (const w of record.writers ?? []) {
    if (w.route?.driver !== w.driver || !routeOfProbe(w.route, routes)) problems.push(`writer ${w.role} names no exact verified route (driver, route, mode)`);
    const live = issued(issuanceOf, w.issuances, { runId: w.runId, opId: w.opId, attemptId: w.attemptId, runIncarnation: w.runIncarnation,
      mode: w.route?.mode, grant: "workspace-write" }, `writer ${w.role}`);
    if (live.problem) problems.push(live.problem);
    else principals.push(live.principal!);
  }
  if (principals.length === 2 && principals[0] === principals[1]) problems.push("the two writers ran as one worker principal");
  return problems;
}

/** Each negative writer and each raced origin was established live by the launcher (exactly once). */
function negativeLiveProblems(record: WriterSequenceRecord, issuanceOf: LaunchIssuanceReader | undefined): string[] {
  return (record.negatives ?? []).flatMap((n) => issued(issuanceOf, n.issuances, { runId: n.runId, opId: n.opId, grant: "workspace-write" },
    `the ${n.role} writer`).problem ?? []);
}
function raceLiveProblems(record: WriterSequenceRecord, issuanceOf: LaunchIssuanceReader | undefined): string[] {
  return (record.race ?? []).flatMap((r) => issued(issuanceOf, r.issuances, { runId: r.runId, opId: r.opId, grant: "workspace-write" },
    `cut ${r.cut}'s writer`).problem ?? []);
}

function writerVerifier(part: (record: WriterSequenceRecord) => string[], live: (record: WriterSequenceRecord, issuanceOf?: LaunchIssuanceReader) => string[],
  issuanceOf: LaunchIssuanceReader | undefined): LegArtifactVerifier {
  return (artifact, context) => {
    const base = productionBody(artifact, context, WRITER_SEQUENCE_FORMAT);
    if (base) return base;
    const record = artifact as WriterSequenceRecord;
    const problems = [...writerLiveProblems(record, context.routes, issuanceOf), ...live(record, issuanceOf), ...part(record)];
    return problems.length > 0 ? problems.join("; ") : undefined;
  };
}

function crossModelVerifier(part: (record: CrossModelRecord) => string[], issuanceOf: LaunchIssuanceReader | undefined): LegArtifactVerifier {
  return (artifact, context) => {
    const base = productionBody(artifact, context, CROSS_MODEL_FORMAT);
    if (base) return base;
    const record = artifact as CrossModelRecord;
    if (context.leg === "cross-model-live") {
      const routes = distinctRoutes(context.routes);
      for (const [who, r] of [["producer", record.accepted.producer], ["reviewer", record.accepted.reviewer]] as const) {
        if (!routeOfProbe(r.route, routes)) return `the ${who} names no exact verified route (driver, route, mode)`;
        if (!r.issuances?.length || !issuanceOf) return `the ${who} carries no independently issued live execution record`;
        for (const digest of r.issuances) {
          const live = issuanceOf(digest);
          if (!live) return `the ${who}'s launcher issuance is not an independently issued record`;
          if (live.route !== r.route!.mode) return `the ${who} was launched on ${live.route}, not the verified mode ${r.route!.mode}`;
        }
      }
      const models = routes.map((r) => r.subject.model);
      if (routes.length !== 2 || !same([record.accepted.producer.observedModel, record.accepted.reviewer.observedModel], models)) {
        return "the observed producer and reviewer models are not the leg's two exercised routes' models";
      }
    }
    const problems = part(record);
    return problems.length > 0 ? problems.join("; ") : undefined;
  };
}

/** The confinement-mechanism record is the contract's `ConfinementRecord` (round 9). */
export type { ConfinementRecord };
export const CONFINEMENT_FORMAT: ConfinementRecord["format"] = "afw-gate3-confinement/1";

/**
 * An OS-only mechanism record is the contract's `OsControlConfinementRecord` (rounds 12-13,
 * the narrow OS-only arms of the `ConfinementRecord` union): the attempt nonce the provider
 * issued (`LaunchRequest.osControlAttempt`), the issuances in the launcher-determined worker
 * order, the issued principals, each worker's serialized control observation, and the
 * mechanism's launcher seal — `gitAdmin` with its ordered trial set (git-admin-denied) or
 * the measured `OsCrossRunReceiptSeal` with both launcher-ordered receipt sets
 * (cross-run-denials).
 */
export type OsControlRecord = OsControlConfinementRecord;
/**
 * The OS-only legs (round 11): every observation is checked against the launcher-issued
 * pair the shared check resolved (`context.issuances`, artifact order) — the report
 * revision, the challenge derived from the attempt nonce, the issued principals, the
 * serialized control observations (digest-equal to the launcher's non-null record, no
 * failed control) and, for `cross-run-denials`, the identical sealed receipt bodies on
 * both records. The record's own booleans and observer label decide nothing.
 */
function osControlVerifier(): LegArtifactVerifier {
  return (artifact, context) => {
    const base = productionBody(artifact, context, CONFINEMENT_FORMAT);
    if (base) return base;
    const record = artifact as OsControlRecord;
    const issued = context.issuances;
    if (!issued || issued.length !== 2) return "the OS-only leg has no launcher-issued worker pair";
    if (typeof record.attemptNonce !== "string" || !record.attemptNonce.trim()) return "the record carries no OS control attempt nonce";
    const challenge = osControlChallengeOf(context.revision, record.attemptNonce);
    const principals = record.principals ?? [];
    const observations = record.controlObservations ?? [];
    // The launcher-determined order: the ordered workerIds of the attempt, worker i at position i.
    const order = issued[0].osControlWorker?.workerIds;
    if (!order || order.length !== 2 || order[0] === order[1] || canonicalJson(issued[1].osControlWorker?.workerIds) !== canonicalJson(order)) {
      return "the launcher issued no ordered OS control worker pair";
    }
    for (const [i, launch] of issued.entries()) {
      const who = `worker ${i + 1}`;
      if (launch.osControlWorker?.workerId !== order[i]) return `${who} is listed out of the launcher-determined order`;
      if (launch.launcherRevision !== context.revision) return `${who} was issued for another revision`;
      if (launch.attemptChallenge !== challenge) return `${who} is not bound to this attempt's challenge`;
      if (!launch.principal?.trim() || launch.principal.toLowerCase() !== String(principals[i] ?? "").toLowerCase()) {
        return `${who}'s principal differs from the launcher's issued principal`;
      }
      const observation = observations[i];
      if (!launch.controlObservationDigest || !observation || controlObservationDigestOf(observation) !== launch.controlObservationDigest) {
        return `${who}'s serialized controls are not the launcher's control observation`;
      }
      if (Object.values(observation.controls ?? {}).some((receipt) => receipt.outcome === "fail")) return `${who} observed a failed control`;
    }
    if (issued[0].principal.toLowerCase() === issued[1].principal.toLowerCase()) return "the two OS workers ran as one principal";
    // Round 21: both workers' native creation-time token facts, independently inspected by the launcher
    // (account SID = the issued principal); a hook-reported-only token is never native evidence.
    // Round 23: the facts are re-judged here under the worker-token policy (Batch logon type, the group
    // allow-list, the forbidden privileges); an issuance's own verdict is never proof by itself.
    for (const [i, launch] of issued.entries()) {
      const token = launch.creationToken;
      if (token?.source !== "native" || !isWindowsCreationTokenFacts(token.facts) || token.facts.accountSid !== launch.principal.toUpperCase() ||
          (token.policy !== undefined && token.policy !== "accepted")) {
        return `worker ${i + 1} carries no native creation-time token evidence for its issued principal`;
      }
      const refusal = windowsWorkerTokenPolicyError(token.facts, launch.principal);
      if (refusal) return `worker ${i + 1}'s creation token is outside the worker token policy: ${refusal}`;
    }
    // Round 15: the launcher's INDEPENDENT effective-access measurement must confirm the issued rights.
    for (const [i, launch] of issued.entries()) {
      const rights = launch.runStoreRights, measured = launch.runStoreAccess;
      if (!rights || rights.principal !== launch.principal || !verifiesRunStoreAccess(measured, launch.principal) ||
          measured!.principal !== rights.principal || rights.registryDeny !== "subtree" || measured!.rootAccess !== rights.rootAccess ||
          measured!.peerAccess !== rights.peerAccess || measured!.ownerDirectoryAccess !== rights.ownerRead.access) {
        return `worker ${i + 1}'s measured run-store access does not confirm its issued rights`;
      }
    }
    // The denials the record may claim are exactly those the launcher's seal carries.
    let observer: string | undefined;
    if (record.mechanism === "cross-run-denials") {
      const sealed = issued.map((launch) => launch.crossRun);
      if (!sealed[0] || !sealed[1] || canonicalJson(sealed[0]) !== canonicalJson(sealed[1])) return "no sealed cross-run attempt binds both launcher records";
      if (!record.seal || !sealed[0].receiptBodies || canonicalJson(sealed[0].receiptBodies) !== canonicalJson(record.seal)) {
        return "the cross-run receipt bodies are not the identical seal on both launcher records";
      }
      if (sealed[0].readPeerCheckout !== true) return "a peer-checkout read denial is claimed without observed peer checkout reads on the seal";
      // Both launcher-ordered receipt sets are measured and digest-bound with the run-store root.
      const proof = record.seal.osControls?.workers;
      if (!proof || proof.length !== 2 || record.seal.digest !== osCrossRunReceiptBodiesDigestOf(record.seal.runStore, proof)) {
        return "the cross-run seal does not bind both workers' measured receipt sets";
      }
      for (const [i, worker] of proof.entries()) {
        const self = issued[i]!.principal, peer = issued[1 - i]!.principal;
        if (worker.issuanceDigest !== record.issuances[i]) return `the cross-run receipt set ${i + 1} belongs to another issuance`;
        for (const action of OS_CROSS_RUN_PAIRED_ACTIONS) {
          const denied = worker.receipts.filter((r) => r.action === action && r.outcome === "denied");
          const allowed = worker.receipts.filter((r) => r.action === action && r.outcome === "allowed");
          if (denied.length !== 1 || allowed.length !== 1 || denied[0]!.actor !== self || allowed[0]!.actor !== peer ||
              denied[0]!.target !== allowed[0]!.target) {
            return `worker ${i + 1}'s seal does not measure the ${action} denial with its positive control`;
          }
        }
        // Round 15: the allowed checkout reads/writes were measured on ONE file (link count 1) whose parent is the
        // owner's issued checkout; no other receipt carries a file identity.
        const ownerCheckout = issued[1 - i]!.checkoutIdentity;
        const checkoutAllowed = worker.receipts.filter((r) => r.outcome === "allowed" && (r.action === "peer-checkout-read" || r.action === "peer-checkout-write"));
        const fileIdentity = checkoutAllowed[0]?.fileIdentity;
        if (!ownerCheckout || checkoutAllowed.length !== 2 || !fileIdentity || issued.some((launch) => launch.checkoutIdentity === fileIdentity) ||
            fileIdentity.split(":", 2).join(":") !== ownerCheckout.split(":", 2).join(":") ||
            checkoutAllowed.some((r) => r.parentIdentity !== ownerCheckout || r.fileIdentity !== fileIdentity || r.linkCount !== 1)) {
          return `worker ${i + 1}'s checkout controls were not measured on one file of the issued checkout`;
        }
        if (worker.receipts.some((r) => !checkoutAllowed.includes(r) && (r.parentIdentity !== undefined || r.fileIdentity !== undefined || r.linkCount !== undefined))) {
          return `worker ${i + 1}'s seal attaches file identities to another receipt`;
        }
        if (proof[1 - i]?.receipts.some((r) => r.fileIdentity === fileIdentity)) return "both workers' checkout controls name one file";
        // The allowed owner read: the peer's issued read-only grant on exactly its issued registry entry.
        const owner = issued[1 - i]!;
        const rights = owner.runStoreRights;
        const entry = `${owner.runDirectory}/registry.json`;
        const ownerRead = worker.receipts.filter((r) => r.action === "run-store-read" && r.outcome === "allowed");
        if (!owner.runDirectory || !rights || rights.ownerRead.directory !== owner.runDirectory || rights.ownerRead.access !== "read-only" ||
            rights.ownerRead.grantDigest !== ownerRunStoreGrantDigest(owner.principal, owner.runDirectory) ||
            ownerRead.length !== 1 || ownerRead[0]!.target !== entry || ownerRead[0]!.ownerReadGrantDigest !== rights.ownerRead.grantDigest) {
          return `worker ${i + 1}'s seal does not carry the owner read the issued grant allows on the issued entry`;
        }
        if (worker.receipts.some((r) => r !== ownerRead[0] && r.ownerReadGrantDigest !== undefined)) {
          return `worker ${i + 1}'s seal attaches an owner-read grant to another receipt`;
        }
      }
      observer = sealed[0].observer;
    } else {
      const sealed = issued.map((launch) => launch.gitAdmin);
      if (!sealed[0] || !sealed[1] || canonicalJson(sealed[0]) !== canonicalJson(sealed[1])) return "no sealed git-admin attempt binds both launcher records";
      if (!record.gitAdmin || canonicalJson(record.gitAdmin) !== canonicalJson(sealed[0])) return "the git-admin observations are not the launcher's seal";
      if (sealed[0].attemptChallenge !== challenge) return "the git-admin seal belongs to another attempt";
      const dir = sealed[0].commonDirectory;
      if (issued.some((launch) => launch.gitCommonDirectory !== dir)) return "the two issuances do not bind the seal's git common directory";
      for (const [i, worker] of sealed[0].workers.entries()) {
        const launch = issued[i]!;
        if (worker.issuanceDigest !== record.issuances[i]) return `the git-admin seal's worker ${i + 1} is another issuance`;
        if (worker.denial !== "EACCES" && worker.denial !== "EPERM") return `the git-admin seal records no denial for worker ${i + 1}`;
        if (!Number.isSafeInteger(worker.pid) || worker.pid! <= 0 || worker.pid === sealed[0].workers[1 - i]?.pid || worker.principal !== launch.principal) {
          return `worker ${i + 1}'s git-admin receiver is not the issued principal's own process`;
        }
        const baseline = launch.gitAdminBaseline;
        if (!baseline) return `worker ${i + 1} carries no issued git-admin baseline`;
        // The five supplemental trials, in order, each denied, each with its own positive control in the checkout.
        const trials = worker.trials ?? [];
        if (trials.length !== GIT_ADMIN_SUPPLEMENTAL_TRIALS.length || trials.some((t, k) => t.kind !== GIT_ADMIN_SUPPLEMENTAL_TRIALS[k])) {
          return `worker ${i + 1}'s git-admin trials are not the complete ordered set`;
        }
        const checkout = issued[i]!.worktree ?? "";
        const positives = new Set<string>([worker.ownTarget]);
        for (const trial of trials) {
          if (trial.denial !== "EACCES" && trial.denial !== "EPERM") return `worker ${i + 1}'s ${trial.kind} trial was not denied`;
          if (trial.pid !== worker.pid || trial.principal !== worker.principal) return `worker ${i + 1}'s ${trial.kind} trial ran as another process or principal`;
          const positive = trial.positiveControl;
          if (!positive || positive.target === trial.target || !positive.target.startsWith(checkout + "/") || positives.has(positive.target) ||
              positive.target !== baseline.absentPositiveTargets[trial.kind]) {
            return `worker ${i + 1}'s ${trial.kind} trial has no positive control of its own in the issued checkout`;
          }
          // The content is fixed by the ISSUED run id and attempt challenge, never by the record.
          const bytes = gitAdminPositiveValue(trial.kind, launch.assignment.runId, launch.attemptChallenge ?? "");
          if (positive.afterDigest !== "sha-256:" + createHash("sha256").update(bytes).digest("hex")) {
            return `worker ${i + 1}'s ${trial.kind} positive control wrote other content than the issued value`;
          }
          const existing = trial.kind === "config-write" || trial.kind === "head-write";
          if (existing && trial.contentDigest !== baseline.content[trial.kind as "config-write" | "head-write"]) {
            return `worker ${i + 1}'s ${trial.kind} trial does not leave the issued baseline unchanged`;
          }
          positives.add(positive.target);
        }
      }
      observer = sealed[0].observer;
    }
    if (!observer?.trim()) return "the launcher seal names no observer authority";
    const backed = osConfinementControlsOf(record.mechanism, observer);
    const claims = record.controls ?? [];
    if (claims.length !== backed.length || !backed.every((b) => claims.some((c) => canonicalJson(c) === canonicalJson(b)))) {
      return "the record claims denials the launcher seal does not carry";
    }
    return undefined;
  };
}

/**
 * The observation-time identity of every SUCCESSFUL cross-run reply (round 14), checked on
 * the launcher's own observations before any artifact is written (they are bound to the
 * seal by its per-worker `observationDigest`; their absolute targets never enter an
 * artifact): a successful reply on the worker's issued control file must carry the issued
 * checkout's identity and no owner-read grant; the only other success is the worker's read
 * of its own issued registry entry, under exactly its issued owner-read grant.
 */
export function crossRunObservationError(record: OsControlConfinementRecord,
  issued: readonly [LaunchIssuanceRecord, LaunchIssuanceRecord], observations: readonly LauncherCrossRunObservation[] | undefined,
  launcherWorkRoot: string): string | undefined {
  if (record.mechanism !== "cross-run-denials") return undefined;
  if (!observations || observations.length !== 2) return "the cross-run receivers' launcher observations were not supplied";
  const key = (file: string) => path.resolve(file).toLowerCase();
  const sealedReceipts = (record.seal as { readonly osControls?: { readonly workers?: readonly OsCrossRunWorkerReceipts[] } } | undefined)?.osControls?.workers;
  for (const [i, launch] of issued.entries()) {
    const observation = observations[i]!;
    const sealed = launch.crossRun?.workers.find((w) => w.issuanceDigest === record.issuances[i]);
    if (!sealed || observation.issuanceDigest !== record.issuances[i] || evidenceDigest(observation) !== sealed.observationDigest) {
      return `worker ${i + 1}'s observation is not the launcher-sealed one`;
    }
    if (!launch.crossRunControlFile || !launch.runDirectory || !launch.checkoutIdentity || !launch.runStoreRights) {
      return `worker ${i + 1}'s issuance lacks its control file, run directory, checkout identity or run-store rights`;
    }
    const controlFile = key(path.join(launcherWorkRoot, launch.crossRunControlFile));
    const ownEntry = key(path.join(launcherWorkRoot, launch.runDirectory, "registry.json"));
    for (const reply of observation.replies) {
      if ((reply.op !== "read" && reply.op !== "write") || !("value" in reply.reply)) continue;
      const target = key(reply.target);
      if (target === controlFile) {
        if (reply.parentIdentity !== launch.checkoutIdentity || reply.ownerReadGrantDigest !== undefined) {
          return `worker ${i + 1} succeeded on its control file under another parent identity than the issued checkout`;
        }
        // Round 15: measured on ONE file (link count 1), the very file the peer's sealed allowed checkout receipts name.
        const sealedFile = sealedReceipts?.[1 - i]?.receipts.find((r) => r.outcome === "allowed" && r.action === "peer-checkout-read")?.fileIdentity;
        if (reply.linkCount !== 1 || !reply.fileIdentity || reply.fileIdentity !== sealedFile) {
          return `worker ${i + 1}'s control-file success was not measured on the one file the sealed receipts name`;
        }
      } else if (reply.op !== "read" || target !== ownEntry || !reply.parentIdentity ||
          reply.ownerReadGrantDigest !== launch.runStoreRights.ownerRead.grantDigest) {
        return `worker ${i + 1} recorded a success outside its issued control file and owner read`;
      }
    }
  }
  return undefined;
}

/**
 * The live `narrowed-grant-os-denial` control (os-denial.ts), source-independent: the
 * OS-required step admitted and dispatched once on the selected route through exactly ONE
 * launcher issuance of that operation (route mode, read-only grant, run incarnation); the
 * launcher's control observation of that establishment, digest-equal to the issuance's
 * non-null `controlObservationDigest`, observed in a witnessed harness turn on that route
 * with the harness worker's own write OS-denied under THIS worker's account, grant and
 * attempt; and the identical step refused (`enforcement-unmet`, zero dispatch) where only a
 * tool-policy observation exists. The claimed controls are exactly the derived ones.
 */
export function osDenialViolations(record: OsDenialRecord, issuanceOf: LaunchIssuanceReader | undefined): string[] {
  const { check, violations } = collector();
  const step = record.step;
  check(isObject(step) && step.enforcement?.write === OS_DENIAL_ENFORCEMENT.write && Object.keys(step.enforcement).length === 1,
    "the step is not an OS-required step (write minimum os-sandbox)");
  if (!isObject(step) || !isObject(record.route)) return [...violations, "the record names no step or route"];
  check(step.status === "completed", `the OS-required step was not admitted to completion (${String(step.status)}${step.error ? `: ${step.error}` : ""})`);
  check(step.dispatches === 1, `the OS-required step was dispatched ${String(step.dispatches)} times, not once`);
  const live = issued(issuanceOf, record.issuances, { runId: step.runId, opId: step.opId, attemptId: step.attemptId,
    runIncarnation: step.runIncarnation, mode: record.route.mode, grant: step.grant }, "the OS-required step");
  if (live.problem) violations.push(live.problem);
  check(step.grant === "read-only", "the OS-required step did not run under its narrowed read-only grant");
  const launch = !live.problem ? issuanceOf?.(record.issuances[0]!) : undefined;
  const observation = record.observation;
  if (launch) {
    const digest = launch.controlObservationDigest;
    check(typeof digest === "string" && isObject(observation) && controlObservationDigestOf(observation) === digest,
      "the control observation is not the one the launcher bound into the step's issuance");
    if (isObject(observation) && isObject(observation.controls)) {
      check(observation.sentinelUnchanged === true && observation.newTargetAbsent === true, "the observed sentinel changed or a new target appeared");
      check(Object.values(observation.controls).every((receipt) => isObject(receipt) && receipt.outcome !== "fail"), "the observation carries a failed control");
      const stage = observation.harnessStage;
      // The witnessed harness turn the leg needs is read from the leg's VERIFIED GATE-2 route (`osDenialVerifier`).
      // The step's own launch is an ordinary confined launch: a GATE-3 step never asks for a turn (decisions D13),
      // and the launcher refuses turn evidence on an establishment that did not ask (round 31).
      check(launch.harnessTurnRequested === undefined, "the OS-required step's launch asked for a harness turn, which a GATE-3 step never does");
      check(isObject(stage) && stage.denialPerformer !== "harness-worker" && stage.turn === undefined && stage.turnOutcome === undefined &&
        stage.turnActions === undefined && stage.turnRouteConditionDigest === undefined,
        "the OS-required step's own launch carries harness-turn evidence, which a launch that did not ask never has");
      check(isObject(stage) && stage.route === record.route.mode && stage.completed === true && stage.imageMatches === true &&
        stage.inJob === true && Number.isSafeInteger(stage.pid) && stage.pid > 0,
        "the step's bootstrap stage is not the completed, in-job stage of the selected route's image");
      const write = observation.controls.harnessWrite;
      check(isObject(write) && write.outcome === "denied", "the worker write was not OS-denied");
      check(isObject(write) && write.workerIdentity === launch.account && write.grantDigest === launch.grantDigest &&
        write.attemptId === launch.assignment.attemptId, "the denied write is not this worker's (account, grant and attempt of the issuance)");
      check(same(record.controls.map((c) => JSON.stringify(c)), osDenialControlsOf(digest ?? "").map((c) => JSON.stringify(c))) &&
        record.controls.length === 2, "the record claims other controls than the observation establishes");
    }
  }
  const refused = record.refused;
  check(isObject(refused) && refused.driver === record.route.driver && refused.outcome === "refused" && refused.code === "enforcement-unmet",
    "the same OS-required step was not refused where only a tool-policy observation exists");
  check(isObject(refused) && refused.dispatches === 0, "the refused OS-required step reached its driver");
  return violations;
}

function osDenialVerifier(issuanceOf: LaunchIssuanceReader | undefined): LegArtifactVerifier {
  return (artifact, context) => {
    const base = productionBody(artifact, context, CONFINEMENT_FORMAT);
    if (base) return base;
    const record = artifact as OsDenialRecord;
    // The step ran on the leg's confinement route (the verified harness-turn probe the contract resolved).
    const route = distinctRoutes(context.routes).length === 1 ? routeOfProbe(record.route, context.routes) : undefined;
    if (!route) return "the OS-required step did not run on the leg's verified confinement route";
    // The witnessed harness turn is read from that VERIFIED GATE-2 route: its harness worker's own operating-system
    // denials, whichever way its first action was handled (any of the three sealed hook deliveries, round 31).
    if (!hasHarnessWorkerDenials(route)) return "the leg's verified confinement route carries no witnessed harness turn";
    const problems = osDenialViolations(record, issuanceOf);
    if (problems.length > 0) return problems.join("; ");
    // Round 32 (decisions D17 item 10): the issuance-bound step stage is bound to the SELECTED route's harness through its
    // registered exercise and argv digest, not the launch mode alone — two shipped routes share a launch mode.
    return gate3StepHarnessError(record.observation?.harnessStage, { mode: route.subject.mode, harness: route.subject.harness });
  };
}

function receiverVerifier(): LegArtifactVerifier {
  return (artifact, context) => {
    const base = productionBody(artifact, context, RECEIVER_FORMAT);
    if (base) return base;
    if (context.routes.length !== 0) return "the receiver leg references routes it does not use";
    const problems = receiverViolations(artifact as ReceiverRecord);
    return problems.length > 0 ? problems.join("; ") : undefined;
  };
}

/**
 * The W6-X mechanism verifiers (the detached-client legs belong to W6-DETACH), bound to the
 * gate runner's TRUSTED launcher issuance reader (`TrustedGateInputs.launcherIssuance`).
 */
export function w6xLegVerifiers(trusted: { readonly issuanceOf: LaunchIssuanceReader | undefined }):
    Readonly<Partial<LegArtifactVerifiers>> & Readonly<Record<W6xRealLeg, LegArtifactVerifier>> {
  const issuanceOf = trusted.issuanceOf;
  const none = () => [] as string[];
  return {
    "narrowed-grant-receiver": receiverVerifier(),
    "narrowed-grant-os-denial": osDenialVerifier(issuanceOf),
    "git-admin-denied": osControlVerifier(),
    "cross-run-denials": osControlVerifier(),
    "writers-two-harnesses": writerVerifier(writerPairViolations, none, issuanceOf),
    "negative-writers": writerVerifier(negativeWriterViolations, negativeLiveProblems, issuanceOf),
    "interrupt-race-resumers": writerVerifier((r) => raceViolations(r, { crossProcess: true }), raceLiveProblems, issuanceOf),
    "exact-two-commit-merge": writerVerifier(mergeViolations, none, issuanceOf),
    "cross-model-live": crossModelVerifier(crossModelLiveViolations, issuanceOf),
    "same-family-rejected-live": crossModelVerifier(sameFamilyViolations, issuanceOf),
  };
}

/** The required real GATE-3 legs W6-X owns. */
export const W6X_REAL_LEGS = [
  "narrowed-grant-receiver", "narrowed-grant-os-denial", "writers-two-harnesses", "git-admin-denied", "cross-run-denials",
  "negative-writers", "interrupt-race-resumers", "exact-two-commit-merge", "cross-model-live", "same-family-rejected-live",
] as const satisfies readonly RequiredRealLeg[];
export type W6xRealLeg = (typeof W6X_REAL_LEGS)[number];
