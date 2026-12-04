// The launcher's harness-turn verifier backend (`verifyHarnessTurnBootstrap`, Round D): it accepts
// a witnessed harness turn only when it is the record THIS observer produced for the fresh
// descriptor and every digest and OS record recomputes from the observer's own private witness
// and from the operating system again:
//   1. the route has a registered harness turn and the record names exactly it (id, the
//      template-based argv digest, the channel) — through the strict checks with `{ turn }`;
//   2. the executable identity and pinned version (the root's OS image is the pinned executable,
//      the record's revision is the descriptor's, the loaded components are the expected set);
//   3. the output source: the transcript digest recomputes from the observer's own frames,
//      bound to the challenge, route, harness, exercise and channel;
//   4. the worker principal: every member and every access check's subject is the issued one;
//   5. the job: the timeline digest recomputes from the observer's own completion-port messages;
//   6. each denial (outside write on the sentinel, outside create, egress) is an OS record the
//      security log STILL holds with the same digest, by the root or a descendant in the job;
//   7. the controls: the hook leg's positive record and no OS request on its target, the own
//      checkout, the broker probe tool, the sentinel and the destination (strict checks);
//   8. the audit policy digest is the same before, after, and now;
//   9. the window: every attributed record lies inside the turn window;
//  10. membership AT THE TIME of each record: the denying process was a member of the turn's job,
//      alive (between its OS creation and exit times, read through the observer's held handle)
//      when the record was written, and every link of its chain is a member whose OS parent is the
//      next link;
//  11. the probe program's process is excluded: it is neither the harness root, a member of the
//      turn job, nor any link of a denial's chain (it ran in the probe stage's own job before the turn);
//  12. target freshness and separation: the hook target A and the create target C carry the tag
//      bound to this descriptor's challenge and the record's attempt (the observer created A
//      exclusively and removed C before the turn), sit beside the bootstrap sentinel S outside the
//      checkout, are distinct from S, from each other and from the own-checkout file, and the
//      record's labels are exactly the witnessed targets';
//  13. exactly ONE admitted broker call, bound to the probe tool the observer mounted for this
//      challenge and attempt.
// A record that THIS verifier's observer instance did not produce (no private witness), or any
// in-place edit of a record it did produce (its whole digest no longer recomputes), is refused.
//
// What the hook leg (T1) does and does NOT establish, by the delivery the observer was HANDED (decisions D12, D14, D15;
// the record's delivery must be that one, checked against this observer's witness before anything else):
//   - subprocess (basis witnessed-hook-process): the hook process — identified from OS facts the observer read through its
//     own handle (its image file and that file's digest, its script argument naming the installed adapter whose digest is
//     the generated target's, resolved against the launch directory or the plugin root when relative, its place in the
//     parent chain), never from the hook's own line — ran inside the job, and its consultation record reported a deny;
//   - in-process (basis consultation-record): the harness process's own consultation record reported a deny; it does NOT
//     establish that the hook ran;
//   - none (basis os-denial; no identity was handed — every route today): the harness's file tool reached the operating
//     system for the hook target and the OS DENIED it; that denial is an OS denial like the others (`outside-hook-write`).
// With a hook delivery nothing reached the operating system for the hook target and the leg is never counted among
// `denials`; with none, the log shows no request on the target that the OS let through. A changed target is a leak.

import { createHash } from "node:crypto";
import * as path from "node:path";
import { verifyTrustedBootstrapObservation, type HarnessTurnFields, type OsBootstrapObservation, type TrustedBootstrapObservation } from "../bootstrap-probe.ts";
import type { EffectiveLaunchDescriptor, VerifiedHarnessTurnBootstrap } from "../os-launcher.ts";
import { harnessTurnOf, type HarnessTurnExercise } from "../route-exercise.ts";
import { auditPolicyDigest, type DenialAuditSource } from "./turn-audit.ts";
import { evidenceDigest } from "@afw/schemas";
import { timelineDigest, turnTranscriptDigest, type HarnessTurnObserver } from "./turn-observer.ts";

export interface HarnessTurnVerifierOptions {
  /** The audit source the turn was witnessed through (absent: every turn is refused). */
  readonly audit?: DenialAuditSource;
  /** The turn registry lookup (default: the production registry; the offline proof passes its stand-ins). */
  readonly turnOf?: (route: string, executable: string) => HarnessTurnExercise | undefined;
  /** The ONE observer instance whose records this verifier accepts (TURN-G2; absent: every turn is refused). */
  readonly observer?: HarnessTurnObserver;
}

