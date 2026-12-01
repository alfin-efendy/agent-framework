// The GATE-3 mechanism verifiers (W6-X): the `LegArtifactVerifier` of each W6-X
// mechanism, and the violation checks the rehearsal applies to its own records.
//
// One rule per mechanism, shared by the real legs and the rehearsal, so the rehearsal
// exercises exactly what a real pass must establish. A REAL leg's verifier additionally
// requires `source: "production"`, its own mechanism name, this revision, and agreement
// with the verified exercised GATE-2 routes the leg references (`context.routes`). A
// rehearsal body is never accepted for a real leg.

import type { LegArtifactVerifier, LegArtifactVerifiers, ProbeReport, RequiredRealLeg } from "@afw/schemas";
import { CUT_BOUNDARIES, CUT_EXIT_CODE, CUT_TABLE } from "./cutting.ts";
import {
  CROSS_MODEL_FORMAT, RECEIVER_FORMAT, WRITER_SEQUENCE_FORMAT,
  type CrossModelRecord, type ReceiverCheck, type ReceiverRecord, type WriterSequenceRecord,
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
    if (options.crossProcess) check(r.processModel === "cross-process", `${at} raced in one process, not across processes`);
    check(r.processModel !== "cross-process" || r.originExit === CUT_EXIT_CODE, `${at}: the origin process was not cut at its boundary`);
    check(r.resumers.length === 2, `${at} raced ${r.resumers.length} resumers, not two`);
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

/** The writer routes of a real writer record must be the leg's two verified exercised routes. */
function writersMatchRoutes(record: WriterSequenceRecord, referenced: readonly ProbeReport[]): string | undefined {
  const routes = distinctRoutes(referenced);
  if (routes.length !== 2) return "the writer legs reference exactly two verified exercised routes";
  const drivers = routes.map((r) => r.subject.driver);
  const harnesses = routes.map((r) => r.subject.harness);
  if (!same(record.writers.map((w) => w.driver), drivers)) return "the writers did not run on the leg's two exercised routes";
  if (!same(record.writers.map((w) => w.harness), harnesses)) return "the writers' harnesses are not the exercised routes' harnesses";
  return undefined;
}

function writerVerifier(part: (record: WriterSequenceRecord) => string[]): LegArtifactVerifier {
  return (artifact, context) => {
    const base = productionBody(artifact, context, WRITER_SEQUENCE_FORMAT);
    if (base) return base;
    const record = artifact as WriterSequenceRecord;
    const routes = writersMatchRoutes(record, context.routes);
    if (routes) return routes;
    const problems = part(record);
    return problems.length > 0 ? problems.join("; ") : undefined;
  };
}

function crossModelVerifier(part: (record: CrossModelRecord) => string[]): LegArtifactVerifier {
  return (artifact, context) => {
    const base = productionBody(artifact, context, CROSS_MODEL_FORMAT);
    if (base) return base;
    const record = artifact as CrossModelRecord;
    if (context.leg === "cross-model-live") {
      const routes = distinctRoutes(context.routes);
      const models = routes.map((r) => r.subject.model);
      if (routes.length !== 2 || !same([record.accepted.producer.observedModel, record.accepted.reviewer.observedModel], models)) {
        return "the observed producer and reviewer models are not the leg's two exercised routes' models";
      }
    }
    const problems = part(record);
    return problems.length > 0 ? problems.join("; ") : undefined;
  };
}

/** The confinement-mechanism legs: delivered when provisioned (their record format is fixed now). */
export const CONFINEMENT_FORMAT = "afw-gate3-confinement/1";
export interface ConfinementRecord {
  readonly format: typeof CONFINEMENT_FORMAT;
  readonly source: "production";
  readonly revision: string;
  readonly mechanism: "narrowed-grant-os-denial" | "git-admin-denied" | "cross-run-denials";
  /** Each control: a denied action with its positive control on the same live target. */
  readonly controls: ReadonlyArray<{ readonly action: string; readonly denied: boolean; readonly positiveControl: boolean; readonly observer: string }>;
}
const CONFINEMENT_CONTROLS: Readonly<Record<ConfinementRecord["mechanism"], readonly string[]>> = {
  "narrowed-grant-os-denial": ["os-required-step-admitted", "worker-write-os-denied"],
  "git-admin-denied": ["worker-a-git-common-dir-write", "worker-b-git-common-dir-write"],
  "cross-run-denials": ["peer-checkout-read", "peer-checkout-write", "run-store-read", "peer-status", "peer-result", "peer-stop"],
};
function confinementVerifier(): LegArtifactVerifier {
  return (artifact, context) => {
    const base = productionBody(artifact, context, CONFINEMENT_FORMAT);
    if (base) return base;
    const record = artifact as ConfinementRecord;
    const wanted = CONFINEMENT_CONTROLS[record.mechanism];
    for (const action of wanted) {
      const control = record.controls.find((c) => c.action === action);
      if (!control) return `the control ${action} did not run`;
      const shouldDeny = action !== "os-required-step-admitted";
      if (control.denied !== shouldDeny) return `the control ${action} was ${control.denied ? "denied" : "allowed"}`;
      if (!control.positiveControl) return `the control ${action} has no positive control on the same live target`;
      if (!control.observer.trim()) return `the control ${action} names no independent observer`;
    }
    return undefined;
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

/** The W6-X mechanism verifiers (the detached-client legs belong to W6-DETACH). */
export const W6X_LEG_VERIFIERS: Readonly<Partial<LegArtifactVerifiers>> & Readonly<Record<W6xRealLeg, LegArtifactVerifier>> = {
  "narrowed-grant-receiver": receiverVerifier(),
  "narrowed-grant-os-denial": confinementVerifier(),
  "git-admin-denied": confinementVerifier(),
  "cross-run-denials": confinementVerifier(),
  "writers-two-harnesses": writerVerifier(writerPairViolations),
  "negative-writers": writerVerifier(negativeWriterViolations),
  "interrupt-race-resumers": writerVerifier((r) => raceViolations(r, { crossProcess: true })),
  "exact-two-commit-merge": writerVerifier(mergeViolations),
  "cross-model-live": crossModelVerifier(crossModelLiveViolations),
  "same-family-rejected-live": crossModelVerifier(sameFamilyViolations),
};

/** The required real GATE-3 legs W6-X owns. */
export const W6X_REAL_LEGS = [
  "narrowed-grant-receiver", "narrowed-grant-os-denial", "writers-two-harnesses", "git-admin-denied", "cross-run-denials",
  "negative-writers", "interrupt-race-resumers", "exact-two-commit-merge", "cross-model-live", "same-family-rejected-live",
] as const satisfies readonly RequiredRealLeg[];
export type W6xRealLeg = (typeof W6X_REAL_LEGS)[number];