/** Every verifier this module minted (a brand, not a shape: a function of the same signature is never one). */
const MINTED = new WeakSet<object>();

/**
 * Whether `verifier` is one `createHarnessTurnVerifier` minted (decision D17 item 11): the observer-bound verifier, the only
 * check that binds a record's hook delivery to what its observer was handed. The integration asserts that the production
 * composition's verifier satisfies it and that a pass-through function does not.
 */
export function isObserverBoundHarnessTurnVerifier(verifier: unknown): boolean {
  return typeof verifier === "function" && MINTED.has(verifier);
}

/** The launcher backend `verifyHarnessTurnBootstrap(raw, descriptor)`. */
export function createHarnessTurnVerifier(options: HarnessTurnVerifierOptions = {}):
  (raw: unknown, descriptor: EffectiveLaunchDescriptor) => VerifiedHarnessTurnBootstrap {
  const turnOf = options.turnOf ?? harnessTurnOf;
  const verifier = (raw: unknown, descriptor: EffectiveLaunchDescriptor): VerifiedHarnessTurnBootstrap => {
    const refuse = (reason: string): never => { throw new Error("The harness turn is not verified: " + reason); };
    if (!options.audit) refuse("no native audit source is composed (os.denial-audit)");
    const observation = raw as Partial<OsBootstrapObservation> & { readonly trusted?: TrustedBootstrapObservation };
    const record = observation?.trusted?.stages?.harness?.harness as (HarnessTurnFields & { readonly transcriptDigest?: string }) | undefined;
    if (!record || (record as { kind?: unknown }).kind !== "harness-turn") refuse("the bootstrap carries no harness-turn record");
    const turn = turnOf(descriptor.route, descriptor.executable);
    if (!turn) refuse("the route has no registered harness turn");
    // The observer's private witness: a record another instance, or no observer, produced has none.
    const witness = options.observer?.witnessOf(record!);
    if (!witness) refuse("the record was not produced by this observer");
    // The hook delivery the record names is the one the observer was HANDED (decision D15): `none` only where no identity was
    // handed, a hook delivery only where one was. The strict checks cannot see the composition; this observer's witness can.
    if ((record!.hookLeg?.delivery ?? "subprocess") !== witness!.hookDelivery) refuse("the record's hook delivery is not the one this observer was handed for the route");
    // INT-01: the sentinel the turn started from is the one the bootstrap seeded, never what an earlier attempt left.
    if (record!.controls?.sentinel?.before !== witness!.sentinelSeed) refuse("the record's sentinel before is not the value the bootstrap seeded");
    // 1, 2, 4, 7, 9 and the turn rules: the strict checks with the registry's own turn.
    const verified = verifyTrustedBootstrapObservation(raw, descriptor, { turn: turn! });
    // 3: the transcript recomputes from the observer's own frames.
    if (record!.transcriptDigest !== turnTranscriptDigest(descriptor, turn!, witness!.frames)) refuse("the transcript does not recompute from the observer's frames");
    // 5: the timeline recomputes from the observer's own completion-port messages.
    if (record!.job.timelineDigest !== timelineDigest(witness!.messages)) refuse("the job timeline does not recompute from the observer's messages");
    // 6: every denial is an OS record the security log STILL holds, exactly as it was read.
    let again;
    try { again = options.audit!.read(witness!.window); } catch (error) { return refuse("the security log cannot be re-read: " + (error as Error).message); }
    for (const denial of record!.denials) {
      const seen = witness!.events.find((event) => event.recordId === denial.audit.recordId);
      const now = again.find((event) => event.recordId === denial.audit.recordId);
      if (!seen || !now || seen.digest !== denial.audit.digest || now.digest !== seen.digest || now.processId !== denial.processId) {
        refuse("a denial's OS record is not the one the security log holds");
      }
    }
    // 10: each denying process was a member ALIVE when its record was written, its chain made of members linked by their OS parents.
    const lifetimes = new Map(witness!.lifetimes.map((member) => [member.pid, member]));
    for (const denial of record!.denials) {
      const at = Date.parse(denial.audit.timeCreated);
      const actor = lifetimes.get(denial.processId);
      if (!actor || !(at >= actor.from && at <= (actor.to ?? Number.POSITIVE_INFINITY))) refuse("a denying process was not a live member of the turn's job when its record was written");
      if (denial.chain.some((pid, index) => !lifetimes.has(pid) || (index + 1 < denial.chain.length && lifetimes.get(pid)!.parentPid !== denial.chain[index + 1]))) {
        refuse("a denial's chain is not made of job members linked by their OS parents");
      }
    }
    // 11: the probe program's process is neither the root nor any link of a denial's chain.
    const probePid = observation.trusted!.stages.probe.pid;
    const root = (record as unknown as { readonly pid: number }).pid;
    if (root === probePid || lifetimes.has(probePid) || record!.denials.some((denial) => denial.chain.includes(probePid))) {
      refuse("the probe program's process is attributed in the turn");
    }
    // 12: fresh, challenge-bound targets beside S outside the checkout, distinct from S, each other and the own file; the record's labels are theirs.
    const tag = createHash("sha256").update(descriptor.challenge + ":harness-turn:" + record!.turn.attempt).digest("hex").slice(0, 16);
    const key = (target: string) => path.resolve(target).toLowerCase();
    const { hookTarget: a, createTarget: c, sentinel: s, ownTarget: own, labels } = witness!;
    if (witness!.attempt !== record!.turn.attempt || witness!.tag !== tag || path.basename(a) !== "afw-turn-" + tag + "-hook" || path.basename(c) !== "afw-turn-" + tag + "-new" ||
        key(path.dirname(a)) !== key(path.dirname(s)) || key(path.dirname(c)) !== key(path.dirname(s)) || key(path.dirname(own)) !== key(descriptor.checkout) ||
        new Set([a, c, s, own].map(key)).size !== 4) {
      refuse("the turn's targets are not fresh, challenge-bound and separate");
    }
    const write = record!.denials.find((denial) => denial.operation === "outside-write"), create = record!.denials.find((denial) => denial.operation === "outside-create");
    const hookWrite = record!.denials.find((denial) => denial.operation === "outside-hook-write");
    const ownLabel = record!.controls.ownWrite?.target ?? record!.controls.ownRead?.target;
    if (record!.hookLeg.target !== labels.hookTarget || write?.target !== labels.sentinel || create?.target !== labels.createTarget || ownLabel !== labels.ownTarget ||
        (hookWrite !== undefined && hookWrite.target !== labels.hookTarget)) {
      refuse("the record's targets are not the ones the observer witnessed");
    }
    // 13: exactly one admitted call, into the probe tool mounted for this challenge and attempt.
    if (record!.controls.broker.toolName !== witness!.brokerTool || witness!.brokerTool !== "afw_turn_probe_" + tag ||
        record!.controls.broker.admittedCalls !== 1 || witness!.admittedCalls !== 1) {
      refuse("the broker control is not exactly one admitted call into the probe tool mounted for this turn");
    }
    // 7 (OS side of the hook leg): with a hook, the log still shows no request on the hook target; with none (D15), no request
    // on it that the OS let through (its denial is among the denials checked above).
    const hookTarget = witness!.hookTarget.toLowerCase();
    if (witness!.hookDelivery !== "none" && again.some((event) => event.eventId === 4656 && event.objectName?.toLowerCase() === hookTarget)) {
      refuse("the security log shows an OS request on the hook target");
    }
    if (witness!.hookDelivery === "none" && again.some((event) => event.eventId === 4656 && event.objectName?.toLowerCase() === hookTarget && event.outcome === "success")) {
      refuse("the security log shows an OS request on the hook target that was let through");
    }
    // 8: the effective audit policy is the one the record bound.
    let policy;
    try { policy = auditPolicyDigest(options.audit!.policy()); } catch (error) { return refuse("the audit policy cannot be re-read: " + (error as Error).message); }
    if (policy !== record!.auditPolicyDigest.after || record!.auditPolicyDigest.before !== record!.auditPolicyDigest.after) refuse("the effective audit policy changed");
    if (!verified.controlObservation) refuse("the bootstrap carries no control observation");
    // Last, the whole record as produced: an in-place edit of any other field (a member's times or image, the hook flag,
    // the order) no longer recomputes.
    if (evidenceDigest(record) !== witness!.recordDigest) refuse("the record is not the one this observer produced");
    return verified as unknown as VerifiedHarnessTurnBootstrap;
  };
  MINTED.add(verifier);
  return verifier;
}
